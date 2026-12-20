import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createWorkspaceServer } from "./server.js";

test("workspace OpenAPI contract declares revision-guarded routes", async () => {
  const contract = JSON.parse(
    await readFile(new URL("./openapi.json", import.meta.url), "utf8"),
  ) as {
    openapi?: string;
    paths?: Record<string, Record<string, unknown>>;
  };
  assert.equal(contract.openapi, "3.1.0");
  assert.ok(contract.paths?.["/workspace/files"]?.get);
  assert.ok(contract.paths?.["/workspace/files"]?.put);
  assert.ok(contract.paths?.["/workspace/files/{file}"]?.put);
  assert.ok(contract.paths?.["/workspace/aggregator"]?.put);
  assert.ok(contract.paths?.["/workspace/revisions/{revision_id}/visuals"]?.get);
  assert.ok(contract.paths?.["/workspace/validate"]?.post);
  assert.ok(contract.paths?.["/workspace/preview"]?.post);
  assert.ok(contract.paths?.["/workspace/strategy-flow"]?.post);
  assert.ok(contract.paths?.["/workspace/apply"]?.post);
});

interface ApiResponse {
  response: Response;
  body: Record<string, unknown>;
}

async function withWorkspaceServer(
  action: (baseUrl: string, workspaceDir: string) => Promise<void>,
): Promise<void> {
  const workspaceDir = await mkdtemp(join(tmpdir(), "workspace-api-"));
  const server = await createWorkspaceServer({ workspaceDir });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Workspace test server did not bind to a TCP port");
  }

  try {
    await action(`http://127.0.0.1:${address.port}`, workspaceDir);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(workspaceDir, { recursive: true, force: true });
  }
}

async function requestJson(
  url: string,
  init?: RequestInit,
): Promise<ApiResponse> {
  const response = await fetch(url, init);
  const body: unknown = await response.json();
  assert.equal(typeof body, "object");
  assert.notEqual(body, null);
  assert.equal(Array.isArray(body), false);
  return { response, body: body as Record<string, unknown> };
}

test("workspace GET exposes deterministic revision and content hashes", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const first = await requestJson(`${baseUrl}/workspace/files`);
    const second = await requestJson(`${baseUrl}/workspace/files`);

    assert.equal(first.response.status, 200);
    assert.match(String(first.body.workspace_revision), /^[a-f0-9]{64}$/);
    assert.deepEqual(first.body.workspace_revision, second.body.workspace_revision);
    assert.equal(first.response.headers.get("etag"), `"${first.body.workspace_revision}"`);
    assert.deepEqual(Object.keys(first.body.file_hashes as object).sort(), [
      "aggregator",
      "indicators",
      "strategy",
    ]);
  });
});

