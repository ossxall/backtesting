<script setup lang="ts">
import {
  type ComponentPublicInstance,
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import {
  createChart,
  type AnyChartSeries,
  type AnySeriesDefinition,
  type ChartEngine,
  type ChartMarker,
  type MainPane,
  type PriceTag,
  type SeriesDefinition,
} from "open-charts";
import {
  createChartSeries,
  type OhlcvBar,
} from "@backtest-chart";
import { FormingCandleTracker } from "@aggregator/forming-candle";
import type { IndicatorVisual } from "@open-charts/visual";
import type { AggregatedOhlcvBar } from "@/services/aggregateOhlcv";
import { isMainChartPane } from "@/utils/chartPane";
import type {
  ExecutionIntent,
  IndicatorMarker,
  IndicatorValuePoint,
  StrategySignal,
} from "@/services/master";
import type { WorkspaceIndicatorPreview } from "@/services/workspace";
import { useBacktestStore } from "@/stores/backtest";
import {
  COLOR_THEME,
  OPEN_CHARTS_COLORS,
} from "../../../shared/theme/colors";

interface IndicatorPoint {
  time: number;
  value: number | null;
}

interface IndicatorParams {
  lineWidth: number;
}

interface IndicatorTooltip {
  label: string;
  value: string;
  color: string;
}

interface IndicatorPane {
  id: string;
  label: string;
}

const COLORS = COLOR_THEME.indicatorSeries;
const MAX_RETAINED_CHART_BARS = 1_000;
const MAX_SERIES_UPDATES_PER_FRAME = 5_000;

const chartEl = ref<HTMLElement | null>(null);
const chart = shallowRef<ChartEngine | null>(null);
const chartEnabled = ref(true);
const store = useBacktestStore();
const props = defineProps<{
  timeframe: string;
  followLatest?: boolean;
  removeDisabled?: boolean;
  previewMode?: boolean;
  previewCursor?: number;
  indicatorPreview?: WorkspaceIndicatorPreview | null;
  previewChartBars?: Record<string, AggregatedOhlcvBar[]>;
}>();
const emit = defineEmits<{
  indicators: [];
  remove: [timeframe: string];
  reorder: [direction: -1 | 1];
}>();
function handleDragHandleKeydown(event: KeyboardEvent): void {
  const direction =
    event.key === "ArrowUp" || event.key === "ArrowLeft"
      ? -1
      : event.key === "ArrowDown" || event.key === "ArrowRight"
        ? 1
        : null;
  if (direction === null) return;
  event.preventDefault();
  emit("reorder", direction);
}

const indicatorPanes = computed<IndicatorPane[]>(() => {
  const panes = new Map<string, IndicatorPane>();
  const visuals = props.previewMode
    ? (props.indicatorPreview?.indicators ?? []).flatMap((entry) =>
        entry.visual === undefined
          ? []
          : [{ timeframe: entry.timeframe, visual: entry.visual }],
      )
    : store.indicatorVisuals;
  for (const entry of visuals) {
    const paneId = entry.visual.paneId;
    if (
      entry.timeframe !== props.timeframe ||
      paneId === undefined ||
      isMainChartPane(paneId) ||
      panes.has(paneId)
    ) {
      continue;
    }
    panes.set(paneId, {
      id: paneId,
      label: paneId.replace(/[-_]+/g, " ").toUpperCase(),
    });
  }
  return [...panes.values()];
});
const registeredSeries = new Map<string, AnyChartSeries>();
const seriesPaneByKey = new Map<string, string>();
const seriesVisualByKey = new Map<string, IndicatorVisual | undefined>();
const indicatorValuesBySeries = new Map<
  string,
  Map<number, number | null>
>();
const indicatorPaneHosts = new Map<string, HTMLElement>();
const indicatorPaneCharts = new Map<string, ChartEngine>();
const chartUnsubscribers = new Map<ChartEngine, () => void>();
const timeByCompletedIndex = new Map<number, number>();
let windowBars: OhlcvBar[] = [];
let lastRenderedCursor = Number.NEGATIVE_INFINITY;
let lastRenderedFinishCompleted = false;
let chartDataSource: AggregatedOhlcvBar[] | null = null;
let nextSourceIndex = 0;
let indicatorBarSource: AggregatedOhlcvBar[] | null = null;
let indexedIndicatorBarCount = 0;
let indexedIndicatorPoints: readonly IndicatorValuePoint[] = [];
let indexedIndicatorPointCount = 0;
let chartUpdateFrame: number | null = null;
let synchronizingCharts = false;
const formingCandleTracker = new FormingCandleTracker();
let formingBar: OhlcvBar | null = null;
let formingBarTime: number | null = null;
let renderedFormingBarTime: number | null = null;
const chartTitle = computed(() => props.timeframe.toLowerCase());
const chartBars = computed(() =>
  props.previewMode ? (props.previewChartBars ?? {}) : store.chartBars,
);
const chartCursor = computed(() =>
  props.previewMode && props.previewCursor !== undefined
    ? props.previewCursor
    : store.cursor,
);
const chartMarkers = computed<ChartMarker[]>(() => {
  const source = chartBars.value[props.timeframe] ?? [];
  const visibleSourceCount = upperBoundCompletedAtIndex(source, chartCursor.value);
  const firstVisibleSourceIndex = Math.max(
    0,
    visibleSourceCount - MAX_RETAINED_CHART_BARS,
  );
  const firstRelevantEventIndex =
    firstVisibleSourceIndex === 0
      ? 0
      : source[firstVisibleSourceIndex - 1]!.completedAtIndex + 1;
  const markers: ChartMarker[] = [];

  if (props.previewMode) {
    for (const marker of props.indicatorPreview?.markers ?? []) {
      if (
        marker.timeframe !== props.timeframe ||
        marker.completedAtIndex > chartCursor.value
      ) {
        continue;
      }
      const bar = chartBarForEventIndex(
        source,
        visibleSourceCount,
        marker.completedAtIndex,
      );
      if (!bar) continue;
      markers.push({
        ...marker,
        time: bar.time,
        group: `indicator:${marker.name}`,
      });
    }
    return markers;
  }

  for (
    let index = lowerBoundSignalIndex(
      store.strategySignals,
      firstRelevantEventIndex,
    );
    index < store.strategySignals.length;
    index++
  ) {
    const signal = store.strategySignals[index]!;
    if (signal.completedAtIndex > chartCursor.value) break;
    const bar = chartBarForEventIndex(
      source,
      visibleSourceCount,
      signal.completedAtIndex,
    );
    if (!bar) continue;
    const isBuy = signal.action === "buy";
    markers.push({
      id: `signal:${signal.id}`,
      time: bar.time,
      position: isBuy ? "belowBar" : "aboveBar",
      shape: "circle",
      variant: "outline",
      color: isBuy ? COLOR_THEME.ui.up : COLOR_THEME.ui.down,
      group: "signal",
    });
  }

  for (
    let index = lowerBoundIndicatorMarkerIndex(
      store.indicatorMarkers,
      firstRelevantEventIndex,
    );
    index < store.indicatorMarkers.length;
    index++
  ) {
    const marker = store.indicatorMarkers[index]!;
    if (marker.completedAtIndex > chartCursor.value) break;
    if (marker.timeframe !== props.timeframe) continue;
    const bar = chartBarForEventIndex(
      source,
      visibleSourceCount,
      marker.completedAtIndex,
    );
    if (!bar) continue;
    markers.push({
      ...marker,
      time: bar.time,
      group: `indicator:${marker.name}`,
    });
  }

  for (
    let index = lowerBoundExecutionIndex(
      store.executionIntents,
      firstRelevantEventIndex,
    );
    index < store.executionIntents.length;
    index++
  ) {
    const intent = store.executionIntents[index]!;
    const fill = intent.payload;
    if (fill.index > chartCursor.value) break;
    const bar = chartBarForEventIndex(source, visibleSourceCount, fill.index);
    if (!bar) continue;
    const isBuy = fill.action === "buy";
    markers.push({
      id: `fill:${intent.eventId}`,
      time: bar.time,
      position: "atPrice",
      price: fill.price,
      shape: isBuy ? "arrowUp" : "arrowDown",
      color: fill.signalId.startsWith("stop-loss:")
        ? COLOR_THEME.ui.slow
        : isBuy
          ? COLOR_THEME.ui.up
          : COLOR_THEME.ui.down,
      label: fill.signalId.startsWith("stop-loss:") ? "SL" : isBuy ? "B" : "S",
      group: "fill",
    });
  }

  return markers;
});

function lowerBoundSignalIndex(
  signals: readonly StrategySignal[],
  eventIndex: number,
): number {
  let low = 0;
  let high = signals.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (signals[middle]!.completedAtIndex < eventIndex) low = middle + 1;
    else high = middle;
  }
  return low;
}

