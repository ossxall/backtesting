import { describe, expect, test } from "bun:test";
import { sha256 } from "./canonical.ts";
import {
  BacktestRequestError,
  type HttpFetch,
  parseBacktestRequest,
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
    expect(parseBacktestRequest({
      dataset: "sample-market",
      indicators: { "30m": [indicatorId] },
      strategy: { source: "export const definition = {};" },
    })).toEqual({
      dataset: "sample-market",
      indicators: { "30m": [indicatorId] },
      strategy: { source: "export const definition = {};" },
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
      contractTs,
      sha256: sha256(contractTs),
      contractSchemaVersion: 1,
    });
  });

  test("rejects an ID mismatch, unsupported schema, and content with a bad digest", async () => {
    const request = requestWithIndicators();
    const responses = [
      { id: "00000000-0000-4000-8000-000000000000", contractTs: "x", sha256: sha256("x"), contractSchemaVersion: 1 },
      { id: indicatorId, contractTs: "x", sha256: sha256("x"), contractSchemaVersion: 2 },
      { id: indicatorId, contractTs: "changed", sha256: sha256("original"), contractSchemaVersion: 1 },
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
