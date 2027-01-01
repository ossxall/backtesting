# Mejoras para `dataset-db`

## Objetivo

Evolucionar `bin/shared/dataset-db` de un almacén OHLCV de registros fijos a un
contenedor binario genérico de registros temporales. El núcleo solo debe
conocer un timestamp en nanosegundos y un payload de bytes; no debe interpretar
ni validar el formato del payload.

El formato genérico v2 admite payloads de **0 a 16 MiB inclusive**
(`16 * 1024 * 1024` bytes). El límite se expresa en bytes y se aplica al payload
serializado. La aplicación que usa la base es responsable de codificar y
decodificar JSON, CBOR, imágenes u otros formatos.

## Formato de datos

Definir v2 sin cambiar la interpretación de los archivos OHLCV existentes:

- Todos los enteros multibyte se serializan en little-endian, siguiendo el
  formato actual.
- La cabecera v2 tiene 64 bytes. Su layout es:

  | Offset | Tamaño | Campo |
  | ---: | ---: | --- |
  | 0 | 4 | Magic ASCII `BTSD` |
  | 4 | 2 | `formatVersion` (`2`) |
  | 6 | 2 | `headerSize` (`64`) |
  | 8 | 4 | `schemaId` (genérico v2: `2`) |
  | 12 | 4 | `flags` (reservado; debe ser `0`) |
  | 16 | 8 | `recordCount` (`uint64`) |
  | 24 | 8 | `dataOffset` (`uint64`; debe ser `64`) |
  | 32 | 8 | `indexOffset` (`uint64`) |
  | 40 | 8 | `indexCount` (`uint64`) |
  | 48 | 4 | `maxCheckpointRecords` (`uint32`) |
  | 52 | 4 | Tamaño del prefijo de registro (`12`) |
  | 56 | 8 | `maxCheckpointDataBytes` (`uint64`) |

  Los contadores y offsets se comprueban contra el tamaño real del archivo y
  contra el rango seguro de enteros del runtime. El layout no cambia sin una
  nueva versión.
- Cada registro tiene un prefijo fijo seguido por el payload:
  - `time`: entero signed de 64 bits, en nanosegundos.
  - `payloadLength`: entero unsigned de 32 bits.
  - `payload`: exactamente `payloadLength` bytes.
- El payload es opaco. No se infiere su tipo desde el nombre o la extensión del
  archivo. El codec, si se necesita, pertenece al consumidor; no se serializan
  objetos JavaScript implícitamente.
- Un dataset vacío no se publica: el escritor lo rechaza, igual que hace la API
  OHLCV actual.
- El índice disperso guarda en cada checkpoint el timestamp, el número de fila
  (base cero) y el offset absoluto en bytes del registro. El offset es necesario
  porque los registros tienen tamaño variable. Cada entrada tiene campos
  `time:int64`, `row:uint64` y `offset:uint64` (24 bytes).
- El índice comienza en `indexOffset`; el tamaño total esperado del archivo es
  `indexOffset + indexCount * 24`. El área de datos va desde `dataOffset` hasta
  `indexOffset`.
- Los offsets, longitudes, tamaños de sección y cálculos derivados se validan
  contra el tamaño real del archivo y con comprobaciones de enteros seguros.

## Orden temporal, índice y búsquedas

- Los timestamps deben ser **estrictamente crecientes**. Se rechazan tanto
  timestamps repetidos como registros fuera de orden. No se reordenan los datos
  durante la escritura.
- El índice contiene checkpoints ordenados por timestamp, fila y offset. La
  entrada inicial apunta a la primera fila.
- Definir el espaciado máximo de checkpoints por **cantidad de filas y bytes de
  datos**: crear un checkpoint cuando se alcance cualquiera de los dos
  umbrales, en el límite del siguiente registro. Esto limita tanto cuántos
  registros hay que recorrer como el trabajo con payloads de tamaños muy
  distintos. Los valores por defecto deben elegirse con benchmarks y poder
  configurarse dentro de límites validados.
- `lowerBoundTime(time)` devuelve la primera fila cuyo timestamp es mayor o
  igual que `time`. Busca el checkpoint más cercano cuyo timestamp sea menor o
  igual al buscado y escanea desde ahí; si no existe, comienza en la primera
  fila. Si `time` es posterior al último timestamp, devuelve `length`.
- `readBatches({ fromTime, toTime })` usa el intervalo `[fromTime, toTime)`.
  Los intervalos entre timestamps pueden ser irregulares: la búsqueda depende
  del orden y del índice, no de una cadencia temporal fija.
- `readAt(index)` busca el checkpoint de fila anterior más cercano y avanza
  hasta la fila solicitada, usando las longitudes de los registros para saltar
  payloads sin leerlos innecesariamente.
- Un seek tiene coste aproximado `O(log(indexCount) + registros recorridos
  desde el checkpoint)`. No es acceso directo garantizado a cada fila; los
  límites de espaciado del índice acotan el recorrido. Un índice más denso reduce
  el trabajo de seek a cambio de más espacio y operaciones de escritura.
- Permitir entrada desordenada en el futuro requiere una decisión aparte, como
  ordenar externamente o construir un índice secundario; no forma parte de v2.

