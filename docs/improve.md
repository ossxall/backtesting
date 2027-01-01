# Diseño: backtesting incremental desde datasets binarios

## Objetivo

Modificar el engine para leer los datasets `.bin` mediante
`bin/shared/backtest-db`, procesarlos con memoria acotada y persistir el replay
mediante `bin/shared/replay-db`. El engine deja de leer `.parquet`.

La granularidad base debe venir de los metadatos del dataset. Para el dataset
actual es `1ns`: esto define la resolución/unidad temporal de sus timestamps,
pero no implica que haya una fila por cada nanosegundo. Los registros observados
tienen timestamps crecientes e irregulares.

## Flujo propuesto

```text
Solicitud + config
       │
       ▼
Catálogo/manifiesto del dataset .bin
  formato, unidad temporal, hash y rango
       │
       ▼
Runner monta el .bin como solo lectura
       │
       ▼
backtest-db.openTimeseries()
       │
       ▼
readBatches() ──► validar registros y timestamps
       │
       ▼
resamplear a los timeframes solicitados
       │
       ▼
indicadores incrementales ──► estrategia incremental
       │
       ▼
ReplayFrames cronológicos en lotes pequeños
       │
       ▼
worker: ReplayWriter ──► candidato finalizado
       │
       ▼
API confiable: validar/copiar ──► ReplayWriter final
       │
       ▼
finalize/publicación atómica
       │
       ▼
replays/<id>/replay.bin
```

La lectura y escritura deben tener backpressure: el engine espera a que se
procese y escriba cada lote antes de seguir acumulando trabajo. No se debe
conservar el dataset completo, todas las velas ni todas las salidas de
indicadores en memoria.

## Ingesta y modelo temporal

`backtest-db.readBatches()` entrega bloques acotados de registros. Al recorrerlos,
el engine debe validar cada fila: timestamp `bigint`, orden cronológico
estrictamente creciente, OHLCV finitos y reglas de volumen/precio. La validación
de apertura del archivo no sustituye la validación secuencial de todos los
registros.

El dataset actual contiene 28.041.498 registros y ocupa 1.346.019.360 bytes.
Una muestra tiene `open == high == low == close`, compatible con registros de
eventos/precios. Antes de fijar la agregación hay que confirmar si cada fila es
un evento puntual o una vela con un intervalo propio. Para eventos puntuales,
se pueden resamplear timestamps irregulares a intervalos mayores:

- `open`: primer precio del bucket.
- `high`: máximo de los `high`.
- `low`: mínimo de los `low`.
- `close`: último precio del bucket.
- `volume`: suma del volumen.

Los buckets deben ser intervalos definidos, por ejemplo `[inicio, fin)`. Sus
límites y alineación deben expresarse en la unidad del dataset. El cálculo de
buckets y comparaciones se hace con `bigint`; no se convierte un timestamp epoch
en ns a `number` antes de calcular el bucket.

Hay que definir explícitamente:

1. Qué timeframes se permiten para cada dataset y cómo se derivan de su
   granularidad/unidad base.
2. Qué hacer con buckets sin registros: rechazarlos, omitirlos o rellenarlos
   con cierre anterior y volumen cero. No se deben crear datos sintéticos sin
   una decisión explícita.
3. Cómo tratar los buckets incompletos al principio y al final del dataset.
4. En qué instante queda cerrado un bucket y cuándo se permite que la estrategia
   tome una decisión, para evitar lookahead.

Si las filas resultan ser velas y no eventos, la agregación solo es correcta
cuando se conocen sus intervalos y no se solapan de una manera incompatible con
el timeframe de destino.

## Cálculo de indicadores y estrategia

El contrato actual de indicadores recibe todas las velas de un timeframe y
devuelve series completas. Ejecutarlo por bloques independientes cambiaría los
resultados de indicadores con ventanas o estado recursivo.

Para garantizar memoria acotada, se necesita un contrato incremental que
mantenga estado entre bloques, consuma nuevas velas y emita las salidas
disponibles. La estrategia también debe ejecutarse en orden cronológico y
mantener su estado entre bloques.

No se deben reiniciar indicadores o estrategia en cada lote de memoria. Si se
mantiene temporalmente un indicador de contrato por lotes, debe tener un límite
explícito de tamaño de entrada; no se debe presentar ese modo como streaming.

## Presupuesto de memoria y persistencia

El objetivo de 1 GiB debe ser un **límite de trabajo con margen**, no un tamaño de
lote que se espera llenar. El consumo incluye runtime, buffers del lector,
estado de indicadores, estrategia, objetos de frames y serialización. Conviene
medir RSS y heap con datasets representativos y dejar margen para picos.

