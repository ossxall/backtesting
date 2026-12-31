# Diseño: validación rápida de estrategias

## Objetivo

Dar feedback útil mientras se edita el código de una estrategia y rechazar un
backtest antes de ejecutarlo si el código no cumple el contrato. La validación
estática no debe ejecutar el código del usuario ni sustituir el aislamiento del
worker que realiza el backtest.

## Estado actual

- `bin/strategy-lab/ui/src/components/StrategyCodeEditor.vue` emite cambios del
  editor, pero no solicita diagnósticos al engine. La extensión de CodeMirror
  ofrece edición y resaltado de TypeScript, no validación semántica.
- `bin/strategy-lab/engine/src/backtestRequest.ts` valida el esquema del JSON,
  los UUID, los timeframes de indicadores y límites básicos del source. No
  compara los handlers de la estrategia con las declaraciones del request.
- Al ejecutar el backtest, `bin/strategy-lab/engine/worker.ts` importa el source
  dentro del worker. `bin/strategy-lab/engine/src/strategy.ts` valida la forma
  de `onTimeframeClose` y los handlers; durante la evaluación se comprueba el
  formato de las decisiones y falla una consulta de indicador que no esté
  disponible para ese timeframe.
- El código ejecutable ya corre en un worker aislado. La validación rápida
  descrita aquí todavía no existe.

## Diseño recomendado

Separar validación estática y ejecución:

1. **Feedback en el editor:** la UI manda el source y las declaraciones
   relevantes al endpoint de validación tras una pausa breve.
2. **Validación autoritativa al ejecutar:** el endpoint de backtest llama a la
   misma implementación de validación que el endpoint del editor, antes de
   encolar el trabajo. Nunca se confía en que el navegador haya validado el
   código ni se mantienen dos implementaciones que puedan divergir.
3. **Ejecución aislada:** si las comprobaciones pasan, se encola el backtest y
   el worker aislado ejecuta la estrategia. Las comprobaciones de runtime y de
   los resultados siguen vigentes.

El endpoint de validación puede prescindir del dataset y de la identidad
persistida de la estrategia, pero debe resolver los contratos publicados de los
indicadores seleccionados para construir el contexto de tipos. Un fallo al
resolverlos o al ejecutar el análisis debe producir un estado de validación no
disponible; nunca debe presentarse como código válido. El endpoint de backtest
debe completar esa misma validación antes de crear o publicar el job.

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

`timeframes` es la declaración explícita de los timeframes seleccionados.
Actualmente la UI los representa como claves de `indicators`, incluso cuando su
lista está vacía. Para evitar dos interpretaciones del mismo request, el engine
debe comprobar que:

- `timeframes` no esté vacío, contenga timeframes válidos y no tenga duplicados;
- `indicators` tenga exactamente una clave por cada timeframe declarado,
  también cuando no haya indicadores seleccionados;
- cada lista de indicadores contenga UUID válidos y sin duplicados. El mismo
  UUID sí puede aparecer en timeframes distintos.

El límite de tamaño del request y del source debe aplicarse antes de resolver
contratos o iniciar el análisis.

Una ruta posible es
`POST /api/strategy-lab/engine/strategies/validate`. La respuesta debe contener
diagnósticos estructurados, sin repetir el source. Si el análisis termina, tanto
un resultado válido como uno inválido se responden con HTTP `200`; `valid` es
`true` o `false` según los diagnósticos. Por ejemplo:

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

Los rangos `start` y `end` son offsets desde cero, en unidades UTF-16, con rango
semiabierto `[start, end)`, para poder aplicarlos directamente en CodeMirror.
Deben estar dentro de `[0, source.length]` y `end` no puede ser menor que
`start`. Los mensajes no deben incluir el source completo ni información
interna del servidor. `valid` es `true` si y solo si no hay diagnósticos con
severidad `error`; las advertencias y la información no lo cambian ni bloquean
el backtest. Los diagnósticos pueden incluir acciones opcionales de ayuda.

Si no se pudo completar el análisis —por ejemplo, porque no se pudo resolver el
contrato publicado de un indicador, se agotó el timeout o falló el proceso del
type-checker—, el endpoint debe responder con HTTP `503` y un error estructurado
como:

```json
{
  "code": "VALIDATION_UNAVAILABLE",
  "message": "No se pudo validar el código."
}
```

No debe responder `valid: true` ni convertir el fallo en un diagnóstico de
código inválido. Los errores de tamaño y frecuencia pueden usar `413` y `429`,
respectivamente. Ninguna respuesta de error debe incluir el source ni detalles
internos.

El endpoint de backtest debe usar el mismo resultado de validación antes de
crear o publicar el job. Si el source es inválido, debe responder `422` con los
mismos diagnósticos y no crear el job; si la validación no está disponible, debe
responder `503` y tampoco encolarlo.

### Comprobaciones estáticas

Usar un parser y type-checker de TypeScript fijado por versión, con opciones de
compilación fijadas (`strict`, `noEmit` y sin resolución automática de
paquetes) y tipos de contrato generados a partir del request y de los contratos
publicados de indicadores. Los contratos deben proporcionar una representación
segura exclusivamente de tipos —por ejemplo, un esquema validado del que se
generen declaraciones virtuales— que publique los `codeId`, las formas de
salida y su nulabilidad.

