/**
 * A complete incremental source example accepted by compileContract().
 * The compiler creates an isolated factory instance, sends it one final OHLCV
 * bar at a time, and calls visual once with the completed output series.
 */
export const exampleContractSource = String.raw`
export function createIndicator({ ChartGenerator }) {
  const period = 20;
  const outputSchema = {
    sma20: { kind: "series", valueType: "number", nullable: true },
  } as const;
  let sum = 0;
  const window: number[] = [];

  function run({ bar }) {
    window.push(bar.close);
    sum += bar.close;
    if (window.length > period) {
      sum -= window.shift()!;
    }
    return { sma20: window.length === period ? sum / period : null };
  }

  function visual<
    TTime extends number,
    TSeries extends Readonly<Record<string, readonly (number | null)[]>>
  >(timeline: readonly TTime[], series: TSeries) {
    const generator = new ChartGenerator();
    generator
      .createChart({
      id: "price-with-sma",
      title: "Price with SMA 20",
      timeline,
    })
    .line(series.sma20, {
      id: "sma-20",
      label: "SMA 20",
      color: "orange",
    });

    return generator.build();
  }

  return { outputSchema, run, visual };
}
`;
