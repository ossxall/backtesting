# Backtest: `/master`, `/engine` y `/runner`

`/master` usa Redis como fuente persistente del cursor, el outbox, la idempotencia, los snapshots, los resultados y el progreso de Finish y replay. `/engine` procesa eventos interactivos en memoria y recupera su estado por HTTP desde Master al arrancar. Finish y el recálculo acotado del cursor usan workers separados que leen el Parquet directamente y reutilizan el runtime de Engine.

Inicia la infraestructura local con `docker compose -f bin/backtest/docker-compose.infra.yaml up -d redis nats`. Redis conserva los datos en el volumen `redis_data` y sincroniza el AOF en cada escritura. Master usa `REDIS_URL` (por defecto `redis://127.0.0.1:6379/`) y `BACKTEST_REDIS_PREFIX` (por defecto `backtest:master`); asigna un prefijo distinto a cada sandbox/tenant. El estado que estuviera en SQLite no se importa automáticamente.

Las pruebas de Master también necesitan Redis disponible; puedes cambiar su destino con `TEST_REDIS_URL`.

La arquitectura del editor, las revisiones de código y el aislamiento por sandbox se describe en [`ARCH.md`](./ARCH.md).

## Flujo de cursor

1. `POST /master/next` o `POST /master/prev` calcula el cursor objetivo. Ambos requieren un JSON con `idempotency_key` como UUID; las rutas GET de navegación ya no están habilitadas. El cliente debe reutilizar la misma clave al reintentar esa acción. En una transacción Redis, Master guarda la clave, el evento pendiente en `cursor_event_outbox` y el cursor objetivo.
2. El publicador envía el evento por JetStream en `master.events`. La fila permanece en el outbox hasta que Master recibe el resultado del motor.
3. El engine consume `MASTER_EVENTS`, comprueba `event_id` con `GET /master/engine-state`, procesa el evento y publica `engine_state` en `engine.events`.
4. Master consume `ENGINE_EVENTS`. En una transacción Redis guarda el estado actual y un snapshot por cursor, registra el evento procesado y elimina la operación pendiente.
5. `prev()` y `next()` responden con el cursor solo después de que Master confirme el resultado. Mientras haya una operación pendiente no se inicia otra.

Las dos publicaciones usan `event_id` como identificador idempotente y `op_seq` para correlación. Los ACK se envían después de que el mensaje siguiente ya quedó guardado de forma durable en JetStream o en Redis, respectivamente.

Un evento interactivo `advance` lleva velas contiguas en `candles`; `/master/next` usa el tamaño configurable de reproducción (1 por defecto, ajustable entre 1 y 1000 desde el slider). **Finish ya no usa playback ni eventos de Engine**: Master encola un trabajo idempotente y Runner procesa desde la siguiente vela confirmada hasta el final. Runner procesa las velas en orden en bloques de 5000; Master confirma estado, indicadores, señales y cursor de forma atómica en cada bloque.

La velocidad de reproducción controla el intervalo objetivo entre iteraciones de Play (un avance de batch): empieza en 1% (el mínimo, 1 segundo por iteración) y en velocidad nativa no añade pausa. Cambiar el tamaño del batch cambia cuántas velas procesa cada iteración, no ese intervalo. Master descuenta de la pausa objetivo el tiempo consumido por el engine.

Como el resultado confirma los indicadores y señales de todo el batch, el servidor NATS debe permitir mensajes de hasta 64 MiB (`max_payload`, definido en [`nats-server.conf`](./nats-server.conf)). El Engine rechaza de forma explícita resultados que superen este límite.

Si Master no puede validar un resultado del engine tras cinco entregas, registra el fallo, confirma ese mensaje y revierte el cursor a la última posición confirmada. La petición original devuelve el error también en los reintentos con la misma clave.

## Snapshots y recuperación

Los snapshots guardados por Master contienen el estado recuperable de `Aggregator`, `Indicator`, `Strategy` y `Executor`. El engine conserva una instancia de cada clase y usa `applyOldState()` para restaurarlas. `prev()` carga el snapshot del índice objetivo; al confirmarse el retroceso, Master elimina atómicamente los resultados derivados y snapshots posteriores al cursor. Si se avanza de nuevo, se recalculan desde ese estado y se reemplazan por índice, sin conservar fills futuros ni duplicarlos.

