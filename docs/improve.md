# Mejora: contratos incrementales y visualización de indicadores

## Estado actual

Actualmente, `run` recibe la secuencia completa de velas y la API de gráficos. El compilador lo invoca una vez con `{ ChartGenerator, ohlcvData }` en `bin/indicator-lab/compiler/core/compiler.ts`. La misma interfaz aparece en los tipos, ejemplos y prompts del agente. En los backtests, `bin/strategy-lab/engine/src/indicators.ts` también invoca cada indicador una sola vez con todos los datos.

La propuesta es procesar las velas de forma incremental, pasando a `run` únicamente una vela:

```ts
run({ bar })
```

`bar` contiene exactamente `open`, `high`, `low`, `close`, `volume` y `time`, sin el `index` de las velas internas del motor. Cada llamada representa una vela OHLCV final; el protocolo no representa revisiones ni eventos provisionales. Si se necesitan esos eventos, habrá que ampliar explícitamente el protocolo de entrada.

## Protocolo v3: factory funcional

Cada contrato nuevo exporta `createIndicator`, una factory que crea estado aislado y devuelve `outputSchema` junto con las funciones `run` y `visual`. No se usa una clase ni estado global:

```ts
export function createIndicator({ ChartGenerator }) {
  const outputSchema = {
    sma20: { kind: "series", valueType: "number", nullable: true },
  } as const;

  let sum = 0;
  const window: number[] = [];

  function run({ bar }) {
    // Actualiza el estado usando solamente esta vela.
    // Emite un valor por cada output declarado.
    return { sma20: null };
  }

  function visual<
    TTime extends number,
    TSeries extends Readonly<
      Record<string, readonly (number | null)[]>
    >,
  >(timeline: readonly TTime[], series: TSeries) {
    // Genera el ChartDocument con las series ya completas.
  }

  return { outputSchema, run, visual };
}
```

`outputSchema` se declara como un literal JSON estático dentro de `createIndicator` y se devuelve en la instancia. El compilador valida que la declaración sea estática; al crear la instancia, el host valida y guarda una copia del esquema antes de ejecutar `run`. Así puede crear outputs vacíos cuando no haya velas, sin llamar a `run`.

El host crea una instancia de la factory por ejecución y timeframe, valida que incluya `outputSchema`, `run` y `visual`, y valida el esquema antes de procesar las barras. Después:

1. Recorre las velas en orden cronológico e invoca `run({ bar })` una vez por vela, esperando cada llamada antes de procesar la siguiente.
2. Comprueba que cada retorno de `run` sea un objeto con exactamente las claves declaradas en `outputSchema`.
3. Valida que cada valor emitido sea un número finito o `null`; `null` solo se admite para outputs declarados como `nullable`.
4. Acumula los valores en series alineadas con la línea de tiempo. Si no hay velas, crea una serie vacía por output declarado.
5. Al completar el cálculo, llama `visual` exactamente una vez con la línea de tiempo y las series completas. La factory inyecta `ChartGenerator`; no se pasa a `run`.
6. Construye y valida el resultado agregado:

   ```ts
   { schemaVersion: 3, outputSchema, outputs, visual }
   ```

En el resultado final, cada elemento de `outputs` conserva el formato actual de serie `{ kind: "series", values: [...] }`. Si no hay velas, `visual` también se invoca una vez con la línea de tiempo y las series vacías; puede devolver `null`.

La factory es el punto de entrada del módulo. La instancia y todo su estado incremental se descartan al finalizar la ejecución, para que no se mezclen backtests ni timeframes. `run` y `visual` pueden ser síncronas o asíncronas; si devuelven una promesa, el host la espera y conserva el orden descrito.

## Versionado y compatibilidad

`schemaVersion` identifica la versión completa del contrato, incluyendo su protocolo de ejecución:

- **v1:** contrato legado; `run({ ChartGenerator, ohlcvData })` devuelve outputs y visualización, sin `outputSchema`.
- **v2:** contrato legado; `run({ ChartGenerator, ohlcvData })` devuelve el formato con `outputSchema`.
- **v3:** contrato incremental; el módulo exporta `createIndicator`, `run({ bar })` emite valores de una vela y `visual` se ejecuta al final.

