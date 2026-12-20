<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  watch,
  type CSSProperties,
} from "vue";
import { CalendarDate, DateFormatter } from "@internationalized/date";
import {
  CodeXml,
  FileText,
  Minus,
  Pause,
  Play,
  Plus,
  Smartphone,
  StepBack,
  StepForward,
  X,
} from "@lucide/vue";
import Muuri from "muuri";
import BacktestChart from "@/components/BacktestChart.vue";
import BacktestReport from "@/components/BacktestReport.vue";
import { useBacktestStore } from "@/stores/backtest";
import { isMainChartPane } from "@/utils/chartPane";
import {
  applyWorkspace,
  getWorkspaceDraft,
  saveWorkspaceAggregator,
} from "@/services/workspace";
import {
  getAvailableDatasets,
  getPlaybackSettings,
  MAX_ADVANCE_BATCH_SIZE,
  MIN_ADVANCE_BATCH_SIZE,
  createBacktest,
  cancelCursorReplay,
  getCursorReplayProgress,
  startFinish,
  startCursorReplay,
  cancelFinish as cancelMasterFinish,
  setPlaybackBatchSize,
  setPlaybackEnabled,
  setPlaybackSpeed,
  setViewUpdateLimit,
  subscribeMasterUpdates,
  type FinishProgress,
  type MasterUpdate,
  type MasterUpdateMessage,
  type PortfolioState,
  type PlaybackSettings,
  type CursorReplayProgress,
} from "@/services/master";

const Editor = defineAsyncComponent(() => import("@/components/Editor.vue"));
const store = useBacktestStore();
const DEFAULT_REPLAY_SPEED = 1;
const DEFAULT_BATCH_SIZE = MIN_ADVANCE_BATCH_SIZE;
const PLAY_GUIDE_DISMISSED_STORAGE_KEY = "backtest.ui.play-guide.dismissed";
const CHART_LAYOUT_STORAGE_KEY = "backtest.ui.chart-layout.v1";
const CHART_RESIZE_RIGHT_GAP_PX = 8;
const DEFAULT_CHART_HEIGHT_PX = 480;
const INDICATOR_PANE_HEIGHT_PX = 180;
const CURSOR_REPLAY_POLL_INTERVAL_MS = 300;
const CURSOR_REPLAY_STALL_TIMEOUT_MS = 5 * 60_000;
const REPORT_SNAPSHOT_SETTLE_MS = 120;
const REPORT_MODAL_SIZE_CLASSES = [
  "max-w-3xl",
  "max-w-4xl",
  "max-w-5xl",
  "max-w-6xl",
  "max-w-7xl",
] as const;
const DEFAULT_REPORT_MODAL_SIZE = 2;
interface ChartSize {
  width: number;
  height: number;
}

const editorOpen = ref(false);
const editorMounted = ref(false);
const settingsOpen = ref(false);
const infoOpen = ref(false);
const timeframeRemovalOpen = ref(false);
const timeframeToRemove = ref<string | null>(null);
const timeframeRemovalBusy = ref(false);
const timeframeRemovalError = ref<string | null>(null);
const aggregatorApplyBusy = ref(false);
const workspaceReplayBusy = ref(false);
const tradesOpen = ref(false);
const reportModalSize = ref(DEFAULT_REPORT_MODAL_SIZE);
const reportPocketMode = ref(false);
const reportModalUi = computed(() => ({
  content: reportPocketMode.value
    ? "backtest-report-modal w-[min(26rem,calc(100vw-1rem))] max-w-none border border-border bg-background"
    : `backtest-report-modal border border-border bg-background ${REPORT_MODAL_SIZE_CLASSES[reportModalSize.value]}`,
  header: "min-h-0 gap-fib-4 border-b border-border px-fib-5 py-fib-4 sm:px-fib-5",
  wrapper: "min-w-0 flex-1",
  title: "w-full text-body",
  description: "mt-fib-1 text-small",
  body: "space-y-fib-5",
}));
const reportLoading = ref(false);
const reportError = ref<string | null>(null);
const reportSnapshotLoading = ref(false);
type LoadedBacktestReport = Awaited<
  ReturnType<typeof store.loadConfirmedReport>
>;
type BacktestReportData = Omit<LoadedBacktestReport, "portfolioState"> & {
  portfolioState: PortfolioState | null;
};
const historicalReportSnapshot = shallowRef<{
  backtestId: string;
  revisionId: string;
  index: number;
  portfolioState: PortfolioState;
} | null>(null);
const reportCursorIndex = computed(() =>
  store.finishCompleted ? store.cursor : (store.view?.index ?? store.cursor),
);
const currentReport = computed<BacktestReportData | null>(() => {
  const view = store.view;
  const currentEngineState = store.engineState;
  if (!view || view.backtest_id === null) return null;

  const cursorIndex = reportCursorIndex.value;
  if (cursorIndex < -1 || cursorIndex >= view.size) return null;
  const index = cursorIndex < 0 ? null : cursorIndex;
  const candle = index === null ? null : store.ohlcv[index];
  const savedSnapshot = historicalReportSnapshot.value;
  const livePortfolio =
    index === view.index &&
    currentEngineState?.backtest_id === view.backtest_id &&
    currentEngineState.revision_id === view.revision_id &&
    currentEngineState.cursor_index === index
      ? currentEngineState.executor.portfolio
      : null;
  const portfolioState =
    livePortfolio ??
    (savedSnapshot?.backtestId === view.backtest_id &&
    savedSnapshot.revisionId === view.revision_id &&
    savedSnapshot.index === index
      ? savedSnapshot.portfolioState
      : null);

  return {
    status: {
      ...view,
      index,
      can_prev: index !== null && index > 0,
      can_next:
        index === null ? view.size > 0 : index + 1 < view.size,
      candle: candle
        ? {
            timestamp: Math.round(candle.time * 1_000),
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close,
            volume: candle.volume,
          }
        : null,
    },
    portfolioState,
    executionIntents: store.executionIntents,
  };
});
let reportRefreshTimer: number | null = null;
let reportSnapshotSequence = 0;
const setupSymbol = ref("");
const availableSymbols = ref<string[]>([]);
const datasetsLoading = ref(true);
const datasetError = ref<string | null>(null);
const setupBusy = ref(false);
const setupError = ref<string | null>(null);
const aggregatorTimeframes = ref<number[]>([5, 15, 60]);
const aggregatorSettingsLoading = ref(true);
const aggregatorApplyError = ref<string | null>(null);
const editorDirty = ref(false);
const customTimeframeMinutes = ref<number | null>(null);
let lastObservedAggregatorTimeframes = [...aggregatorTimeframes.value];
let editorApplyCursor: number | null = null;
const replaySpeed = ref(DEFAULT_REPLAY_SPEED);
const batchSize = ref(DEFAULT_BATCH_SIZE);
const teleportDate = shallowRef<CalendarDate | null>(null);
const teleportDatePickerOpen = ref(false);
const isPlaying = ref(false);
const isFinishing = ref(false);
const isCancellingFinish = ref(false);
const isResetting = ref(false);
const finishActionError = ref<string | null>(null);
const finishCursorIndex = ref<number | null>(null);
const playbackRequestPending = ref(false);
const chartGridElement = ref<HTMLDivElement | null>(null);
const chartOrder = ref<string[]>([]);
const chartOrderCustomized = ref(false);
const chartSizes = ref<Record<string, ChartSize>>({});
const indicatorPaneCounts = computed(() => {
  const paneIdsByTimeframe = new Map<string, Set<string>>();
  for (const entry of store.indicatorVisuals) {
    const paneId = entry.visual.paneId;
    if (!paneId || isMainChartPane(paneId)) continue;
    const paneIds = paneIdsByTimeframe.get(entry.timeframe) ?? new Set<string>();
    paneIds.add(paneId);
    paneIdsByTimeframe.set(entry.timeframe, paneIds);
  }
  return new Map(
    [...paneIdsByTimeframe].map(([timeframe, paneIds]) => [
      timeframe,
      paneIds.size,
    ]),
  );
});
const limitViewUpdates = ref(true);
const playbackReady = ref(false);
const playGuideVisible = ref(false);
const playGuideOpen = ref(false);
let chartGrid: Muuri | null = null;
let chartDragContainer: HTMLDivElement | null = null;
let chartGridResizeObserver: ResizeObserver | null = null;
let stopActiveChartResize: (() => void) | null = null;
let stopReportModalDrag: (() => void) | null = null;
let chartGridWidth = 0;
const lastFinishProgress = ref<FinishProgress | null>(null);
const replayIterationDelayMs = computed(
  () => ((100 - replaySpeed.value) * 1_000) / 99,
);
const replayCandleDelayMs = computed(
  () => replayIterationDelayMs.value / batchSize.value,
);
const timeframeOptions = computed(() => {
  const minutes = [
    2, 3, 5, 10, 15, 30, 60, 120, 240, 360, 720, 1_440,
    ...aggregatorTimeframes.value,
  ];
  return [...new Set(minutes)]
    .sort((left, right) => left - right)
    .map((value) => ({ label: formatTimeframe(value), value }));
});
const orderedChartTimeframes = computed(() => {
  const available = [...new Set(store.chartTimeframes)].sort(
    (left, right) => timeframeMinutes(left) - timeframeMinutes(right),
  );
  if (!chartOrderCustomized.value) return available;
  const availableSet = new Set(available);
  const ordered = chartOrder.value.filter((timeframe) =>
    availableSet.has(timeframe),
  );
  const orderedSet = new Set(ordered);
  return [
    ...ordered,
    ...available.filter((timeframe) => !orderedSet.has(timeframe)),
  ];
});
const hasCustomChartLayout = computed(
  () =>
    chartOrderCustomized.value || Object.keys(chartSizes.value).length > 0,
);
const aggregatorTimeframesLabel = computed(
  () =>
    aggregatorTimeframes.value.map(formatTimeframe).join(", ") ||
    "No intervals",
);
const wouldRemoveLastTimeframe = computed(
  () =>
    timeframeToRemove.value !== null &&
    aggregatorTimeframes.value.length === 1 &&
    aggregatorTimeframes.value.some(
      (minutes) => formatTimeframe(minutes) === timeframeToRemove.value,
    ),
);
const canAddCustomTimeframe = computed(
  () =>
    Number.isSafeInteger(customTimeframeMinutes.value) &&
    (customTimeframeMinutes.value ?? 0) > 1 &&
    !aggregatorTimeframes.value.includes(customTimeframeMinutes.value ?? 0),
);
let stopMasterUpdates: (() => void) | null = null;
let mounted = true;
let pendingMasterUpdate: MasterUpdate | null = null;
let processingMasterUpdates = false;
let speedUpdateTimeout: number | null = null;
let speedUpdateQueue = Promise.resolve();
let batchSizeUpdateTimeout: number | null = null;
let batchSizeUpdateQueue = Promise.resolve();
let confirmedSpeed = DEFAULT_REPLAY_SPEED;
let confirmedBatchSize = DEFAULT_BATCH_SIZE;
const finishJobId = ref<string | null>(null);
let finishRequestId: string | null = null;
let cancelBeforeFinishId = false;

function openEditor() {
  if (workspaceReplayBusy.value) return;
  editorMounted.value = true;
  editorOpen.value = true;
}

function startReportModalDrag(event: PointerEvent): void {
  if (event.button !== 0 || !event.isPrimary) return;
  stopReportModalDrag?.();

  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  const modal = handle.closest<HTMLElement>(".backtest-report-modal");
  if (!modal) return;

  event.preventDefault();
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  const bounds = modal.getBoundingClientRect();
  const startOffsetX =
    Number.parseFloat(
      modal.style.getPropertyValue("--backtest-report-drag-x"),
    ) || 0;
  const startOffsetY =
    Number.parseFloat(
      modal.style.getPropertyValue("--backtest-report-drag-y"),
    ) || 0;
  let nextOffsetX = startOffsetX;
  let nextOffsetY = startOffsetY;
  let dragFrame: number | undefined;

  const applyPosition = () => {
    dragFrame = undefined;
    modal.style.setProperty("--backtest-report-drag-x", `${nextOffsetX}px`);
    modal.style.setProperty("--backtest-report-drag-y", `${nextOffsetY}px`);
    modal.style.left = "calc(50% + var(--backtest-report-drag-x))";
    modal.style.top = "calc(50% + var(--backtest-report-drag-y))";
  };

  const onPointerMove = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    moveEvent.preventDefault();
    const minOffsetX = startOffsetX + 8 - bounds.left;
    const maxOffsetX = startOffsetX + window.innerWidth - 8 - bounds.right;
    const minOffsetY = startOffsetY + 8 - bounds.top;
    const maxOffsetY = startOffsetY + window.innerHeight - 8 - bounds.bottom;
    nextOffsetX = Math.max(
      minOffsetX,
      Math.min(maxOffsetX, startOffsetX + moveEvent.clientX - startX),
    );
    nextOffsetY = Math.max(
      minOffsetY,
      Math.min(maxOffsetY, startOffsetY + moveEvent.clientY - startY),
    );
    if (dragFrame !== undefined) return;
    dragFrame = window.requestAnimationFrame(applyPosition);
  };

  const finishDrag = (finishEvent: PointerEvent) => {
    if (finishEvent.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishDrag);
    window.removeEventListener("pointercancel", finishDrag);
    if (dragFrame !== undefined) window.cancelAnimationFrame(dragFrame);
    applyPosition();
    stopReportModalDrag = null;
  };

  window.addEventListener("pointermove", onPointerMove, { passive: false });
  window.addEventListener("pointerup", finishDrag);
  window.addEventListener("pointercancel", finishDrag);
  stopReportModalDrag = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishDrag);
    window.removeEventListener("pointercancel", finishDrag);
    if (dragFrame !== undefined) window.cancelAnimationFrame(dragFrame);
    applyPosition();
    stopReportModalDrag = null;
  };
}

