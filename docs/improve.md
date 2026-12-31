# Indicator Lab: identificadores de código para indicadores publicados

## Objetivo

Permitir que una estrategia consulte un indicador con una clave legible:

```ts
export const definition = {
  run({ timeframes }) {
    const snapshot = timeframes.get("1m");
    const rsi = snapshot?.indicators.get("RSI_WITH_EMA_9_V1");
  },
};
```

La nueva clave **no reemplaza el UUID existente**. Cada indicador publicado tendrá
dos identificadores con propósitos distintos:

- `id`: UUID técnico, usado por la API, las selecciones de `strategy-lab` y los
  registros persistidos.
- `codeId`: clave estable para el código de las estrategias, por ejemplo
  `RSI_WITH_EMA_9_V1`.

En el código de una estrategia se usa `codeId`; el UUID queda como detalle de
identidad y resolución del catálogo. No se debe exigir que el código de la
estrategia conozca ni persista UUIDs.

## Reglas para `codeId`

- Es obligatorio al publicar y no se puede cambiar después.
- Debe ser único en el catálogo, sin distinguir mayúsculas de minúsculas, para
  que una estrategia siempre resuelva la misma clave a un solo indicador.
- Para nuevas publicaciones, debe contener entre 1 y 120 caracteres ASCII:
  únicamente letras mayúsculas (`A`–`Z`), números (`0`–`9`) y `_`; debe empezar
  con una letra y terminar con una letra o número. Se permiten `_` consecutivos.
- Se recomienda la convención `<INDICADOR>_V<N>`. Si cambia el comportamiento
  del indicador, se publica una nueva versión con otro `codeId`; no se modifica
  el indicador publicado. Un `codeId` identifica una versión funcional
  inmutable.
- Los `codeId` ya publicados con el formato anterior se conservan como
  identificadores legacy inmutables. Se pueden seguir resolviendo para no romper
  estrategias existentes, pero no se deben usar en nuevas publicaciones.
- El nombre visible sigue siendo independiente de `codeId`.
- El contrato de salida también debe mantenerse compatible con su
  `contractSchemaVersion`; la versión del contrato no sustituye la versión
  funcional identificada por `codeId`.

La versión del ID (`_V1`) identifica la versión funcional del indicador. No es
lo mismo que `contractSchemaVersion`, que representa la versión del esquema del
contrato.

## Cambios necesarios

1. **Base de datos**
   - Añadir `code_id TEXT` a `indicator_lab.catalog`, con validación del formato
     nuevo para publicaciones nuevas e índice único insensible a mayúsculas.
     Los valores previos que no cumplan el formato se conservan como legacy.
     Durante la migración la columna
     puede ser nullable para permitir el backfill; al terminar, debe quedar
     `NOT NULL`.
   - Asignar `codeId` a los registros existentes durante la migración. Cuando
     sea viable, usar una tabla de mapeo revisada que les dé claves legibles y
     estables. Para los casos que no se puedan mapear con confianza, usar un
     valor determinista como `legacy_<UUID>`.
   - Tratar también los `codeId` asignados en la migración como inmutables. Si
     se asignó un valor `legacy_<UUID>`, publicar un nuevo indicador con un
     `codeId` legible para ofrecer una clave legible a estrategias nuevas; no
     renombrar silenciosamente el ID migrado.
   - Impedir cambios de `code_id` en la base de datos después del backfill
     (por ejemplo, con un trigger que rechace cambios de valor). La validación
     de la interfaz o del servicio por sí sola no garantiza la inmutabilidad.
   - Mantener `id` como UUID; no convertirlo ni regenerarlo.

2. **Servicio y API de indicadores**
   - Aceptar `codeId` al publicar y devolver `id` y `codeId` al publicar, listar
     y consultar indicadores.
   - Mantener `GET /get-indicator/{id}` y su búsqueda por UUID.
   - Exponer una consulta por `codeId` (por ejemplo,
     `GET /get-indicator-by-code-id/{codeId}`), que resuelva sin distinguir
     mayúsculas y devuelva también el UUID canónico del registro.
   - Informar conflictos de unicidad de `codeId` con HTTP `409` y el código
     `duplicate_code_id`.
   - Mantener el UUID como identidad técnica en las respuestas y operaciones
     existentes; no resolver una publicación nueva por nombre visible.

3. **Formulario de publicación de Indicator Lab**
   - Añadir un campo obligatorio para `codeId`, con validación y manejo del
     error de duplicado.
   - Enviar `codeId` junto con el nombre, la descripción y el contrato.
   - Explicar que el `codeId` publicado es inmutable y que un cambio funcional
     requiere publicar otra versión.

4. **Catálogo de Strategy Lab**
   - Incluir `codeId` en el tipo y los datos del catálogo, y mostrarlo junto al
     nombre del indicador.
   - Seguir guardando y enviando el UUID para seleccionar el indicador en el
     grafo y resolver el contrato del backtest.

