import {
  parseIndicatorVisual,
  type IndicatorVisual,
  type IndicatorVisualEntry,
} from "@open-charts/visual";
import type {
  IndicatorMarker,
  IndicatorValuePoint,
  MasterView,
} from "@/services/master";
import type { AggregatedOhlcvBar } from "@/services/aggregateOhlcv";

export type WorkspaceFileId = "indicators" | "strategy";

export interface WorkspaceDraft {
  files: Array<{ id: WorkspaceFileId; name: string }>;
  indicators: string;
  strategy: string;
  aggregator: WorkspaceAggregator;
  workspace_revision: string;
  file_hashes: {
    indicators: string;
    strategy: string;
    aggregator: string;
  };
}

export interface WorkspaceAggregator {
  /** Aggregation durations in whole minutes; source candles remain 1m. */
  timeframes: number[];
}

export interface WorkspaceValidation {
  valid: boolean;
  errors: string[];
  validated_revision: string;
}

export interface WorkspaceIndicatorPreview {
  validated_revision: string;
  cursor: number;
  bars_processed: number;
  indicators: Array<{
    name: string;
    timeframe: string;
    visual?: IndicatorVisual;
  }>;
  points: Array<IndicatorValuePoint & { time: number }>;
  markers: IndicatorMarker[];
}

export type StrategyFlowNodeKind =
  | "start"
  | "decision"
  | "action"
  | "order"
  | "end"
  | "unsupported";

export interface StrategyFlowNode {
  id: string;
  kind: StrategyFlowNodeKind;
  label: string;
  source_line?: number;
}

export interface StrategyFlowGraph {
  version: 1;
  source_hash: string;
  status: "complete" | "partial";
  entry: string;
  nodes: StrategyFlowNode[];
  edges: Array<{ from: string; to: string; label?: string }>;
  warnings: string[];
}

export interface WorkspaceApplyResult {
  revision_id: string;
  backtest: MasterView;
}

let currentWorkspaceRevision: string | null = null;

export async function loadIndicatorVisuals(
  revisionId: string,
): Promise<IndicatorVisualEntry[]> {
  if (revisionId === "builtin") return [];
  if (!/^[a-f0-9]{64}$/.test(revisionId)) {
    throw new Error("Invalid visual revision ID");
  }

  const value: unknown = await requestJson(
    `/workspace/revisions/${revisionId}/visuals`,
  );
  if (
    !isRecord(value) ||
    value.revision_id !== revisionId ||
    !Array.isArray(value.indicators)
  ) {
    throw new Error("Invalid visual manifest");
  }
  return value.indicators.map(parseIndicatorVisualEntry);
}

export async function getWorkspaceDraft(): Promise<WorkspaceDraft> {
  const value: unknown = await requestJson("/workspace/files");
  if (
    !isRecord(value) ||
    typeof value.indicators !== "string" ||
    typeof value.strategy !== "string" ||
    !isSha256(value.workspace_revision) ||
    !isRecord(value.file_hashes) ||
    !isSha256(value.file_hashes.indicators) ||
    !isSha256(value.file_hashes.strategy) ||
    !isSha256(value.file_hashes.aggregator) ||
    !isRecord(value.aggregator) ||
    !Array.isArray(value.aggregator.timeframes) ||
    !value.aggregator.timeframes.every(
      (timeframe) => Number.isSafeInteger(timeframe) && timeframe > 1,
    )
  ) {
    throw new Error("Invalid workspace draft");
  }
  const files = Array.isArray(value.files)
    ? value.files.filter(isWorkspaceFile)
    : [];
  currentWorkspaceRevision = value.workspace_revision;
  return {
    files,
    indicators: value.indicators,
    strategy: value.strategy,
    aggregator: {
      timeframes: value.aggregator.timeframes as number[],
    },
    workspace_revision: value.workspace_revision,
    file_hashes: {
      indicators: value.file_hashes.indicators,
      strategy: value.file_hashes.strategy,
      aggregator: value.file_hashes.aggregator,
    },
  };
}

