import { defineStore } from "pinia";
import { markRaw, watch } from "vue";
import type { OhlcvBar } from "@/types/market";
import type { AggregatedOhlcvBar } from "@/services/aggregateOhlcv";
import { loadIndicatorVisuals } from "@/services/workspace";
import {
  createBacktest,
  CANDLE_PAGE_SIZE,
  EXECUTION_PAGE_SIZE,
  getEngineSnapshot,
  getPortfolioAtCursor,
  getStatus,
  loadCandles,
  loadChartBars,
  loadExecutionIntents,
  loadIndicatorMarkers,
  loadIndicatorValues,
  loadStrategySignals,
  navigate as navigateMaster,
  type EngineSnapshotResponse,
  type EngineState,
  type ExecutionIntent,
  type IndicatorMarker,
  type IndicatorValue,
  type IndicatorValuePoint,
  type MasterUpdate,
  type PortfolioState,
  type StrategySignal,
  type MasterView,
} from "@/services/master";
import type { IndicatorVisualEntry } from "@open-charts/visual";

const DEFAULT_SYMBOL = "BTCUSDT";
const ENGINE_WAIT_ATTEMPTS = 120;
const ENGINE_WAIT_INTERVAL_MS = 250;
const MAX_ANIMATION_FRAME_DELTA_MS = 100;
const activeLoadsByStore = new WeakMap<object, number>();

interface LoadAwareStore {
  loading: boolean;
}

function beginStoreLoad(store: LoadAwareStore): void {
  const activeLoads = (activeLoadsByStore.get(store) ?? 0) + 1;
  activeLoadsByStore.set(store, activeLoads);
  store.loading = true;
}

function endStoreLoad(store: LoadAwareStore): void {
  const activeLoads = Math.max(0, (activeLoadsByStore.get(store) ?? 1) - 1);
  if (activeLoads === 0) {
    activeLoadsByStore.delete(store);
  } else {
    activeLoadsByStore.set(store, activeLoads);
  }
  store.loading = activeLoads > 0;
}

function waitForStoreLoads(store: LoadAwareStore): Promise<void> {
  if (!store.loading) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = watch(
      () => store.loading,
      (loading) => {
        if (loading) return;
        stop();
        resolve();
      },
      { flush: "sync" },
    );
  });
}

interface PendingNavigation {
  direction: "next" | "prev";
  idempotencyKey: string;
}

interface BacktestState {
  /** Full source dataset loaded from Master; cursor movement only changes the prefix. */
  ohlcv: OhlcvBar[];
  /** Aggregated candle streams rebuilt only when a new source page is loaded. */
  chartBars: Record<string, AggregatedOhlcvBar[]>;
  indicatorPoints: IndicatorValuePoint[];
  /** Triggers UI updates when the raw indicator history is appended in place. */
  indicatorPointsVersion: number;
  indicatorPointKeys: string[];
  indicatorVisuals: IndicatorVisualEntry[];
  strategySignals: StrategySignal[];
  indicatorMarkers: IndicatorMarker[];
  executionIntents: ExecutionIntent[];
  view: MasterView | null;
  /** Display cursor; completed Finish results can be browsed without moving Master. */
  displayIndex: number;
  animationTargetIndex: number | null;
  isAnimating: boolean;
  animationPaused: boolean;
  animationEpoch: number;
  animationDelayMs: number;
  engineState: EngineState | null;
  finishCompleted: boolean;
  loading: boolean;
  loadingProgress: number;
  loadingPhase: string;
  error: string | null;
  pendingNavigation: PendingNavigation | null;
  updateConnectionId: number | null;
  updateSequence: number;
}

