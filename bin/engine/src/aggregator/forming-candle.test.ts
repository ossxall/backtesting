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
