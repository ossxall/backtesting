# Especificación de `replay-db`

## Objetivo

`replay-db` es una librería compartida que escribe `ReplayFrame` de forma
incremental y acotada en memoria, y permite recorrerlos desde un único archivo
`replay.bin`.

El formato está orientado al acceso por frame: leer el frame actual, avanzar,
retroceder o saltar a un índice. No está diseñado para consultas analíticas
columnar sobre muchos frames.

## Alcance

La librería proporciona:

- Un writer incremental con `append`, `finalize` y `abort`.
- Lectura de metadata y frames desde `replay.bin`.
- Un cursor con `current`, `next`, `prev` y `seek`.
- Validación de versión, límites, longitudes e índice del archivo.
- Publicación atómica: el archivo de destino solo aparece cuando está completo.

La librería no calcula frames ni depende de SQLite. `strategy-lab` es responsable
de construir `ReplayFrame` y entregarlos al writer.

## API propuesta

```ts
const writer = await createReplayWriter(path, metadata);

try {
  for await (const frames of frameBatches) {
    await writer.appendBatch(frames);
    // El productor libera este lote antes de entregar el siguiente.
  }
  await writer.finalize();
} catch (error) {
  await writer.abort();
  throw error;
}

const replay = await openReplay(path);
const firstFrame = await replay.next();
await replay.seek(120);
const selectedFrame = await replay.current();
await replay.close();
```

Firmas conceptuales:

```ts
createReplayWriter(
  path: string,
  metadata: ReplayMetadata,
  options?: CreateReplayWriterOptions,
): Promise<ReplayWriter>

interface ReplayWriter {
  append(frame: ReplayFrame): Promise<void>;
  appendBatch(frames: Iterable<ReplayFrame>): Promise<void>;
  finalize(): Promise<ReplayFileInfo>;
  abort(): Promise<void>;
}

openReplay(
  path: string,
  options?: OpenReplayOptions,
): Promise<ReplayCursor>

interface ReplayCursor {
  readonly length: number;
  readonly metadata: ReplayMetadata;
  current(): Promise<ReplayFrame | null>;
  next(): Promise<ReplayFrame | null>;
  prev(): Promise<ReplayFrame | null>;
  seek(index: number): Promise<ReplayFrame | null>;
  close(): Promise<void>;
}
```

La API de disco es asíncrona. En v1, cada instancia abierta representa un
cursor independiente. Se puede abrir el mismo archivo más de una vez para
mantener cursores independientes.

### Lotes del engine y memoria

El engine acumula frames en un lote de hasta aproximadamente `1 GiB` de datos
pendientes. Al alcanzar el umbral, llama y espera `appendBatch(frames)`. Cuando
la llamada termina correctamente, el engine libera las referencias del lote y
continúa acumulando el siguiente. Al terminar el backtest, escribe el lote
restante y llama a `finalize()`.

`1 GiB` es el valor predeterminado del objetivo, no un límite fijo. El engine
debe permitir configurarlo mediante `replayBatchBytes` en las opciones de
ejecución y, en despliegues que usen variables de entorno, mediante
`BACKTEST_REPLAY_BATCH_BYTES`. Precedencia: opción explícita, variable de
entorno, valor predeterminado `1_073_741_824` bytes. El valor debe ser un entero
seguro positivo.

El objetivo se mide en bytes estimados del payload serializado, no en una
medición exacta del RSS de JavaScript. El engine vacía el lote al alcanzar el
objetivo; un frame individual mayor puede enviarse como lote por sí solo y
superarlo. La biblioteca debe consumir el iterable del lote en orden y no
conservar sus frames una vez resuelta la llamada.

Los lotes se añaden al mismo archivo temporal abierto por el writer; no se crea
un archivo por lote. El writer usa un buffer de I/O pequeño y acotado: el límite
de `1 GiB` pertenece al lote del engine, no al buffer de escritura de la
biblioteca. La publicación del archivo final ocurre una sola vez, al terminar.

## Semántica del cursor

- Al abrir, el cursor está antes del primer frame (`position = -1`).
- `current()` devuelve `null` antes del primer frame y después del último.
- `next()` desde el inicio devuelve el frame `0`; en el último frame, devuelve
  `null` y deja el cursor al final.
