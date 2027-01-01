# Especificación: librería TypeScript para series temporales binarias

## 1. Objetivo

Definir una librería pequeña para escribir y leer series OHLCV desde archivos
`.bin` sin cargar el dataset completo en memoria. Debe permitir lectura
secuencial por bloques y acceso por índice o timestamp, incluyendo timestamps
con resolución de un nanosegundo.

La librería se usará posteriormente desde `/engine`. Esta especificación cubre
solo la librería y su formato; no define la adaptación del pipeline del engine.

## 2. Alcance

- Un archivo contiene una serie temporal OHLCV.
- Cada registro tiene `time`, `open`, `high`, `low`, `close` y `volume`.
- `time` es nanosegundos desde Unix epoch, representado como `bigint`.
- Los timestamps pueden tener cualquier separación positiva: 1 ns, segundos,
  días o intervalos irregulares. No se infiere ni se normaliza la unidad.
- El lector mantiene memoria acotada mediante bloques y una caché pequeña.
- El escritor acepta iterables, incluida una fuente asíncrona, y no acumula
  todos los registros antes de escribir.

No se admiten trades individuales, varias series por archivo ni operaciones de
actualización de registros existentes.

## 3. API propuesta

```ts
export interface TimeSeriesRow {
  time: bigint;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TimeSeriesBatch {
  startIndex: number;
  time: BigInt64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
}

export interface WriteTimeseriesOptions {
  overwrite?: boolean;
  indexStride?: number;
  batchRows?: number;
}

export interface OpenTimeseriesOptions {
  /** Cantidad de bloques de datos decodificados que conserva la caché LRU. */
  cacheBlocks?: number;
}

export interface ReadBatchesOptions {
  /** Límite inferior temporal inclusivo. */
  fromTime?: bigint;
  /** Límite superior temporal exclusivo. */
  toTime?: bigint;
  /** Límite inferior de índice inclusivo. */
  startIndex?: number;
  /** Límite superior de índice exclusivo. */
  endIndex?: number;
  /** Máximo de filas por lote. */
  batchRows?: number;
}

export interface TimeSeriesMetadata {
  formatVersion: number;
  recordCount: number;
  firstTime: bigint;
  lastTime: bigint;
  fileSizeBytes: number;
  indexStride: number;
  indexCount: number;
}

export function writeTimeseries(
  path: string,
  rows: Iterable<TimeSeriesRow> | AsyncIterable<TimeSeriesRow>,
  options?: WriteTimeseriesOptions,
): Promise<TimeSeriesMetadata>;

export function openTimeseries(
  path: string,
  options?: OpenTimeseriesOptions,
): Promise<TimeSeriesReader>;

export interface TimeSeriesReader {
  readonly length: number;
  readonly metadata: TimeSeriesMetadata;

  readAt(index: number): Promise<TimeSeriesRow | undefined>;
  readRange(start: number, count: number): Promise<TimeSeriesBatch>;
  lowerBoundTime(timeNs: bigint): Promise<number>;
  readBatches(options?: ReadBatchesOptions): AsyncIterable<TimeSeriesBatch>;
  close(): Promise<void>;
}
```

`lowerBoundTime(t)` devuelve el índice del primer registro cuyo timestamp es
mayor o igual que `t`; devuelve `length` si no existe. `readBatches` acepta un
rango opcional `[fromTime, toTime)` o `[startIndex, endIndex)`, con límite final
exclusivo. La lectura por lotes y rangos no debe crear objetos por vela: devuelve
columnas tipadas. `readAt` es la operación conveniente para accesos puntuales.

`TimeSeriesMetadata` informa la versión de formato, cantidad de registros,
primer y último timestamp, tamaño del archivo en bytes, stride y cantidad de
entradas del índice. `recordCount`, `fileSizeBytes` e `indexCount` se exponen
como `number` y deben ser enteros seguros; si no pueden representarse así, el
lector rechaza el archivo y el escritor rechaza la operación. `firstTime` y
`lastTime` son `bigint`. En un archivo válido no vacío, ambos timestamps están
definidos.

Los límites temporales y los límites por índice son mutuamente excluyentes. Si
se omite un límite, el rango comienza en el primer registro o termina en el
final del archivo, según corresponda. Omitir ambos tipos de límite recorre todo
el archivo. `batchRows` debe ser un entero positivo seguro; su valor por defecto
es `65_536`.

El lector usa bloques de caché de `65_536` registros y un máximo configurable de
bloques residentes: `cacheBlocks` debe ser un entero entre `0` y `16`, inclusive,
y por defecto es `2`. El valor `0` desactiva la caché. El límite máximo reserva
como máximo 48 MiB para los datos de los bloques cacheados, sin contar el
overhead de objetos del runtime.