export async function saveWorkspaceBatch(
  files: Partial<Record<WorkspaceFileId, string>>,
  aggregator?: WorkspaceAggregator,
): Promise<void> {
  const expectedRevision = await requireWorkspaceRevision();
  const changes = Object.fromEntries(
    Object.entries(files).filter(
      (entry): entry is [WorkspaceFileId, string] =>
        entry[1] !== undefined,
    ),
  ) as Partial<Record<WorkspaceFileId, string>>;
  if (Object.keys(changes).length === 0 && !aggregator) return;

  const result = await requestJson<WorkspaceRevisionResponse>("/workspace/files", {
    method: "PUT",
    body: JSON.stringify({
      expected_revision: expectedRevision,
      ...(Object.keys(changes).length > 0 ? { files: changes } : {}),
      ...(aggregator ? { aggregator } : {}),
    }),
  });
  updateWorkspaceRevision(result);
}

export async function saveWorkspaceFile(
  file: WorkspaceFileId,
  content: string,
): Promise<void> {
  const expectedRevision = await requireWorkspaceRevision();
  await requestJson(`/workspace/files/${file}`, {
    method: "PUT",
    body: JSON.stringify({ content }),
    headers: { "If-Match": `"${expectedRevision}"` },
  }).then(updateWorkspaceRevision);
}

export async function saveWorkspaceAggregator(
  aggregator: WorkspaceAggregator,
): Promise<void> {
  const expectedRevision = await requireWorkspaceRevision();
  await requestJson("/workspace/aggregator", {
    method: "PUT",
    body: JSON.stringify(aggregator),
    headers: { "If-Match": `"${expectedRevision}"` },
  }).then(updateWorkspaceRevision);
}

export async function validateWorkspace(): Promise<WorkspaceValidation> {
  const expectedRevision = await requireWorkspaceRevision();
  const result = await requestJson<WorkspaceValidation>("/workspace/validate", {
    method: "POST",
    body: JSON.stringify({ expected_revision: expectedRevision }),
  });
  if (result.validated_revision !== expectedRevision) {
    throw new Error("Engine validated a different workspace revision.");
  }
  return result;
}

export async function previewWorkspaceIndicators(
  expectedRevision: string,
  indicators: string,
  cursor: number,
  chartBars: Record<string, AggregatedOhlcvBar[]>,
): Promise<WorkspaceIndicatorPreview> {
  const value: unknown = await requestJson("/workspace/preview", {
    method: "POST",
    body: JSON.stringify({
      expected_revision: expectedRevision,
      indicators,
      cursor,
      chart_bars: chartBars,
    }),
    signal: AbortSignal.timeout(180_000),
  });
  if (
    !isRecord(value) ||
    !isSha256(value.validated_revision) ||
    value.validated_revision !== expectedRevision ||
    value.cursor !== cursor ||
    !Number.isSafeInteger(value.bars_processed) ||
    !Array.isArray(value.indicators) ||
    !Array.isArray(value.points) ||
    !Array.isArray(value.markers)
  ) {
    throw new Error("Engine returned an invalid indicator preview.");
  }
  const preview: WorkspaceIndicatorPreview = {
    validated_revision: value.validated_revision,
    cursor,
    bars_processed: value.bars_processed as number,
    indicators: value.indicators.map(parsePreviewIndicator),
    points: value.points.map((point) => parsePreviewPoint(point, cursor)),
    markers: value.markers.map(parsePreviewMarker),
  };
  return preview;
}

export async function analyzeWorkspaceStrategyFlow(
  strategy: string,
  signal?: AbortSignal,
): Promise<StrategyFlowGraph> {
  const value: unknown = await requestJson("/workspace/strategy-flow", {
    method: "POST",
    body: JSON.stringify({ strategy }),
    ...(signal ? { signal } : {}),
  });
  if (!isRecord(value) || !isRecord(value.graph)) {
    throw new Error("Engine returned an invalid strategy flow response.");
  }

  const graph = parseStrategyFlowGraph(value.graph);
  if (graph.source_hash !== (await sha256Hex(strategy))) {
    throw new Error("Engine analyzed a different strategy source.");
  }
  return graph;
}