export const useBacktestStore = defineStore("backtest", {
  state: (): BacktestState => ({
    ohlcv: markRaw([]),
    chartBars: markRaw({ "1m": [] }),
    indicatorPoints: markRaw([]),
    indicatorPointsVersion: 0,
    indicatorPointKeys: markRaw([]),
    indicatorVisuals: [],
    strategySignals: markRaw([]),
    indicatorMarkers: markRaw([]),
    executionIntents: markRaw([]),
    view: null,
    displayIndex: -1,
    animationTargetIndex: null,
    isAnimating: false,
    animationPaused: false,
    animationEpoch: 0,
    animationDelayMs: 2,
    engineState: null,
    finishCompleted: false,
    loading: false,
    loadingProgress: 0,
    loadingPhase: "Connecting to Master…",
    error: null,
    pendingNavigation: null,
    updateConnectionId: null,
    updateSequence: -1,
  }),

  getters: {
    symbol: (state) => state.view?.symbol ?? null,
    cursor: (state) => state.displayIndex,
    barCount: (state) => state.view?.size ?? 0,
    chartTimeframes: (state): string[] =>
      (state.engineState?.aggregator.timeframes ?? [])
        .map(({ label }) => label)
        .filter((timeframe) => timeframe !== "1m"),
    visibleOhlcv: (state): OhlcvBar[] =>
      state.ohlcv.slice(0, Math.max(0, state.displayIndex + 1)),
    visibleBarCount: (state) =>
      Math.max(0, Math.min(state.displayIndex + 1, state.ohlcv.length)),
    lastBar: (state) =>
      state.displayIndex < 0 ? undefined : state.ohlcv[state.displayIndex],
    lastPrice: (state) =>
      (state.displayIndex < 0
        ? undefined
        : state.ohlcv[state.displayIndex]?.close) ?? null,
    canGoPrev: (state) =>
      state.finishCompleted
        ? state.displayIndex > 0
        : (state.view?.can_prev ?? false),
    canGoNext: (state) =>
      state.finishCompleted
        ? state.displayIndex + 1 < (state.view?.size ?? 0)
        : (state.view?.can_next ?? false),
    atDatasetEnd: (state) =>
      state.view !== null && state.displayIndex === state.view.size - 1,
    latestIndicators: (state): IndicatorValue[] => {
      // The points array is intentionally raw and appended in place.
      void state.indicatorPointsVersion;
      const latest = new Map<string, IndicatorValue>();
      let low = 0;
      let high = state.indicatorPoints.length;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if (
          state.indicatorPoints[middle]!.completedAtIndex <=
          state.displayIndex
        ) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }

      for (
        let index = low - 1;
        index >= 0 && latest.size < state.indicatorPointKeys.length;
        index--
      ) {
        const point = state.indicatorPoints[index]!;
        const key = `${point.name}\0${point.timeframe}`;
        if (!latest.has(key)) {
          latest.set(key, {
            name: point.name,
            timeframe: point.timeframe,
            value: point.value,
            completedAtIndex: point.completedAtIndex,
          });
        }
      }
      return [...latest.values()].sort(
        (left, right) =>
          left.timeframe.localeCompare(right.timeframe) ||
          left.name.localeCompare(right.name),
      );
    },
  },

  actions: {
    setAnimationPaused(paused: boolean) {
      this.animationPaused = paused;
    },

    stopAnimationAt(targetIndex: number | null) {
      this.animationEpoch += 1;
      this.displayIndex = targetIndex ?? -1;
      this.animationTargetIndex = targetIndex;
      this.isAnimating = false;
      this.animationPaused = false;
    },

    setAnimationDelay(delayMs: number) {
      this.animationDelayMs =
        Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    },

    async animateCursorTo(targetIndex: number | null) {
      if (targetIndex === null) {
        this.animationEpoch += 1;
        this.animationTargetIndex = null;
        this.displayIndex = -1;
        this.isAnimating = false;
        this.animationPaused = false;
        return;
      }

      this.animationTargetIndex = targetIndex;
      if (targetIndex <= this.displayIndex) {
        this.animationEpoch += 1;
        this.displayIndex = targetIndex;
        this.isAnimating = false;
        this.animationPaused = false;
        return;
      }

      if (this.animationDelayMs === 0) {
        this.animationEpoch += 1;
        this.displayIndex = targetIndex;
        this.isAnimating = false;
        this.animationPaused = false;
        return;
      }

      // New Master updates move the destination of the same animation instead
      // of cancelling it and restarting its timer on every batch.
      if (this.isAnimating) return;

      const epoch = ++this.animationEpoch;
      this.isAnimating = true;
      let previousFrameTime = performance.now();
      let fractionalBars = 0;
      try {
        while (epoch === this.animationEpoch) {
          const currentTarget = this.animationTargetIndex;
          if (currentTarget === null) return;
          if (this.displayIndex >= currentTarget) {
            this.displayIndex = currentTarget;
            break;
          }

          await new Promise<void>((resolve) => {
            window.requestAnimationFrame(() => resolve());
          });
          if (epoch !== this.animationEpoch) return;

          const now = performance.now();
          if (this.animationPaused) {
            previousFrameTime = now;
            continue;
          }

          const elapsedMs = Math.min(
            MAX_ANIMATION_FRAME_DELTA_MS,
            Math.max(0, now - previousFrameTime),
          );
          previousFrameTime = now;

          const delayMs = this.animationDelayMs;
          const nextTarget = this.animationTargetIndex;
          if (nextTarget === null) return;
          if (delayMs === 0) {
            this.displayIndex = nextTarget;
            fractionalBars = 0;
            continue;
          }

          fractionalBars += elapsedMs / delayMs;
          const barsToAdvance = Math.floor(fractionalBars);
          if (barsToAdvance > 0) {
            this.displayIndex = Math.min(
              nextTarget,
              this.displayIndex + barsToAdvance,
            );
            fractionalBars -= barsToAdvance;
          }
        }
      } finally {
        if (epoch === this.animationEpoch) this.isAnimating = false;
      }
    },

    async initialize(
      options: { startIfIdle?: boolean; symbol?: string } = {},
    ): Promise<void> {
      if (this.loading) {
        await waitForStoreLoads(this);
        return this.initialize(options);
      }
      beginStoreLoad(this);
      this.error = null;
      this.loadingProgress = 2;
      this.loadingPhase = "Checking the active backtest…";
      const updateConnectionId = this.updateConnectionId;
      const updateSequence = this.updateSequence;
      let retryAfterUpdate = false;
      try {
        let view = await getStatus();
        this.loadingProgress = 6;
        if (view.status === "idle" && options.startIfIdle) {
          view = await createBacktest(
            options.symbol ?? DEFAULT_SYMBOL,
            crypto.randomUUID(),
          );
        }
        if (view.status === "idle") {
          if (
            this.updateConnectionId !== updateConnectionId ||
            this.updateSequence !== updateSequence
          ) {
            retryAfterUpdate = true;
            return;
          }
          this.ohlcv = markRaw([]);
          this.chartBars = markRaw({ "1m": [] });
          this.indicatorPoints = markRaw([]);
          this.indicatorPointsVersion++;
          this.indicatorPointKeys = markRaw([]);
          this.indicatorVisuals = [];
          this.strategySignals = markRaw([]);
          this.indicatorMarkers = markRaw([]);
          this.executionIntents = markRaw([]);
          this.view = view;
          this.animationEpoch += 1;
          this.displayIndex = -1;
          this.animationTargetIndex = null;
          this.isAnimating = false;
          this.animationPaused = false;
          this.engineState = null;
          this.finishCompleted = false;
          this.pendingNavigation = null;
          this.loadingProgress = 100;
          this.loadingPhase = "Ready";
          return;
        }
        if (view.backtest_id === null) {
          throw new Error("Master did not return an active backtest");
        }

        this.loadingProgress = 9;
        this.loadingPhase = "Waiting for a consistent engine snapshot…";
        const snapshot = await waitForStableEngineState(view.backtest_id);
        this.assertSameBacktest(snapshot, view.backtest_id);
        this.loadingProgress = 10;
        this.loadingPhase = "Loading candles, indicators and chart data…";
        const data = await loadBacktestData(
          snapshot.status,
          (completed, total) => {
            this.loadingProgress = Math.min(
              99,
              10 + Math.floor((completed / total) * 89),
            );
          },
        );
        if (
          this.updateConnectionId !== updateConnectionId ||
          this.updateSequence !== updateSequence
        ) {
          retryAfterUpdate = true;
          return;
        }
        this.setBacktestData(
          snapshot.status,
          snapshot.engine_state,
          data,
          isCompletedFinish(snapshot.finish_progress),
        );
        this.pendingNavigation = null;
        this.loadingProgress = 100;
        this.loadingPhase = "Ready";
      } catch (error) {
        this.error = errorMessage(error);
        this.loadingPhase = "Could not restore the backtest.";
      } finally {
        endStoreLoad(this);
        if (retryAfterUpdate) await this.initialize(options);
      }
    },

    async startBacktest(symbol = DEFAULT_SYMBOL) {
      await this.initialize({ startIfIdle: true, symbol });
    },

    async prev(batchSize = 1) {
      await this.navigate("prev", batchSize);
    },

    async next(batchSize = 1) {
      await this.navigate("next", batchSize);
    },

    async navigate(direction: "next" | "prev", batchSize = 1) {
      if (
        this.loading ||
        (this.isAnimating && !this.animationPaused) ||
        !this.view
      ) {
        return;
      }
      if (direction === "next" && !this.canGoNext) return;
      if (direction === "prev" && !this.canGoPrev) return;
      if (this.finishCompleted) {
        const step = Number.isFinite(batchSize)
          ? Math.max(1, Math.floor(batchSize))
          : 1;
        const currentIndex = this.displayIndex;
        const targetIndex =
          direction === "next"
            ? Math.min(currentIndex + step, this.view.size - 1)
            : Math.max(currentIndex - step, 0);
        await this.animateCursorTo(targetIndex);
        return;
      }
      if (
        this.pendingNavigation !== null &&
        this.pendingNavigation.direction !== direction
      ) {
        this.error = "Retry the pending cursor operation first.";
        return;
      }

      beginStoreLoad(this);
      this.error = null;
      const request =
        this.pendingNavigation ?? {
          direction,
          idempotencyKey: crypto.randomUUID(),
        };
      const previousIndex = this.view.index;
      const updateConnectionId = this.updateConnectionId;
      const updateSequence = this.updateSequence;
      this.pendingNavigation = request;

      try {
        await navigateMaster(direction, request.idempotencyKey);
        const backtestId = this.view.backtest_id;
        if (backtestId === null) {
          throw new Error("There is no active backtest");
        }
        const snapshot = await waitForStableEngineState(backtestId);
        this.assertSameBacktest(snapshot, backtestId);
        const barsToLoad = candlesToPrefetch(snapshot.status);
        let candles = this.ohlcv;
        let chartBars = this.chartBars;
        if (barsToLoad > candles.length) {
          const from = candles.length;
          const count = barsToLoad - from;
          const [nextPage, chartPage] = await Promise.all([
            loadCandles(backtestId, from, count),
            loadChartBars(backtestId, from, count),
          ]);
          candles = [...candles, ...nextPage];
          chartBars = appendChartBars(
            chartBars,
            nextPage,
            from,
            chartPage,
          );
        }
        let nextIndicatorPoints: IndicatorValuePoint[] = [];
        let nextIndicatorMarkers: IndicatorMarker[] = [];
        let nextSignals: StrategySignal[] = [];
        let nextExecutionIntents: ExecutionIntent[] = [];
        const targetIndex = snapshot.status.index;
        if (direction === "next" && targetIndex !== null) {
          const from = previousIndex === null ? 0 : previousIndex + 1;
          const count = targetIndex - from + 1;
          [
            nextIndicatorPoints,
            nextIndicatorMarkers,
            nextSignals,
            nextExecutionIntents,
          ] = await Promise.all([
            count > 0
              ? loadIndicatorValues(backtestId, from, count)
              : Promise.resolve([] as IndicatorValuePoint[]),
            count > 0
              ? loadIndicatorMarkers(backtestId, from, count)
              : Promise.resolve([] as IndicatorMarker[]),
            count > 0
              ? loadStrategySignals(backtestId, from, count)
              : Promise.resolve([] as StrategySignal[]),
            count > 0
              ? loadExecutionIntents(backtestId, from, count)
              : Promise.resolve([] as ExecutionIntent[]),
          ]);
        }
        if (
          this.updateConnectionId !== updateConnectionId ||
          this.updateSequence !== updateSequence
        ) {
          return;
        }
        let indicatorPoints = this.indicatorPoints;
        let indicatorPointsChanged = false;
        let indicatorPointKeys = this.indicatorPointKeys;
        let strategySignals = this.strategySignals;
        let indicatorMarkers = this.indicatorMarkers;
        let executionIntents = this.executionIntents;
        if (nextIndicatorPoints.length > 0) {
          const mergedPoints = mergeIndicatorPoints(
            indicatorPoints,
            nextIndicatorPoints,
          );
          indicatorPoints = mergedPoints.points;
          indicatorPointsChanged = mergedPoints.changed;
          indicatorPointKeys = mergeIndicatorPointKeys(
            indicatorPointKeys,
            nextIndicatorPoints,
          );
        }
        if (nextSignals.length > 0) {
          strategySignals = mergeStrategySignals(strategySignals, nextSignals);
        }
        if (nextIndicatorMarkers.length > 0) {
          indicatorMarkers = mergeIndicatorMarkers(
            indicatorMarkers,
            nextIndicatorMarkers,
          );
        }
        if (nextExecutionIntents.length > 0) {
          executionIntents = mergeExecutionIntents(
            executionIntents,
            nextExecutionIntents,
          );
        }
        this.ohlcv = markRaw(candles);
        this.chartBars = markRaw(chartBars);
        this.indicatorPoints = markRaw(indicatorPoints);
        if (indicatorPointsChanged) this.indicatorPointsVersion++;
        if (indicatorPointKeys !== this.indicatorPointKeys) {
          this.indicatorPointKeys = markRaw(indicatorPointKeys);
        }
        if (strategySignals !== this.strategySignals) {
          this.strategySignals = markRaw(strategySignals);
        }
        if (indicatorMarkers !== this.indicatorMarkers) {
          this.indicatorMarkers = markRaw(indicatorMarkers);
        }
        if (executionIntents !== this.executionIntents) {
          this.executionIntents = markRaw(executionIntents);
        }
        this.view = snapshot.status;
        this.engineState = snapshot.engine_state;
        this.setAnimationPaused(false);
        await this.animateCursorTo(snapshot.status.index);
        this.pendingNavigation = null;
      } catch (error) {
        this.error = errorMessage(error);
      } finally {
        endStoreLoad(this);
      }
    },

    async receiveUpdate(update: MasterUpdate) {
      if (this.updateConnectionId !== update.connectionId) {
        this.updateConnectionId = update.connectionId;
        this.updateSequence = -1;
      }
      if (update.sequence <= this.updateSequence) return;
      this.updateSequence = update.sequence;

      const backtestId = update.status.backtest_id;
      if (backtestId === null || update.status.status === "idle") {
        this.animationEpoch += 1;
        this.displayIndex = -1;
        this.animationTargetIndex = null;
        this.isAnimating = false;
        this.animationPaused = false;
        this.ohlcv = markRaw([]);
        this.chartBars = markRaw({ "1m": [] });
        this.indicatorPoints = markRaw([]);
        this.indicatorPointsVersion++;
        this.indicatorPointKeys = markRaw([]);
        this.indicatorVisuals = [];
        this.strategySignals = markRaw([]);
        this.indicatorMarkers = markRaw([]);
        this.executionIntents = markRaw([]);
        this.view = update.status;
        this.engineState = null;
        this.finishCompleted = false;
        this.pendingNavigation = null;
        return;
      }

      const engineState = update.engine_state;
      if (
        engineState === null ||
        engineState.backtest_id !== backtestId ||
        engineState.revision_id !== update.status.revision_id ||
        engineState.cursor_index !== update.status.index
      ) {
        return;
      }

      const backtestChanged = this.view?.backtest_id !== backtestId;
      const wasBrowsingFinishedResults =
        this.finishCompleted &&
        !backtestChanged &&
        this.displayIndex !== (this.view?.index ?? -1);
      if (backtestChanged) this.finishCompleted = false;
      const finishJustCompleted =
        update.finish_progress?.status === "completed" &&
        !this.finishCompleted;
      if (finishJustCompleted) {
        this.finishCompleted = true;
        // Stop synchronously on the Runner's terminal update, before loading
        // any remaining chart data for this cursor.
        this.stopAnimationAt(update.status.index);
      } else if (
        update.finish_progress !== null &&
        update.finish_progress.status !== "completed"
      ) {
        this.finishCompleted = false;
      }

      const previousIndex = this.view?.index ?? null;
      beginStoreLoad(this);
      this.error = null;
      try {
        if (backtestChanged) {
          const data = await loadBacktestData(update.status);
          if (
            this.updateConnectionId !== update.connectionId ||
            this.updateSequence !== update.sequence
          ) {
            return;
          }
          this.setBacktestData(
            update.status,
            engineState,
            data,
            isCompletedFinish(update.finish_progress),
          );
          this.pendingNavigation = null;
          return;
        }

        const barsToLoad = candlesToPrefetch(update.status);
        let candles = this.ohlcv;
        let chartBars = this.chartBars;
        if (barsToLoad > candles.length) {
          const from = candles.length;
          const count = barsToLoad - from;
          const [nextPage, chartPage] = await Promise.all([
            loadCandles(backtestId, from, count),
            loadChartBars(backtestId, from, count),
          ]);
          candles = [...candles, ...nextPage];
          chartBars = appendChartBars(
            chartBars,
            nextPage,
            from,
            chartPage,
          );
        }

        let indicatorValues = update.indicator_values;
        let indicatorMarkers = update.indicator_markers;
        let strategySignals = update.strategy_signals;
        let executionIntents: ExecutionIntent[] = [];
        if (update.status.index !== null) {
          const from = previousIndex === null ? 0 : previousIndex + 1;
          const count = update.status.index - from + 1;
          if (count > 0) {
            [
              indicatorValues,
              indicatorMarkers,
              strategySignals,
              executionIntents,
            ] = await Promise.all([
              loadIndicatorValues(backtestId, from, count),
              loadIndicatorMarkers(backtestId, from, count),
              loadStrategySignals(backtestId, from, count),
              loadExecutionIntents(backtestId, from, count),
            ]);
          }
        }
        if (
          this.updateConnectionId !== update.connectionId ||
          this.updateSequence !== update.sequence
        ) {
          return;
        }

        const cursorMovedBackward =
          previousIndex !== null &&
          (update.status.index === null ||
            update.status.index < previousIndex);
        if (cursorMovedBackward) {
          const throughIndex = update.status.index ?? -1;
          const retainedIndicatorPoints = this.indicatorPoints.filter(
            (point) => point.completedAtIndex <= throughIndex,
          );
          if (retainedIndicatorPoints.length !== this.indicatorPoints.length) {
            this.indicatorPoints = markRaw(retainedIndicatorPoints);
            this.indicatorPointsVersion++;
          }
          this.indicatorPointKeys = markRaw(
            indicatorPointKeysFrom(retainedIndicatorPoints),
          );
          this.strategySignals = markRaw(
            this.strategySignals.filter(
              (signal) => signal.completedAtIndex <= throughIndex,
            ),
          );
          this.indicatorMarkers = markRaw(
            this.indicatorMarkers.filter(
              (marker) => marker.completedAtIndex <= throughIndex,
            ),
          );
          this.executionIntents = markRaw(
            this.executionIntents.filter(
              (intent) => intent.payload.index <= throughIndex,
            ),
          );
        }

        if (candles !== this.ohlcv) {
          this.ohlcv = markRaw(candles);
          this.chartBars = markRaw(chartBars);
        }
        const mergedPoints = mergeIndicatorPoints(
          this.indicatorPoints,
          indicatorValues,
        );
        this.indicatorPoints = markRaw(mergedPoints.points);
        if (mergedPoints.changed) this.indicatorPointsVersion++;
        const nextIndicatorPointKeys = mergeIndicatorPointKeys(
          this.indicatorPointKeys,
          indicatorValues,
        );
        if (nextIndicatorPointKeys !== this.indicatorPointKeys) {
          this.indicatorPointKeys = markRaw(nextIndicatorPointKeys);
        }
        const nextStrategySignals = mergeStrategySignals(
          this.strategySignals,
          strategySignals,
        );
        if (nextStrategySignals !== this.strategySignals) {
          this.strategySignals = markRaw(nextStrategySignals);
        }
        const nextIndicatorMarkers = mergeIndicatorMarkers(
          this.indicatorMarkers,
          indicatorMarkers,
        );
        if (nextIndicatorMarkers !== this.indicatorMarkers) {
          this.indicatorMarkers = markRaw(nextIndicatorMarkers);
        }
        if (executionIntents.length > 0) {
          const nextExecutionIntents = mergeExecutionIntents(
            this.executionIntents,
            executionIntents,
          );
          if (nextExecutionIntents !== this.executionIntents) {
            this.executionIntents = markRaw(nextExecutionIntents);
          }
        }
        const animationAlreadyTargetsThisCursor =
          this.isAnimating && this.view?.index === update.status.index;
        const hasPendingNavigation = this.pendingNavigation !== null;
        this.view = update.status;
        this.engineState = engineState;
        if (hasPendingNavigation) this.setAnimationPaused(false);
        if (
          !finishJustCompleted &&
          !animationAlreadyTargetsThisCursor &&
          !wasBrowsingFinishedResults
        ) {
          void this.animateCursorTo(update.status.index).catch((error: unknown) => {
            this.error = errorMessage(error);
          });
        }
        this.pendingNavigation = null;
      } catch (error) {
        this.error = errorMessage(error);
      } finally {
        endStoreLoad(this);
      }
    },

    async loadConfirmedReport(cursorIndex?: number) {
      const currentView = this.view;
      const backtestId = currentView?.backtest_id;
      if (backtestId === null || backtestId === undefined || !currentView) {
        throw new Error("There is no active backtest to report");
      }
      const selectedCursorIndex = cursorIndex ?? this.cursor;
      if (
        !Number.isSafeInteger(selectedCursorIndex) ||
        selectedCursorIndex < -1 ||
        selectedCursorIndex >= currentView.size
      ) {
        throw new RangeError("Report cursor is outside the backtest dataset");
      }

      const index = selectedCursorIndex < 0 ? null : selectedCursorIndex;
      const currentEngineState = this.engineState;
      let portfolioState: PortfolioState | null = null;
      if (
        currentEngineState?.backtest_id === backtestId &&
        currentEngineState.revision_id === currentView.revision_id &&
        currentEngineState.cursor_index === index
      ) {
        portfolioState = currentEngineState.executor.portfolio;
      } else if (index !== null) {
        const historicalPortfolio = await getPortfolioAtCursor(backtestId, index);
        if (
          historicalPortfolio.revision_id !== currentView.revision_id ||
          historicalPortfolio.index !== index
        ) {
          throw new Error("Master returned a portfolio for a different cursor");
        }
        portfolioState = historicalPortfolio.portfolio;
      }
      if (!portfolioState) {
        throw new Error("No exact portfolio state exists for this cursor");
      }
      if (
        this.view?.backtest_id !== backtestId ||
        this.view.revision_id !== currentView.revision_id
      ) {
        throw new Error("The backtest changed while loading the report");
      }

      const bar = index === null ? null : this.ohlcv[index];
      if (index !== null && !bar) {
        throw new Error("The candle for the report cursor is not loaded");
      }

      return {
        status: {
          ...currentView,
          index,
          can_prev: index !== null && index > 0,
          can_next:
            index === null ? currentView.size > 0 : index + 1 < currentView.size,
          candle: bar
            ? {
                timestamp: Math.round(bar.time * 1_000),
                open: bar.open,
                high: bar.high,
                low: bar.low,
                close: bar.close,
                volume: bar.volume,
              }
            : null,
        },
        portfolioState,
        executionIntents: this.executionIntents,
      };
    },

    setBacktestData(
      view: MasterView,
      engineState: EngineState | null,
      data: BacktestData,
      finishCompleted = false,
    ) {
      this.ohlcv = markRaw(data.ohlcv);
      this.chartBars = markRaw(data.chartBars);
      this.indicatorPoints = markRaw(data.indicatorPoints);
      this.indicatorPointsVersion++;
      this.indicatorPointKeys = markRaw(
        indicatorPointKeysFrom(data.indicatorPoints),
      );
      this.indicatorVisuals = data.indicatorVisuals;
      this.strategySignals = markRaw(data.strategySignals);
      this.indicatorMarkers = markRaw(data.indicatorMarkers);
      this.executionIntents = markRaw(data.executionIntents);
      this.view = view;
      this.animationEpoch += 1;
      this.displayIndex = view.index ?? -1;
      this.animationTargetIndex = view.index;
      this.isAnimating = false;
      this.animationPaused = false;
      this.engineState = engineState;
      this.finishCompleted = finishCompleted;
    },

    assertSameBacktest(
      snapshot: EngineSnapshotResponse,
      expectedBacktestId: string,
    ) {
      if (
        snapshot.status.backtest_id !== expectedBacktestId ||
        snapshot.engine_state?.backtest_id !== expectedBacktestId ||
        snapshot.engine_state.revision_id !== snapshot.status.revision_id ||
        snapshot.engine_state.cursor_index !== snapshot.status.index
      ) {
        throw new Error(
          "The cursor and the confirmed engine state do not match",
        );
      }
    },
  },
});

