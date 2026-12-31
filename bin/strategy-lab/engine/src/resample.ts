import { TIMEFRAME_MS, type Candle, type Timeframe } from "./types.ts";

const WEEK_ANCHOR_OFFSET_MS = 3 * 24 * 60 * 60_000;

export function resampleCandles(
  candles: readonly Candle[],
  timeframe: Exclude<Timeframe, "1m">,
): Candle[] {
  const durationMs = TIMEFRAME_MS[timeframe];
  const expectedBars = durationMs / TIMEFRAME_MS["1m"];
  for (let index = 1; index < candles.length; index += 1) {
    if (candles[index]!.time - candles[index - 1]!.time !== TIMEFRAME_MS["1m"]) {
      throw new TypeError(
        `Cannot resample ${timeframe}: dataset gap between candles ${index - 1} and ${index}; expected consecutive one-minute candles.`,
      );
    }
  }
  // Weekly candles start Monday 00:00 UTC. Other windows are aligned to the
  // Unix epoch, which is also UTC midnight for daily intervals.
  const anchorOffset = timeframe === "1w" ? WEEK_ANCHOR_OFFSET_MS : 0;
  const groups = new Map<number, Candle[]>();

  for (const candle of candles) {
    const bucket =
      Math.floor((candle.time + anchorOffset) / durationMs) * durationMs -
      anchorOffset;
    const group = groups.get(bucket);
    if (group) group.push(candle);
    else groups.set(bucket, [candle]);
  }

  const resampled: Candle[] = [];
  for (const [time, group] of groups) {
    if (group.length !== expectedBars || group[0]!.time !== time) continue;
    let complete = true;
    for (let offset = 0; offset < expectedBars; offset += 1) {
      if (group[offset]!.time !== time + offset * 60_000) {
        complete = false;
        break;
      }
    }
    if (!complete) continue;

    const first = group[0]!;
    const last = group[group.length - 1]!;
    const high = Math.max(...group.map((candle) => candle.high));
    const low = Math.min(...group.map((candle) => candle.low));
    const volume = group.reduce((sum, candle) => sum + candle.volume, 0);
    if (![high, low, volume].every(Number.isFinite)) {
      throw new RangeError(`Resampling ${timeframe} at ${time} produced a non-finite value.`);
    }
    resampled.push({
      index: resampled.length,
      time,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
    });
  }
  return resampled;
}