5. **Motor y worker de backtests**
   - Mantener las solicitudes y la resolución del catálogo basadas en UUID.
   - Propagar el `codeId` del indicador resuelto hasta el worker.
   - Usar `codeId` como clave de `snapshot.indicators`, mientras que el mapa
     interno de módulos y la resolución del contrato siguen usando el UUID.
   - Validar `codeId` y evitar claves duplicadas dentro de un backtest. La
     unicidad debe coincidir con la regla del catálogo (insensible a
     mayúsculas).
   - Comparar las dependencias y la selección del grafo como pares
     `(UUID resuelto, timeframe)`, no como conjuntos planos de UUID. Así se
     rechaza tanto un indicador ausente o adicional como el mismo indicador
     seleccionado en un timeframe distinto del declarado.
   - Para estrategias ya publicadas que consultan el snapshot mediante UUID,
     conservar ese UUID como alias de compatibilidad hacia el mismo resultado.
     No retirar los alias hasta que exista una migración explícita de las
     estrategias afectadas; no establecer una fecha arbitraria de retirada.
     La migración debe añadir a cada estrategia su declaración de dependencias
     por `codeId` y el manifiesto correspondiente, aunque su código siga
     consultando el snapshot mediante UUID.
     El alias no es otro indicador, no reemplaza el `codeId` y no debe usarse
     en estrategias nuevas.
   - Un alias UUID nunca debe ocultar un `codeId`; detectar y rechazar cualquier
     colisión al construir el snapshot.
   - Verificar la identidad técnica del indicador resuelto con el UUID del
     catálogo; no confundirla con la clave `codeId` expuesta al código de la
     estrategia.

6. **Dependencias declaradas por la estrategia**
   - Declarar los indicadores que necesita cada estrategia mediante sus
     `codeId` y los timeframes requeridos. Por ejemplo:

     ```ts
     export const definition = {
       // ...
       indicators: [
          { codeId: "RSI_WITH_EMA_9_V1", timeframes: ["1m"] },
       ],
       // ...
     };
     ```

   - Como el servicio no debe ejecutar el código de la estrategia para descubrir
     sus dependencias, la solicitud de backtest transporta la misma lista como
     manifiesto junto con `strategy.source`:

     ```ts
     strategy: {
       source: strategySource,
       declaredIndicators: [
          { codeId: "RSI_WITH_EMA_9_V1", timeframes: ["1m"] },
       ],
     }
     ```

     Strategy Lab debe capturar esta lista como metadatos explícitos de la
     estrategia y enviarla como `declaredIndicators`; no debe obtenerla
     ejecutando ni evaluando `strategy.source`. La estrategia debe declarar la
     misma lista en `definition.indicators`. Para estrategias existentes, la
     migración debe añadir ambas declaraciones antes de exigir este manifiesto
     en las solicitudes; mientras tanto, sus accesos por UUID se mantienen
     mediante los alias de compatibilidad descritos arriba.

     El manifiesto permite resolver dependencias y validar el grafo antes de
     encolar el backtest. Ya dentro del worker aislado, se debe comprobar que
     coincide exactamente con `definition.indicators` antes de llamar a
     `run`; si difiere, se rechaza el job sin ejecutar la estrategia.

   - Usar esa declaración como fuente de verdad de las dependencias de la
     estrategia: resolver cada `codeId` al indicador del catálogo y validar
     antes de encolar que existe y que su contrato de salida es compatible. El
     UUID sigue siendo la identidad técnica usada por el grafo y el motor.
   - Resolver en el servicio cada `codeId` del manifiesto al UUID canónico.
     Comparar exactamente los pares `(UUID, timeframe)` resultantes con los
     pares seleccionados en el grafo. Si no coinciden, rechazar la
     configuración antes de encolar; no escoger silenciosamente una de las
     dos definiciones.
   - Incluir en el job el `codeId` canónico junto al UUID y contrato resueltos.
     El worker debe verificar que el manifiesto, los contratos y la selección
     del grafo son consistentes antes de preparar los indicadores.
   - Preparar los indicadores declarados. El código de `run` puede consultarlos
     directamente por `codeId`:

     ```ts
      const rsi = snapshot?.indicators.get("RSI_WITH_EMA_9_V1");
     ```

   - El acceso dinámico desde `run` no debe depender de buscar indicadores por
     nombre visible ni por UUID.

7. **Pruebas y documentación**
   - Probar formato inválido, colisiones que solo difieren en mayúsculas,
     publicación y consulta por UUID, declaración y validación de dependencias,
     consulta por `codeId` y acceso al snapshot por `codeId`.
   - Verificar que las estrategias nuevas usan `codeId` y que las estrategias
     existentes que usan UUID en el snapshot siguen funcionando mediante el
     alias de compatibilidad.
   - Probar que los alias UUID no pueden colisionar ni sobrescribir un
     `codeId`.
   - Verificar la asignación de `codeId` durante la migración, incluidos los
     valores `legacy_<UUID>` de respaldo, y que el UUID técnico no cambia.
   - Probar que una discrepancia entre los indicadores del grafo y los
     `codeId` o timeframes declarados se rechaza antes de encolar el backtest.
   - Probar que una discrepancia entre el manifiesto de la solicitud y
     `definition.indicators` se rechaza en el worker antes de ejecutar `run`.
   - Probar que la base de datos rechaza cambios posteriores de `code_id`.

## Criterios de aceptación

- Una publicación requiere un `codeId` válido y único.
- El UUID sigue siendo la identidad técnica del registro y no cambia.
- `strategy-lab` selecciona indicadores mediante UUID, mientras que las
  estrategias declaran y consultan los indicadores mediante `codeId`.
- El backtest rechaza discrepancias entre los UUID seleccionados y las
  dependencias declaradas, incluyendo timeframes, en lugar de resolverlas
  silenciosamente.
- El backtest valida las dependencias y contratos declarados antes de ejecutar
  la estrategia.
- El worker verifica que el manifiesto de dependencias recibido coincide con
  `definition.indicators` antes de ejecutar la estrategia.
- Las estrategias existentes que usan UUID como clave del snapshot siguen
  funcionando mediante alias UUID, sin convertirlos en los `codeId` de los
  indicadores ni retirar la compatibilidad sin una migración explícita.
