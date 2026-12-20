import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { transform, transformSync } from "esbuild";
import { INDICATOR_VISUAL_TYPE_DECLARATIONS } from "@open-charts/visual";

import {
  hashUserSources,
  normalizeAggregatorTimeframes,
} from "./runtime.js";
import {
  previewRevisionInSandbox,
  validateRevisionInSandbox,
} from "./validator-client.js";
import { analyzeStrategyFlow } from "./strategy-flow.js";
import { parseTimeframes } from "../aggregator/candle-aggregator.js";
import { DEFAULT_CHART_TIMEFRAME } from "../indicators/catalog.js";

const WORKSPACE_DIR = process.env.BACKTEST_WORKSPACE_DIR
  ? process.env.BACKTEST_WORKSPACE_DIR
  : fileURLToPath(new URL("../../workspace/", import.meta.url));
const DEFAULT_VALIDATION_DIR = join(WORKSPACE_DIR, "validation");
const TSC_PATH = fileURLToPath(
  new URL("../../node_modules/typescript/bin/tsc", import.meta.url),
);
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_REQUEST_BYTES = MAX_SOURCE_BYTES * 12 + 64 * 1024;
const MAX_PREVIEW_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEW_BARS = 200_000;
const DEFAULT_SYMBOL = "BTCUSDT";
const TYPE_CHECK_TIMEOUT_MS = 30_000;
const PREVIEW_INDICATOR_SOURCE = `export function createStrategy() {
  return {
    update() { return []; },
    applyOldState() {},
    getOldState() { return null; },
  };
}`;

const DEFAULT_AGGREGATOR_TIMEFRAMES =
  process.env.AGGREGATOR_TIMEFRAMES === undefined
    ? [5, 15, 60]
    : parseTimeframes(process.env.AGGREGATOR_TIMEFRAMES).map(
        (duration) => duration / 60_000,
      );

interface WorkspaceDraft {
  files: Array<{ id: "indicators" | "strategy"; name: string }>;
  indicators: string;
  strategy: string;
  aggregator: { timeframes: number[] };
}

interface WorkspaceContext {
  draftDir: string;
  revisionDir: string;
  validationDir: string;
  lock: Promise<void>;
  unhealthy: boolean;
}

interface WorkspaceDraftChanges {
  files?: Partial<Record<"indicators" | "strategy", string>>;
  aggregator?: { timeframes: unknown };
}

interface WorkspaceRevisionInfo {
  workspace_revision: string;
  file_hashes: {
    indicators: string;
    strategy: string;
    aggregator: string;
  };
}

export async function runWorkspaceServer(): Promise<void> {
  const server = await createWorkspaceServer();
  const port = Number(process.env.WORKSPACE_PORT ?? 3101);
  const host = process.env.WORKSPACE_HOST ?? "127.0.0.1";

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  console.info(`Workspace API listening on http://${host}:${port}`);
}

