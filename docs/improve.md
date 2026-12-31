# Diseño: validación rápida de estrategias

## Objetivo

Dar feedback útil mientras se edita el código de una estrategia y rechazar un
backtest antes de ejecutarlo si el código no cumple el contrato. La validación
estática no debe ejecutar el código del usuario ni sustituir el aislamiento del
worker que realiza el backtest.

## Estado actual

- `ui/src/components/StrategyCodeEditor.vue` emite cambios del editor, pero no
  solicita diagnósticos al engine. La extensión de CodeMirror ofrece edición y
  resaltado de TypeScript, no validación semántica.
- `engine/src/backtestRequest.ts` valida el esquema del JSON, los UUID, los
  timeframes de indicadores y límites básicos del source. No compara los
  handlers de la estrategia con las declaraciones del request.
- Al ejecutar el backtest, `engine/worker.ts` importa el source dentro del
  worker. `engine/src/strategy.ts` valida la forma de `onTimeframeClose` y los
  handlers; durante la evaluación se comprueba el formato de las decisiones y
  falla una consulta de indicador que no esté disponible para ese timeframe.
- El código ejecutable ya corre en un worker aislado. La validación rápida
  descrita aquí todavía no existe.

## Diseño recomendado

Separar validación estática y ejecución:

1. **Feedback en el editor:** la UI manda el source y las declaraciones
   relevantes al endpoint de validación tras una pausa breve.
2. **Validación autoritativa al ejecutar:** el endpoint de backtest repite las
   mismas comprobaciones en el servidor. Nunca se confía en que el navegador
   haya validado el código.
3. **Ejecución aislada:** si las comprobaciones pasan, se encola el backtest y
   el worker aislado ejecuta la estrategia. Las comprobaciones de runtime y de
   los resultados siguen vigentes.

### Contrato del request

El endpoint de validación no necesita dataset ni identidad persistida de la
estrategia. Puede recibir el source y las declaraciones que afectan al contrato:

```json
{
  "timeframes": ["1m", "15m"],
  "indicators": {
    "1m": [],
    "15m": ["<UUID-del-indicador>"]
  },
  "strategy": {
    "source": "<source TypeScript>"
  }
}
```

Se recomienda que `timeframes` sea una declaración explícita. Actualmente la
UI representa los timeframes seleccionados como claves de `indicators`, incluso
cuando su lista está vacía; al introducir el campo explícito, el engine debe
comprobar que los timeframes sean válidos y que cada clave de `indicators`
pertenezca a `timeframes`.

Una ruta posible es
`POST /api/strategy-lab/engine/strategies/validate`. La respuesta debe ser
diagnósticos estructurados, sin repetir el source:

```json
{
  "valid": false,
  "diagnostics": [
    {
      "severity": "error",
      "code": "STRATEGY_HANDLER_TIMEFRAME_NOT_DECLARED",
      "message": "El handler de 4h no está declarado en los timeframes.",
      "start": 42,
      "end": 46
    }
  ]
}
```

Los rangos `start` y `end` permiten resaltar el error en el editor. Los mensajes
no deben incluir el source completo ni información interna del servidor. Los
diagnósticos pueden incluir acciones opcionales de ayuda; un diagnóstico
informativo no convierte la validación en fallida ni bloquea el backtest.

### Comprobaciones estáticas

Usar un parser y type-checker de TypeScript con tipos de contrato generados a
partir del request y de los contratos publicados de indicadores. Como mínimo,
comprobar:

- sintaxis y errores de tipos;
- que el único export permitido sea `onTimeframeClose`;
- que el mapa tenga al menos un handler y sus claves sean timeframes válidos y
  declarados en el request;
- que los handlers sean síncronos y tengan el tipo de contexto correcto para su
  timeframe;
- que el acceso a indicadores use solo los indicadores disponibles en ese
  timeframe, usando sus `codeId` y tipos de salida publicados;
- que el retorno sea `undefined` o una decisión con la forma
  `{ action: "BUY" | "SELL" | "HOLD" }`.

El type-checker debe analizar el source sin emitir ni importar módulos de
usuario. Conviene usar un entorno de tipos controlado y sin acceso arbitrario a
archivos, paquetes o red. El engine debe aplicar los límites existentes de
tamaño y añadir límites de tiempo, memoria y frecuencia de solicitudes al
validador. No hace falta arrancar un contenedor de backtest por cada edición;
si el análisis se ejecuta en el servidor, un proceso restringido y terminable
por timeout limita mejor el impacto de entradas patológicas.

La versión del compilador y los tipos de contrato deben estar fijados y
compartidos por la validación del editor y la del endpoint de backtest, para
evitar resultados distintos entre ambos caminos.

### Feedback visual y sugerencias contextuales

El feedback debe integrarse con CodeMirror y complementar los diagnósticos en
texto, sin interrumpir la escritura:

- En CodeMirror 6, usar `@codemirror/lint` para publicar diagnósticos del engine,
  subrayados y gutter, y `@codemirror/autocomplete` para completar desde el
  contexto disponible. La línea fantasma puede implementarse con una extensión
  propia basada en decoraciones/widgets; estas ayudas no sustituyen al endpoint
  autoritativo.