function adjustReportModalSize(direction: -1 | 1): void {
  const wasPocketMode = reportPocketMode.value;
  reportPocketMode.value = false;
  const nextSize = Math.max(
    0,
    Math.min(
      REPORT_MODAL_SIZE_CLASSES.length - 1,
      reportModalSize.value + direction,
    ),
  );
  if (nextSize === reportModalSize.value) {
    if (wasPocketMode) void nextTick(keepReportModalInViewport);
    return;
  }
  reportModalSize.value = nextSize;
  void nextTick(keepReportModalInViewport);
}

function toggleReportPocketMode(): void {
  reportPocketMode.value = !reportPocketMode.value;
  void nextTick(keepReportModalInViewport);
}

function keepReportModalInViewport(): void {
  const modal = document.querySelector<HTMLElement>(".backtest-report-modal");
  if (!modal) return;

  const bounds = modal.getBoundingClientRect();
  const horizontalAdjustment =
    bounds.left < 8
      ? 8 - bounds.left
      : bounds.right > window.innerWidth - 8
        ? window.innerWidth - 8 - bounds.right
        : 0;
  const verticalAdjustment =
    bounds.top < 8
      ? 8 - bounds.top
      : bounds.bottom > window.innerHeight - 8
        ? window.innerHeight - 8 - bounds.bottom
        : 0;
  if (horizontalAdjustment === 0 && verticalAdjustment === 0) return;

  const offsetX =
    Number.parseFloat(
      modal.style.getPropertyValue("--backtest-report-drag-x"),
    ) || 0;
  const offsetY =
    Number.parseFloat(
      modal.style.getPropertyValue("--backtest-report-drag-y"),
    ) || 0;
  modal.style.setProperty(
    "--backtest-report-drag-x",
    `${offsetX + horizontalAdjustment}px`,
  );
  modal.style.setProperty(
    "--backtest-report-drag-y",
    `${offsetY + verticalAdjustment}px`,
  );
  modal.style.left = "calc(50% + var(--backtest-report-drag-x))";
  modal.style.top = "calc(50% + var(--backtest-report-drag-y))";
}

function dismissPlayGuide() {
  try {
    window.localStorage.setItem(PLAY_GUIDE_DISMISSED_STORAGE_KEY, "true");
  } catch {
    // Keep the guide dismissed for this session if storage is unavailable.
  }
  playGuideVisible.value = false;
  playGuideOpen.value = false;
}

function updatePlayGuideOpen(open: boolean) {
  playGuideOpen.value = open;
  if (!open) playGuideVisible.value = false;
}

function openReport() {
  tradesOpen.value = true;
  reportLoading.value = currentReport.value === null;
  reportSnapshotLoading.value = false;
  reportError.value = null;
  scheduleReportRefresh(reportCursorIndex.value);
}

function scheduleReportRefresh(cursorIndex: number): void {
  reportSnapshotSequence += 1;
  const sequence = reportSnapshotSequence;
  if (reportRefreshTimer !== null) {
    window.clearTimeout(reportRefreshTimer);
    reportRefreshTimer = null;
  }

  const view = store.view;
  if (!tradesOpen.value) {
    reportSnapshotLoading.value = false;
    return;
  }
  if (currentReport.value?.portfolioState) {
    reportSnapshotLoading.value = false;
    return;
  }
  if (
    !store.finishCompleted ||
    store.isAnimating ||
    !view ||
    view.backtest_id === null ||
    cursorIndex < 0
  ) {
    reportSnapshotLoading.value = store.finishCompleted && store.isAnimating;
    return;
  }

  const backtestId = view.backtest_id;
  const revisionId = view.revision_id;
  reportSnapshotLoading.value = true;

  reportRefreshTimer = window.setTimeout(() => {
    reportRefreshTimer = null;
    void store
      .loadConfirmedReport(cursorIndex)
      .then((report) => {
        if (
          sequence !== reportSnapshotSequence ||
          !tradesOpen.value ||
          !store.finishCompleted ||
          store.isAnimating ||
          cursorIndex !== reportCursorIndex.value ||
          backtestId !== store.view?.backtest_id ||
          revisionId !== store.view?.revision_id ||
          report.status.backtest_id !== backtestId ||
          report.status.revision_id !== revisionId
        ) {
          return;
        }
        historicalReportSnapshot.value = {
          backtestId,
          revisionId,
          index: cursorIndex,
          portfolioState: report.portfolioState,
        };
        reportSnapshotLoading.value = false;
        reportError.value = null;
      })
      .catch((error: unknown) => {
        if (
          sequence === reportSnapshotSequence &&
          cursorIndex === reportCursorIndex.value &&
          backtestId === store.view?.backtest_id &&
          revisionId === store.view?.revision_id
        ) {
          reportSnapshotLoading.value = false;
          reportError.value = messageFrom(error);
        }
      });
  }, REPORT_SNAPSHOT_SETTLE_MS);
}
const setupSymbolError = computed(() => {
  if (datasetsLoading.value || datasetError.value) return undefined;
  if (availableSymbols.value.length === 0) {
    return "No 1m datasets available.";
  }
  if (!availableSymbols.value.includes(setupSymbol.value)) {
    return "Select an available dataset.";
  }
  return undefined;
});

async function startConfiguredBacktest() {
  if (
    setupBusy.value ||
    !playbackReady.value ||
    aggregatorSettingsLoading.value ||
    editorOpen.value
  ) {
    return;
  }
  setupError.value = null;
  store.error = null;
  if (setupSymbolError.value) {
    setupError.value = setupSymbolError.value;
    return;
  }
  if (aggregatorTimeframes.value.length === 0) {
    setupError.value = "Select at least one aggregator timeframe.";
    return;
  }

  setupBusy.value = true;
  try {
    await flushPendingPlaybackSettingUpdates();
    const playbackSettings = await setPlaybackEnabled(false);
    isPlaying.value = playbackSettings.playing;
    store.setAnimationPaused(false);
    const viewSettings = await setViewUpdateLimit(limitViewUpdates.value);
    limitViewUpdates.value = viewSettings.limit_view_updates;

    const symbol = setupSymbol.value.trim().toUpperCase();
    await saveWorkspaceAggregator({
      timeframes: [...new Set(aggregatorTimeframes.value)].sort(
        (left, right) => left - right,
      ),
    });
    await applyWorkspace(symbol);
    await store.initialize();

    if (store.error) throw new Error(store.error);
  } catch (error) {
    setupError.value = messageFrom(error);
  } finally {
    setupBusy.value = false;
  }
}

async function handleEditorApplied(appliedBacktestId: string) {
  const cursorToRestore = editorApplyCursor ?? store.cursor;
  editorApplyCursor = null;
  workspaceReplayBusy.value = true;
  store.error = null;
  const previousAnimationDelay = store.animationDelayMs;
  let replayIdToCancel: string | null = null;
  store.setAnimationDelay(0);
  try {
    await store.initialize();
    if (store.error) throw new Error(store.error);
    if (store.view?.backtest_id !== appliedBacktestId) {
      throw new Error("Could not load the applied backtest revision.");
    }

    if (cursorToRestore >= 0) {
      const replay = await startCursorReplay(
        cursorToRestore,
        crypto.randomUUID(),
      );
      replayIdToCancel = replay.replay_id;
      const progress = await waitForCursorReplay(replay);
      replayIdToCancel = null;
      if (progress.status !== "completed") {
        throw new Error(progress.error ?? "Could not recalculate the cursor.");
      }
      if (progress.processed_index !== cursorToRestore) {
        throw new Error("Recalculation did not reach the previous candle.");
      }

      await store.initialize();
      if (store.error) throw new Error(store.error);
      if (
        store.view?.backtest_id !== appliedBacktestId ||
        store.cursor !== cursorToRestore
      ) {
        throw new Error("Could not restore the previous backtest position.");
      }
    }
  } catch (error) {
    let message = messageFrom(error);
    if (replayIdToCancel !== null) {
      try {
        await cancelCursorReplay(replayIdToCancel);
      } catch {
        message = `${message} Could not stop recalculation in Master.`;
      }
    }
    store.error = message;
  } finally {
    store.setAnimationDelay(previousAnimationDelay);
    workspaceReplayBusy.value = false;
  }
}

async function beforeEditorApply(): Promise<void> {
  if (isPlaying.value && !(await updatePlayback(false))) {
    throw new Error("Could not pause playback.");
  }
  editorApplyCursor = store.cursor;
}

async function waitForCursorReplay(
  initialProgress: CursorReplayProgress,
): Promise<CursorReplayProgress> {
  let progress = initialProgress;
  let lastProgressAt = performance.now();
  let lastStatus = progress.status;
  let lastProcessedIndex = progress.processed_index;

  while (progress.status === "queued" || progress.status === "running") {
    await new Promise<void>((resolve) =>
      window.setTimeout(resolve, CURSOR_REPLAY_POLL_INTERVAL_MS),
    );
    const next = await getCursorReplayProgress(progress.replay_id);
    if (
      next.status !== lastStatus ||
      next.processed_index !== lastProcessedIndex
    ) {
      lastProgressAt = performance.now();
      lastStatus = next.status;
      lastProcessedIndex = next.processed_index;
    }
    progress = next;

    if (performance.now() - lastProgressAt >= CURSOR_REPLAY_STALL_TIMEOUT_MS) {
      const cancelled = await cancelCursorReplay(progress.replay_id);
      if (cancelled.status === "completed") return cancelled;
      throw new Error(
        `Cursor replay was cancelled after ${CURSOR_REPLAY_STALL_TIMEOUT_MS / 60_000} minutes without progress.`,
      );
    }
  }

  return progress;
}

function requestTimeframeRemoval(timeframe: string) {
  if (
    workspaceReplayBusy.value ||
    aggregatorApplyBusy.value ||
    timeframeRemovalBusy.value ||
    aggregatorSettingsLoading.value ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value ||
    store.loading
  ) {
    return;
  }
  timeframeToRemove.value = timeframe;
  timeframeRemovalError.value = null;
  timeframeRemovalOpen.value = true;
}

function cancelTimeframeRemoval() {
  if (timeframeRemovalBusy.value) return;
  timeframeRemovalOpen.value = false;
  timeframeToRemove.value = null;
  timeframeRemovalError.value = null;
}

function restoreAggregatorTimeframes(timeframes: readonly number[]) {
  lastObservedAggregatorTimeframes = [...timeframes];
  aggregatorTimeframes.value = [...timeframes];
}

async function applyNewAggregatorTimeframes(
  timeframes: readonly number[],
  previousTimeframes: readonly number[],
) {
  if (
    workspaceReplayBusy.value ||
    aggregatorApplyBusy.value ||
    timeframeRemovalBusy.value ||
    aggregatorSettingsLoading.value ||
    showWelcome.value ||
    store.loading ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value
  ) {
    restoreAggregatorTimeframes(previousTimeframes);
    return;
  }

  aggregatorApplyBusy.value = true;
  store.error = null;
  aggregatorApplyError.value = null;
  let draftSaved = false;
  let workspaceApplied = false;
  try {
    if (isPlaying.value && !(await updatePlayback(false))) {
      throw new Error("Could not pause playback.");
    }
    await saveWorkspaceAggregator({
      timeframes: [...new Set(timeframes)].sort((left, right) => left - right),
    });
    draftSaved = true;
    await applyWorkspace();
    workspaceApplied = true;
    await store.initialize();
  } catch (error) {
    if (!workspaceApplied) {
      if (draftSaved) {
        try {
          await saveWorkspaceAggregator({
            timeframes: [...previousTimeframes],
          });
        } catch {
          store.error = `${messageFrom(error)} Could not restore the previous configuration.`;
        }
      }
      restoreAggregatorTimeframes(previousTimeframes);
    }
    aggregatorApplyError.value = messageFrom(error);
    if (!store.error) store.error = aggregatorApplyError.value;
  } finally {
    aggregatorApplyBusy.value = false;
  }
}