- `prev()` desde el final devuelve el último frame. Desde el frame `0`, retrocede
  antes del inicio y devuelve `null`.
- `seek(i)` posiciona el cursor en `i` y devuelve ese frame.
- `seek(length)` posiciona el cursor después del último frame y devuelve `null`.
- `seek` acepta únicamente enteros seguros en `[0, length]`; otros valores
  producen un `RangeError`.
- `next()` repetido al final y `prev()` repetido antes del inicio devuelven
  `null`.
- `close()` es idempotente. Las demás operaciones fallan después de cerrar.

## Formato físico v1

El archivo usa little-endian para los enteros binarios. No hay compresión en v1.
Los frames se almacenan **row-oriented**: cada frame completo va contiguo antes
del siguiente.

### Header de 64 bytes

| Offset | Tamaño | Campo |
| ---: | ---: | --- |
| 0 | 4 | Magic ASCII `RPDB` |
| 4 | 2 | Versión del formato (`1`) |
| 6 | 2 | Tamaño del header (`64`) |
| 8 | 4 | Flags reservados (`0` en v1) |
| 12 | 4 | `indexStride`, mayor que cero |
| 16 | 8 | Cantidad de frames (`frameCount`) |
| 24 | 8 | Offset de metadata (`64` en v1) |
| 32 | 8 | Longitud de metadata en bytes |
| 40 | 8 | Offset del primer frame (`framesOffset`) |
| 48 | 8 | Offset del índice (`indexOffset`) |
| 56 | 4 | Tamaño de entrada del índice (`16`) |
| 60 | 4 | Reservado (`0` en v1) |

Todos los offsets y longitudes de 8 bytes son enteros unsigned de 64 bits.
Antes de usarlos como posiciones del runtime, el reader valida que sean
representables de forma segura.

### Metadata

Desde el offset `64` se guarda la metadata como JSON UTF-8 compacto, sin
terminador ni prefijo de longitud. Su tamaño está en `metadataLength`.
`framesOffset` debe ser igual a `64 + metadataLength`.

La metadata conserva el contrato `ReplayMetadata` de `strategy-lab`: identidad
del backtest, dataset, rango, estrategia, indicadores, configuración y
versiones.

### Registro de frame

Cada `ReplayFrame` se serializa con `JSON.stringify` y se codifica como UTF-8:

```text
[u64 payloadLength][payloadLength bytes de JSON UTF-8][u64 payloadLength]
```

El prefijo y sufijo son enteros unsigned de 64 bits little-endian. El largo
repetido permite encontrar el frame anterior leyendo el sufijo del registro
previo. El tamaño total del registro es `payloadLength + 16`.

El JSON representa el `ReplayFrame` completo, incluidos `index`, `time`,
`candle`, `outputs`, `decisions` y `state`. Los nombres de campos se repiten en
cada frame; esta decisión favorece sencillez y compatibilidad frente a una
codificación compacta especializada.

### Índice disperso

El índice se ubica en `indexOffset`, después del último registro. Cada entrada
tiene 16 bytes:

```text
[u64 frameIndex][u64 recordOffset]
```

Hay una entrada por cada índice `0, indexStride, 2 * indexStride, ...`. Por
tanto, `indexCount = ceil(frameCount / indexStride)`. `recordOffset` apunta al
prefijo de longitud del registro correspondiente.

El reader busca el checkpoint más cercano cuyo índice no supere al solicitado y
avanza desde allí. El costo de `seek(i)` es como máximo `indexStride - 1`
registros. `next()` y `prev()` avanzan directamente desde la posición actual.

El tamaño total esperado es:

```text
indexOffset + indexCount * 16
```

Un archivo con cero frames es válido: `indexCount` es cero e `indexOffset` es
igual al offset posterior a la metadata.

## Serialización y validación

- Metadata y payloads son objetos JSON válidos en UTF-8.
- La escritura debe rechazar valores cuya conversión a JSON pierda información
  o no sea válida para el formato, como `BigInt`, referencias circulares,
  `undefined`, funciones, arreglos dispersos y números no finitos.
