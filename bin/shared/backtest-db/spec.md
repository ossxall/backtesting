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
- Permitir que un cursor externo se posicione en un `timeNs` exacto y lea ventanas temporales de replay hacia delante y atrás, con pasos configurables.
- Hacer que la búsqueda exacta tenga coste acotado por un índice disperso; un índice hash O(1) esperado solo se añadirá si los benchmarks justifican su coste.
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
- El número de registros y los índices de fila de v1 deben poder representarse como enteros seguros de JavaScript, porque la API los expone como `number`.

La restricción de orden permite recorridos y rangos eficientes. Si se necesitan escrituras fuera de orden o timestamps duplicados, se deberá definir otro modelo de índices antes de ampliar este formato.

## 3. Semántica de las búsquedas

La API debe distinguir con claridad estas operaciones:

| Operación | Semántica | Coste objetivo |
| --- | --- | --- |
| `get(timeNs)` | Registro con timestamp exactamente igual | O(log C + S) para ubicarlo, más el coste de leer el payload |
| `findExactIndex(timeNs)` | Índice de fila del timestamp exacto, o `undefined` | O(log C + S) |
| `lowerBoundTime(timeNs)` | Índice del primer timestamp mayor o igual | O(log C + S) |
| `readRange(fromTime, toTime)` | Registros en `[fromTime, toTime)` | O(log C + S + R), donde R es el número de registros devueltos |
| `scan()` | Recorrido cronológico por lotes | O(N), lectura secuencial |

`C` es el número de checkpoints y `S` el máximo de registros que se inspeccionan desde un checkpoint. El índice disperso se busca en páginas ordenadas; luego se leen encabezados en orden hasta alcanzar el límite o encontrar el timestamp. La búsqueda exacta compara el timestamp encontrado y devuelve `undefined` si no hay coincidencia. Leer el payload añade el coste de sus bytes y de la E/S correspondiente.

La complejidad de búsqueda exacta no es O(1): v1 favorece un índice pequeño y recorridos eficientes sobre una tabla hash por cada registro. Si el coste medido de `findExactIndex` no satisface la carga real, se podrá añadir un hash persistente opcional como decisión de formato futura.

## 4. API propuesta

Los nombres son ilustrativos; se deben ajustar a las convenciones del paquete al implementarlo.

```ts
export interface BacktestRecord {
  timeNs: bigint;
  payload: Uint8Array;
}

declare const backtestPositionBrand: unique symbol;
export interface BacktestPosition {
  readonly [backtestPositionBrand]: never;
}

export interface BacktestBatch {
  startIndex: number;
  /** Posición opaca del primer registro no incluido, o del fin del dataset. */
  nextPosition: BacktestPosition;
  timeNs: BigInt64Array;
  offsets: Uint32Array;
  lengths: Uint32Array;
  payloads: Uint8Array;
}

export interface CreateOptions {
  maxPayloadBytes?: number; // predeterminado: 16 MiB
  batchBytes?: number;
  batchRecords?: number;
  indexStride?: number; // máximo de registros entre checkpoints
  indexIntervalBytes?: number; // máximo de bytes de segmento entre checkpoints
}

export interface OpenOptions {
  indexCacheBytes?: number;
  dataCacheBytes?: number;
}

export interface ReadOptions {
  fromTime?: bigint;       // inclusivo
  toTime?: bigint;         // exclusivo
  startIndex?: number;     // inclusivo
  endIndex?: number;       // exclusivo
  startPosition?: BacktestPosition; // continuación opaca para rangos por tiempo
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
  findExactIndex(timeNs: bigint): Promise<number | undefined>;
  seekExact(timeNs: bigint): Promise<BacktestPosition | undefined>;
  lowerBoundTime(timeNs: bigint): Promise<number>;
  readBatch(options?: ReadOptions): Promise<BacktestBatch>;
  readBatches(options?: ReadOptions): AsyncIterable<BacktestBatch>;
  close(): Promise<void>;
}
```

La creación y apertura se exponen como funciones del paquete, por ejemplo `createBacktestDb(path, options)` y `openBacktestDb(path, options)`. La apertura acepta `OpenOptions` para limitar las cachés del índice y los datos. Los defaults se fijarán mediante benchmarks.

### Contrato de lotes