async function confirmTimeframeRemoval() {
  const timeframe = timeframeToRemove.value;
  if (!timeframe || timeframeRemovalBusy.value) return;
  const minutesToRemove = aggregatorTimeframes.value.find(
    (minutes) => formatTimeframe(minutes) === timeframe,
  );
  if (
    minutesToRemove === undefined &&
    !store.chartTimeframes.includes(timeframe)
  ) {
    timeframeRemovalError.value =
      "The timeframe was not found in the current configuration.";
    return;
  }

  const previousTimeframes = [...aggregatorTimeframes.value];
  const nextTimeframes = aggregatorTimeframes.value.filter(
    (minutes) => minutes !== minutesToRemove,
  );
  if (
    workspaceReplayBusy.value ||
    aggregatorApplyBusy.value ||
    aggregatorSettingsLoading.value ||
    store.loading ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value
  ) {
    timeframeRemovalError.value =
      "Wait for the current operation to finish before removing the timeframe.";
    return;
  }

  timeframeRemovalBusy.value = true;
  timeframeRemovalError.value = null;
  let savedNextTimeframes = false;
  let workspaceApplied = false;
  try {
    if (isPlaying.value && !(await updatePlayback(false))) {
      throw new Error("Could not pause playback.");
    }
    await saveWorkspaceAggregator({
      timeframes: [...new Set(nextTimeframes)].sort(
        (left, right) => left - right,
      ),
    });
    savedNextTimeframes = true;
    await applyWorkspace();
    workspaceApplied = true;
    lastObservedAggregatorTimeframes = [...nextTimeframes];
    aggregatorTimeframes.value = nextTimeframes;
    await store.initialize();
    timeframeRemovalOpen.value = false;
    timeframeToRemove.value = null;
  } catch (error) {
    let failure = error;
    if (!workspaceApplied) {
      if (savedNextTimeframes) {
        try {
          await saveWorkspaceAggregator({ timeframes: previousTimeframes });
        } catch {
          failure = new Error(
            `${messageFrom(failure)} Could not restore the previous configuration.`,
          );
        }
      }
      restoreAggregatorTimeframes(previousTimeframes);
    }
    timeframeRemovalError.value = messageFrom(failure);
  } finally {
    timeframeRemovalBusy.value = false;
  }
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function timeframeMinutes(timeframe: string): number {
  const match = /^(\d+)(m|h|d)$/.exec(timeframe);
  if (!match) return Number.MAX_SAFE_INTEGER;
  const value = Number(match[1]);
  return value * (match[2] === "d" ? 1_440 : match[2] === "h" ? 60 : 1);
}

function chartItemStyle(timeframe: string): CSSProperties {
  const size = chartSizes.value[timeframe];
  const paneHeightIncrease =
    (indicatorPaneCounts.value.get(timeframe) ?? 0) *
    INDICATOR_PANE_HEIGHT_PX;
  return {
    width: size ? `${size.width}px` : "calc(50% - 8px)",
    height: `${(size?.height ?? DEFAULT_CHART_HEIGHT_PX) + paneHeightIncrease}px`,
  };
}

function indicatorPaneHeightIncrease(timeframe: string): number {
  return (
    (indicatorPaneCounts.value.get(timeframe) ?? 0) *
    INDICATOR_PANE_HEIGHT_PX
  );
}

function restoreChartLayout(): void {
  try {
    const stored = window.localStorage.getItem(CHART_LAYOUT_STORAGE_KEY);
    if (!stored) return;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== "object" || parsed === null) return;

    const data = parsed as {
      order?: unknown;
      sizes?: unknown;
    };
    if (Array.isArray(data.order)) {
      chartOrder.value = [
        ...new Set(
          data.order.filter(
            (timeframe): timeframe is string =>
              typeof timeframe === "string" && /^\d+(m|h|d)$/.test(timeframe),
          ),
        ),
      ];
      chartOrderCustomized.value = chartOrder.value.length > 0;
    }

    const sizes: Record<string, ChartSize> = {};
    if (
      typeof data.sizes === "object" &&
      data.sizes !== null &&
      !Array.isArray(data.sizes)
    ) {
      for (const [timeframe, value] of Object.entries(data.sizes)) {
        if (
          !/^\d+(m|h|d)$/.test(timeframe) ||
          typeof value !== "object" ||
          value === null
        ) {
          continue;
        }
        const { width, height } = value as Partial<ChartSize>;
        if (
          typeof width === "number" &&
          Number.isFinite(width) &&
          width >= 220 &&
          width <= 10_000 &&
          typeof height === "number" &&
          Number.isFinite(height) &&
          height >= 260 &&
          height <= 10_000
        ) {
          sizes[timeframe] = { width, height };
        }
      }
    }
    chartSizes.value = sizes;
  } catch {
    // Keep the default timeframe order and chart sizes when storage is unavailable.
  }
}

function saveChartLayout(): void {
  try {
    window.localStorage.setItem(
      CHART_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        order: chartOrderCustomized.value
          ? orderedChartTimeframes.value
          : [],
        sizes: chartSizes.value,
      }),
    );
  } catch {
    // Layout customizations remain available for the current session.
  }
}

function captureChartGridOrder(grid: Muuri): void {
  const order = grid
    .getItems()
    .map((item) => item.getElement()?.dataset.timeframe)
    .filter((timeframe): timeframe is string => Boolean(timeframe));
  const defaultOrder = [...store.chartTimeframes].sort(
    (left, right) => timeframeMinutes(left) - timeframeMinutes(right),
  );
  chartOrderCustomized.value =
    order.length > 0 &&
    order.some((timeframe, index) => timeframe !== defaultOrder[index]);
  chartOrder.value = chartOrderCustomized.value ? order : [];
  saveChartLayout();
  void nextTick(() => {
    if (chartGrid !== grid) return;
    grid.synchronize().refreshItems().layout(true);
  });
}

function moveChartByKeyboard(timeframe: string, direction: -1 | 1): void {
  const order = [...orderedChartTimeframes.value];
  const index = order.indexOf(timeframe);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= order.length) return;

  [order[index], order[target]] = [order[target]!, order[index]!];
  chartOrder.value = order;
  chartOrderCustomized.value = true;
  saveChartLayout();
  void nextTick(synchronizeChartGrid);
}

function resetChartLayout(): void {
  chartOrder.value = [];
  chartOrderCustomized.value = false;
  chartSizes.value = {};
  saveChartLayout();
  void nextTick(synchronizeChartGrid);
}

function synchronizeChartGridItems(grid: Muuri, element: HTMLDivElement): void {
  const domItems = Array.from(element.children).filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && child.classList.contains("chart-grid-item"),
  );
  const removedItems = grid
    .getItems()
    .filter((item) => {
      const itemElement = item.getElement();
      return !itemElement || !itemElement.isConnected;
    });
  if (removedItems.length > 0) {
    grid.remove(removedItems, { removeElements: false, layout: false });
  }

  const knownElements = new Set(
    grid
      .getItems()
      .map((item) => item.getElement())
      .filter((itemElement): itemElement is HTMLElement => Boolean(itemElement)),
  );
  for (const [domIndex, itemElement] of domItems.entries()) {
    if (knownElements.has(itemElement)) continue;
    const gridIndex = grid
      .getItems()
      .filter((item) => {
        const existingElement = item.getElement();
        if (!existingElement) return false;
        const existingDomIndex = domItems.indexOf(existingElement);
        return (
          existingElement.parentElement === element &&
          existingDomIndex >= 0 &&
          existingDomIndex < domIndex
        );
      }).length;
    grid.add(itemElement, { index: gridIndex, layout: false });
    knownElements.add(itemElement);
  }

  grid.synchronize().refreshItems().layout(true);
}

function synchronizeChartGrid(): void {
  const element = chartGridElement.value;
  if (!element) {
    destroyChartGrid();
    return;
  }

  if (!chartGrid) {
    const scrollContainer = element.closest<HTMLElement>(".chart-card");
    if (!scrollContainer) return;

    chartDragContainer = document.createElement("div");
    chartDragContainer.className = "chart-grid-drag-container";
    Object.assign(chartDragContainer.style, {
      position: "fixed",
      left: "0",
      top: "0",
      zIndex: "1000",
      pointerEvents: "none",
    });
    document.body.appendChild(chartDragContainer);

    chartGrid = new Muuri(element, {
      dragEnabled: true,
      dragHandle: ".chart-grid-drag-handle",
      dragStartPredicate: { distance: 4 },
      dragContainer: chartDragContainer,
      dragAutoScroll: {
        targets: [
          {
            element: scrollContainer,
            axis: Muuri.AutoScroller.AXIS_Y,
          },
        ],
        threshold: 40,
      },
      layout: { fillGaps: false, rounding: true },
      layoutDuration: 180,
      layoutOnResize: false,
    });
    chartGrid.on("dragReleaseEnd", () => {
      if (chartGrid) captureChartGridOrder(chartGrid);
    });
    synchronizeChartGridItems(chartGrid, element);
    chartGridWidth = element.clientWidth;

    chartGridResizeObserver = new ResizeObserver(() => {
      if (!chartGrid || !chartGridElement.value) return;
      const nextWidth = chartGridElement.value.clientWidth;
      if (nextWidth === chartGridWidth) return;
      chartGridWidth = nextWidth;
      chartGrid.refreshItems().layout(true);
    });
    chartGridResizeObserver.observe(scrollContainer);
    return;
  }

  synchronizeChartGridItems(chartGrid, element);
}

function destroyChartGrid(): void {
  stopActiveChartResize?.();
  stopActiveChartResize = null;
  chartGridResizeObserver?.disconnect();
  chartGridResizeObserver = null;
  chartGrid?.destroy();
  chartGrid = null;
  chartDragContainer?.remove();
  chartDragContainer = null;
  chartGridWidth = 0;
}

function commitChartSize(timeframe: string, width: number, height: number): void {
  chartSizes.value = {
    ...chartSizes.value,
    [timeframe]: {
      width: Math.round(width),
      height: Math.round(height - indicatorPaneHeightIncrease(timeframe)),
    },
  };
  saveChartLayout();
}

function maximumChartWidth(itemLeft: number): number {
  const scrollContainer =
    chartGridElement.value?.closest<HTMLElement>(".chart-card");
  if (!scrollContainer) return Math.max(280, window.innerWidth - 24);

  const containerBounds = scrollContainer.getBoundingClientRect();
  const visibleRight =
    containerBounds.left +
    scrollContainer.clientLeft +
    scrollContainer.clientWidth;
  return Math.max(
    280,
    visibleRight - itemLeft - CHART_RESIZE_RIGHT_GAP_PX,
  );
}

function beginChartResize(event: PointerEvent, timeframe: string): void {
  if (event.button !== 0 || !chartGrid) return;
  event.preventDefault();
  stopActiveChartResize?.();

  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  const itemElement = handle.closest<HTMLElement>(".chart-grid-item");
  if (!itemElement) return;

  const bounds = itemElement.getBoundingClientRect();
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  let width = bounds.width;
  let height = bounds.height;

  handle.setPointerCapture(pointerId);

  const onPointerMove = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    moveEvent.preventDefault();
    const maximumWidth = maximumChartWidth(bounds.left);
    width = Math.min(maximumWidth, Math.max(220, bounds.width + moveEvent.clientX - startX));
    height = Math.max(
      260 + indicatorPaneHeightIncrease(timeframe),
      bounds.height + moveEvent.clientY - startY,
    );
    itemElement.style.width = `${width}px`;
    itemElement.style.height = `${height}px`;
    chartGrid?.refreshItems().layout(true);
  };

  const finishResize = (finishEvent: PointerEvent) => {
    if (finishEvent.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishResize);
    window.removeEventListener("pointercancel", finishResize);
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    stopActiveChartResize = null;
    commitChartSize(timeframe, width, height);
    chartGrid?.refreshItems().layout();
  };

  window.addEventListener("pointermove", onPointerMove, { passive: false });
  window.addEventListener("pointerup", finishResize);
  window.addEventListener("pointercancel", finishResize);
  stopActiveChartResize = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishResize);
    window.removeEventListener("pointercancel", finishResize);
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
  };
}

function resizeChartWithKeyboard(
  event: KeyboardEvent,
  timeframe: string,
): void {
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
    return;
  }
  const handle = event.currentTarget;
  if (!(handle instanceof HTMLElement)) return;
  const itemElement = handle.closest<HTMLElement>(".chart-grid-item");
  if (!itemElement) return;

  event.preventDefault();
  const bounds = itemElement.getBoundingClientRect();
  const step = event.shiftKey ? 80 : 24;
  const maximumWidth = maximumChartWidth(bounds.left);
  let width = bounds.width;
  let height = bounds.height;
  if (event.key === "ArrowLeft") width = Math.max(220, width - step);
  if (event.key === "ArrowRight") width = Math.min(maximumWidth, width + step);
  if (event.key === "ArrowUp") {
    height = Math.max(260 + indicatorPaneHeightIncrease(timeframe), height - step);
  }
  if (event.key === "ArrowDown") height += step;

  itemElement.style.width = `${width}px`;
  itemElement.style.height = `${height}px`;
  commitChartSize(timeframe, width, height);
  chartGrid?.refreshItems().layout();
}

watch(
  chartGridElement,
  (element) => {
    if (!element) {
      destroyChartGrid();
      return;
    }
    void nextTick(synchronizeChartGrid);
  },
  { flush: "post" },
);

watch(
  orderedChartTimeframes,
  () => {
    if (chartGridElement.value) void nextTick(synchronizeChartGrid);
  },
  { flush: "post" },
);

watch(
  indicatorPaneCounts,
  () => {
    if (chartGridElement.value) void nextTick(synchronizeChartGrid);
  },
  { flush: "post" },
);

watch(
  [
    () => store.view?.backtest_id,
    () => store.view?.revision_id,
    () => store.finishCompleted,
    () => store.isAnimating,
    () => reportCursorIndex.value,
  ],
  ([backtestId, revisionId, , , cursorIndex], previous) => {
    if (
      previous &&
      (backtestId !== previous[0] || revisionId !== previous[1])
    ) {
      historicalReportSnapshot.value = null;
    }
    if (previous && cursorIndex !== previous[4]) reportError.value = null;
    if (tradesOpen.value) scheduleReportRefresh(cursorIndex);
  },
);

watch(currentReport, (report) => {
  if (!report) return;
  reportLoading.value = false;
  if (report.portfolioState) {
    reportSnapshotSequence += 1;
    reportSnapshotLoading.value = false;
    reportError.value = null;
    if (reportRefreshTimer !== null) {
      window.clearTimeout(reportRefreshTimer);
      reportRefreshTimer = null;
    }
  }
});

function addCustomTimeframe() {
  if (
    workspaceReplayBusy.value ||
    !canAddCustomTimeframe.value ||
    customTimeframeMinutes.value === null
  ) {
    return;
  }
  aggregatorTimeframes.value = [
    ...new Set([...aggregatorTimeframes.value, customTimeframeMinutes.value]),
  ].sort((left, right) => left - right);
  customTimeframeMinutes.value = null;
}