function lowerBoundExecutionIndex(
  intents: readonly ExecutionIntent[],
  eventIndex: number,
): number {
  let low = 0;
  let high = intents.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (intents[middle]!.payload.index < eventIndex) low = middle + 1;
    else high = middle;
  }
  return low;
}

function lowerBoundIndicatorMarkerIndex(
  markers: readonly IndicatorMarker[],
  eventIndex: number,
): number {
  let low = 0;
  let high = markers.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (markers[middle]!.completedAtIndex < eventIndex) low = middle + 1;
    else high = middle;
  }
  return low;
}

function chartBarForEventIndex(
  bars: readonly AggregatedOhlcvBar[],
  visibleCount: number,
  eventIndex: number,
): AggregatedOhlcvBar["bar"] | null {
  let low = 0;
  let high = visibleCount;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (bars[middle]!.completedAtIndex < eventIndex) low = middle + 1;
    else high = middle;
  }
  return low < visibleCount ? bars[low]!.bar : null;
}

function chartsInGroup(): ChartEngine[] {
  const instances: ChartEngine[] = [];
  if (chart.value) instances.push(chart.value);
  for (const instance of indicatorPaneCharts.values()) {
    instances.push(instance);
  }
  return instances;
}

function connectChart(instance: ChartEngine): void {
  const unsubscribe = instance.subscribe((event) => {
    if (synchronizingCharts) return;
    if (event.type !== "time:viewport" && event.type !== "time:crosshair") {
      return;
    }

    synchronizingCharts = true;
    try {
      for (const peer of chartsInGroup()) {
        if (peer === instance) continue;
        if (event.type === "time:viewport") {
          if (
            peer.viewStart === event.viewport.viewStart &&
            peer.viewEnd === event.viewport.viewEnd &&
            peer.barWidth === event.viewport.barWidth
          ) {
            continue;
          }
          peer.timeScale.setViewport(event.viewport);
        } else {
          peer.timeScale.setCrosshairIndex(event.index);
        }
      }
    } finally {
      synchronizingCharts = false;
    }
  });
  chartUnsubscribers.set(instance, unsubscribe);
}

