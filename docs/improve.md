# Propuesta: esquema tipado para outputs de indicadores

## Resumen

Añadir un `outputSchema` al resultado que devuelve `run()` es una buena evolución
del contrato: mantiene la definición junto a los datos que describe y permite
declarar las claves y propiedades de cada output. Debe ser un campo hermano de
`outputs`, no parte de `outputs.rsi`; el segundo contiene datos calculados y se
convierte en snapshots por vela.

La propuesta solo aporta tipado estático a las estrategias si el esquema se
valida al publicar, se guarda como metadato inmutable del indicador y se entrega
al validador de Strategy Lab. No basta con devolverlo durante la ejecución del
backtest.

## Forma propuesta

Para una nueva versión del contrato:

```ts
return {
  schemaVersion: 2,
  outputSchema: {
    rsi: {
      kind: "series",
      valueType: "number",
      nullable: true,
    },
  },
  outputs: {
    rsi: {
      kind: "series",
      values,
    },
  },
  visual: generator.build(),
};
```

En esta forma:

- `outputSchema` es un objeto JSON declarativo, no código ejecutable ni una
  instancia de una biblioteca de validación.
- El esquema debe ser estable e independiente de los datos de entrada. Puede
  declararse inline o en una constante: exigir que esté inline no demuestra que
  su valor sea estático ni que no dependa de los datos.
- Las claves (`rsi`) identifican outputs públicos y estables.
- `kind: "series"` declara que los datos son una serie alineada con las velas.
- `valueType: "number"` limita los elementos a números finitos.
- `nullable` indica si un elemento de `values` puede ser `null`; no indica que
  todo el output o la serie puedan faltar.
- `outputs` sigue conteniendo solo valores. El esquema no se replica en cada
  vela ni se mezcla con los snapshots.

Para v2, estos campos quedan definidos como parte del contrato:

- `kind` es obligatorio y solo admite `"series"`.
- `valueType` es obligatorio y solo admite `"number"`.
- `nullable` es obligatorio y debe ser booleano. Si es `false`, ningún elemento
  de `values` puede ser `null`; si es `true`, cada elemento puede ser un número
  finito o `null`.

No se admiten otros tipos de output ni se infiere la nulabilidad a partir de
datos de ejemplo. No conviene diseñar ahora un mini lenguaje de esquemas genérico
si el motor no soporta otros tipos de output.

## Qué ocurre hoy

- `bin/indicator-lab/compiler/core/types.ts` define `outputs` como un record de
  series de `(number | null)[]`.
- `bin/indicator-lab/compiler/core/compiler.ts` exige exactamente las claves
  `schemaVersion`, `outputs` y `visual`; también exige que cada output tenga
  exactamente `kind` y `values`. Por tanto, añadir `outputSchema` al resultado
  actualmente falla la validación.
- El compilador verifica que las series tengan una entrada por cada barra y que
  los valores sean números finitos o `null`.
- El motor de Strategy Lab (`bin/strategy-lab/engine/src/indicators.ts`) extrae
  y persiste `outputs` y `visual`; `valueAtIndex()` transforma las series en
  snapshots por vela. El esquema no debe entrar en ese recorrido ni en las filas
  de outputs.
- El validador de estrategias
  (`bin/strategy-lab/engine/src/strategyValidationWorker.ts`) conoce qué `codeId`
  están seleccionados, pero tipa los outputs como
  `Record<string, number | null>`. Por eso no detecta una clave mal escrita.
  Recibe identidad, hash y versión del contrato, no el contrato ejecutable ni
  su esquema de outputs.
- La publicación (`bin/indicator-lab/indicators/src/api.rs`) compila el contrato,
  pero hoy solo comprueba el indicador `ok` de la respuesta del compilador y
  descarta el resultado compilado. Guarda el source, su hash y
  `contractSchemaVersion`; no guarda un esquema de outputs.

También hay varios campos llamados `schemaVersion` con significados distintos:
la versión del resultado del contrato, la del documento visual y la de los
resultados persistidos. Deben mantenerse diferenciados. `contractSchemaVersion`
en el catálogo es la versión del formato de contrato publicado; no debe
incrementarse accidentalmente solo porque cambie la versión del documento
visual.

## Invariantes de validación

El compilador de Indicator Lab debería validar, tanto al publicar como en cada
ejecución del contrato:

1. `outputSchema` es un objeto plano, JSON-serializable y con claves de output
   válidas.
2. `outputs` y `outputSchema` tienen exactamente el mismo conjunto de claves:
   no se permiten outputs sin declarar ni declaraciones sin output.
3. Cada descriptor tiene solo las propiedades permitidas y tipos válidos.
4. Para `nullable: false`, ninguna entrada de `values` es `null`. Para
   `nullable: true`, cada entrada es un número finito o `null`.
5. Cada serie tiene la misma longitud que `ohlcvData`.
6. El objeto de resultado tiene exactamente las propiedades permitidas para
   esa versión del contrato.

