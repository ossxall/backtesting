# Diseño: asistencia de tipos para el editor de estrategias

## Objetivo

Hacer que el editor de estrategias ayude a descubrir y usar correctamente los
tipos disponibles, especialmente los campos de los indicadores seleccionados,
sin reemplazar la validación del motor ni duplicar su sistema de tipos.

La recomendación es implementar primero autocompletado semántico propio de
CodeMirror a partir de los metadatos publicados. No se propone integrar ahora
un servidor de lenguaje TypeScript completo.

## Estado actual

- `ui/src/components/StrategyCodeEditor.vue` monta CodeMirror 6, resaltado de
  sintaxis TypeScript, autocompletado, gutter de lint y diagnósticos.
- El autocompletado actual ofrece timeframes y `codeId`, pero no los campos de
  salida de los indicadores ni sus tipos. También ofrece ambas categorías en
  contextos donde no siempre son pertinentes.
- `ui/src/services/strategyValidationContext.ts` prepara los IDs y `codeId`
  seleccionados por timeframe, pero no los metadatos de salida.
- El catálogo de `ui/src/services/indicators.ts` ya expone descripción,
  `contractSchemaVersion` y `outputSchema` para indicadores v2.
- `engine/src/strategyValidationWorker.ts` genera tipos para la validación
  estricta. Restringe los indicadores por timeframe y conoce los campos y la
  nulabilidad de los contratos v2. La UI recibe sus diagnósticos de forma
  asíncrona; no recibe sus sugerencias semánticas mientras se escribe.

Por tanto, el motor ya es la autoridad de tipos y el editor necesita usar mejor
los metadatos que ya existen.

## Experiencia propuesta

El proveedor de completado debe detectar el contexto sintáctico actual y ofrecer
solo opciones aplicables:

| Contexto del cursor | Sugerencias |
| --- | --- |
| Parámetros del handler | `candle`, `indicators`, `timeframes`, `index`, `decisionTime` |
| `candle.` | `open`, `high`, `low`, `close`, `volume`, `time`, `index` |
| Clave de `onTimeframeClose` | Timeframes seleccionados |
| `indicators.get("…")` | Indicadores seleccionados en el timeframe del handler |
| `snapshot.current.` / `snapshot.previous.` | Campos de salida del indicador seleccionado |
| `timeframes.get("…")` | Timeframes disponibles |
| Indicadores tras acceder a un snapshot de otro timeframe | Indicadores seleccionados en ese timeframe destino |
| Valor de `action` | `BUY`, `SELL`, `HOLD` |

Cada sugerencia de indicador debe poder mostrar su nombre, `codeId` y
descripción. Cada campo de salida debe mostrar el tipo y la nulabilidad, por
ejemplo `rsi — number (puede ser null)`. La ayuda debe aclarar que
`current`/`previous` también pueden ser `null` cuando todavía no existe un
snapshot.

Ejemplo del resultado esperado:

```ts
const onTimeframeClose = {
  "15m": ({ candle, indicators }) => {
    const rsi = indicators.get("RSI_FINAL_V1");
    const current = rsi.current?.rsi;
    if (typeof current !== "number") return;
    if (current < 30) return { action: "BUY" };
  },
};
```

Al seleccionar `rsi` en la lista, el editor debe explicar si su valor puede ser
nulo. También se pueden ofrecer snippets para las comprobaciones habituales,
sin insertarlos automáticamente ni cambiar la lógica del usuario.

## Diseño técnico

### 1. Contexto de editor derivado de los indicadores seleccionados

Ampliar el contexto que construye
`ui/src/services/strategyValidationContext.ts` para incluir, por timeframe, los
metadatos necesarios para el editor:

- `codeId`, nombre y descripción;
- versión del esquema del contrato;
- campos de salida con nombre, tipo y nulabilidad, cuando estén disponibles.

El tipo de dato puede ser un modelo ligero de UI, por ejemplo
`StrategyEditorContext`. Se debe derivar del estado de selección y del catálogo;
no se deben persistir copias del esquema dentro del documento de estrategia,
para evitar metadatos obsoletos.

`StrategyNode.vue` ya carga el catálogo al abrir el selector de indicadores.
El editor necesitará tener disponibles los metadatos de los indicadores
seleccionados aunque el usuario no haya abierto antes ese selector. Se puede
cargar o reutilizar en caché el catálogo al abrir el editor. Si el catálogo no
está disponible, el editor debe seguir funcionando con la validación actual y
ofrecer las sugerencias básicas.

### 2. Autocompletado contextual de CodeMirror

Reemplazar la fuente general de `suggestions()` en
`ui/src/components/StrategyCodeEditor.vue` por un proveedor que:

1. Use el árbol de sintaxis de CodeMirror para identificar la expresión bajo el
   cursor.
2. Determine el timeframe del handler actual.
3. Si la expresión accede a otro timeframe mediante `timeframes.get(...)`,
   determine también ese timeframe destino.
4. Devuelva solo las opciones válidas para esa posición.

