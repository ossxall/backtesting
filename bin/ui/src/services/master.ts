import type { OhlcvBar } from "@/types/market";
import type { AggregatedOhlcvBar } from "@/services/aggregateOhlcv";
import type { ChartMarker } from "open-charts";

export interface MasterCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MasterView {
  status: "idle" | "ready";
  backtest_id: string | null;
  revision_id: string;
  symbol: string | null;
  dataset_sha256: string | null;
  index: number | null;
  size: number;
  can_prev: boolean;
  can_next: boolean;
  candle: MasterCandle | null;
}

export interface PlaybackSettings {
  playing: boolean;
  speed: number;
  batch_size: number;
  limit_view_updates: boolean;
}

export interface IndicatorValue {
  name: string;
  timeframe: string;
  value: number | null;
  completedAtIndex: number;
}

export interface IndicatorValuePoint extends IndicatorValue {}

export interface IndicatorMarker extends Omit<ChartMarker, "time" | "group"> {
  name: string;
  timeframe: string;
  completedAtIndex: number;
}

export interface StrategySignal {
  id: string;
  strategy: string;
  action: "buy" | "sell";
  positionSide?: "long" | "short";
  effect?: "open" | "add" | "reduce" | "close";
  timeframe: string;
  completedAtIndex: number;
  fastValue: number;
  slowValue: number;
}

export interface IndicatorState {
  latestByIndicatorAndTimeframe: Record<
    string,
    Record<string, IndicatorValue>
  >;
}

export interface AggregatorTimeframe {
  label: string;
  minutes: number;
}

export interface EngineState {
  backtest_id: string | null;
  revision_id: string;
  cursor_index: number | null;
  executor: ExecutorState;
  aggregator: {
    timeframes: AggregatorTimeframe[];
  };
  indicator: IndicatorState;
}

export interface ExecutorLot {
  id: string;
  side?: "long" | "short";
  quantity: number;
  entryPrice: number;
  stopLossPrice: number | null;
  reservedCollateral: number;
  entryIndex: number;
  entryTimestamp: number;
  signalId: string;
  strategy: string;
  timeframe: string;
}

export interface PendingExecutorOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: "buy" | "sell";
  effect: "open" | "add" | "reduce" | "close";
  positionSide: "long" | "short";
  type: "limit" | "stop";
  timeframe: string;
  price: number;
  createdIndex: number;
  createdTimestamp: number;
  quantity?: number;
  cashFraction?: number;
  notionalFraction?: number;
  stopLossPercent?: number;
}

export interface PortfolioState {
  version: 1;
  initialCash: number;
  cash: number;
  reservedCollateral: number;
  longLots: ExecutorLot[];
  shortLots: ExecutorLot[];
  realizedPnl: number;
  closedTrades: number;
}

export interface PortfolioAtCursor {
  backtest_id: string;
  revision_id: string;
  index: number;
  as_of_index: number;
  portfolio: PortfolioState;
}

export interface ExecutorState {
  version: 3;
  portfolio: PortfolioState;
  pendingOrders: PendingExecutorOrder[];
  unreportedFills: StrategyFillUpdate[];
}

export interface StrategyFillUpdate {
  orderId: string;
  signalId: string;
  positionSide: "long" | "short";
  action: "buy" | "sell";
  effect: "open" | "add" | "reduce" | "close";
  index: number;
  price: number;
  quantity: number;
  tradePnl: number | null;
  reason?: "stop-loss" | "margin-liquidation";
}

export interface ExecutionIntent {
  eventId: string;
  type: "fill";
  payload: {
    orderId?: string;
    signalId: string;
    strategy: string;
    action: "buy" | "sell";
    positionSide: "long" | "short";
    effect: "open" | "add" | "reduce" | "close";
    reason?: "stop-loss" | "margin-liquidation";
    timeframe: string;
    symbol: string;
    index: number;
    timestamp: number;
    price: number;
    quantity: number;
    cash: number;
    availableCash: number;
    reservedCollateral: number;
    equity: number;
    realizedPnl: number;
    tradePnl: number | null;
    unrealizedPnl: number;
    positionQuantity: number | null;
    entryPrice: number | null;
  };
}

export interface EngineSnapshotResponse {
  status: MasterView;
  engine_state: EngineState | null;
  pending_event_id: string | null;
  pending_op_seq: number | null;
  finish_progress: FinishProgress | null;
}

export interface MasterUpdate {
  type: "update";
  sequence: number;
  playing: boolean;
  playback_settings: PlaybackSettings;
  connectionId: number;
  status: MasterView;
  engine_state: EngineState | null;
  indicator_values: IndicatorValuePoint[];
  indicator_markers: IndicatorMarker[];
  strategy_signals: StrategySignal[];
  finish_progress: FinishProgress | null;
}

export interface MasterPlaybackSettingsUpdate {
  type: "playback_settings";
  sequence: number;
  settings: PlaybackSettings;
  connectionId: number;
}

export type MasterUpdateMessage = MasterUpdate | MasterPlaybackSettingsUpdate;

export interface FinishProgress {
  finish_id: string;
  status: "queued" | "running" | "cancelling" | "cancelled" | "completed" | "failed";
  start_index: number;
  processed_index: number | null;
  total: number;
  error: string | null;
}

export interface CursorReplayProgress {
  replay_id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  target_index: number;
  processed_index: number | null;
  error: string | null;
}

interface IndexedCandle {
  index: number;
  candle: MasterCandle;
}

export const CANDLE_PAGE_SIZE = 5_000;
export const EXECUTION_PAGE_SIZE = 5_000;
export const MIN_ADVANCE_BATCH_SIZE = 1;
export const MAX_ADVANCE_BATCH_SIZE = 1_000;
export const MAX_FINISH_BATCH_SIZE = MAX_ADVANCE_BATCH_SIZE * 100;
const MAX_CONCURRENT_DATA_PAGES = 4;

export function subscribeMasterUpdates(
  onUpdate: (update: MasterUpdateMessage) => void,
): () => void {
  let stopped = false;
  let connectionId = 0;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let reconnectDelay = 500;

  const connect = () => {
    if (stopped) return;
    const currentConnectionId = ++connectionId;
    const url = new URL("/master/ws", window.location.href);
    url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(url);

    socket.onopen = () => {
      reconnectDelay = 500;
    };
    socket.onmessage = (event) => {
      try {
        onUpdate({
          ...parseMasterUpdate(JSON.parse(event.data)),
          connectionId: currentConnectionId,
        });
      } catch {
        // Ignore malformed messages; Master will send a fresh snapshot after reconnecting.
      }
    };
    socket.onerror = () => socket?.close();
    socket.onclose = () => {
      if (stopped) return;
      reconnectTimer = window.setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
    };
  };

  connect();
  return () => {
    stopped = true;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    socket?.close();
  };
}