async function togglePlayback() {
  if (
    workspaceReplayBusy.value ||
    isResetting.value ||
    playbackRequestPending.value
  ) {
    return;
  }
  const canResumeAnimation = store.isAnimating && store.animationPaused;
  if (
    !isPlaying.value &&
    !canResumeAnimation &&
    (store.loading || store.isAnimating || !store.canGoNext)
  ) {
    return;
  }
  if (!isPlaying.value && canResumeAnimation && !store.canGoNext) {
    store.setAnimationPaused(false);
    return;
  }
  await updatePlayback(!isPlaying.value);
}

function handlePlaybackShortcut(event: KeyboardEvent): void {
  const isPlaybackShortcut =
    event.code === "Space" || event.key === " ";
  const isNavigationShortcut =
    event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (
    (!isPlaybackShortcut && !isNavigationShortcut) ||
    event.repeat ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented
  ) {
    return;
  }

  const isInteractiveTarget = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest(
        'input, textarea, select, button, a, [role="button"], [role="slider"], [role="textbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"]',
      ) !== null);

  if (
    isInteractiveTarget(event.target) ||
    isInteractiveTarget(document.activeElement)
  ) {
    return;
  }

  event.preventDefault();
  if (isPlaybackShortcut) {
    void togglePlayback();
  } else if (event.key === "ArrowLeft") {
    void stepPrev();
  } else {
    void stepNext();
  }
}

async function updatePlayback(playing: boolean): Promise<boolean> {
  if (
    workspaceReplayBusy.value ||
    isResetting.value ||
    playbackRequestPending.value
  ) {
    return false;
  }
  if (store.finishCompleted) {
    if (playing && !store.canGoNext && !store.animationPaused) return false;
    isPlaying.value = playing;
    store.setAnimationPaused(!playing);
    if (playing && !store.isAnimating) {
      const targetIndex = store.barCount - 1;
      void store
        .animateCursorTo(targetIndex)
        .then(() => {
          if (store.finishCompleted && store.cursor >= targetIndex) {
            isPlaying.value = false;
            store.setAnimationPaused(false);
          }
        })
        .catch((error: unknown) => {
          store.error = messageFrom(error);
          isPlaying.value = false;
        });
    }
    return true;
  }
  playbackRequestPending.value = true;
  const previous = isPlaying.value;
  const wasAnimationPaused = store.animationPaused;
  isPlaying.value = playing;
  store.setAnimationPaused(!playing);
  try {
    const settings = await setPlaybackEnabled(playing);
    isPlaying.value = settings.playing;
    store.setAnimationPaused(!settings.playing);
    return true;
  } catch (error) {
    isPlaying.value = previous;
    store.setAnimationPaused(wasAnimationPaused);
    store.error = messageFrom(error);
    return false;
  } finally {
    playbackRequestPending.value = false;
  }
}

async function stepPrev() {
  if (workspaceReplayBusy.value || isResetting.value) return;
  if (isPlaying.value && !(await updatePlayback(false))) return;
  await flushBatchSizeUpdate();
  await store.prev(batchSize.value);
}

async function stepNext() {
  if (workspaceReplayBusy.value || isResetting.value) return;
  if (isPlaying.value && !(await updatePlayback(false))) return;
  await flushBatchSizeUpdate();
  await store.next(batchSize.value);
}

function scheduleSpeedUpdate(speed: number) {
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
  }
  speedUpdateTimeout = window.setTimeout(() => {
    speedUpdateTimeout = null;
    void queueSpeedUpdate(speed);
  }, 150);
}

function queueSpeedUpdate(speed: number): Promise<void> {
  speedUpdateQueue = speedUpdateQueue
    .then(async () => {
      const settings = await setPlaybackSpeed(speed);
      confirmedSpeed = settings.speed;
      if (replaySpeed.value === speed) replaySpeed.value = settings.speed;
    })
    .catch((error: unknown) => {
      store.error = messageFrom(error);
      if (replaySpeed.value === speed) replaySpeed.value = confirmedSpeed;
    });
  return speedUpdateQueue;
}

function scheduleBatchSizeUpdate(size: number) {
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
  }
  batchSizeUpdateTimeout = window.setTimeout(() => {
    batchSizeUpdateTimeout = null;
    void queueBatchSizeUpdate(size);
  }, 150);
}

function queueBatchSizeUpdate(size: number): Promise<void> {
  batchSizeUpdateQueue = batchSizeUpdateQueue
    .then(async () => {
      const settings = await setPlaybackBatchSize(size);
      confirmedBatchSize = settings.batch_size;
      if (batchSize.value === size) batchSize.value = settings.batch_size;
    })
    .catch((error: unknown) => {
      store.error = messageFrom(error);
      if (batchSize.value === size) batchSize.value = confirmedBatchSize;
    });
  return batchSizeUpdateQueue;
}

async function flushBatchSizeUpdate() {
  while (true) {
    if (batchSizeUpdateTimeout !== null) {
      window.clearTimeout(batchSizeUpdateTimeout);
      batchSizeUpdateTimeout = null;
      void queueBatchSizeUpdate(batchSize.value);
    }

    const queuedUpdate = batchSizeUpdateQueue;
    await queuedUpdate;
    if (
      batchSizeUpdateTimeout === null &&
      batchSizeUpdateQueue === queuedUpdate
    ) {
      return;
    }
  }
}

async function updateViewUpdateLimit(enabled: boolean) {
  if (isResetting.value) return;
  const previous = !enabled;
  try {
    const settings = await setViewUpdateLimit(enabled);
    limitViewUpdates.value = settings.limit_view_updates;
  } catch (error) {
    limitViewUpdates.value = previous;
    store.error = messageFrom(error);
  }
}

function applyPlaybackSettings(settings: PlaybackSettings) {
  applyPlaybackSettingValues(settings);
  isPlaying.value = settings.playing;
  store.setAnimationPaused(false);
  playbackReady.value = true;
}

function applyPlaybackSettingValues(settings: PlaybackSettings) {
  // Update the confirmed values first so the watchers don't echo server
  // updates back as if they were local slider changes.
  confirmedSpeed = settings.speed;
  confirmedBatchSize = settings.batch_size;
  replaySpeed.value = settings.speed;
  batchSize.value = settings.batch_size;
  limitViewUpdates.value = settings.limit_view_updates;
  store.setAnimationDelay(replayCandleDelayMs.value);
}

function cancelPendingPlaybackSettingUpdates() {
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
    speedUpdateTimeout = null;
  }
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
    batchSizeUpdateTimeout = null;
  }
}

async function flushPendingPlaybackSettingUpdates() {
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
    speedUpdateTimeout = null;
    if (replaySpeed.value !== confirmedSpeed) {
      void queueSpeedUpdate(replaySpeed.value);
    }
  }
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
    batchSizeUpdateTimeout = null;
    if (batchSize.value !== confirmedBatchSize) {
      void queueBatchSizeUpdate(batchSize.value);
    }
  }
  await Promise.all([speedUpdateQueue, batchSizeUpdateQueue]);
}

async function cancelFinish() {
  if (!isFinishing.value || isCancellingFinish.value) return;
  const finishId = finishJobId.value;
  if (finishId === null) {
    cancelBeforeFinishId = true;
    isCancellingFinish.value = true;
    return;
  }
  finishActionError.value = null;
  isCancellingFinish.value = true;
  try {
    applyFinishProgress(await cancelMasterFinish(finishId));
  } catch (error) {
    finishActionError.value = messageFrom(error);
    isCancellingFinish.value = false;
  }
}

async function finishBacktest() {
  if (
    workspaceReplayBusy.value ||
    isResetting.value ||
    isFinishing.value ||
    store.finishCompleted ||
    !store.canGoNext
  ) {
    return;
  }
  isFinishing.value = true;
  isCancellingFinish.value = false;
  finishActionError.value = null;
  finishCursorIndex.value = store.view?.index ?? null;
  finishJobId.value = null;
  lastFinishProgress.value = null;
  cancelBeforeFinishId = false;
  finishRequestId ??= crypto.randomUUID();
  store.setAnimationDelay(0);

  try {
    await flushPendingPlaybackSettingUpdates();
    isPlaying.value = false;
    store.setAnimationPaused(false);
    const progress = await startFinish(finishRequestId);
    applyFinishProgress(progress);
    if (cancelBeforeFinishId) {
      cancelBeforeFinishId = false;
      if (["queued", "running", "cancelling"].includes(progress.status)) {
        isCancellingFinish.value = true;
        applyFinishProgress(await cancelMasterFinish(progress.finish_id));
      }
    }
  } catch (error) {
    cancelBeforeFinishId = false;
    isCancellingFinish.value = false;
    const message = messageFrom(error);
    store.error = message;
    finishActionError.value = message;
    isFinishing.value = false;
    store.setAnimationDelay(replayCandleDelayMs.value);
  }
}

async function resetBacktest() {
  const symbol = store.view?.symbol;
  const revisionId = store.view?.revision_id;
  if (
    workspaceReplayBusy.value ||
    isResetting.value ||
    isFinishing.value ||
    playbackRequestPending.value ||
    store.loading ||
    symbol === null ||
    symbol === undefined ||
    revisionId === undefined
  ) {
    return;
  }

  isResetting.value = true;
  store.setAnimationPaused(true);
  store.error = null;
  try {
    await flushPendingPlaybackSettingUpdates();
    const playbackSettings = await setPlaybackEnabled(false);
    isPlaying.value = playbackSettings.playing;
    await createBacktest(symbol, crypto.randomUUID(), revisionId);

    isPlaying.value = false;
    isCancellingFinish.value = false;
    finishActionError.value = null;
    finishCursorIndex.value = null;
    finishJobId.value = null;
    lastFinishProgress.value = null;
    finishRequestId = null;
    cancelBeforeFinishId = false;
    store.setAnimationDelay(replayCandleDelayMs.value);
    await store.initialize();
    if (store.error) throw new Error(store.error);
  } catch (error) {
    store.error = messageFrom(error);
  } finally {
    if (store.isAnimating) store.setAnimationPaused(false);
    isResetting.value = false;
  }
}