test("strategy flow analysis returns a static graph for candidate source", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const strategy = `export function createStrategy() {
      return {
        update(_values, context) {
          if (context.candle.close > 100) {
            return [{
              kind: "order",
              positionSide: "long",
              action: "open",
              type: "market",
              timeframe: "1m",
            }];
          }
          return [];
        },
        applyOldState() {},
        getOldState() { return null; },
      };
    }`;
    const result = await requestJson(`${baseUrl}/workspace/strategy-flow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ strategy }),
    });

    assert.equal(result.response.status, 200);
    const graph = result.body.graph as {
      status: string;
      source_hash: string;
      nodes: Array<{ kind: string; label: string }>;
    };
    assert.equal(graph.status, "complete");
    assert.match(graph.source_hash, /^[a-f0-9]{64}$/);
    assert.ok(graph.nodes.some((node) => node.kind === "decision"));
    assert.ok(graph.nodes.some((node) => node.kind === "order"));
  });
});

test("workspace file PUT requires the current ETag and rejects stale writes", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const firstSave = await requestJson(`${baseUrl}/workspace/files/indicators`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": `"${revision}"`,
      },
      body: JSON.stringify({ content: "first draft" }),
    });
    assert.equal(firstSave.response.status, 200);
    assert.notEqual(firstSave.body.workspace_revision, revision);

    const staleSave = await requestJson(`${baseUrl}/workspace/files/strategy`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": `"${revision}"`,
      },
      body: JSON.stringify({ content: "must not be written" }),
    });
    assert.equal(staleSave.response.status, 409);

    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.equal(current.body.indicators, "first draft");
    assert.notEqual(current.body.strategy, "must not be written");
  });
});

test("concurrent workspace writes from one base revision cannot both succeed", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const save = (content: string) =>
      requestJson(`${baseUrl}/workspace/files/indicators`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "if-match": `"${revision}"`,
        },
        body: JSON.stringify({ content }),
      });

    const results = await Promise.all([save("first"), save("second")]);
    assert.deepEqual(
      results.map(({ response }) => response.status).sort(),
      [200, 409],
    );
    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.ok(["first", "second"].includes(String(current.body.indicators)));
  });
});

test("aggregator writes require an ETag and reject stale revisions", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const missingHeader = await requestJson(`${baseUrl}/workspace/aggregator`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timeframes: [5, 15] }),
    });
    assert.equal(missingHeader.response.status, 428);

    const saved = await requestJson(`${baseUrl}/workspace/aggregator`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": `"${initial.body.workspace_revision}"`,
      },
      body: JSON.stringify({ timeframes: [5, 15] }),
    });
    assert.equal(saved.response.status, 200);
    assert.notEqual(saved.body.workspace_revision, initial.body.workspace_revision);
  });
});

test("workspace batch PUT applies files and aggregator together or rejects stale revision", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const expectedRevision = String(initial.body.workspace_revision);
    const saved = await requestJson(`${baseUrl}/workspace/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: expectedRevision,
        files: {
          indicators: "indicator update",
          strategy: "strategy update",
        },
        aggregator: { timeframes: [5, 15] },
      }),
    });
    assert.equal(saved.response.status, 200);
    assert.notEqual(saved.body.workspace_revision, expectedRevision);

    const stale = await requestJson(`${baseUrl}/workspace/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: expectedRevision,
        files: { indicators: "partial overwrite" },
      }),
    });
    assert.equal(stale.response.status, 409);

    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.equal(current.body.indicators, "indicator update");
    assert.equal(current.body.strategy, "strategy update");
    assert.deepEqual(
      (current.body.aggregator as { timeframes: number[] }).timeframes,
      [5, 15],
    );
  });
});

test("validation returns the exact revision and rejects a stale target", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const valid = await requestJson(`${baseUrl}/workspace/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: revision }),
    });
    assert.equal(valid.response.status, 200);
    assert.equal(valid.body.valid, true);
    assert.equal(valid.body.validated_revision, revision);

    const changed = await requestJson(`${baseUrl}/workspace/files/indicators`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": `"${revision}"`,
      },
      body: JSON.stringify({ content: "changed after validation" }),
    });
    assert.equal(changed.response.status, 200);

    const staleValidation = await requestJson(`${baseUrl}/workspace/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: revision }),
    });
    assert.equal(staleValidation.response.status, 409);
  });
});

test("validation checks candidate indicators without changing the saved draft", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const originalIndicators = initial.body.indicators;

    const candidateValidation = await requestJson(`${baseUrl}/workspace/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: revision,
        indicators: "export function createIndicators( {",
      }),
    });

    assert.equal(candidateValidation.response.status, 200);
    assert.equal(candidateValidation.body.valid, false);
    assert.equal(candidateValidation.body.validated_revision, revision);
    assert.ok(Array.isArray(candidateValidation.body.errors));

    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.equal(current.body.workspace_revision, revision);
    assert.equal(current.body.indicators, originalIndicators);
  });
});