export async function createWorkspaceServer(options: {
  workspaceDir?: string;
} = {}): Promise<Server> {
  const workspaceDir = options.workspaceDir ?? WORKSPACE_DIR;
  const context: WorkspaceContext = {
    draftDir: join(workspaceDir, "drafts"),
    revisionDir: join(workspaceDir, "revisions"),
    validationDir: join(workspaceDir, "validation"),
    lock: Promise.resolve(),
    unhealthy: false,
  };

  await Promise.all([
    mkdir(context.draftDir, { recursive: true }),
    mkdir(context.revisionDir, { recursive: true }),
    mkdir(context.validationDir, { recursive: true }),
  ]);
  await recoverDraftTransactions(context.draftDir);

  const server = createServer((request, response) => {
    void route(request, response, context).catch((error: unknown) => {
      sendJson(response, error instanceof WorkspaceHttpError ? error.status : 500, {
        error: error instanceof Error ? error.message : "Workspace error",
      });
    });
  });
  return server;
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  context: WorkspaceContext,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://workspace.local");
  if (url.pathname === "/workspace/files" && request.method === "GET") {
    const snapshot = await withWorkspaceLock(context, async () => {
      const draft = await readDraft(context);
      return { ...draft, ...workspaceRevisionInfo(draft) };
    });
    sendJson(response, 200, snapshot, {
      etag: quoteEtag(snapshot.workspace_revision),
    });
    return;
  }

  const visualsMatch =
    /^\/workspace\/revisions\/(builtin|[a-f0-9]{64})\/visuals$/.exec(
      url.pathname,
    );
  if (visualsMatch && request.method === "GET") {
    const revisionId = visualsMatch[1]!;
    try {
      const validation = await validateRevisionInSandbox(revisionId);
      if (!validation.ok) {
        throw new Error(validation.error ?? "Could not load revision visuals");
      }
      sendJson(response, 200, {
        revision_id: revisionId,
        indicators: validation.indicators,
      });
    } catch (error) {
      sendJson(response, 422, {
        error:
          error instanceof Error
            ? error.message
            : "Could not load revision visuals",
      });
    }
    return;
  }

  if (url.pathname === "/workspace/files" && request.method === "PUT") {
    const body = await readJsonBody(request);
    assertAllowedKeys(body, ["expected_revision", "files", "aggregator"]);
    if (!isSha256(body.expected_revision)) {
      throw new WorkspaceHttpError(400, "expected_revision must be a SHA-256 hash");
    }

    const changes: WorkspaceDraftChanges = {};
    if (body.files !== undefined) {
      if (!isRecord(body.files)) {
        throw new WorkspaceHttpError(400, "files must be an object");
      }
      assertAllowedKeys(body.files, ["indicators", "strategy"], "files");
      if (Object.keys(body.files).length === 0) {
        throw new WorkspaceHttpError(400, "files must include at least one source");
      }
      const files: NonNullable<WorkspaceDraftChanges["files"]> = {};
      for (const [name, content] of Object.entries(body.files)) {
        if (name !== "indicators" && name !== "strategy") {
          throw new WorkspaceHttpError(400, `Unsupported workspace file: ${name}`);
        }
        if (typeof content !== "string") {
          throw new WorkspaceHttpError(400, `${name} must be a string`);
        }
        assertSourceSize(content);
        files[name] = content;
      }
      if (Object.keys(files).length > 0) changes.files = files;
    }
    if (body.aggregator !== undefined) {
      if (!isRecord(body.aggregator)) {
        throw new WorkspaceHttpError(400, "aggregator must be an object");
      }
      assertAllowedKeys(body.aggregator, ["timeframes"], "aggregator");
      changes.aggregator = { timeframes: body.aggregator.timeframes };
    }
    if (!changes.files && !changes.aggregator) {
      throw new WorkspaceHttpError(400, "At least one workspace change is required");
    }

    const saved = await withWorkspaceLock(context, async () => {
      const current = await readDraft(context);
      assertWorkspaceRevision(current, body.expected_revision);
      if (changes.aggregator) {
        try {
          changes.aggregator = {
            timeframes: normalizeAggregatorTimeframes(
              changes.aggregator.timeframes,
            ),
          };
        } catch (error) {
          throw new WorkspaceHttpError(
            400,
            error instanceof Error ? error.message : "Invalid aggregator timeframes",
          );
        }
      }
      await writeDraftBatch(context, changes);
      const draft = await readDraft(context);
      return { ...draft, ...workspaceRevisionInfo(draft) };
    });
    sendJson(response, 200, { saved: true, ...saved }, {
      etag: quoteEtag(saved.workspace_revision),
    });
    return;
  }

  const fileMatch = /^\/workspace\/files\/(indicators|strategy)$/.exec(
    url.pathname,
  );
  if (fileMatch && request.method === "PUT") {
    const body = await readJsonBody(request);
    assertAllowedKeys(body, ["content"]);
    if (typeof body.content !== "string") {
      sendJson(response, 400, { error: "content must be a string" });
      return;
    }
    assertSourceSize(body.content);
    const expectedRevision = parseIfMatch(request);
    const saved = await withWorkspaceLock(context, async () => {
      const current = await readDraft(context);
      assertWorkspaceRevision(current, expectedRevision);
      await writeDraft(context.draftDir, fileMatch[1]!, body.content as string);
      const draft = await readDraft(context);
      return { ...draft, ...workspaceRevisionInfo(draft) };
    });
    sendJson(response, 200, { saved: true, file: fileMatch[1], ...saved }, {
      etag: quoteEtag(saved.workspace_revision),
    });
    return;
  }

  if (url.pathname === "/workspace/aggregator" && request.method === "PUT") {
    const body = await readJsonBody(request);
    assertAllowedKeys(body, ["timeframes"]);
    const expectedRevision = parseIfMatch(request);
    const saved = await withWorkspaceLock(context, async () => {
      const current = await readDraft(context);
      assertWorkspaceRevision(current, expectedRevision);
      let timeframes: number[];
      try {
        timeframes = normalizeAggregatorTimeframes(body.timeframes);
      } catch (error) {
        throw new WorkspaceHttpError(
          400,
          error instanceof Error ? error.message : "Invalid aggregator timeframes",
        );
      }
      await atomicWrite(
        join(context.draftDir, "aggregator.json"),
        JSON.stringify({ timeframes }),
      );
      const draft = await readDraft(context);
      return {
        aggregator: { timeframes },
        ...workspaceRevisionInfo(draft),
      };
    });
    sendJson(response, 200, { saved: true, ...saved }, {
      etag: quoteEtag(saved.workspace_revision),
    });
    return;
  }

  if (url.pathname === "/workspace/validate" && request.method === "POST") {
    const body = await readJsonBody(request);
    assertAllowedKeys(body, ["expected_revision", "indicators", "strategy"]);
    if (!isSha256(body.expected_revision)) {
      throw new WorkspaceHttpError(400, "expected_revision must be a SHA-256 hash");
    }
    for (const field of ["indicators", "strategy"] as const) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== "string") {
          throw new WorkspaceHttpError(400, `${field} must be a string`);
        }
        assertSourceSize(body[field]);
      }
    }
    const snapshot = await withWorkspaceLock(context, async () => {
      const draft = await readDraft(context);
      assertWorkspaceRevision(draft, body.expected_revision);
      return {
        indicators:
          typeof body.indicators === "string"
            ? body.indicators
            : draft.indicators,
        strategy:
          typeof body.strategy === "string" ? body.strategy : draft.strategy,
        aggregatorTimeframes: draft.aggregator.timeframes,
        validatedRevision: workspaceRevisionInfo(draft).workspace_revision,
      };
    });
    const errors = await validateSources(
      snapshot.indicators,
      snapshot.strategy,
      snapshot.aggregatorTimeframes,
      context.validationDir,
    );
    sendJson(response, 200, {
      validated_revision: snapshot.validatedRevision,
      valid: errors.length === 0,
      errors,
    });
    return;
  }

  if (url.pathname === "/workspace/strategy-flow" && request.method === "POST") {
    const body = await readJsonBody(request);
    assertAllowedKeys(body, ["strategy"]);
    if (typeof body.strategy !== "string") {
      throw new WorkspaceHttpError(400, "strategy must be a string");
    }
    assertSourceSize(body.strategy);
    sendJson(response, 200, { graph: analyzeStrategyFlow(body.strategy) });
    return;
  }

  if (url.pathname === "/workspace/preview" && request.method === "POST") {
    const body = await readJsonBody(request, MAX_PREVIEW_REQUEST_BYTES);
    assertAllowedKeys(body, [
      "expected_revision",
      "indicators",
      "cursor",
      "chart_bars",
    ]);
    if (!isSha256(body.expected_revision)) {
      throw new WorkspaceHttpError(400, "expected_revision must be a SHA-256 hash");
    }
    if (typeof body.indicators !== "string") {
      throw new WorkspaceHttpError(400, "indicators must be a string");
    }
    assertSourceSize(body.indicators);
    const previewInput = parsePreviewInput(body.cursor, body.chart_bars);
    const snapshot = await withWorkspaceLock(context, async () => {
      const draft = await readDraft(context);
      assertWorkspaceRevision(draft, body.expected_revision);
      return {
        draft,
        validatedRevision: workspaceRevisionInfo(draft).workspace_revision,
      };
    });
    const errors = await validateSources(
      body.indicators,
      snapshot.draft.strategy,
      snapshot.draft.aggregator.timeframes,
      context.validationDir,
    );
    if (errors.length > 0) {
      sendJson(response, 422, {
        valid: false,
        errors,
        validated_revision: snapshot.validatedRevision,
      });
      return;
    }

    const previewWorkspace = await mkdtemp(
      join(context.validationDir, "agent-preview-"),
    );
    const previewRevision = createHash("sha256")
      .update(randomUUID())
      .digest("hex");
    const previewRevisionDirectory = join(
      previewWorkspace,
      "revisions",
      previewRevision,
    );
    try {
      const [indicatorsModule, strategyModule] = await Promise.all([
        transform(body.indicators, {
          loader: "ts",
          format: "esm",
          target: "es2022",
        }),
        transform(PREVIEW_INDICATOR_SOURCE, {
          loader: "ts",
          format: "esm",
          target: "es2022",
        }),
      ]);
      await mkdir(previewRevisionDirectory, { recursive: true, mode: 0o700 });
      await Promise.all([
        writeFile(
          join(previewRevisionDirectory, "indicators.mjs"),
          indicatorsModule.code,
          { mode: 0o600 },
        ),
        writeFile(
          join(previewRevisionDirectory, "strategy.mjs"),
          strategyModule.code,
          { mode: 0o600 },
        ),
        writeFile(
          join(previewRevisionDirectory, "aggregator.json"),
          JSON.stringify(snapshot.draft.aggregator),
          { mode: 0o600 },
        ),
        writeFile(
          join(previewRevisionDirectory, "preview.json"),
          JSON.stringify(previewInput),
          { mode: 0o600 },
        ),
      ]);
      const preview = await previewRevisionInSandbox(
        previewRevision,
        previewWorkspace,
      );
      sendJson(response, 200, {
        validated_revision: snapshot.validatedRevision,
        cursor: previewInput.cursor,
        bars_processed: preview.bars_processed,
        indicators: preview.indicators,
        points: preview.points,
        markers: preview.markers,
      });
    } catch (error) {
      sendJson(response, 422, {
        error:
          error instanceof Error
            ? error.message
            : "Could not calculate the indicator preview",
      });
    } finally {
      await rm(previewWorkspace, { recursive: true, force: true }).catch(
        (error: unknown) => {
          console.error(
            `Could not remove temporary indicator preview: ${
              error instanceof Error ? error.message : "unknown error"
            }`,
          );
        },
      );
    }
    return;
  }

  if (url.pathname === "/workspace/apply" && request.method === "POST") {
    const body = await readJsonBody(request);
    assertAllowedKeys(body, ["expected_revision", "idempotency_key", "symbol"]);
    if (!isSha256(body.expected_revision)) {
      throw new WorkspaceHttpError(400, "expected_revision must be a SHA-256 hash");
    }
    const expectedRevision = body.expected_revision;
    const idempotencyKeyPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      body.idempotency_key !== undefined &&
      (typeof body.idempotency_key !== "string" ||
        !idempotencyKeyPattern.test(body.idempotency_key))
    ) {
      sendJson(response, 400, { error: "idempotency_key must be a UUID" });
      return;
    }
    const idempotencyKey =
      typeof body.idempotency_key === "string"
        ? body.idempotency_key
        : randomUUID();
    const draft = await withWorkspaceLock(context, async () => {
      const current = await readDraft(context);
      assertWorkspaceRevision(current, expectedRevision);
      return current;
    });
    const symbol =
      typeof body.symbol === "string" && body.symbol.trim()
        ? body.symbol.trim().toUpperCase()
        : await activeSymbol();
    const previousBacktest = await activeBacktest().catch(() => null);
    const errors = await validateSources(
      draft.indicators,
      draft.strategy,
      draft.aggregator.timeframes,
      context.validationDir,
    );
    if (errors.length > 0) {
      sendJson(response, 422, { error: "Validation failed", errors });
      return;
    }

    const revisionId = hashUserSources(
      draft.indicators,
      draft.strategy,
      draft.aggregator.timeframes,
    );
    await writeRevision(context.revisionDir, revisionId, draft);

    try {
      // Execute the revision smoke test in the isolated validator before
      // Master changes the active backtest.
      const validation = await validateRevisionInSandbox(revisionId);
      if (!validation.ok) {
        throw new Error(validation.error ?? "User code validation failed");
      }
      const backtest = await withWorkspaceLock(context, async () => {
        const current = await readDraft(context);
        assertWorkspaceRevision(current, expectedRevision);
        return createBacktest(symbol, revisionId, idempotencyKey);
      });
      sendJson(response, 200, { revision_id: revisionId, backtest });
    } catch (error) {
      if (error instanceof WorkspaceHttpError && error.status === 409) {
        sendJson(response, 409, { error: error.message });
        return;
      }
      // Activation is persisted before Master waits for the Engine's initial
      // state. If that wait or its response times out, reconcile the active
      // backtest before reporting failure so the UI does not roll back only
      // the draft while leaving the new revision active.
      const active = await activeBacktest().catch(() => null);
      if (
        active !== null &&
        active.backtest_id !== previousBacktest?.backtest_id &&
        active.revision_id === revisionId &&
        active.symbol === symbol
      ) {
        sendJson(response, 200, { revision_id: revisionId, backtest: active });
        return;
      }
      sendJson(response, active === null ? 503 : 422, {
        error:
          error instanceof Error
            ? error.message
            : "Could not activate this revision",
        ...(active === null ? { activation_unknown: true } : {}),
      });
    }
    return;
  }

  sendJson(response, 404, { error: "Workspace route not found" });
}