function syncViewportFromMain(): void {
  const source = chart.value;
  if (!source) return;
  const viewport = {
    viewStart: source.viewStart,
    viewEnd: source.viewEnd,
    barWidth: source.barWidth,
  };
  const wasSynchronizing = synchronizingCharts;
  synchronizingCharts = true;
  try {
    for (const peer of chartsInGroup()) {
      if (
        peer !== source &&
        (peer.viewStart !== viewport.viewStart ||
          peer.viewEnd !== viewport.viewEnd ||
          peer.barWidth !== viewport.barWidth)
      ) {
        peer.timeScale.setViewport(viewport);
      }
    }
  } finally {
    synchronizingCharts = wasSynchronizing;
  }
}

function withChartSynchronizationPaused<T>(operation: () => T): T {
  const wasSynchronizing = synchronizingCharts;
  synchronizingCharts = true;
  try {
    const result = operation();
    for (const instance of chartsInGroup()) {
      instance.api.assertSeriesTimeAlignment();
    }
    return result;
  } finally {
    synchronizingCharts = wasSynchronizing;
    if (!wasSynchronizing) syncViewportFromMain();
  }
}

function applyChartOptions(instance: ChartEngine, title: string): void {
  const { fontFamily, fontSize } = getComputedStyle(instance.rootEl);

  instance.api.applyOptions({
    legend: title,
    showLegend: false,
    watermark: title,
    showWatermark: title.length > 0,
    watermarkAlwaysVisible: false,
    barWidth: 8,
    colors: OPEN_CHARTS_COLORS,
    fontFamily,
    fontSizeLarge: fontSize,
    fontSizeNormal: fontSize,
    fontSizeSmall: fontSize,
  });
}

function createIndicatorPaneChart(pane: IndicatorPane): void {
  const host = indicatorPaneHosts.get(pane.id);
  if (!host || indicatorPaneCharts.has(pane.id)) return;

  const instance = createChart(host);
  applyChartOptions(instance, "");
  if (!chartEnabled.value) instance.core.pauseLoop();
  indicatorPaneCharts.set(pane.id, instance);
  connectChart(instance);
}

function disposeIndicatorPaneChart(paneId: string): void {
  const instance = indicatorPaneCharts.get(paneId);
  if (!instance) return;

  for (const peer of chartsInGroup()) {
    if (peer !== instance) peer.timeScale.setCrosshairIndex(null);
  }
  chartUnsubscribers.get(instance)?.();
  chartUnsubscribers.delete(instance);
  for (const [key, seriesPaneId] of seriesPaneByKey) {
    if (seriesPaneId === paneId) registeredSeries.delete(key);
  }
  instance.api.destroy();
  indicatorPaneCharts.delete(paneId);
}

function syncIndicatorPaneCharts(): void {
  const desired = new Set(indicatorPanes.value.map(({ id }) => id));
  for (const paneId of indicatorPaneCharts.keys()) {
    if (!desired.has(paneId)) disposeIndicatorPaneChart(paneId);
  }
  for (const pane of indicatorPanes.value) createIndicatorPaneChart(pane);

  if (chart.value) syncIndicatorSeries();
}

function setIndicatorPaneHost(
  paneId: string,
  element: Element | ComponentPublicInstance | null,
): void {
  if (element instanceof HTMLElement) {
    indicatorPaneHosts.set(paneId, element);
    if (chart.value) syncIndicatorPaneCharts();
  } else {
    indicatorPaneHosts.delete(paneId);
  }
}

function scheduleChartDataUpdate(): void {
  if (!chart.value || !chartEnabled.value || chartUpdateFrame !== null) return;
  chartUpdateFrame = window.requestAnimationFrame(() => {
    chartUpdateFrame = null;
    flushChartDataUpdate();
  });
}

