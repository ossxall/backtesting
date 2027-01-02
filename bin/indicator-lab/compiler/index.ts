export function createIndicator({ ChartGenerator }) {
  const fastPeriod = 12;
  const slowPeriod = 26;
  const signalPeriod = 9;
  const fastMultiplier = 2 / (fastPeriod + 1);
  const slowMultiplier = 2 / (slowPeriod + 1);
  const signalMultiplier = 2 / (signalPeriod + 1);
  const outputSchema = {
    macd: { kind: "series", valueType: "number", nullable: true },
    signal: { kind: "series", valueType: "number", nullable: true },
    histogram: { kind: "series", valueType: "number", nullable: true },
  } as const;

  let index = 0;
  let slowSeedSum = 0;
  let fastSeedSum = 0;
  let slowEma: number | null = null;
  let fastEma: number | null = null;
  let signalSeedSum = 0;
  let signalCount = 0;
  let signalEma: number | null = null;

  function run({ bar }) {
    if (index < slowPeriod) slowSeedSum += bar.close;
    if (index >= slowPeriod - fastPeriod && index < slowPeriod) {
      fastSeedSum += bar.close;
    }

    if (index === slowPeriod - 1) {
      slowEma = slowSeedSum / slowPeriod;
      fastEma = fastSeedSum / fastPeriod;
    } else if (index >= slowPeriod) {
      slowEma = (bar.close - slowEma!) * slowMultiplier + slowEma!;
      fastEma = (bar.close - fastEma!) * fastMultiplier + fastEma!;
    }

    let macd: number | null = null;
    let signal: number | null = null;
    let histogram: number | null = null;
    if (index >= slowPeriod - 1) {
      const line = fastEma! - slowEma!;
      if (signalCount < signalPeriod) {
        signalSeedSum += line;
        signalCount += 1;
        if (signalCount === signalPeriod) {
          signalEma = signalSeedSum / signalPeriod;
          macd = line;
          signal = signalEma;
          histogram = macd - signal;
        }
      } else {
        signalEma = (line - signalEma!) * signalMultiplier + signalEma!;
        macd = line;
        signal = signalEma;
        histogram = macd - signal;
      }
    }

    index += 1;
    return { macd, signal, histogram };
  }

  function visual<
    TTime extends number,
    TSeries extends Readonly<Record<string, readonly (number | null)[]>>
  >(timeline: readonly TTime[], series: TSeries) {
    const generator = new ChartGenerator();
    const chart = generator.createChart({
      id: "macd",
      title: "MACD",
      timeline,
    });
    chart.line(series.macd, {
      id: "macd-line",
      label: "MACD",
      color: "white",
    });
    chart.line(series.signal, {
      id: "signal-line",
      label: "Signal",
      color: "yellow",
    });
    chart.histogram(series.histogram, {
      id: "histogram",
      label: "Histogram",
      color: "purple",
      negativeColor: "#ef5350",
    }, (context) => {
      for (let cursor = 1; cursor < context.data.length; cursor += 1) {
        const current = context.data[cursor];
        const previous = context.data[cursor - 1];
        if (current === null || previous === null) continue;

        const rising = current > previous;
        context.colorAt(
          context.times[cursor]!,
          current >= 0
            ? rising
              ? "#26a69a"
              : "#80cbc4"
            : rising
              ? "#ef9a9a"
              : "#ef5350",
        );

        if (previous <= 0 && current > 0) {
          context.marker({
            time: context.times[cursor]!,
            value: 0,
            shape: "diamond",
            color: "#26a69a",
            label: "Zero",
          });
        }
      }
    });
    return generator.build();
  }

  return { outputSchema, run, visual };
}