Las opciones deben incluir texto de detalle e información de tipo mediante las
capacidades del paquete `@codemirror/autocomplete`. El autocompletado es una
ayuda de edición: la aceptación final del código y los errores de tipos siguen
siendo responsabilidad del motor.

### 3. Tipos y nulabilidad

Para contratos v2, usar `outputSchema` como fuente de verdad. Cada campo
publicado describe una serie numérica y si su valor puede ser nulo. La ayuda del
editor debe reflejar las comprobaciones que exige el checker:

- `snapshot.current` y `snapshot.previous` pueden ser `null`;
- un campo marcado como anulable puede ser `number | null`;
- el encadenamiento opcional puede añadir `undefined`;
- los snapshots de otros timeframes pueden no existir todavía, y su `candle`
  puede ser `null`.

No presentar los campos como no anulables solo porque el nombre se haya
completado.

Los contratos v1 no declaran los nombres de salida en `outputSchema`. Para
ellos, mostrar el indicador y una explicación de que sus campos no están
tipados con precisión; no inventar campos ni asumir que los contratos pueden
inferirse de `contractTs`. Para obtener completado preciso en esos indicadores
será necesario migrar/publicar un esquema tipado compatible.

### 4. Ayuda contextual adicional

Como segunda mejora, añadir tooltips al pasar por los campos del contexto y los
indicadores. Estos deben explicar el significado y disponibilidad de los datos,
por ejemplo que `candle` e `indicators` pertenecen al timeframe que activó el
handler y que `timeframes` contiene snapshots cerrados.

Los snippets sugeridos pueden cubrir:

- comprobar que un campo de salida es numérico;
- leer el valor anterior y el actual;
- comprobar que un snapshot de otro timeframe tiene una vela cerrada;
- devolver una decisión con `BUY`, `SELL` o `HOLD`.

Los snippets deben insertarse solo tras una acción explícita del usuario.

## Alternativas descartadas para la primera versión

### Servidor de lenguaje TypeScript completo

No se recomienda inicialmente integrar `ts.LanguageService` en el navegador o
implementar un servidor LSP. El motor ya ejecuta la comprobación estricta, y el
editor trabaja con un contrato reducido y explícito. Un segundo checker
incrementaría el tamaño y la complejidad, duplicaría la construcción de tipos y
podría producir sugerencias distintas de los diagnósticos reales.

Se puede reconsiderar si el proveedor contextual no cubre necesidades amplias
de navegación, renombrado o refactorización. Cualquier integración futura debe
reutilizar el mismo contexto de tipos y mantener al motor como autoridad.

## Fases de implementación

### Fase 1: sugerencias tipadas (MVP)

- Definir el modelo de metadatos de editor por timeframe.
- Hacer llegar al editor los esquemas de salida v2 de los indicadores
  seleccionados.
- Implementar completado contextual para `candle`, handlers, indicadores,
  campos `current`/`previous`, timeframes destino y acciones.
- Mostrar tipo, nulabilidad, nombre y descripción en la lista de opciones.
- Mantener una alternativa segura cuando el catálogo no cargue o el indicador
  use contrato v1.

### Fase 2: ayuda y snippets

- Añadir tooltips explicativos.
- Añadir snippets explícitos para lecturas seguras y decisiones.
- Considerar acciones rápidas para algunos diagnósticos frecuentes, sin
  modificar código automáticamente.

### Fase 3: evaluación

- Revisar con usuarios si las sugerencias aparecen en los contextos esperados.
- Medir errores por confusión entre timeframes y por lecturas anulables.
- Evaluar si existe una necesidad concreta de capacidades adicionales de IDE
  antes de adoptar un servicio TypeScript completo.

## Archivos principales

- `bin/strategy-lab/ui/src/components/StrategyCodeEditor.vue`: proveedor de
  completado, detalles de tipos, tooltips y snippets.
- `bin/strategy-lab/ui/src/components/StrategyNode.vue`: carga y entrega de
  metadatos al editor.
- `bin/strategy-lab/ui/src/services/strategyValidationContext.ts`: contexto
  derivado de indicadores seleccionados y timeframes.
- `bin/strategy-lab/ui/src/services/indicators.ts`: modelo del catálogo y
  validación de metadatos recibidos.
- `bin/strategy-lab/ui/tests/`: pruebas del contexto por timeframe y de la
  selección de sugerencias.
- `bin/strategy-lab/engine/src/strategyValidationWorker.ts`: referencia del
  comportamiento de tipos que la UI debe respetar; no cambiar la validación
  como parte del MVP.

## Criterios de aceptación

- En un handler, el autocompletado de indicadores solo muestra los indicadores
  disponibles para su timeframe.
- En una lectura explícita de otro timeframe, las sugerencias corresponden al
  timeframe destino.
- Los indicadores v2 muestran únicamente campos declarados en su esquema y
  comunican correctamente su tipo y nulabilidad.
- Los indicadores v1 no reciben campos inventados ni sugerencias engañosas.
- La UI continúa mostrando los diagnósticos del motor y funciona aunque falle
  la carga del catálogo.
- La selección de una sugerencia produce código que sigue las reglas actuales
  del checker, incluidas las comprobaciones de valores anulables.
