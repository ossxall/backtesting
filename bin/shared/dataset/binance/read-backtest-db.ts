import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openTimeseries, type TimeSeriesBatch } from "../../backtest-db/index.ts";

const directory = dirname(fileURLToPath(import.meta.url));
const database = join(
  directory,
  "output",
  "BTCUSDT-trades-2026-11_ohlcv_1ns.bin",
);
const BATCH_ROWS = 65_536;

function parseTime(value: string | undefined, label: string): bigint | undefined {
  if (value === undefined) return undefined;
  try {
    return BigInt(value);
  } catch {
    throw new Error(`${label} debe ser un timestamp entero en nanosegundos`);
  }
}

function rowAt(batch: TimeSeriesBatch, index: number) {
  return {
    time: batch.time[index]!.toString(),
    open: batch.open[index],
    high: batch.high[index],
    low: batch.low[index],
    close: batch.close[index],
    volume: batch.volume[index],
  };
}

const [fromArg, toArg, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length > 0) {
  throw new Error(
    "Uso: bun run read-backtest-db.ts [desde_ns] [hasta_ns]",
  );
}

const fromTime = parseTime(fromArg, "desde_ns");
const toTime = parseTime(toArg, "hasta_ns");
const reader = await openTimeseries(database, { cacheBlocks: 2 });

try {
  let rowsRead = 0;
  let firstRow: ReturnType<typeof rowAt> | undefined;
  let lastRow: ReturnType<typeof rowAt> | undefined;

  const bounds = {
    batchRows: BATCH_ROWS,
    ...(fromTime === undefined ? {} : { fromTime }),
    ...(toTime === undefined ? {} : { toTime }),
  };

  for await (const batch of reader.readBatches(bounds)) {
    if (batch.time.length === 0) continue;

    if (firstRow === undefined) firstRow = rowAt(batch, 0);
    lastRow = rowAt(batch, batch.time.length - 1);
    rowsRead += batch.time.length;
  }

  console.log(
    JSON.stringify(
      {
        database,
        metadata: {
          ...reader.metadata,
          firstTime: reader.metadata.firstTime.toString(),
          lastTime: reader.metadata.lastTime.toString(),
        },
        rowsRead,
        firstRow,
        lastRow,
      },
      null,
      2,
    ),
  );
} finally {
  await reader.close();
}
