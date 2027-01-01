# Mejoras para `dataset-db`

## Objetivo

Evolucionar `bin/shared/dataset-db` de un almacén OHLCV de registros fijos a un
contenedor binario genérico de registros temporales. El núcleo solo debe
conocer un timestamp en nanosegundos y un payload de bytes; no debe interpretar
ni validar el formato del payload.

El límite inicial recomendado es **16 MiB por payload**
(`16 * 1024 * 1024` bytes). Debe expresarse en bytes y aplicarse al tamaño
serializado. La aplicación que usa la base es responsable de codificar y
decodificar JSON, CBOR, imágenes u otros formatos.

## Formato de datos propuesto

Definir una nueva versión del formato, sin cambiar la interpretación de los
archivos OHLCV existentes:

- Cabecera versionada con cantidad de registros, offset de datos, offset y
  cantidad de entradas del índice, y parámetros del índice.
- Cada registro contiene:
  - `time`: entero signed de 64 bits, nanosegundos.
  - `payloadLength`: entero unsigned de 32 bits.
  - `payload`: exactamente `payloadLength` bytes.
- El payload puede tener entre 0 y 16 MiB inclusive.
- El índice disperso guarda, como mínimo, timestamp, número de fila y offset de
  bytes del checkpoint. El offset es obligatorio porque los registros tienen
  tamaño variable.
- Los datos y el índice deben validarse contra el tamaño real del archivo; los
  offsets y cálculos de tamaño deben conservar las comprobaciones de enteros
  seguros existentes.

El formato genérico debe tratar el payload como bytes opacos. No debe inferir
el tipo a partir de una extensión de archivo. Si se requiere identificar el
contenido, se puede añadir metadato opcional a nivel de dataset, por ejemplo un
MIME type o identificador de codec.

## Orden temporal y consultas

Para mantener búsquedas eficientes por intervalo, los registros deben
escribirse en orden temporal. Se recomienda permitir timestamps iguales
(orden no decreciente), conservando el orden de entrada entre registros con el
mismo timestamp.

Hay que revisar la búsqueda por índice disperso: con timestamps repetidos, no
se debe comenzar en un checkpoint que pueda saltarse el primer registro del
timestamp consultado. `lowerBoundTime` debe devolver el primer registro cuyo
tiempo sea mayor o igual al solicitado. Los rangos temporales mantienen
semántica `[fromTime, toTime)`.

Si en el futuro se necesitan registros fuera de orden, eso requiere una
decisión aparte: una ordenación externa al escribir o un índice temporal
secundario. Permitir entrada desordenada sin modificar el índice haría que las
búsquedas temporales dejaran de ser correctas o eficientes.

## Escritura y lectura con memoria acotada

- Cambiar los buffers de escritura para acumular por **bytes**, no por cantidad
  fija de filas. Al superar el límite de lote, vaciarlo al archivo.
- Permitir escribir un payload grande directamente tras vaciar el buffer, o
  admitir que el buffer temporal llegue hasta el máximo permitido.
- Validar tipo, timestamp y longitud del payload antes de publicar el archivo.
- Mantener la escritura atómica mediante archivo temporal y publicación al
  terminar. Documentar que sobrescribir requiere espacio temporal para el
  nuevo archivo.
- Cambiar `readBatches` para ofrecer un límite como `maxBatchBytes` y,
  opcionalmente, `maxBatchRecords`. Un registro de hasta 16 MiB debe poder
  entregarse como lote individual aunque supere el objetivo normal del lote.
- Considerar una caché LRU limitada por bytes en vez de por número de bloques,
  dado que los registros tienen tamaños variables.
- Evitar que `readRange` pueda reservar memoria sin límite: limitar los bytes
  retornados o recomendar el iterador para lecturas grandes.
- El escritor actual conserva todos los timestamps de checkpoint y el lector
  carga el índice completo en memoria. Si se requiere memoria estrictamente
  acotada para datasets enormes, escribir y validar el índice por fragmentos o
  almacenarlo temporalmente en disco.

El límite por payload no impone por sí mismo un límite al tamaño total del
dataset. Si hace falta controlar uso de disco, añadir una opción independiente
como `maxFileBytes` y comprobarla durante la escritura.

## API orientativa

```ts
interface DatasetRecord {
  time: bigint;
  payload: Uint8Array;
}

writeDataset(path, records, {
  maxPayloadBytes: 16 * 1024 * 1024,
  maxFileBytes,
});

const reader = await openDataset(path);
reader.readAt(index);
reader.readBatches({ fromTime, toTime, maxBatchBytes });
```

Los nombres y la forma exacta de la API pueden ajustarse al estilo del
paquete. Las entradas `Buffer` deben tratarse como `Uint8Array`; se debe
considerar la vista y el `byteOffset` correctos al serializarlas.

## Compatibilidad y transición

- Mantener la lectura de la versión OHLCV actual; no reinterpretar los archivos
  v1 como registros genéricos.
- Añadir lectura/escritura de la nueva versión y despachar según la versión de
  la cabecera.
- Mantener adaptadores OHLCV sobre el almacén genérico o conservar las
  funciones existentes como API de compatibilidad.
- Actualizar los consumidores encontrados en
  `bin/shared/dataset/binance/csv-to-backtest-db.ts` y
  `bin/shared/dataset/binance/read-backtest-db.ts`.
- Documentar el codec elegido por cada consumidor; el almacén no debe
  serializar objetos JS implícitamente.

## Pruebas necesarias

- Round-trip sin pérdida con payloads binarios arbitrarios.
- Payloads de 0 bytes, 1 byte y exactamente 16 MiB; rechazo de 16 MiB + 1.
- Timestamp fuera de `int64`, orden temporal inválido y timestamps repetidos.
- Búsqueda del primer registro para un timestamp repetido y límites
  `[fromTime, toTime)`.
- Lecturas que crucen límites de lote e índice, con payloads de tamaños
  diferentes.
- Rechazo de longitudes, offsets, índices, cabeceras y archivos truncados o
  inconsistentes.
- Verificación de que un fallo de la fuente o de validación no publique un
  archivo parcial y limpie el archivo temporal cuando sea posible.
- Pruebas de compatibilidad con archivos OHLCV v1.
- Benchmark de escritura, lectura secuencial, búsqueda temporal y memoria con
  varios tamaños de payload. Las pruebas de layout existentes no sustituyen
  una prueba real de lectura/escritura a gran escala.
