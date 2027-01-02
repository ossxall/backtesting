# Backtesting engine

The engine reads a UTC 1-minute OHLCV Parquet dataset, rejects missing or
non-consecutive minutes, derives complete UTC-aligned candles for the UI's
supported timeframes, runs configured indicators and a strategy, and atomically
publishes each completed result as a single `replay.bin` file. The engine does
not use SQLite or execute orders.

```sh
bun install
bun run index.ts
bun test
```

The local API server is a separate process from the backtest CLI. Start it from
this directory with `./local.sh server`; it listens on `127.0.0.1:8787` and exposes
`GET /api/strategy-lab/engine/datasets`, which lists `.parquet` files from
`dataset/` and returns metadata from matching `<name>.json` sidecars in a
`metadata` map keyed by dataset name. Each sidecar must contain a matching
`name` and non-empty `symbol`, `granularity`, and `source` strings.

The UI posts its config to `POST /api/strategy-lab/engine/backtests`. The endpoint
validates the dataset against that catalog, validates UUID/timeframe selections,
and resolves each unique published indicator through the Indicators Service.
Set `INDICATORS_SERVICE_URL` to override its default base URL
(`http://127.0.0.1:3003`). Retrieved contract IDs, schema versions, and SHA-256
hashes are checked; no local indicator fallback is used.

Strategy source and published indicator code never run in the HTTP process.
Requests that need code are queued and return `202` with a `jobId` only when the
isolated runner, Docker `runsc` runtime, pinned worker image, and API bearer token
are ready. Otherwise they fail closed with `503`; there is no local execution
fallback. The runner consumes only job IDs from JetStream, launches one
network-disabled, resource-limited worker container, validates its artifact, and
publishes the resulting `replay.bin`. Private job inputs and compact status
records are JSON files under `.jobs/`; completed backtest data lives only in
`replays/<backtest-id>/replay.bin`. The UI polls job status and asks for a bearer
token when needed. See [`infra/strategy-backtests.md`](../../../infra/strategy-backtests.md)
and [`docs/improve.md`](../../../docs/improve.md) for deployment details. A
request with no strategy and no indicators can still run synchronously and
returns a compact result summary.

The engine supports `1m`, `3m`, `5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `6h`,
`8h`, `12h`, `1d`, `3d`, and `1w`. Raw minute bars must be strictly
consecutive. Resampling rejects gaps and processes only complete windows;
partial windows at the dataset boundaries are omitted. Daily windows are
UTC-aligned and weekly candles start Monday at 00:00 UTC.

The CLI reads its configuration from `config.json` in this directory and writes
`replays/<backtest-id>/replay.bin` inside this directory. Set
`BACKTEST_REPLAY_DIRECTORY` to change the replay root. The pending writer batch
target defaults to 1 GiB and can be changed with `BACKTEST_REPLAY_BATCH_BYTES`.
The required `dataset` value is a filename without a path or extension, read
from `dataset/<name>.parquet`.
Only entries explicitly listed in `config.json` are loaded; omitted indicators
and an omitted strategy is not run. Each configured id must match a module
filename and its declared id. Indicator IDs are listed under each timeframe;
their parameters are fixed by their contracts, not overridden by config. For
example, to run RSI on 30-minute and 1-hour candles and select one strategy rule:

```json
{
  "dataset": "binance-futures-BTCUSDT-1m",
  "indicators": {
    "30m": ["rsi"],
    "1h": ["rsi"]
  },
  "strategy": {
    "id": "rsi-30m-confirmed-by-1h",
    "version": "1.0.0"
  }
}
```

The CLI uses the dataset path configured in `index.ts`.

Indicators are loaded directly from `Indicators/<id>.ts` (or `.js`). Each
configured indicator/timeframe gets an isolated execution. New published
contracts use v3: their module exports `createIndicator({ ChartGenerator })`,
which returns a static `outputSchema`, `run`, and `visual`. The engine calls
`run({ bar })` once per final OHLCV bar in chronological order and awaits each
call before sending the next bar. The bar contains only `open`, `high`, `low`,
`close`, `volume`, and `time`; there are no revisions or provisional-bar
events. Once processing finishes, `visual(timeline, series)` is called once
with complete aligned series. Empty timeframes still receive an isolated
factory, produce empty outputs from its schema, and call `visual` once.

Existing v1/v2 contracts keep using the legacy
`run({ ChartGenerator, ohlcvData })` protocol. Contract schema versions are
preserved through publication, execution, and replay; v1/v2 are not
reinterpreted as incremental. When metadata is kept outside an immutable
implementation, it may be provided by `Indicators/<id>.metadata.ts`.

Strategy modules export only `onTimeframeClose`, a non-empty map whose keys are
supported timeframe names. The isolated API source is the declaration itself;
the worker exposes it as a module export. For example:

```ts
const onTimeframeClose = {
  "30m": ({ candle, indicators, timeframes, index, decisionTime }) => {
    const rsi = indicators.get("RSI_FINAL_V1");
    const prior = rsi.previous?.rsi;
    const current = rsi.current?.rsi;
    if (typeof prior === "number" && typeof current === "number" &&
        prior <= 30 && current > 30) return { action: "BUY" };
  },
};
```

The five context fields are supplied to every handler. `candle` and
`indicators` belong to the triggering timeframe; `timeframes` provides the
latest closed snapshots (with `candle: null` before a timeframe's first close);
`index` identifies the base 1m candle; and `decisionTime` is its close time.
Handlers run synchronously in `TIMEFRAMES` order when their own timeframe
closes. Simultaneous closes run each matching handler once and preserve each
decision separately. A handler returns `undefined` for no signal, or exactly
`{ action: "BUY" | "SELL" | "HOLD" }`. These are signals, not orders.

Indicator availability is configured outside strategy source. A handler can
read an indicator only in timeframes where that indicator is selected. Strategy
identity (`id`) and version are supplied separately by the strategies service,
not declared in executable code. Omitting `strategy` disables strategy
evaluation; explicit empty indicator lists remain available to disable
indicators.
Indicator modules calculate their aligned series for the dataset; the engine
supplies the strategy with only the values available at each decision step.
Custom indicators must not use future candles when calculating earlier series
values.

Replay emits one frame for each processed base candle, including frames with no
decisions. Each frame has a `decisions` array, timeframe indicator snapshots,
and the observable state; order/portfolio fields are empty or `null` because
this engine does not simulate orders. Replay metadata includes the dataset hash
and path, processed range, strategy identity/version, engine version, config,
and persistence schema version.

The replay cursor reads the generated binary file:

```ts
import { openReplay } from "../replay/index.ts";

const replay = await openReplay(`replays/${backtestId}/replay.bin`);
const firstFrame = await replay.next();
await replay.close();
```