function flushChartDataUpdate(): void {
  if (!chart.value || !chartEnabled.value) return;
  const source = chartBars.value[props.timeframe] ?? [];
  const cursor = chartCursor.value;
  const targetSourceIndex = upperBoundCompletedAtIndex(source, cursor);
  const candidateFormingBar = getFormingBar(cursor);
  const sourceWasExtended =
    chartDataSource !== null &&
    source !== chartDataSource &&
    isAppendOnlyExtension(chartDataSource, source);
  // The Runner can finish before the final chart page has loaded. Rebuild
  // when that source arrives instead of replaying its bars frame by frame.
  const finishNeedsRebuild =
    store.finishCompleted &&
    (!lastRenderedFinishCompleted || source !== chartDataSource);
  const rebuild =
    (chartDataSource !== source && !sourceWasExtended) ||
    cursor < lastRenderedCursor ||
    lastRenderedCursor === Number.NEGATIVE_INFINITY ||
    finishNeedsRebuild;

  if (rebuild) {
    const completedFormingIndex = completedFormingBarIndex(
      source,
      targetSourceIndex,
      candidateFormingBar,
    );
    // On the final dataset cursor Master already flushes the current bucket.
    // Prefer that canonical bar rather than overlaying it as still forming.
    formingBar = completedFormingIndex >= 0 ? null : candidateFormingBar;
    // Indicator values are emitted when a higher-timeframe bar closes. Mask
    // any already-loaded value for the in-progress bar to avoid leaking it
    // while the display cursor is still inside that bucket.
    formingBarTime = formingBar?.time ?? null;
    nextSourceIndex = upperBoundCompletedAtIndex(source, cursor);
    windowBars = source
      .slice(
        Math.max(0, nextSourceIndex - MAX_RETAINED_CHART_BARS),
        nextSourceIndex,
      )
      .map(({ bar }) => bar);
    withChartSynchronizationPaused(() => {
      for (const series of registeredSeries.values()) {
        setSeriesData(series);
      }
    });
    renderedFormingBarTime = formingBarTime;
  } else {
    const maxBarsPerFrame = Math.max(
      1,
      Math.floor(
        MAX_SERIES_UPDATES_PER_FRAME /
          Math.max(1, registeredSeries.size),
      ),
    );
    const endSourceIndex = Math.min(
      targetSourceIndex,
      nextSourceIndex + maxBarsPerFrame,
    );
    const completedFormingIndex = completedFormingBarIndex(
      source,
      targetSourceIndex,
      candidateFormingBar,
    );
    const formingBarIsClosed =
      completedFormingIndex >= 0 && completedFormingIndex < endSourceIndex;
    formingBar = formingBarIsClosed ? null : candidateFormingBar;
    formingBarTime = formingBar?.time ?? null;
    const additions = source
      .slice(nextSourceIndex, endSourceIndex)
      .map(({ bar }) => bar);
    nextSourceIndex = endSourceIndex;
    if (additions.length > 0) {
      windowBars = [...windowBars, ...additions].slice(
        -MAX_RETAINED_CHART_BARS,
      );
      withChartSynchronizationPaused(() => {
        for (const series of registeredSeries.values()) {
          series.appendMany(additions, {
            maxDataPoints: MAX_RETAINED_CHART_BARS,
            followLatest: props.followLatest,
          });
        }
      });
    }
    if (nextSourceIndex < targetSourceIndex) scheduleChartDataUpdate();
    else updateFormingSeries();
  }

  chartDataSource = source;
  lastRenderedCursor = cursor;
  lastRenderedFinishCompleted = store.finishCompleted;
}

function getFormingBar(cursor: number): OhlcvBar | null {
  if (props.previewMode || props.timeframe === "1m") return null;

  return formingCandleTracker.at(
    store.ohlcv,
    cursor,
    props.timeframe,
  );
}

function completedFormingBarIndex(
  bars: readonly AggregatedOhlcvBar[],
  visibleCount: number,
  forming: OhlcvBar | null,
): number {
  if (!forming || visibleCount === 0) return -1;
  const latestVisibleIndex = visibleCount - 1;
  return bars[latestVisibleIndex]?.bar.time === forming.time
    ? latestVisibleIndex
    : -1;
}

function setSeriesData(series: AnyChartSeries): void {
  series.setData(windowBars);
  if (formingBar) {
    series.upsert(formingBar, {
      maxDataPoints: MAX_RETAINED_CHART_BARS,
      followLatest: props.followLatest,
    });
  }
}

function updateFormingSeries(): void {
  if (!formingBar) {
    renderedFormingBarTime = null;
    return;
  }

  const newBucket = renderedFormingBarTime !== formingBar.time;
  withChartSynchronizationPaused(() => {
    for (const [key, series] of registeredSeries) {
      // All series share the same time axis. Add the forming timestamp to
      // indicator series once (as a null point), but only revise OHLC values
      // on subsequent source ticks.
      if (newBucket || key === `ohlc-${props.timeframe}`) {
        series.upsert(formingBar!, {
          maxDataPoints: MAX_RETAINED_CHART_BARS,
          followLatest: props.followLatest,
        });
      }
    }
  });
  renderedFormingBarTime = formingBar.time;
}

function upperBoundCompletedAtIndex(
  bars: readonly AggregatedOhlcvBar[],
  cursor: number,
): number {
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (bars[middle]!.completedAtIndex <= cursor) low = middle + 1;
    else high = middle;
  }
  return low;
}

function isAppendOnlyExtension(
  previous: readonly AggregatedOhlcvBar[],
  next: readonly AggregatedOhlcvBar[],
): boolean {
  if (next.length < previous.length) return false;
  if (previous.length === 0) return true;
  return (
    next[0] === previous[0] &&
    next[previous.length - 1] === previous[previous.length - 1]
  );
}