async function readDraft(context: WorkspaceContext): Promise<WorkspaceDraft> {
  const aggregator = await readAggregatorDraft(context.draftDir);
  const [indicators, strategy] = await Promise.all([
    readDraftFile(
      context.draftDir,
      "indicators",
      createDefaultIndicatorSource(),
    ),
    readDraftFile(context.draftDir, "strategy", createDefaultStrategySource()),
  ]);
  return {
    files: [
      { id: "indicators", name: "indicators.ts" },
      { id: "strategy", name: "strategy.ts" },
    ],
    indicators,
    strategy,
    aggregator,
  };
}

function workspaceRevisionInfo(draft: WorkspaceDraft): WorkspaceRevisionInfo {
  const fileHashes = {
    indicators: sha256(draft.indicators),
    strategy: sha256(draft.strategy),
    aggregator: sha256(JSON.stringify({ timeframes: draft.aggregator.timeframes })),
  };
  const canonicalEntries = [
    ["aggregator.json", fileHashes.aggregator],
    ["indicators.ts", fileHashes.indicators],
    ["strategy.ts", fileHashes.strategy],
  ];
  return {
    workspace_revision: sha256(JSON.stringify(canonicalEntries)),
    file_hashes: fileHashes,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function quoteEtag(revision: string): string {
  return `"${revision}"`;
}

function parseIfMatch(request: IncomingMessage): string {
  const value = request.headers["if-match"];
  if (typeof value !== "string") {
    throw new WorkspaceHttpError(428, "If-Match workspace revision is required");
  }
  const match = /^"([a-f0-9]{64})"$/.exec(value.trim());
  if (!match) {
    throw new WorkspaceHttpError(400, "If-Match must contain a strong workspace ETag");
  }
  return match[1]!;
}

function assertWorkspaceRevision(
  draft: WorkspaceDraft,
  expectedRevision: unknown,
): asserts expectedRevision is string {
  if (
    !isSha256(expectedRevision) ||
    workspaceRevisionInfo(draft).workspace_revision !== expectedRevision
  ) {
    throw new WorkspaceHttpError(409, "Workspace revision is stale");
  }
}

function assertSourceSize(content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_SOURCE_BYTES) {
    throw new WorkspaceHttpError(413, "Source file exceeds the 256 KiB limit");
  }
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  name = "request",
): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected) {
    throw new WorkspaceHttpError(400, `${name} contains unsupported field: ${unexpected}`);
  }
}