- `ReplayFrame.index` debe coincidir con el siguiente índice esperado,
  comenzando en cero. `frame.candle.index` y `frame.candle.time` deben coincidir
  con `frame.index` y `frame.time`.
- Los campos numéricos del candle deben ser finitos.
- El reader valida magic, versión, tamaños, flags reservados, offsets,
  longitud exacta del archivo, secuencia y límites de las entradas del índice.
- Al leer un registro, valida que el prefijo y sufijo de longitud coincidan y
  que el payload JSON se pueda decodificar. Los registros no leídos no se
  decodifican al abrir el archivo.
- El formato v1 no incluye checksum. La corrupción del payload se detecta al
  leerlo si impide decodificar JSON; un cambio que aún produzca JSON válido no
  está cubierto por una suma de verificación.

## Writer: buffer y publicación

- El writer crea un temporal único junto al destino y reserva espacio para el
  header.
- Escribe metadata una vez y añade frames o lotes de frames en orden al mismo
  temporal. Mantiene un buffer de I/O acotado; `append()` y `appendBatch()`
  proporcionan backpressure y no permiten reordenar frames.
- `appendBatch()` consume el lote sin crear otra colección ni un buffer
  serializado del tamaño completo del lote. Al resolver, el writer ya no retiene
  referencias a los frames del lote.
- Conserva en memoria solo los offsets de checkpoints, no todos los frames.
- `finalize()` vacía el buffer, escribe el índice, actualiza el header, sincroniza
  y cierra el temporal, y luego lo publica atómicamente como destino.
- Por defecto no sobrescribe un destino existente. Una opción explícita puede
  habilitar el reemplazo atómico.
- `abort()` cierra y elimina los temporales. Los errores de serialización,
  escritura o finalización no deben publicar un archivo parcial.
- Tras `finalize()` o `abort()`, otras operaciones del writer fallan.

El temporal es un detalle de implementación. Una vez finalizado, el artefacto
de entrega es un solo `replay.bin`.

## Integración con `strategy-lab`

El engine construye los frames en orden por índice del candle base, acumula hasta
el objetivo de lote y los pasa a `appendBatch()`. No debe construir una segunda
colección con todos los `ReplayFrame` del backtest.

Después de confirmar cada lote, el engine libera tanto los frames derivados como
los datos fuente que ya no necesita para producir frames posteriores. El camino
de persistencia no debe conservar un `BacktestResult` completo con todos sus
candles, outputs y decisiones después de haberlos escrito. Puede mantener un
estado de trabajo acotado, el lote pendiente, el buffer del writer y el índice
disperso.

El cálculo y la persistencia pueden seguir organizados en fases; esta
especificación no obliga a convertir las implementaciones de indicadores a una
API online. Sí requiere que el productor de frames entregue y libere los datos
en lotes. Si una ruta de cálculo materializa el resultado completo y conserva
todas sus referencias, vaciar solo el lote de frames no cumple el requisito de
liberación de memoria.

La creación de `replay.bin` se considera completa solo después de `finalize()`.
Si falla, no debe quedar un archivo final parcial; el backtest debe informar el
fallo de generación del replay.

## Pruebas y benchmark

La suite debe cubrir:

- Round-trip de metadata y frames, incluidos payloads variables.
- Escritura de varios lotes al mismo archivo, orden y flush del lote final
  incompleto.
- Liberación de referencias de cada lote después de `appendBatch()` y uso de
  memoria de payload acotada al lote pendiente, el buffer de I/O y el índice
  disperso, en vez de retener el payload completo del replay.
- `current`, `next`, `prev` y `seek` en inicio, final y límites de checkpoint.
- Archivos vacíos, truncados, con longitudes inconsistentes o versión no
  soportada.
- Índices malformados y offsets fuera de la sección de frames.
- Rechazo de frames no secuenciales o no serializables.
- Limpieza de temporales al abortar o fallar la fuente.
- Política de no sobrescritura y publicación atómica.
- Cierre idempotente y operaciones posteriores al cierre.

El benchmark debe medir tasa de escritura, lectura secuencial, latencia de
`seek`, `prev` y `next`, tamaño del archivo y memoria máxima. `indexStride` y el
tamaño del buffer se ajustan mediante esas mediciones.