- Mostrar los errores y advertencias en el código con subrayados y marcadores en
  el gutter; al pasar por el rango o enfocarlo, mostrar el mensaje. Un panel
  navegable puede listar los diagnósticos y llevar el cursor al rango al
  seleccionarlos.
- Distinguir error, advertencia e información con iconos y texto además del
  color. Una sugerencia informativa no debe parecer un error ni cambiar el
  resultado de `valid`.
- Ofrecer autocompletado y ayuda contextual a partir de los timeframes
  seleccionados y de los `codeId` y tipos de salida de indicadores disponibles
  para cada timeframe. El editor necesita recibir ese contexto; los tipos deben
  proceder de los contratos publicados, no de suposiciones locales.
- Para un timeframe seleccionado sin handler, mostrar una sugerencia discreta
  aceptable en el propio editor. Por ejemplo, si se seleccionaron `1m` y `30m`
  pero solo hay handler para `1m`, mostrar junto al cierre de
  `onTimeframeClose` una línea fantasma tenue:

  ```ts
    "30m": ({ indicators }) => { … }  + Añadir
  ```

  La línea es una vista previa, no parte del documento. Al aceptarla con clic o
  teclado, insertar un handler válido, añadir la coma necesaria, respetar la
  indentación y el estilo del código, y dejar el cursor dentro del nuevo handler.
  El esqueleto insertado puede incluir un comentario para que el usuario escriba
  su lógica. No sugerir `"30m": {}`: el contrato requiere una función handler.
- Mostrar como máximo una línea fantasma a la vez; tras añadir un handler, se
  puede ofrecer el siguiente timeframe pendiente. La sugerencia debe ser
  accesible por teclado y no apropiarse de teclas habituales como `Tab`.
- Usar el árbol sintáctico para ubicar la inserción, no expresiones regulares.
  Si el código está incompleto o no se puede determinar de forma segura dónde
  añadir el handler, no mostrar la línea fantasma. Al aceptar, comprobar que el
  documento sigue correspondiendo al que originó la sugerencia y aplicar los
  cambios como una transacción de CodeMirror; no reemplazar el source completo.

La ausencia de un handler para cada timeframe seleccionado no figura actualmente
como incumplimiento del contrato: basta con que haya al menos un handler y que
cada handler use un timeframe válido y declarado. Por tanto, “`30m` está
seleccionado, pero no tiene handler” debe ser informativo y opcional, no bloquear
el backtest. Si el producto decide exigir cobertura para todos los timeframes,
esa regla deberá añadirse explícitamente a las comprobaciones y pruebas.

### Flujo del editor

- Solicitar validación tras aproximadamente 300–500 ms sin cambios.
- Cancelar solicitudes anteriores o ignorar respuestas cuyo source ya no
  coincida con el contenido actual.
- Mostrar estados diferenciados de validando, válido y errores; no bloquear la
  escritura.
- Tratar errores de red o timeout como “no se pudo validar”, no como código
  válido.
- Mantener separado el estado de conexión/validación del estado visual del
  código; una respuesta atrasada no debe conservar subrayados ni sugerencias para
  un source anterior.
- Al ejecutar, enviar el estado actual y volver a validar en el servidor aunque
  la UI mostrara “válido”.

La validación local en el navegador puede añadirse para errores sintácticos
instantáneos, autocompletado y ubicación visual de sugerencias, pero no debe ser
la autoridad ni reemplazar al engine.

## Seguridad y límites

Un type-check exitoso no demuestra que la estrategia sea correcta, rentable o
que no falle con datos concretos. `any`, aserciones, lógica incorrecta,
excepciones y bucles pueden eludir o no ser detectados por el análisis estático.
Por eso:

- la validación estática mejora feedback y detecta errores de contrato antes del
  backtest;
- el engine vuelve a validar en la frontera de ejecución;
- el source se ejecuta solo en el worker aislado, con límites de recursos y sin
  red;
- el worker mantiene las verificaciones de runtime para handlers, indicadores,
  decisiones y artefactos.

## Pruebas necesarias

- Sintaxis y tipos inválidos producen diagnósticos con rangos.
- Un timeframe no declarado o inválido se rechaza.
- Un indicador ausente del timeframe o con `codeId` incorrecto se rechaza.
- Exports extra, handler asíncrono y decisión con forma inválida se rechazan.
- Un timeframe seleccionado sin handler produce una sugerencia informativa, no
  un error, mientras no se exija cobertura completa.
- La línea fantasma solo aparece cuando su inserción puede ubicarse de forma
  segura; al aceptarla se obtiene código válido y se conserva el resto del source.
- La sugerencia se actualiza al cambiar el source o los timeframes seleccionados
  y no se aplica si quedó obsoleta.
- Los diagnósticos se pueden recorrer con teclado y no dependen solo del color.
- El endpoint de validación no ejecuta el source.
- El endpoint de backtest rechaza source inválido aunque el cliente omita la
  validación previa.
- Una respuesta de validación atrasada no reemplaza los diagnósticos del source
  más reciente.
- Timeout, límite de tamaño y exceso de solicitudes se manejan de forma segura.