## 4. Precisión y representación de datos

- Los timestamps se almacenan como entero little-endian con signo de 64 bits
  (`int64` nanosegundos) y se exponen como `bigint`.
- La API de escritura exige `bigint` para `time`; no acepta `number`, para evitar
  que un timestamp haya perdido precisión antes de llegar a la librería.
- Al importar texto, el adaptador debe convertir directamente, por ejemplo,
  `BigInt("1793491200016000000")`. No debe pasar primero por `Number`, `parseInt`
  ni `Date`.
- El rango de `int64` nanosegundos desde Unix epoch es aproximadamente
  1677–2262. El escritor rechaza valores fuera de ese rango.
- Los cinco valores OHLCV se almacenan como `float64` little-endian y deben ser
  finitos. `volume` no puede ser negativo. Además, `low <= open`, `low <= close`,
  `high >= open`, `high >= close` y `low <= high`.
- `float64` no garantiza representación decimal exacta. La precisión decimal
  exacta de precios y cantidades queda fuera de v1; si se requiere, se diseñará
  una versión con enteros escalados y escalas explícitas.
- Al serializar a JSON, los timestamps `bigint` deben convertirse a strings
  decimales en la capa de serialización. El formato binario no usa strings.

## 5. Formato binario v1

Todos los enteros y flotantes son little-endian. El archivo se compone de un
header fijo, registros contiguos y un índice disperso al final.

### 5.1 Header (64 bytes)

| Offset | Tamaño | Tipo | Significado |
|---:|---:|---|---|
| 0 | 4 | bytes | Magic ASCII `BTSD` |
| 4 | 2 | `u16` | Versión del formato: `1` |
| 6 | 2 | `u16` | Tamaño del header: `64` |
| 8 | 4 | `u32` | ID de esquema: `1` (OHLCV) |
| 12 | 4 | `u32` | Flags; reservado en v1, debe ser `0` |
| 16 | 8 | `u64` | Cantidad de registros |
| 24 | 8 | `u64` | Offset de datos; en v1 es `64` |
| 32 | 8 | `u64` | Offset del índice |
| 40 | 8 | `u64` | Cantidad de entradas del índice |
| 48 | 4 | `u32` | Stride del índice, en registros |
| 52 | 4 | `u32` | Tamaño del registro; en v1 es `48` |
| 56 | 8 | `u64` | Reservado; debe ser `0` |

### 5.2 Registro OHLCV (48 bytes)

| Offset relativo | Tamaño | Tipo | Campo |
|---:|---:|---|---|
| 0 | 8 | `i64` | `time`, nanosegundos desde Unix epoch |
| 8 | 8 | `f64` | `open` |
| 16 | 8 | `f64` | `high` |
| 24 | 8 | `f64` | `low` |
| 32 | 8 | `f64` | `close` |
| 40 | 8 | `f64` | `volume` |

El índice de fila no se guarda en cada registro: es su posición dentro de la
sección de datos. Para la fila `i`, el offset es `dataOffset + i * 48`.

### 5.3 Índice temporal disperso

Cada entrada ocupa 16 bytes:

| Offset relativo | Tamaño | Tipo | Significado |
|---:|---:|---|---|
| 0 | 8 | `i64` | Timestamp del registro checkpoint |
| 8 | 8 | `u64` | Índice de fila del checkpoint |

Se escribe una entrada para las filas `0`, `indexStride`, `2 * indexStride`, etc.
El stride por defecto es `16_384` registros y debe ser un entero positivo que
quepa en `u32`. La cantidad de entradas es
`ceil(recordCount / indexStride)`. `indexOffset` debe ser igual a
`dataOffset + recordCount * 48`.

Al abrir, el lector carga y valida el header y el índice, pero no lee los
registros de datos para verificar cada checkpoint. `lowerBoundTime` busca el
checkpoint adecuado y lee desde allí un bloque contiguo hasta encontrar el
primer timestamp que cumple la condición; no debe hacer una lectura de disco por
registro. Con el stride predeterminado, el bloque máximo de búsqueda cubre unos
0,75 MiB de registros, y el índice de un archivo de 300 GB ocupa unos 6 MiB.

### 5.4 Tamaño y validación del archivo

El tamaño debe ser exactamente:

```text
64 + recordCount * 48 + indexCount * 16
```

El lector rechaza magic, versión, esquema, flags, tamaños, offsets, stride o
conteos incompatibles, además de archivos truncados o con longitud inesperada.
Al abrir, valida que las filas del índice correspondan a los checkpoints
definidos y que sus timestamps sean estrictamente crecientes, sin recorrer los
datos ni hacer lecturas dispersas por cada checkpoint. La comprobación de que
cada timestamp del índice coincide con su registro se reserva para una
validación profunda opcional; no forma parte de la apertura normal.