export async function getStatus(): Promise<MasterView> {
  return parseMasterView(await requestJson("/master/status"));
}

export async function getAvailableDatasets(): Promise<string[]> {
  const value = await requestJson("/master/datasets");
  if (
    !isRecord(value) ||
    !Array.isArray(value.symbols) ||
    !value.symbols.every(
      (symbol) =>
        typeof symbol === "string" &&
        /^[A-Z0-9]{1,32}$/.test(symbol),
    )
  ) {
    throw new Error("Invalid datasets response");
  }
  return value.symbols as string[];
}

export async function getPlaybackSettings(): Promise<PlaybackSettings> {
  return parsePlaybackSettings(await requestJson("/master/playback"));
}

export async function setPlaybackEnabled(
  playing: boolean,
): Promise<PlaybackSettings> {
  return parsePlaybackSettings(
    await requestJson("/master/playback", {
      method: "POST",
      body: JSON.stringify({ playing }),
    }),
  );
}

export async function setPlaybackSpeed(
  speed: number,
): Promise<PlaybackSettings> {
  return parsePlaybackSettings(
    await requestJson("/master/playback/speed", {
      method: "POST",
      body: JSON.stringify({ speed }),
    }),
  );
}

export async function setPlaybackBatchSize(
  batchSize: number,
): Promise<PlaybackSettings> {
  return parsePlaybackSettings(
    await requestJson("/master/playback/batch-size", {
      method: "POST",
      body: JSON.stringify({ batch_size: batchSize }),
    }),
  );
}

export async function setViewUpdateLimit(
  enabled: boolean,
): Promise<PlaybackSettings> {
  return parsePlaybackSettings(
    await requestJson("/master/playback/view-update-limit", {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  );
}

export async function createBacktest(
  symbol: string,
  idempotencyKey: string,
  revisionId = "builtin",
): Promise<MasterView> {
  return parseMasterView(
    await requestJson("/master/create-backtest", {
      method: "POST",
      body: JSON.stringify({
        symbol,
        revision_id: revisionId,
        idempotency_key: idempotencyKey,
      }),
    }),
  );
}

export async function undoBacktestRevision(
  expectedBacktestId: string,
  expectedRevisionId: string,
  targetRevisionId: string,
  idempotencyKey: string,
): Promise<MasterView> {
  return parseMasterView(
    await requestJson("/master/undo", {
      method: "POST",
      body: JSON.stringify({
        expected_backtest_id: expectedBacktestId,
        expected_revision_id: expectedRevisionId,
        target_revision_id: targetRevisionId,
        idempotency_key: idempotencyKey,
      }),
      signal: AbortSignal.timeout(50_000),
    }),
  );
}

export async function navigate(
  direction: "next" | "prev",
  idempotencyKey: string,
): Promise<MasterView> {
  return parseMasterView(
    await requestJson(`/master/${direction}`, {
      method: "POST",
      body: JSON.stringify({ idempotency_key: idempotencyKey }),
    }),
  );
}

export async function startFinish(
  idempotencyKey: string,
): Promise<FinishProgress> {
  return parseFinishProgress(
    await requestJson("/master/finish", {
      method: "POST",
      body: JSON.stringify({ idempotency_key: idempotencyKey }),
    }),
  );
}

export async function startCursorReplay(
  targetIndex: number,
  idempotencyKey: string,
): Promise<CursorReplayProgress> {
  const init: RequestInit = {
    method: "POST",
    body: JSON.stringify({
      target_index: targetIndex,
      idempotency_key: idempotencyKey,
    }),
  };
  try {
    return parseCursorReplayProgress(
      await requestJson("/master/replay-to", init),
    );
  } catch (error) {
    // Master persists the idempotency key with the job. A retry resolves a
    // timed-out response without accidentally starting another replay.
    try {
      return parseCursorReplayProgress(
        await requestJson("/master/replay-to", init),
      );
    } catch {
      throw error;
    }
  }
}

export async function getCursorReplayProgress(
  replayId: string,
): Promise<CursorReplayProgress> {
  return parseCursorReplayProgress(
    await requestJson(`/master/replay-to/${encodeURIComponent(replayId)}`),
  );
}

export async function cancelCursorReplay(
  replayId: string,
): Promise<CursorReplayProgress> {
  return parseCursorReplayProgress(
    await requestJson(
      `/master/replay-to/${encodeURIComponent(replayId)}/cancel`,
      { method: "POST" },
    ),
  );
}

export async function cancelFinish(
  finishId: string,
): Promise<FinishProgress> {
  return parseFinishProgress(
    await requestJson("/master/finish/cancel", {
      method: "POST",
      body: JSON.stringify({ finish_id: finishId }),
    }),
  );
}

export async function getEngineSnapshot(): Promise<EngineSnapshotResponse> {
  const value = await requestJson("/master/engine-state");
  if (!isRecord(value)) throw new Error("Invalid engine-state response");

  const status = parseMasterView(value.status);
  const engineState =
    value.engine_state === null ? null : parseEngineState(value.engine_state);
  const pendingEventId = value.pending_event_id;
  const pendingOpSeq = value.pending_op_seq;
  const finishProgress =
    value.finish_progress === null || value.finish_progress === undefined
      ? null
      : parseFinishProgress(value.finish_progress);
  if (
    (pendingEventId !== null && typeof pendingEventId !== "string") ||
    (pendingOpSeq !== null &&
      (!Number.isSafeInteger(pendingOpSeq) || typeof pendingOpSeq !== "number"))
  ) {
    throw new Error("Invalid engine-state response");
  }

  return {
    status,
    engine_state: engineState,
    pending_event_id: pendingEventId as string | null,
    pending_op_seq: pendingOpSeq as number | null,
    finish_progress: finishProgress,
  };
}

export async function getEngineStateAt(
  backtestId: string,
  index: number,
): Promise<EngineState | null> {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError("Invalid engine-state cursor index");
  }
  const query = new URLSearchParams({
    backtest_id: backtestId,
    index: String(index),
  });
  const value = await requestJson(`/master/engine-state-at?${query.toString()}`);
  return value === null ? null : parseEngineState(value);
}

export async function getPortfolioAtCursor(
  backtestId: string,
  index: number,
): Promise<PortfolioAtCursor> {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError("Invalid portfolio cursor index");
  }
  const query = new URLSearchParams({
    backtest_id: backtestId,
    index: String(index),
  });
  const portfolioAtCursor = parsePortfolioAtCursor(
    await requestJson(`/master/portfolio-at?${query.toString()}`),
  );
  if (
    portfolioAtCursor.backtest_id !== backtestId ||
    portfolioAtCursor.index !== index
  ) {
    throw new Error("Master returned a portfolio for a different cursor");
  }
  return portfolioAtCursor;
}

