import { TIMEFRAMES, type DeclaredIndicator, type Timeframe } from "./types.ts";

export const CODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function parseDeclaredIndicators(value: unknown): DeclaredIndicator[] {
  if (!Array.isArray(value)) {
    throw new TypeError("declaredIndicators must be an array.");
  }
  const seenCodeIds = new Set<string>();
  const result: DeclaredIndicator[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isRecord(raw) || Object.keys(raw).some((key) => key !== "codeId" && key !== "timeframes")) {
      throw new TypeError(`declaredIndicators[${index}] has an invalid shape.`);
    }
    if (typeof raw.codeId !== "string" || !CODE_ID_PATTERN.test(raw.codeId)) {
      throw new TypeError(`declaredIndicators[${index}].codeId is invalid.`);
    }
    const key = raw.codeId.toLowerCase();
    if (seenCodeIds.has(key)) {
      throw new TypeError(`Duplicate declared codeId '${raw.codeId}'.`);
    }
    seenCodeIds.add(key);
    if (
      !Array.isArray(raw.timeframes) ||
      raw.timeframes.length === 0 ||
      raw.timeframes.some((timeframe) =>
        typeof timeframe !== "string" || !TIMEFRAMES.includes(timeframe as Timeframe)
      ) ||
      new Set(raw.timeframes).size !== raw.timeframes.length
    ) {
      throw new TypeError(`declaredIndicators[${index}].timeframes must contain unique supported timeframes.`);
    }
    result.push({
      codeId: raw.codeId,
      timeframes: [...raw.timeframes] as Timeframe[],
    });
  }
  const pairs = result.reduce((count, item) => count + item.timeframes.length, 0);
  if (result.length > 8 || pairs > 24) {
    throw new RangeError("A backtest may declare at most 24 indicator/timeframe pairs and 8 indicators.");
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