function applyFinishProgress(progress: FinishProgress) {
  const previous = lastFinishProgress.value;
  if (previous?.finish_id === progress.finish_id) {
    const terminal = ["cancelled", "completed", "failed"];
    const statusRank: Record<FinishProgress["status"], number> = {
      queued: 0,
      running: 1,
      cancelling: 2,
      cancelled: 3,
      completed: 3,
      failed: 3,
    };
    if (
      terminal.includes(previous.status) ||
      statusRank[progress.status] < statusRank[previous.status] ||
      (previous.processed_index !== null &&
        progress.processed_index !== null &&
        progress.processed_index < previous.processed_index)
    ) {
      return;
    }
  }
  lastFinishProgress.value = progress;
  finishJobId.value = progress.finish_id;
  finishCursorIndex.value = progress.processed_index;
  isCancellingFinish.value = progress.status === "cancelling";

  if (
    progress.status === "queued" ||
    progress.status === "running" ||
    progress.status === "cancelling"
  ) {
    isFinishing.value = true;
    store.setAnimationDelay(0);
    return;
  }

  isFinishing.value = false;
  isCancellingFinish.value = false;
  finishRequestId = null;
  if (progress.status === "failed" && progress.error) {
    store.error = progress.error;
  }
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

function enqueueMasterUpdate(update: MasterUpdateMessage) {
  if (update.type === "playback_settings") {
    applyPlaybackSettingValues(update.settings);
    isPlaying.value = update.settings.playing;
    return;
  }

  applyPlaybackSettingValues(update.playback_settings);
  const isSameFinishedBacktest =
    store.finishCompleted &&
    update.status.backtest_id === store.view?.backtest_id;
  if (!isSameFinishedBacktest) {
    isPlaying.value = update.playing && update.status.can_next;
  }
  if (
    update.finish_progress !== null &&
    (isFinishing.value ||
      ["queued", "running", "cancelling"].includes(
        update.finish_progress.status,
      ))
  ) {
    applyFinishProgress(update.finish_progress);
  } else if (
    isFinishing.value &&
    update.status.backtest_id === store.view?.backtest_id
  ) {
    finishCursorIndex.value = update.status.index;
  }
  pendingMasterUpdate = update;
  if (processingMasterUpdates) return;
  processingMasterUpdates = true;
  void drainMasterUpdates();
}

async function drainMasterUpdates() {
  try {
    while (mounted && pendingMasterUpdate !== null) {
      const update = pendingMasterUpdate;
      pendingMasterUpdate = null;
      await store.receiveUpdate(update);
      if (
        update.finish_progress !== null &&
        ["cancelled", "completed", "failed"].includes(
          update.finish_progress.status,
        )
      ) {
        store.setAnimationDelay(replayCandleDelayMs.value);
      }
    }
  } catch {
    // The store reports user-facing errors; keep the stream able to recover.
  } finally {
    processingMasterUpdates = false;
    if (mounted && pendingMasterUpdate !== null) {
      enqueueMasterUpdate(pendingMasterUpdate);
    }
  }
}

watch(replaySpeed, (speed) => {
  if (!isFinishing.value) store.setAnimationDelay(replayCandleDelayMs.value);
  if (playbackReady.value && !isFinishing.value && speed !== confirmedSpeed) {
    scheduleSpeedUpdate(speed);
  }
});

watch(batchSize, (size) => {
  if (!isFinishing.value) store.setAnimationDelay(replayCandleDelayMs.value);
  if (
    playbackReady.value &&
    !isFinishing.value &&
    size !== confirmedBatchSize
  ) {
    scheduleBatchSizeUpdate(size);
  }
});

watch(
  aggregatorTimeframes,
  (selectedTimeframes) => {
    const previousTimeframes = lastObservedAggregatorTimeframes;
    const nextTimeframes = [...selectedTimeframes];
    const removedTimeframe = previousTimeframes.find(
      (timeframe) => !nextTimeframes.includes(timeframe),
    );
    const addedTimeframe = nextTimeframes.some(
      (timeframe) => !previousTimeframes.includes(timeframe),
    );
    if (removedTimeframe === undefined && !addedTimeframe) return;

    lastObservedAggregatorTimeframes = nextTimeframes;
    aggregatorApplyError.value = null;
    if (aggregatorSettingsLoading.value || showWelcome.value) return;
    if (removedTimeframe !== undefined) {
      restoreAggregatorTimeframes(previousTimeframes);
      requestTimeframeRemoval(formatTimeframe(removedTimeframe));
      return;
    }

    void applyNewAggregatorTimeframes(
      nextTimeframes,
      previousTimeframes,
    );
  },
  { deep: true },
);

const animationIsPaused = computed(
  () => store.isAnimating && store.animationPaused,
);
const integerFormatter = new Intl.NumberFormat("en-US");
const compactIntegerFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const formatHeaderCount = (value: number) =>
  value >= 1_000
    ? compactIntegerFormatter.format(value)
    : integerFormatter.format(value);
const teleportDateFormatter = new DateFormatter("en-US", {
  dateStyle: "medium",
});
const teleportDateLabel = computed(() =>
  teleportDate.value
    ? teleportDateFormatter.format(teleportDate.value.toDate("UTC"))
    : "Teleport",
);
const backtestIdLabel = computed(
  () => store.view?.backtest_id?.slice(0, 8) ?? "—",
);
const barsProgressLabel = computed(
  () =>
    `${integerFormatter.format(Math.max(store.cursor + 1, 0))} / ${integerFormatter.format(store.barCount)}`,
);
const headerBarsProgressLabel = computed(
  () =>
    `${formatHeaderCount(Math.max(store.cursor + 1, 0))} / ${formatHeaderCount(store.barCount)}`,
);
const cursorProgressRatio = computed(() =>
  store.barCount > 0
    ? Math.min(Math.max((store.cursor + 1) / store.barCount, 0), 1)
    : 0,
);
const cursorProgressPercentage = computed(() =>
  Math.round(cursorProgressRatio.value * 100),
);
const cursorProgressCircumference = 2 * Math.PI * 12.5;
const cursorProgressStrokeOffset = computed(
  () => cursorProgressCircumference * (1 - cursorProgressRatio.value),
);
const finishProgressValue = computed(() =>
  Math.min(Math.max((finishCursorIndex.value ?? -1) + 1, 0), store.barCount),
);
const finishProgressLabel = computed(
  () =>
    `${integerFormatter.format(finishProgressValue.value)} / ${integerFormatter.format(store.barCount)}`,
);
const showWelcome = computed(() => store.view?.status === "idle");
const showInitialLoading = computed(
  () =>
    store.view === null &&
    (store.loading || store.error !== null),
);

onMounted(() => {
  window.addEventListener("keydown", handlePlaybackShortcut);
  restoreChartLayout();
  try {
    playGuideVisible.value =
      window.localStorage.getItem(PLAY_GUIDE_DISMISSED_STORAGE_KEY) !== "true";
    playGuideOpen.value = playGuideVisible.value;
  } catch {
    playGuideVisible.value = true;
    playGuideOpen.value = true;
  }

  void getWorkspaceDraft()
    .then((draft) => {
      lastObservedAggregatorTimeframes = [...draft.aggregator.timeframes];
      aggregatorTimeframes.value = [...draft.aggregator.timeframes];
    })
    .catch((error: unknown) => {
      store.error = messageFrom(error);
    })
    .finally(() => {
      aggregatorSettingsLoading.value = false;
    });

  void getAvailableDatasets()
    .then((symbols) => {
      availableSymbols.value = symbols;
      setupSymbol.value = symbols.includes("BTCUSDT")
        ? "BTCUSDT"
        : (symbols[0] ?? "");
    })
    .catch((error: unknown) => {
      datasetError.value = messageFrom(error);
    })
    .finally(() => {
      datasetsLoading.value = false;
    });

  void store.initialize().finally(() => {
    if (!mounted) return;
    void getPlaybackSettings()
      .then(applyPlaybackSettings)
      .catch((error: unknown) => {
        store.error = messageFrom(error);
      })
      .finally(() => {
        if (!mounted) return;
        stopMasterUpdates = subscribeMasterUpdates((update) => {
          enqueueMasterUpdate(update);
        });
      });
  });
});

onUnmounted(() => {
  mounted = false;
  reportSnapshotSequence += 1;
  stopReportModalDrag?.();
  if (reportRefreshTimer !== null) {
    window.clearTimeout(reportRefreshTimer);
    reportRefreshTimer = null;
  }
  window.removeEventListener("keydown", handlePlaybackShortcut);
  destroyChartGrid();
  if (speedUpdateTimeout !== null) {
    window.clearTimeout(speedUpdateTimeout);
    speedUpdateTimeout = null;
  }
  if (batchSizeUpdateTimeout !== null) {
    window.clearTimeout(batchSizeUpdateTimeout);
    batchSizeUpdateTimeout = null;
  }
  stopMasterUpdates?.();
});

watch(timeframeRemovalOpen, (open) => {
  if (open || timeframeRemovalBusy.value) return;
  timeframeToRemove.value = null;
  timeframeRemovalError.value = null;
});

watch(tradesOpen, (open) => {
  if (open) return;
  reportSnapshotSequence += 1;
  reportLoading.value = false;
  reportSnapshotLoading.value = false;
  if (reportRefreshTimer !== null) {
    window.clearTimeout(reportRefreshTimer);
    reportRefreshTimer = null;
  }
  stopReportModalDrag?.();
});
</script>

<template>
  <UApp>
    <main
      class="app"
      :class="{ 'app--welcome': showWelcome || showInitialLoading }"
    >
      <template v-if="showInitialLoading">
        <section
          class="initial-loading-screen"
          aria-labelledby="initial-loading-title"
        >
          <UCard class="initial-loading-card" variant="outline">
            <div class="initial-loading-content">
              <span class="welcome-eyebrow">BACKTEST LAB</span>
              <template v-if="store.loading">
                <h1 id="initial-loading-title">Restoring your backtest</h1>
                <p class="initial-loading-phase" aria-live="polite">
                  {{ store.loadingPhase }}
                </p>
                <UProgress
                  :model-value="store.loadingProgress"
                  :max="100"
                  color="primary"
                  size="md"
                  aria-label="Loading backtest data"
                />
                <div class="initial-loading-progress">
                  <span>Loading data</span>
                  <strong>{{ Math.round(store.loadingProgress) }}%</strong>
                </div>
              </template>
              <template v-else>
                <h1 id="initial-loading-title">Could not restore your backtest</h1>
                <UAlert
                  color="error"
                  variant="subtle"
                  icon="i-lucide-circle-alert"
                  :description="store.error ?? undefined"
                />
                <UButton
                  type="button"
                  color="primary"
                  :loading="store.loading"
                  @click="store.initialize()"
                >
                  Try again
                </UButton>
              </template>
            </div>
          </UCard>
        </section>
      </template>

      <template v-else-if="showWelcome">
        <section class="welcome-screen" aria-labelledby="welcome-title">
          <div class="welcome-content">
            <span class="welcome-eyebrow">BACKTEST LAB</span>
            <h1 id="welcome-title">Prepare your backtest</h1>
            <p class="welcome-intro">
              Configure the market, playback, and your logic. The backtest won't
              start until you confirm.
            </p>

            <UAlert
              v-if="setupError || store.error || datasetError"
              color="error"
              variant="subtle"
              icon="i-lucide-circle-alert"
              title="Could not prepare the backtest"
              :description="
                setupError ?? datasetError ?? store.error ?? undefined
              "
              class="welcome-error"
            />

            <div class="setup-grid">
              <UCard as="section" variant="outline" class="setup-card">
                <div class="setup-card-content">
                  <div class="setup-card-heading">
                    <UIcon
                      name="i-lucide-database"
                      class="welcome-card-icon"
                      aria-hidden="true"
                    />
                    <div>
                      <h2>Market and data</h2>
                      <p>Choose the symbol for the dataset you want to replay.</p>
                    </div>
                  </div>
                  <UFormField
                    label="Dataset (symbol)"
                    :error="setupSymbolError"
                  >
                    <USelect
                      id="setup-symbol"
                      v-model="setupSymbol"
                      class="setup-symbol-input"
                      :items="availableSymbols"
                      placeholder="Select a dataset"
                      :loading="datasetsLoading"
                      :disabled="
                        datasetsLoading ||
                        availableSymbols.length === 0 ||
                        setupBusy ||
                        editorOpen
                      "
                      aria-label="Select dataset by symbol"
                    />
                  </UFormField>
                  <div class="setup-fixed-setting">
                    <span>Source interval</span>
                    <UBadge color="neutral" variant="soft">1m</UBadge>
                    <span class="setup-fixed-note">
                      The source dataset uses one-minute candles.
                    </span>
                  </div>
                  <p class="setup-hint">
                    A new backtest starts with OHLC candles only. Add
                    indicators from each chart header.
                  </p>
                </div>
              </UCard>

              <UCard as="section" variant="outline" class="setup-card">
                <div class="setup-card-content">
                  <div class="setup-card-heading">
                    <UIcon
                      name="i-lucide-gauge"
                      class="welcome-card-icon"
                      aria-hidden="true"
                    />
                    <div>
                      <h2>Playback</h2>
                      <p>Adjust how the cursor will advance when it starts.</p>
                    </div>
                  </div>
                  <div class="setup-slider">
                    <label for="setup-replay-speed">Speed</label>
                    <USlider
                      id="setup-replay-speed"
                      v-model="replaySpeed"
                      aria-label="Initial playback speed"
                      :min="1"
                      :max="100"
                      :step="1"
                      :disabled="!playbackReady || setupBusy || editorOpen"
                      color="neutral"
                      :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
                    />
                    <output>{{ replaySpeed }}%</output>
                  </div>
                  <div class="setup-slider">
                    <label for="setup-batch-size">Candles per step</label>
                    <USlider
                      id="setup-batch-size"
                      v-model="batchSize"
                      aria-label="Candles per step"
                      :min="MIN_ADVANCE_BATCH_SIZE"
                      :max="MAX_ADVANCE_BATCH_SIZE"
                      :step="MAX_ADVANCE_BATCH_SIZE / 10"
                      :disabled="!playbackReady || setupBusy || editorOpen"
                      color="neutral"
                      :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
                    />
                    <output>{{ batchSize.toLocaleString() }}</output>
                  </div>
                  <USwitch
                    v-model="limitViewUpdates"
                    color="primary"
                    label="Limit view updates"
                    description="Reduces visual updates during fast playback."
                    :disabled="!playbackReady || setupBusy || editorOpen"
                  />
                </div>
              </UCard>

              <UCard
                as="section"
                variant="outline"
                class="setup-card setup-card--aggregator"
              >
                <div class="setup-card-content">
                  <div class="setup-card-heading">
                    <UIcon
                      name="i-lucide-letter-t"
                      class="welcome-card-icon"
                      aria-hidden="true"
                    />
                    <div>
                      <h2>Desired timeframes</h2>
                      <p>Choose the intervals the new backtest will use.</p>
                    </div>
                  </div>
                  <div class="setup-aggregator-settings">
                    <label for="setup-aggregator-timeframes">
                      Aggregator timeframes
                    </label>
                    <USelect
                      id="setup-aggregator-timeframes"
                      v-model="aggregatorTimeframes"
                      :items="timeframeOptions"
                      multiple
                      value-key="value"
                      size="sm"
                      color="neutral"
                      :disabled="aggregatorSettingsLoading || setupBusy"
                      placeholder="Choose one or more"
                      aria-describedby="setup-aggregator-timeframes-help"
                    />
                    <div class="custom-timeframe">
                      <UInput
                        v-model.number="customTimeframeMinutes"
                        type="number"
                        min="2"
                        step="1"
                        size="sm"
                        color="neutral"
                        :disabled="aggregatorSettingsLoading || setupBusy"
                        placeholder="Minutes"
                        aria-label="New timeframe in minutes"
                      />
                      <UButton
                        size="sm"
                        color="neutral"
                        variant="outline"
                        :disabled="
                          aggregatorSettingsLoading ||
                          setupBusy ||
                          !canAddCustomTimeframe
                        "
                        @click="addCustomTimeframe"
                      >
                        Add
                      </UButton>
                    </div>
                    <p
                      id="setup-aggregator-timeframes-help"
                      class="setup-hint"
                    >
                      Choose intervals or add whole minutes greater than 1.
                      They are derived from 1m candles.
                    </p>
                    <p
                      v-if="aggregatorTimeframes.length === 0"
                      class="setup-timeframe-error"
                      role="status"
                    >
                      Select at least one timeframe to start.
                    </p>
                  </div>
                </div>
              </UCard>
            </div>

            <div class="setup-footer">
              <p class="welcome-cursor-note">
                The cursor will start before the first candle. You can use Next or
                Play once the backtest has started.
              </p>
              <UButton
                type="button"
                color="primary"
                size="lg"
                trailing-icon="i-lucide-arrow-right"
                :loading="setupBusy || store.loading"
                :disabled="
                  !playbackReady ||
                  datasetsLoading ||
                  aggregatorSettingsLoading ||
                  availableSymbols.length === 0 ||
                  aggregatorTimeframes.length === 0 ||
                  setupBusy ||
                  editorOpen ||
                  store.loading ||
                  Boolean(setupSymbolError)
                "
                @click="startConfiguredBacktest"
              >
                Continue
              </UButton>
            </div>
          </div>
        </section>
      </template>

      <template v-else>
        <header class="app-header">
        <div
          class="market-summary"
          role="group"
          aria-label="Market and backtest information"
        >
          <div class="header-stat app-heading">
            <span>Asset</span>
            <h1>{{ store.symbol ?? "Connecting to Master" }}</h1>
          </div>

          <USeparator
            orientation="vertical"
            decorative
            class="header-info-separator h-7"
          />

          <UPopover
            :content="{ align: 'end' }"
            :ui="{
              content: 'border border-border bg-floating',
            }"
          >
            <UButton
              type="button"
              size="xs"
              color="neutral"
              variant="outline"
              icon="i-lucide-letter-t"
              :loading="aggregatorApplyBusy"
              :aria-label="`Aggregator timeframes: ${aggregatorTimeframesLabel}`"
              :disabled="
                aggregatorSettingsLoading ||
                aggregatorApplyBusy ||
                workspaceReplayBusy ||
                store.loading ||
                isResetting
              "
            >
              <span class="aggregator-trigger-label">
                {{ aggregatorTimeframesLabel }}
              </span>
            </UButton>

            <template #content>
              <div class="aggregator-settings">
                <h2>Aggregator timeframes</h2>
                <label for="header-aggregator-timeframes">Intervals</label>
                <USelect
                  id="header-aggregator-timeframes"
                  v-model="aggregatorTimeframes"
                  :items="timeframeOptions"
                  multiple
                  value-key="value"
                  size="sm"
                  color="neutral"
                  :disabled="
                    aggregatorSettingsLoading ||
                    aggregatorApplyBusy ||
                    workspaceReplayBusy ||
                    store.loading
                  "
                  placeholder="Choose one or more"
                  aria-describedby="header-aggregator-timeframes-help"
                />
                <div class="custom-timeframe">
                  <UInput
                    v-model.number="customTimeframeMinutes"
                    type="number"
                    min="2"
                    step="1"
                    size="sm"
                    color="neutral"
                    :disabled="
                      aggregatorSettingsLoading ||
                      aggregatorApplyBusy ||
                      workspaceReplayBusy ||
                      store.loading
                    "
                    placeholder="Minutes"
                    aria-label="New timeframe in minutes"
                  />
                  <UButton
                    size="sm"
                    color="neutral"
                    variant="outline"
                    :disabled="
                      aggregatorSettingsLoading ||
                      aggregatorApplyBusy ||
                      workspaceReplayBusy ||
                      store.loading ||
                      !canAddCustomTimeframe
                    "
                    @click="addCustomTimeframe"
                  >
                    Add
                  </UButton>
                </div>
                <p id="header-aggregator-timeframes-help">
                  Choose intervals or add whole minutes greater than 1. They are
                  derived from 1m candles. Changes are applied
                  automatically.
                </p>
                <UAlert
                  v-if="aggregatorApplyError"
                  color="error"
                  variant="subtle"
                  title="Could not apply the timeframe"
                  :description="aggregatorApplyError"
                />
              </div>
            </template>
          </UPopover>
        </div>

        <div class="app-toolbar">
          <div class="header-status-slot">
            <UBadge
              v-if="
                isPlaying ||
                store.loading ||
                workspaceReplayBusy ||
                store.error ||
                animationIsPaused ||
                store.atDatasetEnd
              "
              class="header-status-badge"
              :color="
                store.error
                  ? 'error'
                  : store.atDatasetEnd
                    ? 'success'
                    : isPlaying
                      ? 'success'
                      : animationIsPaused
                        ? 'neutral'
                        : 'warning'
              "
              variant="subtle"
              size="sm"
            >
              {{
                store.error
                  ? "Error"
                  : store.atDatasetEnd
                    ? "Finished"
                    : workspaceReplayBusy
                      ? "Recalculating"
                      : isPlaying
                        ? "playing"
                        : animationIsPaused
                          ? "Paused"
                          : "Processing"
              }}
            </UBadge>
            <div
              class="header-progress-group"
              role="group"
              aria-label="Cursor and dataset progress"
            >
              <div
                v-if="store.view && store.barCount > 0"
                class="header-cursor-progress"
                role="progressbar"
                aria-valuemin="0"
                aria-valuemax="100"
                :aria-valuenow="cursorProgressPercentage"
                :aria-valuetext="`${cursorProgressPercentage}% of dataset`"
                :aria-label="`Cursor progress: ${cursorProgressPercentage}% of dataset`"
                :title="`${cursorProgressPercentage}% · ${barsProgressLabel} bars`"
              >
                <svg
                  viewBox="0 0 30 30"
                  aria-hidden="true"
                  focusable="false"
                >
                  <circle
                    class="header-cursor-progress-track"
                    cx="15"
                    cy="15"
                    r="12.5"
                    fill="none"
                    stroke-width="2.5"
                  />
                  <circle
                    class="header-cursor-progress-value"
                    cx="15"
                    cy="15"
                    r="12.5"
                    fill="none"
                    stroke-width="2.5"
                    stroke-dasharray="78.54"
                    :stroke-dashoffset="cursorProgressStrokeOffset"
                    transform="rotate(-90 15 15)"
                  />
                </svg>
                <span>{{ cursorProgressPercentage }}%</span>
              </div>
              <div class="header-stat header-stat-bars">
                <span>Bars</span>
                <strong title="Bars traversed / total dataset bars">
                  {{ headerBarsProgressLabel }}
                </strong>
              </div>
            </div>
          </div>
          <USeparator
            orientation="vertical"
            decorative
            class="header-bars-separator h-7"
          />
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="outline"
            aria-haspopup="dialog"
            :aria-expanded="settingsOpen"
            :disabled="isResetting"
            @click="settingsOpen = true"
            aria-label="Settings"
          >
            <UIcon
              name="i-lucide-settings-2"
              class="header-action-icon"
              aria-hidden="true"
            />
            <span class="header-action-label">Settings</span>
          </UButton>
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="outline"
            icon="i-lucide-info"
            aria-haspopup="dialog"
            :aria-expanded="infoOpen"
            aria-label="Info"
            @click="infoOpen = true"
          >
            <span class="header-action-label">Info</span>
          </UButton>
        </div>
        </header>

        <section class="chart-card" aria-label="Charts by timeframe">
          <div ref="chartGridElement" class="chart-grid">
            <div
              v-for="timeframe in orderedChartTimeframes"
              :key="timeframe"
              class="chart-grid-item"
              :data-timeframe="timeframe"
              :style="chartItemStyle(timeframe)"
            >
              <div class="chart-grid-item-content">
                <BacktestChart
                  :key="`${store.view?.backtest_id ?? 'idle'}:${store.view?.revision_id ?? 'builtin'}:${timeframe}`"
                  :timeframe="timeframe"
                  :follow-latest="isPlaying || store.loading"
                  :remove-disabled="
                    aggregatorSettingsLoading ||
                    aggregatorApplyBusy ||
                    store.loading ||
                    isResetting ||
                    isFinishing ||
                    playbackRequestPending ||
                    timeframeRemovalBusy ||
                    workspaceReplayBusy
                  "
                  @indicators="openEditor"
                  @remove="requestTimeframeRemoval"
                  @reorder="moveChartByKeyboard(timeframe, $event)"
                />
                <UButton
                  type="button"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  icon="i-lucide-move-diagonal-2"
                  square
                  class="chart-resize-handle"
                  :aria-label="`Resize ${timeframe} chart; use arrow keys to adjust`"
                  :title="`Resize ${timeframe} chart`"
                  @pointerdown.stop="beginChartResize($event, timeframe)"
                  @keydown="resizeChartWithKeyboard($event, timeframe)"
                  @click.stop.prevent
                />
              </div>
            </div>
          </div>
        </section>

        <section class="replay-bar" aria-label="Replay controls">
        <div class="replay-controls">
          <UButton
            type="button"
            class="replay-button"
            color="neutral"
            variant="outline"
            size="sm"
            :disabled="!store.view?.backtest_id || reportLoading"
            :loading="reportLoading"
            @click="openReport()"
          >
            <FileText class="replay-icon" aria-hidden="true" />
            Report
          </UButton>
          <div class="replay-main-controls">
            <div
              class="replay-date-control"
              role="group"
              aria-label="Target date for teleport"
            >
              <UPopover
                v-model:open="teleportDatePickerOpen"
                :content="{ align: 'center' }"
                :ui="{ content: 'border border-border bg-floating' }"
              >
                <UButton
                  type="button"
                  class="replay-button"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  icon="i-lucide-calendar"
                  :aria-label="`Select target date: ${teleportDateLabel}`"
                  title="Jumping to a target will be available later"
                >
                  {{ teleportDateLabel }}
                </UButton>

                <template #content>
                  <UCalendar
                    v-model="teleportDate"
                    class="p-fib-4"
                    color="neutral"
                    variant="subtle"
                    size="sm"
                    locale="en-US"
                    aria-label="Calendar to choose the target date"
                    @update:model-value="teleportDatePickerOpen = false"
                  />
                </template>
              </UPopover>
            </div>

            <USeparator
              orientation="vertical"
              decorative
              class="h-7"
            />

            <div class="replay-navigation" role="group" aria-label="Candle navigation">
              <UButton
                type="button"
                class="replay-button"
                color="neutral"
                variant="outline"
                size="sm"
                :disabled="
                  isResetting ||
                  workspaceReplayBusy ||
                  store.loading ||
                  isFinishing ||
                  (store.isAnimating && !store.animationPaused) ||
                  !store.canGoPrev
                "
                :title="`Step back up to ${batchSize.toLocaleString()} candles`"
                @click="stepPrev"
              >
                <StepBack class="replay-icon" aria-hidden="true" />
                Prev
              </UButton>

              <UPopover
                v-if="playGuideVisible"
                :open="playGuideOpen"
                arrow
                :content="{ side: 'top', align: 'center' }"
                :ui="{
                  content: 'border border-border bg-floating',
                  arrow: 'fill-white stroke-white',
                }"
                @update:open="updatePlayGuideOpen"
              >
                <UButton
                  type="button"
                  class="replay-button replay-button-icon"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  square
                  :disabled="
                    isResetting ||
                    workspaceReplayBusy ||
                    playbackRequestPending ||
                    isFinishing ||
                    (!isPlaying &&
                      !(store.isAnimating && store.animationPaused) &&
                      (store.loading || store.isAnimating || !store.canGoNext))
                  "
                  :aria-label="isPlaying ? 'Pause playback' : 'Start playback'"
                  :aria-pressed="isPlaying"
                  :title="isPlaying ? 'Pause playback' : 'Start playback'"
                  @click="togglePlayback"
                >
                  <Pause
                    v-if="isPlaying"
                    class="replay-icon"
                    aria-hidden="true"
                  />
                  <Play v-else class="replay-icon" aria-hidden="true" />
                </UButton>

                <template #content>
                  <div class="play-guide">
                    <div class="play-guide-message">
                      <UIcon
                        name="i-lucide-lightbulb"
                        class="play-guide-icon"
                        aria-hidden="true"
                      />
                      <p>
                        Press Play to start the backtest. Use Next to advance
                        one step at a time, or adjust the playback speed and
                        step size.
                      </p>
                    </div>
                    <UButton
                      type="button"
                      class="play-guide-dismiss"
                      size="xs"
                      color="neutral"
                      variant="soft"
                      @click="dismissPlayGuide"
                    >
                      Don't show again
                    </UButton>
                  </div>
                </template>
              </UPopover>
              <UButton
                v-else
                type="button"
                class="replay-button replay-button-icon"
                color="neutral"
                variant="outline"
                size="sm"
                square
                :disabled="
                  isResetting ||
                  workspaceReplayBusy ||
                  playbackRequestPending ||
                  isFinishing ||
                  (!isPlaying &&
                    !(store.isAnimating && store.animationPaused) &&
                    (store.loading || store.isAnimating || !store.canGoNext))
                "
                :aria-label="isPlaying ? 'Pause playback' : 'Start playback'"
                :aria-pressed="isPlaying"
                :title="isPlaying ? 'Pause playback' : 'Start playback'"
                @click="togglePlayback"
              >
                <Pause
                  v-if="isPlaying"
                  class="replay-icon"
                  aria-hidden="true"
                />
                <Play v-else class="replay-icon" aria-hidden="true" />
              </UButton>

              <UButton
                type="button"
                class="replay-button"
                color="neutral"
                variant="outline"
                size="sm"
                :disabled="
                  isResetting ||
                  workspaceReplayBusy ||
                  store.loading ||
                  isFinishing ||
                  (store.isAnimating && !store.animationPaused) ||
                  !store.canGoNext
                "
                :title="`Step forward up to ${batchSize.toLocaleString()} candles`"
                @click="stepNext"
              >
                Next
                <StepForward class="replay-icon" aria-hidden="true" />
              </UButton>
            </div>

            <div class="replay-speed" role="group" aria-label="Playback speed">
              <span class="replay-speed-label">Speed</span>
              <USlider
                v-model="replaySpeed"
                aria-label="Playback speed"
                :min="1"
                :max="100"
                :step="1"
                :disabled="
                  isResetting ||
                  workspaceReplayBusy ||
                  isFinishing
                "
                size="xs"
                color="neutral"
                :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
              />
              <output class="replay-speed-value">
                {{ replaySpeed }}%
              </output>
            </div>

            <div class="replay-batch-size" role="group" aria-label="Batch size">
              <span class="replay-speed-label">Batch</span>
              <USlider
                v-model="batchSize"
                aria-label="Candles per event"
                :min="MIN_ADVANCE_BATCH_SIZE"
                :max="MAX_ADVANCE_BATCH_SIZE"
                :step="MAX_ADVANCE_BATCH_SIZE / 10"
                :disabled="
                  isResetting ||
                  workspaceReplayBusy ||
                  isFinishing
                "
                size="xs"
                color="neutral"
                :ui="{ root: 'cursor-grab active:cursor-grabbing' }"
              />
              <output class="replay-speed-value">
                {{ batchSize.toLocaleString() }}
              </output>
            </div>
          </div>

          <UButton
            type="button"
            class="replay-button"
            color="neutral"
            variant="outline"
            size="sm"
            aria-haspopup="dialog"
            :aria-expanded="editorOpen"
            :disabled="
              isResetting ||
              aggregatorApplyBusy ||
              workspaceReplayBusy
            "
            aria-label="Editor"
            @click="openEditor"
          >
            <CodeXml class="replay-icon" aria-hidden="true" />
            Editor
          </UButton>
          <UButton
            type="button"
            class="replay-button replay-reset-button"
            color="neutral"
            variant="outline"
            size="sm"
            icon="i-lucide-rotate-ccw"
            title="Restart the backtest from the first candle"
            :disabled="
              isResetting ||
              workspaceReplayBusy ||
              isFinishing ||
              playbackRequestPending ||
              store.loading ||
              !store.view?.backtest_id
            "
            :loading="isResetting"
            @click="resetBacktest"
          >
            {{ isResetting ? "Resetting…" : "Reset" }}
          </UButton>
          <UButton
            type="button"
            class="replay-button replay-finish-button"
            color="neutral"
            variant="outline"
            size="sm"
            icon="i-lucide-zap"
            :disabled="
              isResetting ||
              workspaceReplayBusy ||
              isFinishing ||
              store.finishCompleted ||
              !store.canGoNext
            "
            :loading="isFinishing"
            @click="finishBacktest"
          >
            {{ isFinishing ? "Finishing…" : "Finish" }}
          </UButton>
        </div>
        </section>

        <UModal
          v-model:open="tradesOpen"
          title="Backtest report"
          description="Performance and executions at this cursor."
          :overlay="false"
          :modal="false"
          :dismissible="false"
          :close="false"
          :ui="reportModalUi"
        >
          <template #title>
            <span
              class="block w-full cursor-grab select-none touch-none active:cursor-grabbing"
              @pointerdown="startReportModalDrag"
            >
              Backtest report
            </span>
          </template>
          <template #actions>
            <div
              class="flex shrink-0 items-center gap-fib-1"
              role="group"
              aria-label="Report panel controls"
              @pointerdown.stop
            >
              <UButton
                type="button"
                color="neutral"
                :variant="reportPocketMode ? 'subtle' : 'ghost'"
                size="xs"
                square
                :aria-label="
                  reportPocketMode ? 'Disable pocket mode' : 'Enable pocket mode'
                "
                :aria-pressed="reportPocketMode"
                :title="reportPocketMode ? 'Disable pocket mode' : 'Pocket mode'"
                @click="toggleReportPocketMode"
              >
                <Smartphone :size="16" aria-hidden="true" />
              </UButton>
              <UButton
                type="button"
                color="neutral"
                variant="ghost"
                size="xs"
                square
                aria-label="Decrease report panel size"
                :disabled="!reportPocketMode && reportModalSize === 0"
                @click="adjustReportModalSize(-1)"
              >
                <Minus :size="16" aria-hidden="true" />
              </UButton>
              <UButton
                type="button"
                color="neutral"
                variant="ghost"
                size="xs"
                square
                aria-label="Increase report panel size"
                :disabled="
                  !reportPocketMode &&
                  reportModalSize === REPORT_MODAL_SIZE_CLASSES.length - 1
                "
                @click="adjustReportModalSize(1)"
              >
                <Plus :size="16" aria-hidden="true" />
              </UButton>
              <UButton
                type="button"
                color="neutral"
                variant="ghost"
                size="xs"
                square
                aria-label="Close backtest report"
                @click="tradesOpen = false"
              >
                <X :size="16" aria-hidden="true" />
              </UButton>
            </div>
          </template>
          <template #body>
            <div
              v-if="reportLoading && !currentReport"
              class="report-loading"
              role="status"
            >
              <UIcon
                name="i-lucide-loader-circle"
                class="report-loading-icon"
                aria-hidden="true"
              />
              Waiting for engine state…
            </div>
            <p
              v-if="reportError && !currentReport"
              class="report-error"
              role="alert"
            >
              {{ reportError }}
            </p>
            <UAlert
              v-else-if="currentReport && !currentReport.portfolioState"
              :color="reportError ? 'error' : 'neutral'"
              variant="subtle"
              :icon="
                reportSnapshotLoading
                  ? 'i-lucide-loader-circle'
                  : 'i-lucide-shield-alert'
              "
              :title="
                reportError
                  ? 'Exact portfolio snapshot unavailable'
                  : reportSnapshotLoading
                    ? 'Loading exact cursor state'
                    : 'Waiting for confirmed cursor state'
              "
              :description="
                reportError ??
                'Portfolio metrics are hidden until Master confirms the exact state for this cursor.'
              "
            />
            <BacktestReport
              v-if="currentReport"
              :report="currentReport"
              :pocket="reportPocketMode"
            />
            <p v-else-if="!reportLoading && !reportError" class="report-loading">
              There is no confirmed state to show yet.
            </p>
          </template>
        </UModal>
        <UModal
          v-model:open="infoOpen"
          title="Backtest information"
          description="Key details about this backtest and its current progress."
          :ui="{
            content: 'w-[calc(100vw-2rem)] max-w-lg border border-border bg-background',
            header: 'border-b border-border',
            body: 'space-y-fib-5',
          }"
        >
          <template #body>
            <dl class="backtest-info-list">
              <div class="backtest-info-item">
                <dt>Backtest</dt>
                <dd :title="store.view?.backtest_id ?? 'No active backtest'">
                  {{ backtestIdLabel }}
                </dd>
              </div>
              <div class="backtest-info-item">
                <dt>Asset</dt>
                <dd>{{ store.symbol ?? "—" }}</dd>
              </div>
              <div class="backtest-info-item">
                <dt>Dataset SHA-256</dt>
                <dd :title="store.view?.dataset_sha256 ?? 'Hash unavailable'">
                  {{ store.view?.dataset_sha256 ?? "—" }}
                </dd>
              </div>
              <div class="backtest-info-item">
                <dt>Cursor progress</dt>
                <dd>
                  {{ barsProgressLabel }} ({{ cursorProgressPercentage }}%)
                </dd>
              </div>
            </dl>
          </template>
        </UModal>
        <UModal
          v-model:open="timeframeRemovalOpen"
          title="Remove timeframe"
          :description="
            timeframeToRemove
              ? `Do you want to remove ${timeframeToRemove} from the backtest configuration? Changes will be applied automatically.`
              : 'Confirm timeframe removal.'
          "
          :dismissible="!timeframeRemovalBusy"
          :ui="{
            content: 'border border-border bg-background',
            header: 'border-b border-border',
            body: 'space-y-fib-5',
          }"
        >
          <template #body>
            <p
              v-if="wouldRemoveLastTimeframe"
              class="timeframe-removal-warning"
              role="status"
            >
              The backtest needs at least one timeframe. Add another before
              remove this one.
            </p>
            <UAlert
              v-if="timeframeRemovalError"
              color="error"
              variant="subtle"
              title="Could not apply the change"
              :description="timeframeRemovalError"
            />
            <div class="timeframe-removal-actions">
              <UButton
                type="button"
                color="neutral"
                variant="outline"
                :disabled="timeframeRemovalBusy"
                @click="cancelTimeframeRemoval"
              >
                Cancel
              </UButton>
              <UButton
                type="button"
                color="error"
                :loading="timeframeRemovalBusy"
                :disabled="
                  timeframeRemovalBusy ||
                  aggregatorApplyBusy ||
                  wouldRemoveLastTimeframe ||
                  aggregatorSettingsLoading ||
                  store.loading ||
                  isResetting ||
                  isFinishing ||
                  playbackRequestPending
                "
                @click="confirmTimeframeRemoval"
              >
                Remove
              </UButton>
            </div>
          </template>
        </UModal>
        <UModal
        v-model:open="settingsOpen"
        title="Settings"
        description="Playback and interface options."
        :ui="{
          content: 'w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] sm:max-w-2xl border border-border bg-background',
          header: 'border-b border-border',
          body: 'space-y-fib-5',
        }"
      >
        <template #body>
          <USwitch
            v-model="limitViewUpdates"
            color="primary"
            label="Limit view update frequency"
            description="During playback, limits updates to 10 per second when batches arrive faster. Disable it to debug each step."
            @update:model-value="updateViewUpdateLimit"
          />
          <section class="settings-section" aria-labelledby="settings-ui-title">
            <h3 id="settings-ui-title">UI</h3>
            <div class="settings-ui-row">
              <div>
                <h4>Chart layout</h4>
                <p>Restore the original chart order and sizes.</p>
              </div>
              <UButton
                type="button"
                size="sm"
                color="neutral"
                variant="outline"
                :disabled="!hasCustomChartLayout"
                @click="resetChartLayout"
              >
                Reset to default
              </UButton>
            </div>
          </section>
        </template>
        </UModal>
        <UModal
        :open="isFinishing"
        :dismissible="false"
        :close="false"
        fullscreen
        :ui="{
          content: 'border-0 bg-background',
          overlay: 'bg-background',
        }"
      >
        <template #content>
          <section class="finish-screen" aria-labelledby="finish-screen-title">
            <div class="finish-progress-card">
              <span class="finish-progress-eyebrow">Backtest</span>
              <h2 id="finish-screen-title">Finishing backtest</h2>
              <p>
                Processing the dataset at full speed. You can cancel and
                continue from the current cursor.
              </p>
              <UProgress
                :model-value="finishProgressValue"
                :max="Math.max(store.barCount, 1)"
                color="primary"
                aria-label="Backtest progress"
              />
              <output class="finish-progress-value" aria-live="polite">
                {{ finishProgressLabel }} candles
              </output>
              <p v-if="finishActionError" class="finish-action-error" role="alert">
                {{ finishActionError }}
              </p>
              <UButton
                type="button"
                color="neutral"
                variant="outline"
                :loading="isCancellingFinish"
                :disabled="isCancellingFinish"
                @click="cancelFinish"
              >
                {{ isCancellingFinish ? "Stopping…" : "Cancel Finish" }}
              </UButton>
            </div>
          </section>
        </template>
        </UModal>
      </template>
      <Editor
        v-if="editorMounted"
        v-model:open="editorOpen"
        v-model:aggregator-timeframes="aggregatorTimeframes"
        :backtest-busy="store.loading || workspaceReplayBusy"
        :before-apply="beforeEditorApply"
        @dirty-change="editorDirty = $event"
        @applied="handleEditorApplied"
      />
    </main>
  </UApp>
