# Indicator Lab: ID de código para indicadores publicados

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

## Reglas para `codeId`

- Es obligatorio al publicar y no se puede cambiar después.
- Debe ser único, sin distinguir mayúsculas de minúsculas.
- Debe contener entre 1 y 120 caracteres ASCII, empezar con una letra o un
  número y continuar únicamente con letras, números, `.`, `_` o `-`.
- Se recomienda la convención `<INDICADOR>_v<N>`. Si cambia el comportamiento
  del indicador, se publica una nueva versión con otro `codeId`; no se modifica
  el indicador publicado.
- El nombre visible sigue siendo independiente de `codeId`.

La versión del ID (`_v1`) identifica la versión funcional del indicador. No es
lo mismo que `contractSchemaVersion`, que representa la versión del esquema del
contrato.

## Cambios necesarios

1. **Base de datos**
   - Añadir `code_id TEXT` a `indicator_lab.catalog`, con validación del formato
     y un índice único insensible a mayúsculas.
   - Rellenar los registros existentes con `code_id = id::text`.
   - Mantener `id` como UUID; no convertirlo ni regenerarlo.

2. **Servicio y API de indicadores**
   - Aceptar `codeId` al publicar y devolver `id` y `codeId` al publicar, listar
     y consultar indicadores.
   - Mantener `GET /get-indicator/{id}` y su búsqueda por UUID.
   - Informar conflictos de unicidad de `codeId` con HTTP `409` y el código
     `duplicate_code_id`.

3. **Formulario de publicación de Indicator Lab**
   - Añadir un campo obligatorio para `codeId`, con validación y manejo del
     error de duplicado.
   - Enviar `codeId` junto con el nombre, la descripción y el contrato.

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
   - Validar `codeId` y evitar claves duplicadas dentro de un backtest; no
     exigir que el ID de los metadatos sea igual al UUID del catálogo.

6. **Pruebas y documentación**
   - Probar formato inválido, colisiones que solo difieren en mayúsculas,
     publicación y consulta por UUID, y acceso al snapshot por `codeId`.
   - Verificar que publicaciones y estrategias anteriores siguen funcionando
     con sus UUIDs, que se conservarán como `codeId` durante la migración.

## Criterios de aceptación

- Una publicación requiere un `codeId` válido y único.
- El UUID sigue siendo la identidad técnica del registro y no cambia.
- `strategy-lab` selecciona indicadores mediante UUID, pero el código de la
  estrategia puede consultarlos mediante `codeId`.
- Las estrategias existentes que usan UUID como clave del snapshot siguen
  funcionando después de la migración.