async function withWorkspaceLock<T>(
  context: WorkspaceContext,
  action: () => Promise<T>,
): Promise<T> {
  const previous = context.lock;
  let release!: () => void;
  context.lock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    if (context.unhealthy) {
      throw new WorkspaceHttpError(
        503,
        "Workspace draft is unavailable; restart the workspace service to recover",
      );
    }
    return await action();
  } finally {
    release();
  }
}

interface DraftTransactionManifest {
  version: 1;
  entries: Array<{ name: "indicators.ts" | "strategy.ts" | "aggregator.json"; existed: boolean }>;
}

async function writeDraftBatch(
  context: WorkspaceContext,
  changes: WorkspaceDraftChanges,
): Promise<void> {
  const { draftDir } = context;
  const contents = new Map<string, string>();
  if (changes.files?.indicators !== undefined) {
    contents.set("indicators.ts", changes.files.indicators);
  }
  if (changes.files?.strategy !== undefined) {
    contents.set("strategy.ts", changes.files.strategy);
  }
  if (changes.aggregator !== undefined) {
    contents.set(
      "aggregator.json",
      JSON.stringify({
        timeframes: normalizeAggregatorTimeframes(changes.aggregator.timeframes),
      }),
    );
  }
  if (contents.size === 0) {
    throw new WorkspaceHttpError(400, "At least one workspace change is required");
  }

  const transactionDir = join(draftDir, `.txn-${randomUUID()}`);
  const entries: DraftTransactionManifest["entries"] = [];
  await mkdir(transactionDir, { recursive: false });
  let manifestWritten = false;
  try {
    for (const [name, content] of contents) {
      const target = join(draftDir, name);
      let existed = true;
      try {
        const previous = await readFile(target);
        await writeFile(join(transactionDir, `backup-${name}`), previous, {
          mode: 0o600,
        });
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") throw error;
        existed = false;
      }
      await writeFile(join(transactionDir, `staged-${name}`), content, {
        encoding: "utf8",
        mode: 0o600,
      });
      entries.push({
        name: name as DraftTransactionManifest["entries"][number]["name"],
        existed,
      });
    }

    const manifest: DraftTransactionManifest = { version: 1, entries };
    await atomicWrite(
      join(transactionDir, "manifest.json"),
      JSON.stringify(manifest),
    );
    manifestWritten = true;

    for (const { name } of entries) {
      await rename(join(transactionDir, `staged-${name}`), join(draftDir, name));
    }
    await rm(transactionDir, { recursive: true, force: true });
  } catch (error) {
    if (manifestWritten) {
      try {
        await rollbackDraftTransaction(draftDir, transactionDir, {
          version: 1,
          entries,
        });
      } catch (rollbackError) {
        context.unhealthy = true;
        throw new Error(
          `Draft batch failed and rollback requires service recovery: ${
            rollbackError instanceof Error
              ? rollbackError.message
              : "unknown rollback error"
          }`,
        );
      }
    } else {
      await rm(transactionDir, { recursive: true, force: true });
    }
    throw error;
  }
}