</template>

<style scoped>
:global(html),
:global(body),
:global(#app) {
  height: 100%;
  width: 100%;
  overflow: hidden;
}

.report-loading {
  display: flex;
  min-height: 180px;
  align-items: center;
  justify-content: center;
  gap: var(--space-4);
  color: var(--color-muted);
}

.report-loading-icon {
  animation: report-spin 1s linear infinite;
}

.report-error {
  margin: 0;
  padding: var(--space-5);
  border: 1px solid color-mix(in srgb, var(--color-down) 35%, transparent);
  border-radius: 0.5rem;
  color: var(--color-down);
}

.settings-section {
  display: grid;
  gap: var(--space-4);
}

.settings-section > h3 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-small);
  font-weight: 600;
}

.settings-ui-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-5);
  padding: var(--space-4);
  border: 1px solid var(--theme-border-strong);
  border-radius: 10px;
  background: var(--color-surface);
}

.settings-ui-row h4,
.settings-ui-row p {
  margin: 0;
}

.settings-ui-row h4 {
  color: var(--color-text);
  font-size: var(--text-small);
  font-weight: 500;
}

.settings-ui-row p {
  margin-top: var(--space-1);
  color: var(--color-muted);
  font-size: var(--text-xs);
  line-height: 1.4;
}

