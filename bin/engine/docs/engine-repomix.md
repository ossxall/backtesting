This file is a merged representation of a subset of the codebase, containing files not matching ignore patterns, combined into a single document by Repomix.

# File Summary

## Purpose
This file contains a packed representation of a subset of the repository's contents that is considered the most important context.
It is designed to be easily consumable by AI systems for analysis, code review,
or other automated processes.

## File Format
The content is organized as follows:
1. This summary section
2. Repository information
3. Directory structure
4. Repository files (if enabled)
5. Multiple file entries, each consisting of:
  a. A header with the file path (## File: path/to/file)
  b. The full contents of the file in a code block

## Usage Guidelines
- This file should be treated as read-only. Any changes should be made to the
  original repository files, not this packed version.
- When processing this file, use the file path to distinguish
  between different files in the repository.
- Be aware that this file may contain sensitive information. Handle it with
  the same level of security as you would the original repository.

## Notes
- Some files may have been excluded based on .gitignore rules and Repomix's configuration
- Binary files are not included in this packed representation. Please refer to the Repository Structure section for a complete list of file paths, including binary files
- Files matching these patterns are excluded: workspace/**, node_modules/**, dist/**, docs/engine-repomix.md
- Files matching patterns in .gitignore are excluded
- Files matching default ignore patterns are excluded
- Files are sorted by Git change count (files with more changes are at the bottom)

# Directory Structure
````
src/
  aggregator/
    aggregator.test.ts
    aggregator.ts
    candle-aggregator.test.ts
    candle-aggregator.ts
    forming-candle.test.ts
    forming-candle.ts
  consumer/
    jetstream-consumer.ts
  events/
    cursor-event.test.ts
    cursor-event.ts
  executor/
    executor.test.ts
    executor.ts
  indicators/
    series/
      ohlcSeries.ts
      open-charts.d.ts
      types.ts
    catalog.test.ts
    catalog.ts
    indicators.ts
  pipeline/
    on-event.test.ts
    on-event.ts
  portfolio/
    portfolio.ts
  publisher/
    engine-result-publisher.ts
  state/
    engine-state.ts
  strategy/
    strategy.ts
  utils/
    sleep.ts
    to-ohlcv-bar.ts
  workspace/
    contracts.ts
    indicator-preview.test.ts
    indicator-preview.ts
    openapi.json
    runtime.test.ts
    runtime.ts
    sandbox-launcher.ts
    server.api.test.ts
    server.test.ts
    server.ts
    strategy-flow.test.ts
    strategy-flow.ts
    validator-client.test.ts
    validator-client.ts
    validator-worker.ts
  index.ts
.gitignore
Dockerfile.user-code-validator
LICENSE
package.json
README.md
run-engine.sh
tsconfig.json
````

# Files

## File: src/aggregator/aggregator.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import { Aggregator } from "./aggregator.js";
import {
  CandleAggregator,
  parseTimeframes,
  type Candle,
} from "./candle-aggregator.js";

const candle: Candle = {
  timestamp: 0,
  open: 10,
  high: 12,
  low: 8,
  close: 10,
  volume: 1,
};

test("cursor updates continue from the restored state", () => {
  const processor = new Aggregator();

  const seeded = CandleAggregator.restore(processor.getOldState());
  seeded.update(candle, 0);
  processor.applyOldState(seeded.snapshot());

  const completedBars = processor.updateCursor({
    index: 1,
    candle: { ...candle, timestamp: 60_000, close: 11 },
    size: 10,
  });

  assert.deepEqual(completedBars, []);
  assert.equal(processor.getOldState().lastIndex, 1);
  assert.equal(processor.getOldState().lastTimestamp, 60_000);
});

test("restoring rejects snapshots with a different timeframe configuration", () => {
  const processor = new Aggregator();
  const snapshot = new CandleAggregator(
    parseTimeframes("120000"),
  ).snapshot();

  assert.throws(
    () => processor.applyOldState(snapshot),
    /different timeframe configuration/,
  );
});

test("replay pages share state and flush only at the end of the dataset", () => {
  const processor = new Aggregator();
  const first = processor.getOldState();
  const smallestTimeframeMs = first.timeframes[0]!.minutes * 60_000;

  assert.deepEqual(
    processor.updateReplayPage([{ index: 0, candle }], 1, 2),
    [],
  );

  const completedBars = processor.updateReplayPage(
    [
      {
        index: 1,
        candle: { ...candle, timestamp: smallestTimeframeMs },
      },
    ],
    1,
    2,
  );

  assert.equal(completedBars.length, first.timeframes.length + 1);
  assert.equal(processor.getOldState().lastIndex, 1);
  assert.equal(processor.getOldState().flushed, true);
});
````

## File: src/aggregator/aggregator.ts
````typescript
import {
  CandleAggregator,
  type AggregatorSnapshot,
  type Candle,
  type CompletedBar,
  type Timeframe,
} from "./candle-aggregator.js";
import type { CursorState } from "../events/cursor-event.js";

type IndexedCandle = { index: number; candle: Candle };

/**
 * Stateful adapter for cursor advances and replay pages.
 * The current state is restored with applyOldState and persisted with
 * getOldState.
 */
export class Aggregator {
  private readonly timeframes: readonly Timeframe[];
  private aggregator: CandleAggregator;

  constructor(timeframesMs?: readonly number[]) {
    this.aggregator =
      timeframesMs === undefined
        ? CandleAggregator.fromEnvironment()
        : new CandleAggregator(timeframesMs);
    this.timeframes = this.aggregator.timeframes;
  }

  applyOldState(state: AggregatorSnapshot | null | undefined): void {
    if (state === null || state === undefined) {
      this.aggregator = this.createEmptyAggregator();
      return;
    }

    const restored = CandleAggregator.restore(state);
    this.assertCompatibleTimeframes(restored.timeframes);
    this.aggregator = restored;
  }

  getOldState(): AggregatorSnapshot {
    return this.aggregator.snapshot();
  }

  updateCursor(
    state: Pick<CursorState, "index" | "candle" | "size">,
  ): CompletedBar[] {
    const { index, candle, size } = state;
    const candles =
      index === null || candle === null ? [] : [{ index, candle }];
    const flushAtIndex =
      index !== null && index === size - 1 ? index : undefined;

    return this.process(candles, flushAtIndex);
  }

  updateBatch(
    candles: IndexedCandle[],
    targetIndex: number,
    datasetSize: number,
  ): CompletedBar[] {
    if (
      candles.length === 0 ||
      candles[candles.length - 1]?.index !== targetIndex
    ) {
      throw new Error("Cursor batch must end at the target index");
    }
    const flushAtIndex =
      targetIndex === datasetSize - 1 ? targetIndex : undefined;
    return this.process(candles, flushAtIndex);
  }

  updateReplayPage(
    candles: IndexedCandle[],
    targetIndex: number,
    datasetSize: number,
  ): CompletedBar[] {
    const lastIndex = candles[candles.length - 1]?.index;
    const flushAtIndex =
      lastIndex === targetIndex && lastIndex === datasetSize - 1
        ? lastIndex
        : undefined;

    return this.process(candles, flushAtIndex);
  }

  private process(
    candles: IndexedCandle[],
    flushAtIndex?: number,
  ): CompletedBar[] {
    const completedBars: CompletedBar[] = [];

    for (const { candle, index } of candles) {
      completedBars.push(...this.aggregator.update(candle, index));
    }

    if (flushAtIndex !== undefined) {
      completedBars.push(...this.aggregator.flush(flushAtIndex));
    }

    return completedBars;
  }

  private createEmptyAggregator(): CandleAggregator {
    return new CandleAggregator(
      this.timeframes.map(({ minutes }) => minutes * 60_000),
    );
  }

  private assertCompatibleTimeframes(timeframes: readonly Timeframe[]): void {
    if (!sameTimeframes(timeframes, this.timeframes)) {
      throw new Error(
        "Persisted aggregator state uses a different timeframe configuration",
      );
    }
  }
}

function sameTimeframes(
  left: readonly Timeframe[],
  right: readonly Timeframe[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (timeframe, index) =>
        timeframe.label === right[index]?.label &&
        timeframe.minutes === right[index]?.minutes,
    )
  );
}
````

## File: src/aggregator/candle-aggregator.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import {
  CandleAggregator,
  parseTimeframes,
  type Candle,
} from "./candle-aggregator.js";

function candle(
  timestamp: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1,
): Candle {
  return { timestamp, open, high, low, close, volume };
}

test("resamples candles into UTC-aligned OHLCV bars and flushes the last bar", () => {
  const aggregator = new CandleAggregator([120_000]);

  assert.deepEqual(aggregator.update(candle(0, 10, 12, 9, 11), 0), []);
  assert.deepEqual(aggregator.update(candle(60_000, 11, 13, 10, 12), 1), []);

  const completed = aggregator.update(candle(120_000, 12, 14, 11, 13), 2);
  assert.deepEqual(completed, [
    {
      timeframe: "2m",
      bucketStart: 0,
      completedAtIndex: 2,
      candle: {
        timestamp: 0,
        open: 10,
        high: 13,
        low: 9,
        close: 12,
        volume: 2,
      },
    },
  ]);

  assert.deepEqual(aggregator.flush(2), [
    {
      timeframe: "2m",
      bucketStart: 120_000,
      completedAtIndex: 2,
      candle: {
        timestamp: 120_000,
        open: 12,
        high: 14,
        low: 11,
        close: 13,
        volume: 1,
      },
    },
  ]);
  assert.deepEqual(aggregator.flush(2), []);
});

test("snapshot and restore produce the same result as uninterrupted processing", () => {
  const first = new CandleAggregator([120_000, 300_000]);
  first.update(candle(0, 1, 2, 0, 1), 0);
  first.update(candle(60_000, 1, 3, 0, 2), 1);

  const restored = CandleAggregator.restore(first.snapshot());
  const next = candle(120_000, 2, 4, 1, 3);
  assert.deepEqual(restored.update(next, 2), first.update(next, 2));
  assert.deepEqual(restored.snapshot(), first.snapshot());
});

test("partial first buckets still use the UTC bucket start as candle timestamp", () => {
  const aggregator = new CandleAggregator([300_000]);
  aggregator.update(candle(60_000, 10, 12, 9, 11), 0);

  const [bar] = aggregator.flush(0);
  assert.equal(bar.bucketStart, 0);
  assert.equal(bar.candle.timestamp, 0);
});

test("timeframes are validated, unique, and sorted by duration", () => {
  assert.deepEqual(parseTimeframes("3600000,300000,900000"), [
    300_000,
    900_000,
    3_600_000,
  ]);
  assert.throws(() => parseTimeframes("60000"), /greater than 60000 ms/);
  assert.throws(() => parseTimeframes("300001"), /multiple of 60000 ms/);
  assert.throws(() => parseTimeframes("5m,900000"), /duration in milliseconds/);
  assert.throws(() => parseTimeframes("300000,300000"), /must be unique/);
});

test("constructor rejects invalid and duplicate numeric timeframes", () => {
  assert.throws(
    () => new CandleAggregator([60_000]),
    /Invalid aggregation timeframe/,
  );
  assert.throws(
    () => new CandleAggregator([300_000, 300_000]),
    /must be unique/,
  );
});

test("rejects candles with inconsistent OHLC values or negative volume", () => {
  const aggregator = new CandleAggregator([120_000]);
  assert.throws(
    () => aggregator.update(candle(0, 10, 9, 8, 10), 0),
    /inconsistent OHLCV/,
  );
  assert.throws(
    () => aggregator.update(candle(0, 10, 12, 8, 10, -1), 0),
    /inconsistent OHLCV/,
  );
});

test("restore rejects invalid positions and inconsistent open frames", () => {
  const aggregator = new CandleAggregator([120_000]);
  aggregator.update(candle(0, 10, 12, 8, 10), 0);
  const snapshot = aggregator.snapshot();

  assert.throws(
    () =>
      CandleAggregator.restore({
        ...snapshot,
        lastTimestamp: "invalid" as unknown as number,
      }),
    /snapshot position/,
  );

  const invalidFrame = {
    ...snapshot,
    frames: {
      ...snapshot.frames,
      "2m": {
        bucketStart: 0,
        candle: candle(0, 10, 9, 8, 10),
      },
    },
  };
  assert.throws(
    () => CandleAggregator.restore(invalidFrame),
    /inconsistent OHLCV/,
  );
});

test("configured aggregator reads timeframes from its environment", () => {
  const previous = process.env.AGGREGATOR_TIMEFRAMES;
  process.env.AGGREGATOR_TIMEFRAMES = "3600000,300000";

  try {
    assert.deepEqual(
      CandleAggregator.fromEnvironment().timeframes.map(({ label, minutes }) => ({
        label,
        minutes,
      })),
      [
      { label: "5m", minutes: 5 },
      { label: "1h", minutes: 60 },
      ],
    );
  } finally {
    if (previous === undefined) {
      delete process.env.AGGREGATOR_TIMEFRAMES;
    } else {
      process.env.AGGREGATOR_TIMEFRAMES = previous;
    }
  }
});
````

## File: src/aggregator/candle-aggregator.ts
````typescript
export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TimeframeDefinition {
  label: string;
  minutes: number;
}

/** A single aggregation stream, identified by exactly one duration. */
export class Timeframe implements TimeframeDefinition {
  readonly #durationMs: number;
  #current: FrameSnapshot | null = null;
  readonly label: string;
  readonly minutes: number;

  constructor(durationMs: number) {
    if (
      !Number.isSafeInteger(durationMs) ||
      durationMs <= MINUTE_MS ||
      durationMs % MINUTE_MS !== 0
    ) {
      throw new Error("Invalid aggregation timeframe");
    }

    this.#durationMs = durationMs;
    this.minutes = durationMs / MINUTE_MS;
    this.label = formatTimeframe(this.minutes);
  }

  bucketStart(timestamp: number): number {
    return Math.floor(timestamp / this.#durationMs) * this.#durationMs;
  }

  update(candle: Candle, index: number): CompletedBar | null {
    const bucketStart = this.bucketStart(candle.timestamp);
    if (this.#current === null) {
      this.#current = {
        bucketStart,
        candle: { ...candle, timestamp: bucketStart },
      };
      return null;
    }

    if (bucketStart === this.#current.bucketStart) {
      this.#current = {
        bucketStart,
        candle: mergeCandle(this.#current.candle, candle),
      };
      return null;
    }
    if (bucketStart < this.#current.bucketStart) {
      throw new Error(`Timestamp moved backwards for timeframe '${this.label}'`);
    }

    const completed: CompletedBar = {
      timeframe: this.label,
      bucketStart: this.#current.bucketStart,
      completedAtIndex: index,
      candle: { ...this.#current.candle },
    };
    this.#current = {
      bucketStart,
      candle: { ...candle, timestamp: bucketStart },
    };
    return completed;
  }

  flush(index: number): CompletedBar | null {
    if (this.#current === null) return null;
    const completed: CompletedBar = {
      timeframe: this.label,
      bucketStart: this.#current.bucketStart,
      completedAtIndex: index,
      candle: { ...this.#current.candle },
    };
    this.#current = null;
    return completed;
  }

  restoreFrame(frame: unknown, lastTimestamp: number | null): void {
    if (frame === null) {
      this.#current = null;
      return;
    }
    if (
      !isRecord(frame) ||
      !Number.isSafeInteger(frame.bucketStart) ||
      !isRecord(frame.candle)
    ) {
      throw new Error(
        `Aggregator snapshot has an invalid frame for '${this.label}'`,
      );
    }

    const candle = frame.candle as unknown as Candle;
    validateCandle(candle);
    const expectedBucketStart =
      lastTimestamp === null ? null : this.bucketStart(lastTimestamp);
    if (
      frame.bucketStart !== candle.timestamp ||
      frame.bucketStart !== expectedBucketStart
    ) {
      throw new Error(
        `Aggregator snapshot has an inconsistent frame for '${this.label}'`,
      );
    }
    this.#current = {
      bucketStart: frame.bucketStart,
      candle: { ...candle },
    };
  }

  snapshot(): FrameSnapshot | null {
    return this.#current === null ? null : cloneFrame(this.#current);
  }

  get hasOpenFrame(): boolean {
    return this.#current !== null;
  }
}

export interface CompletedBar {
  timeframe: string;
  bucketStart: number;
  completedAtIndex: number;
  candle: Candle;
}

interface FrameSnapshot {
  bucketStart: number;
  candle: Candle;
}

export interface AggregatorSnapshot {
  version: 1;
  timeframes: TimeframeDefinition[];
  lastTimestamp: number | null;
  lastIndex: number;
  flushed: boolean;
  frames: Record<string, FrameSnapshot | null>;
}

const MINUTE_MS = 60_000;
const DEFAULT_TIMEFRAMES = [
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  60 * MINUTE_MS,
] as const;

export function parseTimeframes(value: string): number[] {
  const parsed = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): number => {
      if (!/^[1-9]\d*$/.test(part)) {
        throw new Error(
          `Invalid timeframe '${part}'; specify a duration in milliseconds`,
        );
      }

      const durationMs = Number(part);
      if (
        !Number.isSafeInteger(durationMs) ||
        durationMs <= MINUTE_MS ||
        durationMs % MINUTE_MS !== 0
      ) {
        throw new Error(
          `Timeframe '${part}' must be a safe multiple of 60000 ms greater than 60000 ms`,
        );
      }

      return durationMs;
    });

  if (parsed.length === 0) {
    throw new Error("At least one aggregation timeframe is required");
  }

  const unique = new Set(parsed);
  if (unique.size !== parsed.length) {
    throw new Error("Aggregation timeframes must be unique");
  }

  return parsed.sort((left, right) => left - right);
}

export class CandleAggregator {
  private lastTimestamp: number | null = null;
  private lastIndex = -1;
  private flushed = false;
  readonly timeframes: readonly Timeframe[];

  static fromEnvironment(): CandleAggregator {
    const nodeProcess = (
      globalThis as typeof globalThis & {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    const configuredTimeframes = nodeProcess?.env?.AGGREGATOR_TIMEFRAMES;
    return new CandleAggregator(
      configuredTimeframes === undefined
        ? DEFAULT_TIMEFRAMES
        : parseTimeframes(configuredTimeframes),
    );
  }

  constructor(timeframes: readonly number[]) {
    if (!Array.isArray(timeframes) || timeframes.length === 0) {
      throw new Error("Aggregator requires at least one timeframe");
    }

    const durations = new Set<number>();
    this.timeframes = timeframes.map((durationMs) => {
      if (durations.has(durationMs)) {
        throw new Error("Aggregation timeframes must be unique");
      }
      durations.add(durationMs);
      return new Timeframe(durationMs);
    });
  }

  static restore(snapshot: AggregatorSnapshot): CandleAggregator {
    if (
      !isRecord(snapshot) ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.timeframes) ||
      !isRecord(snapshot.frames)
    ) {
      throw new Error("Unsupported or invalid aggregator snapshot");
    }

    if (
      !snapshot.timeframes.every(
        (timeframe) =>
          isRecord(timeframe) &&
          typeof timeframe.label === "string" &&
          typeof timeframe.minutes === "number",
      )
    ) {
      throw new Error("Unsupported or invalid aggregator snapshot");
    }

    const aggregator = new CandleAggregator(
      snapshot.timeframes.map(({ minutes }) => minutes * MINUTE_MS),
    );
    if (
      JSON.stringify(
        aggregator.timeframes.map(({ label, minutes }) => ({ label, minutes })),
      ) !==
      JSON.stringify(snapshot.timeframes)
    ) {
      throw new Error("Aggregator snapshot has invalid timeframe metadata");
    }
    if (
      !Number.isSafeInteger(snapshot.lastIndex) ||
      snapshot.lastIndex < -1 ||
      typeof snapshot.flushed !== "boolean" ||
      (snapshot.lastIndex === -1
        ? snapshot.lastTimestamp !== null
        : !Number.isSafeInteger(snapshot.lastTimestamp))
    ) {
      throw new Error("Invalid aggregator snapshot position");
    }

    const timeframeLabels = new Set(
      snapshot.timeframes.map(({ label }) => label),
    );
    if (
      Object.keys(snapshot.frames).length !== timeframeLabels.size ||
      Object.keys(snapshot.frames).some((label) => !timeframeLabels.has(label))
    ) {
      throw new Error("Aggregator snapshot has unexpected timeframe frames");
    }

    for (const savedTimeframe of snapshot.timeframes) {
      const timeframe = aggregator.timeframes.find(
        ({ label }) => label === savedTimeframe.label,
      )!;
      const frame = snapshot.frames[savedTimeframe.label];
      if (frame === undefined) {
        throw new Error(
          `Aggregator snapshot is missing timeframe '${savedTimeframe.label}'`,
        );
      }
      timeframe.restoreFrame(frame, snapshot.lastTimestamp);
    }

    aggregator.lastTimestamp = snapshot.lastTimestamp;
    aggregator.lastIndex = snapshot.lastIndex;
    aggregator.flushed = snapshot.flushed;
    if (
      aggregator.lastIndex === -1 &&
      aggregator.timeframes.some(({ hasOpenFrame }) => hasOpenFrame)
    ) {
      throw new Error("An empty aggregator snapshot cannot have open bars");
    }
    if (
      aggregator.flushed &&
      aggregator.timeframes.some(({ hasOpenFrame }) => hasOpenFrame)
    ) {
      throw new Error("A flushed aggregator snapshot cannot have open bars");
    }
    if (
      !aggregator.flushed &&
      aggregator.lastIndex >= 0 &&
      aggregator.timeframes.some(({ hasOpenFrame }) => !hasOpenFrame)
    ) {
      throw new Error("An active aggregator snapshot must have open bars");
    }
    return aggregator;
  }

  update(candle: Candle, index: number): CompletedBar[] {
    validateCandle(candle);
    if (this.flushed) {
      throw new Error("Cannot add a candle after the aggregator was flushed");
    }
    if (index !== this.lastIndex + 1) {
      throw new Error(
        `Expected source candle index ${this.lastIndex + 1}, got ${index}`,
      );
    }
    if (this.lastTimestamp !== null && candle.timestamp <= this.lastTimestamp) {
      throw new Error("Source candle timestamps must be strictly increasing");
    }

    const completed = this.timeframes.flatMap((timeframe) => {
      const bar = timeframe.update(candle, index);
      return bar === null ? [] : [bar];
    });

    this.lastTimestamp = candle.timestamp;
    this.lastIndex = index;
    return completed;
  }

  flush(index: number): CompletedBar[] {
    if (this.flushed) return [];
    if (index !== this.lastIndex) {
      throw new Error(
        `Cannot flush at index ${index}; latest source index is ${this.lastIndex}`,
      );
    }

    const completed: CompletedBar[] = [];
    for (const timeframe of this.timeframes) {
      const bar = timeframe.flush(index);
      if (bar !== null) completed.push(bar);
    }
    this.flushed = true;
    return completed;
  }

  snapshot(): AggregatorSnapshot {
    const frames: Record<string, FrameSnapshot | null> = {};
    for (const timeframe of this.timeframes) {
      frames[timeframe.label] = timeframe.snapshot();
    }

    return {
      version: 1,
      timeframes: this.timeframes.map(({ label, minutes }) => ({
        label,
        minutes,
      })),
      lastTimestamp: this.lastTimestamp,
      lastIndex: this.lastIndex,
      flushed: this.flushed,
      frames,
    };
  }
}

function validateCandle(candle: Candle): void {
  if (
    !Number.isSafeInteger(candle.timestamp) ||
    ![candle.open, candle.high, candle.low, candle.close, candle.volume].every(
      Number.isFinite,
    ) ||
    candle.high < Math.max(candle.open, candle.close) ||
    candle.low > Math.min(candle.open, candle.close) ||
    candle.high < candle.low ||
    candle.volume < 0
  ) {
    throw new Error("Candle has an invalid timestamp or inconsistent OHLCV values");
  }
}

function mergeCandle(previous: Candle, next: Candle): Candle {
  const volume = previous.volume + next.volume;
  if (!Number.isFinite(volume)) {
    throw new Error("Aggregated volume is not finite");
  }
  return {
    timestamp: previous.timestamp,
    open: previous.open,
    high: Math.max(previous.high, next.high),
    low: Math.min(previous.low, next.low),
    close: next.close,
    volume,
  };
}

function cloneFrame(frame: FrameSnapshot): FrameSnapshot {
  return { bucketStart: frame.bucketStart, candle: { ...frame.candle } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
````

## File: src/aggregator/forming-candle.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import type { OhlcvBar } from "../indicators/series/types.js";
import {
  FormingCandleTracker,
  timeframeDurationSeconds,
} from "./forming-candle.js";

function bar(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1,
): OhlcvBar {
  return { time, open, high, low, close, volume };
}

test("forms a higher-timeframe candle from source bars through the cursor", () => {
  const source = [
    bar(0, 10, 12, 9, 11, 2),
    bar(60, 11, 14, 10, 13, 3),
    bar(120, 13, 15, 12, 14, 5),
  ];
  const tracker = new FormingCandleTracker();

  assert.deepEqual(tracker.at(source, 0, "2m"), {
    time: 0,
    open: 10,
    high: 12,
    low: 9,
    close: 11,
    volume: 2,
  });
  assert.deepEqual(tracker.at(source, 1, "2m"), {
    time: 0,
    open: 10,
    high: 14,
    low: 9,
    close: 13,
    volume: 5,
  });
  // The next source bar is in the next bucket and is not included early.
  assert.deepEqual(tracker.at(source, 1, "2m")?.close, 13);
});

test("starts a new bucket and rebuilds deterministically after a rewind", () => {
  const source = [
    bar(0, 10, 12, 9, 11, 2),
    bar(60, 11, 14, 10, 13, 3),
    bar(120, 13, 15, 12, 14, 5),
    bar(180, 14, 16, 13, 15, 7),
  ];
  const tracker = new FormingCandleTracker();

  tracker.at(source, 1, "2m");
  assert.deepEqual(tracker.at(source, 3, "2m"), {
    time: 120,
    open: 13,
    high: 16,
    low: 12,
    close: 15,
    volume: 12,
  });

  const rewound = tracker.at(source, 1, "2m");
  assert.deepEqual(rewound, {
    time: 0,
    open: 10,
    high: 14,
    low: 9,
    close: 13,
    volume: 5,
  });
  assert.deepEqual(tracker.at(source, 3, "2m"), {
    time: 120,
    open: 13,
    high: 16,
    low: 12,
    close: 15,
    volume: 12,
  });
});

test("continues incrementally when the source array is append-only extended", () => {
  const firstPage = [bar(0, 10, 12, 9, 11, 2), bar(60, 11, 14, 10, 13, 3)];
  const tracker = new FormingCandleTracker();
  tracker.at(firstPage, 1, "5m");

  const secondPage = [...firstPage, bar(120, 13, 15, 12, 14, 5)];
  assert.deepEqual(tracker.at(secondPage, 2, "5m"), {
    time: 0,
    open: 10,
    high: 15,
    low: 9,
    close: 14,
    volume: 10,
  });
});

test("rebuilds when a same-length source array replaces historical values", () => {
  const original = [
    bar(0, 10, 12, 9, 11, 2),
    bar(60, 11, 14, 10, 13, 3),
  ];
  const tracker = new FormingCandleTracker();
  tracker.at(original, 1, "5m");

  // Keep the last object so an append-only check based only on that object
  // would incorrectly reuse the cached aggregate.
  const corrected = [bar(0, 20, 22, 19, 21, 4), original[1]!];
  assert.deepEqual(tracker.at(corrected, 1, "5m"), {
    time: 0,
    open: 20,
    high: 22,
    low: 10,
    close: 13,
    volume: 7,
  });
});

test("rebuilds an extended source when a bar in the forming bucket changes", () => {
  const original = [
    bar(0, 10, 12, 9, 11, 2),
    bar(60, 11, 14, 10, 13, 3),
  ];
  const tracker = new FormingCandleTracker();
  tracker.at(original, 1, "5m");

  const corrected = [
    bar(0, 20, 22, 19, 21, 4),
    original[1]!,
    bar(120, 13, 15, 12, 14, 5),
  ];
  assert.deepEqual(tracker.at(corrected, 2, "5m"), {
    time: 0,
    open: 20,
    high: 22,
    low: 10,
    close: 14,
    volume: 12,
  });
});

test("uses observed bars only and accepts second-based timeframes", () => {
  const tracker = new FormingCandleTracker();
  const source = [
    bar(0, 10, 12, 9, 11),
    bar(2, 11, 14, 10, 13),
    bar(10, 13, 15, 12, 14),
  ];

  assert.deepEqual(tracker.at(source, 1, "10s"), {
    time: 0,
    open: 10,
    high: 14,
    low: 9,
    close: 13,
    volume: 2,
  });
  assert.equal(timeframeDurationSeconds("4h"), 14_400);
  assert.equal(timeframeDurationSeconds("1s"), 1);
  assert.equal(timeframeDurationSeconds("1ns"), null);
});

test("returns no forming candle for an unavailable cursor or unsupported timeframe", () => {
  const tracker = new FormingCandleTracker();
  const source = [bar(0, 10, 12, 9, 11)];

  assert.equal(tracker.at(source, -1, "2m"), null);
  assert.equal(tracker.at(source, 1, "2m"), null);
  assert.equal(tracker.at(source, 0, "1M"), null);
});
````

## File: src/aggregator/forming-candle.ts
````typescript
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
````

## File: src/consumer/jetstream-consumer.ts
````typescript
import {
  AckPolicy,
  DeliverPolicy,
  jetstream,
  jetstreamManager,
  type JsMsg,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

import { parseCursorEvent } from "../events/cursor-event.js";
import {
  createOnEventHandler,
  type OnEventHandler,
  type OnEventResult,
} from "../pipeline/on-event.js";
import {
  EngineResultTooLargeError,
  publishEngineFailure,
  publishEngineResult,
} from "../publisher/engine-result-publisher.js";
import { fetchMasterRecoveryState } from "../state/engine-state.js";
import { sleep } from "../utils/sleep.js";
import { loadUserRuntime } from "../workspace/runtime.js";

const NATS_URL = process.env.NATS_URL ?? "nats://127.0.0.1:4222";
const MASTER_STREAM = "MASTER_EVENTS";
const MASTER_SUBJECT = "master.events";
const ACK_WAIT_NS = 300_000_000_000;
const ACK_CONFIRMATION_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 60_000;
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_DURABLE_NAME = "backtest-engine-v1";

type JetStreamClient = ReturnType<typeof jetstream>;

function consumerConfig(durableName: string) {
  return {
    durable_name: durableName,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    filter_subject: MASTER_SUBJECT,
    ack_wait: ACK_WAIT_NS,
    max_ack_pending: 1,
    max_deliver: -1,
  };
}

async function consumeEvents(): Promise<void> {
  const recovery = await fetchMasterRecoveryState();
  const revisionId = recovery.engine_state?.revision_id ?? "builtin";
  const onEvent = createOnEventHandler(await loadUserRuntime(revisionId));
  // Cursor operations restore or reset their base state. Defer compatibility
  // checks to that path so an unsupported snapshot is reported as an Engine
  // failure instead of preventing the consumer from starting.
  const runtime = { revisionId, onEvent };

  const nc = await connect({ servers: NATS_URL });
  try {
    await consumeFromStream(nc, runtime);
  } finally {
    await nc.drain();
  }
}

async function consumeFromStream(
  nc: Awaited<ReturnType<typeof connect>>,
  runtime: { revisionId: string; onEvent: OnEventHandler },
): Promise<void> {
  const manager = await jetstreamManager(nc);
  const durableName =
    process.env.NATS_DURABLE?.trim() || DEFAULT_DURABLE_NAME;
  await manager.consumers.addOrUpdate(
    MASTER_STREAM,
    consumerConfig(durableName),
  );

  const js = jetstream(nc);
  const consumer = await js.consumers.get(MASTER_STREAM, durableName);
  const messages = await consumer.consume({ max_messages: 1 });
  console.log(
    `Listening for ${MASTER_SUBJECT} on ${NATS_URL}; durable=${durableName}`,
  );

  for await (const message of messages) {
    await processMessageWithRetry(message, js, runtime);
  }
}

async function processMessageWithRetry(
  message: JsMsg,
  js: JetStreamClient,
  runtime: { revisionId: string; onEvent: OnEventHandler },
): Promise<void> {
  let retryDelay = INITIAL_RETRY_DELAY_MS;

  for (;;) {
    try {
      await processMessage(message, js, runtime);
      return;
    } catch (error) {
      console.error(
        "Could not process cursor event; retrying without ack:",
        error,
      );
      message.working();
      await sleep(retryDelay);
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
    }
  }
}

async function processMessage(
  message: JsMsg,
  js: JetStreamClient,
  runtime: { revisionId: string; onEvent: OnEventHandler },
): Promise<void> {
  const event = parseCursorEvent(
    message.data,
    message.headers?.get("Master-Op-Seq"),
  );
  const master = await fetchMasterRecoveryState();

  // A new durable starts at DeliverPolicy.All, so old completed operations may
  // still be in the stream. Only Master's pending operation can be processed.
  if (master.pending_event_id !== event.event_id) {
    await acknowledgeMessage(
      message,
      "JetStream did not confirm ack for a stale cursor event",
    );
    return;
  }

  let result: OnEventResult;
  try {
    const revisionId = event.state.revision_id ?? "builtin";
    if (revisionId !== runtime.revisionId) {
      if (event.operation !== "reset") {
        throw new Error("A user code revision can only change on a backtest reset");
      }
      runtime.onEvent = createOnEventHandler(await loadUserRuntime(revisionId));
      runtime.revisionId = revisionId;
    }

    result = await withHeartbeat(message, () => runtime.onEvent(event));
  } catch (error) {
    await publishEngineFailure(js, event, error);
    await acknowledgeMessage(
      message,
      `JetStream did not confirm failed cursor event ${event.event_id}`,
    );
    console.error(
      `Cursor event ${event.event_id} failed; Master will roll back after bounded retries:`,
      error,
    );
    return;
  }
  if (event.op_seq === null) {
    throw new Error("Pending cursor event has no op_seq");
  }

  try {
    await publishEngineResult(js, event.event_id, event.op_seq, result);
  } catch (error) {
    if (!(error instanceof EngineResultTooLargeError)) throw error;
    await publishEngineFailure(js, event, error);
    await acknowledgeMessage(
      message,
      `JetStream did not confirm oversized cursor event ${event.event_id}`,
    );
    console.error(
      `Cursor event ${event.event_id} produced a result larger than NATS permits:`,
      error,
    );
    return;
  }

  // Persist the result before acknowledging the input event.
  await acknowledgeMessage(
    message,
    `JetStream did not confirm ack for cursor event ${event.event_id}`,
  );

  console.info(
    `Processed cursor event ${event.event_id} (op_seq=${event.op_seq}); ` +
      `backtest=${event.state.backtest_id ?? "none"}, ` +
      `index=${event.state.index ?? "before-first"}`,
  );
}

async function withHeartbeat<T>(
  message: JsMsg,
  operation: () => Promise<T>,
): Promise<T> {
  const heartbeat = setInterval(
    () => message.working(),
    HEARTBEAT_INTERVAL_MS,
  );
  heartbeat.unref();
  try {
    return await operation();
  } finally {
    clearInterval(heartbeat);
  }
}

async function acknowledgeMessage(
  message: JsMsg,
  failureMessage: string,
): Promise<void> {
  const acknowledged = await message.ackAck({
    timeout: ACK_CONFIRMATION_TIMEOUT_MS,
  });
  if (!acknowledged) {
    throw new Error(failureMessage);
  }
}

export async function runJetStreamConsumer(): Promise<void> {
  for (;;) {
    try {
      await consumeEvents();
    } catch (error) {
      console.error("JetStream consumer disconnected or failed:", error);
      await sleep(1_000);
    }
  }
}
````

## File: src/events/cursor-event.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import { parseCursorEvent } from "./cursor-event.js";

function payload(fields: Record<string, unknown> = {}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      event_id: "event-1",
      event_type: "cursor.changed",
      state: {
        status: "ready",
        backtest_id: "backtest-1",
        symbol: "TEST",
        index: null,
        size: 2,
        can_prev: false,
        can_next: true,
        candle: null,
      },
      ...fields,
    }),
  );
}

test("parses cursor envelopes with an explicit operation", () => {
  assert.equal(
    parseCursorEvent(
      payload({ schema_version: 1, op_seq: 10, operation: "reset" }),
    ).op_seq,
    10,
  );
  assert.equal(
    parseCursorEvent(payload({ operation: "reset" }), "11").op_seq,
    11,
  );
  assert.equal(parseCursorEvent(payload({ operation: "reset" })).op_seq, null);
  assert.equal(
    parseCursorEvent(payload({ operation: "reset" }), "").op_seq,
    null,
  );
  const current = parseCursorEvent(
    payload({
      schema_version: 2,
      op_seq: 12,
      operation: "reset",
      base_engine_state: null,
    }),
  );
  assert.equal(current.operation, "reset");
});

test("rejects cursor events without an operation", () => {
  assert.throws(() => parseCursorEvent(payload()), /missing operation/);
});

test("rejects disagreement between the event and publisher sequence", () => {
  assert.throws(
    () => parseCursorEvent(payload({ operation: "reset", op_seq: 10 }), "11"),
    /does not match/,
  );
});

test("parses a batch advance and normalizes legacy single-candle advances", () => {
  const candle = {
    timestamp: 1,
    open: 1,
    high: 2,
    low: 1,
    close: 2,
    volume: 3,
  };
  const batch = parseCursorEvent(
    payload({
      schema_version: 3,
      operation: "advance",
      state: {
        status: "ready",
        backtest_id: "backtest-1",
        symbol: "TEST",
        index: 0,
        size: 2,
        can_prev: false,
        can_next: true,
        candle,
      },
      candles: [{ index: 0, candle }],
    }),
  );
  assert.deepEqual(batch.candles, [{ index: 0, candle }]);

  const legacy = parseCursorEvent(
    payload({
      schema_version: 2,
      operation: "advance",
      state: {
        status: "ready",
        backtest_id: "backtest-1",
        symbol: "TEST",
        index: 0,
        size: 2,
        can_prev: false,
        can_next: true,
        candle,
      },
    }),
  );
  assert.deepEqual(legacy.candles, [{ index: 0, candle }]);
});

test("accepts batches up to 100000 candles and rejects larger batches", () => {
  const candles = Array.from({ length: 100_000 }, (_, index) => ({
    index,
    candle: {
      timestamp: index,
      open: 1,
      high: 2,
      low: 1,
      close: 2,
      volume: 3,
    },
  }));
  const last = candles.at(-1)!;
  const event = {
    schema_version: 3,
    operation: "advance",
    state: {
      status: "ready",
      backtest_id: "backtest-1",
      symbol: "TEST",
      index: last.index,
      size: candles.length,
      can_prev: true,
      can_next: false,
      candle: last.candle,
    },
    candles,
  };
  assert.equal(parseCursorEvent(payload(event)).candles.length, 100_000);

  const extra = {
    index: 100_000,
    candle: { ...last.candle, timestamp: 100_000 },
  };
  assert.throws(
    () =>
      parseCursorEvent(
        payload({
          ...event,
          state: {
            ...event.state,
            index: extra.index,
            size: 100_001,
            candle: extra.candle,
          },
          candles: [...candles, extra],
        }),
      ),
    /between 1 and 100000 candles/,
  );
});

test("rejects unordered candle batches", () => {
  const candle = {
    timestamp: 1,
    open: 1,
    high: 2,
    low: 1,
    close: 2,
    volume: 3,
  };
  assert.throws(
    () =>
      parseCursorEvent(
        payload({
          schema_version: 3,
          operation: "advance",
          state: {
            status: "ready",
            backtest_id: "backtest-1",
            symbol: "TEST",
            index: 2,
            size: 3,
            can_prev: true,
            can_next: false,
            candle,
          },
          candles: [
            { index: 0, candle },
            { index: 2, candle: { ...candle, timestamp: 2 } },
          ],
        }),
      ),
    /contiguous and ordered/,
  );
});
````

## File: src/events/cursor-event.ts
````typescript
import type { Candle } from "../aggregator/candle-aggregator.js";
import type { EngineState } from "../state/engine-state.js";

export interface CursorState {
  status: "idle" | "ready";
  backtest_id: string | null;
  revision_id?: string;
  symbol: string | null;
  dataset_sha256: string | null;
  index: number | null;
  size: number;
  can_prev: boolean;
  can_next: boolean;
  candle: Candle | null;
}

export interface IndexedCandle {
  index: number;
  candle: Candle;
}

export interface CursorEvent {
  schema_version: number | null;
  event_id: string;
  op_seq: number | null;
  event_type: "cursor.changed";
  operation: "reset" | "advance" | "restore" | "replay";
  candles: IndexedCandle[];
  base_engine_state: EngineState | null;
  state: CursorState;
}

const MAX_ADVANCE_BATCH_SIZE = 100_000;

export function parseCursorEvent(
  payload: Uint8Array,
  opSeqHeader?: string,
): CursorEvent {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
  if (!isRecord(parsed)) throw new Error("Cursor event must be a JSON object");

  const schemaVersion =
    parsed.schema_version === undefined ? null : parsed.schema_version;
  if (
    schemaVersion !== null &&
    (!Number.isSafeInteger(schemaVersion) ||
      (schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3))
  ) {
    throw new Error(`Unsupported cursor event schema version '${schemaVersion}'`);
  }

  if (typeof parsed.event_id !== "string" || parsed.event_id.length === 0) {
    throw new Error("Cursor event is missing event_id");
  }
  if (parsed.event_type !== "cursor.changed") {
    throw new Error(
      `Unsupported cursor event type '${String(parsed.event_type)}'`,
    );
  }
  const operation = parsed.operation;
  if (typeof operation !== "string") {
    throw new Error("Cursor event is missing operation");
  }
  if (
    operation !== "reset" &&
    operation !== "advance" &&
    operation !== "restore" &&
    operation !== "replay"
  ) {
    throw new Error(`Unsupported cursor operation '${String(operation)}'`);
  }

  const bodyOpSeq = parsed.op_seq;
  const normalizedHeader = opSeqHeader?.trim();
  const headerOpSeq =
    normalizedHeader === undefined || normalizedHeader.length === 0
      ? undefined
      : Number(normalizedHeader);
  if (
    bodyOpSeq !== undefined &&
    (!Number.isSafeInteger(bodyOpSeq) || (bodyOpSeq as number) < 1)
  ) {
    throw new Error("Cursor event op_seq must be a positive safe integer");
  }
  if (
    headerOpSeq !== undefined &&
    (!Number.isSafeInteger(headerOpSeq) || headerOpSeq < 1)
  ) {
    throw new Error("Cursor event op_seq must be a positive safe integer");
  }
  if (
    bodyOpSeq !== undefined &&
    headerOpSeq !== undefined &&
    bodyOpSeq !== headerOpSeq
  ) {
    throw new Error(
      "Cursor event body op_seq does not match Master-Op-Seq header",
    );
  }
  const opSeq = bodyOpSeq ?? headerOpSeq ?? null;

  if (!isRecord(parsed.state)) throw new Error("Cursor event is missing state");
  const state = parsed.state;
  if (state.status !== "ready" && state.status !== "idle") {
    throw new Error(`Invalid cursor status '${String(state.status)}'`);
  }

  const backtestId = nullableString(state.backtest_id, "backtest_id");
  const revisionId = nullableString(state.revision_id, "revision_id");
  const symbol = nullableString(state.symbol, "symbol");
  const datasetSha256 = nullableString(state.dataset_sha256, "dataset_sha256");
  const index =
    state.index === null ? null : requiredInteger(state.index, "index");
  const size = requiredInteger(state.size, "size");
  if (size < 0 || (index !== null && index < 0)) {
    throw new Error("Cursor index and size cannot be negative");
  }
  if (index !== null && index >= size) {
    throw new Error(`Cursor index ${index} is outside dataset size ${size}`);
  }
  if (
    typeof state.can_prev !== "boolean" ||
    typeof state.can_next !== "boolean"
  ) {
    throw new Error("Cursor event must include can_prev and can_next flags");
  }
  if (
    state.can_prev !== (index !== null && index > 0) ||
    state.can_next !== (index === null ? size > 0 : index + 1 < size)
  ) {
    throw new Error(
      "Cursor navigation flags do not match index and dataset size",
    );
  }

  const candle = state.candle === null ? null : parseCandle(state.candle);
  if ((index === null) !== (candle === null)) {
    throw new Error(
      "Cursor index and candle must either both be null or both be set",
    );
  }

  if (
    state.status === "ready" &&
    (backtestId === null || symbol === null || size < 1)
  ) {
    throw new Error("Ready cursor state must identify a non-empty backtest");
  }
  if (state.status === "idle" && (index !== null || backtestId !== null)) {
    throw new Error("Idle cursor state cannot have a backtest or current index");
  }

  let candles: IndexedCandle[];
  if (parsed.candles === undefined) {
    if (schemaVersion === 3 && operation === "advance") {
      throw new Error(
        "Schema version 3 advance event is missing its candle batch",
      );
    }
    // Schema versions 1 and 2 sent one source candle in state.candle.
    candles =
      operation === "advance" && index !== null && candle !== null
        ? [{ index, candle }]
        : [];
  } else {
    if (!Array.isArray(parsed.candles)) {
      throw new Error("Cursor event candles must be an array");
    }
    candles = parsed.candles.map(parseIndexedCandle);
  }
  if (operation === "advance") {
    if (candles.length === 0 || candles.length > MAX_ADVANCE_BATCH_SIZE) {
      throw new Error(
        `Advance event must contain between 1 and ${MAX_ADVANCE_BATCH_SIZE} candles`,
      );
    }
    if (index === null || candle === null) {
      throw new Error("Advance event must identify its final candle");
    }
    const firstIndex = index - candles.length + 1;
    for (let offset = 0; offset < candles.length; offset += 1) {
      if (candles[offset]!.index !== firstIndex + offset) {
        throw new Error("Advance event candles must be contiguous and ordered");
      }
    }
    if (!sameCandle(candles[candles.length - 1]!.candle, candle)) {
      throw new Error("Advance event final candle does not match cursor state");
    }
  } else if (candles.length > 0) {
    throw new Error("Only advance events may include a candle batch");
  }

  return {
    schema_version: schemaVersion as number | null,
    event_id: parsed.event_id,
    op_seq: opSeq as number | null,
    event_type: "cursor.changed",
    operation,
    candles,
    base_engine_state:
      parsed.base_engine_state === null || parsed.base_engine_state === undefined
        ? null
        : (parsed.base_engine_state as EngineState),
    state: {
      status: state.status,
      backtest_id: backtestId,
      revision_id: revisionId ?? "builtin",
      symbol,
      dataset_sha256: datasetSha256,
      index,
      size,
      can_prev: state.can_prev,
      can_next: state.can_next,
      candle,
    },
  };
}

function parseIndexedCandle(value: unknown): IndexedCandle {
  if (!isRecord(value)) {
    throw new Error("Cursor event candle batch entries must be objects");
  }
  const index = requiredInteger(value.index, "candles.index");
  if (index < 0) {
    throw new Error("Cursor event candle indexes cannot be negative");
  }
  return {
    index,
    candle: parseCandle(value.candle),
  };
}

function parseCandle(value: unknown): Candle {
  if (!isRecord(value)) throw new Error("Cursor candle must be an object");
  const timestamp = requiredInteger(value.timestamp, "candle.timestamp");
  const open = requiredNumber(value.open, "candle.open");
  const high = requiredNumber(value.high, "candle.high");
  const low = requiredNumber(value.low, "candle.low");
  const close = requiredNumber(value.close, "candle.close");
  const volume = requiredNumber(value.volume, "candle.volume");
  return { timestamp, open, high, low, close, volume };
}

function sameCandle(left: Candle, right: Candle): boolean {
  return (
    left.timestamp === right.timestamp &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume
  );
}

function requiredInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Cursor event field '${name}' must be an integer`);
  }
  return value as number;
}

function requiredNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Cursor event field '${name}' must be finite`);
  }
  return value;
}

function nullableString(value: unknown, name: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`Cursor event field '${name}' must be a string or null`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/executor/executor.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import type { CursorEvent } from "../events/cursor-event.js";
import { Executor } from "./executor.js";
import type { StrategyOrderIntent } from "../strategy/strategy.js";

function event(
  index: number,
  close: number,
  eventId = `event-${index}`,
  candleOverrides: { open?: number; high?: number; low?: number } = {},
): CursorEvent {
  const candle = {
    timestamp: index * 60_000,
    open: candleOverrides.open ?? close,
    high: candleOverrides.high ?? close,
    low: candleOverrides.low ?? close,
    close,
    volume: 1,
  };
  return {
    schema_version: 3,
    event_id: eventId,
    op_seq: index + 1,
    event_type: "cursor.changed",
    operation: "advance",
    candles: [{ index, candle }],
    base_engine_state: null,
    state: {
      status: "ready",
      backtest_id: "backtest-1",
      revision_id: "builtin",
      symbol: "BTC-USD",
      dataset_sha256: "dataset-hash",
      index,
      size: index + 1,
      can_prev: index > 0,
      can_next: false,
      candle,
    },
  };
}

function marketOrder(
  action: "buy" | "sell",
  id: string,
  completedAtIndex: number,
  effect: StrategyOrderIntent["effect"] = action === "buy" ? "open" : "close",
  options: Partial<
    Pick<StrategyOrderIntent, "quantity" | "cashFraction" | "stopLossPercent">
  > = {},
): StrategyOrderIntent {
  return order({
    id,
    side: action,
    effect,
    type: "market",
    completedAtIndex,
    ...options,
  });
}

function order(
  input: Pick<
    StrategyOrderIntent,
    "id" | "side" | "effect" | "type" | "completedAtIndex"
  > &
    Partial<
      Pick<
        StrategyOrderIntent,
        "quantity" | "cashFraction" | "price" | "stopLossPercent"
      >
    >,
): StrategyOrderIntent {
  return {
    kind: "order",
    strategy: "test-strategy",
    timeframe: "1m",
    ...input,
  } as unknown as StrategyOrderIntent;
}

test("opens with available cash and closes the position", () => {
  const executor = new Executor();

  const [buy] = executor.update(event(0, 100), [marketOrder("buy", "buy-0", 0)]);
  assert.equal(buy?.payload.quantity, 100);
  assert.equal(buy?.payload.cash, 0);
  assert.equal(buy?.payload.equity, 10_000);
  assert.equal(buy?.payload.positionQuantity, 100);

  // A second buy does not pyramid or spend more than the starting balance.
  assert.deepEqual(
    executor.update(event(1, 105), [marketOrder("buy", "buy-1", 1)]),
    [],
  );

  const [sell] = executor.update(
    event(2, 110),
    [marketOrder("sell", "sell-2", 2)],
  );
  assert.equal(sell?.payload.quantity, 100);
  assert.equal(sell?.payload.cash, 11_000);
  assert.equal(sell?.payload.tradePnl, 1_000);
  assert.equal(sell?.payload.realizedPnl, 1_000);
  assert.equal(sell?.payload.positionQuantity, null);
  assert.deepEqual(executor.getOldState(), {
    version: 3,
    portfolio: {
      version: 1,
      initialCash: 10_000,
      cash: 11_000,
      reservedCollateral: 0,
      longLots: [],
      shortLots: [],
      realizedPnl: 1_000,
      closedTrades: 1,
    },
    pendingOrders: [],
    unreportedFills: [
      {
        orderId: "order:2:test-strategy:sell-2",
        signalId: "sell-2",
        positionSide: "long",
        action: "sell",
        effect: "close",
        index: 2,
        price: 110,
        quantity: 100,
        tradePnl: 1_000,
      },
    ],
  });
});

test("restores an open position and closes it deterministically", () => {
  const firstExecutor = new Executor();
  firstExecutor.update(event(0, 100), [marketOrder("buy", "buy-0", 0)]);

  const restoredExecutor = new Executor();
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [sell] = restoredExecutor.update(
    event(1, 90),
    [marketOrder("sell", "sell-1", 1)],
  );

  assert.equal(sell?.payload.cash, 9_000);
  assert.equal(sell?.payload.tradePnl, -1_000);
  assert.equal(sell?.payload.realizedPnl, -1_000);
});

test("restores and triggers a 1% stop-loss at the stop price when the close recovers", () => {
  const firstExecutor = new Executor();
  firstExecutor.update(event(0, 100), [
    marketOrder("buy", "buy-with-stop", 0, "open", {
      stopLossPercent: -1,
    }),
  ]);

  const restoredExecutor = new Executor();
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [stopLoss] = restoredExecutor.update(
    event(1, 100, "stop-loss-event", { open: 100, low: 98.5 }),
    [],
  );

  assert.equal(stopLoss?.payload.action, "sell");
  assert.equal(stopLoss?.payload.price, 99);
  assert.equal(stopLoss?.payload.tradePnl, -100);
  assert.equal(stopLoss?.payload.cash, 9_900);
  assert.equal(stopLoss?.payload.positionQuantity, null);
});

test("fills a stop-loss at the candle open when price gaps below the stop", () => {
  const executor = new Executor();
  executor.update(event(0, 100), [
    marketOrder("buy", "buy-with-stop", 0, "open", {
      stopLossPercent: -1,
    }),
  ]);

  const [stopLoss] = executor.update(
    event(1, 95, "gap-stop-loss-event", { open: 97, low: 94 }),
    [],
  );

  assert.equal(stopLoss?.payload.price, 97);
  assert.equal(stopLoss?.payload.tradePnl, -300);
});

test("ignores close orders while flat and accepts the legacy empty executor snapshot", () => {
  const executor = new Executor();
  executor.applyOldState({ version: 1 } as never);

  assert.deepEqual(
    executor.update(event(0, 100), [marketOrder("sell", "sell-0", 0)]),
    [],
  );
  assert.equal(executor.getOldState().portfolio.cash, 10_000);
});

test("rejects a market order when the candle close cannot be used as a fill price", () => {
  const executor = new Executor();
  assert.throws(
    () => executor.update(event(0, 0), [marketOrder("buy", "buy-0", 0)]),
    /invalid candle close/,
  );
});

test("pyramiding is opt-in, cash-only and bounded by maxEntries", () => {
  const executor = new Executor({
    pyramiding: {
      enabled: true,
      maxEntries: 3,
      entryCashFraction: 0.25,
    },
  });

  const [first] = executor.update(
    event(0, 100),
    [marketOrder("buy", "entry-0", 0)],
  );
  assert.equal(first?.payload.quantity, 25);
  assert.equal(first?.payload.cash, 7_500);

  const [second] = executor.update(
    event(1, 200),
    [marketOrder("buy", "entry-1", 1, "add")],
  );
  assert.equal(second?.payload.quantity, 12.5);
  assert.equal(second?.payload.cash, 5_000);
  assert.equal(second?.payload.positionQuantity, 37.5);

  const [third] = executor.update(
    event(2, 100),
    [marketOrder("buy", "entry-2", 2, "add")],
  );
  assert.equal(third?.payload.quantity, 25);
  assert.equal(third?.payload.cash, 2_500);
  assert.equal(executor.getOldState().portfolio.longLots.length, 3);

  assert.deepEqual(
    executor.update(event(3, 100), [marketOrder("buy", "entry-3", 3, "add")]),
    [],
  );
  assert.equal(executor.getOldState().portfolio.longLots.length, 3);

  const [sell] = executor.update(
    event(4, 200),
    [marketOrder("sell", "exit", 4)],
  );
  assert.equal(sell?.payload.quantity, 62.5);
  assert.equal(sell?.payload.tradePnl, 5_000);
  assert.equal(sell?.payload.cash, 15_000);
  assert.equal(executor.getOldState().portfolio.closedTrades, 1);
});

test("explicit market orders support partial reduce-only exits", () => {
  const executor = new Executor();
  const [entry] = executor.update(event(0, 100), [
    order({
      id: "entry",
      side: "buy",
      effect: "open",
      type: "market",
      completedAtIndex: 0,
      cashFraction: 0.2,
    }),
  ]);
  assert.equal(entry?.payload.quantity, 20);
  assert.equal(entry?.payload.cash, 8_000);

  const [partial] = executor.update(event(1, 120), [
    order({
      id: "tp1",
      side: "sell",
      effect: "reduce",
      type: "market",
      completedAtIndex: 1,
      quantity: 5,
    }),
  ]);
  assert.equal(partial?.payload.quantity, 5);
  assert.equal(partial?.payload.tradePnl, 100);
  assert.equal(partial?.payload.positionQuantity, 15);
  assert.equal(partial?.payload.cash, 8_600);
  assert.equal(executor.getOldState().portfolio.closedTrades, 0);
});

test("pending limit orders survive snapshots and fill on a later candle", () => {
  const config = {
    pyramiding: {
      enabled: true,
      maxEntries: 2,
      entryCashFraction: 0.25,
    },
  } as const;
  const firstExecutor = new Executor(config);
  assert.deepEqual(
    firstExecutor.update(event(0, 100, "limit-create"), [
      order({
        id: "buy-lower",
        side: "buy",
        effect: "open",
        type: "limit",
        completedAtIndex: 0,
        price: 90,
      }),
    ]),
    [],
  );
  assert.equal(firstExecutor.getOldState().pendingOrders.length, 1);

  const restoredExecutor = new Executor(config);
  restoredExecutor.applyOldState(firstExecutor.getOldState());
  const [fill] = restoredExecutor.update(
    event(1, 92, "limit-fill", { open: 95, high: 96, low: 89 }),
    [],
  );
  assert.equal(fill?.payload.price, 90);
  assert.ok(Math.abs((fill?.payload.quantity ?? 0) - 2500 / 90) < 1e-10);
  assert.equal(restoredExecutor.getOldState().pendingOrders.length, 0);
  assert.equal(restoredExecutor.getOldState().portfolio.longLots.length, 1);
});

test("legacy executor snapshots migrate to a single restored lot", () => {
  const executor = new Executor();
  executor.applyOldState({
    version: 1,
    initialCash: 10_000,
    cash: 0,
    position: {
      quantity: 100,
      entryPrice: 100,
      stopLossPrice: null,
      entryIndex: 0,
      entryTimestamp: 0,
      signalId: "legacy-entry",
      strategy: "legacy",
      timeframe: "1m",
    },
    realizedPnl: 0,
    closedTrades: 0,
  });
  assert.equal(executor.getOldState().portfolio.longLots.length, 1);
  assert.equal(executor.getOldState().portfolio.longLots[0]?.quantity, 100);
});

test("legacy executor v2 snapshots migrate lots and pending long orders", () => {
  const executor = new Executor({
    pyramiding: { enabled: true, maxEntries: 2, entryCashFraction: 0.25 },
  });
  executor.applyOldState({
    version: 2,
    initialCash: 10_000,
    cash: 7_500,
    lots: [
      {
        id: "legacy-lot",
        quantity: 25,
        entryPrice: 100,
        stopLossPrice: null,
        entryIndex: 0,
        entryTimestamp: 0,
        signalId: "legacy-entry",
        strategy: "legacy",
        timeframe: "1m",
      },
    ],
    pendingOrders: [
      {
        id: "legacy-pending",
        signalId: "legacy-add",
        strategy: "legacy",
        side: "buy",
        effect: "add",
        type: "limit",
        timeframe: "1m",
        price: 90,
        createdIndex: 1,
        createdTimestamp: 60_000,
        cashFraction: 0.25,
      },
    ],
    realizedPnl: 0,
    closedTrades: 0,
  });

  const state = executor.getOldState();
  assert.equal(state.version, 3);
  assert.equal(state.portfolio.longLots[0]?.id, "legacy-lot");
  assert.equal(state.portfolio.longLots[0]?.reservedCollateral, 0);
  assert.equal(state.pendingOrders[0]?.positionSide, "long");
});

test("opens and covers collateralized short positions with inverse P&L", () => {
  const executor = new Executor();
  const [entry] = executor.update(event(0, 100), [
    {
      kind: "order",
      id: "short-entry",
      strategy: "test-strategy",
      positionSide: "short",
      action: "open",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      notionalFraction: 0.5,
    },
  ]);

  assert.equal(entry?.payload.action, "sell");
  assert.equal(entry?.payload.positionSide, "short");
  assert.equal(entry?.payload.quantity, 50);
  assert.equal(entry?.payload.cash, 15_000);
  assert.equal(entry?.payload.availableCash, 7_500);
  assert.equal(entry?.payload.reservedCollateral, 7_500);
  assert.equal(entry?.payload.equity, 10_000);
  assert.equal(entry?.payload.positionQuantity, -50);

  const restored = new Executor();
  restored.applyOldState(executor.getOldState());
  const [cover] = restored.update(event(1, 80), [
    {
      kind: "order",
      id: "short-cover",
      strategy: "test-strategy",
      positionSide: "short",
      action: "close",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 1,
    },
  ]);

  assert.equal(cover?.payload.action, "buy");
  assert.equal(cover?.payload.positionSide, "short");
  assert.equal(cover?.payload.quantity, 50);
  assert.equal(cover?.payload.cash, 11_000);
  assert.equal(cover?.payload.tradePnl, 1_000);
  assert.equal(cover?.payload.positionQuantity, null);
  assert.deepEqual(restored.getOldState().portfolio.shortLots, []);
});

test("short stop-loss triggers on the candle high and fills at a gapped open", () => {
  const executor = new Executor();
  executor.update(event(0, 100), [
    {
      kind: "order",
      id: "short-with-stop",
      strategy: "test-strategy",
      positionSide: "short",
      action: "open",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      quantity: 10,
      stopLossPercent: 1,
    },
  ]);

  const [stop] = executor.update(
    event(1, 103, "short-stop-gap", { open: 103, high: 105, low: 99 }),
    [],
  );
  assert.equal(stop?.payload.action, "buy");
  assert.equal(stop?.payload.positionSide, "short");
  assert.equal(stop?.payload.reason, "stop-loss");
  assert.equal(stop?.payload.price, 103);
  assert.equal(stop?.payload.tradePnl, -30);
  assert.equal(stop?.payload.positionQuantity, null);
});

test("shorts are liquidated when maintenance margin is breached", () => {
  const executor = new Executor();
  executor.update(event(0, 100), [
    {
      kind: "order",
      id: "large-short",
      strategy: "test-strategy",
      positionSide: "short",
      action: "open",
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      quantity: 200,
    },
  ]);

  const [liquidation] = executor.update(
    event(1, 140, "margin-call", { open: 100, high: 140, low: 100 }),
    [],
  );
  assert.equal(liquidation?.payload.reason, "margin-liquidation");
  assert.equal(liquidation?.payload.positionSide, "short");
  assert.equal(liquidation?.payload.price, 140);
  assert.equal(liquidation?.payload.tradePnl, -8_000);
  assert.equal(liquidation?.payload.positionQuantity, null);
  assert.equal(executor.getOldState().portfolio.reservedCollateral, 0);
});
````

## File: src/executor/executor.ts
````typescript
import type { Candle } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import {
  Portfolio,
  type PortfolioLot,
  type PortfolioSnapshot,
  type PortfolioState,
} from "../portfolio/portfolio.js";
import type {
  OrderEffect,
  OrderSide,
  PositionAction,
  PositionSide,
  StrategyContext,
  StrategyExecutionConfig,
  StrategyFillUpdate,
  StrategyOrderIntent,
} from "../strategy/strategy.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";

const INITIAL_CAPITAL = 10_000;
const MAX_PYRAMIDING_ENTRIES = 100;
const MAX_PENDING_ORDERS = 1_000;
const EPSILON = 1e-10;

export type ExecutorLot = PortfolioLot;

export interface ExecutionIntent {
  eventId: string;
  type: "fill";
  payload: {
    orderId: string;
    signalId: string;
    strategy: string;
    /** Actual transaction side. */
    action: OrderSide;
    positionSide: PositionSide;
    effect: PositionAction;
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
    /** Positive for net long, negative for net short, null when flat. */
    positionQuantity: number | null;
    entryPrice: number | null;
  };
}

export interface PendingExecutorOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: OrderSide;
  /** Existing field retained in snapshots; it is the position action. */
  effect: OrderEffect;
  positionSide: PositionSide;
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

export interface ExecutorState {
  version: 3;
  portfolio: PortfolioState;
  pendingOrders: PendingExecutorOrder[];
  /** Fills from the previous candle, waiting to be shown to Strategy. */
  unreportedFills: StrategyFillUpdate[];
}

export interface NormalizedExecutorConfig {
  pyramiding: {
    enabled: boolean;
    maxEntries: number;
    entryCashFraction: number;
    entryNotionalFraction?: number;
  };
  margin: {
    initialMarginFraction: number;
    maintenanceMarginFraction: number;
  };
}

interface ExecutableOrder {
  id: string;
  signalId: string;
  strategy: string;
  side: OrderSide;
  effect: PositionAction;
  positionSide: PositionSide;
  type: "market" | "limit" | "stop";
  timeframe: string;
  createdIndex: number;
  createdTimestamp: number;
  quantity?: number;
  cashFraction?: number;
  notionalFraction?: number;
  price?: number;
  stopLossPercent?: number;
}

export interface BeforeStrategyExecution {
  fills: ExecutionIntent[];
  updates: StrategyFillUpdate[];
}

export function normalizeExecutorConfig(
  value: unknown = undefined,
): NormalizedExecutorConfig {
  if (value !== undefined && !isRecord(value)) {
    throw new Error("Strategy execution config must be an object");
  }
  const config = isRecord(value) ? value : {};
  const rawPyramiding = config.pyramiding ?? {};
  const rawMargin = config.margin ?? {};
  if (!isRecord(rawPyramiding) || !isRecord(rawMargin)) {
    throw new Error("Pyramiding and margin configs must be objects");
  }

  const enabled = rawPyramiding.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw new Error("Pyramiding enabled must be a boolean");
  }
  const maxEntries = rawPyramiding.maxEntries ?? (enabled ? 4 : 1);
  if (
    !Number.isSafeInteger(maxEntries) ||
    (maxEntries as number) < 1 ||
    (maxEntries as number) > MAX_PYRAMIDING_ENTRIES
  ) {
    throw new Error(
      `Pyramiding maxEntries must be an integer from 1 to ${MAX_PYRAMIDING_ENTRIES}`,
    );
  }

  const entryCashFraction = validateFraction(
    rawPyramiding.entryCashFraction ?? (enabled ? 0.25 : 1),
    "entryCashFraction",
  );
  const entryNotionalFraction = validateFraction(
    rawPyramiding.entryNotionalFraction ?? (enabled ? 0.25 : 1),
    "entryNotionalFraction",
  );

  const initialMarginFraction = rawMargin.initialMarginFraction ?? 0.5;
  const maintenanceMarginFraction = rawMargin.maintenanceMarginFraction ?? 0.25;
  if (
    typeof initialMarginFraction !== "number" ||
    !Number.isFinite(initialMarginFraction) ||
    initialMarginFraction <= 0 ||
    initialMarginFraction > 1
  ) {
    throw new Error("initialMarginFraction must be greater than 0 and at most 1");
  }
  if (
    typeof maintenanceMarginFraction !== "number" ||
    !Number.isFinite(maintenanceMarginFraction) ||
    maintenanceMarginFraction <= 0 ||
    maintenanceMarginFraction >= initialMarginFraction
  ) {
    throw new Error(
      "maintenanceMarginFraction must be positive and lower than initialMarginFraction",
    );
  }

  return {
    pyramiding: {
      enabled,
      maxEntries: maxEntries as number,
      entryCashFraction,
      entryNotionalFraction,
    },
    margin: { initialMarginFraction, maintenanceMarginFraction },
  };
}

/**
 * Matches pending orders and applies fills to Portfolio. A pending order
 * created on a candle is eligible starting with the next candle. Shorts are
 * collateralized and may be liquidated when maintenance margin is breached.
 * Fees, borrow costs and slippage are not modeled.
 */
export class Executor {
  private readonly config: NormalizedExecutorConfig;
  private readonly portfolio: Portfolio;
  private pendingOrders: PendingExecutorOrder[] = [];
  private unreportedFills: StrategyFillUpdate[] = [];

  constructor(config?: StrategyExecutionConfig) {
    this.config = normalizeExecutorConfig(config);
    this.portfolio = new Portfolio({
      initialCash: INITIAL_CAPITAL,
      initialMarginFraction: this.config.margin.initialMarginFraction,
      maintenanceMarginFraction:
        this.config.margin.maintenanceMarginFraction,
    });
  }

  applyOldState(value: unknown): void {
    if (value === null || value === undefined) {
      this.portfolio.reset();
      this.pendingOrders = [];
      this.unreportedFills = [];
      return;
    }
    if (!isRecord(value)) throw new Error("Persisted executor state is invalid");

    if (value.version === 3) {
      if (!Array.isArray(value.pendingOrders)) {
        throw new Error("Persisted executor pending orders are invalid");
      }
      this.portfolio.applyOldState(value.portfolio);
      this.pendingOrders = value.pendingOrders.map((order) =>
        parsePendingOrder(order, true),
      );
      if (this.pendingOrders.length > MAX_PENDING_ORDERS) {
        throw new Error("Persisted executor has too many pending orders");
      }
      this.unreportedFills = Array.isArray(value.unreportedFills)
        ? value.unreportedFills.map(parseStrategyFillUpdate)
        : [];
      this.validateRestoredOrders();
      return;
    }

    if (value.version === 1 || value.version === 2) {
      const migrated = migrateLegacyState(value);
      this.portfolio.applyOldState(migrated.portfolio);
      this.pendingOrders = migrated.pendingOrders;
      this.unreportedFills = [];
      this.validateRestoredOrders();
      return;
    }
    throw new Error("Persisted executor state has an unsupported version");
  }

  getOldState(): ExecutorState {
    return {
      version: 3,
      portfolio: this.portfolio.getOldState(),
      pendingOrders: this.pendingOrders.map((order) => ({ ...order })),
      unreportedFills: this.unreportedFills.map((fill) => ({ ...fill })),
    };
  }

  portfolioSnapshot(markPrice: number): PortfolioSnapshot {
    return this.portfolio.snapshot(markPrice);
  }

  /**
   * Processes automatic exits, margin liquidation and pending orders before
   * Strategy runs. Returned fills are exposed to Strategy as read-only context.
   */
  processBeforeStrategyAtIndex(
    event: CursorEvent,
    index: number,
    candle: Candle,
  ): BeforeStrategyExecution {
    const indexedEvent = eventAtIndex(event, index, candle);
    const symbol = indexedEvent.state.symbol;
    if (symbol === null) {
      throw new Error("Cannot process orders without a symbol");
    }
    const fills: ExecutionIntent[] = [];
    this.processStopLosses(indexedEvent, index, candle, symbol, fills);
    this.processMarginLiquidation(indexedEvent, index, candle, symbol, fills);
    this.processPendingOrders(indexedEvent, index, candle, symbol, fills);

    const updates = [
      ...this.unreportedFills,
      ...fills.map(toStrategyFillUpdate),
    ];
    this.unreportedFills = [];
    return { fills, updates };
  }

  executeAtIndex(
    event: CursorEvent,
    index: number,
    candle: Candle,
    outputs: readonly StrategyOrderIntent[],
  ): ExecutionIntent[] {
    const indexedEvent = eventAtIndex(event, index, candle);
    const symbol = indexedEvent.state.symbol;
    if (symbol === null) throw new Error("Cannot execute orders without a symbol");
    if (!Number.isFinite(candle.close) || candle.close <= 0) {
      throw new Error("Cannot execute an order at an invalid candle close");
    }

    const fills: ExecutionIntent[] = [];
    const orderIds = new Set<string>();
    for (const output of outputs) {
      const order = this.orderFromIntent(output, index, candle);
      if (orderIds.has(order.id)) {
        throw new Error(
          `Strategy returned duplicate order id '${order.id}' at index ${index}`,
        );
      }
      orderIds.add(order.id);

      if (order.type === "market") {
        this.executeOrder(
          indexedEvent,
          index,
          candle,
          symbol,
          order,
          candle.close,
          fills,
        );
      } else {
        this.queueOrder(order);
      }
    }

    this.unreportedFills.push(...fills.map(toStrategyFillUpdate));
    return fills;
  }

  /** Compatibility helper for Executor callers which do not need Strategy context. */
  update(
    event: CursorEvent,
    outputs: readonly StrategyOrderIntent[],
  ): ExecutionIntent[] {
    const index = event.state.index;
    const candle = event.state.candle;
    if (index === null || candle === null) {
      if (
        outputs.length === 0 &&
        this.portfolio.quantity("long") === 0 &&
        this.portfolio.quantity("short") === 0 &&
        this.pendingOrders.length === 0
      ) {
        return [];
      }
      throw new Error("Cannot process orders without a candle and symbol");
    }
    const before = this.processBeforeStrategyAtIndex(event, index, candle);
    const after = this.executeAtIndex(event, index, candle, outputs);
    return [...before.fills, ...after];
  }

  private validateRestoredOrders(): void {
    const activeIds = new Set<string>();
    for (const order of this.pendingOrders) {
      if (activeIds.has(order.id)) {
        throw new Error("Persisted executor has duplicate pending order ids");
      }
      activeIds.add(order.id);
    }
    for (const side of ["long", "short"] as const) {
      const entries =
        this.portfolio.lots(side).length +
        this.pendingOrders.filter(
          (order) =>
            order.positionSide === side &&
            (order.effect === "open" || order.effect === "add"),
        ).length;
      const maxEntries = this.config.pyramiding.enabled
        ? this.config.pyramiding.maxEntries
        : 1;
      if (entries > maxEntries) {
        throw new Error(
          "Persisted executor exceeds the configured position entry limit",
        );
      }
    }
  }

  private processStopLosses(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    for (const positionSide of ["long", "short"] as const) {
      const triggeredLots = [...this.portfolio.lots(positionSide)]
        .filter((lot) => {
          if (lot.stopLossPrice === null) return false;
          return positionSide === "long"
            ? candle.low <= lot.stopLossPrice
            : candle.high >= lot.stopLossPrice;
        })
        .sort(compareLots);

      for (const lot of triggeredLots) {
        const current = this.portfolio
          .lots(positionSide)
          .find(({ id }) => id === lot.id);
        if (current === undefined || current.stopLossPrice === null) continue;
        const price =
          positionSide === "long"
            ? candle.open > 0 && candle.open < current.stopLossPrice
              ? candle.open
              : current.stopLossPrice
            : candle.open > current.stopLossPrice
              ? candle.open
              : current.stopLossPrice;
        this.executeOrder(
          event,
          index,
          candle,
          symbol,
          autoCloseOrder(current, positionSide, "stop-loss", index, candle),
          price,
          fills,
          "stop-loss",
          current.id,
        );
      }
    }
  }

  private processMarginLiquidation(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    if (this.portfolio.quantity("short") <= EPSILON) return;
    const high = Math.max(candle.high, candle.open);
    const highMark = this.portfolio.snapshot(high);
    if (
      highMark.equity >=
      this.portfolio.maintenanceMarginRequired(high)
    ) {
      return;
    }

    const open = this.portfolio.snapshot(candle.open);
    const openBreaches =
      open.equity <
      this.portfolio.maintenanceMarginRequired(candle.open);
    const liquidationPrice = openBreaches ? candle.open : high;
    const shortLots = [...this.portfolio.lots("short")].sort(compareLots);
    for (const lot of shortLots) {
      this.executeOrder(
        event,
        index,
        candle,
        symbol,
        autoCloseOrder(lot, "short", "margin-liquidation", index, candle),
        liquidationPrice,
        fills,
        "margin-liquidation",
        lot.id,
      );
    }
  }

  private processPendingOrders(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    fills: ExecutionIntent[],
  ): void {
    const queued = [...this.pendingOrders].sort(
      (left, right) =>
        left.createdIndex - right.createdIndex || left.id.localeCompare(right.id),
    );
    const remaining: PendingExecutorOrder[] = [];
    this.pendingOrders = [];

    for (let orderIndex = 0; orderIndex < queued.length; orderIndex += 1) {
      const order = queued[orderIndex]!;
      this.pendingOrders = [...remaining, ...queued.slice(orderIndex + 1)];
      if (
        (order.effect === "reduce" || order.effect === "close") &&
        this.portfolio.quantity(order.positionSide) <= EPSILON
      ) {
        continue;
      }
      const price = pendingOrderFillPrice(order, candle);
      if (price === null) {
        remaining.push(order);
        continue;
      }
      this.executeOrder(
        event,
        index,
        candle,
        symbol,
        order,
        price,
        fills,
      );
    }
    this.pendingOrders = remaining.filter(
      (order) =>
        (order.effect !== "reduce" && order.effect !== "close") ||
        this.portfolio.quantity(order.positionSide) > EPSILON,
    );
  }

  private orderFromIntent(
    intent: StrategyOrderIntent,
    index: number,
    candle: Candle,
  ): ExecutableOrder {
    validateIdentity(intent.id, intent.strategy, intent.timeframe);
    if (intent.id.length > 192) {
      throw new Error("Strategy order id must be at most 192 characters");
    }
    if (
      !Number.isSafeInteger(intent.completedAtIndex) ||
      intent.completedAtIndex !== index
    ) {
      throw new Error(
        "Strategy order completedAtIndex must equal the current cursor",
      );
    }
    const normalized = normalizeStrategyOrderIntent(intent);
    const {
      positionSide,
      effect,
      side,
    } = normalized;

    if (
      intent.type !== "market" &&
      intent.type !== "limit" &&
      intent.type !== "stop"
    ) {
      throw new Error(`Unsupported strategy order type '${String(intent.type)}'`);
    }
    if (intent.quantity !== undefined) {
      requirePositiveFinite(intent.quantity, "order quantity");
    }
    if (intent.cashFraction !== undefined) {
      validateFraction(intent.cashFraction, "cashFraction");
    }
    if (intent.notionalFraction !== undefined) {
      validateFraction(intent.notionalFraction, "notionalFraction");
    }
    if (
      [intent.quantity, intent.cashFraction, intent.notionalFraction].filter(
        (value) => value !== undefined,
      ).length > 1
    ) {
      throw new Error("A strategy order must specify only one sizing mode");
    }
    if (intent.type === "market" && intent.price !== undefined) {
      throw new Error("Market orders must not specify a price");
    }
    if (intent.type !== "market") {
      requirePositiveFinite(intent.price, `${intent.type} order price`);
    }
    if (effect === "reduce" && intent.quantity === undefined) {
      throw new Error("Reduce orders require an exact quantity");
    }
    if (effect === "close" && intent.quantity !== undefined) {
      throw new Error(
        "Close orders cannot specify quantity; use reduce for partial exits",
      );
    }
    if (
      intent.cashFraction !== undefined &&
      (positionSide !== "long" || (effect !== "open" && effect !== "add"))
    ) {
      throw new Error("cashFraction is only valid for long entry orders");
    }
    if (
      intent.notionalFraction !== undefined &&
      (positionSide !== "short" || (effect !== "open" && effect !== "add"))
    ) {
      throw new Error(
        "notionalFraction is only valid for short entry orders",
      );
    }
    if (intent.stopLossPercent !== undefined) {
      validateStopLossPercent(intent.stopLossPercent, positionSide);
      if (effect !== "open" && effect !== "add") {
        throw new Error("stopLossPercent is only valid for position entries");
      }
    }
    for (const [name, value] of [
      ["fastValue", intent.fastValue],
      ["slowValue", intent.slowValue],
    ] as const) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new Error(`Strategy order has invalid ${name}`);
      }
    }

    return {
      id: `order:${index}:${intent.strategy}:${intent.id}`,
      signalId: intent.id,
      strategy: intent.strategy,
      side,
      effect,
      positionSide,
      type: intent.type,
      timeframe: intent.timeframe,
      createdIndex: index,
      createdTimestamp: candle.timestamp,
      ...(intent.quantity === undefined ? {} : { quantity: intent.quantity }),
      ...(intent.cashFraction === undefined
        ? {}
        : { cashFraction: intent.cashFraction }),
      ...(intent.notionalFraction === undefined
        ? {}
        : { notionalFraction: intent.notionalFraction }),
      ...(intent.price === undefined ? {} : { price: intent.price }),
      ...(intent.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: intent.stopLossPercent }),
    };
  }

  private queueOrder(order: ExecutableOrder): void {
    if (this.pendingOrders.some(({ id }) => id === order.id)) return;
    if (this.pendingOrders.length >= MAX_PENDING_ORDERS) {
      throw new Error(
        `Executor cannot keep more than ${MAX_PENDING_ORDERS} pending orders`,
      );
    }
    if (order.effect === "open" || order.effect === "add") {
      if (!this.canOpenEntry(order)) return;
    } else if (this.portfolio.quantity(order.positionSide) <= EPSILON) {
      return;
    }
    if (order.type === "market" || order.price === undefined) {
      throw new Error("Only priced limit or stop orders can be queued");
    }
    this.pendingOrders.push({
      id: order.id,
      signalId: order.signalId,
      strategy: order.strategy,
      side: order.side,
      effect: order.effect,
      positionSide: order.positionSide,
      type: order.type,
      timeframe: order.timeframe,
      price: order.price,
      createdIndex: order.createdIndex,
      createdTimestamp: order.createdTimestamp,
      ...(order.quantity === undefined ? {} : { quantity: order.quantity }),
      ...(order.cashFraction === undefined
        ? {}
        : { cashFraction: order.cashFraction }),
      ...(order.notionalFraction === undefined
        ? {}
        : { notionalFraction: order.notionalFraction }),
      ...(order.stopLossPercent === undefined
        ? {}
        : { stopLossPercent: order.stopLossPercent }),
    });
  }

  private executeOrder(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
    onlyLotId?: string,
  ): void {
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error("Cannot execute an order at an invalid price");
    }
    if (order.effect === "open" || order.effect === "add") {
      this.executeEntry(event, index, candle, symbol, order, price, fills, reason);
      return;
    }
    this.executeExit(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      fills,
      reason,
      onlyLotId,
    );
  }

  private executeEntry(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
  ): void {
    if (!this.canOpenEntry(order)) return;
    const quantity = this.resolveEntryQuantity(order, price);
    if (quantity === null) return;
    if (
      order.positionSide === "long"
        ? !this.portfolio.canOpenLong(quantity, price)
        : !this.portfolio.canOpenShort(quantity, price)
    ) {
      return;
    }
    const stopLossPrice =
      order.stopLossPercent === undefined
        ? null
        : price * (1 + order.stopLossPercent / 100);
    const lot: PortfolioLot = {
      id: order.id,
      quantity,
      entryPrice: price,
      stopLossPrice,
      entryIndex: index,
      entryTimestamp: candle.timestamp,
      signalId: order.signalId,
      strategy: order.strategy,
      timeframe: order.timeframe,
      reservedCollateral: 0,
    };
    if (!this.portfolio.open(order.positionSide, lot)) return;
    this.recordFill(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      quantity,
      null,
      fills,
      reason,
    );
  }

  private executeExit(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
    onlyLotId?: string,
  ): void {
    const availableQuantity = onlyLotId
      ? this.portfolio
          .lots(order.positionSide)
          .find(({ id }) => id === onlyLotId)?.quantity ?? 0
      : this.portfolio.quantity(order.positionSide);
    const requestedQuantity =
      onlyLotId || order.effect === "close"
        ? availableQuantity
        : (order.quantity ?? availableQuantity);
    const result = this.portfolio.close(
      order.positionSide,
      Math.min(requestedQuantity, availableQuantity),
      price,
      onlyLotId,
    );
    if (result.quantity <= EPSILON) return;
    if (this.portfolio.quantity(order.positionSide) <= EPSILON) {
      this.pendingOrders = this.pendingOrders.filter(
        (pending) =>
          pending.positionSide !== order.positionSide ||
          (pending.effect !== "reduce" && pending.effect !== "close"),
      );
    }
    this.recordFill(
      event,
      index,
      candle,
      symbol,
      order,
      price,
      result.quantity,
      result.realizedPnl,
      fills,
      reason,
    );
  }

  private canOpenEntry(order: ExecutableOrder): boolean {
    const sideQuantity = this.portfolio.quantity(order.positionSide);
    const oppositeSide: PositionSide =
      order.positionSide === "long" ? "short" : "long";
    if (this.portfolio.quantity(oppositeSide) > EPSILON) return false;

    const entryOrders = this.pendingOrders.filter(
      (pending) =>
        pending.positionSide === order.positionSide &&
        (pending.effect === "open" || pending.effect === "add"),
    );
    const maxEntries = this.config.pyramiding.enabled
      ? this.config.pyramiding.maxEntries
      : 1;
    if (this.portfolio.lots(order.positionSide).length + entryOrders.length >= maxEntries) {
      return false;
    }
    if (order.effect === "open") {
      return (
        sideQuantity <= EPSILON &&
        !entryOrders.some((pending) => pending.effect === "open") &&
        this.portfolio.quantity(oppositeSide) <= EPSILON
      );
    }
    return (
      order.effect === "add" &&
      this.config.pyramiding.enabled &&
      sideQuantity > EPSILON
    );
  }

  private resolveEntryQuantity(
    order: ExecutableOrder,
    price: number,
  ): number | null {
    if (order.quantity !== undefined) {
      return order.quantity;
    }
    if (order.positionSide === "long") {
      const cashFraction =
        order.cashFraction ?? this.config.pyramiding.entryCashFraction;
      const allocation = Math.min(
        this.portfolio.availableCash(),
        this.portfolioSnapshot(price).initialCash * cashFraction,
      );
      return allocation > EPSILON ? allocation / price : null;
    }
    const notionalFraction =
      order.notionalFraction ??
      this.config.pyramiding.entryNotionalFraction ?? 1;
    const notional =
      this.portfolioSnapshot(price).initialCash * notionalFraction;
    return notional > EPSILON ? notional / price : null;
  }

  private recordFill(
    event: CursorEvent,
    index: number,
    candle: Candle,
    symbol: string,
    order: ExecutableOrder,
    price: number,
    quantity: number,
    tradePnl: number | null,
    fills: ExecutionIntent[],
    reason?: "stop-loss" | "margin-liquidation",
  ): void {
    const portfolio = this.portfolio.snapshot(price);
    const position = portfolio[order.positionSide];
    const signedQuantity =
      order.positionSide === "long" ? position.quantity : -position.quantity;
    fills.push({
      eventId: `${event.event_id}:${index}:${fills.length}:${order.id}`,
      type: "fill",
      payload: {
        orderId: order.id,
        signalId: order.signalId,
        strategy: order.strategy,
        action: order.side,
        positionSide: order.positionSide,
        effect: order.effect,
        ...(reason === undefined ? {} : { reason }),
        timeframe: order.timeframe,
        symbol,
        index,
        timestamp: candle.timestamp,
        price,
        quantity,
        cash: portfolio.cash,
        availableCash: portfolio.availableCash,
        reservedCollateral: portfolio.reservedCollateral,
        equity: portfolio.equity,
        realizedPnl: portfolio.realizedPnl,
        tradePnl,
        unrealizedPnl: portfolio.unrealizedPnl,
        positionQuantity:
          Math.abs(signedQuantity) <= EPSILON ? null : signedQuantity,
        entryPrice: position.averageEntryPrice,
      },
    });
  }
}

export function createStrategyContext(
  index: number,
  symbol: string,
  candle: Candle,
  portfolio: PortfolioSnapshot,
  fills: readonly StrategyFillUpdate[],
): StrategyContext {
  return {
    index,
    symbol,
    candle: toOhlcvBar(candle),
    portfolio: structuredClone(portfolio),
    fills: fills.map((fill) => ({ ...fill })),
  };
}

export function normalizeStrategyOrderIntent(intent: StrategyOrderIntent): {
  positionSide: PositionSide;
  effect: PositionAction;
  side: OrderSide;
} {
  const hasExplicitPosition =
    intent.positionSide !== undefined || intent.action !== undefined;
  const hasLegacyFields = intent.side !== undefined || intent.effect !== undefined;
  let positionSide: PositionSide;
  let effect: PositionAction;

  if (hasExplicitPosition) {
    if (
      intent.positionSide !== "long" &&
      intent.positionSide !== "short"
    ) {
      throw new Error("Strategy order has an invalid positionSide");
    }
    if (
      intent.action !== "open" &&
      intent.action !== "add" &&
      intent.action !== "reduce" &&
      intent.action !== "close"
    ) {
      throw new Error("Strategy order has an invalid action");
    }
    if (hasLegacyFields) {
      throw new Error(
        "Use either positionSide/action or legacy side/effect, not both",
      );
    }
    positionSide = intent.positionSide;
    effect = intent.action;
  } else {
    if (
      (intent.side !== "buy" && intent.side !== "sell") ||
      (intent.effect !== "open" &&
        intent.effect !== "add" &&
        intent.effect !== "reduce" &&
        intent.effect !== "close")
    ) {
      throw new Error("Strategy order is missing positionSide/action");
    }
    if (
      (intent.side === "buy" &&
        intent.effect !== "open" &&
        intent.effect !== "add") ||
      (intent.side === "sell" &&
        intent.effect !== "reduce" &&
        intent.effect !== "close")
    ) {
      throw new Error(
        `Legacy order effect '${intent.effect}' is incompatible with side '${intent.side}'`,
      );
    }
    positionSide = "long";
    effect = intent.effect;
  }

  return {
    positionSide,
    effect,
    side: transactionSide(positionSide, effect),
  };
}

function transactionSide(
  positionSide: PositionSide,
  effect: PositionAction,
): OrderSide {
  if (positionSide === "long") {
    return effect === "open" || effect === "add" ? "buy" : "sell";
  }
  return effect === "open" || effect === "add" ? "sell" : "buy";
}

function autoCloseOrder(
  lot: PortfolioLot,
  positionSide: PositionSide,
  reason: "stop-loss" | "margin-liquidation",
  index: number,
  candle: Candle,
): ExecutableOrder {
  return {
    id: `${reason}:${lot.id}:${index}`,
    signalId: `${reason}:${lot.signalId}:${index}`,
    strategy: lot.strategy,
    side: transactionSide(positionSide, "reduce"),
    effect: "reduce",
    positionSide,
    type: "market",
    timeframe: lot.timeframe,
    createdIndex: index,
    createdTimestamp: candle.timestamp,
    quantity: lot.quantity,
  };
}

function toStrategyFillUpdate(fill: ExecutionIntent): StrategyFillUpdate {
  const { payload } = fill;
  return {
    orderId: payload.orderId,
    signalId: payload.signalId,
    positionSide: payload.positionSide,
    action: payload.action,
    effect: payload.effect,
    index: payload.index,
    price: payload.price,
    quantity: payload.quantity,
    tradePnl: payload.tradePnl,
    ...(payload.reason === undefined ? {} : { reason: payload.reason }),
  };
}

function initialState(initialCash: number): ExecutorState {
  const portfolio = new Portfolio({
    initialCash,
    initialMarginFraction: 0.5,
    maintenanceMarginFraction: 0.25,
  }).getOldState();
  return {
    version: 3,
    portfolio,
    pendingOrders: [],
    unreportedFills: [],
  };
}

function migrateLegacyState(value: Record<string, unknown>): {
  portfolio: PortfolioState;
  pendingOrders: PendingExecutorOrder[];
} {
  if (value.version === 1) {
    if (
      value.initialCash === undefined &&
      value.cash === undefined &&
      value.position === undefined &&
      value.realizedPnl === undefined &&
      value.closedTrades === undefined
    ) {
      const empty = initialState(INITIAL_CAPITAL);
      return { portfolio: empty.portfolio, pendingOrders: [] };
    }
    const initialCash = requirePositiveFinite(value.initialCash, "initialCash");
    const cash = requireFiniteNumber(value.cash, "cash");
    const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
    const closedTrades = requireClosedTrades(value.closedTrades);
    if (initialCash !== INITIAL_CAPITAL) {
      throw new Error("Persisted executor initial cash is unsupported");
    }
    const legacyLot =
      value.position === null || value.position === undefined
        ? []
        : [parseLegacyLot(value.position, `legacy:${getSignalId(value.position)}`)];
    return {
      portfolio: legacyPortfolio(initialCash, cash, legacyLot, realizedPnl, closedTrades),
      pendingOrders: [],
    };
  }

  const initialCash = requirePositiveFinite(value.initialCash, "initialCash");
  const cash = requireFiniteNumber(value.cash, "cash");
  const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
  const closedTrades = requireClosedTrades(value.closedTrades);
  if (
    initialCash !== INITIAL_CAPITAL ||
    !Array.isArray(value.lots) ||
    !Array.isArray(value.pendingOrders) ||
    value.lots.length > MAX_PYRAMIDING_ENTRIES ||
    value.pendingOrders.length > MAX_PENDING_ORDERS
  ) {
    throw new Error("Persisted executor state has invalid balances or collections");
  }
  const lots = value.lots.map((lot) => parseLegacyLot(lot, undefined));
  const pendingOrders = value.pendingOrders.map((order) =>
    parsePendingOrder(order, false),
  );
  return {
    portfolio: legacyPortfolio(initialCash, cash, lots, realizedPnl, closedTrades),
    pendingOrders,
  };
}

function legacyPortfolio(
  initialCash: number,
  cash: number,
  longLots: PortfolioLot[],
  realizedPnl: number,
  closedTrades: number,
): PortfolioState {
  return {
    version: 1,
    initialCash,
    cash,
    reservedCollateral: 0,
    longLots: longLots.map((lot) => ({ ...lot, reservedCollateral: 0 })),
    shortLots: [],
    realizedPnl,
    closedTrades,
  };
}

function parseLegacyLot(value: unknown, fallbackId: string | undefined): PortfolioLot {
  if (!isRecord(value)) throw new Error("Persisted executor position is invalid");
  const signalId = requireString(value.signalId, "position signalId");
  const id =
    typeof value.id === "string" && value.id.trim()
      ? value.id
      : fallbackId ?? `legacy:${signalId}`;
  const quantity = requirePositiveFinite(value.quantity, "position quantity");
  const entryPrice = requirePositiveFinite(value.entryPrice, "position entryPrice");
  const stopLossPrice =
    value.stopLossPrice === null || value.stopLossPrice === undefined
      ? null
      : requirePositiveFinite(value.stopLossPrice, "position stopLossPrice");
  const entryIndex = value.entryIndex;
  const entryTimestamp = value.entryTimestamp;
  if (
    (stopLossPrice !== null && stopLossPrice >= entryPrice) ||
    !Number.isSafeInteger(entryIndex) ||
    (entryIndex as number) < 0 ||
    !Number.isSafeInteger(entryTimestamp)
  ) {
    throw new Error("Persisted executor position is invalid");
  }
  return {
    id,
    quantity,
    entryPrice,
    stopLossPrice,
    entryIndex: entryIndex as number,
    entryTimestamp: entryTimestamp as number,
    signalId,
    strategy: requireString(value.strategy, "position strategy"),
    timeframe: requireString(value.timeframe, "position timeframe"),
    reservedCollateral: 0,
  };
}

function parsePendingOrder(
  value: unknown,
  requiresPositionSide: boolean,
): PendingExecutorOrder {
  if (!isRecord(value)) throw new Error("Persisted pending order is invalid");
  const side = value.side;
  const effect = value.effect;
  if (
    (side !== "buy" && side !== "sell") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close") ||
    (value.type !== "limit" && value.type !== "stop")
  ) {
    throw new Error("Persisted pending order has invalid side, effect or type");
  }
  const positionSide = requiresPositionSide
    ? value.positionSide
    : "long";
  if (positionSide !== "long" && positionSide !== "short") {
    throw new Error("Persisted pending order has invalid positionSide");
  }
  const transaction = transactionSide(positionSide, effect);
  if (transaction !== side) {
    throw new Error("Persisted pending order side does not match its position action");
  }
  const price = requirePositiveFinite(value.price, "pending order price");
  const createdIndex = value.createdIndex;
  const createdTimestamp = value.createdTimestamp;
  if (
    !Number.isSafeInteger(createdIndex) ||
    (createdIndex as number) < 0 ||
    !Number.isSafeInteger(createdTimestamp)
  ) {
    throw new Error("Persisted pending order has invalid creation position");
  }
  const quantity =
    value.quantity === undefined
      ? undefined
      : requirePositiveFinite(value.quantity, "pending order quantity");
  const cashFraction =
    value.cashFraction === undefined
      ? undefined
      : validateFraction(value.cashFraction, "pending order cashFraction");
  const notionalFraction =
    value.notionalFraction === undefined
      ? undefined
      : validateFraction(value.notionalFraction, "pending order notionalFraction");
  if (
    [quantity, cashFraction, notionalFraction].filter(
      (item) => item !== undefined,
    ).length > 1
  ) {
    throw new Error("Persisted pending order has multiple sizing modes");
  }
  if (effect === "reduce" && quantity === undefined) {
    throw new Error("Persisted reduce order has no quantity");
  }
  if (effect === "close" && quantity !== undefined) {
    throw new Error("Persisted close order cannot specify quantity");
  }
  if (cashFraction !== undefined && positionSide !== "long") {
    throw new Error("Persisted short order cannot use cashFraction");
  }
  if (notionalFraction !== undefined && positionSide !== "short") {
    throw new Error("Persisted long order cannot use notionalFraction");
  }
  const stopLossPercent =
    value.stopLossPercent === undefined
      ? undefined
      : validateStopLossPercent(value.stopLossPercent, positionSide);

  return {
    id: requireString(value.id, "pending order id"),
    signalId: requireString(value.signalId, "pending order signalId"),
    strategy: requireString(value.strategy, "pending order strategy"),
    side,
    effect,
    positionSide,
    type: value.type,
    timeframe: requireString(value.timeframe, "pending order timeframe"),
    price,
    createdIndex: createdIndex as number,
    createdTimestamp: createdTimestamp as number,
    ...(quantity === undefined ? {} : { quantity }),
    ...(cashFraction === undefined ? {} : { cashFraction }),
    ...(notionalFraction === undefined ? {} : { notionalFraction }),
    ...(stopLossPercent === undefined ? {} : { stopLossPercent }),
  };
}

function parseStrategyFillUpdate(value: unknown): StrategyFillUpdate {
  if (!isRecord(value)) throw new Error("Persisted strategy fill is invalid");
  const positionSide = value.positionSide;
  const action = value.action;
  const effect = value.effect;
  const reason = value.reason;
  if (
    (positionSide !== "long" && positionSide !== "short") ||
    (action !== "buy" && action !== "sell") ||
    (effect !== "open" &&
      effect !== "add" &&
      effect !== "reduce" &&
      effect !== "close") ||
    (reason !== undefined &&
      reason !== "stop-loss" &&
      reason !== "margin-liquidation") ||
    !Number.isSafeInteger(value.index)
  ) {
    throw new Error("Persisted strategy fill is invalid");
  }
  const side = transactionSide(positionSide, effect);
  if (action !== side) throw new Error("Persisted strategy fill side is inconsistent");
  return {
    orderId: requireString(value.orderId, "strategy fill orderId"),
    signalId: requireString(value.signalId, "strategy fill signalId"),
    positionSide,
    action,
    effect,
    index: value.index as number,
    price: requirePositiveFinite(value.price, "strategy fill price"),
    quantity: requirePositiveFinite(value.quantity, "strategy fill quantity"),
    tradePnl:
      value.tradePnl === null
        ? null
        : requireFiniteNumber(value.tradePnl, "strategy fill tradePnl"),
    ...(reason === undefined ? {} : { reason }),
  };
}

function pendingOrderFillPrice(
  order: PendingExecutorOrder,
  candle: Candle,
): number | null {
  if (order.type === "limit") {
    if (order.side === "buy" && candle.low <= order.price) {
      return candle.open < order.price ? candle.open : order.price;
    }
    if (order.side === "sell" && candle.high >= order.price) {
      return candle.open > order.price ? candle.open : order.price;
    }
    return null;
  }
  if (order.side === "buy" && candle.high >= order.price) {
    return candle.open > order.price ? candle.open : order.price;
  }
  if (order.side === "sell" && candle.low <= order.price) {
    return candle.open < order.price ? candle.open : order.price;
  }
  return null;
}

function validateIdentity(id: string, strategy: string, timeframe: string): void {
  if (!id.trim() || !strategy.trim() || !timeframe.trim()) {
    throw new Error("Strategy output is missing its identity");
  }
  if (id.length > 256 || strategy.length > 128 || timeframe.length > 32) {
    throw new Error("Strategy output identity exceeds its maximum length");
  }
}

function validateFraction(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > 1
  ) {
    throw new Error(`${name} must be greater than 0 and at most 1`);
  }
  return value;
}

function validateStopLossPercent(
  value: unknown,
  positionSide: PositionSide,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (positionSide === "long" && (value >= 0 || value <= -100)) ||
    (positionSide === "short" && (value <= 0 || value >= 100))
  ) {
    throw new Error(
      positionSide === "long"
        ? "Long stopLossPercent must be between -100 and 0"
        : "Short stopLossPercent must be between 0 and 100",
    );
  }
  return value;
}

function requirePositiveFinite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Persisted executor ${name} is invalid`);
  }
  return value;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Persisted executor ${name} is invalid`);
  }
  return value;
}

function requireClosedTrades(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error("Persisted executor closedTrades is invalid");
  }
  return value as number;
}

function getSignalId(value: unknown): string {
  if (!isRecord(value) || typeof value.signalId !== "string") {
    throw new Error("Persisted executor position has no signalId");
  }
  return value.signalId;
}

function compareLots(left: PortfolioLot, right: PortfolioLot): number {
  return left.entryIndex - right.entryIndex || left.id.localeCompare(right.id);
}

function eventAtIndex(
  event: CursorEvent,
  index: number,
  candle: Candle,
): CursorEvent {
  return {
    ...event,
    state: {
      ...event.state,
      index,
      candle,
      can_prev: index > 0,
      can_next: index + 1 < event.state.size,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/indicators/series/ohlcSeries.ts
````typescript
import type {
  ChartEngine,
  MainPane,
  PriceTag,
  SeriesDefinition,
} from 'open-charts'
import type { OhlcvBar } from './types.js'

export interface OhlcParams {
  bullColor: string
  bearColor: string
}

export interface OhlcTooltipRow {
  label: string
  value: string
  color: string
}

export interface OhlcSeriesConfig {
  id: string
  label: string
  color: string
  layer: 'background' | 'foreground'
  priceTagColor: string
  params?: Partial<OhlcParams>
}

/**
 * Candlestick series for open-charts.
 * Renders OHLC only; the `volume` field is intentionally ignored.
 */
export function OhlcSeries(
  config: OhlcSeriesConfig,
): SeriesDefinition<OhlcvBar, OhlcvBar, OhlcParams, OhlcTooltipRow> {
  const params: OhlcParams = {
    bullColor: config.params?.bullColor ?? '#089981',
    bearColor: config.params?.bearColor ?? '#F23645',
  }

  return {
    id: config.id,
    label: config.label,
    color: config.color,
    layer: config.layer,
    priceTagColor: config.priceTagColor,
    params,

    compute(data: readonly OhlcvBar[]): OhlcvBar[] {
      return [...data]
    },

    updateIncremental(
      data: readonly OhlcvBar[],
      values: OhlcvBar[],
      isNewBar: boolean,
    ): void {
      const bar = data[data.length - 1]
      if (!bar) return

      if (isNewBar || values.length === 0) {
        values.push(bar)
      } else {
        values[values.length - 1] = bar
      }
    },

    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
      renderParams: OhlcParams,
      priceMin: number,
      priceMax: number,
    ): void {
      const barWidth = Math.max(1, Math.round(engine.barWidth) - 1)
      const halfWidth = Math.max(1, Math.floor(barWidth / 2))

      const start = Math.max(0, engine.viewStart)
      const end = Math.min(engine.viewEnd, values.length)

      ctx.save()

      for (let i = start; i < end; i++) {
        const bar = values[i]
        if (!bar) continue

        const x = Math.round(engine.utils.xOf(i))
        const color = bar.close >= bar.open
          ? renderParams.bullColor
          : renderParams.bearColor

        const yHigh = Math.round(
          engine.utils.yOf(bar.high, pane, priceMin, priceMax),
        )
        const yLow = Math.round(
          engine.utils.yOf(bar.low, pane, priceMin, priceMax),
        )
        const yOpen = Math.round(
          engine.utils.yOf(bar.open, pane, priceMin, priceMax),
        )
        const yClose = Math.round(
          engine.utils.yOf(bar.close, pane, priceMin, priceMax),
        )

        ctx.strokeStyle = color
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(x + 0.5, yHigh)
        ctx.lineTo(x + 0.5, yLow)
        ctx.stroke()

        const top = Math.min(yOpen, yClose)
        const height = Math.max(1, Math.abs(yClose - yOpen))

        if (barWidth >= 2) {
          ctx.fillStyle = color
          ctx.fillRect(x - halfWidth + 1, top, barWidth - 1, height)
        } else {
          ctx.beginPath()
          ctx.moveTo(x + 0.5, top)
          ctx.lineTo(x + 0.5, top + height)
          ctx.stroke()
        }
      }

      ctx.restore()
    },

    tooltipRow(values: readonly OhlcvBar[], index: number): OhlcTooltipRow | null {
      const bar = values[index]
      if (!bar) return null

      return {
        label: 'OHLC',
        value: `O:${bar.open.toFixed(2)} H:${bar.high.toFixed(2)} L:${bar.low.toFixed(2)} C:${bar.close.toFixed(2)}`,
        color: bar.close >= bar.open ? params.bullColor : params.bearColor,
      }
    },

    priceTags(
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
    ): readonly PriceTag[] {
      const last = values[values.length - 1]
      if (!last) return []

      return [
        {
          value: last.close,
          color: config.priceTagColor,
          label: '',
        },
      ]
    },

    valueRange(
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
      start: number,
      end: number,
    ) {
      let lo = Infinity
      let hi = -Infinity

      const from = Math.max(0, start)
      const to = Math.min(end, values.length)

      for (let i = from; i < to; i++) {
        const bar = values[i]
        if (!bar) continue

        lo = Math.min(lo, bar.low)
        hi = Math.max(hi, bar.high)
      }

      if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
        return { lo: 0, hi: 1 }
      }

      return { lo, hi }
    },

    legend(
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
      index: number,
      legendParams: OhlcParams,
    ) {
      const bar = values[index]
      if (!bar) return []

      const color = bar.close >= bar.open
        ? legendParams.bullColor
        : legendParams.bearColor
      const pct = ((bar.close - bar.open) / bar.open) * 100

      return [
        { label: 'O', value: bar.open.toFixed(2), color },
        { label: 'H', value: bar.high.toFixed(2), color },
        { label: 'L', value: bar.low.toFixed(2), color },
        { label: 'C', value: bar.close.toFixed(2), color },
        {
          label: '%',
          value: `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`,
          color,
        },
      ]
    },
  }
}
````

## File: src/indicators/series/open-charts.d.ts
````typescript
/**
 * The engine only needs the chart contract for type-checking the shared
 * series files. These imports are type-only; the server never loads a DOM or
 * a chart runtime.
 */
declare module "open-charts" {
  export interface TimePoint {
    time: number;
  }

  export interface MainPane {
    [key: string]: unknown;
  }

  export interface PriceTag {
    value: number;
    color: string;
    label: string;
  }

  export interface LegendItem {
    label: string;
    value: string;
    color: string;
  }

  export interface ChartEngine {
    viewStart: number;
    viewEnd: number;
    barWidth: number;
    utils: {
      xOf(index: number): number;
      yOf(
        value: number,
        pane: MainPane,
        priceMin: number,
        priceMax: number,
      ): number;
    };
  }

  export interface SeriesDefinition<
    TData extends TimePoint,
    TValue,
    TParams = Record<string, unknown>,
    TTooltip = unknown,
  > {
    id: string;
    label: string;
    color: string;
    layer: "background" | "foreground";
    priceTagColor: string;
    params: TParams;
    compute(data: readonly TData[], params: TParams): TValue[];
    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      data: readonly TData[],
      values: readonly TValue[],
      params: TParams,
      priceMin: number,
      priceMax: number,
    ): void;
    updateIncremental?(
      data: readonly TData[],
      values: TValue[],
      isNewBar: boolean,
      params: TParams,
    ): void;
    tooltipRow(values: readonly TValue[], index: number): TTooltip | null;
    priceTags(
      data: readonly TData[],
      values: readonly TValue[],
    ): readonly PriceTag[];
    valueRange?(
      data: readonly TData[],
      values: readonly TValue[],
      start: number,
      end: number,
      params: TParams,
    ): { lo: number; hi: number } | null;
    legend(
      data: readonly TData[],
      values: readonly TValue[],
      index: number,
      params: TParams,
    ): readonly LegendItem[];
  }

  export type AnySeriesDefinition = SeriesDefinition<any, any, any, any>;
}
````

## File: src/indicators/series/types.ts
````typescript
import type { IndicatorVisual } from "@open-charts/visual";

/** OHLCV data shared by the engine calculations and chart renderers. */
export interface OhlcvBar {
  /** Unix timestamp in seconds, as expected by open-charts. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type IndicatorMarkerPosition = "aboveBar" | "belowBar" | "atPrice";
export type IndicatorMarkerShape =
  | "arrowUp"
  | "arrowDown"
  | "circle"
  | "diamond";
export type IndicatorMarkerVariant = "filled" | "outline";

/** JSON-serializable marker properties emitted by an indicator update. */
export interface IndicatorMarkerDefinition {
  position: IndicatorMarkerPosition;
  shape: IndicatorMarkerShape;
  color: string;
  price?: number;
  label?: string;
  variant?: IndicatorMarkerVariant;
  offset?: number;
}

export interface IndicatorMarker extends IndicatorMarkerDefinition {
  id: string;
  name: string;
  timeframe: string;
  completedAtIndex: number;
}

export interface IndicatorUpdateResult {
  values: IndicatorValueOutput[];
  markers: IndicatorMarker[];
}

export interface IndicatorValueOutput {
  name: string;
  timeframe: string;
  value: number | null;
  completedAtIndex: number;
}

/**
 * Stateful OHLCV calculation used by the backtest engine.
 *
 * Each calculator belongs to exactly one timeframe. The engine routes bars
 * from that timeframe only; the calculation receives OHLCV data and its own
 * persisted state.
 */
export interface OhlcvIndicatorCalculator {
  readonly name: string;
  readonly timeframe: string;
  readonly visual?: IndicatorVisual;
  update(
    bar: OhlcvBar,
    previousState: unknown,
  ): {
    value: number | null;
    state: unknown;
    markers?: readonly IndicatorMarkerDefinition[];
  };
}
````

## File: src/indicators/catalog.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import {
  createChartSeries,
  type OhlcvBar,
} from "./catalog.js";

const bars: OhlcvBar[] = [
  { time: 0, open: 100, high: 102, low: 99, close: 101, volume: 10 },
  { time: 60, open: 101, high: 104, low: 100, close: 103, volume: 12 },
  { time: 120, open: 103, high: 105, low: 102, close: 104, volume: 11 },
];

test("the default chart contains only the hardcoded OHLC series", () => {
  const chartSeries = createChartSeries();

  assert.deepEqual(chartSeries.map(({ id, timeframe }) => ({ id, timeframe })), [
    { id: "ohlc-1m", timeframe: "1m" },
  ]);
});

test("OHLC chart values can append and replace the latest bar incrementally", () => {
  const definition = createChartSeries()[0]!.definition;
  const values = definition.compute([], definition.params);
  const firstBar = bars[0]!;
  const correctedBar = { ...firstBar, close: 99 };

  definition.updateIncremental?.(
    [firstBar],
    values,
    true,
    definition.params,
  );
  definition.updateIncremental?.(
    [correctedBar],
    values,
    false,
    definition.params,
  );

  assert.deepEqual(values, [correctedBar]);
});
````

## File: src/indicators/catalog.ts
````typescript
import type { AnySeriesDefinition } from "open-charts";

import { OhlcSeries } from "./series/ohlcSeries.js";

export interface BacktestChartEntry {
  id: string;
  timeframe: string;
  create: () => AnySeriesDefinition;
}

export type { OhlcvBar } from "./series/types.js";

/** Source OHLCV timeframe; this is available from the first cursor step. */
export const DEFAULT_CHART_TIMEFRAME = "1m";

/**
 * The default OHLC chart definition is shared with the UI.
 */
const chartSeries: readonly BacktestChartEntry[] = [
  {
    id: `ohlc-${DEFAULT_CHART_TIMEFRAME}`,
    timeframe: DEFAULT_CHART_TIMEFRAME,
    create: () =>
      OhlcSeries({
        id: `ohlc-${DEFAULT_CHART_TIMEFRAME}`,
        label: `OHLC · ${DEFAULT_CHART_TIMEFRAME}`,
        color: "#089981",
        layer: "background",
        priceTagColor: "#2962FF",
      }) as AnySeriesDefinition,
  },
];

/** Creates the hardcoded default OHLC series. */
export function createChartSeries(): Array<{
  id: string;
  timeframe: string;
  definition: AnySeriesDefinition;
}> {
  const ids = new Set<string>();
  return chartSeries.map(({ id, timeframe, create }) => {
    if (ids.has(id)) {
      throw new Error(`Duplicate chart series '${id}' in backtest catalog`);
    }
    ids.add(id);
    const definition = create();
    if (definition.id !== id) {
      throw new Error(
        `Chart '${definition.id}' does not match catalog id '${id}'`,
      );
    }
    return { id, timeframe, definition };
  });
}
````

## File: src/indicators/indicators.ts
````typescript
import type { CompletedBar } from "../aggregator/candle-aggregator.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";
import type {
  IndicatorMarker,
  IndicatorMarkerDefinition,
  IndicatorUpdateResult,
  OhlcvBar,
  OhlcvIndicatorCalculator,
} from "./series/types.js";

export interface IndicatorValue {
  name: string;
  timeframe: string;
  value: number | null;
  completedAtIndex: number;
}

export interface IndicatorState {
  version: 2;
  configuredIndicators?: Array<{ name: string; timeframe: string }>;
  latestByIndicatorAndTimeframe: Record<string, Record<string, IndicatorValue>>;
  updaterStates: Record<string, unknown>;
}

interface LegacyIndicatorState {
  version: 1;
  latestByTimeframe: Record<string, IndicatorValue>;
}

/** Calculation contract shared with the backtest catalog. */
export type IndicatorUpdater = OhlcvIndicatorCalculator;

type UpdaterStatesByTimeframe = Record<
  string,
  Record<string, unknown> | null
>;

export class Indicators {
  private latestByIndicatorAndTimeframe: Record<
    string,
    Record<string, IndicatorValue>
  > = {};
  /** Serialized independently per timeframe for each indicator's state. */
  private updaterStates: UpdaterStatesByTimeframe = {};
  private readonly updatersByTimeframe = new Map<
    string,
    IndicatorUpdater[]
  >();
  private readonly timeframesByIndicator = new Map<string, Set<string>>();

  constructor(
    updaters: readonly IndicatorUpdater[] = [],
  ) {
    const names = new Set<string>();
    for (const updater of updaters) {
      const { name, timeframe } = updater;
      const key = `${name}:${timeframe}`;
      if (!name || !timeframe || names.has(key)) {
        throw new Error(
          "Indicator updater names must be non-empty and unique per timeframe",
        );
      }
      names.add(key);
      const timeframes =
        this.timeframesByIndicator.get(name) ?? new Set<string>();
      timeframes.add(timeframe);
      this.timeframesByIndicator.set(name, timeframes);
      const timeframeUpdaters = this.updatersByTimeframe.get(timeframe) ?? [];
      timeframeUpdaters.push(updater);
      this.updatersByTimeframe.set(timeframe, timeframeUpdaters);
    }
  }

  applyOldState(
    state: IndicatorState | LegacyIndicatorState | null | undefined,
  ): void {
    if (state === null || state === undefined) {
      this.reset();
      return;
    }

    if (state.version === 1) {
      if (!isIndicatorValuesByTimeframe(state.latestByTimeframe)) {
        throw new Error("Persisted indicator state is invalid");
      }
      // Version 1 only stored the now-removed bar-change-percent metric.
      this.latestByIndicatorAndTimeframe = {};
      this.resetUpdaterStates();
      return;
    }

    if (
      state.version !== 2 ||
      !isLatestByIndicatorAndTimeframe(state.latestByIndicatorAndTimeframe) ||
      !isRecord(state.updaterStates)
    ) {
      throw new Error("Persisted indicator state is invalid");
    }

    this.latestByIndicatorAndTimeframe = Object.fromEntries(
      [...this.timeframesByIndicator].flatMap(([name, timeframes]) => {
        const values = state.latestByIndicatorAndTimeframe[name];
        if (values === undefined) return [];
        const allowedValues = Object.fromEntries(
          Object.entries(values).filter(([timeframe]) =>
            timeframes.has(timeframe),
          ),
        );
        return Object.keys(allowedValues).length === 0
          ? []
          : [[name, structuredClone(allowedValues)]];
      }),
    );
    this.restoreUpdaterStates(state.updaterStates);
  }

  getOldState(): IndicatorState {
    return {
      version: 2,
      configuredIndicators: [...this.timeframesByIndicator].flatMap(
        ([name, timeframes]) =>
          [...timeframes].map((timeframe) => ({ name, timeframe })),
      ),
      latestByIndicatorAndTimeframe: structuredClone(
        this.latestByIndicatorAndTimeframe,
      ),
      updaterStates: Object.fromEntries(
        [...this.timeframesByIndicator.keys()].map((name) => [
          name,
          structuredClone(this.updaterStates[name] ?? null),
        ]),
      ),
    };
  }

  updateSourceBar(bar: OhlcvBar, completedAtIndex: number): IndicatorValue[] {
    return this.updateSourceBarWithMarkers(bar, completedAtIndex).values;
  }

  updateSourceBarWithMarkers(
    bar: OhlcvBar,
    completedAtIndex: number,
  ): IndicatorUpdateResult {
    return this.updateBar(bar, "1m", completedAtIndex);
  }

  update(completedBars: readonly CompletedBar[]): IndicatorValue[] {
    return this.updateWithMarkers(completedBars).values;
  }

  updateWithMarkers(
    completedBars: readonly CompletedBar[],
  ): IndicatorUpdateResult {
    const values: IndicatorValue[] = [];
    const markers: IndicatorMarker[] = [];
    for (const completedBar of completedBars) {
      const update = this.updateBar(
        toOhlcvBar(completedBar.candle),
        completedBar.timeframe,
        completedBar.completedAtIndex,
      );
      values.push(...update.values);
      markers.push(...update.markers);
    }
    return { values, markers };
  }

  private updateBar(
    bar: OhlcvBar,
    timeframe: string,
    completedAtIndex: number,
  ): IndicatorUpdateResult {
    const values: IndicatorValue[] = [];
    const markers: IndicatorMarker[] = [];
    for (const updater of this.updatersByTimeframe.get(timeframe) ?? []) {
      const statesByTimeframe = (this.updaterStates[updater.name] ??= {});
      const { value, state, markers: definitions } = updater.update(
        bar,
        statesByTimeframe[timeframe] ?? null,
      );
      statesByTimeframe[timeframe] = cloneJsonState(state, updater.name);

      const indicatorValue: IndicatorValue = {
        name: updater.name,
        timeframe,
        value,
        completedAtIndex,
      };
      const latestForIndicator =
        (this.latestByIndicatorAndTimeframe[updater.name] ??= {});
      latestForIndicator[timeframe] = indicatorValue;
      values.push(indicatorValue);
      markers.push(
        ...normalizeIndicatorMarkers(
          definitions,
          updater.name,
          timeframe,
          completedAtIndex,
        ),
      );
    }
    return { values, markers };
  }

  private restoreUpdaterStates(savedStates: Record<string, unknown>): void {
    this.resetUpdaterStates();
    for (const [name, timeframes] of this.timeframesByIndicator) {
      const savedState = savedStates[name];
      if (savedState === null || savedState === undefined) continue;
      if (!isRecord(savedState)) {
        throw new Error(`Persisted ${name} state is invalid`);
      }
      this.updaterStates[name] = Object.fromEntries(
        Object.entries(savedState)
          .filter(([timeframe]) => timeframes.has(timeframe))
          .map(([timeframe, value]) => [timeframe, structuredClone(value)]),
      );
    }
  }

  private reset(): void {
    this.latestByIndicatorAndTimeframe = {};
    this.resetUpdaterStates();
  }

  private resetUpdaterStates(): void {
    this.updaterStates = Object.fromEntries(
      [...this.timeframesByIndicator.keys()].map((name) => [name, null]),
    );
  }
}

const MAX_MARKERS_PER_INDICATOR_UPDATE = 16;
const MAX_MARKER_TEXT_LENGTH = 128;

function normalizeIndicatorMarkers(
  definitions: readonly IndicatorMarkerDefinition[] | undefined,
  name: string,
  timeframe: string,
  completedAtIndex: number,
): IndicatorMarker[] {
  if (definitions === undefined) return [];
  if (
    !Array.isArray(definitions) ||
    definitions.length > MAX_MARKERS_PER_INDICATOR_UPDATE
  ) {
    throw new Error(
      `Indicator '${name}' must return at most ${MAX_MARKERS_PER_INDICATOR_UPDATE} markers per update`,
    );
  }

  return definitions.map((definition, index) => {
    if (
      !isRecord(definition) ||
      !isMarkerPosition(definition.position) ||
      !isMarkerShape(definition.shape) ||
      typeof definition.color !== "string" ||
      definition.color.trim().length === 0 ||
      definition.color.length > MAX_MARKER_TEXT_LENGTH ||
      (definition.label !== undefined &&
        (typeof definition.label !== "string" ||
          definition.label.length > MAX_MARKER_TEXT_LENGTH)) ||
      (definition.variant !== undefined &&
        !isMarkerVariant(definition.variant)) ||
      (definition.price !== undefined &&
        !isFiniteNumber(definition.price)) ||
      (definition.position === "atPrice" &&
        !isFiniteNumber(definition.price)) ||
      (definition.offset !== undefined &&
        (!isFiniteNumber(definition.offset) ||
          Math.abs(definition.offset) > 1_000))
    ) {
      throw new Error(`Indicator '${name}' returned an invalid marker`);
    }

    return {
      id: `indicator:${name}:${timeframe}:${completedAtIndex}:${index}`,
      name,
      timeframe,
      completedAtIndex,
      position: definition.position,
      shape: definition.shape,
      color: definition.color,
      ...(definition.price === undefined ? {} : { price: definition.price }),
      ...(definition.label === undefined ? {} : { label: definition.label }),
      ...(definition.variant === undefined
        ? {}
        : { variant: definition.variant }),
      ...(definition.offset === undefined ? {} : { offset: definition.offset }),
    };
  });
}

function isMarkerPosition(
  value: unknown,
): value is IndicatorMarkerDefinition["position"] {
  return value === "aboveBar" || value === "belowBar" || value === "atPrice";
}

function isMarkerShape(
  value: unknown,
): value is IndicatorMarkerDefinition["shape"] {
  return (
    value === "arrowUp" ||
    value === "arrowDown" ||
    value === "circle" ||
    value === "diamond"
  );
}

function isMarkerVariant(
  value: unknown,
): value is NonNullable<IndicatorMarkerDefinition["variant"]> {
  return value === "filled" || value === "outline";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJsonState(value: unknown, name: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`Persisted ${name} state must be JSON serializable`);
  }
}

function isLatestByIndicatorAndTimeframe(
  value: unknown,
): value is Record<string, Record<string, IndicatorValue>> {
  return (
    isRecord(value) &&
    Object.values(value).every(isIndicatorValuesByTimeframe)
  );
}

function isIndicatorValuesByTimeframe(
  value: unknown,
): value is Record<string, IndicatorValue> {
  return isRecord(value) && Object.values(value).every(isIndicatorValue);
}

function isIndicatorValue(value: unknown): value is IndicatorValue {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.timeframe === "string" &&
    (typeof value.value === "number" || value.value === null) &&
    Number.isSafeInteger(value.completedAtIndex)
  );
}
````

## File: src/pipeline/on-event.test.ts
````typescript
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Aggregator } from "../aggregator/aggregator.js";
import type { CompletedBar } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import { Executor } from "../executor/executor.js";
import { Indicators, type IndicatorUpdater } from "../indicators/indicators.js";
import type { OhlcvBar } from "../indicators/series/types.js";
import {
  ENGINE_SEMANTICS_VERSION,
  ENGINE_STATE_SCHEMA_VERSION,
  parseEngineState,
  type EngineState,
} from "../state/engine-state.js";
import type { UserRuntime } from "../workspace/runtime.js";
import { createOnEventHandler } from "./on-event.js";

const backtestId = "backtest-1";
const datasetHash = "dataset-hash";

function initialState(revisionId = "builtin"): EngineState {
  const aggregator = new Aggregator().getOldState();
  return {
    schema_version: ENGINE_STATE_SCHEMA_VERSION,
    engine_semantics_version: ENGINE_SEMANTICS_VERSION,
    backtest_id: backtestId,
    revision_id: revisionId,
    cursor_index: null,
    dataset_sha256: datasetHash,
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregator.timeframes))
      .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
      .update(revisionId === "builtin" ? "" : revisionId)
      .digest("hex"),
    aggregator,
    indicator: new Indicators().getOldState(),
    executor: new Executor().getOldState(),
    strategy: null,
  };
}

function nextEvent(base: EngineState = initialState()): CursorEvent {
  const candle = {
    timestamp: 0,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 10,
  };
  return {
    schema_version: 3,
    event_id: "event-1",
    op_seq: 1,
    event_type: "cursor.changed",
    operation: "advance",
    base_engine_state: base,
    candles: [{ index: 0, candle }],
    state: {
      status: "ready",
      backtest_id: backtestId,
      revision_id: base.revision_id ?? "builtin",
      symbol: "TEST",
      dataset_sha256: datasetHash,
      index: 0,
      size: 1,
      can_prev: false,
      can_next: false,
      candle,
    },
  };
}

test("preserves reusable processor instances and produces a recoverable engine_state", async () => {
  const handler = createOnEventHandler();
  const first = await handler(nextEvent());

  assert.equal(first.engine_state.schema_version, ENGINE_STATE_SCHEMA_VERSION);
  assert.equal(
    first.engine_state.engine_semantics_version,
    ENGINE_SEMANTICS_VERSION,
  );
  assert.equal(first.engine_state.cursor_index, 0);
  assert.equal(first.engine_state.backtest_id, backtestId);
  assert.equal(first.engine_state.aggregator.lastIndex, 0);
  assert.deepEqual(first.indicatorValues, []);
  assert.deepEqual(
    first.engine_state.indicator.latestByIndicatorAndTimeframe,
    {},
  );
  assert.equal(first.completedBars.length, 3);
  assert.deepEqual(first.strategySignals, []);
  assert.deepEqual(first.executionIntents, []);
  assert.deepEqual(first.portfolioSnapshots, []);

  const oldState = structuredClone(first.engine_state);
  oldState.indicator.latestByIndicatorAndTimeframe["bar-change-percent"] = {
    "1m": {
      name: "bar-change-percent",
      timeframe: "1m",
      value: 1,
      completedAtIndex: 0,
    },
  };
  const recoveredHandler = createOnEventHandler();
  recoveredHandler.applyOldState(parseEngineState(oldState));
  const restored = await recoveredHandler({
    ...nextEvent(oldState),
    event_id: "event-2",
    op_seq: 2,
    operation: "restore",
    state: { ...nextEvent().state, index: 0, can_prev: false, can_next: false },
  });

  assert.deepEqual(restored.engine_state, first.engine_state);
  assert.deepEqual(restored.completedBars, []);
});

test("rejects snapshots from an older engine implementation", () => {
  const legacyState: EngineState = {
    ...initialState(),
    schema_version: 1,
    engine_semantics_version: undefined,
  };

  assert.throws(
    () => createOnEventHandler().applyOldState(legacyState),
    /Unsupported engine state version/,
  );
});

test("indicator markers are emitted with stable indicator and candle identity", async () => {
  const handler = createOnEventHandler({
    revisionId: "a".repeat(64),
    indicators: [
      {
        name: "entry-marker",
        timeframe: "1m",
        update: (bar) => ({
          value: bar.close,
          state: null,
          markers: [
            {
              position: "atPrice",
              price: bar.close,
              shape: "arrowUp",
              color: "#089981",
              label: "Entry",
            },
          ],
        }),
      },
    ],
    indicatorVisuals: [],
    strategy: {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => null,
    },
  });
  const result = await handler(nextEvent(initialState("a".repeat(64))));

  assert.deepEqual(result.indicatorMarkers, [
    {
      id: "indicator:entry-marker:1m:0:0",
      name: "entry-marker",
      timeframe: "1m",
      completedAtIndex: 0,
      position: "atPrice",
      shape: "arrowUp",
      color: "#089981",
      price: 101,
      label: "Entry",
    },
  ]);
});

test("processes every candle in an advance batch in order", async () => {
  const strategyIndexes: number[] = [];
  const handler = createOnEventHandler({
    revisionId: "builtin",
    indicatorVisuals: [],
    indicators: [
      {
        name: "batch-close",
        timeframe: "1m",
        update(bar, previousState) {
          return {
            value: bar.close,
            state: ((previousState as number | null) ?? 0) + 1,
          };
        },
      },
    ],
    strategy: {
      update(values) {
        const indicator = values.find(({ name }) => name === "batch-close");
        if (indicator === undefined || indicator.value === null) return [];
        strategyIndexes.push(indicator.completedAtIndex);
        return [
          {
            kind: "order",
            id: `batch:${indicator.completedAtIndex}`,
            strategy: "batch",
            side: "buy",
            effect: "open",
            type: "market",
            timeframe: indicator.timeframe,
            completedAtIndex: indicator.completedAtIndex,
            fastValue: indicator.value,
            slowValue: 1,
          },
        ];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const event = nextEvent();
  const candles = [0, 1, 2].map((index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  event.state.index = 2;
  event.state.size = 3;
  event.state.can_prev = true;
  event.state.can_next = false;
  event.state.candle = candles[2]!.candle;
  event.candles = candles;

  const result = await handler(event);
  assert.deepEqual(
    result.indicatorValues.map(({ completedAtIndex }) => completedAtIndex),
    [0, 1, 2],
  );
  assert.deepEqual(strategyIndexes, [0, 1, 2]);
  assert.deepEqual(
    result.strategySignals.map(({ completedAtIndex }) => completedAtIndex),
    [0, 1, 2],
  );
  assert.equal(result.engine_state.cursor_index, 2);
  assert.equal(result.engine_state.aggregator.lastIndex, 2);
});

test("processing a dataset in consecutive Runner batches matches one complete batch", async () => {
  const candles = Array.from({ length: 6 }, (_, index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  const makeRuntime = (): UserRuntime => {
    let strategyUpdates = 0;
    return {
      revisionId: "builtin",
      indicatorVisuals: [],
      indicators: [
        {
          name: "runner-close",
          timeframe: "1m",
          update(bar, previousState) {
            return {
              value: bar.close,
              state: ((previousState as number | null) ?? 0) + 1,
            };
          },
        },
      ],
      strategy: {
        update(values) {
          const value = values.find(({ name }) => name === "runner-close");
          if (value === undefined || value.value === null) return [];
          strategyUpdates++;
          const order = {
            kind: "order" as const,
            id: `runner:${value.completedAtIndex}`,
            strategy: "runner-test",
            type: "market" as const,
            timeframe: value.timeframe,
            completedAtIndex: value.completedAtIndex,
            fastValue: value.value,
            slowValue: 0,
          };
          return strategyUpdates % 2 === 1
            ? [{ ...order, side: "buy", effect: "open" }]
            : [{ ...order, side: "sell", effect: "close" }];
        },
        applyOldState(state) {
          if (typeof state === "object" && state !== null && "updates" in state) {
            const updates = (state as { updates?: unknown }).updates;
            strategyUpdates = Number.isSafeInteger(updates)
              ? (updates as number)
              : 0;
          } else {
            strategyUpdates = 0;
          }
        },
        getOldState: () => ({ updates: strategyUpdates }),
      },
    };
  };
  const fullEvent = nextEvent(initialState());
  fullEvent.candles = candles;
  fullEvent.state.size = candles.length;
  fullEvent.state.index = candles.length - 1;
  fullEvent.state.candle = candles[candles.length - 1]!.candle;
  fullEvent.state.can_prev = true;
  fullEvent.state.can_next = false;
  const fullResult = await createOnEventHandler(makeRuntime())(fullEvent);

  const chunkHandler = createOnEventHandler(makeRuntime());
  const firstEvent = nextEvent(initialState());
  firstEvent.event_id = "runner-chunk-1";
  firstEvent.candles = candles.slice(0, 3);
  firstEvent.state.size = candles.length;
  firstEvent.state.index = 2;
  firstEvent.state.candle = candles[2]!.candle;
  firstEvent.state.can_prev = true;
  firstEvent.state.can_next = true;
  const firstResult = await chunkHandler.processSequentially(firstEvent);

  const secondEvent = nextEvent(firstResult.engine_state);
  secondEvent.event_id = "runner-chunk-2";
  secondEvent.candles = candles.slice(3);
  secondEvent.state.size = candles.length;
  secondEvent.state.index = 5;
  secondEvent.state.candle = candles[5]!.candle;
  secondEvent.state.can_prev = true;
  secondEvent.state.can_next = false;
  secondEvent.base_engine_state = firstResult.engine_state;
  const secondResult = await chunkHandler.processSequentially(secondEvent);

  assert.deepEqual(
    [...firstResult.indicatorValues, ...secondResult.indicatorValues],
    fullResult.indicatorValues,
  );
  assert.deepEqual(
    [...firstResult.strategySignals, ...secondResult.strategySignals],
    fullResult.strategySignals,
  );
  assert.deepEqual(secondResult.engine_state, fullResult.engine_state);
  assert.deepEqual(
    [...firstResult.executionIntents, ...secondResult.executionIntents].map(
      ({ payload }) => payload,
    ),
    fullResult.executionIntents.map(({ payload }) => payload),
  );
});

test("uses timeframe choices from the active user revision", async () => {
  const revisionId = "e".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => ({}),
    },
    aggregatorTimeframes: [2, 15],
  });
  const event = nextEvent();
  event.operation = "reset";
  event.base_engine_state = null;
  event.state.revision_id = revisionId;

  const result = await handler(event);
  assert.deepEqual(result.engine_state.aggregator.timeframes, [
    { label: "2m", minutes: 2 },
    { label: "15m", minutes: 15 },
  ]);
});

test("runs a user revision through indicators, strategy and snapshots", async () => {
  const revisionId = "a".repeat(64);
  const runtime: UserRuntime = {
    revisionId,
    indicatorVisuals: [],
    indicators: [
      {
        name: "custom-double-close",
        timeframe: "1m",
        update(bar, previous) {
          assert.equal(previous, null);
          const value = bar.close * 2;
          return { value, state: value };
        },
      },
    ],
    strategy: {
      update(values) {
        const custom = values.find(({ name }) => name === "custom-double-close");
        if (custom?.value == null) return [];
        return [
          {
            kind: "order",
            id: `custom:${custom.completedAtIndex}`,
            strategy: "custom",
            side: "buy",
            effect: "open",
            type: "market",
            timeframe: custom.timeframe,
            completedAtIndex: custom.completedAtIndex,
            fastValue: custom.value,
            slowValue: 1,
          },
        ];
      },
      applyOldState() {},
      getOldState() {
        return null;
      },
    },
  };
  const handler = createOnEventHandler(runtime);
  const result = await handler(nextEvent(initialState(revisionId)));

  assert.equal(result.engine_state.revision_id, revisionId);
  assert.equal(
    result.indicatorValues.find(({ name }) => name === "custom-double-close")
      ?.value,
    202,
  );
  assert.ok(result.strategySignals.some(({ strategy }) => strategy === "custom"));
  assert.equal(result.executionIntents.length, 1);
  assert.equal(result.executionIntents[0]?.payload.action, "buy");
  assert.equal(result.executionIntents[0]?.payload.price, 101);
  assert.equal(result.executionIntents[0]?.payload.equity, 10_000);
  assert.equal(result.engine_state.executor.portfolio.cash, 0);
  assert.equal(result.engine_state.strategy, null);
});

test("runs explicit strategy orders with the configured cash-only pyramiding policy", async () => {
  const revisionId = "c".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      execution: {
        pyramiding: {
          enabled: true,
          maxEntries: 3,
          entryCashFraction: 0.25,
        },
      },
      update: () => [
        {
          kind: "order",
          id: "first-entry",
          strategy: "order-test",
          side: "buy",
          effect: "open",
          type: "market",
          timeframe: "1m",
          completedAtIndex: 0,
        },
      ],
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const result = await handler(nextEvent(initialState(revisionId)));

  assert.equal(result.strategySignals.length, 1);
  assert.equal(result.strategySignals[0]?.action, "buy");
  assert.equal(result.executionIntents.length, 1);
  assert.ok(
    Math.abs((result.executionIntents[0]?.payload.quantity ?? 0) - 2500 / 101) <
      1e-10,
  );
  assert.equal(result.executionIntents[0]?.payload.cash, 7_500);
  assert.equal(result.engine_state.executor.portfolio.longLots.length, 1);
  assert.equal(result.portfolioSnapshots.length, 1);
  assert.equal(result.portfolioSnapshots[0]?.index, 0);
  assert.deepEqual(
    result.portfolioSnapshots[0]?.portfolio,
    result.engine_state.executor.portfolio,
  );
  assert.equal(result.engine_state.executor.pendingOrders.length, 0);
});

test("provides post-fill portfolio and recent execution context to Strategy", async () => {
  const revisionId = "d".repeat(64);
  const seen: Array<{
    index: number;
    quantity: number;
    fills: number;
    fillSide?: string;
  }> = [];
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update(_values, context) {
        seen.push({
          index: context!.index,
          quantity: context!.portfolio.long.quantity,
          fills: context!.fills.length,
          fillSide: context!.fills[0]?.positionSide,
        });
        if (context!.index !== 0) return [];
        return [
          {
            kind: "order",
            id: "context-limit",
            strategy: "context-test",
            positionSide: "long",
            action: "open",
            type: "limit",
            timeframe: "1m",
            completedAtIndex: 0,
            price: 99,
          },
        ];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });
  const firstCandle = {
    timestamp: 0,
    open: 100,
    high: 102,
    low: 100,
    close: 101,
    volume: 10,
  };
  const secondCandle = {
    timestamp: 60_000,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 10,
  };
  const event: CursorEvent = {
    ...nextEvent(initialState(revisionId)),
    event_id: "context-event",
    candles: [
      { index: 0, candle: firstCandle },
      { index: 1, candle: secondCandle },
    ],
    state: {
      ...nextEvent(initialState(revisionId)).state,
      index: 1,
      size: 2,
      can_prev: true,
      can_next: false,
      candle: secondCandle,
    },
  };

  const result = await handler(event);

  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], {
    index: 0,
    quantity: 0,
    fills: 0,
    fillSide: undefined,
  });
  assert.equal(seen[1]?.index, 1);
  assert.ok(Math.abs((seen[1]?.quantity ?? 0) - 10_000 / 99) < 1e-10);
  assert.equal(seen[1]?.fills, 1);
  assert.equal(seen[1]?.fillSide, "long");
  assert.equal(result.executionIntents.length, 1);
  assert.equal(result.executionIntents[0]?.payload.index, 1);
  assert.equal(result.executionIntents[0]?.payload.positionSide, "long");
});

test("rejects legacy buy/sell signals returned by a previously compiled strategy", async () => {
  const handler = createOnEventHandler({
    revisionId: "builtin",
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update: () =>
        [
          {
            id: "legacy-buy",
            strategy: "legacy",
            action: "buy",
            timeframe: "1m",
            completedAtIndex: 0,
            fastValue: 1,
            slowValue: 0,
          },
        ] as unknown as ReturnType<UserRuntime["strategy"]["update"]>,
      applyOldState() {},
      getOldState: () => null,
    },
  });

  await assert.rejects(
    handler(nextEvent(initialState())),
    /must return only StrategyOrderIntent values/,
  );
});

test("restores pending entries and replays tranche fills deterministically after rewind", async () => {
  const revisionId = "7".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [
      {
        name: "rewind-close",
        timeframe: "1m",
        update: (bar) => ({ value: bar.close, state: null }),
      },
    ],
    indicatorVisuals: [],
    executionConfig: {
      pyramiding: {
        enabled: true,
        maxEntries: 3,
        entryCashFraction: 0.25,
      },
      margin: {
        initialMarginFraction: 0.5,
        maintenanceMarginFraction: 0.25,
      },
    },
    strategy: {
      update(values) {
        const index = values.find(
          ({ name }) => name === "rewind-close",
        )?.completedAtIndex;
        if (index === undefined) return [];
        if (index === 0) {
          return [
            {
              kind: "order",
              id: "opening-limit",
              strategy: "rewind-test",
              side: "buy",
              effect: "open",
              type: "limit",
              timeframe: "1m",
              completedAtIndex: index,
              price: 99,
            },
          ];
        }
        if (index === 1) {
          return [
            {
              kind: "order",
              id: "market-add",
              strategy: "rewind-test",
              side: "buy",
              effect: "add",
              type: "market",
              timeframe: "1m",
              completedAtIndex: index,
            },
            {
              kind: "order",
              id: "pending-add",
              strategy: "rewind-test",
              side: "buy",
              effect: "add",
              type: "limit",
              timeframe: "1m",
              completedAtIndex: index,
              price: 97,
            },
          ];
        }
        return [];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });
  const candles = [
    {
      timestamp: 0,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    },
    {
      timestamp: 60_000,
      open: 100,
      high: 101,
      low: 98,
      close: 100,
      volume: 1,
    },
    {
      timestamp: 120_000,
      open: 98,
      high: 100,
      low: 96,
      close: 98,
      volume: 1,
    },
  ] as const;
  const base = initialState(revisionId);
  const makeEvent = (
    engineState: EngineState,
    index: number,
    eventId: string,
  ): CursorEvent => {
    const event = nextEvent(engineState);
    const candle = candles[index]!;
    event.event_id = eventId;
    event.candles = [{ index, candle }];
    event.base_engine_state = engineState;
    event.state.revision_id = revisionId;
    event.state.size = candles.length;
    event.state.index = index;
    event.state.candle = candle;
    event.state.can_prev = index > 0;
    event.state.can_next = index < candles.length - 1;
    return event;
  };

  const first = await handler.processSequentially(makeEvent(base, 0, "bar-0"));
  const second = await handler.processSequentially(
    makeEvent(first.engine_state, 1, "bar-1"),
  );
  assert.equal(second.engine_state.executor.portfolio.longLots.length, 2);
  assert.equal(second.engine_state.executor.pendingOrders.length, 1);
  assert.equal(second.executionIntents.length, 2);

  const thirdEvent = makeEvent(second.engine_state, 2, "bar-2-original");
  const original = await handler.processSequentially(thirdEvent);
  assert.equal(original.executionIntents.length, 1);
  assert.equal(original.engine_state.executor.portfolio.longLots.length, 3);
  assert.equal(original.engine_state.executor.pendingOrders.length, 0);

  handler.rewindSequential(second.engine_state);
  const replayed = await handler.processSequentially(
    makeEvent(second.engine_state, 2, "bar-2-replayed"),
  );

  assert.deepEqual(replayed.engine_state, original.engine_state);
  assert.deepEqual(
    replayed.executionIntents.map(({ payload }) => payload),
    original.executionIntents.map(({ payload }) => payload),
  );
  assert.notEqual(
    replayed.executionIntents[0]?.eventId,
    original.executionIntents[0]?.eventId,
  );
});

test("keeps all strategy signals for Runner adaptive chunking", async () => {
  const revisionId = "9".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update() {
        return Array.from({ length: 5 }, (_, index) => ({
          kind: "order" as const,
          id: `too-many:${index}`,
          strategy: "too-many-signals",
          side: "buy" as const,
          effect: "open" as const,
          type: "market" as const,
          timeframe: "1m",
          completedAtIndex: 0,
          fastValue: 1,
          slowValue: 0,
        }));
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const result = await handler(nextEvent(initialState(revisionId)));
  assert.equal(result.strategySignals.length, 5);
});

test("rewinds sequential processors to retry a smaller Runner chunk", async () => {
  const revisionId = "8".repeat(64);
  const makeRuntime = (): UserRuntime => {
    let updates = 0;
    return {
      revisionId,
      indicators: [],
      indicatorVisuals: [],
      strategy: {
        update() {
          updates++;
          return Array.from({ length: 5 }, (_, signalIndex) => ({
            kind: "order" as const,
            id: `retry:${updates}:${signalIndex}`,
            strategy: "retry",
            side: "buy" as const,
            effect: "open" as const,
            type: "market" as const,
            timeframe: "1m",
            completedAtIndex: updates - 1,
            fastValue: 1,
            slowValue: 0,
          }));
        },
        applyOldState(state) {
          updates =
            typeof state === "object" &&
            state !== null &&
            "updates" in state &&
            Number.isSafeInteger((state as { updates: unknown }).updates)
              ? ((state as { updates: number }).updates ?? 0)
              : 0;
        },
        getOldState: () => ({ updates }),
      },
    };
  };
  const base = initialState(revisionId);
  const candleEvents = [0, 1].map((index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  const eventFor = (
    state: EngineState,
    candles: typeof candleEvents,
  ): CursorEvent => {
    const event = nextEvent(state);
    const last = candles[candles.length - 1]!;
    event.candles = candles;
    event.state.size = 2;
    event.state.index = last.index;
    event.state.candle = last.candle;
    event.state.can_prev = last.index > 0;
    event.state.can_next = last.index < 1;
    return event;
  };

  const full = await createOnEventHandler(makeRuntime()).processSequentially(
    eventFor(base, candleEvents),
  );
  const handler = createOnEventHandler(makeRuntime());
  const oversized = await handler.processSequentially(
    eventFor(base, candleEvents),
  );
  handler.rewindSequential(base);
  const first = await handler.processSequentially(
    eventFor(base, candleEvents.slice(0, 1)),
  );
  const second = await handler.processSequentially(
    eventFor(first.engine_state, candleEvents.slice(1)),
  );

  assert.equal(oversized.strategySignals.length, 10);
  assert.deepEqual(
    [...first.strategySignals, ...second.strategySignals],
    full.strategySignals,
  );
  assert.deepEqual(second.engine_state, full.engine_state);
});

test("one strategy consumes indicator updates from multiple timeframes", async () => {
  const revisionId = "d".repeat(64);
  const aggregator = new Aggregator([120_000]).getOldState();
  const base: EngineState = {
    ...initialState(revisionId),
    aggregator,
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregator.timeframes))
      .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
      .update(revisionId)
      .digest("hex"),
  };
  const strategyInputs: string[][] = [];
  const handler = createOnEventHandler({
    revisionId,
    aggregatorTimeframes: [2],
    indicatorVisuals: [],
    indicators: [
      {
        name: "source-close",
        timeframe: "1m",
        update: (bar) => ({ value: bar.close, state: bar.close }),
      },
      {
        name: "two-minute-close",
        timeframe: "2m",
        update: (bar) => ({ value: bar.close, state: bar.close }),
      },
    ],
    strategy: {
      update(values) {
        strategyInputs.push(
          values
            .filter(({ name }) => name.endsWith("-close"))
            .map(({ name, timeframe }) => `${name}:${timeframe}`)
            .sort(),
        );
        return [];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const firstEvent = nextEvent(base);
  firstEvent.state.size = 3;
  const first = await handler(firstEvent);
  const secondCandle = {
    ...firstEvent.state.candle!,
    timestamp: 120_000,
    close: 102,
  };
  const secondEvent: CursorEvent = {
    ...firstEvent,
    event_id: "event-2",
    op_seq: 2,
    base_engine_state: first.engine_state,
    candles: [{ index: 1, candle: secondCandle }],
    state: {
      ...firstEvent.state,
      index: 1,
      candle: secondCandle,
    },
  };
  await handler(secondEvent);

  assert.deepEqual(strategyInputs, [
    ["source-close:1m"],
    ["source-close:1m", "two-minute-close:2m"],
  ]);
});

test("restoring a cursor snapshot makes the next advance deterministic", async () => {
  const revisionId = "6".repeat(64);
  const makeHandler = () => {
    let strategyUpdates = 0;
    return createOnEventHandler({
      revisionId,
      indicators: [
        {
          name: "restore-close",
          timeframe: "1m",
          update: (bar) => ({ value: bar.close, state: null }),
        },
      ],
      indicatorVisuals: [],
      strategy: {
        update(values) {
          strategyUpdates++;
          const index = values.find(
            ({ name }) => name === "restore-close",
          )?.completedAtIndex;
          if (index !== 0) return [];
          return [
            {
              kind: "order",
              id: "restored-pending-entry",
              strategy: "restore-test",
              side: "buy",
              effect: "open",
              type: "limit",
              timeframe: "1m",
              completedAtIndex: index,
              price: 99,
            },
          ];
        },
        applyOldState(state) {
          strategyUpdates =
            typeof state === "object" &&
            state !== null &&
            "updates" in state &&
            Number.isSafeInteger((state as { updates: unknown }).updates)
              ? ((state as { updates: number }).updates ?? 0)
              : 0;
        },
        getOldState: () => ({ updates: strategyUpdates }),
      },
    });
  };
  const candles = [
    {
      timestamp: 0,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    },
    {
      timestamp: 60_000,
      open: 100,
      high: 101,
      low: 98,
      close: 100,
      volume: 1,
    },
  ] as const;
  const eventFor = (
    state: EngineState,
    index: number,
    eventId: string,
    opSeq: number,
    operation: CursorEvent["operation"] = "advance",
  ): CursorEvent => {
    const candle = candles[index]!;
    const event = nextEvent(state);
    event.event_id = eventId;
    event.op_seq = opSeq;
    event.operation = operation;
    event.base_engine_state = state;
    event.candles = operation === "advance" ? [{ index, candle }] : [];
    event.state = {
      ...event.state,
      revision_id: revisionId,
      index,
      size: candles.length,
      candle,
      can_prev: index > 0,
      can_next: index < candles.length - 1,
    };
    return event;
  };

  const handler = makeHandler();
  const first = await handler(
    eventFor(initialState(revisionId), 0, "advance-0", 1),
  );
  assert.equal(first.engine_state.executor.pendingOrders.length, 1);

  const original = await handler(
    eventFor(first.engine_state, 1, "advance-1-original", 2),
  );
  assert.equal(original.executionIntents.length, 1);

  const restored = await handler(
    eventFor(first.engine_state, 0, "restore-0", 3, "restore"),
  );
  assert.deepEqual(restored.engine_state, first.engine_state);
  assert.deepEqual(restored.executionIntents, []);

  const replayed = await handler(
    eventFor(restored.engine_state, 1, "advance-1-replayed", 4),
  );
  assert.deepEqual(replayed.engine_state, original.engine_state);
  assert.deepEqual(replayed.completedBars, original.completedBars);
  assert.deepEqual(replayed.indicatorValues, original.indicatorValues);
  assert.deepEqual(replayed.indicatorMarkers, original.indicatorMarkers);
  assert.deepEqual(replayed.strategySignals, original.strategySignals);
  assert.deepEqual(
    replayed.executionIntents.map(({ payload }) => payload),
    original.executionIntents.map(({ payload }) => payload),
  );
});

test("restores component state through applyOldState", () => {
  const old = initialState();
  const aggregator = new Aggregator();
  const indicators = new Indicators();
  const executor = new Executor();

  aggregator.applyOldState(old.aggregator);
  indicators.applyOldState(old.indicator);
  executor.applyOldState(old.executor);

  assert.deepEqual(aggregator.getOldState(), old.aggregator);
  assert.deepEqual(indicators.getOldState(), old.indicator);
  assert.deepEqual(executor.getOldState(), old.executor);
});

test("drops the removed metric from the previous indicator snapshot format", () => {
  const indicators = new Indicators();
  indicators.applyOldState({
    version: 1,
    latestByTimeframe: {
      "5m": {
        name: "bar-change-percent",
        timeframe: "5m",
        value: 1,
        completedAtIndex: 4,
      },
    },
  });

  assert.deepEqual(indicators.getOldState(), {
    version: 2,
    configuredIndicators: [],
    latestByIndicatorAndTimeframe: {},
    updaterStates: {},
  });
});

test("drops unregistered indicator values from version 2 snapshots", () => {
  const indicators = new Indicators([
    {
      name: "registered",
      timeframe: "1m",
      update: (bar) => ({ value: bar.close, state: bar.close }),
    },
  ]);
  indicators.applyOldState({
    version: 2,
    latestByIndicatorAndTimeframe: {
      "bar-change-percent": {
        "1m": {
          name: "bar-change-percent",
          timeframe: "1m",
          value: 1,
          completedAtIndex: 4,
        },
      },
      registered: {
        "1m": {
          name: "registered",
          timeframe: "1m",
          value: 101,
          completedAtIndex: 4,
        },
      },
    },
    updaterStates: {},
  });

  assert.deepEqual(
    Object.keys(indicators.getOldState().latestByIndicatorAndTimeframe),
    ["registered"],
  );
});

test("Indicators.update runs only the updaters owned by a completed bar timeframe", () => {
  const calls: string[] = [];
  const makeUpdater = (name: string): IndicatorUpdater => ({
    name,
    timeframe: "5m",
    update(bar: OhlcvBar, previousState: unknown) {
      calls.push(`${name}:${bar.time}`);
      return { value: bar.close, state: previousState };
    },
  });
  const indicators = new Indicators([
    makeUpdater("first"),
    makeUpdater("second"),
  ]);
  assert.deepEqual(indicators.getOldState().configuredIndicators, [
    { name: "first", timeframe: "5m" },
    { name: "second", timeframe: "5m" },
  ]);
  const bar: CompletedBar = {
    timeframe: "5m",
    bucketStart: 0,
    completedAtIndex: 4,
    candle: {
      timestamp: 0,
      open: 100,
      high: 102,
      low: 99,
      close: 101,
      volume: 10,
    },
  };

  const values = indicators.update([bar]);

  assert.deepEqual(calls, ["first:0", "second:0"]);
  assert.deepEqual(values.map(({ name }) => name), ["first", "second"]);
  assert.deepEqual(
    indicators.update([{ ...bar, timeframe: "1h" }]),
    [],
  );
  assert.deepEqual(calls, ["first:0", "second:0"]);
  assert.deepEqual(
    Object.keys(indicators.getOldState().latestByIndicatorAndTimeframe).sort(),
    ["first", "second"],
  );
  assert.deepEqual(indicators.getOldState().configuredIndicators, [
    { name: "first", timeframe: "5m" },
    { name: "second", timeframe: "5m" },
  ]);
});

test("persisted user indicator state resumes identically after an engine restore", () => {
  const completedBars: CompletedBar[] = [101, 103, 104].map(
    (close, completedAtIndex) => ({
      timeframe: "1h",
      bucketStart: completedAtIndex * 3_600_000,
      completedAtIndex,
      candle: {
        timestamp: completedAtIndex * 3_600_000,
        open: close - 1,
        high: close + 1,
        low: close - 2,
        close,
        volume: 10,
      },
    }),
  );
  const createCalculator = (): IndicatorUpdater => ({
    name: "running-total",
    timeframe: "1h",
    update(bar, previousState) {
      const previous =
        typeof previousState === "number" ? previousState : 0;
      const value = previous + bar.close;
      return { value, state: value };
    },
  });
  const uninterrupted = new Indicators([createCalculator()]);
  uninterrupted.update(completedBars);

  const firstPass = new Indicators([createCalculator()]);
  firstPass.update(completedBars.slice(0, 1));
  const restored = new Indicators([createCalculator()]);
  restored.applyOldState(firstPass.getOldState());
  restored.update(completedBars.slice(1));

  assert.deepEqual(restored.getOldState(), uninterrupted.getOldState());
});

test("replays old cursor history from Master-owned candles", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        {
          index: 0,
          candle: {
            timestamp: 0,
            open: 100,
            high: 102,
            low: 99,
            close: 101,
            volume: 10,
          },
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const event = nextEvent();
    const replayed = await createOnEventHandler()({
      ...event,
      operation: "replay",
      base_engine_state: null,
    });
    assert.equal(replayed.engine_state.cursor_index, 0);
    assert.equal(replayed.engine_state.aggregator.lastIndex, 0);
    assert.deepEqual(replayed.completedBars, []);
    assert.deepEqual(replayed.indicatorValues, []);
    assert.deepEqual(replayed.executionIntents, []);
    assert.equal(
      "bar-change-percent" in
        replayed.engine_state.indicator.latestByIndicatorAndTimeframe,
      false,
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});
````

## File: src/pipeline/on-event.ts
````typescript
import { createHash } from "node:crypto";

import { Aggregator } from "../aggregator/aggregator.js";
import {
  type Candle,
  type CompletedBar,
} from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import {
  createStrategyContext,
  Executor,
  normalizeStrategyOrderIntent,
  type ExecutionIntent,
} from "../executor/executor.js";
import type { PortfolioState } from "../portfolio/portfolio.js";
import {
  Indicators,
  type IndicatorValue,
} from "../indicators/indicators.js";
import type { IndicatorMarker } from "../indicators/series/types.js";
import type {
  StrategyContext,
  StrategyOrderIntent,
  StrategySignalRecord,
} from "../strategy/strategy.js";
import {
  assertCurrentEngineSemantics,
  ENGINE_SEMANTICS_VERSION,
  ENGINE_STATE_SCHEMA_VERSION,
  parseEngineState,
  type EngineState,
} from "../state/engine-state.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";
import type { UserRuntime } from "../workspace/runtime.js";

export interface OnEventResult {
  engine_state: EngineState;
  completedBars: CompletedBar[];
  indicatorValues: IndicatorValue[];
  indicatorMarkers: IndicatorMarker[];
  strategySignals: StrategySignalRecord[];
  executionIntents: ExecutionIntent[];
  portfolioSnapshots: Array<{ index: number; portfolio: PortfolioState }>;
}

export type OnEventHandler = ((event: CursorEvent) => Promise<OnEventResult>) & {
  applyOldState(state: EngineState | null): void;
  processSequentially(event: CursorEvent): Promise<OnEventResult>;
  rewindSequential(state: EngineState): void;
};

const REPLAY_PAGE_SIZE = 1_000;

interface Processors {
  aggregator: Aggregator;
  indicators: Indicators;
  strategy: StrategyProcessor;
  executor: Executor;
}

interface StrategyProcessor {
  update(
    values: readonly IndicatorValue[],
    context: StrategyContext,
  ): unknown;
  applyOldState(state: unknown): void;
  getOldState(): unknown;
}

type ProcessorResult = Pick<
  OnEventResult,
  | "completedBars"
  | "indicatorValues"
  | "indicatorMarkers"
  | "strategySignals"
  | "executionIntents"
  | "portfolioSnapshots"
>;

/**
 * Creates the in-memory processing runtime. The concrete processor instances
 * intentionally live for the lifetime of the consumer and are restored through
 * applyOldState after a restart or before each operation.
 */
export function createOnEventHandler(userRuntime: UserRuntime | null = null): OnEventHandler {
  // Processor order is intentional: aggregation -> indicators -> account events
  // -> strategy -> new orders.
  const aggregator = new Aggregator(
    userRuntime?.aggregatorTimeframes?.map((minutes) => minutes * 60_000),
  );
  const indicators = new Indicators(userRuntime?.indicators ?? []);
  const strategy = userRuntime?.strategy ?? createEmptyStrategy();
  const executor = new Executor(
    userRuntime?.executionConfig ?? userRuntime?.strategy.execution,
  );
  const processors = { aggregator, indicators, strategy, executor };
  let sequentialEngineState: EngineState | null = null;

  function applyOldState(state: EngineState | null): void {
    if (state === null) {
      aggregator.applyOldState(null);
      indicators.applyOldState(null);
      strategy.applyOldState(null);
      executor.applyOldState(null);
      return;
    }

    const oldState = parseEngineState(state);
    assertCurrentEngineSemantics(oldState);
    aggregator.applyOldState(oldState.aggregator);
    const activeConfigHash = createHash("sha256")
      .update(JSON.stringify(aggregator.getOldState().timeframes))
      .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
      .update(userRuntime?.revisionId === "builtin" ? "" : userRuntime?.revisionId ?? "")
      .digest("hex");
    if (oldState.config_hash !== activeConfigHash) {
      throw new Error(
        "Persisted engine_state uses a different aggregator configuration",
      );
    }
    indicators.applyOldState(oldState.indicator);
    strategy.applyOldState(oldState.strategy);
    executor.applyOldState(oldState.executor);
  }

  const handler = async (event: CursorEvent): Promise<OnEventResult> => {
    let result: ProcessorResult = emptyResult();
    const operation: string = event.operation;

    if (operation === "reset") {
      applyOldState(null);
    }

    if (operation === "restore") {
      if (event.base_engine_state === null) {
        throw new Error("Restore operation is missing its engine_state snapshot");
      }
      const restored = parseEngineState(event.base_engine_state);
      assertStatePosition(restored, event);
      applyOldState(restored);
      return {
        engine_state: makeEngineState(event, processors),
        ...emptyResult(),
      };
    }

    if (operation === "advance") {
      result = await processAdvance(event, processors, applyOldState);
    }

    if (operation === "replay") {
      applyOldState(null);
      result = await replayThroughCursor(event, processors);
    }

    if (
      operation !== "reset" &&
      operation !== "restore" &&
      operation !== "advance" &&
      operation !== "replay"
    ) {
      throw new Error(`Unsupported cursor operation '${operation}'`);
    }

    return {
      engine_state: makeEngineState(event, processors),
      ...result,
    };
  };

  const processSequentially = async (
    event: CursorEvent,
  ): Promise<OnEventResult> => {
    if (event.operation !== "advance") {
      throw new Error("Sequential processing only supports advance operations");
    }
    if (event.base_engine_state === null) {
      throw new Error("Advance operation is missing its base engine_state");
    }
    const base = parseEngineState(event.base_engine_state);
    assertAdvancePosition(base, event);
    if (sequentialEngineState === null) {
      applyOldState(base);
    } else if (event.base_engine_state !== sequentialEngineState) {
      throw new Error("Sequential Runner state does not match the previous batch");
    }

    // Keep the processor instances hot across batches. Only the first batch
    // restores a snapshot; subsequent batches continue from in-memory state.
    const result = await processAdvance(event, processors, applyOldState, false);
    const engine_state = makeEngineState(event, processors);
    sequentialEngineState = engine_state;
    return { engine_state, ...result };
  };

  const rewindSequential = (state: EngineState): void => {
    applyOldState(parseEngineState(state));
    sequentialEngineState = state;
  };

  return Object.assign(handler, {
    applyOldState,
    processSequentially,
    rewindSequential,
  });
}

function createEmptyStrategy(): StrategyProcessor {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}

function emptyResult(): ProcessorResult {
  return {
    completedBars: [],
    indicatorValues: [],
    indicatorMarkers: [],
    strategySignals: [],
    executionIntents: [],
    portfolioSnapshots: [],
  };
}

async function processAdvance(
  event: CursorEvent,
  processors: Processors,
  applyOldState: (state: EngineState | null) => void,
  restoreBaseState = true,
): Promise<ProcessorResult> {
  if (restoreBaseState) restoreAdvanceBase(event, applyOldState);
  const completedBars = processors.aggregator.updateBatch(
    event.candles,
    event.state.index!,
    event.state.size,
  );
  const completedBarsByIndex = new Map<number, CompletedBar[]>();
  for (const bar of completedBars) {
    const bars = completedBarsByIndex.get(bar.completedAtIndex) ?? [];
    bars.push(bar);
    completedBarsByIndex.set(bar.completedAtIndex, bars);
  }

  const indicatorValues: IndicatorValue[] = [];
  const indicatorMarkers: IndicatorMarker[] = [];
  const strategySignals: StrategySignalRecord[] = [];
  const executionIntents: ExecutionIntent[] = [];
  const portfolioSnapshots: Array<{ index: number; portfolio: PortfolioState }> =
    [];
  for (const [offset, { index, candle }] of event.candles.entries()) {
    const currentUpdates = processors.indicators.updateSourceBarWithMarkers(
      toOhlcvBar(candle),
      index,
    );
    const currentValues = currentUpdates.values;
    indicatorMarkers.push(...currentUpdates.markers);
    for (const bar of completedBarsByIndex.get(index) ?? []) {
      const updates = processors.indicators.updateWithMarkers([bar]);
      currentValues.push(...updates.values);
      indicatorMarkers.push(...updates.markers);
    }
    indicatorValues.push(...currentValues);
    const beforeStrategy = processors.executor.processBeforeStrategyAtIndex(
      event,
      index,
      candle,
    );
    executionIntents.push(...beforeStrategy.fills);
    const symbol = event.state.symbol;
    if (symbol === null) throw new Error("Advance event has no active symbol");
    const context = createStrategyContext(
      index,
      symbol,
      candle,
      processors.executor.portfolioSnapshot(candle.close),
      beforeStrategy.updates,
    );
    const currentOutputs = updateStrategy(
      processors.strategy,
      currentValues,
      context,
    );
    strategySignals.push(...currentOutputs.map(toStrategySignal));
    const strategyFills = processors.executor.executeAtIndex(
      event,
      index,
      candle,
      currentOutputs,
    );
    executionIntents.push(...strategyFills);
    if (beforeStrategy.fills.length > 0 || strategyFills.length > 0) {
      portfolioSnapshots.push({
        index,
        portfolio: processors.executor.getOldState().portfolio,
      });
    }
    if ((offset + 1) % 128 === 0) await yieldToEventLoop();
  }

  return {
    completedBars,
    indicatorValues,
    indicatorMarkers,
    strategySignals,
    executionIntents,
    portfolioSnapshots,
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function restoreAdvanceBase(
  event: CursorEvent,
  applyOldState: (state: EngineState | null) => void,
): void {
  if (event.base_engine_state === null) {
    throw new Error("Advance operation is missing its base engine_state");
  }
  const base = parseEngineState(event.base_engine_state);
  assertAdvancePosition(base, event);
  applyOldState(base);
}

function updateStrategy(
  strategy: StrategyProcessor,
  values: readonly IndicatorValue[],
  context: StrategyContext,
): StrategyOrderIntent[] {
  const outputs = strategy.update(values, context);
  if (!Array.isArray(outputs)) {
    throw new Error("User strategy update() must return an array");
  }
  if (
    outputs.some(
      (output) => !isRecord(output) || output.kind !== "order",
    )
  ) {
    throw new Error(
      "User strategy update() must return only StrategyOrderIntent values",
    );
  }
  return outputs as StrategyOrderIntent[];
}

function toStrategySignal(output: StrategyOrderIntent): StrategySignalRecord {
  const normalized = normalizeStrategyOrderIntent(output);
  return {
    id: `order:${output.completedAtIndex}:${output.id}`,
    strategy: output.strategy,
    action: normalized.side,
    positionSide: normalized.positionSide,
    effect: normalized.effect,
    timeframe: output.timeframe,
    completedAtIndex: output.completedAtIndex,
    fastValue: output.fastValue ?? 0,
    slowValue: output.slowValue ?? 0,
    ...(output.stopLossPercent === undefined
      ? {}
      : { stopLossPercent: output.stopLossPercent }),
  };
}

async function replayThroughCursor(
  event: CursorEvent,
  processors: Processors,
): Promise<ProcessorResult> {
  const targetIndex = event.state.index;
  if (targetIndex === null) {
    return emptyResult();
  }
  const backtestId = event.state.backtest_id;
  if (backtestId === null) throw new Error("Replay event has no backtest_id");

  let from = 0;
  while (from <= targetIndex) {
    const page = await fetchMasterCandles(backtestId, from, REPLAY_PAGE_SIZE);
    if (page.length === 0) {
      throw new Error(`Master returned no candles while replaying from index ${from}`);
    }
    const candles = page
      .filter(({ index }) => index <= targetIndex)
      .map(({ index, candle }) => ({ index, candle }));
    if (candles.length === 0) break;

    const lastIndex = candles[candles.length - 1]!.index;
    await processReplayPage(event, candles, processors, targetIndex);
    from = lastIndex + 1;
  }

  // Replay rebuilds processor state, not an output batch. Retaining every
  // historical bar/value here can consume unbounded memory and create an
  // oversized JetStream result; Master only persists the final engine_state.
  return {
    completedBars: [],
    indicatorValues: [],
    indicatorMarkers: [],
    strategySignals: [],
    executionIntents: [],
    portfolioSnapshots: [],
  };
}

async function processReplayPage(
  event: CursorEvent,
  candles: Array<{ index: number; candle: Candle }>,
  processors: Processors,
  targetIndex: number,
): Promise<void> {
  // Replay uses the same layer order as advance, but discards historical outputs.
  const completedBars = processors.aggregator.updateReplayPage(
    candles,
    targetIndex,
    event.state.size,
  );

  const barsByIndex = new Map<number, CompletedBar[]>();
  for (const bar of completedBars) {
    const bars = barsByIndex.get(bar.completedAtIndex) ?? [];
    bars.push(bar);
    barsByIndex.set(bar.completedAtIndex, bars);
  }

  for (const [offset, { index, candle }] of candles.entries()) {
    const sourceUpdates = processors.indicators.updateSourceBarWithMarkers(
      toOhlcvBar(candle),
      index,
    );
    const indicatorValues = sourceUpdates.values;
    for (const bar of barsByIndex.get(index) ?? []) {
      indicatorValues.push(
        ...processors.indicators.updateWithMarkers([bar]).values,
      );
    }
    const beforeStrategy = processors.executor.processBeforeStrategyAtIndex(
      event,
      index,
      candle,
    );
    const symbol = event.state.symbol;
    if (symbol === null) throw new Error("Replay event has no active symbol");
    const context = createStrategyContext(
      index,
      symbol,
      candle,
      processors.executor.portfolioSnapshot(candle.close),
      beforeStrategy.updates,
    );
    const strategyOutputs = updateStrategy(
      processors.strategy,
      indicatorValues,
      context,
    );
    processors.executor.executeAtIndex(event, index, candle, strategyOutputs);
    if ((offset + 1) % 128 === 0) await yieldToEventLoop();
  }
}

async function fetchMasterCandles(
  backtestId: string,
  from: number,
  limit: number,
): Promise<Array<{ index: number; candle: Candle }>> {
  const masterUrl = process.env.MASTER_URL ?? "http://127.0.0.1:3000";
  const query = new URLSearchParams({
    backtest_id: backtestId,
    from: String(from),
    limit: String(limit),
  });
  const response = await fetch(`${masterUrl}/master/candles?${query}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Master candle request failed with HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new Error("Master candle response must be an array");
  return body.map((entry, offset) => {
    if (!isRecord(entry) || !isRecord(entry.candle)) {
      throw new Error("Master returned an invalid candle page");
    }
    const index = entry.index;
    const candle = entry.candle;
    if (!Number.isSafeInteger(index) || index !== from + offset) {
      throw new Error("Master candle page is not contiguous");
    }
    const parsed: Candle = {
      timestamp: requireInteger(candle.timestamp, "timestamp"),
      open: requireFiniteNumber(candle.open, "open"),
      high: requireFiniteNumber(candle.high, "high"),
      low: requireFiniteNumber(candle.low, "low"),
      close: requireFiniteNumber(candle.close, "close"),
      volume: requireFiniteNumber(candle.volume, "volume"),
    };
    return { index: index as number, candle: parsed };
  });
}

function makeEngineState(
  event: CursorEvent,
  processors: Processors,
): EngineState {
  const aggregatorState = processors.aggregator.getOldState();
  const configHash = createHash("sha256")
    .update(JSON.stringify(aggregatorState.timeframes))
    .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
    .update(
      event.state.revision_id === undefined || event.state.revision_id === "builtin"
        ? ""
        : event.state.revision_id,
    )
    .digest("hex");
  return {
    schema_version: ENGINE_STATE_SCHEMA_VERSION,
    engine_semantics_version: ENGINE_SEMANTICS_VERSION,
    backtest_id: event.state.backtest_id,
    revision_id: event.state.revision_id ?? "builtin",
    cursor_index: event.state.index,
    dataset_sha256: event.state.dataset_sha256,
    config_hash: configHash,
    aggregator: aggregatorState,
    indicator: processors.indicators.getOldState(),
    executor: processors.executor.getOldState(),
    strategy: cloneJsonState(processors.strategy.getOldState(), "strategy"),
  };
}

function cloneJsonState(value: unknown, component: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`${component} state must be JSON serializable`);
  }
}

function assertStatePosition(state: EngineState, event: CursorEvent): void {
  if (
    state.backtest_id !== event.state.backtest_id ||
    state.cursor_index !== event.state.index ||
    state.dataset_sha256 !== event.state.dataset_sha256 ||
    (state.revision_id ?? "builtin") !==
      (event.state.revision_id ?? "builtin")
  ) {
    throw new Error("Restored engine_state does not match the target cursor");
  }
}

function assertAdvancePosition(state: EngineState, event: CursorEvent): void {
  if (state.backtest_id !== event.state.backtest_id) {
    throw new Error("Base engine_state belongs to a different backtest");
  }
  const expectedFirstIndex =
    state.cursor_index === null ? 0 : state.cursor_index + 1;
  const targetIndex = event.state.index;
  if (
    targetIndex === null ||
    event.candles.length === 0 ||
    event.candles[0]!.index !== expectedFirstIndex ||
    event.candles[event.candles.length - 1]!.index !== targetIndex
  ) {
    throw new Error(
      `Cannot advance engine_state from ${state.cursor_index} to ${targetIndex}`,
    );
  }
  if (state.dataset_sha256 !== event.state.dataset_sha256) {
    throw new Error("Dataset hash changed within the active backtest");
  }
  if (
    (state.revision_id ?? "builtin") !==
    (event.state.revision_id ?? "builtin")
  ) {
    throw new Error("User code revision changed within the active backtest");
  }
}

function requireInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid candle ${name}`);
  return value as number;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid candle ${name}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/portfolio/portfolio.ts
````typescript
import type { PositionSide } from "../strategy/strategy.js";

export interface PortfolioLot {
  id: string;
  quantity: number;
  entryPrice: number;
  stopLossPrice: number | null;
  entryIndex: number;
  entryTimestamp: number;
  signalId: string;
  strategy: string;
  timeframe: string;
  /** Short sale proceeds plus initial margin reserved for this lot. */
  reservedCollateral: number;
}

export interface PortfolioState {
  version: 1;
  initialCash: number;
  /** Includes restricted short proceeds; see reservedCollateral. */
  cash: number;
  reservedCollateral: number;
  longLots: PortfolioLot[];
  shortLots: PortfolioLot[];
  realizedPnl: number;
  closedTrades: number;
}

export interface PortfolioPositionSnapshot {
  quantity: number;
  averageEntryPrice: number | null;
  lotCount: number;
  notional: number;
  unrealizedPnl: number;
  stopLossPrices: number[];
}

export interface PortfolioSnapshot {
  initialCash: number;
  cash: number;
  availableCash: number;
  reservedCollateral: number;
  equity: number;
  realizedPnl: number;
  unrealizedPnl: number;
  grossExposure: number;
  netExposure: number;
  closedTrades: number;
  long: PortfolioPositionSnapshot;
  short: PortfolioPositionSnapshot;
}

export interface PortfolioConfig {
  initialCash: number;
  initialMarginFraction: number;
  maintenanceMarginFraction: number;
}

export interface PortfolioCloseResult {
  quantity: number;
  realizedPnl: number;
}

const EPSILON = 1e-10;

/**
 * Owns balances, positions and P&L. It does not decide when orders fill; the
 * Executor calls these methods after its matching and risk checks.
 */
export class Portfolio {
  private readonly config: PortfolioConfig;
  private state: PortfolioState;

  constructor(config: PortfolioConfig) {
    this.config = config;
    this.state = initialState(config.initialCash);
  }

  reset(): void {
    this.state = initialState(this.config.initialCash);
  }

  applyOldState(value: unknown): void {
    if (!isRecord(value) || value.version !== 1) {
      throw new Error("Persisted portfolio state is invalid");
    }

    const initialCash = requireFiniteNumber(value.initialCash, "initialCash");
    const cash = requireFiniteNumber(value.cash, "cash");
    const reservedCollateral = requireFiniteNumber(
      value.reservedCollateral,
      "reservedCollateral",
    );
    const realizedPnl = requireFiniteNumber(value.realizedPnl, "realizedPnl");
    const closedTrades = value.closedTrades;
    if (
      initialCash !== this.config.initialCash ||
      reservedCollateral < 0 ||
      !Number.isSafeInteger(closedTrades) ||
      (closedTrades as number) < 0 ||
      !Array.isArray(value.longLots) ||
      !Array.isArray(value.shortLots) ||
      value.longLots.length + value.shortLots.length > 200
    ) {
      throw new Error("Persisted portfolio balances or positions are invalid");
    }

    const longLots = value.longLots.map((lot) => parseLot(lot, "long"));
    const shortLots = value.shortLots.map((lot) => parseLot(lot, "short"));
    const ids = new Set<string>();
    for (const lot of [...longLots, ...shortLots]) {
      if (ids.has(lot.id)) {
        throw new Error("Persisted portfolio contains duplicate lot ids");
      }
      ids.add(lot.id);
    }

    const shortCollateral = shortLots.reduce(
      (total, lot) => total + lot.reservedCollateral,
      0,
    );
    if (Math.abs(shortCollateral - reservedCollateral) > 1e-6) {
      throw new Error("Persisted portfolio collateral does not match short lots");
    }

    this.state = {
      version: 1,
      initialCash,
      cash,
      reservedCollateral,
      longLots,
      shortLots,
      realizedPnl,
      closedTrades: closedTrades as number,
    };
  }

  getOldState(): PortfolioState {
    return {
      ...this.state,
      longLots: this.state.longLots.map((lot) => ({ ...lot })),
      shortLots: this.state.shortLots.map((lot) => ({ ...lot })),
    };
  }

  lots(side: PositionSide): readonly PortfolioLot[] {
    return side === "long" ? this.state.longLots : this.state.shortLots;
  }

  quantity(side: PositionSide): number {
    return totalQuantity(this.lots(side));
  }

  averageEntryPrice(side: PositionSide): number | null {
    return averageEntryPrice(this.lots(side));
  }

  canOpenLong(quantity: number, price: number): boolean {
    return quantity * price <= this.availableCash() + EPSILON;
  }

  canOpenShort(quantity: number, price: number): boolean {
    const requiredInitialMargin =
      quantity * price * this.config.initialMarginFraction;
    return requiredInitialMargin <= this.availableCash() + EPSILON;
  }

  open(side: PositionSide, lot: PortfolioLot): boolean {
    const notional = lot.quantity * lot.entryPrice;
    if (!Number.isFinite(notional) || notional <= 0) return false;

    if (side === "long") {
      if (!this.canOpenLong(lot.quantity, lot.entryPrice)) return false;
      this.state.cash = Math.max(0, this.state.cash - notional);
      lot.reservedCollateral = 0;
      this.state.longLots.push({ ...lot });
      return true;
    }

    if (!this.canOpenShort(lot.quantity, lot.entryPrice)) return false;
    const reservedCollateral =
      notional * (1 + this.config.initialMarginFraction);
    this.state.cash += notional;
    this.state.reservedCollateral += reservedCollateral;
    this.state.shortLots.push({ ...lot, reservedCollateral });
    return true;
  }

  close(
    side: PositionSide,
    requestedQuantity: number,
    price: number,
    onlyLotId?: string,
  ): PortfolioCloseResult {
    const lots = side === "long" ? this.state.longLots : this.state.shortLots;
    const result = closeLots(lots, requestedQuantity, price, side, onlyLotId);
    if (side === "long") {
      this.state.cash += result.quantity * price;
    } else {
      this.state.cash -= result.quantity * price;
      this.state.reservedCollateral = Math.max(
        0,
        this.state.reservedCollateral - result.releasedCollateral,
      );
    }
    this.state.realizedPnl += result.realizedPnl;
    if (result.closedLastLot) this.state.closedTrades += 1;
    return {
      quantity: result.quantity,
      realizedPnl: result.realizedPnl,
    };
  }

  availableCash(): number {
    return this.state.cash - this.state.reservedCollateral;
  }

  snapshot(markPrice: number): PortfolioSnapshot {
    const long = this.positionSnapshot("long", markPrice);
    const short = this.positionSnapshot("short", markPrice);
    const unrealizedPnl = long.unrealizedPnl + short.unrealizedPnl;
    return {
      initialCash: this.state.initialCash,
      cash: this.state.cash,
      availableCash: this.availableCash(),
      reservedCollateral: this.state.reservedCollateral,
      equity: this.state.cash + long.notional - short.notional,
      realizedPnl: this.state.realizedPnl,
      unrealizedPnl,
      grossExposure: long.notional + short.notional,
      netExposure: long.notional - short.notional,
      closedTrades: this.state.closedTrades,
      long,
      short,
    };
  }

  maintenanceMarginRequired(markPrice: number): number {
    return (
      this.quantity("short") *
      markPrice *
      this.config.maintenanceMarginFraction
    );
  }

  private positionSnapshot(
    side: PositionSide,
    markPrice: number,
  ): PortfolioPositionSnapshot {
    const lots = this.lots(side);
    const quantity = totalQuantity(lots);
    const average = averageEntryPrice(lots);
    const notional = quantity * markPrice;
    const unrealizedPnl = lots.reduce(
      (total, lot) =>
        total +
        (side === "long"
          ? markPrice - lot.entryPrice
          : lot.entryPrice - markPrice) *
          lot.quantity,
      0,
    );
    return {
      quantity,
      averageEntryPrice: average,
      lotCount: lots.length,
      notional,
      unrealizedPnl,
      stopLossPrices: [
        ...new Set(
          lots
            .map(({ stopLossPrice }) => stopLossPrice)
            .filter((price): price is number => price !== null),
        ),
      ].sort((left, right) => left - right),
    };
  }
}

function initialState(initialCash: number): PortfolioState {
  return {
    version: 1,
    initialCash,
    cash: initialCash,
    reservedCollateral: 0,
    longLots: [],
    shortLots: [],
    realizedPnl: 0,
    closedTrades: 0,
  };
}

function closeLots(
  lots: PortfolioLot[],
  requestedQuantity: number,
  price: number,
  side: PositionSide,
  onlyLotId?: string,
): {
  quantity: number;
  realizedPnl: number;
  releasedCollateral: number;
  closedLastLot: boolean;
} {
  let remaining = requestedQuantity;
  let quantity = 0;
  let realizedPnl = 0;
  let releasedCollateral = 0;
  const hadLots = lots.length > 0;
  const orderedLots = [...lots]
    .filter((lot) => onlyLotId === undefined || lot.id === onlyLotId)
    .sort(compareLots);

  for (const lot of orderedLots) {
    if (remaining <= EPSILON) break;
    const closedQuantity = Math.min(lot.quantity, remaining);
    const fraction = closedQuantity / lot.quantity;
    lot.quantity -= closedQuantity;
    remaining -= closedQuantity;
    quantity += closedQuantity;
    realizedPnl +=
      (side === "long" ? price - lot.entryPrice : lot.entryPrice - price) *
      closedQuantity;
    if (side === "short") {
      const released = lot.reservedCollateral * fraction;
      lot.reservedCollateral -= released;
      releasedCollateral += released;
    }
  }

  for (let index = lots.length - 1; index >= 0; index -= 1) {
    if (lots[index]!.quantity <= EPSILON) lots.splice(index, 1);
  }

  return {
    quantity,
    realizedPnl,
    releasedCollateral,
    closedLastLot: hadLots && lots.length === 0,
  };
}

function parseLot(value: unknown, side: PositionSide): PortfolioLot {
  if (!isRecord(value)) throw new Error("Persisted portfolio lot is invalid");
  const id = requireString(value.id, "lot id");
  const quantity = requirePositiveFinite(value.quantity, "lot quantity");
  const entryPrice = requirePositiveFinite(value.entryPrice, "lot entryPrice");
  const stopLossPrice =
    value.stopLossPrice === null
      ? null
      : requirePositiveFinite(value.stopLossPrice, "lot stopLossPrice");
  const entryIndex = value.entryIndex;
  const entryTimestamp = value.entryTimestamp;
  const reservedCollateral =
    side === "long"
      ? requireFiniteNumber(value.reservedCollateral, "lot reservedCollateral")
      : requirePositiveFinite(
          value.reservedCollateral,
          "short lot reservedCollateral",
        );
  if (
    (stopLossPrice !== null &&
      (side === "long"
        ? stopLossPrice >= entryPrice
        : stopLossPrice <= entryPrice)) ||
    !Number.isSafeInteger(entryIndex) ||
    (entryIndex as number) < 0 ||
    !Number.isSafeInteger(entryTimestamp) ||
    typeof value.signalId !== "string" ||
    typeof value.strategy !== "string" ||
    typeof value.timeframe !== "string" ||
    reservedCollateral < 0
  ) {
    throw new Error("Persisted portfolio lot has invalid values");
  }
  return {
    id,
    quantity,
    entryPrice,
    stopLossPrice,
    entryIndex: entryIndex as number,
    entryTimestamp: entryTimestamp as number,
    signalId: requireString(value.signalId, "lot signalId"),
    strategy: requireString(value.strategy, "lot strategy"),
    timeframe: requireString(value.timeframe, "lot timeframe"),
    reservedCollateral,
  };
}

function totalQuantity(lots: readonly PortfolioLot[]): number {
  return lots.reduce((total, lot) => total + lot.quantity, 0);
}

function averageEntryPrice(lots: readonly PortfolioLot[]): number | null {
  const quantity = totalQuantity(lots);
  if (quantity <= EPSILON) return null;
  return (
    lots.reduce((total, lot) => total + lot.quantity * lot.entryPrice, 0) /
    quantity
  );
}

function compareLots(left: PortfolioLot, right: PortfolioLot): number {
  return left.entryIndex - right.entryIndex || left.id.localeCompare(right.id);
}

function requirePositiveFinite(value: unknown, name: string): number {
  const result = requireFiniteNumber(value, name);
  if (result <= 0) throw new Error(`Persisted portfolio ${name} is invalid`);
  return result;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Persisted portfolio ${name} is invalid`);
  }
  return value;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Persisted portfolio ${name} is invalid`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/publisher/engine-result-publisher.ts
````typescript
import { jetstream } from "@nats-io/jetstream";
import { headers } from "@nats-io/nats-core";

import type { OnEventResult } from "../pipeline/on-event.js";
import type { CursorEvent } from "../events/cursor-event.js";

const ENGINE_SUBJECT = "engine.events";
const MAX_ENGINE_RESULT_PAYLOAD_BYTES = 64 * 1024 * 1024;

export class EngineResultTooLargeError extends Error {
  constructor(payloadBytes: number) {
    super(
      `Engine result is ${payloadBytes} bytes; NATS allows at most ${MAX_ENGINE_RESULT_PAYLOAD_BYTES}`,
    );
    this.name = "EngineResultTooLargeError";
  }
}

export async function publishEngineResult(
  js: ReturnType<typeof jetstream>,
  eventId: string,
  opSeq: number,
  result: OnEventResult,
): Promise<void> {
  const payload = new TextEncoder().encode(
    JSON.stringify({
      schema_version: 1,
      event_id: eventId,
      op_seq: opSeq,
      backtest_id: result.engine_state.backtest_id,
      cursor_index: result.engine_state.cursor_index,
      engine_state: result.engine_state,
      indicator_values: result.indicatorValues,
      indicator_markers: result.indicatorMarkers,
      strategy_signals: result.strategySignals,
      execution_intents: result.executionIntents,
      portfolio_snapshots: result.portfolioSnapshots,
    }),
  );
  if (payload.byteLength > MAX_ENGINE_RESULT_PAYLOAD_BYTES) {
    throw new EngineResultTooLargeError(payload.byteLength);
  }
  const messageHeaders = headers();
  messageHeaders.set("Master-Op-Seq", String(opSeq));
  await js.publish(ENGINE_SUBJECT, payload, {
    msgID: eventId,
    headers: messageHeaders,
    timeout: 5_000,
  });
}

export async function publishEngineFailure(
  js: ReturnType<typeof jetstream>,
  event: CursorEvent,
  error: unknown,
): Promise<void> {
  if (event.op_seq === null) {
    throw new Error("Cannot publish a failed cursor event without op_seq");
  }
  const message = error instanceof Error ? error.message : "Engine execution failed";
  const payload = new TextEncoder().encode(
    JSON.stringify({
      schema_version: 1,
      event_id: event.event_id,
      op_seq: event.op_seq,
      backtest_id: event.state.backtest_id,
      cursor_index: event.state.index,
      error: message.slice(0, 1_000),
    }),
  );
  const messageHeaders = headers();
  messageHeaders.set("Master-Op-Seq", String(event.op_seq));
  await js.publish(ENGINE_SUBJECT, payload, {
    msgID: event.event_id,
    headers: messageHeaders,
    timeout: 5_000,
  });
}
````

## File: src/state/engine-state.ts
````typescript
import type { AggregatorSnapshot } from "../aggregator/candle-aggregator.js";
import type { ExecutorState } from "../executor/executor.js";
import type { IndicatorState } from "../indicators/indicators.js";

export interface EngineState {
  /** Current snapshots use schema 2; schema 1 is parsed only to fail safely. */
  schema_version: 1 | 2;
  /** Bump when calculation semantics change, even if the snapshot shape does not. */
  engine_semantics_version?: number;
  backtest_id: string | null;
  /** Immutable custom-code revision used to produce this state. */
  revision_id?: string;
  cursor_index: number | null;
  dataset_sha256: string | null;
  config_hash: string;
  aggregator: AggregatorSnapshot;
  indicator: IndicatorState;
  executor: ExecutorState;
  /** Optional for compatibility with snapshots written before strategies existed. */
  strategy?: unknown;
}

export const ENGINE_STATE_SCHEMA_VERSION = 2;
// Keep in sync with ENGINE_SEMANTICS_VERSION in bin/master/src/state.rs.
export const ENGINE_SEMANTICS_VERSION = 1;

export interface MasterRecoveryState {
  engine_state: EngineState | null;
  pending_event_id: string | null;
}

const MASTER_RECOVERY_TIMEOUT_MS = 30_000;

export function parseEngineState(value: unknown): EngineState {
  if (
    !isRecord(value) ||
    (value.schema_version !== 1 && value.schema_version !== ENGINE_STATE_SCHEMA_VERSION)
  ) {
    throw new Error("Unsupported or invalid engine_state");
  }
  if (
    value.engine_semantics_version !== undefined &&
    (!Number.isSafeInteger(value.engine_semantics_version) ||
      (value.engine_semantics_version as number) < 1)
  ) {
    throw new Error("Engine state has an invalid engine_semantics_version");
  }
  if (
    (value.backtest_id !== null && typeof value.backtest_id !== "string") ||
    (value.revision_id !== undefined &&
      typeof value.revision_id !== "string") ||
    (value.dataset_sha256 !== null && typeof value.dataset_sha256 !== "string") ||
    typeof value.config_hash !== "string" ||
    value.config_hash.length === 0
  ) {
    throw new Error("Engine state is missing its backtest or configuration identity");
  }
  if (
    value.cursor_index !== null &&
    (!Number.isSafeInteger(value.cursor_index) || (value.cursor_index as number) < 0)
  ) {
    throw new Error("Engine state cursor_index must be null or a non-negative integer");
  }
  if (
    !isRecord(value.aggregator) ||
    !isRecord(value.indicator) ||
    !isRecord(value.executor)
  ) {
    throw new Error("Engine state is missing a component snapshot");
  }

  return value as unknown as EngineState;
}

export function assertCurrentEngineSemantics(state: EngineState): void {
  if (
    state.schema_version !== ENGINE_STATE_SCHEMA_VERSION ||
    state.engine_semantics_version !== ENGINE_SEMANTICS_VERSION
  ) {
    const storedVersion =
      state.engine_semantics_version === undefined
        ? "missing"
        : String(state.engine_semantics_version);
    throw new Error(
      `Unsupported engine state version (schema=${state.schema_version}, ` +
        `semantics=${storedVersion}); current is ` +
        `(schema=${ENGINE_STATE_SCHEMA_VERSION}, semantics=${ENGINE_SEMANTICS_VERSION})`,
    );
  }
}

export async function fetchMasterRecoveryState(): Promise<MasterRecoveryState> {
  const masterUrl = process.env.MASTER_URL ?? "http://127.0.0.1:3000";
  let response: Response;
  try {
    response = await fetch(`${masterUrl}/master/engine-state`, {
      signal: AbortSignal.timeout(MASTER_RECOVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error(
        `Master recovery request timed out after ${MASTER_RECOVERY_TIMEOUT_MS} ms: ${detail}`,
        { cause: error },
      );
    }
    throw new Error(`Master recovery request failed: ${detail}`, {
      cause: error,
    });
  }
  if (!response.ok) {
    throw new Error(`Master recovery request failed with HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!isRecord(payload)) {
    throw new Error("Master recovery response must be an object");
  }
  const engineState =
    payload.engine_state === null ? null : parseEngineState(payload.engine_state);
  const pendingEventId = payload.pending_event_id;
  if (pendingEventId !== null && typeof pendingEventId !== "string") {
    throw new Error("Master pending_event_id must be a string or null");
  }
  return {
    engine_state: engineState,
    pending_event_id: pendingEventId as string | null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/strategy/strategy.ts
````typescript
import type { OhlcvBar } from "../indicators/series/types.js";
import type { PortfolioSnapshot } from "../portfolio/portfolio.js";

/** Position direction tracked independently from the transaction side. */
export type PositionSide = "long" | "short";
export type PositionAction = "open" | "add" | "reduce" | "close";
export type OrderSide = "buy" | "sell";
/** Legacy action vocabulary retained for fills and older strategy revisions. */
export type OrderEffect = PositionAction;
export type OrderType = "market" | "limit" | "stop";

export interface StrategySignalRecord {
  id: string;
  strategy: string;
  /** Actual transaction side for chart compatibility. */
  action: OrderSide;
  positionSide: PositionSide;
  effect: PositionAction;
  timeframe: string;
  completedAtIndex: number;
  fastValue: number;
  slowValue: number;
  stopLossPercent?: number;
}

export interface StrategyFillUpdate {
  orderId: string;
  signalId: string;
  positionSide: PositionSide;
  action: OrderSide;
  effect: PositionAction;
  index: number;
  price: number;
  quantity: number;
  tradePnl: number | null;
  reason?: "stop-loss" | "margin-liquidation";
}

/** Read-only execution context supplied immediately before strategy evaluation. */
export interface StrategyContext {
  index: number;
  symbol: string;
  candle: OhlcvBar;
  portfolio: PortfolioSnapshot;
  /** Fills from stops and pending orders processed before this update. */
  fills: readonly StrategyFillUpdate[];
}

interface StrategyOrderIntentBase {
  kind: "order";
  id: string;
  strategy: string;
  type: OrderType;
  timeframe: string;
  completedAtIndex: number;
  /** Fraction of initial cash to allocate to a long entry. */
  cashFraction?: number;
  /** Fraction of initial equity to allocate as short notional. */
  notionalFraction?: number;
  /** Required for limit and stop orders. */
  price?: number;
  /**
   * Signed distance from entry: negative for long stops, positive for short
   * stops (for example -1 for a long stop 1% below entry).
   */
  stopLossPercent?: number;
  /** Optional values retained as chart metadata. */
  fastValue?: number;
  slowValue?: number;
}

/**
 * New explicit position/action form plus the legacy long-only side/effect
 * form. Legacy intents continue to work and are normalized as long orders.
 */
export type StrategyOrderIntent = StrategyOrderIntentBase &
  (
    | {
        positionSide: PositionSide;
        action: "open" | "add";
        /** Exact entry quantity; omitted to use the configured sizing. */
        quantity?: number;
        side?: never;
        effect?: never;
      }
    | {
        positionSide: PositionSide;
        action: "reduce";
        /** Partial exits must specify an exact quantity. */
        quantity: number;
        side?: never;
        effect?: never;
      }
    | {
        positionSide: PositionSide;
        action: "close";
        /** A close exits the full position and must not specify a quantity. */
        quantity?: never;
        side?: never;
        effect?: never;
      }
    | {
        side: "buy";
        effect: "open" | "add";
        quantity?: number;
        positionSide?: never;
        action?: never;
      }
    | {
        side: "sell";
        effect: "reduce";
        quantity: number;
        positionSide?: never;
        action?: never;
      }
    | {
        side: "sell";
        effect: "close";
        quantity?: never;
        positionSide?: never;
        action?: never;
      }
  );

export interface StrategyExecutionConfig {
  pyramiding?: {
    enabled?: boolean;
    /** Maximum simultaneous entry lots per direction, including pending entries. */
    maxEntries?: number;
    /** Default cash allocation per long entry as a fraction of initial cash. */
    entryCashFraction?: number;
    /** Default short notional per entry as a fraction of initial cash. */
    entryNotionalFraction?: number;
  };
  margin?: {
    /** Initial margin required as a fraction of short notional. */
    initialMarginFraction?: number;
    /** Maintenance margin required as a fraction of short notional. */
    maintenanceMarginFraction?: number;
  };
}

export interface UserStrategy {
  update(
    indicatorValues: readonly import("../indicators/indicators.js").IndicatorValue[],
    context?: StrategyContext,
  ): StrategyOrderIntent[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
  execution?: StrategyExecutionConfig;
}
````

## File: src/utils/sleep.ts
````typescript
export const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
````

## File: src/utils/to-ohlcv-bar.ts
````typescript
import type { Candle } from "../aggregator/candle-aggregator.js";
import type { OhlcvBar } from "../indicators/series/types.js";

export function toOhlcvBar(candle: Candle): OhlcvBar {
  return {
    time: candle.timestamp / 1_000,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume,
  };
}
````

## File: src/workspace/contracts.ts
````typescript
import type { IndicatorValue } from "../indicators/indicators.js";
import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type {
  StrategyContext,
  StrategyExecutionConfig,
  StrategyOrderIntent,
} from "../strategy/strategy.js";

export interface UserStrategy {
  update(
    indicatorValues: readonly IndicatorValue[],
    context?: StrategyContext,
  ): StrategyOrderIntent[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
  execution?: StrategyExecutionConfig;
}

export interface UserIndicatorsModule {
  createIndicators(): OhlcvIndicatorCalculator[];
}

export interface UserStrategyModule {
  createStrategy(): UserStrategy;
}
````

## File: src/workspace/indicator-preview.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type { UserRuntime } from "./runtime.js";
import { calculateIndicatorPreview } from "./indicator-preview.js";

test("preview calculates candidate outputs from the UI bars for the indicator timeframe", () => {
  const runtime = {
    revisionId: "preview",
    indicators: [
      {
        name: "30m-close",
        timeframe: "30m",
        update: (bar) => ({ value: bar.close * 2, state: null }),
      } satisfies OhlcvIndicatorCalculator,
    ],
    indicatorVisuals: [],
    strategy: {} as UserRuntime["strategy"],
    aggregatorTimeframes: [30],
  } satisfies UserRuntime;
  const preview = calculateIndicatorPreview(runtime, {
    cursor: 2,
    chart_bars: {
      "1m": [100, 110, 120].map((close, completedAtIndex) => ({
        completedAtIndex,
        bar: {
          time: 1_700_000_000 + completedAtIndex * 60,
          open: close,
          high: close + 1,
          low: close - 1,
          close,
          volume: 1,
        },
      })),
      "30m": [
        {
          completedAtIndex: 2,
          bar: {
            time: 1_700_000_000,
            open: 100,
            high: 150,
            low: 90,
            close: 140,
            volume: 3,
          },
        },
      ],
    },
  });

  assert.equal(preview.bars_processed, 3);
  assert.deepEqual(preview.indicators, [
    { name: "30m-close", timeframe: "30m" },
  ]);
  assert.deepEqual(preview.points, [
    {
      name: "30m-close",
      timeframe: "30m",
      value: 280,
      completedAtIndex: 2,
      time: 1_700_000_000,
    },
  ]);
});

test("preview rejects when the UI has no bars for a proposed timeframe", () => {
  const runtime = {
    revisionId: "preview",
    indicators: [
      {
        name: "30m-close",
        timeframe: "30m",
        update: (bar) => ({ value: bar.close, state: null }),
      } satisfies OhlcvIndicatorCalculator,
    ],
    indicatorVisuals: [],
    strategy: {} as UserRuntime["strategy"],
    aggregatorTimeframes: [30],
  } satisfies UserRuntime;

  assert.throws(
    () =>
      calculateIndicatorPreview(runtime, {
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
    /does not have chart data for 30m/,
  );
});
````

## File: src/workspace/indicator-preview.ts
````typescript
import { Indicators } from "../indicators/indicators.js";
import type { IndicatorValue } from "../indicators/indicators.js";
import type {
  IndicatorMarker,
  OhlcvBar,
} from "../indicators/series/types.js";
import type { UserRuntime } from "./runtime.js";

const MAX_PREVIEW_POINTS_PER_SERIES = 1_000;
const MAX_PREVIEW_MARKERS = 2_000;

export interface IndicatorPreviewInput {
  cursor: number;
  chart_bars: Record<
    string,
    Array<{
      completedAtIndex: number;
      bar: OhlcvBar;
    }>
  >;
}

export interface IndicatorPreviewPoint extends IndicatorValue {
  time: number;
}

export interface IndicatorPreviewOutput {
  indicators: Array<{
    name: string;
    timeframe: string;
    visual?: unknown;
  }>;
  points: IndicatorPreviewPoint[];
  markers: Array<IndicatorMarker & { time: number }>;
  bars_processed: number;
}

export function calculateIndicatorPreview(
  runtime: UserRuntime,
  rawInput: unknown,
): IndicatorPreviewOutput {
  if (
    !isRecord(rawInput) ||
    !Number.isSafeInteger(rawInput.cursor) ||
    (rawInput.cursor as number) < 0 ||
    !isRecord(rawInput.chart_bars) ||
    !Array.isArray(rawInput.chart_bars["1m"])
  ) {
    throw new Error("Indicator preview data is invalid");
  }
  const input = rawInput as unknown as IndicatorPreviewInput;
  const cursor = input.cursor;
  const sourceBars = input.chart_bars["1m"];
  if (
    sourceBars.length !== cursor + 1 ||
    sourceBars.some(
      (entry, index) =>
        entry.completedAtIndex !== index || !isValidOhlcvBar(entry.bar),
    )
  ) {
    throw new Error("Indicator preview needs the complete 1m chart history");
  }

  const barsByIndex = new Map<
    number,
    Map<string, { time: number; bar: OhlcvBar }>
  >();
  const timeframes = [
    ...new Set(
      runtime.indicators
        .map(({ timeframe }) => timeframe)
        .filter((timeframe) => timeframe !== "1m"),
    ),
  ].sort((left, right) => timeframeMinutes(left) - timeframeMinutes(right));
  for (const timeframe of timeframes) {
    const series = input.chart_bars[timeframe];
    if (!series) {
      throw new Error(`The UI does not have chart data for ${timeframe}`);
    }
    let previousIndex = -1;
    for (const entry of series) {
      if (
        !Number.isSafeInteger(entry.completedAtIndex) ||
        entry.completedAtIndex < 0 ||
        entry.completedAtIndex > cursor ||
        entry.completedAtIndex < previousIndex ||
        !isValidOhlcvBar(entry.bar)
      ) {
        throw new Error("Indicator preview contains invalid chart bars");
      }
      previousIndex = entry.completedAtIndex;
      const byTimeframe =
        barsByIndex.get(entry.completedAtIndex) ?? new Map();
      if (byTimeframe.has(timeframe)) {
        throw new Error("Indicator preview contains duplicate timeframe bars");
      }
      byTimeframe.set(timeframe, {
        time: entry.bar.time,
        bar: entry.bar,
      });
      barsByIndex.set(entry.completedAtIndex, byTimeframe);
    }
  }

  const indicators = new Indicators(runtime.indicators);
  const pointsBySeries = new Map<
    string,
    { items: IndicatorPreviewPoint[]; next: number }
  >();
  const markers: Array<IndicatorMarker & { time: number }> = [];
  let nextMarker = 0;
  const capture = (
    values: readonly IndicatorValue[],
    newMarkers: readonly IndicatorMarker[],
    time: number,
  ) => {
    for (const value of values) {
      if (
        value.value !== null &&
        (typeof value.value !== "number" || !Number.isFinite(value.value))
      ) {
        throw new Error(
          `Indicator '${value.name}' returned an invalid preview value`,
        );
      }
      const key = `${value.name}\0${value.timeframe}`;
      const buffer = pointsBySeries.get(key) ?? { items: [], next: 0 };
      const point = { ...value, time };
      if (buffer.items.length < MAX_PREVIEW_POINTS_PER_SERIES) {
        buffer.items.push(point);
      } else {
        buffer.items[buffer.next] = point;
        buffer.next =
          (buffer.next + 1) % MAX_PREVIEW_POINTS_PER_SERIES;
      }
      pointsBySeries.set(key, buffer);
    }
    for (const marker of newMarkers) {
      const markerWithTime = { ...marker, time };
      if (markers.length < MAX_PREVIEW_MARKERS) {
        markers.push(markerWithTime);
      } else {
        markers[nextMarker] = markerWithTime;
        nextMarker = (nextMarker + 1) % MAX_PREVIEW_MARKERS;
      }
    }
  };

  for (let index = 0; index <= cursor; index++) {
    const source = sourceBars[index]!.bar;
    const sourceUpdate = indicators.updateSourceBarWithMarkers(source, index);
    capture(sourceUpdate.values, sourceUpdate.markers, source.time);
    const completedByTimeframe = barsByIndex.get(index);
    if (!completedByTimeframe) continue;
    for (const timeframe of timeframes) {
      const completed = completedByTimeframe.get(timeframe);
      if (!completed) continue;
      const update = indicators.updateWithMarkers([
        {
          timeframe,
          bucketStart: completed.time * 1_000,
          completedAtIndex: index,
          candle: {
            timestamp: completed.time * 1_000,
            open: completed.bar.open,
            high: completed.bar.high,
            low: completed.bar.low,
            close: completed.bar.close,
            volume: completed.bar.volume,
          },
        },
      ]);
      capture(update.values, update.markers, completed.time);
    }
  }

  const points = [...pointsBySeries.values()].flatMap(({ items, next }) =>
    items.length < MAX_PREVIEW_POINTS_PER_SERIES
      ? items
      : [...items.slice(next), ...items.slice(0, next)],
  );
  return {
    indicators: runtime.indicators.map(({ name, timeframe, visual }) => ({
      name,
      timeframe,
      ...(visual === undefined ? {} : { visual }),
    })),
    points,
    markers:
      markers.length < MAX_PREVIEW_MARKERS
        ? markers
        : [...markers.slice(nextMarker), ...markers.slice(0, nextMarker)],
    bars_processed: cursor + 1,
  };
}

function isValidOhlcvBar(value: unknown): value is OhlcvBar {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.time) &&
    [value.open, value.high, value.low, value.close, value.volume].every(
      (item) => typeof item === "number" && Number.isFinite(item),
    ) &&
    (value.high as number) >= Math.max(value.open as number, value.close as number) &&
    (value.low as number) <= Math.min(value.open as number, value.close as number) &&
    (value.high as number) >= (value.low as number) &&
    (value.volume as number) >= 0
  );
}

function timeframeMinutes(timeframe: string): number {
  const match = /^(\d+)(m|h|d)$/.exec(timeframe);
  if (!match) return Number.MAX_SAFE_INTEGER;
  const value = Number(match[1]);
  return value * (match[2] === "d" ? 1_440 : match[2] === "h" ? 60 : 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/workspace/openapi.json
````json
{
  "openapi": "3.1.0",
  "info": {
    "title": "Backtesting Workspace API",
    "version": "1.1.0",
    "description": "Workspace draft, validation, and activation API. Draft writes use optimistic revision checks."
  },
  "servers": [
    {
      "url": "http://127.0.0.1:3101"
    }
  ],
  "paths": {
    "/workspace/files": {
      "get": {
        "operationId": "getWorkspaceDraft",
        "responses": {
          "200": {
            "description": "Current draft and its deterministic workspace revision.",
            "headers": {
              "ETag": {
                "$ref": "#/components/headers/WorkspaceETag"
              }
            },
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/WorkspaceDraft"
                }
              }
            }
          }
        }
      },
      "put": {
        "operationId": "saveWorkspaceBatch",
        "summary": "Atomically save multiple draft resources",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/WorkspaceBatch"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Batch saved and new revision returned.",
            "headers": {
              "ETag": {
                "$ref": "#/components/headers/WorkspaceETag"
              }
            },
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/WorkspaceSaveResult"
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "409": {
            "$ref": "#/components/responses/RevisionConflict"
          },
          "413": {
            "$ref": "#/components/responses/Error"
          }
        }
      }
    },
    "/workspace/files/{file}": {
      "parameters": [
        {
          "name": "file",
          "in": "path",
          "required": true,
          "schema": {
            "enum": [
              "indicators",
              "strategy"
            ]
          }
        },
        {
          "$ref": "#/components/parameters/IfMatch"
        }
      ],
      "put": {
        "operationId": "saveWorkspaceFile",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                  "content"
                ],
                "properties": {
                  "content": {
                    "type": "string",
                    "maxLength": 262144,
                    "description": "UTF-8 source content; byte length must not exceed 262144.",
                    "x-maxBytes": 262144
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "File saved and new workspace revision returned.",
            "headers": {
              "ETag": {
                "$ref": "#/components/headers/WorkspaceETag"
              }
            },
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/WorkspaceSaveResult"
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "409": {
            "$ref": "#/components/responses/RevisionConflict"
          },
          "413": {
            "$ref": "#/components/responses/Error"
          },
          "428": {
            "$ref": "#/components/responses/PreconditionRequired"
          }
        }
      }
    },
    "/workspace/aggregator": {
      "put": {
        "operationId": "saveWorkspaceAggregator",
        "parameters": [
          {
            "$ref": "#/components/parameters/IfMatch"
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/Aggregator"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Aggregator saved and new workspace revision returned.",
            "headers": {
              "ETag": {
                "$ref": "#/components/headers/WorkspaceETag"
              }
            },
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/WorkspaceSaveResult"
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "409": {
            "$ref": "#/components/responses/RevisionConflict"
          },
          "428": {
            "$ref": "#/components/responses/PreconditionRequired"
          }
        }
      }
    },
    "/workspace/revisions/{revision_id}/visuals": {
      "parameters": [
        {
          "name": "revision_id",
          "in": "path",
          "required": true,
          "schema": {
            "oneOf": [
              {
                "const": "builtin"
              },
              {
                "$ref": "#/components/schemas/Sha256"
              }
            ]
          }
        }
      ],
      "get": {
        "operationId": "getRevisionVisuals",
        "responses": {
          "200": {
            "description": "Validated visualization manifest for a revision.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "additionalProperties": false,
                  "required": [
                    "revision_id",
                    "indicators"
                  ],
                  "properties": {
                    "revision_id": {
                      "type": "string"
                    },
                    "indicators": {
                      "type": "array",
                      "items": {
                        "type": "object"
                      }
                    }
                  }
                }
              }
            }
          },
          "422": {
            "$ref": "#/components/responses/Error"
          }
        }
      }
    },
    "/workspace/validate": {
      "post": {
        "operationId": "validateWorkspaceRevision",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                  "expected_revision"
                ],
                "properties": {
                  "expected_revision": {
                    "$ref": "#/components/schemas/Sha256"
                  },
                  "indicators": {
                    "type": "string",
                    "maxLength": 262144,
                    "description": "Optional candidate indicators.ts source to validate without saving it.",
                    "x-maxBytes": 262144
                  },
                  "strategy": {
                    "type": "string",
                    "maxLength": 262144,
                    "description": "Optional candidate strategy.ts source to validate without saving it.",
                    "x-maxBytes": 262144
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Validation result tied to the exact captured revision. Supplied indicators.ts and/or strategy.ts candidates are validated together without saving them.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "additionalProperties": false,
                  "required": [
                    "validated_revision",
                    "valid",
                    "errors"
                  ],
                  "properties": {
                    "validated_revision": {
                      "$ref": "#/components/schemas/Sha256"
                    },
                    "valid": {
                      "type": "boolean"
                    },
                    "errors": {
                      "type": "array",
                      "items": {
                        "type": "string"
                      }
                    }
                  }
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "409": {
            "$ref": "#/components/responses/RevisionConflict"
          }
        }
      }
    },
    "/workspace/strategy-flow": {
      "post": {
        "operationId": "analyzeWorkspaceStrategyFlow",
        "description": "Statically extracts a bounded control-flow graph from candidate strategy.ts source. The source is parsed but never executed; this analysis is independent of the current draft revision.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                  "strategy"
                ],
                "properties": {
                  "strategy": {
                    "type": "string",
                    "maxLength": 262144,
                    "description": "Candidate strategy.ts source; UTF-8 byte length must not exceed 262144.",
                    "x-maxBytes": 262144
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Static strategy flow graph tied to the exact source hash.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "additionalProperties": false,
                  "required": [
                    "graph"
                  ],
                  "properties": {
                    "graph": {
                      "type": "object",
                      "required": [
                        "version",
                        "source_hash",
                        "status",
                        "entry",
                        "nodes",
                        "edges",
                        "warnings"
                      ],
                      "properties": {
                        "version": {
                          "const": 1
                        },
                        "source_hash": {
                          "$ref": "#/components/schemas/Sha256"
                        },
                        "status": {
                          "enum": [
                            "complete",
                            "partial"
                          ]
                        },
                        "entry": {
                          "type": "string"
                        },
                        "nodes": {
                          "type": "array",
                          "maxItems": 200,
                          "items": {
                            "type": "object",
                            "required": [
                              "id",
                              "kind",
                              "label"
                            ],
                            "properties": {
                              "id": {
                                "type": "string"
                              },
                              "kind": {
                                "enum": [
                                  "start",
                                  "decision",
                                  "action",
                                  "order",
                                  "end",
                                  "unsupported"
                                ]
                              },
                              "label": {
                                "type": "string"
                              },
                              "source_line": {
                                "type": "integer",
                                "minimum": 1
                              }
                            }
                          }
                        },
                        "edges": {
                          "type": "array",
                          "maxItems": 1000,
                          "items": {
                            "type": "object",
                            "required": [
                              "from",
                              "to"
                            ],
                            "properties": {
                              "from": {
                                "type": "string"
                              },
                              "to": {
                                "type": "string"
                              },
                              "label": {
                                "type": "string"
                              }
                            }
                          }
                        },
                        "warnings": {
                          "type": "array",
                          "items": {
                            "type": "string"
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "413": {
            "$ref": "#/components/responses/Error"
          }
        }
      }
    },
    "/workspace/preview": {
      "post": {
        "operationId": "previewWorkspaceIndicators",
        "description": "Calculates a candidate indicator revision in the isolated validator, using the exact chart-bar data currently held by the UI. It neither saves nor activates the candidate.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                  "expected_revision",
                  "indicators",
                  "cursor",
                  "chart_bars"
                ],
                "properties": {
                  "expected_revision": {
                    "$ref": "#/components/schemas/Sha256"
                  },
                  "indicators": {
                    "type": "string",
                    "maxLength": 262144,
                    "x-maxBytes": 262144
                  },
                  "cursor": {
                    "type": "integer",
                    "minimum": 0
                  },
                  "chart_bars": {
                    "type": "object",
                    "description": "Per-timeframe OHLCV bars and completedAtIndex values from the UI backtest store.",
                    "additionalProperties": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "required": [
                          "completedAtIndex",
                          "bar"
                        ],
                        "properties": {
                          "completedAtIndex": {
                            "type": "integer",
                            "minimum": 0
                          },
                          "bar": {
                            "type": "object",
                            "required": [
                              "time",
                              "open",
                              "high",
                              "low",
                              "close",
                              "volume"
                            ],
                            "properties": {
                              "time": {
                                "type": "integer"
                              },
                              "open": {
                                "type": "number"
                              },
                              "high": {
                                "type": "number"
                              },
                              "low": {
                                "type": "number"
                              },
                              "close": {
                                "type": "number"
                              },
                              "volume": {
                                "type": "number"
                              }
                            }
                          }
                        }
                      }
                    },
                    "x-maxBars": 200000
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Latest candidate indicator outputs for the requested chart cursor.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "validated_revision",
                    "cursor",
                    "bars_processed",
                    "indicators",
                    "points",
                    "markers"
                  ],
                  "properties": {
                    "validated_revision": {
                      "$ref": "#/components/schemas/Sha256"
                    },
                    "cursor": {
                      "type": "integer"
                    },
                    "bars_processed": {
                      "type": "integer"
                    },
                    "indicators": {
                      "type": "array",
                      "items": {
                        "type": "object"
                      }
                    },
                    "points": {
                      "type": "array",
                      "items": {
                        "type": "object"
                      }
                    },
                    "markers": {
                      "type": "array",
                      "items": {
                        "type": "object"
                      }
                    }
                  }
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "409": {
            "$ref": "#/components/responses/RevisionConflict"
          },
          "413": {
            "$ref": "#/components/responses/Error"
          },
          "422": {
            "$ref": "#/components/responses/Error"
          }
        }
      }
    },
    "/workspace/apply": {
      "post": {
        "operationId": "applyWorkspaceRevision",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                  "expected_revision"
                ],
                "properties": {
                  "expected_revision": {
                    "$ref": "#/components/schemas/Sha256"
                  },
                  "idempotency_key": {
                    "type": "string",
                    "format": "uuid"
                  },
                  "symbol": {
                    "type": "string",
                    "minLength": 1
                  }
                }
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Exact approved revision activated.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": [
                    "revision_id",
                    "backtest"
                  ],
                  "properties": {
                    "revision_id": {
                      "$ref": "#/components/schemas/Sha256"
                    },
                    "backtest": {
                      "type": "object"
                    }
                  }
                }
              }
            }
          },
          "400": {
            "$ref": "#/components/responses/Error"
          },
          "409": {
            "$ref": "#/components/responses/RevisionConflict"
          },
          "422": {
            "$ref": "#/components/responses/Error"
          },
          "503": {
            "$ref": "#/components/responses/Error"
          }
        }
      }
    }
  },
  "components": {
    "parameters": {
      "IfMatch": {
        "name": "If-Match",
        "in": "header",
        "required": true,
        "description": "Strong ETag returned by GET /workspace/files, including quotes.",
        "schema": {
          "type": "string",
          "pattern": "^\"[a-f0-9]{64}\"$"
        }
      }
    },
    "headers": {
      "WorkspaceETag": {
        "description": "Strong ETag for workspace_revision.",
        "schema": {
          "type": "string",
          "pattern": "^\"[a-f0-9]{64}\"$"
        }
      }
    },
    "responses": {
      "Error": {
        "description": "Invalid request or workspace error.",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/Error"
            }
          }
        }
      },
      "RevisionConflict": {
        "description": "The expected workspace revision is stale; no writes are performed.",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/Error"
            }
          }
        }
      },
      "PreconditionRequired": {
        "description": "If-Match header is required.",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/Error"
            }
          }
        }
      }
    },
    "schemas": {
      "Sha256": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "Aggregator": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "timeframes"
        ],
        "properties": {
          "timeframes": {
            "type": "array",
            "minItems": 1,
            "uniqueItems": true,
            "items": {
              "type": "integer",
              "minimum": 2,
              "maximum": 150119987579
            }
          }
        }
      },
      "WorkspaceDraft": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "files",
          "indicators",
          "strategy",
          "aggregator",
          "workspace_revision",
          "file_hashes"
        ],
        "properties": {
          "files": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "id",
                "name"
              ],
              "properties": {
                "id": {
                  "enum": [
                    "indicators",
                    "strategy"
                  ]
                },
                "name": {
                  "type": "string"
                }
              }
            }
          },
          "indicators": {
            "type": "string"
          },
          "strategy": {
            "type": "string"
          },
          "aggregator": {
            "$ref": "#/components/schemas/Aggregator"
          },
          "workspace_revision": {
            "$ref": "#/components/schemas/Sha256"
          },
          "file_hashes": {
            "$ref": "#/components/schemas/FileHashes"
          }
        }
      },
      "FileHashes": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "indicators",
          "strategy",
          "aggregator"
        ],
        "properties": {
          "indicators": {
            "$ref": "#/components/schemas/Sha256"
          },
          "strategy": {
            "$ref": "#/components/schemas/Sha256"
          },
          "aggregator": {
            "$ref": "#/components/schemas/Sha256"
          }
        }
      },
      "WorkspaceBatch": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "expected_revision"
        ],
        "minProperties": 2,
        "properties": {
          "expected_revision": {
            "$ref": "#/components/schemas/Sha256"
          },
          "files": {
            "type": "object",
            "additionalProperties": false,
            "minProperties": 1,
            "properties": {
              "indicators": {
                "type": "string",
                "maxLength": 262144,
                "description": "UTF-8 source content; byte length must not exceed 262144.",
                "x-maxBytes": 262144
              },
              "strategy": {
                "type": "string",
                "maxLength": 262144,
                "description": "UTF-8 source content; byte length must not exceed 262144.",
                "x-maxBytes": 262144
              }
            }
          },
          "aggregator": {
            "$ref": "#/components/schemas/Aggregator"
          }
        }
      },
      "WorkspaceSaveResult": {
        "type": "object",
        "required": [
          "saved",
          "workspace_revision",
          "file_hashes"
        ],
        "properties": {
          "saved": {
            "const": true
          },
          "file": {
            "enum": [
              "indicators",
              "strategy"
            ]
          },
          "aggregator": {
            "$ref": "#/components/schemas/Aggregator"
          },
          "workspace_revision": {
            "$ref": "#/components/schemas/Sha256"
          },
          "file_hashes": {
            "$ref": "#/components/schemas/FileHashes"
          }
        }
      },
      "Error": {
        "type": "object",
        "required": [
          "error"
        ],
        "properties": {
          "error": {
            "type": "string"
          },
          "errors": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        }
      }
    }
  }
}
````

## File: src/workspace/runtime.test.ts
````typescript
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transform } from "esbuild";

import {
  createDefaultIndicatorSource,
  createDefaultStrategySource,
} from "./server.js";
import {
  hashUserSources,
  loadUserRuntimeAt,
  normalizeAggregatorTimeframes,
} from "./runtime.js";

test("normalizes and validates aggregator timeframe choices", () => {
  assert.deepEqual(normalizeAggregatorTimeframes([60, 5, 15]), [5, 15, 60]);
  assert.throws(
    () => normalizeAggregatorTimeframes([5, 5]),
    /must be unique/,
  );
  assert.throws(
    () => normalizeAggregatorTimeframes([1]),
    /greater than 1/,
  );
  assert.notEqual(
    hashUserSources("indicators", "strategy", [5, 15]),
    hashUserSources("indicators", "strategy", [5, 60]),
  );
});

test("rejects invalid execution and pyramiding settings in a revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-pyramiding-config-"));
  const revisionId = "f".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(join(revisionDirectory, "indicators.mjs"), `export function createIndicators() { return []; }`),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return {
            execution: { pyramiding: { enabled: true, maxEntries: 0 } },
            update: () => [],
            applyOldState: () => {},
            getOldState: () => null,
          };
        }`,
      ),
    ]);

    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /maxEntries must be an integer/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads immutable user modules by revision and checks their contract", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "b".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "custom",
            visual: {
              kind: "dots",
              color: "#f59e0b",
              lineWidth: 3,
              paneId: "macd",
            },
            update: (bar) => ({
              value: bar.close,
              state: bar.close,
              markers: [{
                position: "atPrice",
                price: bar.close,
                shape: "diamond",
                color: "#f59e0b",
                label: "Peak",
              }],
            }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return {
            update: () => [],
            applyOldState: () => {},
            getOldState: () => ({}),
          };
        }`,
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.ok(runtime);
    assert.equal(runtime.revisionId, revisionId);
    assert.deepEqual(runtime.indicators.map(({ name }) => name), ["custom"]);
    assert.equal(runtime.indicators[0]?.timeframe, "5m");
    assert.deepEqual(
      runtime.indicators[0]?.update(
        { time: 0, open: 100, high: 101, low: 99, close: 100, volume: 1 },
        null,
      ).markers,
      [{
        position: "atPrice",
        price: 100,
        shape: "diamond",
        color: "#f59e0b",
        label: "Peak",
      }],
    );
    assert.deepEqual(runtime.indicatorVisuals, [{
      name: "custom",
      timeframe: "5m",
      visual: {
        kind: "dots",
        color: "#f59e0b",
        lineWidth: 3,
        paneId: "macd",
      },
    }]);
    assert.deepEqual(runtime.strategy.getOldState(), {});
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads a new default revision without chart indicators", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-starter-runtime-"));
  const revisionId = "e".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    const [indicators, strategy] = await Promise.all([
      transform(createDefaultIndicatorSource(), {
        loader: "ts",
        format: "esm",
      }),
      transform(createDefaultStrategySource(), {
        loader: "ts",
        format: "esm",
      }),
    ]);
    await Promise.all([
      writeFile(join(revisionDirectory, "indicators.mjs"), indicators.code),
      writeFile(join(revisionDirectory, "strategy.mjs"), strategy.code),
      writeFile(
        join(revisionDirectory, "aggregator.json"),
        JSON.stringify({ timeframes: [5] }),
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.ok(runtime);
    assert.deepEqual(runtime.indicators, []);
    assert.deepEqual(runtime.indicatorVisuals, []);
    assert.deepEqual(runtime.strategy.update([]), []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("rejects unsupported declarative visual options in a revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "a".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "custom",
            visual: { kind: "custom-canvas" },
            update: () => ({ value: 1, state: 1 }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /visual kind must be line, step, dots, bars or area/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("validates area fill references within the indicator timeframe", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "7".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "upper",
            timeframe: "5m",
            visual: { kind: "area", fillBetween: "lower", paneId: "bands" },
            update: (bar) => ({ value: bar.high, state: null }),
          }, {
            name: "lower",
            timeframe: "5m",
            visual: { kind: "line", paneId: "bands" },
            update: (bar) => ({ value: bar.low, state: null }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.equal(runtime?.indicatorVisuals[0]?.visual.fillBetween, "lower");

    const invalidRevisionId = "6".repeat(64);
    const invalidRevisionDirectory = join(
      workspace,
      "revisions",
      invalidRevisionId,
    );
    await mkdir(invalidRevisionDirectory, { recursive: true });
    await writeFile(
      join(invalidRevisionDirectory, "indicators.mjs"),
      `export function createIndicators() {
        return [{
          name: "upper",
          timeframe: "5m",
          visual: { kind: "area", fillBetween: "missing", paneId: "bands" },
          update: (bar) => ({ value: bar.high, state: null }),
        }];
      }`,
    );
    await writeFile(
      join(invalidRevisionDirectory, "strategy.mjs"),
      `export function createStrategy() {
        return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
      }`,
    );
    await assert.rejects(
      loadUserRuntimeAt(invalidRevisionId, workspace),
      /fills against unknown indicator 'missing' for timeframe '5m'/,
    );

    const mismatchedPaneRevisionId = "5".repeat(64);
    const mismatchedPaneDirectory = join(
      workspace,
      "revisions",
      mismatchedPaneRevisionId,
    );
    await mkdir(mismatchedPaneDirectory, { recursive: true });
    await Promise.all([
      writeFile(
        join(mismatchedPaneDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "upper",
            timeframe: "5m",
            visual: { kind: "area", fillBetween: "lower", paneId: "bands" },
            update: (bar) => ({ value: bar.high, state: null }),
          }, {
            name: "lower",
            timeframe: "5m",
            visual: { kind: "line", paneId: "price" },
            update: (bar) => ({ value: bar.low, state: null }),
          }];
        }`,
      ),
      writeFile(
        join(mismatchedPaneDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);
    await assert.rejects(
      loadUserRuntimeAt(mismatchedPaneRevisionId, workspace),
      /must use the same pane/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("rejects invalid indicator pane ids in a revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "d".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "custom",
            visual: { paneId: "macd pane" },
            update: () => ({ value: 1, state: 1 }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /visual paneId must start with a letter/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads indicators without relying on a built-in calculator catalog", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "c".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{ name: "custom", update: () => ({ value: 1, state: 1 }) }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.deepEqual(runtime?.indicators.map(({ name }) => name), ["custom"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loads the aggregator timeframes stored in a user revision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "d".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() { return []; }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
      writeFile(
        join(revisionDirectory, "aggregator.json"),
        JSON.stringify({ timeframes: [3, 30, 60] }),
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.deepEqual(runtime?.aggregatorTimeframes, [3, 30, 60]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("binds a user indicator to its configured timeframe", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "backtest-user-runtime-"));
  const revisionId = "f".repeat(64);
  const revisionDirectory = join(workspace, "revisions", revisionId);
  await mkdir(revisionDirectory, { recursive: true });
  try {
    await Promise.all([
      writeFile(
        join(revisionDirectory, "indicators.mjs"),
        `export function createIndicators() {
          return [{
            name: "timeframe-close",
            timeframe: "2m",
            update: (bar) => ({ value: bar.close, state: bar.close }),
          }, {
            name: "timeframe-close",
            timeframe: "3m",
            update: (bar) => ({ value: bar.close, state: bar.close }),
          }];
        }`,
      ),
      writeFile(
        join(revisionDirectory, "strategy.mjs"),
        `export function createStrategy() {
          return { update: () => [], applyOldState: () => {}, getOldState: () => ({}) };
        }`,
      ),
      writeFile(
        join(revisionDirectory, "aggregator.json"),
        JSON.stringify({ timeframes: [2, 3] }),
      ),
    ]);

    const runtime = await loadUserRuntimeAt(revisionId, workspace);
    assert.deepEqual(
      runtime?.indicators.map(({ name, timeframe }) => `${name}:${timeframe}`),
      ["timeframe-close:2m", "timeframe-close:3m"],
    );

    await writeFile(
      join(revisionDirectory, "aggregator.json"),
      JSON.stringify({ timeframes: [5] }),
    );
    await assert.rejects(
      loadUserRuntimeAt(revisionId, workspace),
      /uses unconfigured timeframe '2m'/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
````

## File: src/workspace/runtime.ts
````typescript
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

import {
  parseIndicatorVisual,
  type IndicatorVisualEntry,
} from "@open-charts/visual";
import { parseTimeframes } from "../aggregator/candle-aggregator.js";
import {
  normalizeExecutorConfig,
  type NormalizedExecutorConfig,
} from "../executor/executor.js";
import { DEFAULT_CHART_TIMEFRAME } from "../indicators/catalog.js";
import type { OhlcvIndicatorCalculator } from "../indicators/series/types.js";
import type { UserStrategy } from "./contracts.js";

export interface UserRuntime {
  revisionId: string;
  indicators: OhlcvIndicatorCalculator[];
  indicatorVisuals: IndicatorVisualEntry[];
  strategy: UserStrategy;
  aggregatorTimeframes?: number[];
  executionConfig?: NormalizedExecutorConfig;
}

const WORKSPACE_DIR =
  process.env.BACKTEST_WORKSPACE_DIR ??
  resolve(fileURLToPath(new URL("../../workspace/", import.meta.url)));

export async function loadUserRuntime(
  revisionId: string,
): Promise<UserRuntime | null> {
  return loadUserRuntimeAt(revisionId, WORKSPACE_DIR);
}

export async function loadUserRuntimeAt(
  revisionId: string,
  workspaceDirectory: string,
): Promise<UserRuntime | null> {
  if (revisionId === "builtin") return null;
  if (!/^[a-f0-9]{64}$/.test(revisionId)) {
    throw new Error("Invalid user code revision id");
  }

  const revisionDirectory = resolve(
    workspaceDirectory,
    "revisions",
    revisionId,
  );
  const indicatorsUrl = pathToFileURL(`${revisionDirectory}/indicators.mjs`);
  const strategyUrl = pathToFileURL(`${revisionDirectory}/strategy.mjs`);
  indicatorsUrl.searchParams.set("revision", revisionId);
  strategyUrl.searchParams.set("revision", revisionId);

  const [indicatorsModule, strategyModule] = await Promise.all([
    import(indicatorsUrl.href) as Promise<{
      createIndicators?: () => unknown;
    }>,
    import(strategyUrl.href) as Promise<{
      createStrategy?: () => unknown;
    }>,
  ]);
  if (
    typeof indicatorsModule.createIndicators !== "function" ||
    typeof strategyModule.createStrategy !== "function"
  ) {
    throw new Error("User revision is missing a required factory export");
  }

  const rawIndicators = indicatorsModule.createIndicators();
  const strategy = strategyModule.createStrategy();
  const executionConfig = isRecord(strategy)
    ? normalizeExecutorConfig(strategy.execution)
    : normalizeExecutorConfig();
  const aggregatorTimeframes = await readAggregatorTimeframes(revisionDirectory);
  const defaultAggregatorTimeframes =
    aggregatorTimeframes ??
    (process.env.AGGREGATOR_TIMEFRAMES === undefined
      ? [5, 15, 60]
      : parseTimeframes(process.env.AGGREGATOR_TIMEFRAMES).map(
          (duration) => duration / 60_000,
        ));
  const availableTimeframes = [
    DEFAULT_CHART_TIMEFRAME,
    ...defaultAggregatorTimeframes.map(formatTimeframe),
  ];
  const legacyTimeframe =
    defaultAggregatorTimeframes.length > 0
      ? formatTimeframe(defaultAggregatorTimeframes[0]!)
      : DEFAULT_CHART_TIMEFRAME;
  validateIndicators(rawIndicators, availableTimeframes, legacyTimeframe);
  const indicators = normalizeIndicators(rawIndicators, legacyTimeframe);
  if (indicators.length > 24) {
    throw new Error("A revision may define at most 24 custom indicators");
  }
  smokeTestIndicators(indicators);
  validateStrategy(strategy);

  return {
    revisionId,
    indicators,
    indicatorVisuals: indicators.flatMap(({ name, timeframe, visual }) =>
      visual === undefined ? [] : [{ name, timeframe, visual }],
    ),
    strategy: strategy as UserStrategy,
    executionConfig,
    ...(aggregatorTimeframes === undefined ? {} : { aggregatorTimeframes }),
  };
}

export function hashUserSources(
  indicatorsSource: string,
  strategySource: string,
  aggregatorTimeframes: readonly number[] = [5, 15, 60],
): string {
  return createHash("sha256")
    .update("backtest-user-code-v4\0")
    .update(indicatorsSource)
    .update("\0")
    .update(strategySource)
    .update("\0")
    .update(JSON.stringify(normalizeAggregatorTimeframes(aggregatorTimeframes)))
    .digest("hex");
}

export function normalizeAggregatorTimeframes(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Aggregator must include at least one timeframe");
  }
  const minutes = value.map((timeframe) => {
    if (!Number.isSafeInteger(timeframe) || timeframe <= 1) {
      throw new Error("Aggregator timeframes must be whole minutes greater than 1");
    }
    return timeframe as number;
  });
  const durations = parseTimeframes(
    minutes.map((timeframe) => String(timeframe * 60_000)).join(","),
  );
  return durations.map((duration) => duration / 60_000);
}

async function readAggregatorTimeframes(
  revisionDirectory: string,
): Promise<number[] | undefined> {
  try {
    const raw = await readFile(`${revisionDirectory}/aggregator.json`, "utf8");
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || !Array.isArray(value.timeframes)) {
      throw new Error("User revision has an invalid aggregator configuration");
    }
    return normalizeAggregatorTimeframes(value.timeframes);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function validateIndicators(
  value: unknown,
  availableTimeframes: readonly string[],
  legacyTimeframe: string,
): asserts value is IndicatorCandidate[] {
  if (!Array.isArray(value)) {
    throw new Error("createIndicators() must return an array");
  }
  const names = new Set<string>();
  for (const [index, calculator] of value.entries()) {
    if (
      !isRecord(calculator) ||
      typeof calculator.name !== "string" ||
      !calculator.name.trim() ||
      typeof calculator.update !== "function" ||
      (calculator.timeframe !== undefined &&
        typeof calculator.timeframe !== "string")
    ) {
      throw new Error(`Indicator ${index + 1} has an invalid calculator shape`);
    }
    const timeframe =
      typeof calculator.timeframe === "string"
        ? calculator.timeframe
        : legacyTimeframe;
    if (!availableTimeframes.includes(timeframe)) {
      throw new Error(
        `Indicator '${calculator.name}' uses unconfigured timeframe '${timeframe}'`,
      );
    }
    if (calculator.visual !== undefined) {
      try {
        parseIndicatorVisual(calculator.visual);
      } catch (error) {
        throw new Error(
          `Indicator '${calculator.name}': ${
            error instanceof Error ? error.message : "invalid visual config"
          }`,
        );
      }
    }
    const key = `${calculator.name}:${timeframe}`;
    if (names.has(key)) {
      throw new Error(
        `Duplicate user indicator '${calculator.name}' for timeframe '${timeframe}'`,
      );
    }
    names.add(key);
  }

  for (const calculator of value) {
    const fillBetween = calculator.visual?.fillBetween;
    if (fillBetween === undefined) continue;
    if (fillBetween === calculator.name) {
      throw new Error(
        `Indicator '${calculator.name}' cannot fill an area against itself`,
      );
    }
    const timeframe = calculator.timeframe ?? legacyTimeframe;
    const reference = value.find(
      (candidate) =>
        candidate.name === fillBetween &&
        (candidate.timeframe ?? legacyTimeframe) === timeframe,
    );
    if (reference === undefined) {
      throw new Error(
        `Indicator '${calculator.name}' fills against unknown indicator '${fillBetween}' for timeframe '${timeframe}'`,
      );
    }
    if (
      (reference.visual?.paneId ?? "price") !==
      (calculator.visual?.paneId ?? "price")
    ) {
      throw new Error(
        `Indicator '${calculator.name}' and fill reference '${fillBetween}' must use the same pane`,
      );
    }
  }
}

interface IndicatorCandidate {
  name: string;
  timeframe?: string;
  visual?: OhlcvIndicatorCalculator["visual"];
  update: OhlcvIndicatorCalculator["update"];
}

function normalizeIndicators(
  value: IndicatorCandidate[],
  legacyTimeframe: string,
): OhlcvIndicatorCalculator[] {
  return value.map((calculator) => ({
    ...calculator,
    timeframe: calculator.timeframe ?? legacyTimeframe,
    ...(calculator.visual === undefined
      ? {}
      : { visual: parseIndicatorVisual(calculator.visual) }),
  }));
}

function validateStrategy(value: unknown): asserts value is UserStrategy {
  if (
    !isRecord(value) ||
    typeof value.update !== "function" ||
    typeof value.applyOldState !== "function" ||
    typeof value.getOldState !== "function"
  ) {
    throw new Error(
      "createStrategy() must return update, applyOldState and getOldState",
    );
  }
  value.applyOldState(null);
  const signals = value.update([], {
    index: 0,
    symbol: "TEST",
    candle: {
      time: 0,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    },
    portfolio: {
      initialCash: 10_000,
      cash: 10_000,
      availableCash: 10_000,
      reservedCollateral: 0,
      equity: 10_000,
      realizedPnl: 0,
      unrealizedPnl: 0,
      grossExposure: 0,
      netExposure: 0,
      closedTrades: 0,
      long: {
        quantity: 0,
        averageEntryPrice: null,
        lotCount: 0,
        notional: 0,
        unrealizedPnl: 0,
        stopLossPrices: [],
      },
      short: {
        quantity: 0,
        averageEntryPrice: null,
        lotCount: 0,
        notional: 0,
        unrealizedPnl: 0,
        stopLossPrices: [],
      },
    },
    fills: [],
  });
  if (!Array.isArray(signals)) {
    throw new Error("User strategy update() must return an array");
  }
  jsonRoundTrip(value.getOldState(), "User strategy state");
}

function smokeTestIndicators(
  indicators: readonly OhlcvIndicatorCalculator[],
): void {
  const sampleBar = {
    time: 0,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 1,
  };
  for (const indicator of indicators) {
    const result = indicator.update(sampleBar, null);
    if (
      !isRecord(result) ||
      (result.value !== null &&
        (typeof result.value !== "number" || !Number.isFinite(result.value)))
    ) {
      throw new Error(
        `User indicator '${indicator.name}' returned an invalid value`,
      );
    }
    if (
      result.markers !== undefined &&
      (!Array.isArray(result.markers) ||
        result.markers.length > 16 ||
        result.markers.some((marker) => !isValidIndicatorMarker(marker)))
    ) {
      throw new Error(
        `User indicator '${indicator.name}' returned invalid markers`,
      );
    }
    jsonRoundTrip(result.state, `User indicator '${indicator.name}' state`);
  }
}

function isValidIndicatorMarker(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const validPosition =
    value.position === "aboveBar" ||
    value.position === "belowBar" ||
    value.position === "atPrice";
  const validShape =
    value.shape === "arrowUp" ||
    value.shape === "arrowDown" ||
    value.shape === "circle" ||
    value.shape === "diamond";
  const validVariant =
    value.variant === undefined ||
    value.variant === "filled" ||
    value.variant === "outline";
  const validPrice =
    value.price === undefined ||
    (typeof value.price === "number" && Number.isFinite(value.price));
  const validOffset =
    value.offset === undefined ||
    (typeof value.offset === "number" &&
      Number.isFinite(value.offset) &&
      Math.abs(value.offset) <= 1_000);
  return (
    validPosition &&
    validShape &&
    typeof value.color === "string" &&
    value.color.trim().length > 0 &&
    value.color.length <= 128 &&
    (value.label === undefined ||
      (typeof value.label === "string" && value.label.length <= 128)) &&
    validVariant &&
    validPrice &&
    validOffset &&
    (value.position !== "atPrice" ||
      (typeof value.price === "number" && Number.isFinite(value.price)))
  );
}

function jsonRoundTrip(value: unknown, label: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`${label} must be JSON serializable`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function formatTimeframe(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
````

## File: src/workspace/sandbox-launcher.ts
````typescript
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  realpath,
  unlink,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const WORKSPACE_DIR = resolve(
  process.env.BACKTEST_WORKSPACE_DIR ??
    fileURLToPath(new URL("../../workspace/", import.meta.url)),
);
const REVISIONS_DIR = join(WORKSPACE_DIR, "revisions");
const VALIDATION_DIR = join(WORKSPACE_DIR, "validation");
const SOCKET_PATH =
  process.env.USER_CODE_VALIDATOR_SOCKET ??
  "/run/backtest-validator/launcher.sock";
const VALIDATOR_IMAGE =
  process.env.USER_CODE_VALIDATOR_IMAGE ?? "backtest-user-code-validator:latest";
const WORKER_UID = parseRequiredId("USER_CODE_VALIDATOR_UID");
const WORKER_GID = parseRequiredId("USER_CODE_VALIDATOR_GID");
const SOCKET_GID = parseRequiredId("USER_CODE_VALIDATOR_SOCKET_GID");
const WORKER_TIMEOUT_MS = 15_000;
const PREVIEW_WORKER_TIMEOUT_MS = 120_000;
const MAX_BODY_BYTES = 4096;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PREVIEW_OUTPUT_BYTES = 8 * 1024 * 1024;
const RESULT_PREFIX = "@@BACKTEST_VALIDATOR_RESULT@@";

let validationActive = false;

export async function runSandboxLauncher(): Promise<void> {
  await mkdir(dirname(SOCKET_PATH), { recursive: true });
  try {
    const current = await lstat(SOCKET_PATH);
    if (!current.isSocket()) {
      throw new Error(`Refusing to replace non-socket path: ${SOCKET_PATH}`);
    }
    if (await isSocketActive(SOCKET_PATH)) {
      throw new Error(`A validator launcher is already listening on ${SOCKET_PATH}`);
    }
    await unlink(SOCKET_PATH);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
  }

  const server = createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : "Validator launcher error",
      });
    });
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(SOCKET_PATH, resolveListen);
  });
  await chown(SOCKET_PATH, 0, SOCKET_GID);
  await chmod(SOCKET_PATH, 0o660);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      void unlink(SOCKET_PATH).catch(() => undefined);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.info(`gVisor validator launcher listening on ${SOCKET_PATH}`);
}

function isSocketActive(path: string): Promise<boolean> {
  return new Promise((resolveSocket, rejectSocket) => {
    const socket = createConnection(path);
    const timeout = setTimeout(() => {
      socket.destroy();
      rejectSocket(new Error(`Timed out checking validator socket: ${path}`));
    }, 1000);
    timeout.unref();
    socket.once("connect", () => {
      clearTimeout(timeout);
      socket.destroy();
      resolveSocket(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        resolveSocket(false);
      } else {
        rejectSocket(error);
      }
    });
  });
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const isPreview = request.url === "/preview";
  if (
    request.method !== "POST" ||
    (request.url !== "/validate" && !isPreview)
  ) {
    sendJson(response, 404, { error: "Validator route not found" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, 400, {
      error: error instanceof Error ? error.message : "Invalid request body",
    });
    return;
  }
  const revisionId = body.revision_id;
  if (
    typeof revisionId !== "string" ||
    (revisionId !== "builtin" && !/^[a-f0-9]{64}$/.test(revisionId))
  ) {
    sendJson(response, 400, { error: "Invalid revision_id" });
    return;
  }
  let previewWorkspace: string | undefined;
  if (isPreview) {
    if (typeof body.workspace_dir !== "string") {
      sendJson(response, 400, { error: "Preview workspace is required" });
      return;
    }
    try {
      const validationRoot = await realpath(VALIDATION_DIR);
      previewWorkspace = await realpath(resolve(body.workspace_dir));
      const relativeWorkspace = relative(validationRoot, previewWorkspace);
      if (
        relativeWorkspace === "" ||
        relativeWorkspace === ".." ||
        relativeWorkspace.startsWith(`..${sep}`) ||
        isAbsolute(relativeWorkspace) ||
        !(await lstat(previewWorkspace)).isDirectory()
      ) {
        sendJson(response, 400, {
          error: "Preview workspace path is not allowed",
        });
        return;
      }
    } catch {
      sendJson(response, 400, { error: "Preview workspace path is not allowed" });
      return;
    }
  }
  if (validationActive) {
    sendJson(response, 429, { error: "A validation is already running" });
    return;
  }

  validationActive = true;
  console.info(
    `[validator ${revisionId.slice(0, 12)}] starting${isPreview ? " preview" : ""}`,
  );
  try {
    const result = await runContainerValidation(
      revisionId,
      isPreview
        ? { mode: "preview", workspaceDirectory: previewWorkspace }
        : { mode: "validate" },
    );
    console.info(
      `[validator ${revisionId.slice(0, 12)}] succeeded; indicators=${result.indicators.length}`,
    );
    sendJson(response, 200, result);
  } catch (error) {
    console.error(
      `[validator ${revisionId.slice(0, 12)}] failed: ${
        error instanceof Error ? error.message : "User code validation failed"
      }`,
    );
    sendJson(response, 422, {
      ok: false,
      revision_id: revisionId,
      indicators: [],
      error: error instanceof Error ? error.message : "User code validation failed",
    });
  } finally {
    validationActive = false;
  }
}

async function runContainerValidation(
  revisionId: string,
  options: {
    mode: "validate" | "preview";
    workspaceDirectory?: string;
  },
): Promise<{
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  points?: unknown[];
  markers?: unknown[];
  bars_processed?: number;
  error?: string;
}> {
  if (revisionId === "builtin" && options.mode === "validate") {
    return { ok: true, revision_id: revisionId, indicators: [] };
  }

  const isPreview = options.mode === "preview";
  const workspaceDirectory = options.workspaceDirectory;
  if (isPreview && !workspaceDirectory) {
    throw new Error("Preview workspace is missing");
  }
  const containerName = `backtest-validator-${process.pid}-${cryptoRandomId()}`;
  const args = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--runtime=runsc",
    "--network=none",
    "--read-only",
    `--user=${WORKER_UID}:${WORKER_GID}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=32",
    "--memory=256m",
    "--cpus=1",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=32m",
    "--mount",
    isPreview
      ? `type=bind,source=${workspaceDirectory},target=/workspace,readonly`
      : `type=bind,source=${REVISIONS_DIR},target=/workspace/revisions,readonly`,
    "--env=BACKTEST_WORKSPACE_DIR=/workspace",
    "--env=HOME=/tmp",
    VALIDATOR_IMAGE,
    "bun",
    "src/workspace/validator-worker.ts",
    revisionId,
    ...(isPreview ? ["preview"] : []),
  ];

  return new Promise((resolveResult, rejectResult) => {
    const child = spawn("docker", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
      },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let timedOut = false;
    let settled = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      console.error(`[validator ${revisionId.slice(0, 12)}] timed out`);
      child.kill("SIGTERM");
      void forceRemoveContainer(containerName);
    }, isPreview ? PREVIEW_WORKER_TIMEOUT_MS : WORKER_TIMEOUT_MS);
    timeout.unref();

    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > (isPreview ? MAX_PREVIEW_OUTPUT_BYTES : MAX_OUTPUT_BYTES)) {
        child.kill("SIGKILL");
        void forceRemoveContainer(containerName);
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    forwardWorkerLogs(child.stdout, revisionId, "stdout");
    forwardWorkerLogs(child.stderr, revisionId, "stderr");
    child.once("error", (error) => {
      finish(() => rejectResult(new Error(`Could not start Docker: ${error.message}`)));
    });
    child.once("close", (code) => {
      if (timedOut) {
        void forceRemoveContainer(containerName);
        finish(() =>
          rejectResult(
            new Error(
              isPreview
                ? "Indicator preview timed out"
                : "User code validation timed out",
            ),
          ),
        );
        return;
      }
      const output = Buffer.concat(stdout).toString("utf8");
      const resultLine = output
        .split(/\r?\n/)
        .reverse()
        .find((line) => line.startsWith(RESULT_PREFIX));
      if (resultLine === undefined) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        if (!detail) {
          console.error(
            `[validator ${revisionId.slice(0, 12)}] exited without a result (code ${code})`,
          );
        }
        finish(() =>
          rejectResult(
            new Error(
              detail || `Validator container exited without a result (code ${code})`,
            ),
          ),
        );
        return;
      }
      try {
        const result = JSON.parse(
          resultLine.slice(RESULT_PREFIX.length),
        ) as unknown;
        const validResult = isPreview
          ? isPreviewResult(result)
          : isValidationResult(result);
        const acceptedResult = result as {
          ok: boolean;
          revision_id: string;
          indicators: unknown[];
          points?: unknown[];
          markers?: unknown[];
          bars_processed?: number;
          error?: string;
        };
        const previewUnsupported =
          isPreview &&
          isRecord(result) &&
          result.revision_id === revisionId &&
          result.ok === true &&
          isValidationResult(result) &&
          !isPreviewResult(result);
        if (
          !validResult ||
          acceptedResult.revision_id !== revisionId ||
          code !== 0 ||
          !acceptedResult.ok
        ) {
          const message =
            isRecord(result) && typeof result.error === "string"
              ? result.error
              : previewUnsupported
                ? "The validator image is outdated and does not support indicator previews. Rebuild it from the current Engine sources and restart the launcher."
              : `Validator container failed (code ${code})`;
          console.error(`[validator ${revisionId.slice(0, 12)}] ${message}`);
          finish(() => rejectResult(new Error(message)));
          return;
        }
        finish(() => resolveResult(acceptedResult));
      } catch (error) {
        finish(() =>
          rejectResult(
            new Error(
              error instanceof Error
                ? `Invalid validator result: ${error.message}`
                : "Invalid validator result",
            ),
          ),
        );
      }
    });

    function finish(action: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      action();
    }
  });
}

function forceRemoveContainer(name: string): Promise<void> {
  return new Promise((resolveRemove) => {
    const child = spawn("docker", ["rm", "-f", name], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
      },
    });
    child.once("error", () => resolveRemove());
    child.once("close", () => resolveRemove());
  });
}

function forwardWorkerLogs(
  stream: Readable,
  revisionId: string,
  channel: "stdout" | "stderr",
): void {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.startsWith(RESULT_PREFIX) || line.length === 0) return;
    const output = channel === "stderr" ? process.stderr : process.stdout;
    output.write(`[validator ${revisionId.slice(0, 12)} ${channel}] ${line}\n`);
  });
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("Request body exceeds the size limit");
    chunks.push(buffer);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!isRecord(value)) throw new Error("Request body must be a JSON object");
  return value;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  value: unknown,
): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function isValidationResult(
  value: unknown,
): value is {
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  error?: string;
} {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isPreviewResult(
  value: unknown,
): value is {
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  points: unknown[];
  markers: unknown[];
  bars_processed: number;
  error?: string;
} {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    Array.isArray(value.points) &&
    Array.isArray(value.markers) &&
    Number.isSafeInteger(value.bars_processed) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRequiredId(name: string): number {
  const value = Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function cryptoRandomId(): string {
  return randomUUID().replaceAll("-", "");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runSandboxLauncher();
}
````

## File: src/workspace/server.api.test.ts
````typescript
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
````

## File: src/workspace/server.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import {
  createDefaultIndicatorSource,
  createDefaultStrategySource,
  validateSources,
} from "./server.js";

const validIndicators = `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [{
    name: "marker-example",
    timeframe: "1m",
    update: (bar) => ({
      value: bar.close,
      state: null,
      markers: [{
        position: "atPrice",
        price: bar.close,
        shape: "arrowUp",
        color: "#089981",
        label: "Entry",
        variant: "outline",
      }],
    }),
  }];
}`;

const validStrategy = `export function createStrategy(): BacktestStrategy {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}`;

test("workspace validates the typed indicator and strategy contracts", async () => {
  assert.deepEqual(
    await validateSources(validIndicators, validStrategy),
    [],
  );
});

test("workspace validates explicit order intents and pyramiding config", async () => {
  const strategy = `export function createStrategy(): BacktestStrategy {
    return {
      execution: {
        pyramiding: {
          enabled: true,
          maxEntries: 4,
          entryCashFraction: 0.25,
        },
      },
      update: () => [{
        kind: "order",
        id: "entry-0",
        strategy: "example",
        side: "buy",
        effect: "open",
        type: "limit",
        timeframe: "1m",
        completedAtIndex: 0,
        price: 99,
      }],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  assert.deepEqual(await validateSources(validIndicators, strategy), []);
});

test("workspace rejects quantities on close and requires quantity on reduce", async () => {
  const strategyWith = (action: string, sizing = "") => `export function createStrategy(): BacktestStrategy {
    return {
      update: () => [{
        kind: "order",
        id: "exit-0",
        strategy: "example",
        positionSide: "long",
        action: "${action}",
        type: "market",
        timeframe: "1m",
        completedAtIndex: 0,
        ${sizing}
      }],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  const closeWithQuantity = await validateSources(
    validIndicators,
    strategyWith("close", "quantity: 1,"),
  );
  assert.notDeepEqual(closeWithQuantity, []);
  assert.match(closeWithQuantity.join("\n"), /quantity|undefined/i);

  const reduceWithoutQuantity = await validateSources(
    validIndicators,
    strategyWith("reduce"),
  );
  assert.notDeepEqual(reduceWithoutQuantity, []);
  assert.match(reduceWithoutQuantity.join("\n"), /quantity/i);

  assert.deepEqual(
    await validateSources(validIndicators, strategyWith("reduce", "quantity: 1,")),
    [],
  );
  assert.deepEqual(
    await validateSources(validIndicators, strategyWith("close")),
    [],
  );
});

test("workspace rejects a shared helper that adds quantity to close intents", async () => {
  const strategy = `function makeIntent(action: BacktestPositionAction): BacktestOrderIntent {
    return {
      kind: "order",
      id: "exit-0",
      strategy: "example",
      positionSide: "long",
      action,
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      quantity: 1,
    };
  }
  export function createStrategy(): BacktestStrategy {
    return {
      update: () => [makeIntent("close")],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  const errors = await validateSources(validIndicators, strategy);
  assert.notDeepEqual(errors, []);
  assert.match(errors.join("\n"), /quantity|BacktestOrderIntent/i);
});

test("workspace exposes portfolio context and accepts explicit short orders", async () => {
  const strategy = `export function createStrategy(): BacktestStrategy {
    return {
      execution: {
        margin: {
          initialMarginFraction: 0.5,
          maintenanceMarginFraction: 0.25,
        },
      },
      update: (_values, context) => {
        const equity: number = context.portfolio.equity;
        const symbol: string = context.symbol;
        const fills = context.fills;
        if (equity <= 0 || symbol.length === 0 || fills.length > 10) return [];
        return [{
          kind: "order",
          id: "short-entry",
          strategy: "example",
          positionSide: "short",
          action: "open",
          type: "market",
          timeframe: "1m",
          completedAtIndex: context.index,
          notionalFraction: 0.25,
          stopLossPercent: 1,
        }];
      },
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  assert.deepEqual(await validateSources(validIndicators, strategy), []);
});

test("workspace rejects legacy buy/sell strategy signal outputs", async () => {
  const strategy = `export function createStrategy(): BacktestStrategy {
    return {
      update: () => [{
        id: "legacy-entry",
        strategy: "old-strategy",
        action: "buy",
        timeframe: "1m",
        completedAtIndex: 0,
        fastValue: 2,
        slowValue: 1,
      }],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  assert.notDeepEqual(
    await validateSources(validIndicators, strategy),
    [],
  );
});

test("workspace validates declarative indicator visual options", async () => {
  const indicators = `export function createIndicators(): BacktestIndicatorCalculator[] {
    return [
      {
        name: "upper-band",
        timeframe: "5m",
        visual: {
          kind: "area",
          color: "#f59e0b",
          fillBetween: "lower-band",
          fillOpacity: 0.25,
          paneId: "bands",
        },
        update: (bar) => ({ value: bar.close, state: null }),
      },
      {
        name: "lower-band",
        timeframe: "5m",
        visual: { kind: "line", paneId: "bands" },
        update: (bar) => ({ value: bar.close, state: null }),
      },
      {
        name: "macd-histogram",
        timeframe: "5m",
        visual: {
          kind: "bars",
          baseValue: 0,
          negativeColor: "#ef4444",
          paneId: "macd",
        },
        update: (bar) => ({ value: bar.close, state: null }),
      },
    ];
  }`;

  assert.deepEqual(await validateSources(indicators, validStrategy), []);

  const invalidVisual = indicators.replace('kind: "area"', 'kind: "canvas"');
  const errors = await validateSources(invalidVisual, validStrategy);
  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /BacktestIndicatorVisualKind/);
});

test("workspace limits indicator timeframes to the selected aggregator frames", async () => {
  const errors = await validateSources(
    `export function createIndicators(): BacktestIndicatorCalculator[] {
      return [{
        name: "custom-trend",
        timeframe: "4h",
        update: (bar) => ({ value: bar.close, state: null }),
      }];
    }`,
    validStrategy,
    [30],
  );

  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /not assignable/);
});

test("new drafts start with empty indicators and a generic strategy", async () => {
  const indicators = createDefaultIndicatorSource();
  const strategy = createDefaultStrategySource();

  assert.match(indicators, /return \[\];/);
  assert.doesNotMatch(indicators, /name:\s*"/);
  assert.doesNotMatch(indicators, /visual:/);
  assert.doesNotMatch(indicators, /exampleIndicators/);
  assert.match(strategy, /export function createStrategy/);
  assert.doesNotMatch(strategy, /EMA|ema-/i);
  assert.deepEqual(await validateSources(indicators, strategy, [30, 240]), []);
});

test("workspace requires a strategy to be defined by the user", async () => {
  const errors = await validateSources(validIndicators, "");

  assert.ok(
    errors.some((error) =>
      error.includes("export the required createStrategy() function"),
    ),
  );
});

test("workspace returns compiler diagnostics for invalid user source", async () => {
  const errors = await validateSources(
    `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [{ name: 7, update: () => ({ value: "bad", state: null }) }];
}`,
    validStrategy,
  );

  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /TypeScript/);
});

test("workspace rejects imports so revisions remain self-contained", async () => {
  const errors = await validateSources(
    `import fs from "node:fs";
export function createIndicators(): BacktestIndicatorCalculator[] { return []; }`,
    validStrategy,
  );

  assert.match(errors.join("\n"), /runtime imports\/re-exports are not supported/);
});
````

## File: src/workspace/server.ts
````typescript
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
````

## File: src/workspace/strategy-flow.test.ts
````typescript
import assert from "node:assert/strict";
import test from "node:test";

import { analyzeStrategyFlow } from "./strategy-flow.js";

test("strategy flow extracts decisions, state changes, and static order metadata", () => {
  const source = `export function createStrategy(): BacktestStrategy {
    let armed = true;
    return {
      update(values, context) {
        const rsi = values[0];
        if (!rsi || rsi.value === null) return [];
        if (rsi.value > 30) {
          armed = true;
          return [];
        }
        if (!armed) return [];
        armed = false;
        return [{
          kind: "order",
          positionSide: "long",
          action: context.portfolio.long.quantity > 0 ? "add" : "open",
          type: "market",
          timeframe: "30m",
          stopLossPercent: -1,
          cashFraction: 0.25,
        }];
      },
      applyOldState() {},
      getOldState() { return { armed }; },
    };
  }`;

  const graph = analyzeStrategyFlow(source);

  assert.equal(graph.status, "complete");
  assert.equal(graph.source_hash.length, 64);
  assert.ok(graph.nodes.some((node) => node.kind === "decision" && node.label.includes("rsi.value > 30")));
  assert.ok(graph.nodes.some((node) => node.kind === "action" && node.label.includes("armed = false")));
  const order = graph.nodes.find((node) => node.kind === "order");
  assert.ok(order);
  assert.match(order.label, /Acción: context\.portfolio\.long\.quantity > 0/);
  assert.match(order.label, /Timeframe: "30m"/);
  assert.match(order.label, /Stop loss %: -1/);
  assert.ok(graph.nodes.some((node) => node.kind === "action" && node.label.includes("const rsi")));
  assert.ok(graph.edges.some((edge) => edge.label === "Sí"));
  assert.ok(graph.edges.some((edge) => edge.label === "No"));
});

test("strategy flow marks unsupported control flow as partial rather than guessing", () => {
  const graph = analyzeStrategyFlow(`export function createStrategy(): BacktestStrategy {
    return {
      update(_values, context) {
        while (context.index > 10) {
          return [];
        }
        return [];
      },
      applyOldState() {},
      getOldState() { return null; },
    };
  }`);

  assert.equal(graph.status, "partial");
  assert.ok(graph.nodes.some((node) => node.kind === "unsupported"));
  assert.ok(graph.warnings.some((warning) => warning.includes("parcial")));
});

test("strategy flow returns a useful partial graph for invalid TypeScript", () => {
  const graph = analyzeStrategyFlow("export function createStrategy( {");

  assert.equal(graph.status, "partial");
  assert.ok(graph.warnings.some((warning) => warning.includes("sintaxis TypeScript")));
  assert.ok(graph.nodes.some((node) => node.kind === "unsupported"));
});

test("strategy flow recognizes concise no-order update functions", () => {
  const graph = analyzeStrategyFlow(`export function createStrategy(): BacktestStrategy {
    return {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`);

  assert.equal(graph.status, "complete");
  assert.ok(graph.nodes.some((node) => node.kind === "end" && node.label === "Fin: sin orden"));
  assert.ok(!graph.nodes.some((node) => node.label === "Fin de la evaluación"));
});

test("strategy flow does not guess among conditional factory returns", () => {
  const graph = analyzeStrategyFlow(`export function createStrategy(): BacktestStrategy {
    if (Math.random() > 0.5) {
      return { update() { return []; } } as BacktestStrategy;
    }
    return { update() { return []; } } as BacktestStrategy;
  }`);

  assert.equal(graph.status, "partial");
  assert.ok(graph.warnings.some((warning) => warning.includes("update()")));
});
````

## File: src/workspace/strategy-flow.ts
````typescript
import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import * as t from "@babel/types";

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

export interface StrategyFlowEdge {
  from: string;
  to: string;
  label?: string;
}

export interface StrategyFlowGraph {
  version: 1;
  source_hash: string;
  status: "complete" | "partial";
  entry: string;
  nodes: StrategyFlowNode[];
  edges: StrategyFlowEdge[];
  warnings: string[];
}

interface ExitPort {
  nodeId: string;
  label?: string;
}

const MAX_GRAPH_NODES = 200;
const MAX_GRAPH_EDGES = 1_000;
const MAX_LABEL_LENGTH = 280;

/**
 * Extract a conservative control-flow outline from a strategy without
 * evaluating user code. Unknown statement kinds are represented explicitly.
 */
export function analyzeStrategyFlow(source: string): StrategyFlowGraph {
  const graph: StrategyFlowGraph = {
    version: 1,
    source_hash: createHash("sha256").update(source, "utf8").digest("hex"),
    status: "complete",
    entry: "n0",
    nodes: [],
    edges: [],
    warnings: [],
  };
  let nextId = 0;
  let limitNodeId: string | null = null;
  let edgeLimitWarningAdded = false;
  const start = addNode("start", "Evaluar estrategia por vela");
  graph.entry = start;

  let file: t.File;
  try {
    file = parse(source, {
      sourceType: "module",
      plugins: ["typescript"],
    });
  } catch (error) {
    const line =
      typeof error === "object" &&
      error !== null &&
      "loc" in error &&
      typeof error.loc === "object" &&
      error.loc !== null &&
      "line" in error.loc &&
      typeof error.loc.line === "number"
        ? error.loc.line
        : undefined;
    addWarning(
      `No se pudo analizar la sintaxis TypeScript${line ? ` cerca de la línea ${line}` : ""}.`,
    );
    const unsupported = addNode(
      "unsupported",
      "No se pudo analizar el código de la estrategia",
    );
    connect([{ nodeId: start }], unsupported);
    addNodeAndConnect("end", "Fin", unsupported);
    return graph;
  }

  const updateBody = findUpdateBody(file);
  if (!updateBody) {
    addWarning("No se encontró createStrategy().update() con un cuerpo analizable.");
    const unsupported = addNode(
      "unsupported",
      "No se encontró la función update()",
    );
    connect([{ nodeId: start }], unsupported);
    addNodeAndConnect("end", "Fin", unsupported);
    return graph;
  }

  const entryWork = addNode(
    "action",
    "Leer indicadores, vela y contexto de cartera",
    updateBody[0],
  );
  connect([{ nodeId: start }], entryWork);
  const exits = compileStatements(updateBody, [{ nodeId: entryWork }]);
  if (exits.length > 0) {
    const end = addNode("end", "Fin de la evaluación");
    connect(exits, end);
  }

  return graph;

  function addNode(
    kind: StrategyFlowNodeKind,
    label: string,
    sourceNode?: t.Node,
  ): string {
    if (graph.nodes.length >= MAX_GRAPH_NODES - 1) {
      graph.status = "partial";
      if (!limitNodeId) {
        limitNodeId = `n${nextId++}`;
        graph.nodes.push({
          id: limitNodeId,
          kind: "unsupported",
          label: "Se alcanzó el límite de detalle del diagrama",
        });
        graph.warnings.push(`El diagrama se limitó a ${MAX_GRAPH_NODES} nodos.`);
      }
      return limitNodeId;
    }

    const id = `n${nextId++}`;
    graph.nodes.push({
      id,
      kind,
      label: shorten(label),
      ...(sourceNode?.loc ? { source_line: sourceNode.loc.start.line } : {}),
    });
    return id;
  }

  function connect(ports: ExitPort[], to: string): void {
    for (const port of ports) {
      if (graph.edges.length >= MAX_GRAPH_EDGES) {
        graph.status = "partial";
        if (!edgeLimitWarningAdded) {
          edgeLimitWarningAdded = true;
          graph.warnings.push(
            `El diagrama se limitó a ${MAX_GRAPH_EDGES} conexiones.`,
          );
        }
        break;
      }
      graph.edges.push({
        from: port.nodeId,
        to,
        ...(port.label ? { label: port.label } : {}),
      });
    }
  }

  function addWarning(message: string): void {
    graph.status = "partial";
    if (!graph.warnings.includes(message)) graph.warnings.push(message);
  }

  function addNodeAndConnect(
    kind: StrategyFlowNodeKind,
    label: string,
    from: string,
  ): void {
    const id = addNode(kind, label);
    connect([{ nodeId: from }], id);
  }

  function compileStatements(
    statements: readonly t.Statement[],
    incoming: ExitPort[],
  ): ExitPort[] {
    let exits = incoming;
    for (const statement of statements) {
      if (exits.length === 0) break;

      if (t.isIfStatement(statement)) {
        const decision = addNode(
          "decision",
          nodeText(source, statement.test),
          statement.test,
        );
        connect(exits, decision);
        const trueExits = compileBranch(statement.consequent, {
          nodeId: decision,
          label: "Sí",
        });
        const falseExits = statement.alternate
          ? compileBranch(statement.alternate, {
              nodeId: decision,
              label: "No",
            })
          : [{ nodeId: decision, label: "No" }];
        exits = [...trueExits, ...falseExits];
        continue;
      }

      if (t.isReturnStatement(statement)) {
        exits = compileReturn(statement, exits);
        continue;
      }

      if (t.isBlockStatement(statement)) {
        exits = compileStatements(statement.body, exits);
        continue;
      }

      if (t.isExpressionStatement(statement)) {
        const expression = statement.expression;
        const isStateMutation =
          t.isAssignmentExpression(expression) || t.isUpdateExpression(expression);
        const node = addNode(
          isStateMutation ? "action" : "unsupported",
          isStateMutation
            ? `Actualizar estado: ${nodeText(source, expression)}`
            : `Expresión: ${nodeText(source, expression)}`,
          statement,
        );
        connect(exits, node);
        if (!isStateMutation) {
          addWarning(
            "Hay expresiones que se muestran como pasos opacos; no se ejecutan durante el análisis.",
          );
        }
        exits = [{ nodeId: node }];
        continue;
      }

      if (t.isVariableDeclaration(statement)) {
        const node = addNode(
          "action",
          `Calcular: ${nodeText(source, statement)}`,
          statement,
        );
        connect(exits, node);
        exits = [{ nodeId: node }];
        continue;
      }

      const node = addNode(
        "unsupported",
        `Construcción no desglosada: ${nodeText(source, statement)}`,
        statement,
      );
      connect(exits, node);
      addWarning(
        "Una o más construcciones TypeScript no se desglosaron; el diagrama es parcial.",
      );
      exits = [{ nodeId: node }];
    }
    return exits;
  }

  function compileBranch(
    branch: t.Statement,
    from: ExitPort,
  ): ExitPort[] {
    if (t.isBlockStatement(branch)) {
      return compileStatements(branch.body, [from]);
    }
    return compileStatements([branch], [from]);
  }

  function compileReturn(
    statement: t.ReturnStatement,
    incoming: ExitPort[],
  ): ExitPort[] {
    const expression = statement.argument;
    const orders = expression ? extractOrders(expression) : [];
    if (orders.length > 0) {
      const order = addNode("order", orders.join("\n"), statement);
      connect(incoming, order);
      return [];
    }

    const isEmptyArray =
      expression && t.isArrayExpression(expression) && expression.elements.length === 0;
    const isUndefined =
      expression === null ||
      (t.isIdentifier(expression) && expression.name === "undefined");
    const kind = isEmptyArray || isUndefined ? "end" : "unsupported";
    const label =
      kind === "end"
        ? "Fin: sin orden"
        : `Retorno dinámico: ${expression ? nodeText(source, expression) : "return"}`;
    const terminal = addNode(kind, label, statement);
    connect(incoming, terminal);
    if (kind === "unsupported") {
      addWarning(
        "Hay retornos dinámicos cuyo resultado no se puede determinar estáticamente.",
      );
    }
    return [];
  }

  function extractOrders(expression: t.Expression): string[] {
    const elements = t.isArrayExpression(expression)
      ? expression.elements
      : [expression];
    const orders: string[] = [];
    for (const element of elements) {
      if (!element) continue;
      if (t.isSpreadElement(element)) {
        orders.push("Emitir orden dinámica (spread)");
        addWarning("Se encontró una orden dinámica que no se pudo desglosar.");
        continue;
      }
      if (!t.isObjectExpression(element)) {
        orders.push(`Emitir orden dinámica: ${nodeText(source, element)}`);
        addWarning("Se encontró una orden dinámica que no se pudo desglosar.");
        continue;
      }

      const fields = new Map<string, t.Expression>();
      for (const property of element.properties) {
        if (t.isSpreadElement(property)) {
          addWarning("Una orden contiene propiedades dinámicas no desglosadas.");
          continue;
        }
        if (!t.isObjectProperty(property) || property.computed) continue;
        const name = propertyName(property.key);
        if (name && t.isExpression(property.value)) {
          fields.set(name, property.value);
        }
      }
      if (staticValue(fields.get("kind")) !== "order") continue;

      const orderFields: Array<[string, t.Expression | undefined]> = [
        ["Acción", fields.get("action") ?? fields.get("effect")],
        ["Posición", fields.get("positionSide") ?? fields.get("side")],
        ["Tipo", fields.get("type")],
        ["Timeframe", fields.get("timeframe")],
        ["Stop loss %", fields.get("stopLossPercent")],
        ["Capital %", fields.get("cashFraction") ?? fields.get("notionalFraction")],
      ];
      const values = orderFields
        .filter((entry): entry is [string, t.Expression] => Boolean(entry[1]))
        .map(([label, value]) => `${label}: ${expressionValue(value)}`);
      orders.push(`Emitir orden\n${values.join(" · ") || "detalles dinámicos"}`);
    }
    return orders;
  }

  function expressionValue(expression: t.Expression): string {
    if (t.isArrowFunctionExpression(expression) || t.isFunctionExpression(expression)) {
      return "dinámico";
    }
    return shorten(nodeText(source, expression), 100);
  }
}

function findUpdateBody(file: t.File): t.Statement[] | null {
  let factory: t.FunctionDeclaration | null = null;
  for (const statement of file.program.body) {
    const declaration = t.isExportNamedDeclaration(statement)
      ? statement.declaration
      : statement;
    if (
      declaration &&
      t.isFunctionDeclaration(declaration) &&
      declaration.id?.name === "createStrategy"
    ) {
      factory = declaration;
      break;
    }
  }
  if (!factory?.body) return null;

  const returned = findFactoryReturn(factory.body.body);
  if (!returned || !t.isObjectExpression(returned)) return null;
  const update = returned.properties.find((property) => {
    if (t.isObjectMethod(property)) return propertyName(property.key) === "update";
    return (
      t.isObjectProperty(property) &&
      !property.computed &&
      propertyName(property.key) === "update"
    );
  });
  if (!update) return null;
  if (t.isObjectMethod(update)) return update.body.body;
  if (
    t.isObjectProperty(update) &&
    (t.isArrowFunctionExpression(update.value) ||
      t.isFunctionExpression(update.value))
  ) {
    return t.isBlockStatement(update.value.body)
      ? update.value.body.body
      : [t.returnStatement(update.value.body)];
  }
  return null;
}

function findFactoryReturn(
  statements: readonly t.Statement[],
): t.Expression | null {
  for (const statement of statements) {
    if (t.isReturnStatement(statement) && statement.argument) {
      return statement.argument;
    }
    // Permit closure setup, but do not guess which strategy object a
    // conditional or other control-flow construct will return.
    if (
      t.isVariableDeclaration(statement) ||
      t.isFunctionDeclaration(statement) ||
      t.isEmptyStatement(statement)
    ) {
      continue;
    }
    return null;
  }
  return null;
}

function propertyName(key: t.Expression | t.Identifier | t.PrivateName): string | null {
  if (t.isIdentifier(key)) return key.name;
  if (t.isStringLiteral(key)) return key.value;
  if (t.isNumericLiteral(key)) return String(key.value);
  return null;
}

function staticValue(expression: t.Expression | undefined): string | null {
  if (expression && t.isStringLiteral(expression)) return expression.value;
  if (
    expression &&
    t.isTemplateLiteral(expression) &&
    expression.expressions.length === 0
  ) {
    return expression.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function nodeText(source: string, node: t.Node): string {
  return source.slice(node.start ?? 0, node.end ?? 0);
}

function shorten(value: string, limit = MAX_LABEL_LENGTH): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit
    ? `${normalized.slice(0, limit - 1)}…`
    : normalized;
}
````

## File: src/workspace/validator-client.test.ts
````typescript
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  previewRevisionInSandbox,
  validateRevisionInSandbox,
} from "./validator-client.js";

const revisionId = "a".repeat(64);

test("validator client sends the revision over the private socket", async () => {
  const { directory, socketPath, close } = await listenOnSocket((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/validate");
    assert.equal(request.headers.authorization, undefined);
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.deepEqual(JSON.parse(body), { revision_id: revisionId });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: true,
          revision_id: revisionId,
          indicators: [{ name: "test", timeframe: "1m" }],
        }),
      );
    });
  });

  try {
    assert.deepEqual(
      await validateRevisionInSandbox(revisionId, socketPath),
      {
        ok: true,
        revision_id: revisionId,
        indicators: [{ name: "test", timeframe: "1m" }],
      },
    );
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validator client requests an isolated preview using a temporary workspace", async () => {
  const workspaceDirectory = "/tmp/preview-workspace";
  const { directory, socketPath, close } = await listenOnSocket((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/preview");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.deepEqual(JSON.parse(body), {
        revision_id: revisionId,
        workspace_dir: workspaceDirectory,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: true,
          revision_id: revisionId,
          indicators: [{ name: "rsi", timeframe: "30m" }],
          points: [],
          markers: [],
          bars_processed: 1,
        }),
      );
    });
  });

  try {
    assert.deepEqual(
      await previewRevisionInSandbox(
        revisionId,
        workspaceDirectory,
        socketPath,
      ),
      {
        ok: true,
        revision_id: revisionId,
        indicators: [{ name: "rsi", timeframe: "30m" }],
        points: [],
        markers: [],
        bars_processed: 1,
      },
    );
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validator client reports isolated runtime diagnostics", async () => {
  const { directory, socketPath, close } = await listenOnSocket((_request, response) => {
    response.writeHead(422, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ok: false,
        revision_id: revisionId,
        indicators: [],
        error: "createStrategy() failed",
      }),
    );
  });

  try {
    await assert.rejects(
      validateRevisionInSandbox(revisionId, socketPath),
      /createStrategy\(\) failed/,
    );
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validator client rejects out-of-range timeout configuration", async () => {
  const previous = process.env.USER_CODE_VALIDATOR_TIMEOUT_MS;
  process.env.USER_CODE_VALIDATOR_TIMEOUT_MS = "999";
  try {
    await assert.rejects(
      validateRevisionInSandbox(revisionId, "/not-used.sock"),
      /USER_CODE_VALIDATOR_TIMEOUT_MS must be between 10000 and 300000/,
    );
  } finally {
    if (previous === undefined) {
      delete process.env.USER_CODE_VALIDATOR_TIMEOUT_MS;
    } else {
      process.env.USER_CODE_VALIDATOR_TIMEOUT_MS = previous;
    }
  }
});

async function listenOnSocket(
  handler: RequestListener,
): Promise<{
  directory: string;
  socketPath: string;
  close: () => Promise<void>;
}> {
  const directory = await mkdtemp(join(tmpdir(), "backtest-validator-client-"));
  const socketPath = join(directory, "validator.sock");
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    directory,
    socketPath,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
````

## File: src/workspace/validator-client.ts
````typescript
import { request } from "node:http";
import { resolve } from "node:path";

export interface RevisionValidationResult {
  ok: boolean;
  revision_id: string;
  indicators: unknown[];
  error?: string;
}

const DEFAULT_SOCKET_PATH = "/run/backtest-validator/launcher.sock";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_PREVIEW_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_PREVIEW_REQUEST_TIMEOUT_MS = 180_000;
const MIN_REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_TIMEOUT_MS = 300_000;

export async function validateRevisionInSandbox(
  revisionId: string,
  socketPath = process.env.USER_CODE_VALIDATOR_SOCKET ?? DEFAULT_SOCKET_PATH,
): Promise<RevisionValidationResult> {
  const body = JSON.stringify({ revision_id: revisionId });
  const timeoutMs = requestTimeoutMs();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: "/validate",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        response.on("data", (chunk: Buffer) => {
          responseBytes += chunk.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            req.destroy(new Error("Validator response exceeds the size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", reject);
        response.once("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let result: unknown;
          try {
            result = JSON.parse(text);
          } catch {
            reject(new Error("Validator returned invalid JSON"));
            return;
          }
          if (
            response.statusCode !== 200 ||
            !isRevisionValidationResult(result) ||
            result.revision_id !== revisionId
          ) {
            const detail =
              isRecord(result) && typeof result.error === "string"
                ? result.error
                : `Validator returned HTTP ${response.statusCode ?? "unknown"}`;
            reject(new Error(detail));
            return;
          }
          resolve(result);
        });
      },
    );

    req.once("error", (error) => {
      reject(new Error(`Could not reach the isolated code validator: ${error.message}`));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Isolated code validation timed out"));
    });
    req.end(body);
  });
}

export interface IsolatedIndicatorPreview {
  ok: true;
  revision_id: string;
  indicators: Array<{
    name: string;
    timeframe: string;
    visual?: unknown;
  }>;
  points: unknown[];
  markers: unknown[];
  bars_processed: number;
}

export async function previewRevisionInSandbox(
  revisionId: string,
  workspaceDirectory: string,
  socketPath = process.env.USER_CODE_VALIDATOR_SOCKET ?? DEFAULT_SOCKET_PATH,
): Promise<IsolatedIndicatorPreview> {
  const body = JSON.stringify({
    revision_id: revisionId,
    workspace_dir: resolve(workspaceDirectory),
  });
  const timeoutMs = requestTimeoutMs(DEFAULT_PREVIEW_REQUEST_TIMEOUT_MS);
  return new Promise((resolveResult, rejectResult) => {
    const req = request(
      {
        socketPath,
        path: "/preview",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        response.on("data", (chunk: Buffer) => {
          responseBytes += chunk.length;
          if (responseBytes > MAX_PREVIEW_RESPONSE_BYTES) {
            req.destroy(new Error("Preview response exceeds the size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", rejectResult);
        response.once("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let result: unknown;
          try {
            result = JSON.parse(text);
          } catch {
            rejectResult(new Error("Validator returned invalid preview JSON"));
            return;
          }
          if (
            response.statusCode !== 200 ||
            !isIsolatedIndicatorPreview(result) ||
            result.revision_id !== revisionId
          ) {
            const detail =
              isRecord(result) && typeof result.error === "string"
                ? result.error
                : `Validator returned HTTP ${response.statusCode ?? "unknown"}`;
            rejectResult(new Error(detail));
            return;
          }
          resolveResult(result);
        });
      },
    );

    req.once("error", (error) => {
      rejectResult(
        new Error(`Could not reach the isolated code validator: ${error.message}`),
      );
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Isolated indicator preview timed out"));
    });
    req.end(body);
  });
}

function requestTimeoutMs(defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): number {
  const raw = process.env.USER_CODE_VALIDATOR_TIMEOUT_MS;
  if (raw === undefined) return defaultTimeoutMs;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_REQUEST_TIMEOUT_MS ||
    value > MAX_REQUEST_TIMEOUT_MS
  ) {
    throw new Error(
      `USER_CODE_VALIDATOR_TIMEOUT_MS must be between ${MIN_REQUEST_TIMEOUT_MS} and ${MAX_REQUEST_TIMEOUT_MS}`,
    );
  }
  return value;
}

function isIsolatedIndicatorPreview(
  value: unknown,
): value is IsolatedIndicatorPreview {
  return (
    isRecord(value) &&
    value.ok === true &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    value.indicators.every(
      (indicator) =>
        isRecord(indicator) &&
        typeof indicator.name === "string" &&
        typeof indicator.timeframe === "string",
    ) &&
    Array.isArray(value.points) &&
    Array.isArray(value.markers) &&
    Number.isSafeInteger(value.bars_processed)
  );
}

function isRevisionValidationResult(
  value: unknown,
): value is RevisionValidationResult {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.revision_id === "string" &&
    Array.isArray(value.indicators) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
````

## File: src/workspace/validator-worker.ts
````typescript
import { join } from "node:path";
import { readFile } from "node:fs/promises";

import { calculateIndicatorPreview } from "./indicator-preview.js";
import { loadUserRuntime } from "./runtime.js";

const RESULT_PREFIX = "@@BACKTEST_VALIDATOR_RESULT@@";
const revisionId = process.argv[2];
const mode = process.argv[3] ?? "validate";

interface ValidationResult {
  ok: boolean;
  revision_id: string;
  indicators?: unknown[];
  error?: string;
}

function emit(result: ValidationResult | Record<string, unknown>): void {
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
}

async function main(): Promise<void> {
  if (
    typeof revisionId !== "string" ||
    (revisionId !== "builtin" && !/^[a-f0-9]{64}$/.test(revisionId))
  ) {
    emit({
      ok: false,
      revision_id: revisionId ?? "",
      error: "Invalid user code revision id",
    });
    process.exitCode = 2;
    return;
  }

  try {
    const runtime = await loadUserRuntime(revisionId);
    if (mode === "preview") {
      if (!runtime) throw new Error("Cannot preview the built-in revision");
      const workspaceDirectory =
        process.env.BACKTEST_WORKSPACE_DIR ?? "../../workspace";
      const input = JSON.parse(
        await readFile(
          join(
            workspaceDirectory,
            "revisions",
            revisionId,
            "preview.json",
          ),
          "utf8",
        ),
      ) as unknown;
      emit({
        ok: true,
        revision_id: revisionId,
        ...calculateIndicatorPreview(runtime, input),
      });
      return;
    }
    if (mode !== "validate") throw new Error("Invalid validator mode");
    emit({
      ok: true,
      revision_id: revisionId,
      indicators: runtime?.indicatorVisuals ?? [],
    });
  } catch (error) {
    emit({
      ok: false,
      revision_id: revisionId,
      error: error instanceof Error ? error.message : "User code validation failed",
    });
    process.exitCode = 1;
  }
}

await main();
````

## File: src/index.ts
````typescript
import { runJetStreamConsumer } from "./consumer/jetstream-consumer.js";
import { runWorkspaceServer } from "./workspace/server.js";

async function main(): Promise<void> {
  await runWorkspaceServer();
  await runJetStreamConsumer();
}

main().catch((error: unknown) => {
  console.error("Backtest engine failed:", error);
  process.exitCode = 1;
});
````

## File: .gitignore
````
node_modules
/dist
backtest-engine.sqlite3*
/workspace/
````

## File: Dockerfile.user-code-validator
````
FROM oven/bun:1.3.14

WORKDIR /app

COPY bin/engine/package.json bin/engine/bun.lock ./bin/engine/
COPY bin/open-charts/visual ./bin/open-charts/visual

WORKDIR /app/bin/engine
RUN bun install --frozen-lockfile

COPY bin/engine/src ./src

ARG USER_CODE_VALIDATOR_SOURCE_HASH=unknown
LABEL org.backtest.validator.source-sha256=$USER_CODE_VALIDATOR_SOURCE_HASH

ENV BACKTEST_WORKSPACE_DIR=/workspace
ENV HOME=/tmp

CMD ["bun", "src/workspace/validator-worker.ts"]
````

## File: LICENSE
````
GNU GENERAL PUBLIC LICENSE
                       Version 3, 29 June 2007

 Copyright (C) 2007 Free Software Foundation, Inc. <https://fsf.org/>
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.

                            Preamble

  The GNU General Public License is a free, copyleft license for
software and other kinds of works.

  The licenses for most software and other practical works are designed
to take away your freedom to share and change the works.  By contrast,
the GNU General Public License is intended to guarantee your freedom to
share and change all versions of a program--to make sure it remains free
software for all its users.  We, the Free Software Foundation, use the
GNU General Public License for most of our software; it applies also to
any other work released this way by its authors.  You can apply it to
your programs, too.

  When we speak of free software, we are referring to freedom, not
price.  Our General Public Licenses are designed to make sure that you
have the freedom to distribute copies of free software (and charge for
them if you wish), that you receive source code or can get it if you
want it, that you can change the software or use pieces of it in new
free programs, and that you know you can do these things.

  To protect your rights, we need to prevent others from denying you
these rights or asking you to surrender the rights.  Therefore, you have
certain responsibilities if you distribute copies of the software, or if
you modify it: responsibilities to respect the freedom of others.

  For example, if you distribute copies of such a program, whether
gratis or for a fee, you must pass on to the recipients the same
freedoms that you received.  You must make sure that they, too, receive
or can get the source code.  And you must show them these terms so they
know their rights.

  Developers that use the GNU GPL protect your rights with two steps:
(1) assert copyright on the software, and (2) offer you this License
giving you legal permission to copy, distribute and/or modify it.

  For the developers' and authors' protection, the GPL clearly explains
that there is no warranty for this free software.  For both users' and
authors' sake, the GPL requires that modified versions be marked as
changed, so that their problems will not be attributed erroneously to
authors of previous versions.

  Some devices are designed to deny users access to install or run
modified versions of the software inside them, although the manufacturer
can do so.  This is fundamentally incompatible with the aim of
protecting users' freedom to change the software.  The systematic
pattern of such abuse occurs in the area of products for individuals to
use, which is precisely where it is most unacceptable.  Therefore, we
have designed this version of the GPL to prohibit the practice for those
products.  If such problems arise substantially in other domains, we
stand ready to extend this provision to those domains in future versions
of the GPL, as needed to protect the freedom of users.

  Finally, every program is threatened constantly by software patents.
States should not allow patents to restrict development and use of
software on general-purpose computers, but in those that do, we wish to
avoid the special danger that patents applied to a free program could
make it effectively proprietary.  To prevent this, the GPL assures that
patents cannot be used to render the program non-free.

  The precise terms and conditions for copying, distribution and
modification follow.

                       TERMS AND CONDITIONS

  0. Definitions.

  "This License" refers to version 3 of the GNU General Public License.

  "Copyright" also means copyright-like laws that apply to other kinds of
works, such as semiconductor masks.

  "The Program" refers to any copyrightable work licensed under this
License.  Each licensee is addressed as "you".  "Licensees" and
"recipients" may be individuals or organizations.

  To "modify" a work means to copy from or adapt all or part of the work
in a fashion requiring copyright permission, other than the making of an
exact copy.  The resulting work is called a "modified version" of the
earlier work or a work "based on" the earlier work.

  A "covered work" means either the unmodified Program or a work based
on the Program.

  To "propagate" a work means to do anything with it that, without
permission, would make you directly or secondarily liable for
infringement under applicable copyright law, except executing it on a
computer or modifying a private copy.  Propagation includes copying,
distribution (with or without modification), making available to the
public, and in some countries other activities as well.

  To "convey" a work means any kind of propagation that enables other
parties to make or receive copies.  Mere interaction with a user through
a computer network, with no transfer of a copy, is not conveying.

  An interactive user interface displays "Appropriate Legal Notices"
to the extent that it includes a convenient and prominently visible
feature that (1) displays an appropriate copyright notice, and (2)
tells the user that there is no warranty for the work (except to the
extent that warranties are provided), that licensees may convey the
work under this License, and how to view a copy of this License.  If
the interface presents a list of user commands or options, such as a
menu, a prominent item in the list meets this criterion.

  1. Source Code.

  The "source code" for a work means the preferred form of the work
for making modifications to it.  "Object code" means any non-source
form of a work.

  A "Standard Interface" means an interface that either is an official
standard defined by a recognized standards body, or, in the case of
interfaces specified for a particular programming language, one that
is widely used among developers working in that language.

  The "System Libraries" of an executable work include anything, other
than the work as a whole, that (a) is included in the normal form of
packaging a Major Component, but which is not part of that Major
Component, and (b) serves only to enable use of the work with that
Major Component, or to implement a Standard Interface for which an
implementation is available to the public in source code form.  A
"Major Component", in this context, means a major essential component
(kernel, window system, and so on) of the specific operating system
(if any) on which the executable work runs, or a compiler used to
produce the work, or an object code interpreter used to run it.

  The "Corresponding Source" for a work in object code form means all
the source code needed to generate, install, and (for an executable
work) run the object code and to modify the work, including scripts to
control those activities.  However, it does not include the work's
System Libraries, or general-purpose tools or generally available free
programs which are used unmodified in performing those activities but
which are not part of the work.  For example, Corresponding Source
includes interface definition files associated with source files for
the work, and the source code for shared libraries and dynamically
linked subprograms that the work is specifically designed to require,
such as by intimate data communication or control flow between those
subprograms and other parts of the work.

  The Corresponding Source need not include anything that users
can regenerate automatically from other parts of the Corresponding
Source.

  The Corresponding Source for a work in source code form is that
same work.

  2. Basic Permissions.

  All rights granted under this License are granted for the term of
copyright on the Program, and are irrevocable provided the stated
conditions are met.  This License explicitly affirms your unlimited
permission to run the unmodified Program.  The output from running a
covered work is covered by this License only if the output, given its
content, constitutes a covered work.  This License acknowledges your
rights of fair use or other equivalent, as provided by copyright law.

  You may make, run and propagate covered works that you do not
convey, without conditions so long as your license otherwise remains
in force.  You may convey covered works to others for the sole purpose
of having them make modifications exclusively for you, or provide you
with facilities for running those works, provided that you comply with
the terms of this License in conveying all material for which you do
not control copyright.  Those thus making or running the covered works
for you must do so exclusively on your behalf, under your direction
and control, on terms that prohibit them from making any copies of
your copyrighted material outside their relationship with you.

  Conveying under any other circumstances is permitted solely under
the conditions stated below.  Sublicensing is not allowed; section 10
makes it unnecessary.

  3. Protecting Users' Legal Rights From Anti-Circumvention Law.

  No covered work shall be deemed part of an effective technological
measure under any applicable law fulfilling obligations under article
11 of the WIPO copyright treaty adopted on 20 December 1996, or
similar laws prohibiting or restricting circumvention of such
measures.

  When you convey a covered work, you waive any legal power to forbid
circumvention of technological measures to the extent such circumvention
is effected by exercising rights under this License with respect to
the covered work, and you disclaim any intention to limit operation or
modification of the work as a means of enforcing, against the work's
users, your or third parties' legal rights to forbid circumvention of
technological measures.

  4. Conveying Verbatim Copies.

  You may convey verbatim copies of the Program's source code as you
receive it, in any medium, provided that you conspicuously and
appropriately publish on each copy an appropriate copyright notice;
keep intact all notices stating that this License and any
non-permissive terms added in accord with section 7 apply to the code;
keep intact all notices of the absence of any warranty; and give all
recipients a copy of this License along with the Program.

  You may charge any price or no price for each copy that you convey,
and you may offer support or warranty protection for a fee.

  5. Conveying Modified Source Versions.

  You may convey a work based on the Program, or the modifications to
produce it from the Program, in the form of source code under the
terms of section 4, provided that you also meet all of these conditions:

    a) The work must carry prominent notices stating that you modified
    it, and giving a relevant date.

    b) The work must carry prominent notices stating that it is
    released under this License and any conditions added under section
    7.  This requirement modifies the requirement in section 4 to
    "keep intact all notices".

    c) You must license the entire work, as a whole, under this
    License to anyone who comes into possession of a copy.  This
    License will therefore apply, along with any applicable section 7
    additional terms, to the whole of the work, and all its parts,
    regardless of how they are packaged.  This License gives no
    permission to license the work in any other way, but it does not
    invalidate such permission if you have separately received it.

    d) If the work has interactive user interfaces, each must display
    Appropriate Legal Notices; however, if the Program has interactive
    interfaces that do not display Appropriate Legal Notices, your
    work need not make them do so.

  A compilation of a covered work with other separate and independent
works, which are not by their nature extensions of the covered work,
and which are not combined with it such as to form a larger program,
in or on a volume of a storage or distribution medium, is called an
"aggregate" if the compilation and its resulting copyright are not
used to limit the access or legal rights of the compilation's users
beyond what the individual works permit.  Inclusion of a covered work
in an aggregate does not cause this License to apply to the other
parts of the aggregate.

  6. Conveying Non-Source Forms.

  You may convey a covered work in object code form under the terms
of sections 4 and 5, provided that you also convey the
machine-readable Corresponding Source under the terms of this License,
in one of these ways:

    a) Convey the object code in, or embodied in, a physical product
    (including a physical distribution medium), accompanied by the
    Corresponding Source fixed on a durable physical medium
    customarily used for software interchange.

    b) Convey the object code in, or embodied in, a physical product
    (including a physical distribution medium), accompanied by a
    written offer, valid for at least three years and valid for as
    long as you offer spare parts or customer support for that product
    model, to give anyone who possesses the object code either (1) a
    copy of the Corresponding Source for all the software in the
    product that is covered by this License, on a durable physical
    medium customarily used for software interchange, for a price no
    more than your reasonable cost of physically performing this
    conveying of source, or (2) access to copy the
    Corresponding Source from a network server at no charge.

    c) Convey individual copies of the object code with a copy of the
    written offer to provide the Corresponding Source.  This
    alternative is allowed only occasionally and noncommercially, and
    only if you received the object code with such an offer, in accord
    with subsection 6b.

    d) Convey the object code by offering access from a designated
    place (gratis or for a charge), and offer equivalent access to the
    Corresponding Source in the same way through the same place at no
    further charge.  You need not require recipients to copy the
    Corresponding Source along with the object code.  If the place to
    copy the object code is a network server, the Corresponding Source
    may be on a different server (operated by you or a third party)
    that supports equivalent copying facilities, provided you maintain
    clear directions next to the object code saying where to find the
    Corresponding Source.  Regardless of what server hosts the
    Corresponding Source, you remain obligated to ensure that it is
    available for as long as needed to satisfy these requirements.

    e) Convey the object code using peer-to-peer transmission, provided
    you inform other peers where the object code and Corresponding
    Source of the work are being offered to the general public at no
    charge under subsection 6d.

  A separable portion of the object code, whose source code is excluded
from the Corresponding Source as a System Library, need not be
included in conveying the object code work.

  A "User Product" is either (1) a "consumer product", which means any
tangible personal property which is normally used for personal, family,
or household purposes, or (2) anything designed or sold for incorporation
into a dwelling.  In determining whether a product is a consumer product,
doubtful cases shall be resolved in favor of coverage.  For a particular
product received by a particular user, "normally used" refers to a
typical or common use of that class of product, regardless of the status
of the particular user or of the way in which the particular user
actually uses, or expects or is expected to use, the product.  A product
is a consumer product regardless of whether the product has substantial
commercial, industrial or non-consumer uses, unless such uses represent
the only significant mode of use of the product.

  "Installation Information" for a User Product means any methods,
procedures, authorization keys, or other information required to install
and execute modified versions of a covered work in that User Product from
a modified version of its Corresponding Source.  The information must
suffice to ensure that the continued functioning of the modified object
code is in no case prevented or interfered with solely because
modification has been made.

  If you convey an object code work under this section in, or with, or
specifically for use in, a User Product, and the conveying occurs as
part of a transaction in which the right of possession and use of the
User Product is transferred to the recipient in perpetuity or for a
fixed term (regardless of how the transaction is characterized), the
Corresponding Source conveyed under this section must be accompanied
by the Installation Information.  But this requirement does not apply
if neither you nor any third party retains the ability to install
modified object code on the User Product (for example, the work has
been installed in ROM).

  The requirement to provide Installation Information does not include a
requirement to continue to provide support service, warranty, or updates
for a work that has been modified or installed by the recipient, or for
the User Product in which it has been modified or installed.  Access to a
network may be denied when the modification itself materially and
adversely affects the operation of the network or violates the rules and
protocols for communication across the network.

  Corresponding Source conveyed, and Installation Information provided,
in accord with this section must be in a format that is publicly
documented (and with an implementation available to the public in
source code form), and must require no special password or key for
unpacking, reading or copying.

  7. Additional Terms.

  "Additional permissions" are terms that supplement the terms of this
License by making exceptions from one or more of its conditions.
Additional permissions that are applicable to the entire Program shall
be treated as though they were included in this License, to the extent
that they are valid under applicable law.  If additional permissions
apply only to part of the Program, that part may be used separately
under those permissions, but the entire Program remains governed by
this License without regard to the additional permissions.

  When you convey a copy of a covered work, you may at your option
remove any additional permissions from that copy, or from any part of
it.  (Additional permissions may be written to require their own
removal in certain cases when you modify the work.)  You may place
additional permissions on material, added by you to a covered work,
for which you have or can give appropriate copyright permission.

  Notwithstanding any other provision of this License, for material you
add to a covered work, you may (if authorized by the copyright holders of
that material) supplement the terms of this License with terms:

    a) Disclaiming warranty or limiting liability differently from the
    terms of sections 15 and 16 of this License; or

    b) Requiring preservation of specified reasonable legal notices or
    author attributions in that material or in the Appropriate Legal
    Notices displayed by works containing it; or

    c) Prohibiting misrepresentation of the origin of that material, or
    requiring that modified versions of such material be marked in
    reasonable ways as different from the original version; or

    d) Limiting the use for publicity purposes of names of licensors or
    authors of the material; or

    e) Declining to grant rights under trademark law for use of some
    trade names, trademarks, or service marks; or

    f) Requiring indemnification of licensors and authors of that
    material by anyone who conveys the material (or modified versions of
    it) with contractual assumptions of liability to the recipient, for
    any liability that these contractual assumptions directly impose on
    those licensors and authors.

  All other non-permissive additional terms are considered "further
restrictions" within the meaning of section 10.  If the Program as you
received it, or any part of it, contains a notice stating that it is
governed by this License along with a term that is a further
restriction, you may remove that term.  If a license document contains
a further restriction but permits relicensing or conveying under this
License, you may add to a covered work material governed by the terms
of that license document, provided that the further restriction does
not survive such relicensing or conveying.

  If you add terms to a covered work in accord with this section, you
must place, in the relevant source files, a statement of the
additional terms that apply to those files, or a notice indicating
where to find the applicable terms.

  Additional terms, permissive or non-permissive, may be stated in the
form of a separately written license, or stated as exceptions;
the above requirements apply either way.

  8. Termination.

  You may not propagate or modify a covered work except as expressly
provided under this License.  Any attempt otherwise to propagate or
modify it is void, and will automatically terminate your rights under
this License (including any patent licenses granted under the third
paragraph of section 11).

  However, if you cease all violation of this License, then your
license from a particular copyright holder is reinstated (a)
provisionally, unless and until the copyright holder explicitly and
finally terminates your license, and (b) permanently, if the copyright
holder fails to notify you of the violation by some reasonable means
prior to 60 days after the cessation.

  Moreover, your license from a particular copyright holder is
reinstated permanently if the copyright holder notifies you of the
violation by some reasonable means, this is the first time you have
received notice of violation of this License (for any work) from that
copyright holder, and you cure the violation prior to 30 days after
your receipt of the notice.

  Termination of your rights under this section does not terminate the
licenses of parties who have received copies or rights from you under
this License.  If your rights have been terminated and not permanently
reinstated, you do not qualify to receive new licenses for the same
material under section 10.

  9. Acceptance Not Required for Having Copies.

  You are not required to accept this License in order to receive or
run a copy of the Program.  Ancillary propagation of a covered work
occurring solely as a consequence of using peer-to-peer transmission
to receive a copy likewise does not require acceptance.  However,
nothing other than this License grants you permission to propagate or
modify any covered work.  These actions infringe copyright if you do
not accept this License.  Therefore, by modifying or propagating a
covered work, you indicate your acceptance of this License to do so.

  10. Automatic Licensing of Downstream Recipients.

  Each time you convey a covered work, the recipient automatically
receives a license from the original licensors, to run, modify and
propagate that work, subject to this License.  You are not responsible
for enforcing compliance by third parties with this License.

  An "entity transaction" is a transaction transferring control of an
organization, or substantially all assets of one, or subdividing an
organization, or merging organizations.  If propagation of a covered
work results from an entity transaction, each party to that
transaction who receives a copy of the work also receives whatever
licenses to the work the party's predecessor in interest had or could
give under the previous paragraph, plus a right to possession of the
Corresponding Source of the work from the predecessor in interest, if
the predecessor has it or can get it with reasonable efforts.

  You may not impose any further restrictions on the exercise of the
rights granted or affirmed under this License.  For example, you may
not impose a license fee, royalty, or other charge for exercise of
rights granted under this License, and you may not initiate litigation
(including a cross-claim or counterclaim in a lawsuit) alleging that
any patent claim is infringed by making, using, selling, offering for
sale, or importing the Program or any portion of it.

  11. Patents.

  A "contributor" is a copyright holder who authorizes use under this
License of the Program or a work on which the Program is based.  The
work thus licensed is called the contributor's "contributor version".

  A contributor's "essential patent claims" are all patent claims
owned or controlled by the contributor, whether already acquired or
hereafter acquired, that would be infringed by some manner, permitted
by this License, of making, using, or selling its contributor version,
but do not include claims that would be infringed only as a
consequence of further modification of the contributor version.  For
purposes of this definition, "control" includes the right to grant
patent sublicenses in a manner consistent with the requirements of
this License.

  Each contributor grants you a non-exclusive, worldwide, royalty-free
patent license under the contributor's essential patent claims, to
make, use, sell, offer for sale, import and otherwise run, modify and
propagate the contents of its contributor version.

  In the following three paragraphs, a "patent license" is any express
agreement or commitment, however denominated, not to enforce a patent
(such as an express permission to practice a patent or covenant not to
sue for patent infringement).  To "grant" such a patent license to a
party means to make such an agreement or commitment not to enforce a
patent against the party.

  If you convey a covered work, knowingly relying on a patent license,
and the Corresponding Source of the work is not available for anyone
to copy, free of charge and under the terms of this License, through a
publicly available network server or other readily accessible means,
then you must either (1) cause the Corresponding Source to be so
available, or (2) arrange to deprive yourself of the benefit of the
patent license for this particular work, or (3) arrange, in a manner
consistent with the requirements of this License, to extend the patent
license to downstream recipients.  "Knowingly relying" means you have
actual knowledge that, but for the patent license, your conveying the
covered work in a country, or your recipient's use of the covered work
in a country, would infringe one or more identifiable patents in that
country that you have reason to believe are valid.

  If, pursuant to or in connection with a single transaction or
arrangement, you convey, or propagate by procuring conveyance of, a
covered work, and grant a patent license to some of the parties
receiving the covered work authorizing them to use, propagate, modify
or convey a specific copy of the covered work, then the patent license
you grant is automatically extended to all recipients of the covered
work and works based on it.

  A patent license is "discriminatory" if it does not include within
the scope of its coverage, prohibits the exercise of, or is
conditioned on the non-exercise of one or more of the rights that are
specifically granted under this License.  You may not convey a covered
work if you are a party to an arrangement with a third party that is
in the business of distributing software, under which you make payment
to the third party based on the extent of your activity of conveying
the work, and under which the third party grants, to any of the
parties who would receive the covered work from you, a discriminatory
patent license (a) in connection with copies of the covered work
conveyed by you (or copies made from those copies), or (b) primarily
for and in connection with specific products or compilations that
contain the covered work, unless you entered into that arrangement,
or that patent license was granted, prior to 28 March 2007.

  Nothing in this License shall be construed as excluding or limiting
any implied license or other defenses to infringement that may
otherwise be available to you under applicable patent law.

  12. No Surrender of Others' Freedom.

  If conditions are imposed on you (whether by court order, agreement or
otherwise) that contradict the conditions of this License, they do not
excuse you from the conditions of this License.  If you cannot convey a
covered work so as to satisfy simultaneously your obligations under this
License and any other pertinent obligations, then as a consequence you may
not convey it at all.  For example, if you agree to terms that obligate you
to collect a royalty for further conveying from those to whom you convey
the Program, the only way you could satisfy both those terms and this
License would be to refrain entirely from conveying the Program.

  13. Use with the GNU Affero General Public License.

  Notwithstanding any other provision of this License, you have
permission to link or combine any covered work with a work licensed
under version 3 of the GNU Affero General Public License into a single
combined work, and to convey the resulting work.  The terms of this
License will continue to apply to the part which is the covered work,
but the special requirements of the GNU Affero General Public License,
section 13, concerning interaction through a network will apply to the
combination as such.

  14. Revised Versions of this License.

  The Free Software Foundation may publish revised and/or new versions of
the GNU General Public License from time to time.  Such new versions will
be similar in spirit to the present version, but may differ in detail to
address new problems or concerns.

  Each version is given a distinguishing version number.  If the
Program specifies that a certain numbered version of the GNU General
Public License "or any later version" applies to it, you have the
option of following the terms and conditions either of that numbered
version or of any later version published by the Free Software
Foundation.  If the Program does not specify a version number of the
GNU General Public License, you may choose any version ever published
by the Free Software Foundation.

  If the Program specifies that a proxy can decide which future
versions of the GNU General Public License can be used, that proxy's
public statement of acceptance of a version permanently authorizes you
to choose that version for the Program.

  Later license versions may give you additional or different
permissions.  However, no additional obligations are imposed on any
author or copyright holder as a result of your choosing to follow a
later version.

  15. Disclaimer of Warranty.

  THERE IS NO WARRANTY FOR THE PROGRAM, TO THE EXTENT PERMITTED BY
APPLICABLE LAW.  EXCEPT WHEN OTHERWISE STATED IN WRITING THE COPYRIGHT
HOLDERS AND/OR OTHER PARTIES PROVIDE THE PROGRAM "AS IS" WITHOUT WARRANTY
OF ANY KIND, EITHER EXPRESSED OR IMPLIED, INCLUDING, BUT NOT LIMITED TO,
THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
PURPOSE.  THE ENTIRE RISK AS TO THE QUALITY AND PERFORMANCE OF THE PROGRAM
IS WITH YOU.  SHOULD THE PROGRAM PROVE DEFECTIVE, YOU ASSUME THE COST OF
ALL NECESSARY SERVICING, REPAIR OR CORRECTION.

  16. Limitation of Liability.

  IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW OR AGREED TO IN WRITING
WILL ANY COPYRIGHT HOLDER, OR ANY OTHER PARTY WHO MODIFIES AND/OR CONVEYS
THE PROGRAM AS PERMITTED ABOVE, BE LIABLE TO YOU FOR DAMAGES, INCLUDING ANY
GENERAL, SPECIAL, INCIDENTAL OR CONSEQUENTIAL DAMAGES ARISING OUT OF THE
USE OR INABILITY TO USE THE PROGRAM (INCLUDING BUT NOT LIMITED TO LOSS OF
DATA OR DATA BEING RENDERED INACCURATE OR LOSSES SUSTAINED BY YOU OR THIRD
PARTIES OR A FAILURE OF THE PROGRAM TO OPERATE WITH ANY OTHER PROGRAMS),
EVEN IF SUCH HOLDER OR OTHER PARTY HAS BEEN ADVISED OF THE POSSIBILITY OF
SUCH DAMAGES.

  17. Interpretation of Sections 15 and 16.

  If the disclaimer of warranty and limitation of liability provided
above cannot be given local legal effect according to their terms,
reviewing courts shall apply local law that most closely approximates
an absolute waiver of all civil liability in connection with the
Program, unless a warranty or assumption of liability accompanies a
copy of the Program in return for a fee.

                     END OF TERMS AND CONDITIONS

            How to Apply These Terms to Your New Programs

  If you develop a new program, and you want it to be of the greatest
possible use to the public, the best way to achieve this is to make it
free software which everyone can redistribute and change under these terms.

  To do so, attach the following notices to the program.  It is safest
to attach them to the start of each source file to most effectively
state the exclusion of warranty; and each file should have at least
the "copyright" line and a pointer to where the full notice is found.

    <one line to give the program's name and a brief idea of what it does.>
    Copyright (C) <year>  <name of author>

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.

Also add information on how to contact you by electronic and paper mail.

  If the program does terminal interaction, make it output a short
notice like this when it starts in an interactive mode:

    <program>  Copyright (C) <year>  <name of author>
    This program comes with ABSOLUTELY NO WARRANTY; for details type `show w'.
    This is free software, and you are welcome to redistribute it
    under certain conditions; type `show c' for details.

The hypothetical commands `show w' and `show c' should show the appropriate
parts of the General Public License.  Of course, your program's commands
might be different; for a GUI interface, you would use an "about box".

  You should also get your employer (if you work as a programmer) or school,
if any, to sign a "copyright disclaimer" for the program, if necessary.
For more information on this, and how to apply and follow the GNU GPL, see
<https://www.gnu.org/licenses/>.

  The GNU General Public License does not permit incorporating your program
into proprietary programs.  If your program is a subroutine library, you
may consider it more useful to permit linking proprietary applications with
the library.  If this is what you want to do, use the GNU Lesser General
Public License instead of this License.  But first, please read
<https://www.gnu.org/licenses/why-not-lgpl.html>.
````

## File: package.json
````json
{
  "name": "engine",
  "version": "1.0.0",
  "description": "",
  "main": "index.js",
  "type": "module",
  "packageManager": "bun@1.3.14",
  "engines": {
    "bun": ">=1.3.14"
  },
  "scripts": {
    "dev": "bun --watch src/index.ts",
    "server": "bun src/server.ts",
    "server:dev": "bun --watch src/server.ts",
    "build": "bun ./node_modules/typescript/bin/tsc",
    "start": "bun src/index.ts",
    "start:server": "bun dist/server.js",
    "typecheck": "bun ./node_modules/typescript/bin/tsc --noEmit",
    "test": "bun test src",
    "repomix": "OUTPUT_PATH=\"${REPOMIX_OUTPUT:-docs/engine-repomix.md}\"; mkdir -p \"$(dirname \"$OUTPUT_PATH\")\"; repomix . --style markdown --output \"$OUTPUT_PATH\" --ignore 'workspace/**,node_modules/**,dist/**,docs/engine-repomix.md'"
  },
  "keywords": [],
  "author": "",
  "license": "ISC",
  "devDependencies": {
    "@types/node": "^26.6.12",
    "@types/ws": "^8.18.2",
    "repomix": "^1.19.0"
  },
  "dependencies": {
    "@babel/parser": "^8.1.9",
    "@babel/types": "^8.1.8",
    "@nats-io/jetstream": "^3.5.0",
    "@nats-io/nats-core": "^3.5.0",
    "@nats-io/transport-node": "^3.5.0",
    "@open-charts/visual": "file:../open-charts/visual",
    "esbuild": "^0.28.2",
    "hyparquet": "^1.35.1",
    "typescript": "^7.0.2",
    "ws": "^8.23.2"
  }
}
````

## File: README.md
````markdown
# Backtest engine

El motor no mantiene persistencia local. Master es la fuente de verdad y guarda el estado procesado del engine y snapshots en las posiciones confirmadas.

## Flujo

1. El engine consulta `GET /master/engine-state` al arrancar y restaura el estado confirmado.
2. Consume `master.events` desde el stream `MASTER_EVENTS` con ACK explícito y un mensaje pendiente a la vez.
3. Antes de procesar un evento comprueba en Master que `event_id` sigue pendiente. Los eventos antiguos ya completados se confirman sin reprocesarlos.
4. Procesa o restaura el estado de cursor en memoria y publica `{ event_id, op_seq, engine_state, ... }` en `engine.events` dentro del stream `ENGINE_EVENTS`. Durante un replay reconstruye el estado por páginas y no acumula los outputs históricos en el mensaje.
5. Solo después de que JetStream confirma la publicación, confirma el mensaje de entrada. Master consume el resultado, persiste el nuevo estado y confirma la operación pendiente.

Los mensajes y resultados son idempotentes por `event_id`; `op_seq` permite comprobar que la respuesta corresponde a la transición pendiente. Si el engine se reinicia antes de publicar, JetStream vuelve a entregar el evento. Si se reinicia después, Master conserva el resultado o el evento de salida para completar la operación.

Cada evento `advance` contiene hasta 1000 velas fuente contiguas (el tamaño predeterminado en Master es 1000). El engine procesa indicadores, eventos automáticos de cuenta y órdenes pendientes antes de evaluar la estrategia en cada vela; el snapshot resultante queda en el índice final del batch.

## Estado y retrocesos

El resultado incluye snapshots de `Aggregator`, `Indicators`, `Strategy` y `Executor`. Los objetos se instancian una vez por proceso y se recuperan desde el estado enviado por Master antes de procesar. El engine integrado no genera señales de estrategia por sí solo: cada revisión personalizada define su propia estrategia desde el editor Monaco del workspace.

Master guarda los snapshots por `(backtest_id, cursor_index)`; el índice `null` se almacena como `-1`. Si `prev()` apunta a un índice visitado, el engine restaura ese snapshot en vez de intentar revertir el agregador. Si una base antigua no tiene snapshots, Master crea una operación de replay y ofrece las velas por páginas en `GET /master/candles`.

Las snapshots incluyen `config_hash`; un cambio incompatible de configuración se rechaza en vez de continuar con estado incorrecto.

## Agregador

`Aggregator` contiene un `Timeframe` independiente por duración; cada instancia agrega únicamente sus propias velas (`5m`, `15m` y `1h` por defecto). Cada indicador declara el timeframe al que pertenece, y solo procesa velas de ese timeframe. El editor del workspace permite elegir uno o más timeframes por revisión; la selección se guarda junto al código y se aplica al reiniciar el backtest. Los timeframes se expresan en minutos enteros y deben ser mayores que `1`. Para backtests sin revisión de usuario, `AGGREGATOR_TIMEFRAMES` acepta duraciones en milisegundos separadas por comas, por ejemplo `300000,900000,3600000,86400000`. Los timestamps son milisegundos UTC al inicio de cada vela fuente; los buckets se alinean con Unix epoch y no se sintetizan minutos faltantes. Un bucket se completa cuando empieza el siguiente; el último bucket parcial se vacía al final del dataset.

`indicators.ts` define calculadores con `{ name, timeframe, update }`. El timeframe es un label como `"2m"` o `"1h"` y debe estar seleccionado en la configuración activa del agregador; Monaco sugiere y valida únicamente esos valores. Varios indicadores pueden compartir el mismo timeframe y el mismo nombre puede usarse en timeframes distintos. Por compatibilidad, las revisiones antiguas sin `timeframe` se asignan al timeframe agregado más pequeño. Una única `Strategy` consume las actualizaciones combinadas de todos los timeframes.

Las EMA integradas permanecen en el catálogo y están desactivadas por defecto. El borrador inicial de `indicators.ts` no declara indicadores; el selector de cada gráfico permite añadir EMA 55 o EMA 200 al timeframe correspondiente y escribe la configuración en el mismo archivo. Si una revisión no declara indicadores, el resultado visible contiene solo las velas OHLC.

## Ejecución

`Executor` administra una `Portfolio` con capital inicial de 10 000. No permite mantener una posición long y otra short simultáneamente. Las órdenes nuevas especifican `positionSide` (`long` o `short`), `action` (`open`, `add`, `reduce` o `close`) y `type` (`market`, `limit` o `stop`). El par anterior `side`/`effect` sigue aceptado como formato long-only para revisiones guardadas; las antiguas señales sin `kind: "order"` no se aceptan.

Las órdenes market se ejecutan al cierre de la vela actual; limit y stop se activan desde la vela siguiente. `reduce` requiere `quantity` exacta y `close` cierra toda la posición sin `quantity`; el contrato TypeScript valida ambas reglas antes de aplicar una estrategia. Las salidas son reduce-only y las reducciones parciales cierran tramos FIFO; las salidas pendientes se descartan al quedar flat. Las órdenes que coinciden en una vela se procesan por índice de creación e ID. Los stop-loss por tramo y las liquidaciones de margen se procesan antes de órdenes pendientes y de la estrategia.

Los cortos reciben el precio de venta en efectivo, pero ese efectivo y el margen inicial quedan restringidos como colateral. El patrimonio marca las posiciones long y short al precio actual. Si cae por debajo del margen de mantenimiento, el Executor liquida los cortos al máximo intravela (o al precio de apertura si el déficit ya existe al abrir). No se modelan comisiones, slippage ni costes de préstamo.

`Strategy.update(values, context)` recibe el contexto de la vela, el símbolo, una copia de solo lectura del resumen de cartera y los fills recientes procesados antes de esa evaluación. El segundo argumento es opcional para mantener compatibilidad con estrategias que solo reciben indicadores.

El pyramiding se configura desde `createStrategy()`:

```ts
execution: {
  pyramiding: {
    enabled: true,
    maxEntries: 4,
    entryCashFraction: 0.25,
    entryNotionalFraction: 0.25,
  },
  margin: {
    initialMarginFraction: 0.5,
    maintenanceMarginFraction: 0.25,
  },
}
```

Está desactivado por defecto. `entryCashFraction` asigna una fracción del capital inicial a cada entrada long y se limita al efectivo disponible. `entryNotionalFraction` define el nocional de cada entrada short como fracción del capital inicial. El margen inicial por defecto es 50% y el de mantenimiento 25%; el segundo debe ser menor que el primero. `maxEntries` cuenta tramos abiertos y órdenes de entrada pendientes por dirección. Portfolio guarda lotes, colateral, saldo y PnL dentro del snapshot del executor; los snapshots v1 y v2 se migran al formato actual al restaurarse. Cada fill incluye dirección, acción, efectivo disponible, colateral, equity y PnL en `execution_intents`.

## Estructura

- `src/consumer/`: conexión JetStream, ACKs y reintentos.
- `src/aggregator/`: OHLCV y snapshots del agregador.
- `src/indicators/`, `src/strategy/`, `src/portfolio/` y `src/executor/`: indicadores, contratos de estrategia, contabilidad de cartera y ejecución.
- `src/events/`: validación de los eventos publicados por Master.
- `src/state/`: formato versionado de `engine_state`.
- `src/pipeline/on-event.ts`: coordina agregador, indicadores, estrategia y executor.

## Configuración

- Bun `>=1.3.14` (versión fijada en `package.json`).
- `NATS_URL`, por defecto `nats://127.0.0.1:4222`.
- `MASTER_URL`, por defecto `http://127.0.0.1:3000`.
- `NATS_DURABLE`, opcional; por defecto `backtest-engine-v1`.
- `AGGREGATOR_TIMEFRAMES`, en milisegundos y por defecto `300000,900000,3600000`.
- `WORKSPACE_HOST` y `WORKSPACE_PORT`, por defecto `127.0.0.1:3101`, para la API de edición interna. En despliegues con proxy en otro contenedor, enlázalo a la interfaz de la red privada.
- `BACKTEST_WORKSPACE_DIR`, opcional; por defecto `engine/workspace`. Debe estar en almacenamiento persistente del sandbox.

El Engine no usa SQLite ni Redis: solo mantiene estado en memoria; los reinicios recuperan desde Master.

La API del workspace guarda borradores fuera de `src/`, valida los módulos de indicadores y estrategia, y persiste la configuración del agregador. Código y timeframes forman parte de la revisión SHA-256 inmutable. El consumer carga tanto la revisión como sus timeframes al procesar el evento de reset; los cambios nunca modifican módulos del engine en ejecución ni los archivos de la UI. Mantén el puerto `WORKSPACE_PORT` accesible solo desde el proxy privado del sandbox.

## Worker de validación aislado

`Dockerfile.user-code-validator` construye la imagen de ejecución. El Engine se
comunica por un socket Unix con `sandbox-launcher.ts`, que debe correr como
proceso privilegiado del host (fuera de Engine y del contenedor gVisor). El
launcher ejecuta la imagen fija con Docker; en modo preview acepta únicamente un
directorio temporal bajo `validation/`, además del hash efímero. **No montes
`/var/run/docker.sock` dentro del Engine.**

```sh
# Desde la raíz del repositorio. Usa SUDO_USER como usuario de Engine;
# ENGINE_USER se puede definir explícitamente para systemd.
sudo -E env \
  ENGINE_USER=backtest \
  BACKTEST_WORKSPACE_DIR="/ruta/persistente/al/workspace" \
  NATS_URL="nats://127.0.0.1:4222" \
  MASTER_URL="http://127.0.0.1:3000" \
  bin/engine/run-engine.sh
```

`run-engine.sh` construye la imagen si falta o si cambian las fuentes que
contiene, inicia el launcher y ejecuta Engine como usuario no root. Requiere
root, Docker con el runtime `runsc`
configurado y Bun instalado para el usuario de Engine. Master y NATS deben
estar activos por separado. El launcher acepta una ejecución a la vez; cada
ejecución usa red deshabilitada, filesystem raíz de solo lectura, sin
capabilities y límites de memoria, CPU, procesos y tiempo. La validación monta
las revisiones en solo lectura. El preview monta solo su workspace temporal,
también en solo lectura.

El worker devuelve una línea marcada con
`@@BACKTEST_VALIDATOR_RESULT@@`; el código del usuario puede emitir otros logs.
El control de acceso depende de los permisos y el grupo del socket Unix:
concédelo solo al proceso Engine. El UID/GID del worker debe poder leer los
archivos de revisión.

Los logs de stdout/stderr del worker se reenvían con el prefijo
`[validator <revision> stdout|stderr]`. Se ven en la terminal de
`run-engine.sh` o, si se ejecuta con systemd, en `journalctl -u <unidad> -f`.
El contenedor usa `--rm`, así que no quedan disponibles mediante `docker logs`
después de terminar.

La validación de Apply y el preview del chat ejecutan el código en este
contenedor aislado. El preview recibe las velas OHLCV por timeframe que ya usa
el layout de charts, reproduce los indicadores hasta el cursor actual y devuelve
solo los últimos puntos y marcadores para dibujarlos con `open-charts`; no guarda
ni activa la propuesta. El procesamiento interactivo y los runners todavía
cargan módulos dentro de sus propios procesos; falta migrar esas rutas antes de
considerar aislada toda la ejecución del backtest.

## Desarrollo y ejecución

Desde `bin/engine`, con Master y NATS ya iniciados:

```sh
bun install --frozen-lockfile
sudo -E ./run-engine.sh
```

El script combinado inicia tanto el launcher aislado como Engine; al cerrarse,
detiene ambos procesos.
`bun run start` ejecuta directamente `src/index.ts`; no requiere compilar antes.
Para verificar cambios, usa `bun run typecheck` y `bun run test`. Las pruebas
se limitan a `src/` para no ejecutar artefactos antiguos que pudieran quedar en
`dist/`.
````

## File: run-engine.sh
````bash
#!/usr/bin/env bash
set -Eeuo pipefail

ENGINE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$ENGINE_DIR/../.." && pwd)"

fail() {
  echo "Error: $*" >&2
  exit 1
}

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  fail "run this script with sudo; Engine itself will run as a non-root user."
fi

ENGINE_USER="${ENGINE_USER:-${SUDO_USER:-}}"
[[ -n "$ENGINE_USER" && "$ENGINE_USER" != "root" ]] ||
  fail "set ENGINE_USER or invoke with sudo from the Engine account."
id "$ENGINE_USER" >/dev/null 2>&1 || fail "unknown Engine user: $ENGINE_USER"

command -v runuser >/dev/null 2>&1 || fail "runuser is required."
command -v docker >/dev/null 2>&1 || fail "Docker CLI is required."
command -v flock >/dev/null 2>&1 || fail "flock is required."

ENGINE_HOME="$(getent passwd "$ENGINE_USER" | cut -d: -f6)"
NPM_BIN="${NPM_BIN:-$(command -v npm || true)}"
if [[ -z "$NPM_BIN" || ! -x "$NPM_BIN" ]]; then
  NPM_BIN="$(
    find "$ENGINE_HOME/.nvm/versions/node" -maxdepth 3 -path '*/bin/npm' \
      -print 2>/dev/null |
      sort -V |
      tail -n 1 || true
  )"
fi
[[ -n "$NPM_BIN" && -x "$NPM_BIN" ]] ||
  fail "npm not found for Engine user $ENGINE_USER."
NPM_BIN_DIR="$(dirname -- "$NPM_BIN")"
ENGINE_USER_PATH="$NPM_BIN_DIR:$ENGINE_HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin"
runuser -u "$ENGINE_USER" -- env "PATH=$ENGINE_USER_PATH" "$NPM_BIN" --version \
  >/dev/null 2>&1 ||
  fail "npm is not executable by Engine user $ENGINE_USER."

BUN_BIN="${BUN_BIN:-$ENGINE_HOME/.bun/bin/bun}"
if [[ ! -x "$BUN_BIN" ]]; then
  BUN_BIN="$(command -v bun || true)"
fi
[[ -n "$BUN_BIN" && -x "$BUN_BIN" ]] || fail "Bun not found; set BUN_BIN."
runuser -u "$ENGINE_USER" -- "$BUN_BIN" --version >/dev/null 2>&1 ||
  fail "Bun is not executable by Engine user $ENGINE_USER."

BACKTEST_WORKSPACE_DIR="${BACKTEST_WORKSPACE_DIR:-$ENGINE_DIR/workspace}"
[[ "$BACKTEST_WORKSPACE_DIR" = /* ]] ||
  fail "BACKTEST_WORKSPACE_DIR must be an absolute path."
runuser -u "$ENGINE_USER" -- mkdir -p \
  "$BACKTEST_WORKSPACE_DIR/drafts" \
  "$BACKTEST_WORKSPACE_DIR/revisions" ||
  fail "Engine user cannot create or access BACKTEST_WORKSPACE_DIR."
if [[ ! -x "$ENGINE_DIR/node_modules/.bin/repomix" ]]; then
  echo "Installing Engine dependencies..."
  (
    cd "$ENGINE_DIR"
    runuser -u "$ENGINE_USER" -- "$BUN_BIN" install --frozen-lockfile
  )
fi
runuser -u "$ENGINE_USER" -- env "PATH=$ENGINE_USER_PATH" \
  "$NPM_BIN" --prefix "$ENGINE_DIR" run repomix

USER_CODE_VALIDATOR_SOCKET="${USER_CODE_VALIDATOR_SOCKET:-/run/backtest-validator/launcher.sock}"
USER_CODE_VALIDATOR_IMAGE="${USER_CODE_VALIDATOR_IMAGE:-backtest-user-code-validator:latest}"
USER_CODE_VALIDATOR_UID="${USER_CODE_VALIDATOR_UID:-$(stat -c '%u' "$BACKTEST_WORKSPACE_DIR/revisions")}"
USER_CODE_VALIDATOR_GID="${USER_CODE_VALIDATOR_GID:-$(stat -c '%g' "$BACKTEST_WORKSPACE_DIR/revisions")}"
USER_CODE_VALIDATOR_SOCKET_GID="${USER_CODE_VALIDATOR_SOCKET_GID:-$(id -g "$ENGINE_USER")}"
NATS_URL="${NATS_URL:-nats://127.0.0.1:4222}"
MASTER_URL="${MASTER_URL:-http://127.0.0.1:3000}"
WORKSPACE_HOST="${WORKSPACE_HOST:-127.0.0.1}"
WORKSPACE_PORT="${WORKSPACE_PORT:-3101}"

for id_name in \
  USER_CODE_VALIDATOR_UID \
  USER_CODE_VALIDATOR_GID \
  USER_CODE_VALIDATOR_SOCKET_GID; do
  [[ "${!id_name}" =~ ^[0-9]+$ ]] || fail "$id_name must be numeric."
done
[[ "$USER_CODE_VALIDATOR_SOCKET" = /* ]] ||
  fail "USER_CODE_VALIDATOR_SOCKET must be an absolute path."

docker info >/dev/null 2>&1 || fail "Docker daemon is unavailable."
RUNTIMES="$(docker info --format '{{json .Runtimes}}')" ||
  fail "Could not read Docker runtimes."
[[ "$RUNTIMES" == *runsc* ]] ||
  fail "Docker runtime 'runsc' is not configured."

USER_CODE_VALIDATOR_SOURCE_HASH="$(
  find \
    "$ENGINE_DIR/src" \
    "$ENGINE_DIR/package.json" \
    "$ENGINE_DIR/bun.lock" \
    "$ENGINE_DIR/Dockerfile.user-code-validator" \
    "$REPO_ROOT/bin/open-charts/visual" \
    -type f -print0 |
    sort -z |
    xargs -0 sha256sum |
    sha256sum |
    cut -d' ' -f1
)"
CURRENT_VALIDATOR_SOURCE_HASH="$(
  docker image inspect \
    --format '{{ index .Config.Labels "org.backtest.validator.source-sha256" }}' \
    "$USER_CODE_VALIDATOR_IMAGE" 2>/dev/null || true
)"
if [[ "$CURRENT_VALIDATOR_SOURCE_HASH" != "$USER_CODE_VALIDATOR_SOURCE_HASH" ]]; then
  echo "Building validator image $USER_CODE_VALIDATOR_IMAGE..."
  docker build \
    -f "$ENGINE_DIR/Dockerfile.user-code-validator" \
    --build-arg "USER_CODE_VALIDATOR_SOURCE_HASH=$USER_CODE_VALIDATOR_SOURCE_HASH" \
    -t "$USER_CODE_VALIDATOR_IMAGE" \
    "$REPO_ROOT"
fi

SOCKET_DIR="$(dirname -- "$USER_CODE_VALIDATOR_SOCKET")"
mkdir -p "$SOCKET_DIR"
LOCK_FILE="$USER_CODE_VALIDATOR_SOCKET.lock"
exec 9>"$LOCK_FILE"
flock -n 9 || fail "another Engine launcher is already running."

export BACKTEST_WORKSPACE_DIR
export USER_CODE_VALIDATOR_SOCKET
export USER_CODE_VALIDATOR_IMAGE
export USER_CODE_VALIDATOR_UID
export USER_CODE_VALIDATOR_GID
export USER_CODE_VALIDATOR_SOCKET_GID

LAUNCHER_PID=""
ENGINE_PID=""
LAUNCHER_STARTED=0
VALIDATOR_READY=0

validator_ping() {
  (
    cd "$ENGINE_DIR"
    runuser -u "$ENGINE_USER" -- env \
      "USER_CODE_VALIDATOR_SOCKET=$USER_CODE_VALIDATOR_SOCKET" \
      "$BUN_BIN" -e '
        import { validateRevisionInSandbox } from "./src/workspace/validator-client.ts";
        await validateRevisionInSandbox("builtin");
      ' >/dev/null 2>&1
  )
}

cleanup() {
  if [[ -n "$ENGINE_PID" ]] && kill -0 "$ENGINE_PID" 2>/dev/null; then
    kill "$ENGINE_PID" 2>/dev/null || true
    wait "$ENGINE_PID" 2>/dev/null || true
  fi
  if [[ "$LAUNCHER_STARTED" -eq 1 ]] &&
    [[ -n "$LAUNCHER_PID" ]] &&
    kill -0 "$LAUNCHER_PID" 2>/dev/null; then
    kill "$LAUNCHER_PID" 2>/dev/null || true
    wait "$LAUNCHER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if validator_ping; then
  fail "a validator launcher is already active; stop it before using this combined script."
fi

(
  cd "$ENGINE_DIR"
  exec "$BUN_BIN" "$ENGINE_DIR/src/workspace/sandbox-launcher.ts"
) 9>&- &
LAUNCHER_PID=$!
LAUNCHER_STARTED=1

for _ in {1..100}; do
  LAUNCHER_STATE="$(ps -o stat= -p "$LAUNCHER_PID" 2>/dev/null || true)"
  if [[ -z "$LAUNCHER_STATE" || "$LAUNCHER_STATE" == Z* ]]; then
    wait "$LAUNCHER_PID" || true
    LAUNCHER_PID=""
    fail "sandbox launcher exited before becoming ready."
  fi
  if [[ -S "$USER_CODE_VALIDATOR_SOCKET" ]] && validator_ping; then
    VALIDATOR_READY=1
    break
  fi
  sleep 0.1
done
[[ "$VALIDATOR_READY" -eq 1 ]] ||
  fail "timed out waiting for validator launcher."

ENGINE_ENV=(
  "HOME=$ENGINE_HOME"
  "PATH=$(dirname -- "$BUN_BIN"):/usr/local/bin:/usr/bin:/bin"
  "BACKTEST_WORKSPACE_DIR=$BACKTEST_WORKSPACE_DIR"
  "USER_CODE_VALIDATOR_SOCKET=$USER_CODE_VALIDATOR_SOCKET"
  "NATS_URL=$NATS_URL"
  "MASTER_URL=$MASTER_URL"
  "WORKSPACE_HOST=$WORKSPACE_HOST"
  "WORKSPACE_PORT=$WORKSPACE_PORT"
)
for optional_env in AGGREGATOR_TIMEFRAMES NATS_DURABLE; do
  if [[ -v "$optional_env" ]]; then
    ENGINE_ENV+=("$optional_env=${!optional_env}")
  fi
done

echo "Starting Engine as $ENGINE_USER (NATS: $NATS_URL, Master: $MASTER_URL)"
(
  cd "$ENGINE_DIR"
  exec runuser -u "$ENGINE_USER" -- env "${ENGINE_ENV[@]}" \
    "$BUN_BIN" run start
) 9>&- &
ENGINE_PID=$!
set +e
wait "$ENGINE_PID"
ENGINE_STATUS=$?
set -e
ENGINE_PID=""
exit "$ENGINE_STATUS"
````

## File: tsconfig.json
````json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": "./src",
    "outDir": "./dist",
    "strict": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "sourceMap": true,
    "declaration": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts"],
  "exclude": ["node_modules", "dist"]
}
````