function refreshIndicatorValues(): void {
  const source = chartBars.value[props.timeframe] ?? [];
  const barsChanged = indicatorBarSource !== source;
  let barsWereReset = false;
  if (barsChanged) {
    const sourceWasExtended =
      indicatorBarSource !== null &&
      isAppendOnlyExtension(indicatorBarSource, source);
    const firstNewBar = sourceWasExtended ? indexedIndicatorBarCount : 0;
    if (!sourceWasExtended) {
      timeByCompletedIndex.clear();
      indexedIndicatorBarCount = 0;
      barsWereReset = true;
    }
    for (let index = firstNewBar; index < source.length; index++) {
      const { completedAtIndex, bar } = source[index]!;
      timeByCompletedIndex.set(completedAtIndex, bar.time);
    }
    indexedIndicatorBarCount = source.length;
    indicatorBarSource = source;
  }

  const points = props.previewMode
    ? (props.indicatorPreview?.points ?? [])
    : store.indicatorPoints;
  const canAppend =
    !barsWereReset &&
    points === indexedIndicatorPoints &&
    points.length >= indexedIndicatorPointCount;
  const firstNewPoint = canAppend ? indexedIndicatorPointCount : 0;
  if (!canAppend) {
    for (const values of indicatorValuesBySeries.values()) values.clear();
  }

  for (let index = firstNewPoint; index < points.length; index++) {
    const point = points[index]!;
    if (point.timeframe !== props.timeframe) continue;
    const time = timeByCompletedIndex.get(point.completedAtIndex);
    if (time === undefined) continue;

    const key = seriesKey(point.name, point.timeframe);
    let values = indicatorValuesBySeries.get(key);
    if (!values) {
      values = new Map();
      indicatorValuesBySeries.set(key, values);
    }
    values.set(time, point.value);
  }

  indexedIndicatorPoints = points;
  indexedIndicatorPointCount = points.length;
}

function indicatorDescriptorsForTimeframe(): Map<
  string,
  { name: string; timeframe: string; visual: IndicatorVisual | undefined }
> {
  const descriptors = new Map<
    string,
    { name: string; timeframe: string; visual: IndicatorVisual | undefined }
  >();
  // Source of truth is visuals config (small) rather than the full point history.
  const visuals = props.previewMode
    ? (props.indicatorPreview?.indicators ?? []).flatMap((entry) =>
        entry.visual === undefined
          ? []
          : [{ ...entry, visual: entry.visual }],
      )
    : store.indicatorVisuals;
  for (const entry of visuals) {
    if (entry.timeframe !== props.timeframe) continue;
    descriptors.set(seriesKey(entry.name, entry.timeframe), {
      name: entry.name,
      timeframe: entry.timeframe,
      visual: entry.visual,
    });
  }
  // Fallback for points that have no visual config yet.
  const pointKeys = props.previewMode
    ? (props.indicatorPreview?.points ?? []).map(
        (point) => `${point.name}\0${point.timeframe}`,
      )
    : store.indicatorPointKeys;
  for (const key of pointKeys) {
    const separator = key.indexOf("\0");
    if (separator < 0) continue;
    const name = key.slice(0, separator);
    const timeframe = key.slice(separator + 1);
    if (timeframe !== props.timeframe) continue;
    const seriesId = seriesKey(name, timeframe);
    if (descriptors.has(seriesId)) continue;
    descriptors.set(seriesId, { name, timeframe, visual: undefined });
  }
  return descriptors;
}

function syncIndicatorSeries(): void {
  if (!chart.value) return;
  const descriptors = indicatorDescriptorsForTimeframe();

  for (const [key, previousPaneId] of [...seriesPaneByKey]) {
    const descriptor = descriptors.get(key);
    const nextPaneId = descriptor?.visual?.paneId ?? "price";
    const paneChanged = descriptor !== undefined && previousPaneId !== nextPaneId;
    const visualChanged =
      descriptor !== undefined &&
      (!seriesVisualByKey.has(key) ||
        seriesVisualByKey.get(key) !== descriptor.visual);
    if (descriptor && !paneChanged && !visualChanged) continue;

    registeredSeries.get(key)?.destroy();
    registeredSeries.delete(key);
    seriesPaneByKey.delete(key);
    seriesVisualByKey.delete(key);
    if (!descriptor) indicatorValuesBySeries.delete(key);
  }

  for (const [key, descriptor] of descriptors) {
    seriesPaneByKey.set(key, descriptor.visual?.paneId ?? "price");
    seriesVisualByKey.set(key, descriptor.visual);
  }

  withChartSynchronizationPaused(() => {
    for (const [key, descriptor] of descriptors) {
      if (registeredSeries.has(key)) continue;
      const paneId = descriptor.visual?.paneId ?? "price";
      const targetChart =
        isMainChartPane(paneId)
          ? chart.value
          : indicatorPaneCharts.get(paneId);
      if (!targetChart) continue;
      const definition = createIndicatorSeries(
        descriptor.name,
        descriptor.timeframe,
        descriptor.visual,
        getIndicatorValues(descriptor.name, descriptor.timeframe),
        (name) => getIndicatorValues(name, descriptor.timeframe),
      );
      const series = targetChart.api.addSeries(definition);
      registeredSeries.set(key, series);
      setSeriesData(series);
    }
  });
}

function getIndicatorValues(
  name: string,
  timeframe: string,
): Map<number, number | null> {
  const key = seriesKey(name, timeframe);
  let values = indicatorValuesBySeries.get(key);
  if (!values) {
    values = new Map();
    indicatorValuesBySeries.set(key, values);
  }
  return values;
}

function seriesKey(name: string, timeframe: string): string {
  const encode = (value: string) =>
    Array.from(value, (character) =>
      character.codePointAt(0)!.toString(16),
    ).join("_");

  return `user-${encode(name)}-${encode(timeframe)}`;
}

function colorFor(value: string): string {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length]!;
}

