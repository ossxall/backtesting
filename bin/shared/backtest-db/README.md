# Backtest DB

Append-only storage for timestamped, opaque backtest records. The on-disk
format, limits, and logical behavior are specified in [spec.md](./spec.md).

```ts
import { createBacktestDb, openBacktestDb } from "@backtesting/backtest-db";

const db = await createBacktestDb("./backtest.bin");
await db.appendBatch([
  { timeNs: 1_700_000_000_000_000_000n, payload: Buffer.from("data") },
]);
await db.close();

const reader = await openBacktestDb("./backtest.bin");
const first = await reader.first();
await reader.close();
```

`createBacktestDb` exclusively creates a new file. `openBacktestDb` opens an
existing file and exposes only committed batches. It repairs an incomplete tail
when no writer is active; a concurrent open leaves the in-progress tail intact
and exposes only the preceding commits. Appends acquire an exclusive sidecar
lock, and a handle whose data file changed since it opened must be reopened
before it can append. Lock files are never reclaimed automatically: after a
writer crash, verify that no writer is running and remove the matching `.lock`
file before appending again. This avoids mistaking another process's newly
acquired lock for an abandoned one.

Both functions return the same API, including `appendBatch`. Multiple readers
see only committed batches present when they open the file.

The `.idx` sidecar is derived from the data file. It is checked against the
confirmed records on open and rebuilt atomically if missing or inconsistent.
The implementation scans and validates the data file on open, so the index
never makes uncommitted or corrupt records visible.

The current Node/Bun file APIs and this implementation require file positions
and in-memory ordinals to fit within JavaScript's safe integer range, even
though the on-disk offsets and ordinals use `u64`.