export async function applyWorkspace(
  symbol?: string,
  idempotencyKey = crypto.randomUUID(),
): Promise<WorkspaceApplyResult> {
  const body = JSON.stringify({
    ...(symbol ? { symbol } : {}),
    idempotency_key: idempotencyKey,
    expected_revision: await requireWorkspaceRevision(),
  });
  const request = () =>
    requestJson<WorkspaceApplyResult>("/workspace/apply", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(50_000),
    });
  try {
    return await request();
  } catch (error) {
    if (error instanceof WorkspaceError && (error.status ?? 0) < 500) {
      throw error;
    }
    // The server may have applied the revision before a connection timeout.
    // Reusing the same key makes the retry resolve that activation instead of
    // creating a second backtest.
    try {
      return await request();
    } catch (retryError) {
      if (retryError instanceof WorkspaceError && retryError.status === 503) {
        throw retryError;
      }
      throw error;
    }
  }
}

async function requireWorkspaceRevision(): Promise<string> {
  if (!currentWorkspaceRevision) await getWorkspaceDraft();
  if (!currentWorkspaceRevision) {
    throw new Error("Workspace revision is unavailable; reload the draft.");
  }
  return currentWorkspaceRevision;
}

interface WorkspaceRevisionResponse {
  workspace_revision: string;
  file_hashes: {
    indicators: string;
    strategy: string;
    aggregator: string;
  };
}

function updateWorkspaceRevision(value: unknown): void {
  if (
    !isRecord(value) ||
    !isSha256(value.workspace_revision) ||
    !isRecord(value.file_hashes) ||
    !isSha256(value.file_hashes.indicators) ||
    !isSha256(value.file_hashes.strategy) ||
    !isSha256(value.file_hashes.aggregator)
  ) {
    throw new Error("Workspace response did not include a valid revision.");
  }
  currentWorkspaceRevision = value.workspace_revision;
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    signal: init.signal ?? AbortSignal.timeout(35_000),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(value) && typeof value.error === "string"
        ? value.error
        : `Workspace responded with HTTP ${response.status}`;
    const errors =
      isRecord(value) && Array.isArray(value.errors)
        ? value.errors.filter((entry): entry is string => typeof entry === "string")
        : [];
    throw new WorkspaceError(message, errors, response.status);
  }
  return value as T;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly diagnostics: string[] = [],
    readonly status?: number,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function parseIndicatorVisualEntry(
  value: unknown,
): IndicatorVisualEntry {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.timeframe !== "string" ||
    !isRecord(value.visual)
  ) {
    throw new Error("Invalid indicator visual entry");
  }

  return {
    name: value.name,
    timeframe: value.timeframe,
    visual: parseIndicatorVisual(value.visual),
  };
}

function parsePreviewIndicator(value: unknown): WorkspaceIndicatorPreview["indicators"][number] {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.timeframe !== "string"
  ) {
    throw new Error("Engine returned invalid indicator preview metadata.");
  }
  return {
    name: value.name,
    timeframe: value.timeframe,
    ...(value.visual === undefined
      ? {}
      : { visual: parseIndicatorVisual(value.visual) }),
  };
}

function parsePreviewPoint(
  value: unknown,
  cursor: number,
): IndicatorValuePoint & { time: number } {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.timeframe !== "string" ||
    (value.value !== null &&
      (typeof value.value !== "number" || !Number.isFinite(value.value))) ||
    !Number.isSafeInteger(value.completedAtIndex) ||
    (value.completedAtIndex as number) < 0 ||
    (value.completedAtIndex as number) > cursor ||
    !Number.isSafeInteger(value.time)
  ) {
    throw new Error("Engine returned an invalid indicator preview point.");
  }
  return {
    name: value.name,
    timeframe: value.timeframe,
    value: value.value as number | null,
    completedAtIndex: value.completedAtIndex as number,
    time: value.time as number,
  };
}

