import { describe, expect, test } from "bun:test";
import { sha256 } from "./canonical.ts";
import {
  assertDeclaredIndicatorsMatchSelection,
  BacktestRequestError,
  type HttpFetch,
  parseBacktestRequest,
  resolveDeclaredIndicatorContracts,
  resolvePublishedIndicatorContracts,
  type BacktestRequest,
} from "./backtestRequest.ts";

const indicatorId = "a2f12410-ef8b-45c2-b648-796eb4da14a3";

function requestWithIndicators(): BacktestRequest {
  return {
    dataset: "sample-market",
    indicators: {
      "30m": [indicatorId],
      "1h": [indicatorId],
    },
  };
}

describe("backtest HTTP request validation", () => {
  test("accepts UUIDs and a source string but rejects indicator parameters", () => {
    const declaredIndicators = [{ codeId: "RSI_V1", timeframes: ["30m" as const] }];
    expect(parseBacktestRequest({
      dataset: "sample-market",
      indicators: { "30m": [indicatorId] },
      strategy: { source: "export const definition = {};", declaredIndicators },
    })).toEqual({
      dataset: "sample-market",
      indicators: { "30m": [indicatorId] },
      strategy: { source: "export const definition = {};", declaredIndicators },
    });

    expect(() => parseBacktestRequest({
      dataset: "sample-market",
      indicators: { "30m": [{ id: indicatorId, parameters: { period: 10 } }] },
    })).toThrow("must contain UUID strings only");
  });

  test("rejects path-like dataset IDs, unsupported timeframes, and oversized strategy code", () => {
    expect(() => parseBacktestRequest({
      dataset: "../market",
    })).toThrow("dataset ID");
    expect(() => parseBacktestRequest({
      dataset: "market",
      indicators: { "2w": [] },
    })).toThrow("Unsupported timeframe");
    expect(() => parseBacktestRequest({
      dataset: "market",
      strategy: { source: "x".repeat(200_001) },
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

  test("resolves case-insensitive codeIds to their canonical UUID before comparing graph pairs", async () => {
    const contractTs = "export function run() { return {}; }";
    const request = parseBacktestRequest({
      dataset: "sample-market",
      indicators: { "30m": [indicatorId] },
      strategy: {
        source: "source",
        declaredIndicators: [{ codeId: "rsi_v1", timeframes: ["30m"] }],
      },
    });
    const payload = {
      id: indicatorId,
      codeId: "RSI_V1",
      contractTs,
      sha256: sha256(contractTs),
      contractSchemaVersion: 1,
    };
    const selected = await resolvePublishedIndicatorContracts(
      request,
      "http://127.0.0.1:3003",
      async () => Response.json(payload),
    );
    const declared = await resolveDeclaredIndicatorContracts(
      request,
      "http://127.0.0.1:3003",
      async (input) => {
        expect(String(input)).toContain("get-indicator-by-code-id/rsi_v1");
        return Response.json(payload);
      },
    );
    expect(() => assertDeclaredIndicatorsMatchSelection(request, selected, declared)).not.toThrow();
    expect(declared.get("rsi_v1")?.id).toBe(indicatorId);
  });

  test("rejects an ID mismatch, unsupported schema, and content with a bad digest", async () => {
    const request = requestWithIndicators();
    const responses = [
      { id: "00000000-0000-4000-8000-000000000000", codeId: "RSI_V1", contractTs: "x", sha256: sha256("x"), contractSchemaVersion: 1 },
      { id: indicatorId, codeId: "RSI_V1", contractTs: "x", sha256: sha256("x"), contractSchemaVersion: 2 },
      { id: indicatorId, codeId: "RSI_V1", contractTs: "changed", sha256: sha256("original"), contractSchemaVersion: 1 },
    ];

    for (const payload of responses) {
      const fetcher: HttpFetch = async () => Response.json(payload);
      await expect(
        resolvePublishedIndicatorContracts(request, "http://127.0.0.1:3003", fetcher),
      ).rejects.toBeInstanceOf(BacktestRequestError);
    }
  });

  test("rejects malformed or duplicate declarations and graph mismatches by timeframe", () => {
    expect(() => parseBacktestRequest({
      dataset: "market",
      strategy: { source: "source", declaredIndicators: [{ codeId: "BAD ID", timeframes: ["1m"] }] },
    })).toThrow("codeId is invalid");
    expect(() => parseBacktestRequest({
      dataset: "market",
      strategy: {
        source: "source",
        declaredIndicators: [
          { codeId: "RSI_V1", timeframes: ["1m"] },
          { codeId: "rsi_v1", timeframes: ["1h"] },
        ],
      },
    })).toThrow("Duplicate declared codeId");

    const request = parseBacktestRequest({
      dataset: "market",
      indicators: { "1h": [indicatorId] },
      strategy: { source: "source", declaredIndicators: [{ codeId: "RSI_V1", timeframes: ["1m"] }] },
    });
    const contract = {
      id: indicatorId,
      codeId: "RSI_V1",
      contractTs: "source",
      sha256: sha256("source"),
      contractSchemaVersion: 1,
    };
    expect(() => assertDeclaredIndicatorsMatchSelection(
      request,
      new Map([[indicatorId, contract]]),
      new Map([["rsi_v1", contract]]),
    )).toThrow("including timeframes");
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