Al iniciar, el engine consulta `GET /master/engine-state`. Si Master conserva un cursor previo a esta versión y aún no hay snapshot, genera una operación de replay; el engine lee las velas en páginas desde `GET /master/candles` y publica el estado reconstruido.

## Rutas principales

- `POST /master/create-backtest`: activa un backtest y espera el estado inicial del engine. Requiere `{"symbol":"BTCUSDT","idempotency_key":"<UUID>"}`; reutilizar la clave devuelve el resultado original aunque el cliente haya recibido un timeout.
- `GET /master/datasets`: devuelve los símbolos disponibles que tienen un archivo `<SYMBOL>-1m.parquet` en el directorio de datasets configurado.
- `POST /master/finish`: encola Finish desde el cursor actual. Requiere `{"idempotency_key":"<UUID>"}`.
- `POST /master/finish/cancel`: cancela el trabajo activo con `{"finish_id":"<UUID>"}`. Se conserva el último cursor confirmado.
- `POST /master/replay-to`: encola el recálculo hasta `target_index`; requiere `{"target_index":12345,"idempotency_key":"<UUID>"}`. Consulta el estado con `GET /master/replay-to/{replay_id}` y cancélalo con `POST /master/replay-to/{replay_id}/cancel`.
- `POST /master/next` y `POST /master/prev`: cambian el cursor y esperan el resultado procesado; requieren un body como `{"idempotency_key":"<UUID>"}`. Un reintento con la misma clave devuelve la respuesta original, incluso si el cursor avanzó después.
- `POST /master/playback/batch-size`: establece el tamaño del batch con `{"batch_size":1000}` (entre 1 y 100000; la UI normal limita el slider a 1000).
- `GET /master/status`: devuelve la vista del cursor.
- `GET /master/ws`: WebSocket de solo lectura; envía el estado actual (incluido `finish_progress`) y luego las actualizaciones confirmadas. No acepta comandos del cliente ni altera el playback.
- `GET /master/engine-state`: estado confirmado del engine y operación pendiente, usado en recuperación.
- `GET /master/candles?backtest_id=...&from=...&limit=...`: página de velas para replay.
- `GET /master/chart-bars?backtest_id=...&from=...&limit=...`: barras agregadas (timeframes superiores a `1m`) para los gráficos. El rango usa índices de velas fuente, con un máximo de 5000 por petición; Master agrega incrementalmente y cachea por backtest, dataset, revisión y timeframes.
- `GET /master/indicator-values?backtest_id=...&from=...&limit=...`: valores calculados para graficar.
- `GET /master/strategy-signals?backtest_id=...&from=...&limit=...`: señales calculadas por la estrategia.
- `GET /master/execution-intents?backtest_id=...&from=...&limit=...`: fills confirmados de compra/venta para el reporte del backtest.

El API privado del Runner separa los trabajos en `/runner/job` y `/runner/replay-job`; cada worker confirma sus propios bloques y no compite por la cola del otro.

El agregador contiene un `Timeframe` por duración; cada instancia procesa únicamente sus propias velas (`5m`, `15m` y `1h` por defecto). Los intervalos numéricos se expresan en milisegundos; `AGGREGATOR_TIMEFRAMES` permite cambiarlos con valores separados por comas (por ejemplo, `300000,900000,3600000`). Cada snapshot incluye un hash de configuración para detectar incompatibilidades.

## Series compartidas y UI

Las series viven en `engine/src/indicators/series`. Cada archivo mantiene junto su cálculo OHLCV y su renderizado; `series/registry.ts` es el catálogo que consume tanto `Indicators` como la UI. La UI crea las series desde ese catálogo y agrega las velas con el mismo `CandleAggregator`, por lo que navegar el cursor no introduce otra implementación de los indicadores.

La UI consulta el estado de Master y carga las velas en páginas. Se suscribe a `/master/ws` para recibir actualizaciones confirmadas en tiempo real; la creación y navegación siguen siendo peticiones HTTP. Si no hay un backtest activo, muestra una pantalla de preparación para elegir un símbolo y configurar la reproducción antes de confirmar «Iniciar backtest». Por defecto selecciona el dataset `BTCUSDT` de `1m` y empieza mostrando solo OHLC. Cada gráfico tiene un selector de indicadores; elegir una EMA la añade a `indicators.ts`, la aplica automáticamente y recalcula hasta la vela actual para conservar la posición y mostrarla en el chart. Al volver, restaura automáticamente el backtest que conserve Master.