- La entrada de `appendBatch` se consume una sola vez; no se retiene el lote completo si puede escribirse por partes.
- `appendBatch` no confirma datos. Los registros aceptados permanecen pendientes hasta `commit()`. Un fallo de iteración o validación no publica registros; el comportamiento de rollback de la llamada debe quedar definido antes de implementar la API. Como política segura por defecto, tras un fallo el escritor entra en estado fallido, rechaza más escrituras y commits, y debe cerrarse sin confirmar.
- Si cada lote debe ser una unidad independiente, el llamador invoca `commit()` después de `appendBatch()`. Confirmar cada lote puede aumentar la latencia por sincronización; se pueden confirmar varios lotes juntos si se acepta que se hagan visibles y durables en grupo.
- El escritor controla el buffer por bytes además de por número de registros.
- Las lecturas se limitan por `maxBatchBytes` y `maxBatchRecords`. `maxBatchBytes` limita la memoria materializada del lote, incluidos payloads y arrays de columnas. Un registro que por sí solo supere el límite, pero respete `maxPayloadBytes`, se devuelve como el único registro de ese lote.
- Como `offsets` usa `Uint32Array`, el payload concatenado de un lote no puede superar `2^32 - 1` bytes.
- `offsets[i]` y `lengths[i]` identifican el payload `i` dentro de `payloads`.
- El payload devuelto por defecto pertenece al lote y no debe depender de que el lector mantenga abierta una vista interna reutilizable.
- Los límites por timestamp y por índice no pueden combinarse en una misma llamada. `startPosition` es una continuación opaca del lector, no un filtro de índice; puede acompañar límites por timestamp y solo es una pista de inicio segura que no debe cambiar la semántica del rango.
- Un resultado vacío se representa con arrays vacíos, no con error.
- `BacktestPosition` es opaca y está ligada a la instancia/snapshot del lector que la produjo; el consumidor no inspecciona ni construye offsets físicos. `seekExact(T)` devuelve la posición del registro exacto. Cada lote devuelve `nextPosition`, la posición del primer registro no incluido o el token de fin del dataset.
- `readBatches()` es un recorrido hacia delante y conserva el snapshot del lector. Un cursor externo de replay conserva `windowStartNs` y solicita ventanas con `readBatches({ fromTime, toTime, startPosition })`. Si el rango está vacío, el resultado incluye un lote vacío con la posición de continuación, que puede apuntar al primer registro posterior al rango.
- El cursor externo acepta `stepNs` como `bigint` entre `1n` y `86_400_000_000_000n` (un día); el valor predeterminado es `60_000_000_000n` (un minuto). El paso no forma parte del índice ni requiere reconstruirlo.
- Si cambia `stepNs` durante el replay, se invalidan las posiciones cacheadas que ya no coincidan con los límites de ventana y se reposiciona con el índice disperso; no se reconstruye el índice.
- Las ventanas son intervalos semiabiertos `[fromTime, toTime)`. `seekExact(T)` verifica que exista exactamente `T` y carga la ventana inicial `[T, T + stepNs)`; si `T` no existe, no se sustituye silenciosamente por el timestamp siguiente.
- `next()` desplaza el inicio de la ventana en `+stepNs` y carga la nueva ventana; `prev()` lo desplaza en `-stepNs`. Por tanto, tras posicionarse en `T`, la ventana inicial es `[T, T + stepNs)`, la siguiente es `[T + stepNs, T + 2 * stepNs)` y la anterior es `[T - stepNs, T)`. Los límites semiabiertos evitan duplicar u omitir registros entre ventanas adyacentes.
- `next()` reutiliza `nextPosition` de la ventana anterior para continuar sin volver a buscar desde el root del índice. `prev()` usa una posición de límite previamente conservada cuando está disponible; si no, busca el inicio temporal de la ventana con el índice disperso y lee hacia delante. El cursor mantiene una caché pequeña y limitada de posiciones de ventanas recientes, nunca el dataset completo.
- Una ventana vacía no es un error y una ventana que alcanza un extremo del dataset puede ser parcial. Los límites se calculan con `bigint` y se recortan al dominio de timestamps `[INT64_MIN, INT64_MAX + 1n)`; `INT64_MAX + 1n` se permite como límite superior exclusivo. Nunca deben desbordar ni envolver.
- El cursor conserva `windowStartNs`, `stepNs` y posiciones opacas de continuación, no offsets físicos como estado público. Cada ventana se procesa por lotes; su coste es O(log C + S + R) para una búsqueda inicial o una ventana previa no cacheada, más los bytes leídos. Las ventanas contiguas hacia delante reutilizan la posición y no repiten la búsqueda del índice. Un paso de 1 ns puede devolver como máximo un registro por la unicidad de timestamps; una ventana de un día puede contener muchos registros y debe seguir leyéndose en lotes.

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

