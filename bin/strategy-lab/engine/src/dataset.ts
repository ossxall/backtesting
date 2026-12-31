import {
  asyncBufferFromFile,
  parquetMetadataAsync,
  parquetReadObjects,
  parquetSchema,
} from "hyparquet";
import type { Candle, OhlcvBar } from "./types.ts";

const TIMESTAMP_COLUMNS = ["open_time", "timestamp", "time", "openTime"];
const PRICE_COLUMNS = ["open", "high", "low", "close", "volume"] as const;
const MINUTE_MS = 60_000;

function timestampMilliseconds(value: unknown, rowIndex: number): number {
  let timestamp: number;
  if (value instanceof Date) {
    timestamp = value.getTime();
  } else if (typeof value === "string") {
    if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
      throw new TypeError(`Invalid timestamp at row ${rowIndex}: string timestamps must include a UTC offset.`);
    }
    timestamp = Date.parse(value);
  } else if (typeof value === "bigint") {
    timestamp = value >= 100_000_000_000_000n ? Number(value / 1_000n) : Number(value);
  } else if (typeof value === "number") {
    timestamp = value;
  } else {
    throw new TypeError(`Invalid timestamp at row ${rowIndex}: expected UTC timestamp.`);
  }

  // Some Parquet writers encode the Binance millisecond timestamp as
  // microseconds. Normalize that representation without changing milliseconds.
  if (timestamp >= 100_000_000_000_000) timestamp /= 1_000;
  if (!Number.isSafeInteger(timestamp) || timestamp % 60_000 !== 0) {
    throw new TypeError(`Invalid timestamp at row ${rowIndex}: timestamp must align to a UTC minute.`);
  }
  return timestamp;
}

function finiteNumber(value: unknown, name: string, rowIndex: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`Invalid ${name} at row ${rowIndex}: expected a finite number.`);
  }
  return value;
}

function column(row: Record<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) {
    if (Object.hasOwn(row, name)) return row[name];
  }
  return undefined;
}

export function validateCandles(rows: readonly Record<string, unknown>[]): Candle[] {
  if (rows.length === 0) throw new Error("The input dataset is empty.");
  const candles: Candle[] = [];
  let previousTime = -Infinity;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const time = timestampMilliseconds(column(row, TIMESTAMP_COLUMNS), index);
    if (time <= previousTime) {
      throw new TypeError(
        `Invalid timestamp at row ${index}: input must be strictly chronological and unique.`,
      );
    }
    if (index > 0 && time - previousTime !== MINUTE_MS) {
      throw new TypeError(
        `Dataset gap between rows ${index - 1} and ${index}: expected consecutive one-minute candles.`,
      );
    }
    previousTime = time;

    const values = Object.fromEntries(
      PRICE_COLUMNS.map((name) => [name, finiteNumber(row[name], name, index)]),
    ) as Pick<Candle, "open" | "high" | "low" | "close" | "volume">;
    if (values.volume < 0) {
      throw new TypeError(`Invalid volume at row ${index}: volume must be non-negative.`);
    }
    if (
      values.high < Math.max(values.open, values.close, values.low) ||
      values.low > Math.min(values.open, values.close, values.high)
    ) {
      throw new TypeError(`Invalid OHLC values at row ${index}.`);
    }
    candles.push({ index, time, ...values });
  }
  return candles;
}

export async function readParquetCandles(path: string): Promise<Candle[]> {
  const file = await asyncBufferFromFile(path);
  const metadata = await parquetMetadataAsync(file);
  const columns = parquetSchema(metadata).children.map((child) => child.element.name);
  const timestampColumn = TIMESTAMP_COLUMNS.find((name) => columns.includes(name));
  if (!timestampColumn) throw new Error("Parquet input is missing a timestamp column.");
  for (const name of PRICE_COLUMNS) {
    if (!columns.includes(name)) throw new Error(`Parquet input is missing '${name}'.`);
  }
  const rows = await parquetReadObjects({
    file,
    columns: [timestampColumn, ...PRICE_COLUMNS],
  });
  return validateCandles(rows as Record<string, unknown>[]);
}

export async function hashFile(path: string): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

export function toOhlcvData(candles: readonly Candle[]): OhlcvBar[] {
  return candles.map(({ time, open, high, low, close, volume }) => ({
    time,
    open,
    high,
    low,
    close,
    volume,
  }));
}