interface BacktestData {
  ohlcv: OhlcvBar[];
  chartBars: Record<string, AggregatedOhlcvBar[]>;
  indicatorPoints: IndicatorValuePoint[];
  indicatorVisuals: IndicatorVisualEntry[];
  strategySignals: StrategySignal[];
  indicatorMarkers: IndicatorMarker[];
  executionIntents: ExecutionIntent[];
}

async function loadBacktestData(
  view: MasterView,
  onProgress?: (completed: number, total: number) => void,
): Promise<BacktestData> {
  const backtestId = view.backtest_id;
  if (backtestId === null) throw new Error("There is no active backtest");

  const barsToLoad = candlesToPrefetch(view);
  const resultCount = view.index === null ? 0 : view.index + 1;
  const pageCount = (count: number) => Math.ceil(count / CANDLE_PAGE_SIZE);
  const taskPageCounts = {
    candles: pageCount(barsToLoad),
    indicatorPoints: pageCount(resultCount),
    strategySignals: pageCount(resultCount),
    indicatorMarkers: pageCount(resultCount),
    executionIntents: Math.ceil(resultCount / EXECUTION_PAGE_SIZE),
    chartBars: pageCount(barsToLoad),
    indicatorVisuals: 1,
  };
  const totalPages = Object.values(taskPageCounts).reduce(
    (total, count) => total + count,
    0,
  );
  const completedByTask = new Map<string, number>();
  const reportTaskProgress = (task: string, completed: number) => {
    completedByTask.set(task, completed);
    const totalCompleted = [...completedByTask.values()].reduce(
      (total, count) => total + count,
      0,
    );
    onProgress?.(totalCompleted, totalPages);
  };
  const [
    ohlcv,
    indicatorPoints,
    strategySignals,
    indicatorMarkers,
    executionIntents,
    indicatorVisuals,
    timeframeBars,
  ] = await Promise.all([
      barsToLoad === 0
        ? Promise.resolve([] as OhlcvBar[])
        : loadCandles(backtestId, 0, barsToLoad, (completed) =>
            reportTaskProgress("candles", completed),
          ),
      resultCount === 0
        ? Promise.resolve([] as IndicatorValuePoint[])
        : loadIndicatorValues(backtestId, 0, resultCount, (completed) =>
            reportTaskProgress("indicatorPoints", completed),
          ),
      resultCount === 0
        ? Promise.resolve([] as StrategySignal[])
        : loadStrategySignals(backtestId, 0, resultCount, (completed) =>
            reportTaskProgress("strategySignals", completed),
          ),
      resultCount === 0
        ? Promise.resolve([] as IndicatorMarker[])
        : loadIndicatorMarkers(backtestId, 0, resultCount, (completed) =>
            reportTaskProgress("indicatorMarkers", completed),
          ),
      resultCount === 0
        ? Promise.resolve([] as ExecutionIntent[])
        : loadExecutionIntents(
            backtestId,
            0,
            resultCount,
            (completed) =>
              reportTaskProgress("executionIntents", completed),
          ),
      loadIndicatorVisuals(view.revision_id).then((visuals) => {
        reportTaskProgress("indicatorVisuals", 1);
        return visuals;
      }),
      barsToLoad === 0
        ? Promise.resolve({} as Record<string, AggregatedOhlcvBar[]>)
        : loadChartBars(backtestId, 0, barsToLoad, (completed) =>
            reportTaskProgress("chartBars", completed),
          ),
    ]);

  return {
    ohlcv,
    chartBars: appendChartBars({}, ohlcv, 0, timeframeBars),
    indicatorPoints,
    indicatorVisuals,
    strategySignals,
    indicatorMarkers,
    executionIntents,
  };
}