Los indicadores personalizados pueden declarar metadatos visuales serializables: `line`, `step`, `dots`, `bars` o `area`, además de color, grosor, capa y color de etiqueta. Las barras admiten `baseValue` y `negativeColor`; las áreas se rellenan hasta `baseValue` o entre series del mismo timeframe y panel mediante `fillBetween`, con `fillOpacity` configurable. Engine expone ese manifiesto por revisión; la UI aplica estilos a los valores persistidos sin ejecutar código de renderizado del usuario.

## Editor de código del usuario

El usuario solo ve la UI. Monaco edita dos módulos permitidos, guardados como borradores en el directorio privado del sandbox:

- `indicators.ts`: exporta `createIndicators(): BacktestIndicatorCalculator[]`.
- `strategy.ts`: exporta `createStrategy(): BacktestStrategy`.

El borrador inicial de `indicators.ts` no declara indicadores. El preset
Example usa RSI 14 en 30m, toma de ganancias del 1%, stop-loss long del 1% y
pyramiding de hasta cuatro entradas; puede adaptarse para enviar órdenes short.

El contrato TypeScript completo se incluye como tipos globales en Monaco y se valida en el servidor antes de aplicar. Cada indicador declara un único timeframe configurado (`timeframe: "2m"`); varios indicadores pueden pertenecer al mismo timeframe. Una sola estrategia consume las actualizaciones de todos los timeframes y recibe contexto de cartera, vela y fills previos. Las órdenes nuevas indican dirección (`positionSide`) y acción (`action`); `reduce` requiere una cantidad exacta y `close` cierra la posición completa sin `quantity`. Se conserva compatibilidad con el formato long-only anterior. Los cortos reservan colateral y pueden liquidarse al incumplir el margen de mantenimiento. Los módulos deben ser autocontenidos; no se aceptan imports ni re-exports. Las EMA integradas permanecen en el catálogo, pero están desactivadas por defecto: una ejecución nueva muestra solo OHLC. La revisión activa solo ejecuta los indicadores que declara el usuario; su estrategia reemplaza la estrategia integrada. Los estados de indicadores y estrategia deben poder serializarse como JSON para permitir snapshots/restauración.

El flujo es **Guardar → Validar → Aplicar y reiniciar**. Aplicar calcula un SHA-256 del código, guarda una revisión inmutable en `BACKTEST_WORKSPACE_DIR/revisions/<hash>` y activa un nuevo `backtest_id` desde el principio del mismo dataset. El hash viaja en el evento y el snapshot del engine. Los resultados de indicadores y señales se guardan por backtest para que la UI los consulte y dibuje sin ejecutar código del usuario en el navegador.

Al pedir a `/agent` un indicador, el agente valida cada candidato contra el
Engine antes de mostrarlo. Si falla, usa los diagnósticos para corregirlo y
reintenta dentro del tiempo límite de la operación. La validación no guarda ni
activa el código. Antes de Apply, el chat calcula la propuesta en el sandbox
aislado del Engine usando las mismas velas por timeframe que alimentan los
charts; muestra solo los timeframes afectados y sus últimos datos con
`open-charts`. El preview no guarda ni activa el código. Al aprobar con Apply,
la UI guarda la revisión y la activa; Undo reactiva en Master la revisión
anterior y restaura el borrador del editor cuando no hubo cambios posteriores.

El Engine sirve la API del editor en el puerto `WORKSPACE_PORT` (por defecto `3101`):

- `GET /workspace/files`
- `PUT /workspace/files/indicators` y `PUT /workspace/files/strategy`
- `POST /workspace/validate` (acepta opcionalmente `indicators` para validar un candidato sin guardarlo)
- `POST /workspace/preview` (calcula indicadores candidatos con las velas del UI, sin guardar ni activar)
- `POST /workspace/apply`
- `GET /workspace/revisions/<revision_id>/visuals`: manifiesto de estilos visuales declarativos de la revisión activa.