export async function loadCandles(
  backtestId: string,
  from: number,
  count: number,
  onProgress?: (completedPages: number, totalPages: number) => void,
): Promise<OhlcvBar[]> {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new RangeError("Invalid candle range");
  }
  if (count === 0) return [];

  const bars: OhlcvBar[] = [];
  const end = from + count;
  const pageStarts: number[] = [];
  for (let pageFrom = from; pageFrom < end; pageFrom += CANDLE_PAGE_SIZE) {
    pageStarts.push(pageFrom);
  }

  for (
    let batchFrom = 0;
    batchFrom < pageStarts.length;
    batchFrom += MAX_CONCURRENT_DATA_PAGES
  ) {
    const batch = pageStarts.slice(
      batchFrom,
      batchFrom + MAX_CONCURRENT_DATA_PAGES,
    );
    const pages = await Promise.all(
      batch.map(async (pageFrom) => {
        const limit = Math.min(CANDLE_PAGE_SIZE, end - pageFrom);
        const query = new URLSearchParams({
          backtest_id: backtestId,
          from: String(pageFrom),
          limit: String(limit),
        });
        const page = await requestJson(`/master/candles?${query.toString()}`);
        if (!Array.isArray(page)) throw new Error("Invalid candle page");
        if (page.length !== limit) {
          throw new Error(`Incomplete candle page starting at ${pageFrom}`);
        }
        return { pageFrom, page };
      }),
    );

    for (const [pageIndex, { pageFrom, page }] of pages.entries()) {
      for (let offset = 0; offset < page.length; offset++) {
        const entry = parseIndexedCandle(page[offset]);
        if (entry.index !== pageFrom + offset) {
          throw new Error("Master returned candles out of order");
        }
        bars.push({
          time: entry.candle.timestamp / 1_000,
          open: entry.candle.open,
          high: entry.candle.high,
          low: entry.candle.low,
          close: entry.candle.close,
          volume: entry.candle.volume,
        });
      }
      onProgress?.(batchFrom + pageIndex + 1, pageStarts.length);
    }
  }

  if (bars.length !== count) {
    throw new Error(`Expected ${count} candles but received ${bars.length}`);
  }
  return bars;
}

export async function loadChartBars(
  backtestId: string,
  from: number,
  count: number,
  onProgress?: (completedPages: number, totalPages: number) => void,
): Promise<Record<string, AggregatedOhlcvBar[]>> {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Number.isSafeInteger(from + count)
  ) {
    throw new RangeError("Invalid candle aggregation range");
  }
  if (count === 0) return {};

  const end = from + count;
  const pageStarts: number[] = [];
  for (let pageFrom = from; pageFrom < end; pageFrom += CANDLE_PAGE_SIZE) {
    pageStarts.push(pageFrom);
  }
  const result: Record<string, AggregatedOhlcvBar[]> = {};
  for (
    let batchFrom = 0;
    batchFrom < pageStarts.length;
    batchFrom += MAX_CONCURRENT_DATA_PAGES
  ) {
    const batch = pageStarts.slice(
      batchFrom,
      batchFrom + MAX_CONCURRENT_DATA_PAGES,
    );
    const pages = await Promise.all(
      batch.map((pageFrom) =>
        fetchChartBarsPage(
          backtestId,
          pageFrom,
          Math.min(CANDLE_PAGE_SIZE, end - pageFrom),
        ),
      ),
    );
    for (const [pageIndex, page] of pages.entries()) {
      for (const [timeframe, bars] of Object.entries(page)) {
        (result[timeframe] ??= []).push(...bars);
      }
      onProgress?.(batchFrom + pageIndex + 1, pageStarts.length);
    }
  }
  return result;
}

async function fetchChartBarsPage(
  backtestId: string,
  from: number,
  count: number,
): Promise<Record<string, AggregatedOhlcvBar[]>> {
  const query = new URLSearchParams({
    backtest_id: backtestId,
    from: String(from),
    limit: String(count),
  });
  const value = await requestJson(`/master/chart-bars?${query.toString()}`);
  const throughExclusive = from + count;
  if (
    !isRecord(value) ||
    value.backtest_id !== backtestId ||
    value.from !== from ||
    !Number.isSafeInteger(value.through_exclusive) ||
    typeof value.through_exclusive !== "number" ||
    value.through_exclusive !== throughExclusive ||
    !isRecord(value.timeframes)
  ) {
    throw new Error("Invalid chart-bars response");
  }
  const returnedThrough = value.through_exclusive as number;

  const result: Record<string, AggregatedOhlcvBar[]> = {};
  for (const [timeframe, entries] of Object.entries(value.timeframes)) {
    if (!Array.isArray(entries)) {
      throw new Error("Invalid timeframe series in chart-bars");
    }
    let previousIndex = -1;
    result[timeframe] = entries.map((entry) => {
      if (
        !isRecord(entry) ||
        !Number.isSafeInteger(entry.completedAtIndex) ||
        typeof entry.completedAtIndex !== "number" ||
        entry.completedAtIndex < from ||
        entry.completedAtIndex >= returnedThrough ||
        entry.completedAtIndex < previousIndex ||
        !isRecord(entry.bar) ||
        !isFiniteNumber(entry.bar.time) ||
        !isFiniteNumber(entry.bar.open) ||
        !isFiniteNumber(entry.bar.high) ||
        !isFiniteNumber(entry.bar.low) ||
        !isFiniteNumber(entry.bar.close) ||
        !isFiniteNumber(entry.bar.volume)
      ) {
        throw new Error("Invalid aggregated bar in chart-bars");
      }
      previousIndex = entry.completedAtIndex;
      return {
        completedAtIndex: entry.completedAtIndex,
        bar: {
          time: entry.bar.time,
          open: entry.bar.open,
          high: entry.bar.high,
          low: entry.bar.low,
          close: entry.bar.close,
          volume: entry.bar.volume,
        },
      };
    });
  }
  return result;
}

