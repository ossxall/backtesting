"""Pruebas de propiedades para el agrupado de trades en velas OHLCV."""

import csv
import importlib.util
import random
import tempfile
import unittest
from pathlib import Path


SCRIPT_PATH = Path(__file__).with_name("trades-to-nanosecond.py")
SPEC = importlib.util.spec_from_file_location("trades_to_nanosecond", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
CONVERTER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CONVERTER)


class TradesToNanosecondProperties(unittest.TestCase):
    def test_detect_unit_matches_timestamp_digit_boundaries(self) -> None:
        for digits in range(1, 23):
            with self.subTest(digits=digits):
                expected = (
                    "s"
                    if digits <= 11
                    else "ms"
                    if digits <= 14
                    else "us"
                    if digits <= 17
                    else "ns"
                )
                self.assertEqual(CONVERTER.detect_unit("1" * digits), expected)

    def test_random_trade_batches_preserve_ohlcv_properties(self) -> None:
        rng = random.Random(20261231)
        unit_scales = {
            "s": 1_000_000_000,
            "ms": 1_000_000,
            "us": 1_000,
            "ns": 1,
        }

        for example in range(100):
            unit = rng.choice(list(unit_scales))
            interval_ns = rng.randint(1, 5_000)
            trades = []
            for trade_id in range(rng.randint(1, 60)):
                raw_time = rng.randint(1, 1_000)
                price = rng.randint(1, 100_000) / 100
                quantity = rng.randint(1, 100_000) / 1_000_000
                trades.append(
                    {
                        "id": trade_id,
                        "price": price,
                        "qty": quantity,
                        "quote_qty": price * quantity,
                        "time": raw_time,
                        "is_buyer_maker": "true" if trade_id % 2 else "false",
                    }
                )

            # El resultado no debe depender del orden físico de las filas.
            rng.shuffle(trades)
            with self.subTest(example=example, unit=unit, interval_ns=interval_ns):
                with tempfile.TemporaryDirectory() as temp_dir:
                    input_path = Path(temp_dir) / "trades.csv"
                    with input_path.open("w", newline="", encoding="utf-8") as file:
                        writer = csv.DictWriter(file, fieldnames=CONVERTER.COLUMNS)
                        writer.writeheader()
                        writer.writerows(trades)

                    actual = CONVERTER.build_ohlcv(
                        input_path, interval_ns, unit
                    ).collect().to_dicts()

                scale = unit_scales[unit]
                expected_by_time = {}
                for trade in trades:
                    timestamp_ns = trade["time"] * scale
                    bucket = timestamp_ns // interval_ns * interval_ns
                    expected_by_time.setdefault(bucket, []).append(trade)

                expected_times = sorted(expected_by_time)
                self.assertEqual(
                    [bar["time"] for bar in actual],
                    expected_times,
                    "cada bucket aparece una sola vez y en orden",
                )

                for bar in actual:
                    bucket_trades = sorted(
                        expected_by_time[bar["time"]], key=lambda trade: trade["id"]
                    )
                    prices = [trade["price"] for trade in bucket_trades]
                    expected_volume = round(
                        sum(trade["qty"] for trade in bucket_trades), 8
                    )

                    self.assertEqual(bar["time"] % interval_ns, 0)
                    self.assertEqual(bar["open"], prices[0])
                    self.assertEqual(bar["high"], max(prices))
                    self.assertEqual(bar["low"], min(prices))
                    self.assertEqual(bar["close"], prices[-1])
                    self.assertAlmostEqual(bar["volume"], expected_volume, places=8)
                    self.assertGreaterEqual(bar["high"], max(bar["open"], bar["close"]))
                    self.assertLessEqual(bar["low"], min(bar["open"], bar["close"]))


if __name__ == "__main__":
    unittest.main()