El esquema es parte de la interfaz pública del indicador y debe ser estable.
Aunque esté dentro del objeto retornado por `run()`, no debe depender del precio,
del timeframe ni de la longitud de los datos. El compilador puede extraerlo al
publicar, pero una sola ejecución de referencia no demuestra esa independencia:
el compilador actual ejecuta `run()` con 1.000 velas OHLCV sintéticas. Para
garantizarla, la implementación debe validar que el esquema sea un valor JSON
estático (mediante análisis estático u otro mecanismo equivalente); que aparezca
inline en el `return` no basta. La publicación debe persistir el esquema
validado que devuelve el compilador, y el motor debe comparar el esquema
retornado en ejecución con el esquema publicado y rechazar divergencias. No se
debe inferir `nullable: false` porque un ejemplo de prueba no haya producido
`null`.

## Cómo llega a los tipos de Strategy Lab

Al publicar, el servicio debería persistir el esquema validado por el compilador
junto con la identidad del contrato y su hash de source. En las respuestas de
consulta y de backtest se entregaría ese metadato validado; no se debe pedir al
validador de estrategias que importe, ejecute o analice el source del indicador.
El servicio debe consumir el esquema devuelto por el compilador y no aceptar un
esquema proporcionado por el cliente como metadata arbitraria. Esto conserva el
aislamiento que ya aplica el validador.

El validador podría generar tipos específicos por indicador, por ejemplo:

```ts
type RsiOutputs = {
  rsi: number | null;
};

type RsiSnapshot = {
  current: Readonly<RsiOutputs> | null;
  previous: Readonly<RsiOutputs> | null;
};
```

Así, una referencia a `snapshot.current?.rsi` se valida y una clave inexistente
puede producir un diagnóstico de TypeScript. `current` y `previous` siguen
pudiendo ser `null` cuando no hay una vela disponible; la nulabilidad del valor
de cada output se determina aparte mediante su descriptor.

Para ello hay que:

- incluir el esquema en el tipo de contrato publicado y en el mensaje enviado
  al worker de validación;
- generar los tipos de outputs por `codeId` y timeframe, además de los tipos de
  selección de indicadores que ya existen;
- comprobar en el worker de backtest que el esquema del resultado coincide con
  el esquema publicado, y validar los valores contra él;
- evitar propagar `outputSchema` a `IndicatorOutput.outputs`, snapshots,
  persistencia por vela o visualización.

El hash permite verificar que el source coincide con el publicado, pero no
demuestra por sí solo quién lo publicó ni vincula un campo de esquema que se
transmite separadamente. El esquema persistido debe provenir del compilador de
confianza durante la publicación, estar asociado al registro inmutable del
contrato y no aceptarse desde el cliente como metadata arbitraria.

## Versionado y compatibilidad

El formato actual exige `schemaVersion: 1` y no admite `outputSchema`. Hacer que
este campo sea requerido y que tenga semántica nueva es un cambio de contrato:
v2 requiere `outputSchema`; v1 conserva el formato y la validación actuales.
No se debe alterar silenciosamente v1. Al implementarlo, hay que coordinar:

- el tipo y runtime validator del compilador;
- la constante `CONTRACT_SCHEMA_VERSION` y el registro/respuesta de publicación;
- las migraciones de base de datos para guardar el esquema validado;
- la lectura y validación de contratos en Strategy Lab;
- el job enviado al worker de backtest y al worker de chequeo de estrategias.

Los contratos v1 existentes siguen siendo válidos y usan el tipo genérico
`Record<string, number | null>`. No se les infiere ni se les inventa un esquema:
por tanto, v1 no detecta referencias a claves inexistentes en Strategy Lab. La
migración a v2 es explícita y requiere actualizar y volver a publicar el
contrato; solo es necesaria para obtener validación y tipos específicos por
clave. Las consultas y ejecuciones deben conservar la versión publicada para
aplicar el validador y los tipos correspondientes a cada contrato.

## Pruebas necesarias

- Rechazar una clave faltante, extra o inválida entre `outputSchema` y
  `outputs`.
- Rechazar descriptors mal formados, tipos desconocidos, `null` no permitido,
  números no finitos y series desalineadas.
- Confirmar que el compilador devuelve el esquema validado y que publicación lo
  persiste asociado al hash correcto.
- Rechazar un cambio de esquema entre publicación y ejecución del backtest.
- Confirmar que el esquema no aparece dentro de outputs persistidos ni en los
  snapshots.
- Validar que la estrategia puede leer las claves declaradas, detecta una clave
  inexistente y exige comprobar los valores declarados como nullable.
- Mantener pruebas de compatibilidad para contratos v1 si se decide soportarlos.

## Recomendación

Adoptar `outputSchema` como propiedad de nivel superior del resultado de
`run()` es coherente con la forma propuesta y mantiene separados metadatos y
datos. v2 debe requerir el esquema y limitarlo a series numéricas, con
`nullable` explícito; v1 debe seguir soportado con tipos genéricos hasta que se
migre y vuelva a publicar explícitamente. Para que v2 sea seguro y útil, hay que
tratar el esquema como parte del contrato publicado: validarlo estrictamente,
fijarlo al publicar, compararlo en runtime y pasarlo como metadata confiable al
validador de estrategias. Sin ese flujo, el campo solo documentaría el output
y no proporcionaría tipos específicos ni garantías adicionales.
