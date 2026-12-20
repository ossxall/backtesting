import type { OhlcvBar } from "../indicators/series/types.js";

const TIMEFRAME_PATTERN = /^([1-9]\d*)(s|m|h|d)$/;
const SECONDS_PER_UNIT: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3_600,
  d: 86_400,
};

/**
 * Converts a chart timeframe label into seconds.
 *
 * Chart timestamps are Unix seconds, independent of the source-bar
 * granularity. This lets the forming-bar calculation work for 1m or 1s
 * source data without assuming how many source bars belong to a timeframe.
 */
export function timeframeDurationSeconds(timeframe: string): number | null {
  const match = TIMEFRAME_PATTERN.exec(timeframe);
  if (!match) return null;

  const count = Number(match[1]);
  const unitSeconds = SECONDS_PER_UNIT[match[2]!];
  if (unitSeconds === undefined) return null;
  const duration = count * unitSeconds;
  return Number.isSafeInteger(duration) && duration > 0 ? duration : null;
}

/**
 * Incrementally builds the OHLCV bar for the bucket containing a display
 * cursor. Only source bars at or before that cursor are included. Source bars
 * are treated as immutable; corrections should be provided in a new array.
 */
export class FormingCandleTracker {
  #source: readonly OhlcvBar[] | null = null;
  #sourceLength = 0;
  #lastSourceBar: OhlcvBar | null = null;
  #currentSourceBars: Array<{ index: number; bar: OhlcvBar }> = [];
  #lastIndex = -1;
  #durationSeconds = 0;
  #bucketStart: number | null = null;
  #current: OhlcvBar | null = null;

  at(
    source: readonly OhlcvBar[],
    cursor: number,
    timeframe: string,
  ): OhlcvBar | null {
    const durationSeconds = timeframeDurationSeconds(timeframe);
    const cursorBar = source[cursor];
    if (
      durationSeconds === null ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      cursorBar === undefined ||
      !Number.isFinite(cursorBar.time)
    ) {
      return null;
    }

    const bucketStart =
      Math.floor(cursorBar.time / durationSeconds) * durationSeconds;
    const canContinue =
      this.#hasSameSourcePrefix(source) &&
      durationSeconds === this.#durationSeconds &&
      cursor >= this.#lastIndex &&
      bucketStart === this.#bucketStart &&
      this.#current !== null;

    let current = canContinue ? { ...this.#current! } : null;
    const currentSourceBars = canContinue ? this.#currentSourceBars : [];
    const firstIndex = canContinue
      ? this.#lastIndex + 1
      : lowerBoundTime(source, bucketStart);

    for (let index = firstIndex; index <= cursor; index++) {
      const bar = source[index];
      if (!bar || bar.time < bucketStart) continue;

      currentSourceBars.push({ index, bar: { ...bar } });
      if (current === null) {
        current = {
          time: bucketStart,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        };
        continue;
      }

      current.high = Math.max(current.high, bar.high);
      current.low = Math.min(current.low, bar.low);
      current.close = bar.close;
      current.volume += bar.volume;
    }

    if (current === null) return null;

    this.#source = source;
    this.#sourceLength = source.length;
    this.#lastSourceBar = source.at(-1) ?? null;
    this.#currentSourceBars = currentSourceBars;
    this.#lastIndex = cursor;
    this.#durationSeconds = durationSeconds;
    this.#bucketStart = bucketStart;
    this.#current = current;

    // Return a copy so chart-series mutation cannot alter the accumulator.
    return { ...current };
  }

  reset(): void {
    this.#source = null;
    this.#sourceLength = 0;
    this.#lastSourceBar = null;
    this.#currentSourceBars = [];
    this.#lastIndex = -1;
    this.#durationSeconds = 0;
    this.#bucketStart = null;
    this.#current = null;
  }

  #hasSameSourcePrefix(source: readonly OhlcvBar[]): boolean {
    if (source === this.#source && source.length === this.#sourceLength) {
      return true;
    }
    if (
      this.#sourceLength === 0 ||
      source.length <= this.#sourceLength ||
      this.#lastSourceBar === null
    ) {
      return false;
    }

    if (source[this.#sourceLength - 1] !== this.#lastSourceBar) return false;

    // The accumulator only depends on source bars in its active bucket.
    // Validate those bars when a new page/array arrives, without rescanning
    // the entire loaded history.
    return this.#currentSourceBars.every(({ index, bar }) =>
      sameBarValues(source[index], bar),
    );
  }
}

function sameBarValues(
  left: OhlcvBar | undefined,
  right: OhlcvBar,
): boolean {
  return (
    left !== undefined &&
    left.time === right.time &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume
  );
}

function lowerBoundTime(bars: readonly OhlcvBar[], time: number): number {
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (bars[middle]!.time < time) low = middle + 1;
    else high = middle;
  }
  return low;
}