export async function loadIndicatorValues(
  backtestId: string,
  from: number,
  count: number,
  onProgress?: (completedPages: number, totalPages: number) => void,
): Promise<IndicatorValuePoint[]> {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new RangeError("Invalid indicator range");
  }
  const points: IndicatorValuePoint[] = [];
  const end = from + count;
  const pageStarts: number[] = [];
  for (let pageFrom = from; pageFrom < end; pageFrom += CANDLE_PAGE_SIZE) {
    pageStarts.push(pageFrom);
  }

  for (
    let batchFrom = 0;
    batchFrom < pageStarts.length;
    batchFrom += MAX_CONCURRENT_DATA_PAGES
  ) {
    const batch = pageStarts.slice(
      batchFrom,
      batchFrom + MAX_CONCURRENT_DATA_PAGES,
    );
    const pages = await Promise.all(
      batch.map(async (pageFrom) => {
        const limit = Math.min(CANDLE_PAGE_SIZE, end - pageFrom);
        const query = new URLSearchParams({
          backtest_id: backtestId,
          from: String(pageFrom),
          limit: String(limit),
        });
        const value = await requestJson(`/master/indicator-values?${query}`);
        if (!Array.isArray(value)) {
          throw new Error("Invalid indicator-values response");
        }

        return value.map((entry): IndicatorValuePoint => {
          if (
            !isRecord(entry) ||
            typeof entry.name !== "string" ||
            typeof entry.timeframe !== "string" ||
            (entry.value !== null && !isFiniteNumber(entry.value)) ||
            !Number.isSafeInteger(entry.completedAtIndex) ||
            (entry.completedAtIndex as number) < pageFrom ||
            (entry.completedAtIndex as number) >= pageFrom + limit
          ) {
            throw new Error("Invalid indicator point");
          }
          return {
            name: entry.name,
            timeframe: entry.timeframe,
            value: entry.value as number | null,
            completedAtIndex: entry.completedAtIndex as number,
          };
        });
      }),
    );
    for (const [pageIndex, page] of pages.entries()) {
      points.push(...page);
      onProgress?.(batchFrom + pageIndex + 1, pageStarts.length);
    }
  }
  return points;
}

export async function loadIndicatorMarkers(
  backtestId: string,
  from: number,
  count: number,
  onProgress?: (completedPages: number, totalPages: number) => void,
): Promise<IndicatorMarker[]> {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new RangeError("Invalid indicator marker range");
  }
  const end = from + count;
  const pageStarts: number[] = [];
  for (let pageFrom = from; pageFrom < end; pageFrom += CANDLE_PAGE_SIZE) {
    pageStarts.push(pageFrom);
  }
  const markers: IndicatorMarker[] = [];
  for (
    let batchFrom = 0;
    batchFrom < pageStarts.length;
    batchFrom += MAX_CONCURRENT_DATA_PAGES
  ) {
    const batch = pageStarts.slice(
      batchFrom,
      batchFrom + MAX_CONCURRENT_DATA_PAGES,
    );
    const pages = await Promise.all(
      batch.map(async (pageFrom) => {
        const limit = Math.min(CANDLE_PAGE_SIZE, end - pageFrom);
        const query = new URLSearchParams({
          backtest_id: backtestId,
          from: String(pageFrom),
          limit: String(limit),
        });
        const response = await requestJson(
          `/master/indicator-markers?${query.toString()}`,
        );
        if (!Array.isArray(response)) {
          throw new Error("Invalid indicator-markers response");
        }
        return response.map((entry) =>
          parseIndicatorMarker(entry, pageFrom, pageFrom + limit),
        );
      }),
    );
    for (const [pageIndex, page] of pages.entries()) {
      markers.push(...page);
      onProgress?.(batchFrom + pageIndex + 1, pageStarts.length);
    }
  }
  return markers.sort(compareIndicatorMarkers);
}

export async function loadStrategySignals(
  backtestId: string,
  from: number,
  count: number,
  onProgress?: (completedPages: number, totalPages: number) => void,
): Promise<StrategySignal[]> {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new RangeError("Invalid signal range");
  }
  const signals: StrategySignal[] = [];
  const end = from + count;
  const pageStarts: number[] = [];
  for (let pageFrom = from; pageFrom < end; pageFrom += CANDLE_PAGE_SIZE) {
    pageStarts.push(pageFrom);
  }

  for (
    let batchFrom = 0;
    batchFrom < pageStarts.length;
    batchFrom += MAX_CONCURRENT_DATA_PAGES
  ) {
    const batch = pageStarts.slice(
      batchFrom,
      batchFrom + MAX_CONCURRENT_DATA_PAGES,
    );
    const pages = await Promise.all(
      batch.map(async (pageFrom) => {
        const limit = Math.min(CANDLE_PAGE_SIZE, end - pageFrom);
        const query = new URLSearchParams({
          backtest_id: backtestId,
          from: String(pageFrom),
          limit: String(limit),
        });
        const value = await requestJson(`/master/strategy-signals?${query}`);
        if (!Array.isArray(value)) {
          throw new Error("Invalid strategy-signals response");
        }

        return value.map((entry): StrategySignal => {
          if (
            !isRecord(entry) ||
            typeof entry.id !== "string" ||
            typeof entry.strategy !== "string" ||
            (entry.action !== "buy" && entry.action !== "sell") ||
            typeof entry.timeframe !== "string" ||
            !Number.isSafeInteger(entry.completedAtIndex) ||
            (entry.completedAtIndex as number) < pageFrom ||
            (entry.completedAtIndex as number) >= pageFrom + limit ||
            !isFiniteNumber(entry.fastValue) ||
            !isFiniteNumber(entry.slowValue)
          ) {
            throw new Error("Invalid strategy signal");
          }
          return entry as unknown as StrategySignal;
        });
      }),
    );
    for (const [pageIndex, page] of pages.entries()) {
      signals.push(...page);
      onProgress?.(batchFrom + pageIndex + 1, pageStarts.length);
    }
  }
  return signals.sort(
    (left, right) =>
      left.completedAtIndex - right.completedAtIndex ||
      left.id.localeCompare(right.id),
  );
}

export async function loadExecutionIntents(
  backtestId: string,
  from: number,
  count: number,
  onProgress?: (completedPages: number, totalPages: number) => void,
): Promise<ExecutionIntent[]> {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Number.isSafeInteger(from + count)
  ) {
    throw new RangeError("Invalid executions range");
  }
  if (count === 0) return [];

  const intents: ExecutionIntent[] = [];
  const end = from + count;
  const pageStarts: number[] = [];
  for (
    let pageFrom = from;
    pageFrom < end;
    pageFrom += EXECUTION_PAGE_SIZE
  ) {
    pageStarts.push(pageFrom);
  }
  for (const [pageIndex, pageFrom] of pageStarts.entries()) {
    const limit = Math.min(EXECUTION_PAGE_SIZE, end - pageFrom);
    const query = new URLSearchParams({
      backtest_id: backtestId,
      from: String(pageFrom),
      limit: String(limit),
    });
    const page = await requestJson(
      `/master/execution-intents?${query.toString()}`,
    );
    if (!Array.isArray(page)) {
      throw new Error("Invalid executions page");
    }
    intents.push(...page.map(parseExecutionIntent));
    onProgress?.(pageIndex + 1, pageStarts.length);
  }
  return intents.sort(
    (left, right) =>
      left.payload.index - right.payload.index ||
      left.eventId.localeCompare(right.eventId),
  );
}

