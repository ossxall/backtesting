# Propuestas de mejora

## Handlers de estrategia por cierre de timeframe

### Estado

Propuesta de diseño; no forma parte de la API actual del motor. Hoy las
estrategias declaran `evaluateOn` y exportan un único `run`.

### Objetivo

Permitir lógica distinta por timeframe sin que cada estrategia tenga que
inspeccionar `isNewCandle` para identificar qué cierre provocó la evaluación.
El handler del timeframe que cerró también recibe sus indicadores directamente,
pero conserva acceso a los snapshots de los demás timeframes para hacer
confirmaciones multi-timeframe.

### Sintaxis propuesta

```ts
export const definition = {
  id: "rsi-mtf",
  version: "1.0.0",

  onTimeframeClose: {
    "30m"({ indicators, timeframes }) {
      // `indicators` corresponde al timeframe que disparó este handler: 30m.
      const rsi30m = indicators.get("RSI_FINAL_V1");
      const previous30m = rsi30m.previous?.rsi;
      const current30m = rsi30m.current?.rsi;

      // `timeframes` permite consultar el último snapshot cerrado de 1h.
      const frame1h = timeframes.get("1h");
      if (!frame1h?.candle) return;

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

      // Señal de 30m confirmada por RSI > 50 en 1h.
      if (previous30m <= 30 && current30m > 30 && current1h > 50) {
        return "BUY";
      }
    },

    "1h"({ indicators }) {
      // Este handler solo se evalúa al cierre de 1h.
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

      if (previous1h >= 70 && current1h < 70) return "SELL";
    },
  },
};
```

Los indicadores requeridos deben estar disponibles en cada timeframe donde se
lean. Por ejemplo, este diseño requiere `RSI_FINAL_V1` tanto en `30m` como en
`1h`.

### Contrato del contexto

Cada handler recibiría un contexto con:

- `timeframe`: timeframe del handler que se está ejecutando.
- `candle`: vela recién cerrada de ese timeframe.
- `indicators`: snapshots de indicadores del timeframe del handler.
- `timeframes`: mapa de los últimos snapshots cerrados disponibles para todos
  los timeframes, incluido el timeframe del handler.
- `index` y `parameters`: el índice de decisión y los parámetros de estrategia
  actuales.

Al consultar otro timeframe se obtiene su último valor cerrado disponible. Leer
un timeframe distinto no hace que el handler espere a su próximo cierre ni
provoca una evaluación adicional. Por ejemplo, el handler de `30m` puede
consultar el último `1h` cerrado, pero solo el handler `"1h"` reacciona al cierre
de `1h`. Esto mantiene la evaluación causal y evita leer velas futuras.

### Semántica de ejecución

- Solo se admiten claves pertenecientes a los timeframes soportados por el
  motor.
- Se ejecuta cada handler cuyo timeframe haya cerrado en el paso de evaluación.
- Si dos timeframes cierran en el mismo paso, se ejecutan ambos una vez en un
  orden determinista. Cada resultado no vacío se registra como una decisión
  independiente; si una aplicación necesita arbitrar señales simultáneas, esa
  prioridad debe definirse explícitamente.
- Conviene incluir el timeframe disparador en los metadatos de cada decisión
  para que los resultados puedan atribuirse al handler correcto.

### Relación con `evaluateOn`

`evaluateOn` declara qué cierres pueden disparar un único `run` compartido. El
mapa `onTimeframeClose` declara qué cierres disparan handlers separados y puede
expresar lógica distinta por timeframe. Por eso ambos pueden cubrir el mismo
conjunto de timeframes, pero no tienen necesariamente la misma semántica cuando
varios cierran a la vez: `evaluateOn` ejecuta `run` una vez en ese paso, mientras
que el mapa ejecutaría cada handler coincidente.

Para una migración compatible, `evaluateOn` podría mantenerse para estrategias
existentes y la nueva API usarse en estrategias con handlers diferenciados. Si
se permitieran ambas propiedades en una misma estrategia, habría que definir su
precedencia o rechazarlas como configuración ambigua.