test("validation checks candidate strategies without changing the saved draft", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const originalStrategy = initial.body.strategy;

    const candidateValidation = await requestJson(`${baseUrl}/workspace/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: revision,
        strategy: "export function createStrategy( {",
      }),
    });

    assert.equal(candidateValidation.response.status, 200);
    assert.equal(candidateValidation.body.valid, false);
    assert.equal(candidateValidation.body.validated_revision, revision);
    assert.ok(Array.isArray(candidateValidation.body.errors));

    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.equal(current.body.workspace_revision, revision);
    assert.equal(current.body.strategy, originalStrategy);
  });
});

test("validation checks paired indicator and strategy candidates together", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const candidateValidation = await requestJson(`${baseUrl}/workspace/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: revision,
        indicators: "export function createIndicators(): BacktestIndicatorCalculator[] { return []; }",
        strategy: initial.body.strategy,
      }),
    });

    assert.equal(candidateValidation.response.status, 200);
    assert.equal(candidateValidation.body.valid, true);
    assert.equal(candidateValidation.body.validated_revision, revision);
    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.equal(current.body.workspace_revision, revision);
    assert.equal(current.body.indicators, initial.body.indicators);
    assert.equal(current.body.strategy, initial.body.strategy);
  });
});

test("preview checks candidate code against UI chart data without saving it", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const initial = await requestJson(`${baseUrl}/workspace/files`);
    const revision = String(initial.body.workspace_revision);
    const originalIndicators = initial.body.indicators;
    const candidatePreview = await requestJson(`${baseUrl}/workspace/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: revision,
        indicators: "export function createIndicators( {",
        cursor: 0,
        chart_bars: {
          "1m": [
            {
              completedAtIndex: 0,
              bar: {
                time: 1_700_000_000,
                open: 100,
                high: 101,
                low: 99,
                close: 100,
                volume: 1,
              },
            },
          ],
        },
      }),
    });

    assert.equal(candidatePreview.response.status, 422);
    assert.equal(candidatePreview.body.valid, false);
    assert.ok(Array.isArray(candidatePreview.body.errors));
    const current = await requestJson(`${baseUrl}/workspace/files`);
    assert.equal(current.body.workspace_revision, revision);
    assert.equal(current.body.indicators, originalIndicators);
  });
});

test("preview rejects a stale workspace revision before running a candidate", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const result = await requestJson(`${baseUrl}/workspace/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: "0".repeat(64),
        indicators: "export function createIndicators() { return []; }",
        cursor: 0,
        chart_bars: {
          "1m": [
            {
              completedAtIndex: 0,
              bar: {
                time: 1_700_000_000,
                open: 100,
                high: 101,
                low: 99,
                close: 100,
                volume: 1,
              },
            },
          ],
        },
      }),
    });
    assert.equal(result.response.status, 409);
  });
});

test("apply rejects a stale revision before contacting Master", async () => {
  await withWorkspaceServer(async (baseUrl) => {
    const result = await requestJson(`${baseUrl}/workspace/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_revision: "0".repeat(64),
        symbol: "BTCUSDT",
      }),
    });
    assert.equal(result.response.status, 409);
  });
});

test("server startup rolls back an interrupted draft batch transaction", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "workspace-recovery-"));
  const draftDir = join(workspaceDir, "drafts");
  const transactionDir = join(draftDir, ".txn-interrupted");
  await mkdir(transactionDir, { recursive: true });
  await writeFile(join(draftDir, "indicators.ts"), "partially committed");
  await writeFile(join(transactionDir, "backup-indicators.ts"), "previous source");
  await writeFile(
    join(transactionDir, "manifest.json"),
    JSON.stringify({
      version: 1,
      entries: [{ name: "indicators.ts", existed: true }],
    }),
  );

  const server = await createWorkspaceServer({ workspaceDir });
  assert.equal(
    await readFile(join(draftDir, "indicators.ts"), "utf8"),
    "previous source",
  );
  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
  await rm(workspaceDir, { recursive: true, force: true });
});