## Escritura, lectura y memoria

- Escribir desde un iterador para no retener el dataset completo.
- Acumular los buffers de escritura por bytes y cantidad de registros, no solo
  por un número fijo de filas. Vaciar el buffer antes de agregar un registro que
  excedería el límite del lote.
- Permitir escribir un payload grande directamente después de vaciar el buffer.
  No copiarlo a un buffer de lote adicional si puede escribirse su vista exacta.
- Validar tipo, timestamp, orden y longitud de cada registro antes de publicar
  el archivo. Comprobar el máximo de payload antes de reservar o escribir su
  contenido.
- Mantener publicación atómica mediante archivo temporal y publicación al
  finalizar. Un fallo de fuente o validación no debe publicar un archivo
  parcial. Documentar que sobrescribir requiere espacio temporal para el archivo
  nuevo.
- Escribir y consultar el índice por fragmentos o mediante un archivo temporal;
  no conservar todos los checkpoints del escritor ni cargar necesariamente el
  índice entero en memoria. El lector puede hacer búsquedas binarias con lecturas
  posicionales del índice y una caché limitada por bytes.
- La apertura valida cabecera, tamaños, límites, orden y estructura del índice
  sin leer todos los payloads. Cada registro y checkpoint se comprueba al
  acceder; ofrecer una validación completa opcional para revisar todo el
  dataset.
- `readBatches` ofrece límites configurables `maxBatchBytes` y
  `maxBatchRecords`. `maxBatchBytes` cuenta el tamaño serializado de los
  registros del lote; ambos límites se aplican para acotar memoria y cantidad
  de objetos. Si un único registro supera `maxBatchBytes`, se entrega solo en
  su lote; el máximo efectivo queda acotado por el límite de payload de 16 MiB
  más el prefijo del registro.
- `readRange` también debe tener un límite de bytes retornados y rechazar una
  solicitud que lo exceda. Recomendar `readBatches` para lecturas grandes.
- Limitar la caché LRU por bytes. No retener en caché un bloque individual que
  supere el límite configurado.
- El límite por payload no limita el tamaño total del dataset. `maxFileBytes`
  es una opción independiente, incluye cabecera, datos e índice y se comprueba
  durante la escritura y antes de publicar.

## API orientativa

```ts
interface DatasetRecord {
  time: bigint;
  payload: Uint8Array;
}

writeDataset(path, records, {
  maxPayloadBytes: 16 * 1024 * 1024, // puede reducir el máximo de v2
  maxFileBytes,
  maxCheckpointRecords,
  maxCheckpointDataBytes,
  writeBufferBytes,
});

const reader = await openDataset(path, {
  maxCacheBytes,
});

reader.readAt(index);
reader.lowerBoundTime(time);
reader.readRange(start, count, { maxBytes });
reader.readBatches({
  fromTime,
  toTime,
  maxBatchBytes,
  maxBatchRecords,
});
```

Los nombres y la forma exacta de la API pueden ajustarse al estilo del paquete.
Las entradas `Buffer` deben tratarse como `Uint8Array` y serializar exactamente
la vista indicada por `byteOffset` y `byteLength`, no todo el `ArrayBuffer`
subyacente.

## Compatibilidad y transición

- Mantener la lectura de la versión OHLCV actual; no reinterpretar archivos v1
  como registros genéricos.
- Añadir lectura y escritura v2 y despachar según la versión de la cabecera.
- Mantener adaptadores OHLCV sobre el almacén genérico o conservar las funciones
  existentes como API de compatibilidad.
- Actualizar los consumidores encontrados en
  `bin/shared/dataset/binance/csv-to-backtest-db.ts` y
  `bin/shared/dataset/binance/read-backtest-db.ts`.
- Documentar el codec elegido por cada consumidor; el almacén no debe
  serializar objetos JS implícitamente.

## Pruebas y benchmarks

- Round-trip sin pérdida con payloads binarios arbitrarios y vistas `Buffer`
  con `byteOffset` distinto de cero.
- Payloads de 0 bytes, 1 byte y exactamente 16 MiB; rechazo de 16 MiB + 1.
- Timestamp fuera de `int64`, timestamp repetido y orden temporal inválido:
  todos deben rechazarse sin publicar el archivo.
- Búsquedas por timestamp exacto, entre timestamps, anterior al primero y
  posterior al último; probar timestamps con intervalos irregulares.
- Seek por fila y timestamp a través de checkpoints, verificando los límites
  máximos de recorrido.
- Lecturas que crucen límites de lote e índice, con payloads de tamaños
  diferentes; comprobar el caso de un payload mayor que `maxBatchBytes`.
- Rechazo de longitudes, offsets, índices, cabeceras y archivos truncados o
  inconsistentes.
- Verificar que un fallo de la fuente o de validación no publique un archivo
  parcial y limpie el archivo temporal cuando sea posible.
- Pruebas de compatibilidad con archivos OHLCV v1.
- Benchmark de escritura, lectura secuencial, seek por timestamp y fila, tiempo
  de apertura y memoria máxima con payloads pequeños, grandes y mixtos. Medir
  percentiles de latencia y comparar densidades del índice; las pruebas de
  layout no sustituyen una prueba real a gran escala.
