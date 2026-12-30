# Mejoras para integrar Strategy Lab con el engine

## Objetivo

Conectar `strategy-lab/ui` con `strategy-lab/engine` para que **Run backtest**
envíe la configuración y el código de estrategia al engine, y este ejecute el
backtest usando los indicadores publicados en el Indicators Service.

El engine no debe mantener copias locales del catálogo ni del código fuente de
los indicadores. Debe resolver los IDs publicados consultando el servicio.

## Estado de implementación

- `ui/src/App.vue` construye el config y lo envía por `POST
  /api/strategy-lab/engine/backtests`; presenta el estado o error en la UI.
- `ui/src/services/backtestConfig.ts` incluye el código actual del bloque
  Strategy como `strategy.source`.
- `engine/server.ts` ofrece el catálogo de datasets y recibe solicitudes de
  backtest. Valida el dataset contra el catálogo, limita/valida el body y no
  modifica `config.json`.
- `engine/index.ts`: el CLI lee `engine/config.json`. En cambio,
  `runBacktest()` ya acepta un objeto de configuración, por lo que la API puede
  ejecutar la solicitud directamente sin sobrescribir ese archivo compartido.
- El CLI sigue usando indicadores y estrategias locales. La API consulta el
  Indicators Service por UUID, verifica ID, hash y schema, y no usa fallback
  local.
- El engine ya resamplea los timeframes ofrecidos por la UI: `1m`, `3m`, `5m`,
  `15m`, `30m`, `1h`, `2h`, `4h`, `6h`, `8h`, `12h`, `1d`, `3d` y `1w`.
- **La ejecución de `strategy.source` y de contratos remotos sigue deshabilitada
  en la API**: las solicitudes que los requieren reciben `503` hasta que exista
  el worker aislado descrito en Seguridad y validación. Una solicitud sin
  estrategia ni indicadores puede ejecutarse de forma síncrona.

## Flujo propuesto

1. La UI construye el config con el dataset seleccionado, los UUID de
   indicadores por timeframe y el código escrito en el bloque Strategy.
2. La UI envía el config al engine por `POST
   /api/strategy-lab/engine/backtests`. El gateway ya enruta el prefijo
   `/api/strategy-lab/engine/*` al servidor del engine.
3. El engine valida el config y resuelve cada UUID único en el Indicators
   Service mediante `GET
   /api/indicator-lab/indicators/get-indicator/{id}`.
4. El engine verifica la respuesta del servicio. Cuando exista el worker
   aislado, preparará y ejecutará los contratos sobre las velas del timeframe
   correspondiente.
5. Cuando se implemente el worker aislado, el engine ejecutará la estrategia,
   persistirá el resultado del backtest y responderá con el ID y el estado o
   resumen de la ejecución.

Se recomienda configurar la URL base del Indicators Service mediante una
variable de entorno. La petición debe hacerla el engine, no la UI, para que la
resolución y validación de los indicadores pertenezcan al proceso de backtesting.

## Formato del config

El código TypeScript debe ser un **string JSON**; no puede enviarse como código
sin comillas. Por ejemplo:

```json
{
  "dataset": "binance-futures-BTCUSDT-1m",
  "indicators": {
    "30m": ["a2f12410-ef8b-45c2-b648-796eb4da14a3"],
    "1m": []
  },
  "strategy": {
    "source": "export const definition: StrategyRuleDefinition = { /* ... */ }"
  }
}
```

La definición recibida debe cumplir `StrategyRuleDefinition` y exportar una
`definition` con `id`, `version`, `run` y, opcionalmente, `evaluateOn`. El
contrato definitivo del campo (`source` o `code`) debe coincidir entre la UI y
el engine. La identidad de la estrategia se deriva de la definición recibida;
no debe sustituirse silenciosamente por la estrategia de ejemplo local.

## Solicitud al hacer clic en Run backtest

La petición propuesta desde la UI es:

```http
POST /api/strategy-lab/engine/backtests
Content-Type: application/json
```

Ejemplo de body:

```json
{
  "dataset": "binance-futures-BTCUSDT-1m",
  "indicators": {
    "30m": ["a2f12410-ef8b-45c2-b648-796eb4da14a3"],
    "1m": []
  },
  "strategy": {
    "source": "export const definition: StrategyRuleDefinition = { id: 'mi-estrategia', version: '1.0.0', evaluateOn: ['30m'], run({ timeframes }) { /* lógica */ } };"
  }
}
```

`strategy.source` contiene como string JSON el código TypeScript completo de la
definición. Los timeframes y UUIDs son ilustrativos: la UI envía los que estén
seleccionados y soportados. No se envían parámetros de indicadores. El nombre
`source` debe mantenerse consistente entre UI y engine. El endpoint ya valida
la solicitud y resuelve los indicadores publicados; devuelve `503` si la
solicitud requiere ejecutar código hasta que se implemente el aislamiento.

## Resolución de indicadores

El endpoint de detalle del Indicators Service devuelve el UUID, `contractTs`,
`sha256` y `contractSchemaVersion`. El engine debe:

