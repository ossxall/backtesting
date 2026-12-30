# Backtesting gateway

The Nginx gateway is the browser-facing entry point for the local web apps and
their HTTP APIs. It routes requests to the existing host-run services; it does
not replace their internal service-to-service connections.

## Start the gateway

### Development

```sh
docker compose -f docker-compose.infra.yaml --profile development up -d gateway
```

This profile proxies the UI hosts to Vite for HMR. The gateway uses host
networking so it can reach services that currently listen on `127.0.0.1`. It
listens on loopback port `80` (IPv4 and IPv6); no API service ports are
published by the gateway. Port `80` must be available on loopback.

Start the UIs and APIs separately as described in their READMEs. The UIs must
use their configured Vite ports (`5173` and `5174`). Then open:

- Indicator Lab: <http://indicator.localhost>
- Strategy Lab: <http://strategy.localhost>

Names ending in `.localhost` resolve to the local machine in modern browsers.
The Vite dev servers are only the UI/HMR upstreams; browser API requests go
through Nginx.

### Production static files

Build both UIs from the repository root:

```sh
npm --prefix bin/indicator-lab/ui ci
npm --prefix bin/indicator-lab/ui run build-only
npm --prefix bin/strategy-lab/ui ci
npm --prefix bin/strategy-lab/ui run build-only
```

Then start the production profile instead of the development profile:

```sh
docker compose -f docker-compose.infra.yaml --profile production up -d gateway-production
```

This serves the generated `dist` directories directly from Nginx, on loopback
port `80`. The development and production gateway profiles both bind that port;
stop one before starting the other.

## Routes

| Browser path | Upstream |
| --- | --- |
| `indicator.localhost/*` | Indicator Lab Vite (`127.0.0.1:5173`) |
| `strategy.localhost/*` | Strategy Lab Vite (`127.0.0.1:5174`) |
| `/api/agent/*` | Indicator agent (`127.0.0.1:3001`) |
| `/api/user/*` | Indicator user service (`127.0.0.1:3002`) |
| `/api/indicator-lab/indicators/*` | Indicators catalog (`127.0.0.1:3003`) |
| `/api/compile`, `/api/contract` | Indicator compiler (`127.0.0.1:4174`) |
| `/api/strategy-lab/strategies*` | Strategy Lab persistence API (`127.0.0.1:3004`) |
| `/api/strategy-lab/engine/*` | Strategy engine API (`127.0.0.1:8787`) |

Unknown `/api/*` paths return `404` instead of being sent to an arbitrary
backend. Agent event streams have response buffering disabled.

## Notes

- This Compose gateway uses Linux host networking to preserve the current
  loopback-only backend listeners. It is not portable to Docker Desktop as
  written. For a container-network deployment, move the application services
  onto a shared private Compose network and use service-name upstreams.
- Both configurations bind only to loopback, use `.localhost` hostnames, and
  serve HTTP only. The user and catalog APIs do not provide authentication.
  Keep the gateway local; before any external exposure, add TLS and
  authentication/access control, then deliberately configure trusted bind
  addresses and real hostnames.
- Strategy Lab strategy persistence is also single-user and unauthenticated.
  Keep its service on loopback and do not expose this route outside the trusted
  local gateway.
- PostgreSQL, Redis, and NATS are infrastructure protocols, not HTTP APIs.
  Their host-published ports are restricted to loopback.