async function recoverDraftTransactions(draftDir: string): Promise<void> {
  const children = await readdir(draftDir, { withFileTypes: true });
  for (const child of children) {
    if (!child.isDirectory() || !child.name.startsWith(".txn-")) continue;
    const transactionDir = join(draftDir, child.name);
    let manifest: DraftTransactionManifest;
    try {
      manifest = JSON.parse(
        await readFile(join(transactionDir, "manifest.json"), "utf8"),
      ) as DraftTransactionManifest;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        await rm(transactionDir, { recursive: true, force: true });
        continue;
      }
      throw new Error(`Could not recover draft transaction ${child.name}`);
    }
    if (
      manifest.version !== 1 ||
      !Array.isArray(manifest.entries) ||
      manifest.entries.some(
        (entry) =>
          !isRecord(entry) ||
          !["indicators.ts", "strategy.ts", "aggregator.json"].includes(
            String(entry.name),
          ) ||
          typeof entry.existed !== "boolean",
      )
    ) {
      throw new Error(`Invalid draft transaction manifest ${child.name}`);
    }
    await rollbackDraftTransaction(draftDir, transactionDir, manifest);
  }
}

async function rollbackDraftTransaction(
  draftDir: string,
  transactionDir: string,
  manifest: DraftTransactionManifest,
): Promise<void> {
  for (const entry of [...manifest.entries].reverse()) {
    const target = join(draftDir, entry.name);
    if (entry.existed) {
      const backup = await readFile(join(transactionDir, `backup-${entry.name}`));
      await atomicWrite(target, backup.toString("utf8"));
    } else {
      await rm(target, { force: true });
    }
  }
  await rm(transactionDir, { recursive: true, force: true });
}

export function createDefaultIndicatorSource(): string {
  return `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [];
}
`;
}

export function createDefaultStrategySource(): string {
  return `// Define a strategy using the indicators in indicators.ts.
export function createStrategy(): BacktestStrategy {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}
`;
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

async function readAggregatorDraft(
  draftDir: string,
): Promise<{ timeframes: number[] }> {
  try {
    const raw = await readFile(join(draftDir, "aggregator.json"), "utf8");
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) throw new Error("Invalid aggregator draft");
    return { timeframes: normalizeAggregatorTimeframes(value.timeframes) };
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { timeframes: [...DEFAULT_AGGREGATOR_TIMEFRAMES] };
    }
    throw error;
  }
}

