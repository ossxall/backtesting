# Mejora: contratos incrementales y visualización de indicadores

## Estado actual

Actualmente, `run` recibe la secuencia completa de velas y la API de gráficos. El compilador lo invoca una vez con `{ ChartGenerator, ohlcvData }` en `bin/indicator-lab/compiler/core/compiler.ts`. La misma interfaz aparece en los tipos, ejemplos y el prompt del agente. En los backtests, `bin/strategy-lab/engine/src/indicators.ts` también invoca cada indicador una sola vez con todos los datos.

La propuesta es cambiar el contrato para que `run` reciba únicamente una vela:

```ts
run({ bar })
```

`bar` contiene exactamente `open`, `high`, `low`, `close`, `volume` y `time`, sin el `index` de las velas internas del motor.

## Diseño recomendado

El ciclo de ejecución tendría dos fases:

1. Recorrer las velas en orden cronológico e invocar `run({ bar })` una vez por vela. Cada llamada devuelve los valores de esa vela y el host los acumula en series alineadas.
2. Al terminar el recorrido, invocar `visual` una sola vez con la línea de tiempo y las series completas. Después, validar y devolver el resultado final, conservando el formato actual de outputs y visualización.

Cada llamada de `run` debe poder usar el estado acumulado de las llamadas anteriores para calcular indicadores como EMA o RSI. Como su único argumento sería `{ bar }`, ese estado viviría en el cierre del contrato. El host debe crear una instancia nueva del indicador por ejecución y por timeframe para evitar compartir estado entre backtests o marcos temporales. No conviene depender accidentalmente de la caché de módulos para reiniciar ese estado.

Se recomienda que cada llamada devuelva un mapa de valores escalares por vela, por ejemplo `{ sma20: number | null }`. El host reúne esos valores y construye las series completas que requiere el resultado final. La declaración estática `outputSchema` debe separarse de la respuesta por vela: actualmente, el compilador la extrae del objeto que retorna `run`.

## Separación de `visual`

Separar la visualización del cálculo permite generar el gráfico cuando ya se han completado las series. La firma genérica propuesta necesita precisar sus tipos:

```ts
function visual<T1, T2, T3>(
  timeline: T1,
  value1: T2,
  value2: T3
) {
  // ...
}
```

Con genéricos sin restricciones no se comprueba que los argumentos sean arrays alineados ni que sus valores sean compatibles con las series. Conviene tiparlos como una línea de tiempo y series numéricas —incluyendo `null` para representar gaps—. Además, esta firma contempla solo dos series de valores; si un indicador puede publicar una cantidad variable de outputs, conviene pasar una colección tipada de series.

La firma tampoco recibe `ChartGenerator`. Si `visual` debe crear un `ChartDocument` mediante esa API, hay que definir cómo se le facilita: por ejemplo, mediante una dependencia cerrada dentro de la fase visual del host. Como alternativa, `visual` podría producir una representación declarativa sin usar `ChartGenerator`. En cualquier caso, `run` no debería recibir ni utilizar la API de gráficos.

## Áreas afectadas

- `bin/indicator-lab/compiler/core/types.ts`: definir el tipo de barra y separar los tipos del contrato por vela y de `visual`.
- `bin/indicator-lab/compiler/core/compiler.ts`: crear una instancia limpia del indicador, iterar las barras, acumular resultados, invocar `visual` una sola vez y validar el resultado final. Actualizar también el chequeo de tipos, que actualmente espera que `run(context)` devuelva el resultado completo.
- `bin/indicator-lab/compiler/index.ts`, `examples.ts`, las pruebas y el README: documentar y probar el nuevo ciclo de ejecución.
- `bin/indicator-lab/agent/src/prototype/subagents/contract_builder/prompt.md`: reemplazar la instrucción actual de procesar `ohlcvData` dentro de una única llamada por el contrato por vela y la fase visual final.
- `bin/strategy-lab/engine/src/indicators.ts` y `types.ts`: aplicar el mismo protocolo a los indicadores publicados en backtests; hoy el motor también suministra el historial entero en una llamada.
- `bin/strategy-lab/engine/worker.ts`: adaptar la carga de contratos y garantizar instancias aisladas.

## Compatibilidad y pruebas

Las versiones actuales de `schemaVersion` describen el formato de los outputs, no el protocolo de ejecución. Se recomienda versionar el protocolo del contrato por separado y decidir si se admite temporalmente el formato anterior o si se migran todos los contratos existentes.

Pruebas esenciales:

- `run` se invoca una vez por barra y en orden cronológico.
- `visual` se invoca exactamente una vez, después de completar las series.
- Los outputs quedan alineados con las barras.
- Los valores de warm-up se representan con `null`.
- El estado se reinicia entre ejecuciones y timeframes.