function appendChartBars(
  existing: Record<string, AggregatedOhlcvBar[]>,
  sourcePage: readonly OhlcvBar[],
  from: number,
  timeframeBars: Record<string, AggregatedOhlcvBar[]>,
): Record<string, AggregatedOhlcvBar[]> {
  const result: Record<string, AggregatedOhlcvBar[]> = {
    ...existing,
    "1m": [
      ...(existing["1m"] ?? []),
      ...sourcePage.map((bar, offset) => ({
        completedAtIndex: from + offset,
        bar,
      })),
    ],
  };
  for (const [timeframe, bars] of Object.entries(timeframeBars)) {
    result[timeframe] = [...(existing[timeframe] ?? []), ...bars];
  }
  return result;
}

async function waitForStableEngineState(
  backtestId: string,
): Promise<EngineSnapshotResponse> {
  for (let attempt = 0; attempt < ENGINE_WAIT_ATTEMPTS; attempt++) {
    const snapshot = await getEngineSnapshot();
    if (
      snapshot.pending_event_id === null &&
      snapshot.status.backtest_id === backtestId &&
      snapshot.engine_state?.backtest_id === backtestId &&
      snapshot.engine_state.cursor_index === snapshot.status.index
    ) {
      return snapshot;
    }
    await new Promise((resolve) =>
      window.setTimeout(resolve, ENGINE_WAIT_INTERVAL_MS),
    );
  }
  throw new Error("Timed out waiting for the confirmed engine state");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

function candlesToPrefetch(view: MasterView): number {
  if (view.index === null) return 0;
  const required = view.index + 1;
  const pageBoundary =
    Math.ceil(required / CANDLE_PAGE_SIZE) * CANDLE_PAGE_SIZE;
  return Math.min(view.size, pageBoundary);
}

function isCompletedFinish(
  progress:
    | EngineSnapshotResponse["finish_progress"]
    | MasterUpdate["finish_progress"],
): boolean {
  return progress?.status === "completed";
}

interface IndicatorPointsMerge {
  points: IndicatorValuePoint[];
  changed: boolean;
}

function mergeIndicatorPoints(
  existing: IndicatorValuePoint[],
  additions: IndicatorValuePoint[],
): IndicatorPointsMerge {
  if (additions.length === 0) return { points: existing, changed: false };

  let additionsAreOrdered = true;
  const lastExisting = existing.at(-1);
  let previousAddition: IndicatorValuePoint | undefined;
  let canAppend = true;
  for (const point of additions) {
    if (previousAddition !== undefined) {
      const order = compareIndicatorPoints(previousAddition, point);
      if (order >= 0) {
        additionsAreOrdered = false;
        canAppend = false;
      }
    } else if (
      lastExisting !== undefined &&
      compareIndicatorPoints(lastExisting, point) >= 0
    ) {
      canAppend = false;
    }
    if (!additionsAreOrdered) {
      break;
    }
    previousAddition = point;
  }
  if (canAppend) {
    for (const point of additions) existing.push(point);
    return { points: existing, changed: true };
  }
  if (additionsAreOrdered) {
    const alreadyPresent = existingPointsMatch(
      existing,
      additions,
      compareIndicatorPoints,
      (left, right) => left.value === right.value,
    );
    if (alreadyPresent) return { points: existing, changed: false };
  }

  const merged = new Map(
    existing.map((point) => [
      `${point.name}\0${point.timeframe}\0${point.completedAtIndex}`,
      point,
    ]),
  );
  for (const point of additions) {
    merged.set(
      `${point.name}\0${point.timeframe}\0${point.completedAtIndex}`,
      point,
    );
  }
  return {
    points: [...merged.values()].sort(compareIndicatorPoints),
    changed: true,
  };
}

function compareIndicatorPoints(
  left: IndicatorValuePoint,
  right: IndicatorValuePoint,
): number {
  return (
    left.completedAtIndex - right.completedAtIndex ||
    left.timeframe.localeCompare(right.timeframe) ||
    left.name.localeCompare(right.name)
  );
}

function existingPointsMatch<T>(
  existing: readonly T[],
  additions: readonly T[],
  compare: (left: T, right: T) => number,
  sameValue: (left: T, right: T) => boolean,
): boolean {
  if (additions.length === 0) return true;
  let low = 0;
  let high = existing.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (compare(existing[middle]!, additions[0]!) < 0) low = middle + 1;
    else high = middle;
  }

  let existingIndex = low;
  for (const addition of additions) {
    while (
      existingIndex < existing.length &&
      compare(existing[existingIndex]!, addition) < 0
    ) {
      existingIndex++;
    }
    const current = existing[existingIndex];
    if (
      !current ||
      compare(current, addition) !== 0 ||
      !sameValue(current, addition)
    ) {
      return false;
    }
    existingIndex++;
  }
  return true;
}

