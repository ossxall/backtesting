# Propuestas de mejora

## Handlers de estrategia por cierre de timeframe

### Estado

Propuesta de diseño; no forma parte de la API actual del motor. Este diseño
define `onTimeframeClose` como el único mecanismo de ejecución de una estrategia:
no usa `run` ni `evaluateOn`. La identidad y la versión de la estrategia son
responsabilidad del servicio `/strategies`, no del motor.

### Objetivo

Permitir lógica distinta por timeframe sin que cada estrategia tenga que
inspeccionar `isNewCandle` para identificar qué cierre provocó la evaluación.
El handler del timeframe que cerró recibe sus indicadores directamente y
conserva acceso a los snapshots cerrados de los demás timeframes para hacer
confirmaciones multi-timeframe.

### Sintaxis propuesta

Cada handler debe declarar obligatoriamente el mismo contexto:
`({ candle, indicators, timeframes, index, decisionTime })`.

```ts
const onTimeframeClose = {
  "30m": ({ candle, indicators, timeframes, index, decisionTime }) => {
    // `candle` e `indicators` corresponden a 30m.
    const rsi30m = indicators.get("RSI_FINAL_V1");
    const previous30m = rsi30m.previous?.rsi;
    const current30m = rsi30m.current?.rsi;

    // Último snapshot cerrado de 1h en decisionTime.
    const frame1h = timeframes.get("1h");
    if (!frame1h || frame1h.candle === null) return;

    const current1h =
      frame1h.indicators.get("RSI_FINAL_V1").current?.rsi;

    if (
      typeof previous30m !== "number" ||
      !Number.isFinite(previous30m) ||
      typeof current30m !== "number" ||
      !Number.isFinite(current30m) ||
      typeof current1h !== "number" ||
      !Number.isFinite(current1h)
    ) {
      return;
    }

    if (previous30m <= 30 && current30m > 30 && current1h > 50) {
      return { action: "BUY" };
    }
  },

  "1h": ({ candle, indicators, timeframes, index, decisionTime }) => {
    const rsi1h = indicators.get("RSI_FINAL_V1");
    const previous1h = rsi1h.previous?.rsi;
    const current1h = rsi1h.current?.rsi;

    if (
      typeof previous1h !== "number" ||
      !Number.isFinite(previous1h) ||
      typeof current1h !== "number" ||
      !Number.isFinite(current1h)
    ) {
      return;
    }

    if (previous1h >= 70 && current1h < 70) {
      return { action: "SELL" };
    }
  },
};
```

La firma destructurada indicada es obligatoria en todos los handlers, aunque
alguno no utilice todos los campos. El código de estrategia entregado para
ejecución consta únicamente de la declaración `onTimeframeClose` con este
formato; no se envuelve en `definition` ni incluye `id`, `version`, `run`,
`evaluateOn`, `requires` u otra metadata. El servicio `/strategies` gestiona la
identidad y la versión fuera del código y las asocia con las decisiones.

Los indicadores deben estar disponibles en cada timeframe donde se lean. Por
ejemplo, si un handler consulta `RSI_FINAL_V1` en `30m` y otro lo consulta en
`1h`, el indicador debe estar disponible en ambos timeframes. La estrategia
únicamente consulta los indicadores mediante `indicators` o
`timeframes.get(<timeframe>).indicators`; no declara sus dependencias. La
configuración y disponibilidad de los indicadores se resuelven fuera del código
de la estrategia mediante los mecanismos existentes. Esta propuesta no añade
una sintaxis para declarar esas dependencias.

### Ejemplo mínimo con `30m` y `1h`

```ts
const onTimeframeClose = {
  "30m": ({ candle, indicators, timeframes, index, decisionTime }) => {},

  "1h": ({ candle, indicators, timeframes, index, decisionTime }) => {},
};
```

Si cierra solo `30m`, se ejecuta el handler `"30m"`; si cierra solo `1h`, se
ejecuta `"1h"`. Si ambos cierran en el mismo paso, se ejecutan ambos una vez
cada uno, en el orden fijo de `TIMEFRAMES`, y reciben los snapshots disponibles
en el mismo `decisionTime`. Cada handler recibe `candle` e `indicators` de su
propio timeframe y puede consultar los demás mediante `timeframes`.

