export interface IndicatorOutputDescriptor {
  readonly kind: "series";
  readonly valueType: "number";
  readonly nullable: boolean;
}

export type IndicatorOutputSchema = Readonly<
  Record<string, IndicatorOutputDescriptor>
>;

export function isOutputSchema(value: unknown): value is IndicatorOutputSchema {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;

  return Object.entries(value).every(([name, descriptor]) =>
    /^[A-Za-z][A-Za-z0-9_]*$/.test(name) &&
    isRecord(descriptor) &&
    (Object.getPrototypeOf(descriptor) === Object.prototype ||
      Object.getPrototypeOf(descriptor) === null) &&
    Object.keys(descriptor).length === 3 &&
    Object.hasOwn(descriptor, "kind") &&
    Object.hasOwn(descriptor, "valueType") &&
    Object.hasOwn(descriptor, "nullable") &&
    descriptor.kind === "series" &&
    descriptor.valueType === "number" &&
    typeof descriptor.nullable === "boolean"
  );
}

export function outputSchemasEqual(left: unknown, right: unknown): boolean {
  if (!isOutputSchema(left) || !isOutputSchema(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => {
      if (key !== rightKeys[index]) return false;
      const leftDescriptor = left[key]!;
      const rightDescriptor = right[key]!;
      return leftDescriptor.kind === rightDescriptor.kind &&
        leftDescriptor.valueType === rightDescriptor.valueType &&
        leftDescriptor.nullable === rightDescriptor.nullable;
    });
}

export function validateSchemaOutputs(
  outputSchema: IndicatorOutputSchema,
  outputs: unknown,
  length: number,
  path = "outputs",
): asserts outputs is Record<string, { kind: "series"; values: (number | null)[] }> {
  if (!isRecord(outputs)) {
    throw new TypeError(`${path} must be a plain object.`);
  }
  const prototype = Object.getPrototypeOf(outputs);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must be a plain JSON object.`);
  }
  const schemaKeys = Object.keys(outputSchema).sort();
  const outputKeys = Object.keys(outputs).sort();
  if (
    schemaKeys.length !== outputKeys.length ||
    schemaKeys.some((key, index) => key !== outputKeys[index])
  ) {
    throw new TypeError(`${path} and outputSchema must declare exactly the same output keys.`);
  }

  for (const name of schemaKeys) {
    const output = outputs[name];
    if (
      output &&
      typeof output === "object" &&
      (Object.getPrototypeOf(output) !== Object.prototype &&
        Object.getPrototypeOf(output) !== null)
    ) {
      throw new TypeError(`${path}.${name} must be a plain JSON object.`);
    }
    if (
      !isRecord(output) ||
      Object.keys(output).length !== 2 ||
      !Object.hasOwn(output, "kind") ||
      !Object.hasOwn(output, "values") ||
      output.kind !== "series" ||
      !Array.isArray(output.values)
    ) {
      throw new TypeError(`${path}.${name} must be a series output with a values array.`);
    }
    if (output.values.length !== length) {
      throw new RangeError(`${path}.${name} must align with all ${length} candles.`);
    }
    const descriptor = outputSchema[name]!;
    for (const [index, value] of output.values.entries()) {
      if (
        (value === null && !descriptor.nullable) ||
        (value !== null && (typeof value !== "number" || !Number.isFinite(value)))
      ) {
        throw new TypeError(`${path}.${name} has a value that violates its output schema at index ${index}.`);
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