function mergeIndicatorPointKeys(
  existing: string[],
  additions: readonly IndicatorValuePoint[],
): string[] {
  if (additions.length === 0) return existing;
  const keys = new Set(existing);
  for (const point of additions) {
    keys.add(`${point.name}\0${point.timeframe}`);
  }
  return keys.size === existing.length ? existing : [...keys];
}

function indicatorPointKeysFrom(
  points: readonly IndicatorValuePoint[],
): string[] {
  return mergeIndicatorPointKeys([], points);
}

function mergeStrategySignals(
  existing: StrategySignal[],
  additions: StrategySignal[],
): StrategySignal[] {
  if (additions.length === 0) return existing;

  let additionsAreOrdered = true;
  const lastExisting = existing.at(-1);
  let previousAddition: StrategySignal | undefined;
  let canAppend = true;
  for (const signal of additions) {
    if (previousAddition !== undefined) {
      const order = compareStrategySignals(previousAddition, signal);
      if (order >= 0) {
        additionsAreOrdered = false;
        canAppend = false;
      }
    } else if (
      lastExisting !== undefined &&
      compareStrategySignals(lastExisting, signal) >= 0
    ) {
      canAppend = false;
    }
    if (!additionsAreOrdered) {
      break;
    }
    previousAddition = signal;
  }
  if (canAppend) return [...existing, ...additions];
  if (
    additionsAreOrdered &&
    existingPointsMatch(
      existing,
      additions,
      compareStrategySignals,
      sameStrategySignal,
    )
  ) {
    return existing;
  }

  const merged = new Map(existing.map((signal) => [signal.id, signal]));
  for (const signal of additions) merged.set(signal.id, signal);
  return [...merged.values()].sort(compareStrategySignals);
}