Master expone `POST /master/undo` para reactivar una revisión anterior. La
petición incluye el backtest y la revisión activos esperados, la revisión
destino y una clave de idempotencia; Master rechaza el undo si el estado activo
cambió.

En desarrollo, Vite proxya `/workspace/*` a `WORKSPACE_URL` (por defecto `http://127.0.0.1:3101`). En producción, el proxy del mismo origen de la UI debe enviar `/workspace/*` al Engine y **no exponer directamente el puerto de control**. Cada sandbox debe tener su propio `BACKTEST_WORKSPACE_DIR` persistente; no se debe compartirlo entre usuarios. El Engine y Master también deben pertenecer al mismo sandbox/tenant.

## Finish Runner y Cursor Replay Runner

Ambos workers son procesos de sondeo independientes y no exponen puertos HTTP. Reciben trabajos de las rutas privadas de Master, leen el dataset compartido en modo lectura y confirman cada bloque a Master. Master es la única autoridad que actualiza Redis y el cursor. Si un proceso se reinicia, el trabajo continúa desde el último bloque confirmado.

Finish procesa desde el cursor actual hasta el final del dataset. Cursor Replay procesa desde el cursor confirmado hasta un índice objetivo exacto; se usa al aplicar un indicador para recalcular la ejecución sin avanzar más allá de la posición anterior. Cada worker consume únicamente su propia cola. Master impide navegación, Finish o cambio de backtest mientras Cursor Replay está activo.

En despliegues con contenedores, monta el dataset en solo lectura y comparte el workspace persistente de Engine con Runner:

```sh
export BACKTEST_DATASET_DIR="/ruta/absoluta/al/dataset"
export BACKTEST_WORKSPACE_DIR="/ruta/persistente/al/workspace"
```

Ejemplo de arranque:

```sh
# Terminal 1
cd bin/backtest/master
export BACKTEST_DATASET_DIR="/ruta/absoluta/al/dataset"
export BACKTEST_WORKSPACE_DIR="/ruta/persistente/al/workspace"
cargo run

# Terminal 2
cd bin/backtest/runner
bun install --frozen-lockfile
export BACKTEST_DATASET_DIR="/ruta/absoluta/al/dataset"
export BACKTEST_WORKSPACE_DIR="/ruta/persistente/al/workspace"
MASTER_RUNNER_URL=http://127.0.0.1:3001 bun run start

# Terminal 3: worker aislado de recálculo hasta cursor
cd bin/backtest/runner
export BACKTEST_DATASET_DIR="/ruta/absoluta/al/dataset"
export BACKTEST_WORKSPACE_DIR="/ruta/persistente/al/workspace"
MASTER_REPLAY_RUNNER_URL=http://127.0.0.1:3001 bun run start:replay
```

`BACKTEST_DATASET_DIR` apunta al mismo directorio que usa Master (por defecto `master/src/dataset`). Cada sandbox debe tener su propio dataset/workspace montados y namespace Redis.
Runner usa un listener privado independiente de Master en `127.0.0.1:3001`; no requiere token. Si está en otro contenedor, enlaza ese listener solo a la red privada (`MASTER_RUNNER_HOST=0.0.0.0` y `MASTER_RUNNER_PORT=3001`) y configura `MASTER_RUNNER_URL` con el nombre privado de Master. No publiques el puerto 3001 ni las rutas `/runner/*` en el proxy web.

Ejecuta como máximo una instancia de cada worker por sandbox. Cada worker procesa sus trabajos en secuencia para preservar la semántica de indicadores y estrategias stateful; Master evita que Finish y Cursor Replay operen simultáneamente sobre el mismo backtest. La aceleración viene de leer el Parquet directamente, evitar el recorrido de playback/NATS y persistir resultados en bloques acotados; no paraleliza velas dependientes entre sí.

Con Master y NATS activos, inicia el Engine:

```sh
cd bin/backtest/engine
bun install --frozen-lockfile
bun run dev
```

En otra terminal, inicia la UI:

```sh
cd bin/backtest/ui
npm run dev
```

Vite proxya `/master/*` (incluido el upgrade WebSocket) a `http://127.0.0.1:3000`; se puede cambiar el destino con `MASTER_URL`. El proxy de producción debe conservar el upgrade WebSocket para `/master/ws`.
