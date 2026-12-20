# Backtest engine

El motor no mantiene persistencia local. Master es la fuente de verdad y guarda el estado procesado del engine y snapshots en las posiciones confirmadas.

## Flujo

1. El engine consulta `GET /master/engine-state` al arrancar y restaura el estado confirmado.
2. Consume `master.events` desde el stream `MASTER_EVENTS` con ACK explícito y un mensaje pendiente a la vez.
3. Antes de procesar un evento comprueba en Master que `event_id` sigue pendiente. Los eventos antiguos ya completados se confirman sin reprocesarlos.
4. Procesa o restaura el estado de cursor en memoria y publica `{ event_id, op_seq, engine_state, ... }` en `engine.events` dentro del stream `ENGINE_EVENTS`. Durante un replay reconstruye el estado por páginas y no acumula los outputs históricos en el mensaje.
5. Solo después de que JetStream confirma la publicación, confirma el mensaje de entrada. Master consume el resultado, persiste el nuevo estado y confirma la operación pendiente.

Los mensajes y resultados son idempotentes por `event_id`; `op_seq` permite comprobar que la respuesta corresponde a la transición pendiente. Si el engine se reinicia antes de publicar, JetStream vuelve a entregar el evento. Si se reinicia después, Master conserva el resultado o el evento de salida para completar la operación.

Cada evento `advance` contiene hasta 1000 velas fuente contiguas (el tamaño predeterminado en Master es 1000). El engine procesa indicadores, eventos automáticos de cuenta y órdenes pendientes antes de evaluar la estrategia en cada vela; el snapshot resultante queda en el índice final del batch.

## Estado y retrocesos

El resultado incluye snapshots de `Aggregator`, `Indicators`, `Strategy` y `Executor`. Los objetos se instancian una vez por proceso y se recuperan desde el estado enviado por Master antes de procesar. El engine integrado no genera señales de estrategia por sí solo: cada revisión personalizada define su propia estrategia desde el editor Monaco del workspace.

Master guarda los snapshots por `(backtest_id, cursor_index)`; el índice `null` se almacena como `-1`. Si `prev()` apunta a un índice visitado, el engine restaura ese snapshot en vez de intentar revertir el agregador. Si una base antigua no tiene snapshots, Master crea una operación de replay y ofrece las velas por páginas en `GET /master/candles`.

Las snapshots incluyen `config_hash`; un cambio incompatible de configuración se rechaza en vez de continuar con estado incorrecto.

## Agregador

`Aggregator` contiene un `Timeframe` independiente por duración; cada instancia agrega únicamente sus propias velas (`5m`, `15m` y `1h` por defecto). Cada indicador declara el timeframe al que pertenece, y solo procesa velas de ese timeframe. El editor del workspace permite elegir uno o más timeframes por revisión; la selección se guarda junto al código y se aplica al reiniciar el backtest. Los timeframes se expresan en minutos enteros y deben ser mayores que `1`. Para backtests sin revisión de usuario, `AGGREGATOR_TIMEFRAMES` acepta duraciones en milisegundos separadas por comas, por ejemplo `300000,900000,3600000,86400000`. Los timestamps son milisegundos UTC al inicio de cada vela fuente; los buckets se alinean con Unix epoch y no se sintetizan minutos faltantes. Un bucket se completa cuando empieza el siguiente; el último bucket parcial se vacía al final del dataset.

`indicators.ts` define calculadores con `{ name, timeframe, update }`. El timeframe es un label como `"2m"` o `"1h"` y debe estar seleccionado en la configuración activa del agregador; Monaco sugiere y valida únicamente esos valores. Varios indicadores pueden compartir el mismo timeframe y el mismo nombre puede usarse en timeframes distintos. Por compatibilidad, las revisiones antiguas sin `timeframe` se asignan al timeframe agregado más pequeño. Una única `Strategy` consume las actualizaciones combinadas de todos los timeframes.