async function requestJson(
  path: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetch(path, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(35_000),
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(value) && typeof value.error === "string"
        ? value.error
        : `Master responded with HTTP ${response.status}`;
    throw new Error(message);
  }
  return value;
}

function parseMasterView(value: unknown): MasterView {
  if (
    !isRecord(value) ||
    (value.status !== "idle" && value.status !== "ready") ||
    (value.backtest_id !== null && typeof value.backtest_id !== "string") ||
    (value.revision_id !== undefined &&
      typeof value.revision_id !== "string") ||
    (value.symbol !== null && typeof value.symbol !== "string") ||
    (value.dataset_sha256 !== null &&
      typeof value.dataset_sha256 !== "string") ||
    (value.index !== null &&
      (!Number.isSafeInteger(value.index) || typeof value.index !== "number")) ||
    !Number.isSafeInteger(value.size) ||
    typeof value.size !== "number" ||
    typeof value.can_prev !== "boolean" ||
    typeof value.can_next !== "boolean"
  ) {
    throw new Error("Invalid Master response");
  }

  return {
    status: value.status,
    backtest_id: value.backtest_id as string | null,
    revision_id:
      typeof value.revision_id === "string" ? value.revision_id : "builtin",
    symbol: value.symbol as string | null,
    dataset_sha256: value.dataset_sha256 as string | null,
    index: value.index as number | null,
    size: value.size,
    can_prev: value.can_prev,
    can_next: value.can_next,
    candle: value.candle === null ? null : parseCandle(value.candle),
  };
}

function parsePlaybackSettings(value: unknown): PlaybackSettings {
  if (
    !isRecord(value) ||
    typeof value.playing !== "boolean" ||
    !Number.isInteger(value.speed) ||
    typeof value.speed !== "number" ||
    value.speed < 1 ||
    value.speed > 100 ||
    !Number.isInteger(value.batch_size) ||
    typeof value.batch_size !== "number" ||
    value.batch_size < MIN_ADVANCE_BATCH_SIZE ||
    value.batch_size > MAX_FINISH_BATCH_SIZE ||
    typeof value.limit_view_updates !== "boolean"
  ) {
    throw new Error("Invalid playback settings response");
  }
  return {
    playing: value.playing,
    speed: value.speed,
    batch_size: value.batch_size,
    limit_view_updates: value.limit_view_updates,
  };
}

function parseEngineState(value: unknown): EngineState {
  if (
    !isRecord(value) ||
    !isRecord(value.aggregator) ||
    !Array.isArray(value.aggregator.timeframes) ||
    !isRecord(value.indicator) ||
    !isRecord(value.indicator.latestByIndicatorAndTimeframe) ||
    !isRecord(value.executor)
  ) {
    throw new Error("Invalid engine state");
  }

  const timeframes = value.aggregator.timeframes.map((timeframe) => {
    if (
      !isRecord(timeframe) ||
      typeof timeframe.label !== "string" ||
      typeof timeframe.minutes !== "number"
    ) {
      throw new Error("Invalid timeframe in engine-state");
    }
    return { label: timeframe.label, minutes: timeframe.minutes };
  });

  return {
    backtest_id:
      typeof value.backtest_id === "string" ? value.backtest_id : null,
    revision_id:
      typeof value.revision_id === "string" ? value.revision_id : "builtin",
    cursor_index:
      typeof value.cursor_index === "number" ? value.cursor_index : null,
    executor: parseExecutorState(value.executor),
    aggregator: { timeframes },
    indicator: {
      latestByIndicatorAndTimeframe:
        value.indicator.latestByIndicatorAndTimeframe as IndicatorState["latestByIndicatorAndTimeframe"],
    },
  };
}

function parsePortfolioAtCursor(value: unknown): PortfolioAtCursor {
  if (
    !isRecord(value) ||
    typeof value.backtest_id !== "string" ||
    typeof value.revision_id !== "string" ||
    !Number.isSafeInteger(value.index) ||
    typeof value.index !== "number" ||
    value.index < 0 ||
    !Number.isSafeInteger(value.as_of_index) ||
    typeof value.as_of_index !== "number" ||
    value.as_of_index < -1 ||
    value.as_of_index > value.index ||
    !isRecord(value.portfolio)
  ) {
    throw new Error("Invalid portfolio-at-cursor response");
  }
  return {
    backtest_id: value.backtest_id,
    revision_id: value.revision_id,
    index: value.index,
    as_of_index: value.as_of_index,
    portfolio: parsePortfolioState(value.portfolio),
  };
}

function parseExecutorState(value: Record<string, unknown>): ExecutorState {
  if (value.version === 3) {
    if (
      !isRecord(value.portfolio) ||
      !Array.isArray(value.pendingOrders) ||
      value.pendingOrders.length > 1_000
    ) {
      throw new Error("Invalid executor state");
    }
    return {
      version: 3,
      portfolio: parsePortfolioState(value.portfolio),
      pendingOrders: value.pendingOrders.map((order) =>
        parsePendingExecutorOrder(order, true),
      ),
      unreportedFills: Array.isArray(value.unreportedFills)
        ? value.unreportedFills.map(parseStrategyFillUpdate)
        : [],
    };
  }

  if (
    (value.version !== 1 && value.version !== 2) ||
    !isFiniteNumber(value.initialCash) ||
    !isFiniteNumber(value.cash) ||
    !isFiniteNumber(value.realizedPnl) ||
    !Number.isSafeInteger(value.closedTrades) ||
    (value.closedTrades as number) < 0
  ) {
    throw new Error("Invalid executor state");
  }

  let longLots: ExecutorLot[] = [];
  let pendingOrders: PendingExecutorOrder[] = [];
  if (value.version === 1) {
    if (value.position !== null && value.position !== undefined) {
      const position = parseExecutorLot(value.position, false, "long");
      longLots = [{ ...position, id: `legacy:${position.signalId}` }];
    }
  } else {
    if (
      !Array.isArray(value.lots) ||
      !Array.isArray(value.pendingOrders) ||
      value.lots.length > 100 ||
      value.pendingOrders.length > 1_000
    ) {
      throw new Error("Invalid executor collections");
    }
    longLots = value.lots.map(
      (lot) => parseExecutorLot(lot, true, "long") as ExecutorLot,
    );
    pendingOrders = value.pendingOrders.map((order) =>
      parsePendingExecutorOrder(order, false),
    );
  }

  return {
    version: 3,
    portfolio: {
      version: 1,
      initialCash: value.initialCash,
      cash: value.cash,
      reservedCollateral: 0,
      longLots,
      shortLots: [],
      realizedPnl: value.realizedPnl,
      closedTrades: value.closedTrades as number,
    },
    pendingOrders,
    unreportedFills: [],
  };
}

