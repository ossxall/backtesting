# Especificación de `backtest-db`

## 1. Objetivo

Definir un formato binario append-only para almacenar registros de backtest y
resultados. El formato debe permitir escribir y leer por lotes, buscar un
registro por su timestamp y avanzar o retroceder eficientemente entre
registros.

Esta especificación describe el formato y el comportamiento esperado; no fija
una implementación o lenguaje concreto.

## 2. Modelo de datos

Cada registro lógico contiene:

| Campo | Tipo | Descripción |
|---|---|---|
| `timeNs` | entero con signo de 64 bits | Tiempo en nanosegundos desde Unix epoch UTC. |
| `payload` | bytes opacos | Datos definidos por la aplicación; máximo 16 MiB por registro. |

El payload puede tener cero bytes. El formato no interpreta ni transforma el
payload y no aplica compresión.

## 3. Orden y unicidad de timestamps

Los registros deben estar ordenados por `timeNs` estrictamente creciente:

```text
record[i].timeNs > record[i - 1].timeNs
```

La regla aplica entre registros del mismo lote y entre lotes consecutivos. Un
timestamp igual al último timestamp confirmado, o menor que este, se rechaza.
Por tanto, cada archivo contiene como máximo un registro por timestamp.

`appendBatch` debe rechazar un lote que contenga timestamps repetidos o que no
estén en orden estrictamente creciente, así como uno cuyo primer timestamp no
sea mayor que el último timestamp confirmado. El rechazo no confirma ninguno
de los registros del lote. Los registros con timestamps repetidos no se
combinan automáticamente.

Quien escribe debe ordenar los registros antes de añadirlos. Si la aplicación
produce varios resultados para el mismo instante, debe combinarlos en un único
payload para ese timestamp o definir una versión futura del formato con una
clave secundaria.

La unicidad permite que la búsqueda exacta devuelva como máximo un registro y
evita ambigüedades en `next()` y `prev()`.

## 4. Archivos

Cada base de datos consta de:

- Un archivo de datos, por ejemplo `backtest.bin` o `result.bin`.
- Un índice derivado y reconstruible, por ejemplo `backtest.idx` o
  `result.idx`.

El archivo `.bin` es la fuente de verdad. El índice no contiene payloads y se
puede reconstruir recorriendo los lotes confirmados del archivo de datos.

Todos los enteros del formato se codifican en little-endian. El archivo de
datos empieza con una cabecera que identifica el formato y su versión. Una
implementación debe rechazar versiones no compatibles y no debe interpretar
datos reservados como registros.

## 5. Codificación de registros

Cada registro se almacena como un frame:

```text
+----------------------+-------------------------------+
| Campo                | Tamaño                        |
+----------------------+-------------------------------+
| frameLength          | u32                           |
| timeNs               | i64                           |
| payloadLength        | u32                           |
| payload              | payloadLength bytes           |
| recordChecksum       | u32 (CRC32C)                  |
+----------------------+-------------------------------+
```

`frameLength` indica el número de bytes que siguen a ese campo dentro del
frame. Incluye `timeNs`, `payloadLength`, `payload` y `recordChecksum`.
`payloadLength` debe estar entre 0 y 16 MiB. El checksum cubre `timeNs`,
`payloadLength` y `payload`.

El frame tiene longitud variable, pero sus límites pueden encontrarse sin
interpretar el payload.

## 6. Lotes y append-only

El archivo de datos contiene una secuencia de lotes. Cada lote tiene:

1. Un marcador de inicio, identificador de lote y cantidad esperada de
   registros.
2. Los frames de sus registros, en orden creciente de `timeNs`.
3. Un marcador de commit con identificador, cantidad de registros, longitud y
   checksum del lote.

Un lote solo se considera confirmado si su marcador de commit está completo y
sus checksums y cantidades son válidos. Los lectores solo exponen registros de
lotes confirmados.