Las EMA integradas permanecen en el catálogo y están desactivadas por defecto. El borrador inicial de `indicators.ts` no declara indicadores; el selector de cada gráfico permite añadir EMA 55 o EMA 200 al timeframe correspondiente y escribe la configuración en el mismo archivo. Si una revisión no declara indicadores, el resultado visible contiene solo las velas OHLC.

## Ejecución

`Executor` administra una `Portfolio` con capital inicial de 10 000. No permite mantener una posición long y otra short simultáneamente. Las órdenes nuevas especifican `positionSide` (`long` o `short`), `action` (`open`, `add`, `reduce` o `close`) y `type` (`market`, `limit` o `stop`). El par anterior `side`/`effect` sigue aceptado como formato long-only para revisiones guardadas; las antiguas señales sin `kind: "order"` no se aceptan.

Las órdenes market se ejecutan al cierre de la vela actual; limit y stop se activan desde la vela siguiente. `reduce` requiere `quantity` exacta y `close` cierra toda la posición sin `quantity`; el contrato TypeScript valida ambas reglas antes de aplicar una estrategia. Las salidas son reduce-only y las reducciones parciales cierran tramos FIFO; las salidas pendientes se descartan al quedar flat. Las órdenes que coinciden en una vela se procesan por índice de creación e ID. Los stop-loss por tramo y las liquidaciones de margen se procesan antes de órdenes pendientes y de la estrategia.

Los cortos reciben el precio de venta en efectivo, pero ese efectivo y el margen inicial quedan restringidos como colateral. El patrimonio marca las posiciones long y short al precio actual. Si cae por debajo del margen de mantenimiento, el Executor liquida los cortos al máximo intravela (o al precio de apertura si el déficit ya existe al abrir). No se modelan comisiones, slippage ni costes de préstamo.

`Strategy.update(values, context)` recibe el contexto de la vela, el símbolo, una copia de solo lectura del resumen de cartera y los fills recientes procesados antes de esa evaluación. El segundo argumento es opcional para mantener compatibilidad con estrategias que solo reciben indicadores.

El pyramiding se configura desde `createStrategy()`:

```ts
execution: {
  pyramiding: {
    enabled: true,
    maxEntries: 4,
    entryCashFraction: 0.25,
    entryNotionalFraction: 0.25,
  },
  margin: {
    initialMarginFraction: 0.5,
    maintenanceMarginFraction: 0.25,
  },
}
```

Está desactivado por defecto. `entryCashFraction` asigna una fracción del capital inicial a cada entrada long y se limita al efectivo disponible. `entryNotionalFraction` define el nocional de cada entrada short como fracción del capital inicial. El margen inicial por defecto es 50% y el de mantenimiento 25%; el segundo debe ser menor que el primero. `maxEntries` cuenta tramos abiertos y órdenes de entrada pendientes por dirección. Portfolio guarda lotes, colateral, saldo y PnL dentro del snapshot del executor; los snapshots v1 y v2 se migran al formato actual al restaurarse. Cada fill incluye dirección, acción, efectivo disponible, colateral, equity y PnL en `execution_intents`.

## Estructura

- `src/consumer/`: conexión JetStream, ACKs y reintentos.
- `src/aggregator/`: OHLCV y snapshots del agregador.
- `src/indicators/`, `src/strategy/`, `src/portfolio/` y `src/executor/`: indicadores, contratos de estrategia, contabilidad de cartera y ejecución.
- `src/events/`: validación de los eventos publicados por Master.
- `src/state/`: formato versionado de `engine_state`.
- `src/pipeline/on-event.ts`: coordina agregador, indicadores, estrategia y executor.

## Configuración

- Bun `>=1.3.14` (versión fijada en `package.json`).
- `NATS_URL`, por defecto `nats://127.0.0.1:4222`.
- `MASTER_URL`, por defecto `http://127.0.0.1:3000`.
- `NATS_DURABLE`, opcional; por defecto `backtest-engine-v1`.
- `AGGREGATOR_TIMEFRAMES`, en milisegundos y por defecto `300000,900000,3600000`.
- `WORKSPACE_HOST` y `WORKSPACE_PORT`, por defecto `127.0.0.1:3101`, para la API de edición interna. En despliegues con proxy en otro contenedor, enlázalo a la interfaz de la red privada.
- `BACKTEST_WORKSPACE_DIR`, opcional; por defecto `engine/workspace`. Debe estar en almacenamiento persistente del sandbox.