function createIndicatorSeries(
  name: string,
  timeframe: string,
  visual: IndicatorVisual | undefined,
  valueByTime: ReadonlyMap<number, number | null>,
  getValuesByName: (
    name: string,
  ) => ReadonlyMap<number, number | null>,
): AnySeriesDefinition {
  const color = visual?.color ?? colorFor(name);
  const kind = visual?.kind ?? "line";
  const label = `${name} · ${timeframe}`;
  const series: SeriesDefinition<
    OhlcvBar,
    IndicatorPoint,
    IndicatorParams,
    IndicatorTooltip
  > = {
    id: seriesKey(name, timeframe),
    label,
    color,
    layer: visual?.layer ?? "foreground",
    priceTagColor: visual?.priceTagColor ?? color,
    params: { lineWidth: visual?.lineWidth ?? 2 },
    compute(data): IndicatorPoint[] {
      return data.map(({ time }) => ({
        time,
        value:
          time === formingBarTime
            ? null
            : (valueByTime.get(time) ?? null),
      }));
    },
    updateIncremental(
      data,
      values,
      isNewBar,
    ): void {
      const bar = data[data.length - 1];
      if (!bar) return;
      const point = {
        time: bar.time,
        value:
          bar.time === formingBarTime
            ? null
            : (valueByTime.get(bar.time) ?? null),
      };
      if (isNewBar || values.length === 0) values.push(point);
      else values[values.length - 1] = point;
    },
    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      _data: readonly OhlcvBar[],
      values: readonly IndicatorPoint[],
      params: IndicatorParams,
      priceMin: number,
      priceMax: number,
    ): void {
      const start = Math.max(0, engine.viewStart);
      const end = Math.min(engine.viewEnd, values.length);
      if (end <= start) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = params.lineWidth;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      const baseValue = visual?.baseValue ?? 0;

      if (kind === "bars") {
        const width = Math.max(1, engine.barWidth * 0.8);
        const baselineY = engine.utils.yOf(baseValue, pane, priceMin, priceMax);
        for (let index = start; index < end; index++) {
          const point = values[index];
          if (!point || point.value === null || !Number.isFinite(point.value)) {
            continue;
          }
          const x = engine.utils.xOf(index);
          const y = engine.utils.yOf(point.value, pane, priceMin, priceMax);
          ctx.fillStyle =
            point.value < baseValue
              ? (visual?.negativeColor ?? color)
              : color;
          ctx.fillRect(
            x - width / 2,
            Math.min(y, baselineY),
            width,
            Math.max(1, Math.abs(baselineY - y)),
          );
        }
        ctx.restore();
        return;
      }

      if (kind === "area") {
        const referenceValues = visual?.fillBetween
          ? getValuesByName(visual.fillBetween)
          : null;
        const fillOpacity = visual?.fillOpacity ?? 0.2;
        const baselineY = engine.utils.yOf(baseValue, pane, priceMin, priceMax);
        const segment: Array<{
          x: number;
          y: number;
          referenceY: number | null;
        }> = [];
        const drawSegment = () => {
          if (segment.length === 0) return;
          const first = segment[0]!;
          const last = segment[segment.length - 1]!;

          ctx.beginPath();
          ctx.moveTo(first.x, first.y);
          for (let index = 1; index < segment.length; index++) {
            const point = segment[index]!;
            ctx.lineTo(point.x, point.y);
          }
          if (referenceValues) {
            for (let index = segment.length - 1; index >= 0; index--) {
              const point = segment[index]!;
              ctx.lineTo(point.x, point.referenceY!);
            }
          } else {
            ctx.lineTo(last.x, baselineY);
            ctx.lineTo(first.x, baselineY);
          }
          ctx.closePath();
          ctx.globalAlpha = fillOpacity;
          ctx.fillStyle = color;
          ctx.fill();

          // Keep the indicator boundary crisp without outlining the filled
          // baseline/reference edge.
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.moveTo(first.x, first.y);
          for (let index = 1; index < segment.length; index++) {
            const point = segment[index]!;
            ctx.lineTo(point.x, point.y);
          }
          ctx.stroke();
          segment.length = 0;
        };

        for (let index = start; index < end; index++) {
          const point = values[index];
          const referenceValue = referenceValues?.get(point?.time ?? -1);
          if (
            !point ||
            point.value === null ||
            !Number.isFinite(point.value) ||
            (referenceValues !== null &&
              (referenceValue === null ||
                referenceValue === undefined ||
                !Number.isFinite(referenceValue)))
          ) {
            drawSegment();
            continue;
          }
          segment.push({
            x: engine.utils.xOf(index),
            y: engine.utils.yOf(point.value, pane, priceMin, priceMax),
            referenceY:
              referenceValues === null
                ? null
                : engine.utils.yOf(
                    referenceValue!,
                    pane,
                    priceMin,
                    priceMax,
                  ),
          });
        }
        drawSegment();
        ctx.restore();
        return;
      }

      ctx.beginPath();
      let started = false;
      let previousY = 0;
      for (let index = start; index < end; index++) {
        const point = values[index];
        if (!point || point.value === null) {
          started = false;
          continue;
        }
        const x = Math.round(engine.utils.xOf(index)) + 0.5;
        const y = engine.utils.yOf(point.value, pane, priceMin, priceMax);
        if (kind === "dots") {
          const radius = Math.max(2, params.lineWidth + 1);
          ctx.moveTo(x + radius, y);
          ctx.arc(x, y, radius, 0, Math.PI * 2);
          continue;
        }
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else if (kind === "step") {
          ctx.lineTo(x, previousY);
          ctx.lineTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
        previousY = y;
      }
      if (kind === "dots") ctx.fill();
      else ctx.stroke();
      ctx.restore();
    },
    tooltipRow(values, index): IndicatorTooltip | null {
      const point = values[index];
      if (!point || point.value === null) return null;
      return { label, value: point.value.toFixed(4), color };
    },
    priceTags(
      _data: readonly OhlcvBar[],
      values: readonly IndicatorPoint[],
    ): readonly PriceTag[] {
      for (let index = values.length - 1; index >= 0; index--) {
        const value = values[index]?.value;
        if (value !== null && value !== undefined) {
          return [
            {
              value,
              color: visual?.priceTagColor ?? color,
              label,
            },
          ];
        }
      }
      return [];
    },
    valueRange(
      _data: readonly OhlcvBar[],
      values: readonly IndicatorPoint[],
      start: number,
      end: number,
    ) {
      let lo = Infinity;
      let hi = -Infinity;
      const from = Math.max(0, Math.min(start, values.length));
      const to = Math.max(from, Math.min(end, values.length));
      for (let index = from; index < to; index++) {
        const value = values[index]?.value;
        if (typeof value !== "number" || !Number.isFinite(value)) continue;
        lo = Math.min(lo, value);
        hi = Math.max(hi, value);
      }
      if (lo === Infinity) return null;
      if (
        kind === "bars" ||
        (kind === "area" && visual?.fillBetween === undefined)
      ) {
        lo = Math.min(lo, visual?.baseValue ?? 0);
        hi = Math.max(hi, visual?.baseValue ?? 0);
      }
      return { lo, hi };
    },
    legend(_data, values, index): readonly IndicatorTooltip[] {
      const point = values[index];
      if (!point || point.value === null) return [];
      return [{ label, value: point.value.toFixed(4), color }];
    },
  };
  return series as AnySeriesDefinition;
}