function parsePreviewMarker(value: unknown): IndicatorMarker {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.timeframe !== "string" ||
    !Number.isSafeInteger(value.completedAtIndex) ||
    !Number.isSafeInteger(value.time) ||
    (value.position !== "aboveBar" &&
      value.position !== "belowBar" &&
      value.position !== "atPrice") ||
    (value.shape !== "arrowUp" &&
      value.shape !== "arrowDown" &&
      value.shape !== "circle" &&
      value.shape !== "diamond") ||
    typeof value.color !== "string"
  ) {
    throw new Error("Engine returned an invalid indicator preview marker.");
  }
  return {
    id: value.id,
    name: value.name,
    timeframe: value.timeframe,
    completedAtIndex: value.completedAtIndex as number,
    position: value.position,
    shape: value.shape,
    color: value.color,
    time: value.time as number,
    ...(typeof value.price === "number" ? { price: value.price } : {}),
    ...(typeof value.label === "string" ? { label: value.label } : {}),
    ...(value.variant === "filled" || value.variant === "outline"
      ? { variant: value.variant }
      : {}),
    ...(typeof value.offset === "number" ? { offset: value.offset } : {}),
  } as IndicatorMarker;
}

function parseStrategyFlowGraph(value: Record<string, unknown>): StrategyFlowGraph {
  const nodeKinds = new Set<StrategyFlowNodeKind>([
    "start",
    "decision",
    "action",
    "order",
    "end",
    "unsupported",
  ]);
  if (
    value.version !== 1 ||
    !isSha256(value.source_hash) ||
    (value.status !== "complete" && value.status !== "partial") ||
    typeof value.entry !== "string" ||
    !Array.isArray(value.nodes) ||
    value.nodes.length === 0 ||
    value.nodes.length > 200 ||
    !Array.isArray(value.edges) ||
    value.edges.length > 1_000 ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every((warning) => typeof warning === "string")
  ) {
    throw new Error("Engine returned an invalid strategy flow graph.");
  }

  const nodes = value.nodes.map((node): StrategyFlowNode => {
    if (
      !isRecord(node) ||
      typeof node.id !== "string" ||
      !/^n\d+$/.test(node.id) ||
      typeof node.kind !== "string" ||
      !nodeKinds.has(node.kind as StrategyFlowNodeKind) ||
      typeof node.label !== "string" ||
      node.label.length > 400 ||
      (node.source_line !== undefined &&
        (!Number.isSafeInteger(node.source_line) || (node.source_line as number) < 1))
    ) {
      throw new Error("Engine returned an invalid strategy flow node.");
    }
    return {
      id: node.id,
      kind: node.kind as StrategyFlowNodeKind,
      label: node.label,
      ...(node.source_line !== undefined
        ? { source_line: node.source_line as number }
        : {}),
    };
  });
  const nodeIds = new Set(nodes.map(({ id }) => id));
  if (!nodeIds.has(value.entry)) {
    throw new Error("Strategy flow graph has no valid entry node.");
  }
  const edges = value.edges.map((edge) => {
    if (
      !isRecord(edge) ||
      typeof edge.from !== "string" ||
      typeof edge.to !== "string" ||
      !nodeIds.has(edge.from) ||
      !nodeIds.has(edge.to) ||
      (edge.label !== undefined && typeof edge.label !== "string")
    ) {
      throw new Error("Engine returned an invalid strategy flow edge.");
    }
    return {
      from: edge.from,
      to: edge.to,
      ...(typeof edge.label === "string" ? { label: edge.label } : {}),
    };
  });
  return {
    version: 1,
    source_hash: value.source_hash,
    status: value.status,
    entry: value.entry,
    nodes,
    edges,
    warnings: value.warnings as string[],
  };
}

function isWorkspaceFile(
  value: unknown,
): value is WorkspaceDraft["files"][number] {
  return (
    isRecord(value) &&
    (value.id === "indicators" || value.id === "strategy") &&
    typeof value.name === "string"
  );
}
