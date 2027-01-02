# Diseño de `@backtesting/backtest-db`

Estado: propuesta para v1  
Alcance: almacenamiento y acceso a registros ordenados por timestamp. No contiene lógica de backtesting ni interpreta los payloads.

## 1. Objetivos

La biblioteca debe:

- Permitir añadir registros incrementalmente y confirmar escrituras por lote, sin reconstruir el dataset completo.
- Leer por registro, por rango y en lotes, además de exponer un recorrido incremental.
- Conservar timestamps como enteros signed int64 en nanosegundos, sin conversión a `number`.
- Tratar el payload como bytes opacos, sin imponer un esquema como OHLCV.
- Admitir payloads de hasta 16 MiB por registro.
- Ofrecer búsqueda exacta por timestamp con coste esperado O(1), y búsqueda ordenada por rango.
- Mantener memoria acotada por los límites de lote y la caché, no por el tamaño total de los payloads.
- Recuperarse de una terminación durante una escritura sin exponer registros incompletos.

## 2. Alcance y restricciones de v1

- Los timestamps deben ser únicos y estrictamente crecientes dentro del dataset.
- El payload es una secuencia de bytes (`Uint8Array`); la base no lo decodifica ni valida.
- El tamaño máximo predeterminado del payload es `16 * 1024 * 1024` bytes (16 MiB). Debe poder configurarse al crear el dataset.
- Se admite un escritor activo por dataset. Puede haber lectores concurrentes sobre la última versión confirmada.
- La unidad de visibilidad y recuperación es el `commit`: los registros no confirmados no son visibles para lectores.
- No se admiten actualizaciones ni borrados de registros ya confirmados. Para corregir datos se crea un dataset nuevo o se incorpora una operación futura de compactación/reconstrucción.
- Los timestamps fuera del intervalo signed int64 se rechazan.

La restricción de orden permite recorridos y rangos eficientes. Si se necesitan escrituras fuera de orden o timestamps duplicados, se deberá definir otro modelo de índices antes de ampliar este formato.

## 3. Semántica de las búsquedas

La API debe distinguir con claridad estas operaciones:

| Operación | Semántica | Coste objetivo |
| --- | --- | --- |
| `get(timeNs)` | Registro con timestamp exactamente igual | O(1) esperado, mediante índice hash persistente |
| `lowerBoundTime(timeNs)` | Índice del primer timestamp mayor o igual | O(log N) aproximado, mediante índice ordenado disperso |
| `readRange(fromTime, toTime)` | Registros en `[fromTime, toTime)` | O(log N + R), donde R es el número de registros devueltos |
| `scan()` | Recorrido cronológico por lotes | O(N), lectura secuencial |

O(1) se refiere a la búsqueda exacta por una clave en el índice hash: coste esperado/amortizado y un número esperado constante de accesos a páginas del índice. No es una garantía de tiempo de reloj constante ni de peor caso constante. Leer el payload añade el coste de sus bytes y de la E/S correspondiente.

La búsqueda de límites y rangos es distinta de la búsqueda exacta. Para timestamps arbitrarios, no se promete O(1) para encontrar el primer registro igual o posterior.

## 4. API propuesta

Los nombres son ilustrativos; se deben ajustar a las convenciones del paquete al implementarlo.

```ts
export interface BacktestRecord {
  timeNs: bigint;
  payload: Uint8Array;
}

export interface BacktestBatch {
  startIndex: number;
  timeNs: BigInt64Array;
  offsets: Uint32Array;
  lengths: Uint32Array;
  payloads: Uint8Array;
}

export interface CreateOptions {
  maxPayloadBytes?: number; // predeterminado: 16 MiB
  batchBytes?: number;
  batchRecords?: number;
  indexStride?: number;
}

export interface ReadOptions {
  fromTime?: bigint;       // inclusivo
  toTime?: bigint;         // exclusivo
  startIndex?: number;     // inclusivo
  endIndex?: number;       // exclusivo
  maxBatchBytes?: number;
  maxBatchRecords?: number;
}

export interface BacktestWriter {
  append(record: BacktestRecord): Promise<void>;
  appendBatch(records: Iterable<BacktestRecord> | AsyncIterable<BacktestRecord>): Promise<void>;
  commit(): Promise<void>;
  close(): Promise<void>;
}

export interface BacktestReader {
  readonly length: number;
  get(timeNs: bigint): Promise<BacktestRecord | undefined>;
  lowerBoundTime(timeNs: bigint): Promise<number>;
  readBatch(options?: ReadOptions): Promise<BacktestBatch>;
  readBatches(options?: ReadOptions): AsyncIterable<BacktestBatch>;
  close(): Promise<void>;
}
```

La creación y apertura se exponen como funciones del paquete, por ejemplo `createBacktestDb(path, options)` y `openBacktestDb(path, options)`.

### Contrato de lotes