V1 usa un **índice ordenado disperso paginado**. Cada checkpoint contiene, como mínimo:

```text
timeNs: int64 signed
rowIndex: uint64
segmentId: uint32 (o el ancho fijado por el formato)
recordOffset: uint64
```

La ubicación física del checkpoint es necesaria: como los registros tienen longitud variable, `rowIndex` por sí solo no permite llegar al registro sin recorrer datos anteriores. Los checkpoints se generan al alcanzar el primero de estos límites: `indexStride` registros o `indexIntervalBytes` bytes de segmento. Esto acota tanto el número de encabezados que se inspeccionan como la distancia física entre checkpoints, incluso con payloads de tamaños distintos; el intervalo físico puede exceder el límite de bytes por, como máximo, un registro.

Los checkpoints se almacenan en páginas ordenadas y con una estructura jerárquica de búsqueda, para no hacer una búsqueda lineal ni cargar el índice completo en memoria. Desde el checkpoint apropiado se inspeccionan los encabezados en orden, saltando payloads según su longitud. Cada checkpoint y página incluye versión y checksum. El índice se mantiene en disco; sus páginas y las de datos usan cachés limitadas y configurables.

La búsqueda cuesta O(log C + S), donde C es el número de checkpoints y S el máximo de registros examinados desde el checkpoint. Después de posicionarse, rangos y lotes avanzan secuencialmente. El índice contiene una entrada por cada `indexStride` registros como máximo, y puede tener más entradas si se alcanza antes el límite de bytes.

Como referencia de dimensionamiento —no como garantía—, con registros físicos de 64 bytes de media, 500 GB contienen aproximadamente 7.8 mil millones de registros. Checkpoints de 32 bytes cada 256 registros ocuparían cerca de 1 GB, antes de considerar checkpoints adicionales por el límite de bytes. El tamaño real depende del número y la distribución de tamaños de los registros.

No se incluye un hash persistente por defecto. Un hash `timeNs -> (rowIndex, segmentId, recordOffset)` podría reducir el coste esperado del seek exacto a O(1), pero su presupuesto estimado es de 24–40 bytes por registro y añade trabajo de actualización por commit. Solo se añadirá si benchmarks de búsquedas exactas demuestran que el índice disperso no satisface los objetivos.

## 6. Escritura y commits

`append` y `appendBatch` validan que:

- `timeNs` sea `bigint` dentro del intervalo signed int64.
- El timestamp sea estrictamente mayor que el último timestamp aceptado, incluyendo el último registro pendiente.
- El payload sea un `Uint8Array` y no supere `maxPayloadBytes`.

El escritor agrupa escrituras por bytes y registros. Los límites de lote controlan el uso de memoria y la cantidad de llamadas de E/S; no implican por sí mismos que los datos sean visibles o durables.

Un `commit()` confirma todos los registros pendientes. El protocolo debe preservar este orden lógico:

1. Escribir completamente los registros y sincronizar los segmentos.
2. Añadir al journal la transacción —generación, límites de segmentos y checkpoints nuevos necesarios para reconstruir el índice—, añadir su marcador de commit y sincronizar el journal.
3. Aplicar los nuevos checkpoints a páginas nuevas del índice ordenado (copy-on-write); sincronizar las páginas y sus directorios.
4. Publicar atómicamente el manifiesto de la nueva generación, incluyendo el root del índice ordenado y los límites visibles de los segmentos. Sincronizar el directorio cuando el sistema de archivos lo permita.
5. Devolver éxito cuando la generación publicada sea durable según el contrato de `fsync` elegido.

