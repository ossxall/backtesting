# Mejora: contratos incrementales y visualización de indicadores

## Estado actual

Actualmente, `run` recibe la secuencia completa de velas y la API de gráficos. El compilador lo invoca una vez con `{ ChartGenerator, ohlcvData }` en `bin/indicator-lab/compiler/core/compiler.ts`. La misma interfaz aparece en los tipos, ejemplos y el prompt del agente. En los backtests, `bin/strategy-lab/engine/src/indicators.ts` también invoca cada indicador una sola vez con todos los datos.

La propuesta es procesar las velas de forma incremental, pasando a `run` únicamente una vela:

```ts
run({ bar })
```

`bar` contiene exactamente `open`, `high`, `low`, `close`, `volume` y `time`, sin el `index` de las velas internas del motor.

## Diseño recomendado: factory funcional

Cada contrato exporta una factory funcional que encapsula el estado y define dentro las funciones `run` y `visual`. No se usa una clase ni estado global:

```ts
export function createIndicator({ ChartGenerator }) {
  const outputSchema = {
    sma20: { kind: "series", valueType: "number", nullable: true },
  } as const;

  let sum = 0;
  const window: number[] = [];

  function run({ bar }) {
    // Actualiza el estado usando solamente esta vela.
    // Devuelve outputSchema y los valores de esta vela.
    return {
      schemaVersion: 2,
      outputSchema,
      values: { sma20: null },
    };
  }

  function visual<
    TTime extends number,
    TSeries extends Readonly<
      Record<string, readonly (number | null)[]>
    >,
  >(timeline: readonly TTime[], series: TSeries) {
    // Genera el ChartDocument con las series ya completas.
  }

  return { run, visual };
}
```

El host crea una instancia de la factory por ejecución y timeframe. Después:

1. Recorre las velas en orden cronológico e invoca `run({ bar })` una vez por vela.
2. Acumula los valores emitidos en series alineadas. Cada retorno de `run` conserva `schemaVersion` y `outputSchema`; el host verifica que el esquema sea consistente.
3. Al completar el cálculo, llama `visual` una sola vez con la línea de tiempo y las series completas.
4. Construye y valida el resultado final con el formato actual: `{ schemaVersion, outputSchema, outputs, visual }`.

La instancia aislada garantiza que el estado incremental no se mezcle entre backtests o timeframes. La factory es el punto de entrada del módulo; la función `run` que devuelve recibe exclusivamente `{ bar }`.

## Tipado y visualización

La función `visual` debe ser genérica sobre la línea de tiempo y el conjunto de series. Las series contienen números o `null` para representar gaps y deben quedar alineadas con la línea de tiempo. Una colección tipada permite visualizar cualquier cantidad de outputs, a diferencia de una firma fija con solo `value1` y `value2`.

`ChartGenerator` se inyecta a la factory para que `visual` pueda usarlo, pero no se pasa a `run`. El esquema permanece en el retorno incremental de `run` y también se conserva en el resultado final agregado.

## Áreas afectadas

- `bin/indicator-lab/compiler/core/types.ts`: definir el tipo de barra y los tipos de la factory, el retorno incremental y `visual`.
- `bin/indicator-lab/compiler/core/compiler.ts`: aceptar e instanciar la factory, iterar las barras, acumular outputs, comprobar la consistencia de `outputSchema`, invocar `visual` una sola vez y validar el resultado final.
- `bin/indicator-lab/compiler/index.ts`, `examples.ts`, las pruebas y el README: documentar y probar el nuevo ciclo de ejecución.
- `bin/indicator-lab/agent/src/prototype/subagents/contract_builder/prompt.md`: generar contratos con factory funcional, cálculo por vela y visualización final.
- `bin/strategy-lab/engine/src/indicators.ts` y `types.ts`: aplicar el mismo protocolo a los indicadores publicados en backtests; hoy el motor suministra el historial entero en una llamada.
- `bin/strategy-lab/engine/worker.ts`: adaptar la carga de contratos y garantizar instancias aisladas.

## Compatibilidad y pruebas

Las versiones actuales de `schemaVersion` describen el formato de los outputs, no el protocolo de ejecución. Se recomienda versionar el protocolo del contrato por separado y decidir si se admite temporalmente el formato anterior o si se migran los contratos existentes.

Pruebas esenciales:

- `run` se invoca una vez por barra y en orden cronológico.
- `outputSchema` se devuelve y mantiene idéntico durante toda la ejecución.
- `visual` se invoca exactamente una vez, después de completar las series.
- Los outputs quedan alineados con las barras y los valores de warm-up se representan con `null`.
- El estado se reinicia entre ejecuciones y timeframes.