El `replayBatchBytes` actual solo limita los frames pendientes en el lote de
persistencia; no limita el `BacktestResult` completo que actualmente permanece
en memoria durante el cálculo.

Se recomienda crear un `ReplayWriter` por backtest y añadir frames en lotes
pequeños, limitados por filas y/o bytes serializados. Cada append debe ser
esperado antes de producir indefinidamente más frames. Al completar el backtest,
`finalize()` publica el archivo; ante error se llama a `abort()`.

El writer de `replay-db` escribe incrementalmente a un temporal y publica el
resultado de forma atómica al finalizar. En el worker, el candidato se finaliza
en su directorio de salida, pero todavía no se considera un replay publicado. La
API confiable lo valida y lo copia con su propio writer al destino final; solo
entonces se publica atómicamente. Esto limita RAM, pero no es un mecanismo de
reanudación después de un crash. Si se requiere recuperación, habrá que diseñar
segmentos/checkpoints o soporte explícito de resume.

El replay actual serializa frames como JSON. Si se escribe un frame por cada uno
de los 28 millones de registros, el resultado puede ser mucho mayor que el
dataset. Antes de fijar esa política hay que decidir si el replay necesita un
frame por evento, snapshots solo cuando cambian, o una representación más
compacta; y medir tamaño, tiempo de escritura y coste de lectura.

## Timestamps y formato del replay

El reader de `backtest-db` expone timestamps como `bigint`. En cambio, los tipos
actuales de replay (`ReplayFrame` y `ReplayCandle`) exigen `number`, y JSON no
serializa `bigint`.

Para conservar precisión ns, se debe evolucionar el esquema de replay. Opciones:

- guardar `timeNs` como string decimal; o
- guardar un timestamp de origen exacto en metadatos y un offset entero seguro
  por frame.

No usar `number` para epoch ns ni convertir a ISO si se requiere mantener la
precisión original. La unidad temporal debe quedar declarada en los metadatos y
ser entendida por el lector/UI del replay.

`replay-db` fija actualmente los metadatos al crear el writer, aunque algunos
conteos y el rango procesado solo se conocen al terminar. El diseño debe
resolverlo: omitir valores finales del encabezado, guardarlos en un resumen
final/sidecar, o ampliar el formato para permitir un footer. El ID del backtest
debería derivarse de valores estables conocidos antes de escribir, como hash del
dataset, configuración, versiones del engine y contratos, e identidad/hash de
estrategia.

## Worker, runner y validación confiable

El cambio afecta al flujo completo, no solo a `src/backtest.ts`:

- El catálogo debe descubrir `.bin` y asociar metadatos que declaren formato,
  unidad/granularidad temporal, fuente y hash/rango cuando estén disponibles.
- `runner/index.ts` debe resolver y montar el `.bin` autorizado en modo solo
  lectura.
- `worker.ts` debe abrir el formato binario y emitir un replay candidato, en vez
  de depender de una ruta `.parquet` y devolver series completas en un JSON
  comprimido.
- `server.ts` debe validar el candidato y publicarlo solo después de comprobar
  que coincide con el dataset autorizado, la configuración, los esquemas y las
  reglas de timestamps/decisiones.

El worker sigue siendo un límite de confianza: su salida no debe publicarse
directamente como resultado confiable. La API puede recorrer el replay candidato
con `openReplay()` y copiar frames ya validados a un writer confiable; el proceso
debe ser incremental y publicar el destino solo al completar la validación.

## Implementación por etapas

1. Definir el contrato temporal del dataset: significado de `1ns`, semántica de
   cada fila, timeframes de destino, huecos y bordes parciales.
2. Añadir catálogo/rutas de `.bin` y adaptar el runner para montarlo en solo
   lectura.
3. Implementar lectura incremental, validación y resampling con `bigint`.
4. Hacer incrementales los indicadores y la estrategia, preservando su estado
   entre bloques.
5. Escribir frames al `ReplayWriter` con lotes acotados y actualizar el esquema
   del replay para timestamps exactos.
6. Cambiar el protocolo del worker y validar/publicar el replay candidato desde
   el proceso confiable.
7. Probar equivalencia de resultados con fixtures pequeños y medir memoria,
   duración y tamaño del replay con el dataset de 28 millones de registros.

## Criterios de aceptación

- El engine no lee `.parquet` ni materializa el dataset completo.
- El resultado no depende del tamaño de los lotes de lectura/escritura.
- Indicadores y estrategia preservan estado y orden entre lotes.
- Los timestamps ns no pierden precisión.
- Los huecos y bordes se tratan conforme a una política documentada.
- La memoria se mantiene acotada en pruebas representativas.
- Un replay incompleto o inválido nunca aparece como backtest publicado.