Las páginas de índice referenciadas por generaciones publicadas son inmutables. Así, cada lector conserva el root de su snapshot y no observa modificaciones parciales de un commit posterior. Las páginas antiguas solo se pueden reclamar cuando ningún lector puede seguir usándolas.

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
- Un cursor externo queda ligado al lector/snapshot con el que se creó. Las `BacktestPosition` son temporales y no se persisten; para reanudar se guarda la generación, `windowStartNs` y `stepNs`, y se reconstruye la posición con un seek al reabrir.
- `close()` libera handles, locks y cachés. Debe ser idempotente.
- El cierre sin `commit()` descarta la visibilidad de los datos pendientes; el comportamiento exacto de los bytes residuales se resuelve mediante recuperación.
- La API distingue “flush” de buffers y “commit” visible/durable; no se debe usar ambos términos como sinónimos.

## 8. Errores y validación

La biblioteca debe rechazar explícitamente:

- Timestamps que no sean `bigint`, que salgan de int64, que estén repetidos o que no sean crecientes.
- Un `stepNs` de replay que no sea `bigint` o no esté en el intervalo inclusivo de `1n` a `86_400_000_000_000n`.
- Una `BacktestPosition` creada por otro lector o perteneciente a otra generación/snapshot.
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
- Búsqueda exacta al principio, centro, final y para claves ausentes; `findExactIndex` debe devolver el índice correcto y verificar igualdad, no solo el límite inferior.
- Replay desde un seek exacto con pasos de 1 ns, 1 minuto y 1 día; incluir ventanas que cruzan segmentos, no contienen registros o caen en los límites del dataset.
- Verificar que ventanas semiabiertas adyacentes no repitan ni omitan registros y que `prev()` devuelva los registros en orden cronológico.
- Verificar que `nextPosition` continúe la lectura de ventanas adyacentes sin volver a buscar desde el índice, incluyendo ventanas vacías, y que un token de otro snapshot se rechace.
- Rangos inclusivos/exclusivos, lotes cruzando límites de segmento y el último lote parcial.
- Límite de memoria de lectura/escritura bajo cargas largas, incluidos datasets mucho mayores que la RAM; medir RSS además de throughput.
- Fallos simulados entre fases del commit y recuperación repetida.
- Dos escritores concurrentes: el segundo debe fallar limpiamente o esperar según la política implementada.
- Corrupción/truncamiento de segmentos, journal, manifiesto e índices.

Los benchmarks deben separar append, commit por lote, lectura secuencial, rangos, búsquedas exactas aleatorias, ventanas de replay y apertura/recovery. Deben probar distintos tamaños y distribuciones de payload, reportar throughput, latencias p50/p95 y memoria, y medir el número de páginas/encabezados leídos por seek. También deben medir ventanas adyacentes hacia delante y navegación hacia atrás con posiciones cacheadas y no cacheadas. Se comparará con un hash opcional solo si el coste de búsqueda dispersa es un cuello de botella.

## 10. Relación con `bin/shared/dataset-db`

`dataset-db` ya aporta patrones útiles: manejo de `bigint`, validación de rangos, lectura/escritura completa de buffers, caché de bloques, lotes, metadatos y pruebas de archivos dañados.

`backtest-db` debe ser un paquete y formato independiente. No debe reutilizar el formato OHLCV fijo de 48 bytes ni cambiar su compatibilidad. Se pueden reutilizar helpers probados si no acoplan el nuevo paquete al esquema de OHLCV.

## 11. Decisiones pendientes antes de fijar el formato binario

1. ¿Se necesita el hash persistente para cumplir latencias de seek exacto, o basta el índice disperso con `indexStride` e `indexIntervalBytes` medidos?
2. ¿Qué valores iniciales de lote, segmento, caché y límites entre checkpoints se elegirán tras medir cargas reales?
3. ¿Qué garantías de durabilidad se esperan por defecto: cada `commit()` con `fsync`, o un modo de menor latencia configurable?
4. ¿Se requiere comprimir payloads? La propuesta deja v1 sin compresión para preservar escritura y acceso aleatorio sencillos.
5. ¿Qué algoritmo y endianess tendrá el checksum? El formato mostrado aún no los fija.
6. ¿Se necesita importar registros desordenados? La propuesta los rechaza en v1 para conservar la semántica y eficiencia de rangos.