`appendBatch(records)` añade el lote al final del archivo. Valida los límites
de payload y el orden estricto de timestamps, incluyendo la comparación con el
último registro confirmado. Un lote vacío es una operación sin efecto.

Los registros confirmados de una base de datos válida nunca se actualizan ni
se eliminan individualmente. Si ocurre un fallo antes del commit, la cola
incompleta no es visible y puede descartarse durante la recuperación; los lotes
confirmados anteriores permanecen válidos. La política del motor para descartar
la salida completa de una ejecución fallida se define en la sección 9.
Una llamada de append se considera exitosa después de que el commit del lote
haya sido persistido según la política de durabilidad de la implementación.

Se permite un único escritor por archivo. Los lectores concurrentes solo
deben observar lotes completos; pueden actualizar su vista cuando el escritor
confirme nuevos lotes.

## 7. Índice y operaciones de búsqueda

El índice contiene una entrada fija por cada registro confirmado:

```text
timeNs       i64
recordOffset u64   # offset del frame en el archivo .bin
ordinal      u64   # posición del registro, empezando en cero
```

Las entradas están ordenadas por `timeNs`. La búsqueda binaria de una entrada
por timestamp tiene coste `O(log N)`, donde `N` es el número de registros.
`next()` y `prev()` avanzan o retroceden un ordinal y usan el offset del índice
para leer el frame correspondiente.

El índice puede mantenerse en memoria o mapearse a memoria. Si falta, está
incompleto o no coincide con los lotes confirmados, se reconstruye desde el
archivo `.bin`; nunca se usa para exponer registros no confirmados.

## 8. API lógica

La implementación debe ofrecer operaciones equivalentes a:

```text
appendBatch(records)
readBatch(cursor, maxRecords, maxBytes)
findExact(timeNs) -> record o not-found
first() -> record/cursor o EOF
last() -> record/cursor o EOF
next(cursor) -> record/cursor o EOF
prev(cursor) -> record/cursor o EOF
```

- `findExact(timeNs)` devuelve el único registro con ese tiempo o
  `not-found`.
- Un cursor identifica de manera estable un registro dentro del mismo
  archivo. `next` y `prev` no deben escanear desde el principio.
- `readBatch` devuelve registros en orden temporal y no divide un registro.
  `maxRecords` y `maxBytes` limitan el lote; si el primer registro excede
  `maxBytes`, puede devolverse ese único registro para garantizar progreso.
- Al alcanzar el principio o el final, `prev` o `next` devuelve `EOF`.

## 9. Flujo del motor de backtest

1. El motor abre `backtest.bin` y obtiene un cursor inicial.
2. Lee el siguiente lote con `readBatch`.
3. Procesa sus registros.
4. Ordena los resultados por `timeNs` y los añade con `appendBatch` a
   `result.bin`. Los resultados deben tener timestamps únicos y estrictamente
   crecientes respecto a los ya escritos.
5. Repite hasta que la lectura devuelva `EOF`.

Cada archivo mantiene su propio índice y secuencia de commits. No existe una
transacción atómica que abarque simultáneamente el lote de entrada y el lote
de salida.

Una ejecución no es reanudable. Ante cualquier fallo que interrumpa el
backtest, el motor debe descartar todos los resultados y el progreso generados
por esa ejecución, incluidos los archivos de salida, sus índices y cualquier
checkpoint, e iniciar una nueva ejecución desde el primer registro de la
entrada. Los datos fuente de entrada no se modifican ni se descartan.

## 10. Errores mínimos

La implementación debe informar claramente de:

- Payload mayor que 16 MiB.
- Timestamp repetido o menor que el último timestamp confirmado.
- Archivo, cabecera o versión inválidos.
- Frame o lote truncado/corrupto, o checksum incorrecto.
- Fallo de lectura, escritura o persistencia.
- Cursor inválido o perteneciente a otro archivo.
