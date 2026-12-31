# Indicator Lab: identificadores de código para indicadores publicados

## Objetivo

Permitir que una estrategia consulte un indicador con una clave legible:

```ts
const rsi = snapshot?.indicators.get("RSI_WITH_EMA_9_v1");
```

La nueva clave **no reemplaza el UUID existente**. Cada indicador publicado tendrá
dos identificadores con propósitos distintos:

- `id`: UUID técnico, usado por la API, las selecciones de `strategy-lab` y los
  registros persistidos.
- `codeId`: clave estable para el código de las estrategias, por ejemplo
  `RSI_WITH_EMA_9_v1`.

En el código de una estrategia se usa `codeId`; el UUID queda como detalle de
identidad y resolución del catálogo. No se debe exigir que el código de la
estrategia conozca ni persista UUIDs.

## Reglas para `codeId`

- Es obligatorio al publicar y no se puede cambiar después.
- Debe ser único en el catálogo, sin distinguir mayúsculas de minúsculas, para
  que una estrategia siempre resuelva la misma clave a un solo indicador.
- Debe contener entre 1 y 120 caracteres ASCII, empezar con una letra o un
  número y continuar únicamente con letras, números, `.`, `_` o `-`.
- Se recomienda la convención `<INDICADOR>_v<N>`. Si cambia el comportamiento
  del indicador, se publica una nueva versión con otro `codeId`; no se modifica
  el indicador publicado. Un `codeId` identifica una versión funcional
  inmutable.
- El nombre visible sigue siendo independiente de `codeId`.
- El contrato de salida también debe mantenerse compatible con su
  `contractSchemaVersion`; la versión del contrato no sustituye la versión
  funcional identificada por `codeId`.

La versión del ID (`_v1`) identifica la versión funcional del indicador. No es
lo mismo que `contractSchemaVersion`, que representa la versión del esquema del
contrato.

## Cambios necesarios

1. **Base de datos**
   - Añadir `code_id TEXT` a `indicator_lab.catalog`, con validación del formato
     y un índice único insensible a mayúsculas.
   - Asignar `codeId` a los registros existentes durante la migración. Cuando
     sea viable, usar una tabla de mapeo revisada que les dé claves legibles y
     estables. Para los casos que no se puedan mapear con confianza, usar un
     valor determinista como `legacy_<UUID>`.
   - Tratar también los `codeId` asignados en la migración como inmutables. Si
     se asignó un valor `legacy_<UUID>`, publicar un nuevo indicador con un
     `codeId` legible para ofrecer una clave legible a estrategias nuevas; no
     renombrar silenciosamente el ID migrado.
   - Mantener `id` como UUID; no convertirlo ni regenerarlo.

2. **Servicio y API de indicadores**
   - Aceptar `codeId` al publicar y devolver `id` y `codeId` al publicar, listar
     y consultar indicadores.
   - Mantener `GET /get-indicator/{id}` y su búsqueda por UUID.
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
   - Para estrategias ya publicadas que consultan el snapshot mediante UUID,
     conservar ese UUID como alias de compatibilidad hacia el mismo resultado.
     No retirar los alias hasta que exista una migración explícita de las
     estrategias afectadas; no establecer una fecha arbitraria de retirada.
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
     indicators: [
       { codeId: "RSI_WITH_EMA_9_v1", timeframes: ["1m"] },
     ]
     ```

   - Usar esa declaración como fuente de verdad de las dependencias de la
     estrategia: resolver cada `codeId` al indicador del catálogo y validar
     antes del backtest que existe y que su contrato de salida es compatible.
     El UUID sigue siendo la identidad técnica usada por el grafo y el motor.
   - Validar que el conjunto de UUIDs seleccionados en el grafo corresponde
     exactamente al conjunto de `codeId` declarado, después de resolver ambos
     al mismo catálogo. Si no coincide, rechazar la configuración antes de
     ejecutar; no escoger silenciosamente una de las dos definiciones.
   - Preparar los indicadores declarados. El código de `run` puede consultarlos
     directamente por `codeId`:

     ```ts
     const rsi = snapshot?.indicators.get("RSI_WITH_EMA_9_v1");
     ```

   - El acceso dinámico desde `run` no debe depender de buscar indicadores por
     nombre visible ni por UUID.

7. **Pruebas y documentación**
   - Probar formato inválido, colisiones que solo difieren en mayúsculas,
     publicación y consulta por UUID, declaración y validación de dependencias,
     y acceso al snapshot por `codeId`.
   - Verificar que las estrategias nuevas usan `codeId` y que las estrategias
     existentes que usan UUID en el snapshot siguen funcionando mediante el
     alias de compatibilidad.
   - Probar que los alias UUID no pueden colisionar ni sobrescribir un
     `codeId`.
   - Verificar la asignación de `codeId` durante la migración, incluidos los
     valores `legacy_<UUID>` de respaldo, y que el UUID técnico no cambia.
   - Probar que una discrepancia entre los indicadores del grafo y los
     `codeId` declarados se rechaza antes de ejecutar el backtest.

## Criterios de aceptación

- Una publicación requiere un `codeId` válido y único.
- El UUID sigue siendo la identidad técnica del registro y no cambia.
- `strategy-lab` selecciona indicadores mediante UUID, mientras que las
  estrategias declaran y consultan los indicadores mediante `codeId`.
- El backtest rechaza discrepancias entre los UUID seleccionados y las
  dependencias declaradas, en lugar de resolverlas silenciosamente.
- El backtest valida las dependencias y contratos declarados antes de ejecutar
  la estrategia.
- Las estrategias existentes que usan UUID como clave del snapshot siguen
  funcionando mediante alias UUID, sin convertirlos en los `codeId` de los
  indicadores ni retirar la compatibilidad sin una migración explícita.