onMounted(() => {
  if (!chartEl.value) return;
  const instance = createChart(chartEl.value);
  applyChartOptions(instance, chartTitle.value);
  const ohlc = createChartSeries().find(({ id }) =>
    id.startsWith("ohlc-"),
  )?.definition;
  if (ohlc) {
    const definition = {
      ...ohlc,
      id: `ohlc-${props.timeframe}`,
      label: "OHLC",
      priceTagColor: COLOR_THEME.ui.fast,
      params: {
        ...((ohlc.params ?? {}) as Record<string, unknown>),
        bullColor: COLOR_THEME.ui.up,
        bearColor: COLOR_THEME.ui.down,
      },
    } as AnySeriesDefinition;
    registeredSeries.set(
      definition.id,
      instance.api.addSeries(definition),
    );
  }
  chart.value = instance;
  connectChart(instance);
  instance.api.setMarkers(chartMarkers.value);
  syncIndicatorPaneCharts();
  refreshIndicatorValues();
  scheduleChartDataUpdate();
});

watch(
  indicatorPanes,
  () => {
    void nextTick(() => syncIndicatorPaneCharts());
  },
  { flush: "post" },
);

watch(
  [() => chartBars.value, () => store.indicatorPointsVersion],
  () => {
    if (!chartEnabled.value) return;
    // Incremental hot path: no full scan of indicator history.
    refreshIndicatorValues();
    scheduleChartDataUpdate();
  },
);

watch(
  () => store.indicatorVisuals,
  () => {
    if (!chartEnabled.value) return;
    // Structure/config changed: (re)sync series, then refresh values.
    syncIndicatorPaneCharts();
    refreshIndicatorValues();
    scheduleChartDataUpdate();
  },
);

watch(
  () => store.indicatorPointKeys,
  () => {
    if (!chartEnabled.value) return;
    // New indicator key appeared: sync series without scanning point history.
    syncIndicatorSeries();
  },
);

watch(
  [() => props.previewMode, () => props.indicatorPreview],
  () => {
    if (!chartEnabled.value) return;
    syncIndicatorPaneCharts();
    refreshIndicatorValues();
    scheduleChartDataUpdate();
    chart.value?.api.setMarkers(chartMarkers.value);
  },
  { flush: "post" },
);

watch(
  [() => chartCursor.value, () => store.finishCompleted],
  () => {
    if (!chartEnabled.value) return;
    scheduleChartDataUpdate();
  },
);

watch(chartEnabled, (enabled) => {
  const instances = chartsInGroup();
  if (instances.length === 0) return;
  if (!enabled) {
    if (chartUpdateFrame !== null) {
      window.cancelAnimationFrame(chartUpdateFrame);
      chartUpdateFrame = null;
    }
    for (const instance of instances) instance.core.pauseLoop();
    return;
  }

  void nextTick(() => {
    if (!chartEnabled.value) return;
    syncIndicatorPaneCharts();
    refreshIndicatorValues();
    scheduleChartDataUpdate();
    for (const instance of chartsInGroup()) {
      instance.core.resize();
      instance.core.startLoop();
    }
  });
});

watch(
  [() => chartCursor.value, () => chartTitle.value],
  () => {
    chart.value?.api.applyOptions({
      legend: chartTitle.value,
      watermark: chartTitle.value,
      showWatermark: chartTitle.value.length > 0,
    });
  },
);

watch(
  chartMarkers,
  (markers) => {
    chart.value?.api.setMarkers(markers);
  },
  { flush: "post" },
);

