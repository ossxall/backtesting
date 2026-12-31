import { describe, expect, test } from "bun:test";
import { indicatorIdentity } from "./indicators.ts";
import { strategyIdentity, prepareStrategy } from "./strategy.ts";
import { sha256 } from "./canonical.ts";

describe("isolated implementation identity", () => {
  test("binds a strategy identity to its source digest", async () => {
    const sourceHash = sha256("strategy source v1");
    const implementation = { onTimeframeClose: { "1m": () => undefined } };
    const prepared = await prepareStrategy({
      strategy: { id: "sample-strategy", version: "1.0.0" },
    }, implementation, sourceHash);

    expect(strategyIdentity(prepared)).toEqual({
      id: "sample-strategy",
      version: "1.0.0",
      onTimeframeClose: ["1m"],
      sourceHash,
    });
  });

  test("includes published contract digests in indicator identity", () => {
    const hash = sha256("published indicator");
    expect(indicatorIdentity([{
      id: "published-id",
      version: "contract-v1",
      contractHash: hash,
      timeframe: "30m",
      parameters: {},
      schemaVersion: 1,
      outputs: { value: [] },
      visual: null,
    }])).toEqual([{
      id: "published-id",
      version: "contract-v1",
      contractHash: hash,
      timeframe: "30m",
      parameters: {},
      schemaVersion: 1,
      outputKeys: ["value"],
    }]);
  });
});