El orden actual de `TIMEFRAMES` es `1m`, `3m`, `5m`, `15m`, `30m`, `1h`, `2h`,
`4h`, `6h`, `8h`, `12h`, `1d`, `3d`, `1w`. Por tanto, si cierran juntos,
`"30m"` se ejecuta antes que `"1h"`.

Tal como está escrito el ejemplo, los cuerpos no retornan ningún valor, por lo
que no generan decisiones. Un handler genera una decisión al retornar un objeto
serializable con esta forma:

```ts
type StrategyDecision = {
  action: "BUY" | "SELL" | "HOLD";
};
```

`BUY` y `SELL` son señales direccionales; `HOLD` es una señal explícita de no
cambiar la posición. Son señales, no órdenes: su interpretación y ejecución
corresponden a una capa externa. Si ambos handlers retornan una decisión en el
mismo paso, ambas se conservan como decisiones independientes, aunque compartan
el mismo `index`.

### Contrato del contexto

Cada handler recibe:

- `candle`: vela recién cerrada del timeframe del handler; no es `null`.
- `indicators`: snapshots de indicadores del timeframe del handler; equivale a
  los indicadores de `timeframes.get(<timeframe del handler>)`.
- `timeframes`: mapa de los últimos snapshots cerrados disponibles para todos
  los timeframes soportados, incluido el timeframe del handler. Antes del primer
  cierre de un timeframe, su snapshot permanece en el mapa con `candle: null`;
  no se crea una vela artificial.
- `index`: índice de la vela base cuyo cierre corresponde a esta evaluación y
  donde se registra la decisión. Actualmente la granularidad base es `1m`, por
  ser la del único dataset disponible. No es necesariamente igual a
  `candle.index`.
- `decisionTime`: instante de evaluación/cierre en milisegundos desde epoch.

Al consultar otro timeframe se obtiene su último valor cerrado disponible en
`decisionTime`. El snapshot del timeframe que cierra en ese instante sí está
disponible para todos los handlers disparados en ese paso. Leer otro timeframe
no hace que el handler espere a su próximo cierre ni provoca una evaluación
adicional. Esto mantiene la evaluación causal y evita leer velas futuras.

En cada snapshot, `current` corresponde a la última vela cerrada de ese
timeframe y `previous` a la vela cerrada inmediatamente anterior del mismo
timeframe, no a la evaluación previa de 1m.

### Semántica de ejecución

- Solo se admiten claves pertenecientes a los timeframes soportados por el motor.
- El mapa debe contener al menos un handler. Sus claves determinan exactamente
  qué cierres disparan evaluaciones.
- La unión de las claves funciona como condición OR para activar la estrategia:
  si cierra cualquiera de esos timeframes, se ejecuta su handler. El OR no
  selecciona un único handler; si cierran varios timeframes en el mismo paso, se
  ejecuta una vez cada handler coincidente.
- Los handlers que coincidan en el mismo paso se ejecutan en el orden fijo
  declarado por `TIMEFRAMES`, de forma secuencial, no en paralelo. Todos reciben
  los snapshots correspondientes al mismo `decisionTime`.
- Los handlers son síncronos: no pueden ser `async` ni devolver una promesa. El
  motor consume directamente el valor que retorna cada handler.
- Cada handler puede producir como máximo una decisión por cierre. Si necesita
  emitir otra señal en un cierre posterior, se evaluará en la siguiente ejecución
  de ese handler.
- `return;` (`undefined`) significa que no hay decisión. Cualquier otro retorno
  debe ser un objeto serializable con `action` igual a `BUY`, `SELL` o `HOLD`;
  cualquier otra forma o valor de `action` es inválido.
- Cada resultado debe conservar el timeframe disparador, el índice de la vela
  base y el valor. Cada decisión persistida también incluye `strategyId` y
  `strategyVersion`. El servicio `/strategies` asocia esos metadatos con los
  resultados; el motor no asigna ni gestiona la identidad de la estrategia.