onBeforeUnmount(() => {
  if (chartUpdateFrame !== null) {
    window.cancelAnimationFrame(chartUpdateFrame);
    chartUpdateFrame = null;
  }
  for (const unsubscribe of chartUnsubscribers.values()) unsubscribe();
  chartUnsubscribers.clear();
  for (const instance of chartsInGroup()) instance.api.destroy();
  indicatorPaneCharts.clear();
  indicatorPaneHosts.clear();
  chart.value = null;
  registeredSeries.clear();
  seriesPaneByKey.clear();
  seriesVisualByKey.clear();
  indicatorValuesBySeries.clear();
  timeByCompletedIndex.clear();
  indexedIndicatorPoints = [];
  indexedIndicatorPointCount = 0;
  indicatorBarSource = null;
  indexedIndicatorBarCount = 0;
  windowBars = [];
  chartDataSource = null;
  lastRenderedCursor = Number.NEGATIVE_INFINITY;
  nextSourceIndex = 0;
  formingCandleTracker.reset();
  formingBar = null;
  formingBarTime = null;
  renderedFormingBarTime = null;
});
</script>

<template>
  <UCard
    class="timeframe-chart-card"
    :class="{ 'timeframe-chart-card--preview': previewMode }"
    variant="subtle"
    :ui="{
      root: 'h-full min-h-[220px] overflow-hidden',
      header: 'chart-card-header',
      body: 'chart-card-body',
    }"
  >
    <template #header>
      <div class="chart-heading">
        <UBadge
          color="primary"
          variant="subtle"
          size="xs"
          class="font-semibold"
        >
          {{ timeframe }}
        </UBadge>
        <template v-if="previewMode">
          <UBadge color="warning" variant="subtle" size="xs">
            Preview
          </UBadge>
        </template>
        <template v-else>
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-grip-vertical"
            square
            class="chart-grid-drag-handle"
            :aria-label="`Drag or use arrow keys to reorder ${timeframe} chart`"
            aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
            :title="`Drag to reorder ${timeframe} chart`"
            @keydown="handleDragHandleKeydown"
          />
          <USeparator
            orientation="vertical"
            decorative
            class="h-4"
          />
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-italic"
            square
            :aria-label="`Indicators for ${timeframe} chart`"
            :title="`Indicators for ${timeframe} chart`"
            @click="emit('indicators')"
          />
          <USwitch
            v-model="chartEnabled"
            size="xs"
            color="neutral"
            :aria-label="`Render ${timeframe} chart`"
            class="chart-visibility-switch"
          />
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            square
            :disabled="removeDisabled"
            :aria-label="`Remove ${timeframe} timeframe`"
            :title="`Remove ${timeframe} timeframe`"
            class="chart-remove-button"
            @click="emit('remove', timeframe)"
          />
        </template>
      </div>
    </template>
    <div v-show="chartEnabled" class="chart-pane-stack">
      <div
        ref="chartEl"
        class="backtest-chart backtest-chart-main"
        :class="{
          'backtest-chart--time-axis-visible': indicatorPanes.length === 0,
          'backtest-chart--scrollbar-visible': indicatorPanes.length === 0,
        }"
      ></div>
      <section
        v-for="(pane, index) in indicatorPanes"
        :key="pane.id"
        class="indicator-pane"
        :aria-label="`${pane.label} indicator pane`"
      >
        <div
          :ref="(element) => setIndicatorPaneHost(pane.id, element)"
          class="backtest-chart indicator-pane-chart"
          :class="{
            'backtest-chart--time-axis-visible':
              index === indicatorPanes.length - 1,
            'backtest-chart--scrollbar-visible':
              index === indicatorPanes.length - 1,
          }"
        ></div>
      </section>
    </div>
  </UCard>
</template>

<style scoped>
.chart-pane-stack {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
}

.backtest-chart-main {
  flex: 1 0 220px;
  min-height: 180px;
}

.timeframe-chart-card--preview .backtest-chart-main {
  flex: 1 0 320px;
  min-height: 280px;
}

.indicator-pane {
  display: flex;
  flex: 0 0 180px;
  flex-direction: column;
  min-width: 0;
  min-height: 108px;
  border-top: 1px solid var(--theme-chart-pane-border);
}

.indicator-pane-chart {
  flex: 1 1 auto;
  min-height: 0;
}

.timeframe-chart-card {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 220px;
  overflow: hidden;
  border: 1px solid var(--theme-border-strong);
  border-radius: 12px;
  box-shadow: 0 40px 120px -50px var(--theme-shadow);
}

:deep([data-slot="header"]) {
  flex: 0 0 auto;
}

:deep(.chart-card-header) {
  min-height: 0;
  /* The 1px block inset aligns the embedded chart header; inline inset is tokenized. */
  padding: 1px 10px;
}

:deep(.chart-card-body) {
  display: flex;
  flex: 1 1 0%;
  min-width: 0;
  min-height: 0;
  height: auto;
  overflow: hidden;
  padding: 0;
}

.backtest-chart {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  min-height: 0;
}

.chart-heading {
  display: flex;
  align-items: center;
  width: 100%;
  gap: var(--space-4);
  color: var(--color-text);
  font-size: var(--text-small);
}

.chart-grid-drag-handle {
  flex: 0 0 auto;
  cursor: grab;
  touch-action: none;
}

.chart-grid-drag-handle:active {
  cursor: grabbing;
}

.chart-visibility-switch {
  flex: 0 0 auto;
  margin-inline-start: auto;
}

.chart-remove-button {
  flex: 0 0 auto;
}

</style>
