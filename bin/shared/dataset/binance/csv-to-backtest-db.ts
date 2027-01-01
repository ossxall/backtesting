import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeTimeseries } from "../../backtest-db/index.ts";

const directory = dirname(fileURLToPath(import.meta.url));
const input = join(
  directory,
  "output",
  "BTCUSDT-trades-2026-11_ohlcv_1ns.csv",
);
const output = join(
  directory,
  "output",
  "BTCUSDT-trades-2026-11_ohlcv_1ns.bin",
);

async function* rows() {
  const lines = createInterface({
    input: createReadStream(input),
    crlfDelay: Infinity,
  });

  let isHeader = true;

  for await (const line of lines) {
    if (isHeader) {
      isHeader = false;
      const header = line.replace(/^\uFEFF/, "");
      if (header !== "time,open,high,low,close,volume") {
        throw new Error(`Cabecera CSV inesperada: ${header}`);
      }
      continue;
    }

    if (!line.trim()) continue;

    const fields = line.split(",");
    if (fields.length !== 6 || fields.some((field) => field === "")) {
      throw new Error(`Fila CSV inválida: ${line}`);
    }

    const time = fields[0]!;
    yield {
      // BigInt conserva la precisión del timestamp en nanosegundos.
      time: BigInt(time),
      open: Number(fields[1]),
      high: Number(fields[2]),
      low: Number(fields[3]),
      close: Number(fields[4]),
      volume: Number(fields[5]),
    };
  }
}

const metadata = await writeTimeseries(output, rows());
console.log(`Escrito: ${output} (${metadata.recordCount} filas)`);
