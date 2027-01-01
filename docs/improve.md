# Diseño: generación atómica de frames en Open Charts

## Objetivo

Añadir a `bin/shared/open-charts` un modo incremental para generar un frame
visual por cada barra procesada por un indicador. Cada llamada produce un
documento atómico de un solo timestamp; al final, los frames se unen en un
`ChartDocument` completo.

El indicador calcula el valor de su barra. Open Charts valida y representa ese
valor y sus visuales; no calcula indicadores ni conserva su estado matemático.

## Ejemplo de uso previsto

```ts
const generator = new ChartGeneratorAtomic();

generator
  .createChart({
    id: "rsi_pane",
    title: `RSI ${RSI_PERIOD}`,
    // Un frame representa un solo instante.
    timeline: [bar.time],
  })
  .priceLine(70, {
    id: "ref_70",
    color: "#787B86",
    layer: "background",
    lineWidth: 1,
    lineStyle: "dashed",
    axisLabel: false,
  })
  .priceLine(30, {
    id: "ref_30",
    color: "#787B86",
    layer: "background",
    lineWidth: 1,
    lineStyle: "dashed",
    axisLabel: false,
  })
  .line([rsiValue], {
    id: "rsi_line",
    label: `RSI ${RSI_PERIOD}`,
    color: "#2962FF",
    lineWidth: 2,
  });

const frame = generator.update();
```

`frame` contiene un solo punto temporal para `rsi_line` y las definiciones
visuales asociadas al chart. Los datos de todas las barras no se devuelven en
cada frame.

## Cambios necesarios

1. **Añadir `ChartGeneratorAtomic`.** Implementarlo como API nueva y mantener
   `ChartGenerator` y su modo batch sin cambios incompatibles.
2. **Definir el contrato de un frame.** `update()` devuelve un
   `ChartDocument` atómico con un único timestamp y los puntos correspondientes
   a ese frame.
3. **Validar entradas de un punto.** El timeline de cada chart debe contener un
   solo timestamp; las series de datos deben contener exactamente un punto y
   estar alineadas con ese timestamp. En series escalares, el punto puede ser
   `null` durante el calentamiento del indicador.
4. **Incluir visuales atómicos.** Los colores por punto, marcadores y etiquetas
   producidos para el frame deben aparecer en ese mismo documento. Sus tiempos
   deben coincidir con el timestamp del frame y sus coordenadas deben pasar las
   validaciones existentes.
5. **Unir frames.** Añadir una utilidad pública —por ejemplo,
   `mergeChartFrames(frames)`— que:
   - concatene los puntos de series dinámicas por timestamp;
   - combine colores y anotaciones visuales de los puntos correspondientes;
   - compruebe que los IDs, tipos, opciones y metadatos de charts y series sean
     consistentes entre frames;
   - conserve una sola definición de series estáticas, como `priceLine`, en
     lugar de repetirla por cada barra.
6. **Definir el orden y las revisiones.** Los timestamps nuevos deben ser
   crecientes. Un frame repetido para el timestamp más reciente reemplaza sus
   puntos y visuales, sin duplicarlos. Las inserciones o correcciones fuera de
   orden se rechazan en la primera versión.
7. **Exportar los símbolos nuevos** desde `src/generator/index.ts` y documentar
   el modo atómico en la documentación de Open Charts.
8. **Añadir pruebas** para frames de un punto, visuales, reemplazo del último
   timestamp, merge de series dinámicas, deduplicación de referencias estáticas,
   errores de alineación y compatibilidad del generador batch.

## Visuales

El modo atómico debe devolver el visual junto con los datos del mismo frame.
Los callbacks visuales existentes pueden ejecutarse contra el punto del frame
actual y serializar su resultado allí; no deben volver a recorrer el historial
en cada actualización.

La primera versión cubre colores por punto, marcadores y etiquetas, que ya
forman parte del modelo visual de Open Charts. Los comandos de dibujo `custom`
y los perfiles no son necesarios para el ejemplo de RSI y pueden quedar fuera
del modo atómico inicial.

## Fuera de alcance

- Cambios en contratos o ejecución de indicadores fuera de
  `bin/shared/open-charts`.
- Cálculo o administración del estado interno de indicadores.
- Aplicación de cada frame a un `ChartClient` en vivo. Este diseño genera y une
  frames; la actualización directa del renderer puede añadirse por separado.
- Sustituir o retirar la API batch existente.