La representación de tipos debe publicarse de forma inmutable junto con la
revisión ejecutable del indicador y quedar vinculada a ella por versión y
digest verificados por el engine. Así se evita validar contra tipos obsoletos o
correspondientes a otro `contractTs`. No tratar el `contractTs` ejecutable como
declaración de tipos ni importarlo o ejecutarlo durante la validación. Como
mínimo, comprobar:

- sintaxis y errores de tipos;
- que el módulo resultante del wrapper exporte únicamente
  `onTimeframeClose`;
- que el mapa tenga al menos un handler y sus claves sean timeframes válidos y
  declarados en el request;
- que los handlers sean síncronos y tengan el tipo de contexto correcto para su
  timeframe;
- que el acceso a indicadores use solo los indicadores disponibles en ese
  timeframe, usando sus `codeId` y tipos de salida publicados;
- que el retorno sea `undefined` o una decisión con la forma
  `{ action: "BUY" | "SELL" | "HOLD" }`.

El type-checker debe analizar el source sin emitir ni importar módulos de
usuario. Debe usar un host de compilación virtual y controlado, con las
declaraciones estándar necesarias y los tipos publicados permitidos, sin
resolución arbitraria de archivos, paquetes ni red. El type-checker por sí solo
no demuestra todas las restricciones de runtime: por ejemplo, los tipos
estructurales no garantizan que una decisión tenga exactamente una propiedad
propia, `action`, y las claves de un mapa pueden calcularse dinámicamente.
Para las restricciones que se quieran verificar antes de ejecutar, combinar el
análisis de tipos con comprobaciones explícitas del AST y definir un subconjunto
estático admitido. Si el validador no puede demostrar que una construcción
cumple ese subconjunto, debe emitir un error de análisis no soportado, no
ejecutarla para averiguarlo. El worker conserva siempre la validación runtime
como autoridad final.

Para que el subconjunto inicial sea verificable y predecible, se recomienda
admitir una única declaración ejecutable superior `const onTimeframeClose` cuyo
inicializador sea un literal de objeto. Sus claves deben ser propiedades
estáticas que nombren timeframes válidos; sus valores, funciones flecha o
funciones síncronas. Se deben rechazar spreads, claves calculadas, getters,
mutaciones del mapa después de declararlo, imports estáticos o dinámicos,
`require` y mecanismos de evaluación dinámica como `eval` o `Function` en
cualquier parte del source. Se permiten declaraciones de tipos auxiliares en el
source, pero no otras instrucciones ejecutables en el nivel superior. Los tipos
también pueden proceder exclusivamente del preludio virtual autorizado. El
wrapper que añade la exportación para el worker debe ser el mismo que usa el
análisis estático al construir el módulo virtual. Este subconjunto puede
ampliarse en versiones posteriores junto con pruebas.

El engine debe aplicar los límites existentes de tamaño y añadir límites de
tiempo, memoria y frecuencia de solicitudes al validador. No hace falta
arrancar un contenedor de backtest por cada edición; si el análisis se ejecuta
en el servidor, un proceso restringido y terminable por timeout limita mejor
el impacto de entradas patológicas. También se deben limitar la cantidad de
diagnósticos, la longitud de cada mensaje y el tamaño total de la respuesta. Si
se alcanza un límite, la respuesta debe indicarlo explícitamente —por ejemplo,
con `diagnosticsTruncated: true`— sin cambiar el valor correcto de `valid`.

La versión del compilador, las declaraciones de tipos y las reglas estáticas
deben estar fijadas y compartidas por la validación del editor y la del endpoint
de backtest, junto con las opciones del compilador, el preludio estándar
permitido y el wrapper del source, para evitar resultados distintos entre ambos
caminos. El navegador puede mostrar que una respuesta anterior quedó obsoleta,
pero no sustituye la validación autoritativa del servidor.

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
- Mostrar estados diferenciados de validando, válido, inválido y no se pudo
  validar; no bloquear la escritura.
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
- El endpoint de validación devuelve resultados completos como `200` y
  distingue la indisponibilidad con `503`; nunca informa código válido cuando
  no se completó el análisis.
- El endpoint de backtest rechaza source inválido aunque el cliente omita la
  validación previa, y lo hace antes de encolar el job usando la misma
  implementación y versión de tipos que el endpoint de validación.
- Un fallo al validar en el endpoint de backtest no crea ni publica un job.
- Una respuesta de validación atrasada no reemplaza los diagnósticos del source
  más reciente.
- Timeout, límite de tamaño y exceso de solicitudes se manejan de forma segura.
- Una respuesta con muchos errores queda acotada y señala si se truncaron los
  diagnósticos.
- La validación no importa ni ejecuta el source de estrategia ni el código
  ejecutable de los indicadores; el host del compilador no puede leer archivos
  o paquetes ajenos al entorno de tipos permitido.
- La representación de tipos publicada corresponde a la misma revisión
  inmutable del indicador y se rechaza si su versión o digest no coincide.
- Timeframes duplicados, desconocidos o inconsistentes con las claves de
  `indicators` se rechazan.
- Se rechazan o diagnostican las construcciones dinámicas que queden fuera del
  subconjunto estático admitido, sin intentar evaluarlas.
- Los rangos de diagnóstico se aplican correctamente con caracteres fuera del
  BMP y respetan el contrato de offsets UTF-16 semiabiertos.