Los índices y conteos del formato son de 64 bits. La implementación debe
rechazar offsets que el runtime no pueda representar de forma segura como
posición de lectura. Un archivo de 300 GB está dentro del rango seguro de
posiciones numéricas de JavaScript.

## 6. Escritura

- Procesa la fuente fila por fila y escribe buffers de tamaño fijo. El tamaño
  predeterminado del bloque es 65.536 registros (aprox. 3 MiB).
- Mantiene en memoria solo el buffer de escritura, el checkpoint disperso y
  metadata acotada; no conserva las filas ya escritas.
- Los timestamps deben ser `bigint`, estar dentro de `int64` y ser estrictamente
  crecientes. No se exige una cadencia fija ni que no existan huecos.
- Un dataset vacío se rechaza.
- La escritura debe completar cada buffer aunque una operación de escritura del
  sistema de archivos acepte solo una parte de los bytes solicitados.
- Por defecto no sobrescribe el destino. `overwrite: true` permite reemplazarlo.
- Escribe a un archivo temporal en el mismo directorio, completa header, datos e
  índice, cierra el archivo y renombra el temporal al destino al finalizar.
- Si falla la fuente o la escritura, el destino no debe quedar publicado como
  archivo completo y el temporal debe limpiarse cuando sea posible.

## 7. Lectura y memoria

- Usa lecturas posicionales en bloques con APIs estándar de Node compatibles con
  Bun; no usa `readFile` para cargar el dataset completo ni requiere `mmap`.
- La caché del lector es acotada y configurable. El tamaño de lote por defecto
  es 65.536 registros y puede reducirse o aumentarse.
- `readRange` limita la memoria al rango solicitado y puede devolver menos
  registros al llegar al final del archivo.
- `readBatches` procesa secuencialmente y libera cada bloque al avanzar.
- `lowerBoundTime` lee el tramo desde el checkpoint en uno o varios bloques
  contiguos; no emite una lectura posicional por cada fila examinada.
- `readAt` y `readRange` validan índices negativos, fuera de rango y conteos no
  seguros antes de calcular offsets.
- `readAt` está pensado para accesos puntuales; para recorrer datos se deben usar
  `readRange` o `readBatches`.
- Tras `close`, toda operación de lectura debe fallar con un error claro.
- La librería no mantiene el dataset entero en RAM. El sistema operativo puede
  conservar páginas del archivo en su page cache.

## 8. Errores

La API devuelve errores descriptivos para, como mínimo:

- archivo inexistente o inaccesible;
- archivo corrupto, truncado o de versión no soportada;
- timestamp que no es `bigint`, está fuera de rango o no es creciente;
- valores OHLCV inválidos;
- dataset vacío;
- índice/rango inválido;
- uso del lector después de cerrarlo;
- fallo al escribir, renombrar o consumir la fuente de entrada.

## 9. Pruebas de aceptación

1. Round-trip de filas conservando exactamente timestamps mayores que
   `Number.MAX_SAFE_INTEGER`.
2. Lectura de puntos separados por 1 ns, por intervalos mayores y por intervalos
   irregulares.
3. Escritura desde un `AsyncIterable` sin materializarlo y lectura por bloques
   con memoria acotada.
4. `readAt`, `readRange` y `lowerBoundTime` correctos antes, dentro y después del
   rango temporal.
5. Lecturas que atraviesan límites de bloque y del índice.
6. Rechazo de timestamps duplicados o decrecientes, OHLCV inválido y timestamps
   fuera del rango `int64`.
7. Rechazo de magic, versión, header, offsets, índice y tamaño de archivo
   corruptos o incompatibles.
8. Un error durante la escritura no publica un archivo final parcial.
9. Pruebas de cálculo de offsets y del índice para tamaños de dataset que
   representan cientos de gigabytes, sin necesitar crear esos archivos completos.
10. Benchmarks separados de escritura secuencial, lectura secuencial, apertura
    e índice temporal. Deben registrar throughput, latencia de búsqueda y memoria
    máxima en el entorno de prueba; v1 no fija cifras de rendimiento universales.
11. La memoria máxima del lector y del escritor debe permanecer acotada al crecer
    el tamaño del dataset; el índice disperso es la única estructura proporcional
    al número de registros.

## 10. Fuera de alcance de v1

- Integrar el lector en el pipeline actual de `/engine`.
- Compresión, mmap, escritura concurrente o append in-place.
- Múltiples instrumentos o series en un mismo archivo.
- Conversión CSV/Parquet dentro de la librería.
- Conversión de timestamps a milisegundos o `Date`.
- Aritmética decimal exacta para OHLCV.
