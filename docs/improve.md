# Propuestas de mejora

## Handlers de estrategia por cierre de timeframe

### Estado

Propuesta de diseño; no forma parte de la API actual del motor. Este diseño
define `onTimeframeClose` como el único mecanismo de ejecución de una estrategia:
no usa `run` ni `evaluateOn`.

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
export const definition = {
  id: "rsi-mtf",
  version: "1.0.0",

  onTimeframeClose: {
    "30m": ({ candle, indicators, timeframes, index, decisionTime }) => {
      // `candle` e `indicators` corresponden al timeframe del handler: 30m.
      // `index` identifica la vela 1m donde se registra esta evaluación.
      // `decisionTime` es el instante de cierre, en milisegundos desde epoch.
      const rsi30m = indicators.get("RSI_FINAL_V1");
      const previous30m = rsi30m.previous?.rsi;
      const current30m = rsi30m.current?.rsi;

      // `timeframes` permite consultar el último snapshot cerrado de 1h
      // disponible en `decisionTime`.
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
        return { action: "BUY" };
      }
    },

    "1h": ({ candle, indicators, timeframes, index, decisionTime }) => {
      // La firma del handler es obligatoria aunque no use todos sus campos.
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
  },
};
```

La firma destructurada indicada es obligatoria en todos los handlers, aunque
alguno no utilice todos los campos. No se declaran `run`, `evaluateOn` ni una
propiedad `requires`.

Los indicadores deben estar disponibles en cada timeframe donde se lean. Por
ejemplo, este diseño requiere `RSI_FINAL_V1` tanto en `30m` como en `1h`; esta
propuesta no introduce una sintaxis nueva para declarar esas dependencias.

### Contrato del contexto

Cada handler recibe:

- `candle`: vela recién cerrada del timeframe del handler.
- `indicators`: snapshots de indicadores del timeframe del handler; equivale a
  los indicadores de `timeframes.get(<timeframe del handler>)`.
- `timeframes`: mapa de los últimos snapshots cerrados disponibles para todos
  los timeframes soportados, incluido el timeframe del handler. Antes del primer
  cierre de un timeframe, su snapshot no tiene vela cerrada.
- `index`: índice de la vela de `1m` cuyo cierre corresponde a esta evaluación
  y donde se registra la decisión. No es necesariamente igual a `candle.index`.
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
  declarado por `TIMEFRAMES`. Todos reciben los snapshots correspondientes al
  mismo `decisionTime`.
- `return;` (`undefined`) significa que no hay decisión. Cualquier resultado de
  decisión debe ser serializable.
- Cada decisión incluye el timeframe disparador, además del índice 1m, el ID de
  la estrategia y el valor. La identidad de persistencia debe distinguir
  decisiones del mismo índice e ID de estrategia cuando provienen de timeframes
  distintos.
- El replay debe conservar y exponer todas las decisiones simultáneas, sin
  agruparlas únicamente por ID de estrategia.
- Las decisiones simultáneas son independientes; si una aplicación necesita
  arbitrar señales, esa prioridad se define fuera de este contrato.

### Persistencia y pruebas requeridas

La implementación debe actualizar el esquema de persistencia y su migración para
incluir el timeframe disparador en la identidad de una decisión. También debe
actualizar la validación del resultado del worker y el formato de replay para
preservar varias decisiones del mismo índice.

Las pruebas deben cubrir, como mínimo, cierres simultáneos de varios timeframes,
orden determinista, snapshots sin vela cerrada, disponibilidad del cierre exacto
en `decisionTime`, ausencia de lectura futura y atribución correcta de decisiones
al timeframe disparador.