async function readDraftFile(
  draftDir: string,
  name: "indicators" | "strategy",
  fallback: string,
): Promise<string> {
  try {
    return await readFile(join(draftDir, `${name}.ts`), "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeDraft(
  draftDir: string,
  name: string,
  content: string,
): Promise<void> {
  const destination = join(draftDir, `${name}.ts`);
  await atomicWrite(destination, content);
}

async function writeRevision(
  revisionDir: string,
  revisionId: string,
  draft: WorkspaceDraft,
): Promise<void> {
  const destination = join(revisionDir, revisionId);
  const temporary = join(revisionDir, `.tmp-${revisionId}-${randomUUID()}`);
  await mkdir(temporary, { recursive: true });
  try {
    const [indicatorsJavaScript, strategyJavaScript] = await Promise.all([
      transpile(draft.indicators),
      transpile(draft.strategy),
    ]);
    await Promise.all([
      writeFile(join(temporary, "indicators.ts"), draft.indicators, {
        mode: 0o600,
      }),
      writeFile(join(temporary, "strategy.ts"), draft.strategy, {
        mode: 0o600,
      }),
      writeFile(
        join(temporary, "aggregator.json"),
        JSON.stringify({
          timeframes: normalizeAggregatorTimeframes(draft.aggregator.timeframes),
        }),
        { mode: 0o600 },
      ),
      writeFile(
        join(temporary, "indicators.mjs"),
        indicatorsJavaScript,
        { mode: 0o600 },
      ),
      writeFile(
        join(temporary, "strategy.mjs"),
        strategyJavaScript,
        { mode: 0o600 },
      ),
    ]);
    try {
      await readFile(join(destination, "indicators.mjs"));
      await rm(temporary, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export async function validateSources(
  indicators: string,
  strategy: string,
  aggregatorTimeframes: unknown = DEFAULT_AGGREGATOR_TIMEFRAMES,
  validationDirectory = DEFAULT_VALIDATION_DIR,
): Promise<string[]> {
  let timeframes: number[];
  try {
    timeframes = normalizeAggregatorTimeframes(aggregatorTimeframes);
  } catch (error) {
    return [
      error instanceof Error ? `Aggregator: ${error.message}` : "Invalid aggregator timeframes",
    ];
  }
  const errors = sourceDiagnostics(indicators, strategy);
  if (errors.length > 0) return errors;

  const directory = await mkdtemp(join(validationDirectory, "validate-"));
  try {
    await Promise.all([
      writeFile(join(directory, "indicators.ts"), indicators, { mode: 0o600 }),
      writeFile(join(directory, "strategy.ts"), strategy, { mode: 0o600 }),
      writeFile(
        join(directory, "aggregator.json"),
        JSON.stringify({ timeframes }),
        { mode: 0o600 },
      ),
      writeFile(
        join(directory, "backtest-sdk.d.ts"),
        backtestSdkTypes(timeframes),
        { mode: 0o600 },
      ),
      writeFile(
        join(directory, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            skipLibCheck: true,
            types: [],
          },
          files: ["backtest-sdk.d.ts", "indicators.ts", "strategy.ts"],
        }),
        { mode: 0o600 },
      ),
    ]);
    const result = await runTypeScriptCheck(directory);
    return result.length === 0
      ? []
      : result.map((line) => `TypeScript: ${line}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function backtestSdkTypes(timeframes: readonly number[]): string {
  const allowedTimeframes = [
    DEFAULT_CHART_TIMEFRAME,
    ...timeframes.map(formatTimeframe),
  ].map((timeframe) => JSON.stringify(timeframe));
  const timeframeType =
    allowedTimeframes.length === 0 ? "never" : allowedTimeframes.join(" | ");
  return `
type BacktestTimeframe = ${timeframeType};
interface BacktestBar {
  time: number; open: number; high: number; low: number; close: number; volume: number;
}
interface BacktestIndicatorValue {
  name: string; timeframe: BacktestTimeframe; value: number | null; completedAtIndex: number;
}
type BacktestPositionSide = "long" | "short";
type BacktestPositionAction = "open" | "add" | "reduce" | "close";
interface BacktestPortfolioPosition {
  quantity: number; averageEntryPrice: number | null; lotCount: number;
  notional: number; unrealizedPnl: number; stopLossPrices: number[];
}
interface BacktestPortfolioSnapshot {
  initialCash: number; cash: number; availableCash: number;
  reservedCollateral: number; equity: number; realizedPnl: number;
  unrealizedPnl: number; grossExposure: number; netExposure: number;
  closedTrades: number; long: BacktestPortfolioPosition;
  short: BacktestPortfolioPosition;
}
interface BacktestStrategyFill {
  orderId: string; signalId: string; positionSide: BacktestPositionSide;
  action: "buy" | "sell"; effect: BacktestPositionAction; index: number;
  price: number; quantity: number; tradePnl: number | null;
  reason?: "stop-loss" | "margin-liquidation";
}
interface BacktestStrategyContext {
  index: number; symbol: string; candle: BacktestBar;
  portfolio: Readonly<BacktestPortfolioSnapshot>;
  fills: readonly BacktestStrategyFill[];
}
type BacktestIndicatorMarkerShape =
  | "arrowUp"
  | "arrowDown"
  | "circle"
  | "diamond";
type BacktestIndicatorMarkerVariant = "filled" | "outline";
interface BacktestIndicatorMarkerOptions {
  shape: BacktestIndicatorMarkerShape;
  color: string;
  label?: string;
  variant?: BacktestIndicatorMarkerVariant;
  offset?: number;
}
type BacktestIndicatorMarker =
  | (BacktestIndicatorMarkerOptions & {
      position: "atPrice";
      price: number;
    })
  | (BacktestIndicatorMarkerOptions & {
      position: "aboveBar" | "belowBar";
      price?: number;
    });
interface BacktestIndicatorCalculator {
  name: string;
  timeframe: BacktestTimeframe;
  visual?: BacktestIndicatorVisual;
  update(bar: BacktestBar, previousState: unknown): {
    value: number | null; state: unknown; markers?: readonly BacktestIndicatorMarker[];
  };
}
${INDICATOR_VISUAL_TYPE_DECLARATIONS}
interface BacktestOrderIntentBase {
  kind: "order"; id: string; strategy: string;
  type: "market" | "limit" | "stop"; timeframe: BacktestTimeframe;
  completedAtIndex: number; cashFraction?: number;
  notionalFraction?: number; price?: number; stopLossPercent?: number;
  fastValue?: number; slowValue?: number;
}
type BacktestOrderIntent = BacktestOrderIntentBase & (
  | {
      positionSide: BacktestPositionSide; action: "open" | "add";
      quantity?: number;
      side?: never; effect?: never;
    }
  | {
      positionSide: BacktestPositionSide; action: "reduce";
      quantity: number;
      side?: never; effect?: never;
    }
  | {
      positionSide: BacktestPositionSide; action: "close";
      quantity?: never;
      side?: never; effect?: never;
    }
  | {
      side: "buy"; effect: "open" | "add";
      quantity?: number;
      positionSide?: never; action?: never;
    }
  | {
      side: "sell"; effect: "reduce";
      quantity: number;
      positionSide?: never; action?: never;
    }
  | {
      side: "sell"; effect: "close";
      quantity?: never;
      positionSide?: never; action?: never;
    }
);
interface BacktestStrategyExecutionConfig {
  pyramiding?: {
    enabled?: boolean; maxEntries?: number; entryCashFraction?: number;
    entryNotionalFraction?: number;
  };
  margin?: {
    initialMarginFraction?: number; maintenanceMarginFraction?: number;
  };
}
interface BacktestStrategy {
  update(
    values: readonly BacktestIndicatorValue[],
    context: BacktestStrategyContext,
  ): BacktestOrderIntent[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
  execution?: BacktestStrategyExecutionConfig;
}
`;
}

async function runTypeScriptCheck(directory: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSC_PATH, "--project", directory], {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, TYPE_CHECK_TIMEOUT_MS);
    timeout.unref();
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      const output = Buffer.concat([...stdout, ...stderr])
        .toString("utf8")
        .trim();
      if (code === 0) {
        resolve([]);
      } else if (code === null) {
        resolve(["type check timed out"]);
      } else {
        resolve(output ? output.split(/\r?\n/) : [`tsc exited with code ${code}`]);
      }
    });
  });
}

function sourceDiagnostics(indicators: string, strategy: string): string[] {
  const errors = [
    ...sourceDiagnosticsForFile(indicators, "indicators.ts"),
    ...sourceDiagnosticsForFile(strategy, "strategy.ts"),
  ];
  return errors;
}

function sourceDiagnosticsForFile(source: string, fileName: string): string[] {
  const diagnostics: string[] = [];
  if (
    /^\s*import\s/m.test(source) ||
    /\bimport\s*\(/.test(source) ||
    /^\s*export\s+.*\sfrom\s/m.test(source)
  ) {
    diagnostics.push(
      `${fileName}: runtime imports/re-exports are not supported; keep the module self-contained`,
    );
  }
  const factory =
    fileName === "indicators.ts" ? "createIndicators" : "createStrategy";
  if (
    !new RegExp(`export\\s+function\\s+${factory}\\s*\\(`).test(source) &&
    !new RegExp(`export\\s+const\\s+${factory}\\s*=`).test(source)
  ) {
    diagnostics.push(`${fileName}: export the required ${factory}() function`);
  }
  try {
    transformSync(source, { loader: "ts", format: "esm", target: "es2022" });
  } catch (error) {
    if (error && typeof error === "object" && "errors" in error) {
      const esbuildErrors = (error as { errors: Array<{ text: string; location?: { line: number; column: number } }> }).errors;
      diagnostics.push(
        ...esbuildErrors.map(({ text, location }) =>
          location
            ? `${fileName}:${location.line}:${location.column + 1}: ${text}`
            : `${fileName}: ${text}`,
        ),
      );
    } else {
      diagnostics.push(
        `${fileName}: ${error instanceof Error ? error.message : "Syntax error"}`,
      );
    }
  }
  return diagnostics;
}

async function transpile(source: string): Promise<string> {
  const result = await transform(source, {
    loader: "ts",
    format: "esm",
    target: "es2022",
  });
  return result.code;
}

async function activeSymbol(): Promise<string> {
  const active = await activeBacktest();
  return active?.symbol ?? DEFAULT_SYMBOL;
}

async function activeBacktest(): Promise<{
  [key: string]: unknown;
  backtest_id: string | null;
  revision_id: string;
  symbol: string | null;
} | null> {
  const response = await fetch(`${masterUrl()}/master/status`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Could not read the active backtest");
  const body: unknown = await response.json();
  if (
    !isRecord(body) ||
    (body.backtest_id !== null && typeof body.backtest_id !== "string") ||
    typeof body.revision_id !== "string" ||
    (body.symbol !== null && typeof body.symbol !== "string")
  ) {
    return null;
  }
  return body as {
    [key: string]: unknown;
    backtest_id: string | null;
    revision_id: string;
    symbol: string | null;
  };
}

async function createBacktest(
  symbol: string,
  revisionId: string,
  idempotencyKey: string,
): Promise<unknown> {
  const response = await fetch(`${masterUrl()}/master/create-backtest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      symbol,
      revision_id: revisionId,
      idempotency_key: idempotencyKey,
    }),
    signal: AbortSignal.timeout(35_000),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === "string"
        ? body.error
        : `Master returned HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

function masterUrl(): string {
  return process.env.MASTER_URL ?? "http://127.0.0.1:3000";
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_REQUEST_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) {
      throw new WorkspaceHttpError(413, "Request body exceeds the allowed size");
    }
    chunks.push(buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new WorkspaceHttpError(400, "Request body must be valid JSON");
  }
  if (!isRecord(value)) {
    throw new WorkspaceHttpError(400, "Request body must be a JSON object");
  }
  return value;
}

interface PreviewChartBar {
  completedAtIndex: number;
  bar: {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  };
}

interface IndicatorPreviewInput {
  cursor: number;
  chart_bars: Record<string, PreviewChartBar[]>;
}

function parsePreviewInput(
  cursorValue: unknown,
  chartBarsValue: unknown,
): IndicatorPreviewInput {
  if (
    !Number.isSafeInteger(cursorValue) ||
    (cursorValue as number) < 0 ||
    !isRecord(chartBarsValue) ||
    !Array.isArray(chartBarsValue["1m"])
  ) {
    throw new WorkspaceHttpError(
      400,
      "Preview requires a cursor and the UI's 1m chart bars",
    );
  }
  const cursor = cursorValue as number;
  const chart_bars: Record<string, PreviewChartBar[]> = {};
  let totalBars = 0;
  for (const [timeframe, rawBars] of Object.entries(chartBarsValue)) {
    if (!/^(?:1m|[1-9]\d*(?:m|h|d))$/.test(timeframe) || !Array.isArray(rawBars)) {
      throw new WorkspaceHttpError(400, "Preview chart timeframe data is invalid");
    }
    const bars: PreviewChartBar[] = [];
    let previousIndex = -1;
    for (const rawBar of rawBars) {
      if (
        !isRecord(rawBar) ||
        !Number.isSafeInteger(rawBar.completedAtIndex) ||
        (rawBar.completedAtIndex as number) < 0 ||
        (rawBar.completedAtIndex as number) > cursor ||
        (rawBar.completedAtIndex as number) < previousIndex ||
        !isRecord(rawBar.bar)
      ) {
        throw new WorkspaceHttpError(400, "Preview chart bars are invalid");
      }
      const { time, open, high, low, close, volume } = rawBar.bar;
      if (
        !Number.isSafeInteger(time) ||
        ![open, high, low, close, volume].every(
          (value) => typeof value === "number" && Number.isFinite(value),
        ) ||
        (high as number) < Math.max(open as number, close as number) ||
        (low as number) > Math.min(open as number, close as number) ||
        (high as number) < (low as number) ||
        (volume as number) < 0
      ) {
        throw new WorkspaceHttpError(400, "Preview chart OHLCV data is invalid");
      }
      previousIndex = rawBar.completedAtIndex as number;
      bars.push({
        completedAtIndex: previousIndex,
        bar: {
          time: time as number,
          open: open as number,
          high: high as number,
          low: low as number,
          close: close as number,
          volume: volume as number,
        },
      });
      totalBars += 1;
      if (totalBars > MAX_PREVIEW_BARS) {
        throw new WorkspaceHttpError(
          413,
          `Preview is limited to ${MAX_PREVIEW_BARS} chart bars`,
        );
      }
    }
    chart_bars[timeframe] = bars;
  }
  const sourceBars = chart_bars["1m"]!;
  if (
    sourceBars.length !== cursor + 1 ||
    sourceBars.some((bar, index) => bar.completedAtIndex !== index)
  ) {
    throw new WorkspaceHttpError(
      400,
      "Preview data must include the same complete 1m history as the chart",
    );
  }
  return { cursor, chart_bars };
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

class WorkspaceHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceHttpError";
  }
}