- Consultar el endpoint por cada ID único en la configuración; si un indicador
  está seleccionado en varios timeframes, reutilizar la respuesta en memoria
  durante ese backtest y ejecutarlo sobre cada serie necesaria.
- Tratar los contratos publicados como inmutables: no modificar ni reemplazar el
  contenido asociado a un UUID existente. Cualquier cambio debe publicarse como
  un contrato nuevo con un UUID propio; los contratos anteriores deben seguir
  disponibles para reproducir backtests ya registrados.
- Confirmar que el ID devuelto coincide con el solicitado, que el hash del
  contenido coincide con `sha256` y que la versión del contrato está soportada.
- Validar que el código y su resultado cumplen el contrato aceptado antes de
  incorporar sus outputs a la estrategia.
- Fallar explícitamente si el servicio no está disponible, el ID no existe o
  el contrato es inválido. No usar una copia local como fallback.

No persistir ni mantener un catálogo o copia del código de los indicadores en
el engine. Guardar los outputs calculados como parte del backtest es distinto
de guardar las definiciones. Para trazabilidad, registrar en la identidad del
backtest el ID y hash de cada contrato utilizado, junto con su versión de
schema.

## Parámetros de indicadores

Los indicadores continúan sin parámetros configurables. La UI envía solo IDs y
timeframes; no se deben agregar parámetros de indicador al config, al contrato
de ejecución ni a la solicitud del usuario. Los valores propios de cada
indicador permanecen fijados en su implementación publicada, conforme al diseño
actual.

## Seguridad y validación

> **Aplazado para una etapa futura:** el aislamiento de la ejecución de
> estrategias e indicadores (worker/contenedor y límites de recursos) lo
> implementará el usuario más adelante; no forma parte del alcance actual.
> Hasta entonces, no habilitar la ejecución de código no confiable.

Como requisito futuro, el código de estrategia enviado desde la UI no debe
importarse ni evaluarse directamente dentro del proceso HTTP principal del
engine. Su ejecución debe aislarse en un worker/proceso con límites de tiempo y
recursos, acceso restringido al filesystem y a la red, y terminación forzada al
superar esos límites. La validación sintáctica o de tipos, por sí sola, no es
aislamiento.

Cuando se aborde esa etapa, para los indicadores el engine deberá validar y
ejecutar el contrato publicado con las mismas restricciones funcionales que
espera el Indicators Service; no deberá confiar únicamente en que el código se
compiló al publicarse. Ambos tipos de ejecución deberán tener límites de tiempo
y recursos.

Además:

- Validar el dataset contra el catálogo del engine y construir su ruta solo a
  partir de un ID permitido; no aceptar rutas arbitrarias del cliente.
- Rechazar timeframes no soportados y UUIDs malformados antes de iniciar el
  trabajo.
- Limitar el tamaño del config y del código de estrategia.
- No modificar `config.json` compartido al recibir solicitudes HTTP: usar el
  config validado en memoria para esa ejecución.
- No aceptar parámetros configurables para los indicadores.

## Ejecuciones y reproducibilidad

Los backtests pueden tardar más que una petición HTTP normal. Se recomienda que
el endpoint de creación devuelva `202 Accepted` con un `jobId`, y que la UI
consulte el estado y luego obtenga el resultado. Si se opta inicialmente por
una petición síncrona, establecer límites y timeouts coherentes en el servidor
y gateway.

El config y la identidad del backtest deben permitir distinguir cambios en el
código de estrategia o en el contrato de un indicador. El hash del código de
estrategia y los hashes de indicadores publicados deben participar en la
identidad, de modo que cambios de fuente no reutilicen accidentalmente un
resultado anterior. La configuración enviada puede persistirse como snapshot
del backtest; esto no implica almacenar localmente el catálogo ni el código de
los indicadores.

## Compatibilidad de timeframes

El engine debe soportar los timeframes comunes ofrecidos por la UI:
`1m`, `3m`, `5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `6h`, `8h`, `12h`, `1d`,
`3d` y `1w`. La UI y el engine deben compartir exactamente esta lista. Cada
timeframe debe tener su resampling y disponibilidad de candles implementados y
probados en el engine antes de mostrarse como opción en la UI.

Las estrategias deben consultar indicadores con los mismos IDs UUID recibidos
en el config. No deben depender de nombres de archivo locales como `rsi`.

## Pruebas necesarias

- La UI incluye en el config el código actual del bloque Strategy y envía la
  solicitud al endpoint de backtests.
- El engine acepta UUIDs, consulta el detalle de cada indicador una sola vez
  por ejecución y ejecuta el contrato para todos los timeframes seleccionados.
- El engine rechaza IDs inexistentes, hash/schema no válidos, errores del
  Indicators Service y timeframes no soportados, sin fallback local.
- El config no acepta parámetros de indicadores.
- La ejecución de estrategia no bloquea ni compromete el proceso HTTP ante
  errores, timeouts o consumo excesivo de recursos.
- Dos fuentes distintas (estrategia o indicador) producen identidades de
  backtest distintas.
