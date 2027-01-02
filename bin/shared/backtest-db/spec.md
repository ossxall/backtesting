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

### 4.1 Codificación de la versión 1

Para interoperabilidad, la versión 1 fija estas cabeceras y marcadores:

```text
Cabecera de datos (32 bytes):
  0..3   "BTDB"
  4..5   versión u16 = 1
  6..7   tamaño de cabecera u16 = 32
  8..23  identificador aleatorio del archivo (16 bytes)
  24..31 reservado, todo cero

Inicio de lote (20 bytes):
  0..3   "BTBS"
  4..11  identificador de lote u64, desde cero y consecutivo
  12..15 cantidad esperada u32, mayor que cero
  16..19 reservado, todo cero

Commit de lote (28 bytes):
  0..3   "BTBC"
  4..11  identificador de lote u64
  12..15 cantidad de registros u32
  16..23 longitud u64 de todos los frames del lote
  24..27 checksum CRC32C del inicio de lote y todos sus frames
```

El CRC32C usa el polinomio reflejado `0x82F63B78`, valor inicial
`0xFFFFFFFF` y XOR final `0xFFFFFFFF`. Incluye los bytes completos del inicio
de lote y de cada frame, en el orden almacenado. La cabecera de datos y el
marcador de commit no forman parte de ese checksum.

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
readBatch(cursor, maxRecords, maxBytes) -> { records: [{ record, cursor }], nextCursor }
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

### 8.1 Semántica de `readBatch` y cursores

Para que un consumidor pueda avanzar por un archivo sin saltar ni repetir
registros:

- `cursor` identifica el primer registro que se intentará leer y se incluye en
  el resultado.
- La respuesta contiene cada registro con su cursor y `nextCursor`, que
  identifica el primer registro que no se devolvió. Si no quedan registros
  confirmados, `nextCursor` es `EOF`. Un lote vacío devuelve `EOF` como
  `nextCursor`.
- El consumidor continúa pasando `nextCursor` a la siguiente llamada. Los
  cursores siguen siendo válidos mientras el archivo no se reemplace; un cursor
  de otro archivo se rechaza.
- `maxRecords` y `maxBytes` deben ser mayores que cero. `maxBytes` cuenta el
  tamaño serializado de los frames devueltos, sin contar el índice ni los
  metadatos de lote. Si el primer frame excede `maxBytes`, se devuelve ese
  frame solo.
- La lectura solo incluye registros de lotes confirmados. Un lote nunca divide
  un registro ni mezcla registros no confirmados.

El índice de la versión 1 usa una cabecera de 32 bytes (`"BTIX"`, versión u16,
tamaño u16, el identificador de archivo de 16 bytes y cantidad u64), seguida
de las entradas de 24 bytes de la sección 7:

```text
  0..3   "BTIX"
  4..5   versión u16 = 1
  6..7   tamaño de cabecera u16 = 32
  8..23  identificador de archivo de la cabecera de datos
  24..31 cantidad de entradas u64
```

En estado estable, el índice corresponde exactamente a los registros
confirmados. Durante un append puede contener temporalmente entradas del lote
en curso; los lectores deben limitarse al prefijo confirmado y nunca exponer
esas entradas. La recuperación vuelve a generar un índice exacto desde el
archivo `.bin`.

## 9. Flujo del motor de backtest

### 9.1 Preparación de datasets grandes

La conversión de CSV a `.bin` es responsabilidad de la aplicación; el formato
no define una codificación CSV ni un mapeo de columnas. Para fuentes grandes,
el importador debe leer el CSV de forma incremental, convertir filas a
`(timeNs, payload)` y llamar a `appendBatch` con lotes acotados. No necesita
cargar el CSV ni el `.bin` completos en memoria.

El importador debe validar el límite de 16 MiB por payload y el orden temporal
estrictamente creciente exigido por `appendBatch`. Si el CSV no está ordenado
por `timeNs`, debe ordenarse antes de escribir (por ejemplo, mediante
ordenamiento externo); las filas con el mismo timestamp deben combinarse en un
payload o rechazarse. El formato no las combina automáticamente.

Para una ejecución finita, la conversión debe haber terminado y todos sus
lotes deben estar confirmados antes de que el motor empiece a leer la entrada.
La aplicación debe coordinar esa finalización; el formato no incluye una marca
de «dataset completo». Así, el `EOF` de la ejecución representa el final de la
entrada y no simplemente el final temporal de los datos confirmados hasta ese
momento.

Los offsets y ordinales del índice son `u64`; el formato no fija un tamaño
máximo agregado para el archivo. La implementación sigue limitada por el
sistema operativo y el filesystem. Cada registro añade al menos 20 bytes de
frame además del payload, y cada entrada del índice ocupa 24 bytes, sin contar
cabeceras ni metadatos de lotes. La implementación puede mantener el índice en
memoria o mapearlo a memoria, como se indica en la sección 7.

1. El motor abre `backtest.bin` y obtiene el cursor inicial con `first()`; si
   devuelve `EOF`, la entrada está vacía.
2. Lee el siguiente lote con `readBatch` y continúa con `nextCursor`.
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