El Engine no usa SQLite ni Redis: solo mantiene estado en memoria; los reinicios recuperan desde Master.

La API del workspace guarda borradores fuera de `src/`, valida los módulos de indicadores y estrategia, y persiste la configuración del agregador. Código y timeframes forman parte de la revisión SHA-256 inmutable. El consumer carga tanto la revisión como sus timeframes al procesar el evento de reset; los cambios nunca modifican módulos del engine en ejecución ni los archivos de la UI. Mantén el puerto `WORKSPACE_PORT` accesible solo desde el proxy privado del sandbox.

## Worker de validación aislado

`Dockerfile.user-code-validator` construye la imagen de ejecución. El Engine se
comunica por un socket Unix con `sandbox-launcher.ts`, que debe correr como
proceso privilegiado del host (fuera de Engine y del contenedor gVisor). El
launcher ejecuta la imagen fija con Docker; en modo preview acepta únicamente un
directorio temporal bajo `validation/`, además del hash efímero. **No montes
`/var/run/docker.sock` dentro del Engine.**

```sh
# Desde la raíz del repositorio. Usa SUDO_USER como usuario de Engine;
# ENGINE_USER se puede definir explícitamente para systemd.
sudo -E env \
  ENGINE_USER=backtest \
  BACKTEST_WORKSPACE_DIR="/ruta/persistente/al/workspace" \
  NATS_URL="nats://127.0.0.1:4222" \
  MASTER_URL="http://127.0.0.1:3000" \
  bin/engine/run-engine.sh
```

`run-engine.sh` construye la imagen si falta o si cambian las fuentes que
contiene, inicia el launcher y ejecuta Engine como usuario no root. Requiere
root, Docker con el runtime `runsc`
configurado y Bun instalado para el usuario de Engine. Master y NATS deben
estar activos por separado. El launcher acepta una ejecución a la vez; cada
ejecución usa red deshabilitada, filesystem raíz de solo lectura, sin
capabilities y límites de memoria, CPU, procesos y tiempo. La validación monta
las revisiones en solo lectura. El preview monta solo su workspace temporal,
también en solo lectura.

El worker devuelve una línea marcada con
`@@BACKTEST_VALIDATOR_RESULT@@`; el código del usuario puede emitir otros logs.
El control de acceso depende de los permisos y el grupo del socket Unix:
concédelo solo al proceso Engine. El UID/GID del worker debe poder leer los
archivos de revisión.

Los logs de stdout/stderr del worker se reenvían con el prefijo
`[validator <revision> stdout|stderr]`. Se ven en la terminal de
`run-engine.sh` o, si se ejecuta con systemd, en `journalctl -u <unidad> -f`.
El contenedor usa `--rm`, así que no quedan disponibles mediante `docker logs`
después de terminar.

La validación de Apply y el preview del chat ejecutan el código en este
contenedor aislado. El preview recibe las velas OHLCV por timeframe que ya usa
el layout de charts, reproduce los indicadores hasta el cursor actual y devuelve
solo los últimos puntos y marcadores para dibujarlos con `open-charts`; no guarda
ni activa la propuesta. El procesamiento interactivo y los runners todavía
cargan módulos dentro de sus propios procesos; falta migrar esas rutas antes de
considerar aislada toda la ejecución del backtest.

## Desarrollo y ejecución

Desde `bin/engine`, con Master y NATS ya iniciados:

```sh
bun install --frozen-lockfile
sudo -E ./run-engine.sh
```

El script combinado inicia tanto el launcher aislado como Engine; al cerrarse,
detiene ambos procesos.
`bun run start` ejecuta directamente `src/index.ts`; no requiere compilar antes.
Para verificar cambios, usa `bun run typecheck` y `bun run test`. Las pruebas
se limitan a `src/` para no ejecutar artefactos antiguos que pudieran quedar en
`dist/`.
