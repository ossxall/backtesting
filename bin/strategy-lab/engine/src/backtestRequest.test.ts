import { describe, expect, test } from "bun:test";
import { sha256 } from "./canonical.ts";
import {
  BacktestRequestError,
  type HttpFetch,
  parseBacktestRequest,
  parseStrategyValidationRequest,
  resolvePublishedIndicatorContracts,
  type BacktestRequest,
} from "./backtestRequest.ts";

const indicatorId = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
const strategyId = "b2f12410-ef8b-45c2-b648-796eb4da14a3";

function requestWithIndicators(): BacktestRequest {
  return {
    dataset: "sample-market",
    timeframes: ["30m", "1h"],
    indicators: {
      "30m": [indicatorId],
      "1h": [indicatorId],
    },
  };
}

describe("backtest HTTP request validation", () => {
  test("requires one exact indicator declaration per unique timeframe for validation", () => {
    expect(parseStrategyValidationRequest({
      timeframes: ["1m", "15m"],
      indicators: { "1m": [], "15m": [indicatorId] },
      strategy: { source: "const onTimeframeClose = { '1m': () => undefined };" },
    })).toEqual({
      timeframes: ["1m", "15m"],
      indicators: { "1m": [], "15m": [indicatorId] },
      strategy: { source: "const onTimeframeClose = { '1m': () => undefined };" },
    });
    expect(() => parseStrategyValidationRequest({
      timeframes: ["1m", "1m"],
      indicators: { "1m": [] },
      strategy: { source: "const onTimeframeClose = {};" },
    })).toThrow("duplicates");
    expect(() => parseStrategyValidationRequest({
      timeframes: ["1m", "15m"],
      indicators: { "1m": [] },
      strategy: { source: "const onTimeframeClose = {};" },
    })).toThrow("exactly one entry");
    expect(() => parseStrategyValidationRequest({
      timeframes: ["1m"],
      indicators: { "1m": [indicatorId, indicatorId] },
      strategy: { source: "const onTimeframeClose = {};" },
    })).toThrow("Duplicate indicator ID");
  });

  test("accepts selected indicators and a separately versioned strategy source", () => {
    expect(parseBacktestRequest({
      dataset: "sample-market",
      timeframes: ["30m"],
      indicators: { "30m": [indicatorId] },
      strategy: {
        id: strategyId,
        version: "3",
        source: "const onTimeframeClose = {};",
      },
    })).toEqual({
      dataset: "sample-market",
      timeframes: ["30m"],
      indicators: { "30m": [indicatorId] },
      strategy: {
        id: strategyId,
        version: "3",
        source: "const onTimeframeClose = {};",
      },
    });
  });

  test("rejects malformed strategy identity, untrusted extra metadata, and indicator parameters", () => {
    expect(() => parseBacktestRequest({
      dataset: "market",
      timeframes: ["1m"],
      indicators: { "1m": [] },
      strategy: { id: "local-name", version: "1", source: "const onTimeframeClose = {};" },
    })).toThrow("UUID id");
    expect(() => parseBacktestRequest({
      dataset: "market",
      timeframes: ["1m"],
      indicators: { "1m": [] },
      strategy: {
        id: strategyId,
        version: "1",
        source: "const onTimeframeClose = {};",
        declaredIndicators: [],
      },
    })).toThrow("id, version, and source");
    expect(() => parseBacktestRequest({
      dataset: "sample-market",
      timeframes: ["30m"],
      indicators: { "30m": [{ id: indicatorId, parameters: { period: 10 } }] },
    })).toThrow("must contain UUID strings only");
  });

  test("rejects path-like dataset IDs, unsupported timeframes, and oversized strategy code", () => {
    expect(() => parseBacktestRequest({ dataset: "../market" })).toThrow("dataset ID");
    expect(() => parseBacktestRequest({
      dataset: "market",
      timeframes: ["2w"],
      indicators: { "2w": [] },
    })).toThrow("Unsupported timeframe");
    expect(() => parseBacktestRequest({
      dataset: "market",
      timeframes: ["1m"],
      indicators: { "1m": [] },
      strategy: { id: strategyId, version: "1", source: "x".repeat(200_001) },
    })).toThrow("size limit");
  });

  test("fetches each unique published indicator once and checks its immutable content hash", async () => {
    const contractTs = "export function run() { return {}; }";
    let calls = 0;
    const fetcher: HttpFetch = async () => {
      calls += 1;
      return Response.json({
        id: indicatorId,
        contractTs,
        sha256: sha256(contractTs),
        codeId: "RSI_V1",
        contractSchemaVersion: 1,
      });
    };

    const resolved = await resolvePublishedIndicatorContracts(
      requestWithIndicators(),
      "http://127.0.0.1:3003",
      fetcher,
    );
    expect(calls).toBe(1);
    expect(resolved.get(indicatorId)).toEqual({
      id: indicatorId,
      codeId: "RSI_V1",
      contractTs,
      sha256: sha256(contractTs),
      contractSchemaVersion: 1,
    });
  });

  test("accepts v2 and v3 published metadata only when their output schemas are valid", async () => {
    const contractTs = "export function run() { return {}; }";
    const outputSchema = {
      rsi: { kind: "series" as const, valueType: "number" as const, nullable: true },
    };
    const resolved = await resolvePublishedIndicatorContracts(
      requestWithIndicators(),
      "http://127.0.0.1:3003",
      async () => Response.json({
        id: indicatorId,
        contractTs,
        sha256: sha256(contractTs),
        codeId: "RSI_V2",
        contractSchemaVersion: 2,
        outputSchema,
      }),
    );
    expect(resolved.get(indicatorId)).toEqual({
      id: indicatorId,
      codeId: "RSI_V2",
      contractTs,
      sha256: sha256(contractTs),
      contractSchemaVersion: 2,
      outputSchema,
    });

    const resolvedV3 = await resolvePublishedIndicatorContracts(
      requestWithIndicators(),
      "http://127.0.0.1:3003",
      async () => Response.json({
        id: indicatorId,
        contractTs,
        sha256: sha256(contractTs),
        codeId: "RSI_V3",
        contractSchemaVersion: 3,
        outputSchema,
      }),
    );
    expect(resolvedV3.get(indicatorId)).toEqual({
      id: indicatorId,
      codeId: "RSI_V3",
      contractTs,
      sha256: sha256(contractTs),
      contractSchemaVersion: 3,
      outputSchema,
    });

    for (const invalidSchema of [
      null,
      { "invalid-key": { kind: "series", valueType: "number", nullable: true } },
      { rsi: { kind: "series", valueType: "string", nullable: true } },
      { rsi: { kind: "series", valueType: "number" } },
    ]) {
      await expect(resolvePublishedIndicatorContracts(
        requestWithIndicators(),
        "http://127.0.0.1:3003",
        async () => Response.json({
          id: indicatorId,
          contractTs,
          sha256: sha256(contractTs),
          codeId: "RSI_V2",
          contractSchemaVersion: 2,
          outputSchema: invalidSchema,
        }),
      )).rejects.toBeInstanceOf(BacktestRequestError);
    }
  });

  test("rejects an ID mismatch, unsupported schema, and content with a bad digest", async () => {
    const request = requestWithIndicators();
    const responses = [
      { id: "00000000-0000-4000-8000-000000000000", codeId: "RSI_V1", contractTs: "x", sha256: sha256("x"), contractSchemaVersion: 1 },
      { id: indicatorId, codeId: "RSI_V1", contractTs: "x", sha256: sha256("x"), contractSchemaVersion: 4 },
      { id: indicatorId, codeId: "RSI_V1", contractTs: "changed", sha256: sha256("original"), contractSchemaVersion: 1 },
    ];

    for (const payload of responses) {
      const fetcher: HttpFetch = async () => Response.json(payload);
      await expect(
        resolvePublishedIndicatorContracts(request, "http://127.0.0.1:3003", fetcher),
      ).rejects.toBeInstanceOf(BacktestRequestError);
    }
  });

  test("fails explicitly when the Indicators Service is missing an ID or unavailable", async () => {
    await expect(resolvePublishedIndicatorContracts(
      requestWithIndicators(),
      "http://127.0.0.1:3003",
      async () => new Response(null, { status: 404 }),
    )).rejects.toThrow("was not found");
    await expect(resolvePublishedIndicatorContracts(
      requestWithIndicators(),
      "http://127.0.0.1:3003",
      async () => {
        throw new Error("offline");
      },
    )).rejects.toThrow("unavailable");
  });
});