- La entrada de `appendBatch` se consume una sola vez; no se retiene el lote completo si puede escribirse por partes.
- El escritor controla el buffer por bytes además de por número de registros.
- Las lecturas se limitan por `maxBatchBytes` y `maxBatchRecords`. Un registro que por sí solo supere el límite del lote, pero respete `maxPayloadBytes`, se devuelve como el único registro de ese lote.
- Como `offsets` usa `Uint32Array`, el payload concatenado de un lote no puede superar `2^32 - 1` bytes.
- `offsets[i]` y `lengths[i]` identifican el payload `i` dentro de `payloads`.
- El payload devuelto por defecto pertenece al lote y no debe depender de que el lector mantenga abierta una vista interna reutilizable.
- Los límites por timestamp y por índice no pueden combinarse en una misma llamada.
- Un resultado vacío se representa con arrays vacíos, no con error.

## 5. Organización en disco

Cada dataset es un directorio con un manifiesto, segmentos de datos, índices y un journal de commits. Los nombres exactos y la codificación del manifiesto se fijarán al implementar el formato.

### Manifiesto

El manifiesto identifica la versión del formato y contiene, como mínimo:

- Número de generación/commit publicado.
- Cantidad total de registros.
- Primer y último timestamp.
- Segmentos publicados, sus tamaños y rangos de índices.
- Configuración necesaria para leer los índices y validar el dataset.

Los timestamps y offsets que puedan exceder el rango seguro de `number` se serializan como enteros decimales (por ejemplo, strings JSON) y se convierten a `bigint` al leerlos.

### Segmentos

Los datos se escriben en orden cronológico en segmentos append-only. Cada registro contiene un encabezado binario fijo y un payload de longitud variable:

```text
timestampNs: int64 signed little-endian
payloadLength: uint32 little-endian
checksum: uint32
payload: payloadLength bytes
```

La longitud se valida antes de reservar o leer memoria. El checksum detecta corrupción accidental; no es una medida de autenticación. Los segmentos confirmados son inmutables. El segmento activo puede tener un sufijo no confirmado que los lectores ignoran.

### Índices

Se mantienen dos índices porque la búsqueda exacta y los rangos tienen necesidades distintas:

1. **Hash persistente paginado:** `timeNs -> (segmentId, recordOffset)` para `get(timeNs)`. Debe ser dinámico, mantener una ocupación acotada y dividir buckets al crecer (por ejemplo, hashing extensible con directorio paginado). El directorio tiene una profundidad máxima fijada por el ancho del hash de 64 bits, no por N. La búsqueda exacta tiene O(1) esperado en probes/accesos a páginas del índice, no O(1) en el peor caso.
2. **Índice ordenado disperso:** checkpoints de timestamp e índice de fila, para localizar límites y recorrer rangos. Se busca el checkpoint por timestamp y se escanea hasta `indexStride` filas como máximo. Su coste es O(log(N / indexStride) + indexStride) para ubicar un límite; después, la lectura de R filas es O(R).

El hash se persiste en disco: no se reconstruye ni se carga entero en RAM al abrir. La caché de páginas de índices y datos es limitada y configurable. Cada página de índice debe incluir versión y checksum para detectar escrituras dañadas.

El coste del índice hash crece como O(N). Como presupuesto inicial, reservar aproximadamente 24–40 bytes por registro para clave, referencia, ocupación y espacio libre de buckets; el valor real se mide con el formato y factor de carga elegidos. Esto puede representar decenas de GB por cada mil millones de registros. El tamaño del índice es el costo de ofrecer búsqueda exacta O(1) esperada sin mantener una tabla completa en memoria.

## 6. Escritura y commits

`append` y `appendBatch` validan que:

- `timeNs` sea `bigint` dentro del intervalo signed int64.
- El timestamp sea estrictamente mayor que el último timestamp aceptado, incluyendo el último registro pendiente.
- El payload sea un `Uint8Array` y no supere `maxPayloadBytes`.

El escritor agrupa escrituras por bytes y registros. Los límites de lote controlan el uso de memoria y la cantidad de llamadas de E/S; no implican por sí mismos que los datos sean visibles o durables.

Un `commit()` confirma todos los registros pendientes. El protocolo debe preservar este orden lógico:

1. Escribir completamente los registros y sincronizar los segmentos.
2. Añadir al journal la transacción —generación, límites de segmentos y entradas necesarias para reconstruir los índices—, añadir su marcador de commit y sincronizar el journal.
3. Aplicar las entradas a páginas nuevas del hash y del índice ordenado (copy-on-write); sincronizar las páginas y sus directorios.
4. Publicar atómicamente el manifiesto de la nueva generación, incluyendo los roots de ambos índices y los límites visibles de los segmentos. Sincronizar el directorio cuando el sistema de archivos lo permita.
5. Devolver éxito cuando la generación publicada sea durable según el contrato de `fsync` elegido.