@keyframes report-spin {
  to {
    transform: rotate(360deg);
  }
}

.app {
  --app-header-height: 44px;
  --app-background:
    radial-gradient(
      ellipse 70% 90% at 50% 0,
      var(--color-background-glow),
      transparent 78%
    ),
    radial-gradient(
      ellipse 52% 58% at 100% 100%,
      color-mix(in srgb, var(--color-background-glow) 62%, transparent),
      transparent 72%
    ),
    radial-gradient(
      ellipse 40% 48% at 0% 60%,
      color-mix(in srgb, var(--color-background-glow) 42%, transparent),
      transparent 75%
    ),
    var(--color-background);

  box-sizing: border-box;
  display: grid;
  grid-template-rows:
    var(--app-header-height)
    minmax(0, 1fr)
    42px;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  overflow: hidden;
  background: var(--app-background);
}

.app--welcome {
  display: block;
  overflow: auto;
}

.initial-loading-screen {
  box-sizing: border-box;
  display: grid;
  min-height: 100dvh;
  place-items: center;
  padding: clamp(24px, 6vw, 72px);
}

.initial-loading-card {
  width: min(100%, 520px);
  border: 1px solid var(--theme-border-strong);
  border-radius: 24px;
  background: var(--color-surface);
  color: var(--color-text);
  box-shadow: 0 40px 90px -50px var(--theme-shadow);
}