function parsePortfolioState(value: Record<string, unknown>): PortfolioState {
  if (
    value.version !== 1 ||
    !isFiniteNumber(value.initialCash) ||
    !isFiniteNumber(value.cash) ||
    !isFiniteNumber(value.reservedCollateral) ||
    value.reservedCollateral < 0 ||
    !isFiniteNumber(value.realizedPnl) ||
    !Number.isSafeInteger(value.closedTrades) ||
    (value.closedTrades as number) < 0 ||
    !Array.isArray(value.longLots) ||
    !Array.isArray(value.shortLots) ||
    value.longLots.length + value.shortLots.length > 200
  ) {
    throw new Error("Invalid portfolio state");
  }
  const longLots = value.longLots.map(
    (lot) => parseExecutorLot(lot, true, "long") as ExecutorLot,
  );
  const shortLots = value.shortLots.map(
    (lot) => parseExecutorLot(lot, true, "short") as ExecutorLot,
  );
  const reservedCollateral = shortLots.reduce(
    (total, lot) => total + lot.reservedCollateral,
    0,
  );
  if (Math.abs(reservedCollateral - value.reservedCollateral) > 1e-6) {
    throw new Error("Portfolio collateral does not match short positions");
  }
  return {
    version: 1,
    initialCash: value.initialCash,
    cash: value.cash,
    reservedCollateral: value.reservedCollateral,
    longLots,
    shortLots,
    realizedPnl: value.realizedPnl,
    closedTrades: value.closedTrades as number,
  };
}

function parseExecutorLot(
  value: unknown,
  requiresId: boolean,
  side: "long" | "short",
): Omit<ExecutorLot, "id"> | ExecutorLot {
  if (
    !isRecord(value) ||
    (requiresId && (typeof value.id !== "string" || !value.id.trim())) ||
    !isFiniteNumber(value.quantity) ||
    value.quantity <= 0 ||
    !isFiniteNumber(value.entryPrice) ||
    value.entryPrice <= 0 ||
    (value.stopLossPrice !== null &&
      !isFiniteNumber(value.stopLossPrice)) ||
    (value.stopLossPrice !== null &&
      (side === "long"
        ? value.stopLossPrice >= value.entryPrice
        : value.stopLossPrice <= value.entryPrice)) ||
    !Number.isSafeInteger(value.entryIndex) ||
    (value.entryIndex as number) < 0 ||
    !Number.isSafeInteger(value.entryTimestamp) ||
    typeof value.signalId !== "string" ||
    !value.signalId.trim() ||
    typeof value.strategy !== "string" ||
    !value.strategy.trim() ||
    typeof value.timeframe !== "string" ||
    !value.timeframe.trim() ||
    (value.reservedCollateral !== undefined &&
      (!isFiniteNumber(value.reservedCollateral) ||
        value.reservedCollateral < 0)) ||
    (side === "short" &&
      (!isFiniteNumber(value.reservedCollateral) ||
        value.reservedCollateral <= 0))
  ) {
    throw new Error("Invalid executor lot");
  }
  return {
    ...(requiresId ? { id: value.id as string } : {}),
    quantity: value.quantity,
    entryPrice: value.entryPrice,
    stopLossPrice: value.stopLossPrice as number | null,
    reservedCollateral:
      isFiniteNumber(value.reservedCollateral) ? value.reservedCollateral : 0,
    entryIndex: value.entryIndex as number,
    entryTimestamp: value.entryTimestamp as number,
    signalId: value.signalId,
    strategy: value.strategy,
    timeframe: value.timeframe,
  };
}

function parsePendingExecutorOrder(
  value: unknown,
  requiresPositionSide: boolean,
): PendingExecutorOrder {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    typeof value.signalId !== "string" ||
    !value.signalId.trim() ||
    typeof value.strategy !== "string" ||
    !value.strategy.trim() ||
    (value.side !== "buy" && value.side !== "sell") ||
    (value.effect !== "open" &&
      value.effect !== "add" &&
      value.effect !== "reduce" &&
      value.effect !== "close") ||
    (value.type !== "limit" && value.type !== "stop") ||
    typeof value.timeframe !== "string" ||
    !value.timeframe.trim() ||
    !isFiniteNumber(value.price) ||
    value.price <= 0 ||
    !Number.isSafeInteger(value.createdIndex) ||
    (value.createdIndex as number) < 0 ||
    !Number.isSafeInteger(value.createdTimestamp)
  ) {
    throw new Error("Invalid pending executor order");
  }
  const positionSide = requiresPositionSide
    ? value.positionSide
    : "long";
  if (
    (positionSide !== "long" && positionSide !== "short") ||
    (positionSide === "long" &&
      ((value.effect === "open" || value.effect === "add")
        ? value.side !== "buy"
        : value.side !== "sell")) ||
    (positionSide === "short" &&
      ((value.effect === "open" || value.effect === "add")
        ? value.side !== "sell"
        : value.side !== "buy"))
  ) {
    throw new Error("Invalid pending order position direction");
  }
  if (
    (value.quantity !== undefined &&
      (!isFiniteNumber(value.quantity) || value.quantity <= 0)) ||
    (value.cashFraction !== undefined &&
      (!isFiniteNumber(value.cashFraction) ||
        value.cashFraction <= 0 ||
        value.cashFraction > 1)) ||
    (value.notionalFraction !== undefined &&
      (!isFiniteNumber(value.notionalFraction) ||
        value.notionalFraction <= 0 ||
        value.notionalFraction > 1)) ||
    [value.quantity, value.cashFraction, value.notionalFraction].filter(
      (item) => item !== undefined,
    ).length > 1 ||
    (value.stopLossPercent !== undefined &&
      (!isFiniteNumber(value.stopLossPercent) ||
        (positionSide === "long"
          ? value.stopLossPercent <= -100 || value.stopLossPercent >= 0
          : value.stopLossPercent <= 0 || value.stopLossPercent >= 100)))
  ) {
    throw new Error("Invalid pending executor order sizing");
  }
  return {
    id: value.id,
    signalId: value.signalId,
    strategy: value.strategy,
    side: value.side,
    effect: value.effect,
    positionSide,
    type: value.type,
    timeframe: value.timeframe,
    price: value.price,
    createdIndex: value.createdIndex as number,
    createdTimestamp: value.createdTimestamp as number,
    ...(value.quantity === undefined ? {} : { quantity: value.quantity }),
    ...(value.cashFraction === undefined
      ? {}
      : { cashFraction: value.cashFraction }),
    ...(value.notionalFraction === undefined
      ? {}
      : { notionalFraction: value.notionalFraction }),
    ...(value.stopLossPercent === undefined
      ? {}
      : { stopLossPercent: value.stopLossPercent }),
  };
}