Las páginas de índices referenciadas por generaciones publicadas son inmutables. Así, cada lector conserva los roots de su snapshot y no observa modificaciones parciales de un commit posterior. Las páginas antiguas solo se pueden reclamar cuando ningún lector puede seguir usándolas.

Los detalles de orden de `fsync`, renombrados y recuperación se deben probar en los sistemas de archivos soportados. No se debe anunciar un commit como durable antes de que su estado recuperable haya sido sincronizado.

### Recuperación

Al abrir un dataset, la biblioteca compara manifiesto, segmentos y journal:

- Solo se exponen registros hasta el último commit válido.
- Los bytes parciales o commits incompletos al final se ignoran.
- Si un commit válido está en el journal, pero sus páginas de índice o manifiesto quedaron incompletos, la recuperación reproduce la transacción de forma idempotente, publica los nuevos roots y después sirve consultas.
- Los lectores abiertos antes del commit conservan su snapshot; los lectores nuevos ven la generación recuperada/publicada.
- Una inconsistencia que no pueda repararse automáticamente produce un error explícito; no se modifica ni elimina silenciosamente el origen.

La recuperación debe ser idempotente: repetirla no duplica registros ni altera el resultado.

## 7. Durabilidad, concurrencia y ciclo de vida

- Una instancia escritora mantiene un lock exclusivo del dataset.
- Los lectores capturan una generación confirmada al abrirse; ven un snapshot estable.
- Un lector ya abierto no incorpora commits posteriores a su snapshot. Para verlos, se abre otro lector.
- `close()` libera handles, locks y cachés. Debe ser idempotente.
- El cierre sin `commit()` descarta la visibilidad de los datos pendientes; el comportamiento exacto de los bytes residuales se resuelve mediante recuperación.
- La API distingue “flush” de buffers y “commit” visible/durable; no se debe usar ambos términos como sinónimos.

## 8. Errores y validación

La biblioteca debe rechazar explícitamente:

- Timestamps que no sean `bigint`, que salgan de int64, que estén repetidos o que no sean crecientes.
- Payloads de tipo incorrecto o mayores al máximo configurado.
- Índices de lote inválidos, límites negativos y combinaciones incompatibles de filtros.
- Headers, longitudes, offsets, checksums o versiones de formato inconsistentes.
- Truncamientos y tamaños de archivo que no concuerden con el manifiesto.

Los errores de lectura/escritura deben identificar la operación y el segmento afectados sin incluir el contenido del payload en mensajes o logs.

## 9. Pruebas y criterios de aceptación

La v1 no se considera completa hasta cubrir:

- Round-trip de timestamps en nanosegundos, incluidos valores negativos y los extremos de int64.
- Payloads vacíos, pequeños, de exactamente 16 MiB y mayores al máximo.
- Payloads binarios con bytes nulos y contenido que no sea UTF-8.
- `append`, lotes síncronos y asíncronos, varios commits y append después de reabrir.
- Búsqueda exacta al principio, centro, final y para claves ausentes.
- Rangos inclusivos/exclusivos, lotes cruzando límites de segmento y el último lote parcial.
- Límite de memoria de lectura/escritura bajo cargas largas; medir RSS además de throughput.
- Fallos simulados entre fases del commit y recuperación repetida.
- Dos escritores concurrentes: el segundo debe fallar limpiamente o esperar según la política implementada.
- Corrupción/truncamiento de segmentos, journal, manifiesto e índices.

Los benchmarks deben separar append, commit, lectura secuencial, rangos, búsqueda exacta aleatoria y apertura/recovery. Deben probar distintos tamaños de payload y reportar throughput, latencias p50/p95 y memoria. O(1) se verifica mediante el diseño y el número de accesos/probes del índice, no comparando tiempos de reloj aislados.

## 10. Relación con `bin/shared/dataset-db`

`dataset-db` ya aporta patrones útiles: manejo de `bigint`, validación de rangos, lectura/escritura completa de buffers, caché de bloques, lotes, metadatos y pruebas de archivos dañados.

`backtest-db` debe ser un paquete y formato independiente. No debe reutilizar el formato OHLCV fijo de 48 bytes ni cambiar su compatibilidad. Se pueden reutilizar helpers probados si no acoplan el nuevo paquete al esquema de OHLCV.

## 11. Decisiones pendientes antes de fijar el formato binario

1. ¿`16 MB` significa 16 MiB o 16 MB decimales? Esta propuesta usa 16 MiB.
2. ¿Se requiere comprimir payloads? La propuesta deja v1 sin compresión para preservar escritura y acceso aleatorio sencillos.
3. ¿Qué garantías de durabilidad se esperan por defecto: cada `commit()` con `fsync`, o un modo de menor latencia configurable?
4. ¿Qué tamaños iniciales de lote, segmento, caché e `indexStride` se elegirán tras medir cargas reales?
5. ¿Se necesita importar registros desordenados? La propuesta los rechaza en v1 para conservar la semántica y eficiencia de rangos.