.initial-loading-content {
  display: grid;
  gap: var(--space-5);
}

.initial-loading-content > h1 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-title);
  font-weight: var(--text-title--font-weight);
}

.initial-loading-phase {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-body);
}

.initial-loading-progress {
  display: flex;
  justify-content: space-between;
  color: var(--color-muted);
  font-size: var(--text-small);
}

.initial-loading-progress strong {
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

.welcome-screen {
  box-sizing: border-box;
  display: grid;
  min-height: 100dvh;
  place-items: center;
  padding: clamp(24px, 6vw, 72px);
  background: var(--app-background);
}

.welcome-content {
  display: grid;
  width: min(100%, 1080px);
  gap: var(--space-5);
}

.welcome-eyebrow {
  color: var(--color-muted);
  font-size: var(--text-small);
  font-weight: 700;
  letter-spacing: 0.14em;
}

.welcome-content > h1 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-hero);
  font-weight: var(--text-hero--font-weight);
  letter-spacing: var(--text-hero--letter-spacing);
  line-height: var(--text-hero--line-height);
}

.welcome-intro {
  max-width: 46ch;
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-body);
  line-height: var(--text-body--line-height);
}

.welcome-error {
  margin-top: var(--space-1);
}

.setup-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-5);
  margin-top: var(--space-4);
}

.setup-card {
  border: 1px solid var(--theme-border-strong);
  border-radius: 24px;
  background: var(--color-surface);
  color: var(--color-text);
  box-shadow: 0 40px 90px -50px var(--theme-shadow);
}

.setup-card-content {
  display: grid;
  height: 100%;
  align-content: start;
  gap: var(--space-5);
}

.setup-card--aggregator {
  grid-column: 1 / -1;
}

.setup-card-heading {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
}

.setup-card-heading > div {
  display: grid;
  gap: var(--space-3);
}

.setup-symbol-input {
  width: min(100%, 320px);
  text-transform: uppercase;
}

.setup-aggregator-settings {
  display: grid;
  width: min(100%, 560px);
  gap: var(--space-4);
}

.setup-aggregator-settings label {
  color: var(--color-muted);
  font-size: var(--text-small);
  font-weight: 600;
}

.setup-aggregator-settings .custom-timeframe {
  width: min(100%, 360px);
}

.setup-timeframe-error {
  margin: 0;
  color: var(--color-down);
  font-size: var(--text-small);
}

.setup-fixed-setting {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  color: var(--color-text);
  font-size: var(--text-small);
}

.setup-fixed-note {
  color: var(--color-muted);
  font-size: var(--text-small);
}

.setup-hint {
  margin: 0 !important;
  color: var(--color-muted) !important;
  font-size: var(--text-small) !important;
}

.setup-slider {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-4);
}

.setup-slider label {
  grid-column: 1 / -1;
  color: var(--color-muted);
  font-size: var(--text-small);
}

.setup-slider output {
  min-width: 42px;
  color: var(--color-text);
  font-size: var(--text-small);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.setup-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-5);
}

.welcome-card-icon {
  width: 24px;
  height: 24px;
  color: var(--color-fast);
}

.setup-card h2 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-subtitle);
  font-weight: var(--text-subtitle--font-weight);
  letter-spacing: var(--text-subtitle--letter-spacing);
  line-height: var(--text-subtitle--line-height);
}

.setup-card p {
  margin: var(--space-3) 0 0;
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.welcome-cursor-note {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.welcome-cursor-note strong {
  color: var(--color-text);
}

.app-header {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-width: 0;
  --header-item-gap: var(--space-4);
  padding-inline: var(--space-5);
  border-bottom: 1px solid var(--color-border);
  background: var(--theme-header-overlay);
  backdrop-filter: blur(20px);
}

.app-heading {
  min-width: 0;
}

.market-summary {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  gap: var(--header-item-gap);
}

.header-stat {
  display: flex;
  min-width: 0;
  flex-direction: column;
  justify-content: center;
  gap: var(--space-1);
}

.header-stat span {
  overflow: hidden;
  color: var(--color-muted);
  font-size: 0.58rem;
  letter-spacing: 0.04em;
  line-height: 1;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.header-stat strong {
  overflow: hidden;
  color: var(--color-text);
  font-size: var(--text-small);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-header h1 {
  overflow: hidden;
  margin: 0;
  font-size: var(--text-small);
  font-weight: 600;
  letter-spacing: -0.02em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.header-stat-bars {
  flex: 0 0 92px;
  min-width: 0;
}

.header-stat-bars span {
  font-size: 0.52rem;
}

.header-stat-bars strong {
  font-size: 0.72rem;
}

.app-toolbar {
  display: flex;
  align-items: center;
  gap: var(--header-item-gap);
}

.header-status-slot {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  gap: var(--space-4);
}

.header-status-badge {
  width: 76px;
  justify-content: center;
}

.header-progress-group {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-1) var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-surface) 72%, transparent);
}

.header-cursor-progress {
  position: relative;
  display: inline-flex;
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  align-items: center;
  justify-content: center;
  color: var(--color-text);
  font-size: 0.58rem;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  line-height: 1;
}

.header-cursor-progress span {
  transform: translateY(1px);
}

.header-cursor-progress svg {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 34px;
  height: 34px;
  transform: translate(-50%, -50%);
  overflow: visible;
}

.header-cursor-progress-track {
  stroke: var(--color-border);
}

.header-cursor-progress-value {
  stroke: var(--ui-primary);
  stroke-linecap: round;
  transition: stroke-dashoffset 180ms ease;
}

.aggregator-settings {
  display: grid;
  width: min(320px, calc(100vw - 24px));
  gap: var(--space-4);
  padding: var(--space-5);
}

.backtest-info-list {
  display: grid;
  gap: var(--space-5);
  margin: 0;
}

.backtest-info-item {
  display: grid;
  min-width: 0;
  gap: var(--space-2);
}

.backtest-info-item dt {
  color: var(--color-muted);
  font-size: var(--text-small);
}

.backtest-info-item dd {
  overflow-wrap: anywhere;
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-small);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.timeframe-removal-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-4);
}

.timeframe-removal-warning {
  margin: 0;
  color: var(--color-slow);
  font-size: var(--text-small);
  line-height: 1.45;
}

.aggregator-settings h2 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-small);
  font-weight: 600;
}

.aggregator-settings label {
  margin-bottom: calc(-1 * var(--space-3));
  color: var(--color-muted);
  font-size: var(--text-small);
}

.aggregator-settings p {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: 1.45;
}

.custom-timeframe {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-3);
}

.header-action-icon {
  width: 14px;
  height: 14px;
}

.aggregator-trigger-label {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.replay-controls {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  width: 100%;
  padding-inline: var(--space-4);
  gap: var(--space-4);
}

.replay-main-controls {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  margin-inline: auto;
}

.replay-finish-button {
  flex: 0 0 auto;
}

.replay-reset-button {
  flex: 0 0 auto;
}

.finish-screen {
  box-sizing: border-box;
  display: grid;
  width: 100%;
  min-height: 100dvh;
  place-items: center;
  padding: var(--space-6);
  background: var(--color-background);
}

.finish-progress-card {
  box-sizing: border-box;
  display: grid;
  width: min(100%, 440px);
  gap: var(--space-5);
  padding: var(--space-6);
  border: 1px solid var(--color-border);
  border-radius: 24px;
  background: var(--color-featured-surface);
  box-shadow: 0 40px 120px -40px var(--theme-shadow);
}

.finish-progress-eyebrow {
  color: var(--color-muted);
  font-size: var(--text-small);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.finish-progress-card h2 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-title);
  font-weight: var(--text-title--font-weight);
  letter-spacing: var(--text-title--letter-spacing);
  line-height: var(--text-title--line-height);
}

.finish-progress-card p {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-body);
  line-height: var(--text-body--line-height);
}

.finish-progress-value {
  color: var(--color-text);
  font-size: var(--text-small);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.finish-action-error {
  color: var(--color-down) !important;
}

.replay-navigation {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}

.play-guide {
  display: grid;
  width: min(300px, calc(100vw - 32px));
  gap: var(--space-4);
  padding: var(--space-5);
}

.play-guide-message {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
}

.play-guide-icon {
  flex: 0 0 16px;
  width: 16px;
  height: 16px;
  margin-top: var(--space-1);
  color: var(--color-text);
}

.play-guide-dismiss {
  justify-self: end;
  min-height: 22px;
  padding: var(--space-1) var(--space-3);
  font-size: 0.65rem;
}

.play-guide p {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: 1.45;
}

.replay-date-control {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.replay-speed {
  display: grid;
  grid-template-columns: auto minmax(48px, 1fr) auto;
  align-items: center;
  width: 200px;
  gap: var(--space-3);
  margin-inline-start: var(--space-4);
}

.replay-batch-size {
  display: grid;
  grid-template-columns: auto minmax(48px, 1fr) auto;
  align-items: center;
  width: 190px;
  gap: var(--space-3);
}

.replay-speed-label {
  color: var(--color-muted);
  font-size: 0.65rem;
  line-height: 1;
  white-space: nowrap;
}

.replay-speed-value {
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
  font-size: 0.65rem;
  text-align: right;
  white-space: nowrap;
}

.replay-bar {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  border-top: 1px solid var(--color-border);
  border-bottom: 1px solid var(--color-border);
  background: var(--color-background);
}

.replay-button {
  min-width: 48px;
  min-height: 28px;
  padding: var(--space-1) var(--space-4);
  font: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
}

.replay-button-icon {
  box-sizing: border-box;
  width: 28px;
  min-width: 28px;
  height: 28px;
  min-height: 28px;
  justify-content: center;
  padding: 0;
}

.replay-button:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.replay-icon {
  width: 14px;
  height: 14px;
}

.chart-card {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--app-background);
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--color-muted) 40%, transparent) transparent;
}

.chart-grid {
  box-sizing: border-box;
  position: relative;
  width: 100%;
  min-height: 100%;
  padding: var(--space-4) var(--space-3);
}

.chart-grid-item {
  position: absolute;
  z-index: 1;
  display: block;
  box-sizing: border-box;
  min-width: 0;
  margin: var(--space-2);
}

.chart-grid-item-content {
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.chart-grid-item.muuri-item-dragging {
  z-index: 3;
}

.chart-grid-item.muuri-item-releasing {
  z-index: 2;
}

.chart-resize-handle {
  position: absolute;
  z-index: 2;
  right: var(--space-2);
  bottom: var(--space-2);
  width: 20px;
  min-width: 20px;
  height: 20px;
  min-height: 20px;
  justify-content: center;
  padding: 0;
  border: transparent;
  border-radius: 5px;
  background: color-mix(in srgb, var(--app-background) 86%, transparent);
  cursor: nwse-resize;
  touch-action: none;
}

.chart-card::-webkit-scrollbar {
  width: 10px;
}

.chart-card::-webkit-scrollbar-track {
  background: transparent;
}

.chart-card::-webkit-scrollbar-thumb {
  background-color: color-mix(in srgb, var(--color-muted) 40%, transparent);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: content-box;
}

.chart-card::-webkit-scrollbar-thumb:hover {
  background-color: color-mix(in srgb, var(--color-muted) 60%, transparent);
}

@media (max-height: 560px) {
  .app {
    --app-header-height: 40px;

    grid-template-rows:
      2px
      var(--app-header-height)
      minmax(0, 1fr)
      40px;
  }
}

@media (max-width: 720px) {
  .header-stat-bars {
    display: none;
  }

  .header-bars-separator {
    display: none;
  }

  .header-progress-group {
    padding: var(--space-1);
  }

  .header-action-label {
    display: none;
  }

  .aggregator-trigger-label {
    max-width: 90px;
  }
}

@media (max-width: 560px) {
  .welcome-screen {
    padding: var(--space-6) var(--space-5);
  }

  .setup-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .setup-card--aggregator {
    grid-column: auto;
  }

  .setup-footer {
    align-items: stretch;
    flex-direction: column;
  }

  .app {
    --app-header-height: 44px;

    grid-template-rows:
      2px
      var(--app-header-height)
      minmax(0, 1fr)
      64px;
  }

  .app-header {
    --header-item-gap: var(--space-4);

    padding-inline: var(--space-4);
  }

  .app-toolbar {
    flex: 0 0 auto;
  }

  .header-action-label {
    display: none;
  }

  .header-status-slot {
    flex-basis: auto;
  }

  .header-status-badge {
    width: auto;
  }

  .aggregator-trigger-label {
    display: none;
  }

  .market-summary {
    flex: 1 1 auto;
  }

  .market-summary > .app-heading {
    flex: 1 1 0;
  }

  .replay-button {
    min-width: 40px;
    min-height: 26px;
    padding: var(--space-1) var(--space-3);
  }

  .replay-controls {
    flex-wrap: wrap;
    row-gap: var(--space-2);
  }

  .replay-main-controls {
    flex-wrap: wrap;
    justify-content: center;
  }

  .replay-reset-button {
    margin-inline-start: auto;
  }

  .replay-finish-button {
    margin-inline-start: 0;
  }

  .replay-navigation {
    gap: var(--space-2);
  }

  .replay-speed,
  .replay-batch-size {
    grid-template-columns: minmax(45px, 1fr) auto;
    width: 130px;
    gap: var(--space-2);
    margin-inline-start: 0;
  }

  .replay-batch-size {
    width: 105px;
  }

  .replay-speed-label {
    display: none;
  }

}

@media (max-width: 380px) {
  .header-info-separator {
    display: none;
  }
}
</style>