function parseExecutionIntent(value: unknown): ExecutionIntent {
  if (
    !isRecord(value) ||
    typeof value.eventId !== "string" ||
    value.type !== "fill" ||
    !isRecord(value.payload)
  ) {
    throw new Error("Invalid execution");
  }
  const payload = value.payload;
  const legacyFill =
    payload.positionSide === undefined && payload.effect === undefined;
  const positionSide = legacyFill ? "long" : payload.positionSide;
  const effect = legacyFill
    ? payload.action === "buy"
      ? "open"
      : "close"
    : payload.effect;
  const reason = payload.reason;
  const expectedAction =
    positionSide === "long"
      ? effect === "open" || effect === "add"
        ? "buy"
        : "sell"
      : effect === "open" || effect === "add"
        ? "sell"
        : "buy";
  if (
    (payload.orderId !== undefined &&
      (typeof payload.orderId !== "string" ||
        payload.orderId.trim().length === 0 ||
        payload.orderId.length > 512)) ||
    typeof payload.signalId !== "string" ||
    typeof payload.strategy !== "string" ||
    (payload.action !== "buy" && payload.action !== "sell") ||
    (positionSide !== "long" && positionSide !== "short") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close") ||
    payload.action !== expectedAction ||
    (!legacyFill &&
      (payload.positionSide === undefined || payload.effect === undefined)) ||
    (reason !== undefined &&
      reason !== "stop-loss" &&
      reason !== "margin-liquidation") ||
    typeof payload.timeframe !== "string" ||
    typeof payload.symbol !== "string" ||
    !Number.isSafeInteger(payload.index) ||
    !isFiniteNumber(payload.timestamp) ||
    !isFiniteNumber(payload.price) ||
    payload.price <= 0 ||
    !isFiniteNumber(payload.quantity) ||
    payload.quantity <= 0 ||
    !isFiniteNumber(payload.cash) ||
    (payload.availableCash !== undefined &&
      !isFiniteNumber(payload.availableCash)) ||
    (payload.reservedCollateral !== undefined &&
      (!isFiniteNumber(payload.reservedCollateral) ||
        payload.reservedCollateral < 0)) ||
    !isFiniteNumber(payload.equity) ||
    !isFiniteNumber(payload.realizedPnl) ||
    (payload.tradePnl !== null && !isFiniteNumber(payload.tradePnl)) ||
    !isFiniteNumber(payload.unrealizedPnl) ||
    (payload.positionQuantity !== null &&
      !isFiniteNumber(payload.positionQuantity)) ||
    (payload.entryPrice !== null && !isFiniteNumber(payload.entryPrice))
  ) {
    throw new Error("Invalid execution");
  }
  return {
    eventId: value.eventId,
    type: "fill",
    payload: {
      ...(typeof payload.orderId === "string" ? { orderId: payload.orderId } : {}),
      signalId: payload.signalId,
      strategy: payload.strategy,
      action: payload.action,
      positionSide: positionSide as "long" | "short",
      effect: effect as "open" | "add" | "reduce" | "close",
      ...(reason === undefined
        ? {}
        : { reason: reason as "stop-loss" | "margin-liquidation" }),
      timeframe: payload.timeframe,
      symbol: payload.symbol,
      index: payload.index as number,
      timestamp: payload.timestamp,
      price: payload.price,
      quantity: payload.quantity,
      cash: payload.cash,
      availableCash: isFiniteNumber(payload.availableCash)
        ? payload.availableCash
        : payload.cash,
      reservedCollateral: isFiniteNumber(payload.reservedCollateral)
        ? payload.reservedCollateral
        : 0,
      equity: payload.equity,
      realizedPnl: payload.realizedPnl,
      tradePnl: payload.tradePnl as number | null,
      unrealizedPnl: payload.unrealizedPnl,
      positionQuantity: payload.positionQuantity as number | null,
      entryPrice: payload.entryPrice as number | null,
    },
  };
}

function parseStrategyFillUpdate(value: unknown): StrategyFillUpdate {
  const expectedAction = isRecord(value)
    ? value.positionSide === "long"
      ? value.effect === "open" || value.effect === "add"
        ? "buy"
        : "sell"
      : value.effect === "open" || value.effect === "add"
        ? "sell"
        : "buy"
    : null;
  if (
    !isRecord(value) ||
    typeof value.orderId !== "string" ||
    typeof value.signalId !== "string" ||
    (value.positionSide !== "long" && value.positionSide !== "short") ||
    (value.action !== "buy" && value.action !== "sell") ||
    (value.effect !== "open" &&
      value.effect !== "add" &&
      value.effect !== "reduce" &&
      value.effect !== "close") ||
    value.action !== expectedAction ||
    !Number.isSafeInteger(value.index) ||
    !isFiniteNumber(value.price) ||
    value.price <= 0 ||
    !isFiniteNumber(value.quantity) ||
    value.quantity <= 0 ||
    (value.tradePnl !== null && !isFiniteNumber(value.tradePnl)) ||
    (value.reason !== undefined &&
      value.reason !== "stop-loss" &&
      value.reason !== "margin-liquidation")
  ) {
    throw new Error("Invalid strategy fill update");
  }
  return {
    orderId: value.orderId,
    signalId: value.signalId,
    positionSide: value.positionSide,
    action: value.action,
    effect: value.effect,
    index: value.index as number,
    price: value.price,
    quantity: value.quantity,
    tradePnl: value.tradePnl as number | null,
    ...(value.reason === undefined ? {} : { reason: value.reason }),
  };
}

