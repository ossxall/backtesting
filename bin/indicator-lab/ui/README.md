# ui

This template should help get you started developing with Vue 3 in Vite.

## Recommended IDE Setup

[VS Code](https://code.visualstudio.com/) + [Vue (Official)](https://marketplace.visualstudio.com/items?itemName=Vue.volar) (and disable Vetur).

## Recommended Browser Setup

- Chromium-based browsers (Chrome, Edge, Brave, etc.):
  - [Vue.js devtools](https://chromewebstore.google.com/detail/vuejs-devtools/nhdogjmejiglipccpnnnanhbledajbpd)
  - [Turn on Custom Object Formatter in Chrome DevTools](http://bit.ly/object-formatters)
- Firefox:
  - [Vue.js devtools](https://addons.mozilla.org/en-US/firefox/addon/vue-js-devtools/)
  - [Turn on Custom Object Formatter in Firefox DevTools](https://fxdx.dev/firefox-devtools-custom-object-formatters/)

## Type Support for `.vue` Imports in TS

TypeScript cannot handle type information for `.vue` imports by default, so we replace the `tsc` CLI with `vue-tsc` for type checking. In editors, we need [Volar](https://marketplace.visualstudio.com/items?itemName=Vue.volar) to make the TypeScript language service aware of `.vue` types.

## Customize configuration

See [Vite Configuration Reference](https://vite.dev/config/).

## Project Setup

```sh
npm install
```

### Run the compiler and UI

Start the compiler server in one terminal:

```sh
npm --prefix ../../shared/open-charts install
npm --prefix compiler install
npm --prefix compiler start
```

Then start the UI in another terminal:

```sh
npm --prefix ui install
npm --prefix ui run dev
```

The compiler serves the complete contract source in `compiler/index.ts`. New
contracts export `createIndicator({ ChartGenerator })`, which creates fresh
state and returns a static `outputSchema`, `run`, and `visual`. The compiler
passes one final OHLCV bar to `run({ bar })` at a time in chronological order;
the bar contains only `open`, `high`, `low`, `close`, `volume`, and `time`.
There are no revisions, provisional-bar events, or `index` field in this
protocol. Each run emits exactly one finite number or permitted `null` for
every declared output. After all bars, the compiler calls `visual(timeline,
series)` once with complete aligned series. Empty input creates empty outputs
from the static schema and still calls `visual` once.

The aggregate result uses `schemaVersion: 3`, top-level `outputSchema`, named
`outputs`, and `visual`. Each descriptor declares `kind: "series"`,
`valueType: "number"`, and an explicit `nullable` boolean. Output keys must
match `^[A-Za-z][A-Za-z0-9_]*$`; calculation outputs remain separate from
visual series and primitive IDs. New compilation and publication accept only
v3 factory contracts. Previously published v1/v2 contracts remain available to
the backtest runtime for compatibility, but are not accepted by this compiler.
A bare `ChartDocument` is rejected. The editor retains the complete result and
passes only `result.visual` to the chart preview.

The agent writes unified contracts to
`sessions/<session_id>/indicator/contract.ts` and validates them through the
compiler's stdin entry point.

Run the compiler tests with:

```sh
npm --prefix compiler test
```

### Compile and Hot-Reload for Development

Start the Nginx gateway from the repository root:

```sh
docker compose -f docker-compose.infra.yaml --profile development up -d gateway
```

Then run the UI and open <http://indicator.localhost>. Browser API requests are
routed by Nginx; Vite serves the UI and HMR only. See
[`bin/gateway`](../../gateway/README.md) for the complete route table.

```sh
npm run dev
```

### Type-Check, Compile and Minify for Production

```sh
npm run build
```