function mergeIndicatorMarkers(
  existing: IndicatorMarker[],
  additions: IndicatorMarker[],
): IndicatorMarker[] {
  if (additions.length === 0) return existing;
  const merged = new Map(existing.map((marker) => [marker.id, marker]));
  let changed = false;
  for (const marker of additions) {
    if (merged.has(marker.id)) continue;
    merged.set(marker.id, marker);
    changed = true;
  }
  if (!changed) return existing;
  return [...merged.values()].sort(compareIndicatorMarkers);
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

function mergeExecutionIntents(
  existing: ExecutionIntent[],
  additions: ExecutionIntent[],
): ExecutionIntent[] {
  if (additions.length === 0) return existing;
  const merged = new Map(
    existing.map((intent) => [intent.eventId, intent]),
  );
  let changed = false;
  for (const intent of additions) {
    if (merged.has(intent.eventId)) continue;
    merged.set(intent.eventId, intent);
    changed = true;
  }
  if (!changed) return existing;
  return [...merged.values()].sort(
    (left, right) =>
      left.payload.index - right.payload.index ||
      left.eventId.localeCompare(right.eventId),
  );
}

function compareStrategySignals(
  left: StrategySignal,
  right: StrategySignal,
): number {
  return (
    left.completedAtIndex - right.completedAtIndex ||
    left.id.localeCompare(right.id)
  );
}

function sameStrategySignal(
  left: StrategySignal,
  right: StrategySignal,
): boolean {
  return (
    left.id === right.id &&
    left.strategy === right.strategy &&
    left.action === right.action &&
    left.timeframe === right.timeframe &&
    left.completedAtIndex === right.completedAtIndex &&
    left.fastValue === right.fastValue &&
    left.slowValue === right.slowValue
  );
}