function parseIndicatorMarker(
  value: unknown,
  fromIndex?: number,
  toIndex?: number,
): IndicatorMarker {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    value.id.trim().length === 0 ||
    value.id.length > 512 ||
    typeof value.name !== "string" ||
    value.name.trim().length === 0 ||
    typeof value.timeframe !== "string" ||
    value.timeframe.trim().length === 0 ||
    !Number.isSafeInteger(value.completedAtIndex) ||
    (fromIndex !== undefined && (value.completedAtIndex as number) < fromIndex) ||
    (toIndex !== undefined && (value.completedAtIndex as number) >= toIndex) ||
    (value.position !== "aboveBar" &&
      value.position !== "belowBar" &&
      value.position !== "atPrice") ||
    (value.shape !== "arrowUp" &&
      value.shape !== "arrowDown" &&
      value.shape !== "circle" &&
      value.shape !== "diamond") ||
    typeof value.color !== "string" ||
    value.color.trim().length === 0 ||
    value.color.length > 128 ||
    (value.price !== undefined && !isFiniteNumber(value.price)) ||
    (value.position === "atPrice" && !isFiniteNumber(value.price)) ||
    (value.label !== undefined &&
      (typeof value.label !== "string" || value.label.length > 128)) ||
    (value.variant !== undefined &&
      value.variant !== "filled" &&
      value.variant !== "outline") ||
    (value.offset !== undefined &&
      (!isFiniteNumber(value.offset) || Math.abs(value.offset) > 1_000))
  ) {
    throw new Error("Invalid indicator marker");
  }
  return {
    id: value.id,
    name: value.name,
    timeframe: value.timeframe,
    completedAtIndex: value.completedAtIndex as number,
    position: value.position,
    shape: value.shape,
    color: value.color,
    ...(value.price === undefined ? {} : { price: value.price }),
    ...(value.label === undefined ? {} : { label: value.label }),
    ...(value.variant === undefined ? {} : { variant: value.variant }),
    ...(value.offset === undefined ? {} : { offset: value.offset }),
  };
}

function compareIndicatorMarkers(
  left: IndicatorMarker,
  right: IndicatorMarker,
): number {
  return (
    left.completedAtIndex - right.completedAtIndex ||
    left.timeframe.localeCompare(right.timeframe) ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id)
  );
}

function parseMasterUpdate(value: unknown): MasterUpdateMessage {
  if (!isRecord(value) || !Number.isSafeInteger(value.sequence)) {
    throw new Error("Invalid WebSocket update");
  }
  if (value.type === "playback_settings") {
    return {
      type: "playback_settings",
      sequence: value.sequence as number,
      settings: parsePlaybackSettings(value.settings),
      connectionId: 0,
    };
  }
  if (
    value.type !== "update" ||
    typeof value.playing !== "boolean" ||
    !Array.isArray(value.indicator_values) ||
    !Array.isArray(value.strategy_signals)
  ) {
    throw new Error("Invalid WebSocket update");
  }

  const engineState =
    value.engine_state === null ? null : parseEngineState(value.engine_state);
  const indicatorValues = value.indicator_values.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.timeframe !== "string" ||
      (entry.value !== null && !isFiniteNumber(entry.value)) ||
      !Number.isSafeInteger(entry.completedAtIndex)
    ) {
      throw new Error("Invalid indicator point in WebSocket update");
    }
    return {
      name: entry.name,
      timeframe: entry.timeframe,
      value: entry.value as number | null,
      completedAtIndex: entry.completedAtIndex as number,
    };
  });
  const strategySignals = value.strategy_signals.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.strategy !== "string" ||
      (entry.action !== "buy" && entry.action !== "sell") ||
      typeof entry.timeframe !== "string" ||
      !Number.isSafeInteger(entry.completedAtIndex) ||
      !isFiniteNumber(entry.fastValue) ||
      !isFiniteNumber(entry.slowValue)
    ) {
      throw new Error("Invalid signal in WebSocket update");
    }
    return entry as unknown as StrategySignal;
  });
  const indicatorMarkers = Array.isArray(value.indicator_markers)
    ? value.indicator_markers.map((entry) => parseIndicatorMarker(entry))
    : [];

  return {
    type: "update",
    sequence: value.sequence as number,
    playing: value.playing,
    playback_settings: parsePlaybackSettings(value.playback_settings),
    connectionId: 0,
    status: parseMasterView(value.status),
    engine_state: engineState,
    indicator_values: indicatorValues,
    indicator_markers: indicatorMarkers,
    strategy_signals: strategySignals,
    finish_progress:
      value.finish_progress === null || value.finish_progress === undefined
        ? null
        : parseFinishProgress(value.finish_progress),
  };
}

function parseFinishProgress(value: unknown): FinishProgress {
  const statuses = new Set([
    "queued",
    "running",
    "cancelling",
    "cancelled",
    "completed",
    "failed",
  ]);
  if (
    !isRecord(value) ||
    typeof value.finish_id !== "string" ||
    typeof value.status !== "string" ||
    !statuses.has(value.status) ||
    !Number.isSafeInteger(value.start_index) ||
    !Number.isSafeInteger(value.total) ||
    (value.processed_index !== null &&
      !Number.isSafeInteger(value.processed_index)) ||
    (value.error !== null && typeof value.error !== "string")
  ) {
    throw new Error("Invalid Finish progress response");
  }
  return {
    finish_id: value.finish_id,
    status: value.status as FinishProgress["status"],
    start_index: value.start_index as number,
    processed_index: value.processed_index as number | null,
    total: value.total as number,
    error: value.error as string | null,
  };
}

function parseCursorReplayProgress(value: unknown): CursorReplayProgress {
  if (
    !isRecord(value) ||
    typeof value.replay_id !== "string" ||
    !["queued", "running", "completed", "failed", "cancelled"].includes(
      String(value.status),
    ) ||
    !Number.isSafeInteger(value.target_index) ||
    typeof value.target_index !== "number" ||
    (value.processed_index !== null &&
      (!Number.isSafeInteger(value.processed_index) ||
        typeof value.processed_index !== "number")) ||
    (value.error !== null && typeof value.error !== "string")
  ) {
    throw new Error("Invalid fast replay response");
  }
  return {
    replay_id: value.replay_id,
    status: value.status as CursorReplayProgress["status"],
    target_index: value.target_index,
    processed_index: value.processed_index as number | null,
    error: value.error as string | null,
  };
}

function parseIndexedCandle(value: unknown): IndexedCandle {
  if (!isRecord(value) || !Number.isSafeInteger(value.index)) {
    throw new Error("Invalid indexed candle");
  }
  return {
    index: value.index as number,
    candle: parseCandle(value.candle),
  };
}

function parseCandle(value: unknown): MasterCandle {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.timestamp) ||
    !isFiniteNumber(value.open) ||
    !isFiniteNumber(value.high) ||
    !isFiniteNumber(value.low) ||
    !isFiniteNumber(value.close) ||
    !isFiniteNumber(value.volume)
  ) {
    throw new Error("Invalid OHLCV candle");
  }

  return {
    timestamp: value.timestamp as number,
    open: value.open,
    high: value.high,
    low: value.low,
    close: value.close,
    volume: value.volume,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