- Si un handler lanza un error, el backtest falla y el error se propaga; los
  handlers siguientes de ese paso no se ejecutan.
- La persistencia y el replay deben conservar todas las decisiones simultáneas,
  distinguiendo las que provienen de timeframes distintos aunque coincidan en el
  mismo índice. No deben agruparse únicamente por estrategia.
- Las decisiones simultáneas son independientes; si una aplicación necesita
  arbitrar señales, esa prioridad se define fuera de este contrato.

### Persistencia y pruebas requeridas

La implementación debe actualizar el esquema de persistencia y su migración para
conservar `strategyId`, `strategyVersion`, el timeframe disparador, el
índice de la vela base y el valor de cada decisión. La asociación con el ID y la
versión de la estrategia corresponde al servicio `/strategies`, no al motor.
También debe actualizar la validación del resultado del worker y el formato de
replay para preservar varias decisiones del mismo índice y su asociación con la
estrategia.

El replay debe representar la ejecución completa del backtest a la granularidad
del dataset base: un frame ordenado por cada vela base procesada, incluso si en
ese paso no se produjo ninguna decisión. La granularidad no debe quedar fijada
permanentemente a `1m`; actualmente es `1m` porque es la del único dataset
disponible. No se deben inventar frames para velas ausentes del dataset.

Cada frame de replay debe incluir, como mínimo:

- El índice y el timestamp de la vela base, junto con la vela procesada.
- Una lista `decisions`, que puede estar vacía y debe conservar todas las
  decisiones del paso, incluidas las simultáneas. Cada decisión conserva su
  timeframe disparador, `strategyId`, `strategyVersion` y valor.
- El estado observable del backtest después de procesar el paso, incluyendo
  órdenes, ejecuciones, saldo, posiciones, equity y costes cuando apliquen.

El replay debe guardar también metadatos suficientes para identificar y
reproducir el resultado: dataset y granularidad, rango procesado, estrategia y
versión, configuración del backtest y versión del motor. Los indicadores y
otros valores derivados pueden recalcularse en vez de persistirse solo si el
recálculo es reproducible con esas versiones y datos; si el replay debe
mostrarlos sin recalcular, deben persistirse.

Las pruebas deben cubrir, como mínimo, un frame por cada vela base procesada,
incluidos los pasos sin decisiones; conservación del estado y metadatos del
replay; cierres simultáneos de varios timeframes; orden determinista; snapshots
sin vela cerrada; disponibilidad del cierre exacto en `decisionTime`; ausencia
de lectura futura y atribución correcta de decisiones al timeframe disparador.
También deben verificar que un handler no emite más de una decisión por cierre y
que un error en cualquier handler falla el backtest.

## Rechazo de huecos en el dataset y el resampleo

**Importancia: importante**

### Estado

Propuesta de validación fail-fast para el motor de backtesting.

### Requisito

El motor debe rechazar con un error cualquier dataset defectuoso cuyos huecos
puedan afectar la granularidad raw o los timeframes resampleados que participan
en el backtest. En la granularidad raw actual de `1m`, las velas consecutivas
deben tener timestamps separados exactamente por un minuto. Cada ventana de un
timeframe resampleado que el backtest deba procesar debe contar con todas sus
velas raw constituyentes.

La detección no debe reparar ni alterar los datos para permitir la ejecución:

- No insertar velas sintéticas, interpolar valores ni arrastrar valores
  anteriores para rellenar huecos.
- No borrar, filtrar, reordenar ni modificar las velas del dataset de entrada.
- No descartar silenciosamente buckets incompletos durante el resampleo.
- No continuar ni persistir un backtest parcial después de detectar el defecto.

Si la validación raw o el resampleo detecta un hueco que afecta la ejecución, el
motor debe fallar con un error claro antes de producir resultados del backtest.
La validación debe detectar el problema y detenerse; no debe cambiar el dataset
ni transformar el resampleo para ocultarlo.
