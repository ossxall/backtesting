#!/usr/bin/env python3
"""Convierte el CSV de trades configurado (formato Binance) a velas OHLCV.

Solo se generan velas en los instantes con trades: una rejilla continua de 1 ns
tendría 86.400.000.000.000 filas por día.

Requiere: pip install polars
"""

from pathlib import Path

import polars as pl

SCRIPT_DIR = Path(__file__).resolve().parent
INPUT = SCRIPT_DIR / "binance-futures-trades" / "BTCUSDT-trades-2026-11.csv"
OUTPUT_DIR = SCRIPT_DIR / "output"
INTERVAL_NS = 1
TIME_UNIT = "auto"

COLUMNS = ["id", "price", "qty", "quote_qty", "time", "is_buyer_maker"]
TYPES = {
    "id": pl.Int64,
    "price": pl.Float64,
    "qty": pl.Float64,
    "quote_qty": pl.Float64,
    "time": pl.Int64,
    "is_buyer_maker": pl.String,
}
NS_PER_UNIT = {"s": 1_000_000_000, "ms": 1_000_000, "us": 1_000, "ns": 1}


def inspect(path: Path) -> tuple[bool, int, str]:
    """Devuelve (tiene_cabecera, numero_de_columnas, primer_timestamp)."""
    with path.open(encoding="utf-8-sig") as f:
        first = f.readline().strip().split(",")
        has_header = not first[0].isdigit()
        row = f.readline().strip().split(",") if has_header else first

    names = first if has_header else COLUMNS
    if has_header and not set(COLUMNS) <= set(names):
        raise SystemExit(f"Faltan columnas: {sorted(set(COLUMNS) - set(names))}")
    if len(row) < len(COLUMNS):
        raise SystemExit("El archivo no tiene trades o le faltan columnas.")
    return has_header, len(row), row[names.index("time")]


def detect_unit(timestamp: str) -> str:
    """Deduce la unidad por la cantidad de dígitos del timestamp."""
    digits = len(timestamp)
    if digits <= 11:
        return "s"
    if digits <= 14:
        return "ms"
    if digits <= 17:
        return "us"
    return "ns"


def build_ohlcv(path: Path, interval_ns: int, unit: str) -> pl.LazyFrame:
    has_header, n_cols, first_time = inspect(path)
    if unit == "auto":
        unit = detect_unit(first_time)

    if has_header:
        trades = pl.scan_csv(path, schema_overrides=TYPES)
    else:
        # Los CSV spot de Binance no traen cabecera y pueden tener columnas extra
        schema = dict(TYPES)
        for i in range(n_cols - len(COLUMNS)):
            schema[f"extra_{i}"] = pl.String
        trades = pl.scan_csv(path, has_header=False, schema=schema)

    ts_ns = pl.col("time") * NS_PER_UNIT[unit]
    is_buy = pl.col("is_buyer_maker").str.to_lowercase() == "false"

    return (
        trades.with_columns(
            (ts_ns // interval_ns * interval_ns).alias("timestamp_ns")
        )
        .group_by("timestamp_ns")
        .agg(
            # El id define el orden de los trades con el mismo timestamp
            open=pl.col("price").sort_by("id").first(),
            high=pl.col("price").max(),
            low=pl.col("price").min(),
            close=pl.col("price").sort_by("id").last(),
            volume=pl.col("qty").sum().round(8),
            quote_volume=pl.col("quote_qty").sum().round(8),
            trades=pl.len(),
            # is_buyer_maker = false significa que el comprador fue el agresor
            taker_buy_volume=pl.col("qty").filter(is_buy).sum().round(8),
        )
        .sort("timestamp_ns")
        .select(
            "timestamp_ns",
            pl.col("timestamp_ns").cast(pl.Datetime("ns")).alias("datetime_utc"),
            pl.exclude("timestamp_ns"),
        )
    )


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    output = OUTPUT_DIR / f"{INPUT.stem}_ohlcv_{INTERVAL_NS}ns.csv"
    bars = build_ohlcv(INPUT, INTERVAL_NS, TIME_UNIT)
    bars.sink_csv(output)

    print(f"Velas guardadas en {output}")


if __name__ == "__main__":
    main()