Los contratos v1 y v2 existentes se mantienen en el camino legado; no se reinterpretan ni se migran automáticamente. La presencia de `createIndicator` identifica la entrada v3 y la presencia de `run` identifica el camino legado. Un módulo no debe exportar ambas entradas.

El formato agregado de salida v3 reutiliza `outputSchema`, `outputs` y `visual` de v2, pero se versiona como v3 porque cambió el protocolo del contrato. Por lo tanto, todos los validadores y consumidores deben aceptar explícitamente v3, sin cambiar el significado histórico de v1 ni v2. La versión del documento de gráfico (`visual.schemaVersion`) sigue siendo independiente.

## Tipado y visualización

El tipo de barra debe incluir solo `open`, `high`, `low`, `close`, `volume` y `time`. `ChartGenerator` se inyecta a `createIndicator` para que `visual` pueda usarlo, pero no se pasa a `run`.

`visual` debe ser genérica sobre la línea de tiempo y el conjunto de series. Las series contienen números o `null` para representar gaps y deben quedar alineadas con la línea de tiempo. Una colección tipada permite visualizar cualquier cantidad de outputs, a diferencia de una firma fija con solo `value1` y `value2`. Los outputs de cálculo permanecen separados de los IDs de series y primitivas visuales; no es obligatorio graficar cada output.

## Áreas afectadas

- `bin/indicator-lab/compiler/core/types.ts`: definir los tipos de la barra, la factory v3, el retorno incremental y `visual`; conservar los tipos de resultados v1/v2.
- `bin/indicator-lab/compiler/core/compiler.ts`: detectar y validar `createIndicator` para v3; instanciar la factory, iterar las barras, acumular outputs, validar la consistencia del esquema —incluido el caso sin barras—, invocar `visual` una sola vez y validar el resultado final. Mantener el camino legado para v1/v2.
- `bin/indicator-lab/compiler/index.ts`, `examples.ts`, las pruebas y los README: documentar el protocolo v3, el resultado agregado, la compatibilidad legado y el nuevo ciclo de ejecución.
- Prompts del agente, incluidos `bin/indicator-lab/agent/src/prototype/subagents/contract_builder/prompt.md` y `bin/indicator-lab/agent/src/quick/prompt.md`: generar y editar contratos v3 sin confundir el procesamiento de una vela con revisiones o eventos que el protocolo no representa.
- `bin/indicator-lab/agent/src/contract_validation.rs` y `bin/indicator-lab/indicators/src/api.rs`: aceptar el resultado v3 y persistir su `outputSchema`.
- Catálogo de indicadores: agregar una migración que permita `contract_schema_version = 3` y exija `output_schema` para v2 y v3; actualizar la API, el bootstrap de datos y los tipos/validaciones de UI que exponen esa versión. Las filas v1/v2 existentes deben conservar su versión.
- `bin/strategy-lab/engine/src/indicators.ts`, `types.ts` y `worker.ts`: aplicar el mismo protocolo al ejecutar indicadores publicados y garantizar una instancia por ejecución y timeframe.

La vista previa de Indicator Lab puede seguir consumiendo `result.visual` si el compilador mantiene el resultado agregado. Los tipos locales del editor y el servicio de publicación sí deben reconocer `schemaVersion: 3`.

## Pruebas esenciales

- Los contratos v1/v2 siguen pasando por el camino legado y conservan sus formatos.
- Una factory v3 se instancia una vez por ejecución; `run` se invoca una vez por barra, en orden cronológico y sin solapar llamadas.
- El estado de la factory se mantiene entre barras y se reinicia entre ejecuciones y timeframes.
- `outputSchema` se declara dentro de la factory, se valida al crear la instancia y se conserva como copia para toda la ejecución; los retornos de `run` con claves faltantes o extra se rechazan.
- Cada retorno emite exactamente un valor por output; los valores no finitos y los `null` no permitidos se rechazan.
- Los outputs finales quedan alineados con las barras y los valores de warm-up se representan con `null`.
- Con cero barras, se generan outputs vacíos desde el esquema estático y `visual` se invoca una vez.
- `visual` se invoca exactamente una vez, después de completar las series; sus series quedan alineadas con la línea de tiempo.
- Los servicios de publicación y catálogo aceptan v3, preservan el `outputSchema` y siguen leyendo registros v1/v2.
