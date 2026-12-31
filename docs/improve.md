# Design: self-describing Strategy Lab indicator outputs

## Context

Indicator Lab contracts currently return a schema-v1 result:

```ts
{
  schemaVersion: 1,
  outputs: {
    rsi: { kind: "series", values },
  },
  visual,
}
```

The compiler validates the result and requires each output to be an aligned
series of finite numbers or `null`. Strategy Lab then extracts one value per
series for each candle. Strategy code can access values such as
`snapshot.current.rsi`, but static validation only knows that outputs are
`Record<string, number | null>`; it does not know the available output names,
and it treats every output as nullable.

Published indicator contracts are separately versioned with
`contractSchemaVersion`. Both the compiler result and the published catalog
currently support version 1. Strategy validation intentionally does not parse
or execute published contract source to obtain types.

## Proposed result format

Use a top-level `outputSchema` in result schema v2:

```ts
return {
  schemaVersion: 2,
  outputSchema: {
    rsi: { kind: "series", valueType: "number", nullable: true },
  },
  outputs: {
    rsi: {
      kind: "series",
      values,
    },
  },
  visual: generator.build(),
};
```

The initial schema entry type is:

```ts
type SeriesOutputSchema = {
  kind: "series";
  valueType: "number";
  nullable: boolean;
};
```

`outputSchema` is the single source of truth for the names and types of an
indicator's outputs. Its top-level keys are the output names, and each entry
contains all per-output metadata needed by compiler, runtime, and TypeScript
validation. Do not duplicate this information in a nested `outputs` schema or
in separate per-output metadata such as `outputNullability`.

Here, `nullable` describes whether individual entries in `values` may be
`null`, not whether the series object itself may be absent. This supports
warm-up periods and calculation gaps while keeping the runtime series payload
unchanged. An indicator with no calculation outputs can return empty
`outputSchema` and `outputs` objects.

The snapshot envelope has its own nullability: `current` can be `null` before
the first candle, and `previous` can be `null` before a prior candle exists.
Those cases do not change the schema for individual output values.

The schema and values must agree:

- Both objects must have exactly the same output keys.
- Output names must satisfy the existing stable identifier rule.
- Each schema entry must declare a supported kind and value type.
- Every series must have one item per input candle.
- Items must be finite numbers, or `null` only when the schema declares
  `nullable: true`.
- Unknown schema fields and unsupported kinds or value types are rejected.
- `visual` keeps its existing `ChartDocument | null` behavior.

## TypeScript type generation

The static validator should derive exact snapshot types from the validated
`outputSchema`. For example, the RSI schema above produces the equivalent of:

```ts
type RsiSnapshot = {
  current: { readonly rsi: number | null } | null;
  previous: { readonly rsi: number | null } | null;
};
```

In general, each schema key becomes a known property. Its value type is
`number | null` when `nullable` is `true`, and `number` otherwise. Do not use
an open index signature such as `Record<string, number | null>`: unknown
property access should be a TypeScript error. Enable `noUncheckedIndexedAccess`
for the generated validation program so dynamic indexing cannot bypass the
declared property types.

The validator may generate declarations from the schema, but must first
validate the schema and emit only its supported descriptors and safely encoded
property names. `outputSchema` is data, not TypeScript source or a place to
embed arbitrary type expressions.

## Why keep the schema separate?

`outputSchema` describes the contract; `outputs` carries the calculated
series. Keeping them separate avoids mixing static metadata into runtime
values and makes exact key-set validation straightforward. Strategy Lab can
also reuse the schema to generate static types without changing how it reads
series values. The schema object itself remains the complete per-output
description; `outputs` does not repeat its type metadata.

Putting `valueType` and `nullable` directly inside each `outputs` entry is
possible, but it couples descriptions to payloads. The current compiler
rejects those extra fields, and persisted per-candle snapshots contain only
the selected series value, not its metadata. Inline metadata would still need
to be extracted and passed through the publishing and validation paths to
provide editor type checking.

## Compiler and publishing changes

1. Define the v2 result and schema types in the Indicator Lab compiler.
2. Update compiler validation to check schema/output key equality, schema
   descriptors, alignment, and each value against its declared type and
   nullability. Continue validating the visual document as before.
3. Update compiler examples, tests, and agent contract instructions to emit
   the v2 result.
4. Have the publishing flow store and return the validated `outputSchema` as
   immutable catalog metadata alongside the contract. It should come from the
   compiler's validated result, not from untrusted client-supplied metadata.
5. Version the catalog format as `contractSchemaVersion: 2`. Update the
   catalog database constraint/migration and the publish, list, and
   get-indicator API responses.

The strategy service must receive the schema as part of the server-resolved
published contract; the validation request must not be allowed to supply or
override it. Bind the stored schema to the immutable contract by storing the
compiler-validated pair in an immutable catalog revision, or include both the
source and schema in a deterministic package digest. A digest over `contractTs`
alone does not cryptographically cover separately stored schema metadata.

## Strategy Lab runtime and static validation

At runtime, Strategy Lab should use the validated schema when canonicalizing
indicator results. It should reject a missing or mismatched schema, undeclared
outputs, incorrect series lengths, and values that violate `valueType` or
`nullable`. For v2 contracts, this schema replaces nullability inferred from
runtime values or separate `outputNullability` metadata. The resulting
strategy snapshot can remain value-only:

```ts
{
  current: { rsi: 42.5 },
  previous: { rsi: 39.1 },
}
```

For static strategy validation, resolve the trusted schema from the catalog
server-side and pass it with the selected published contracts to the
validation worker. Do not trust schema metadata supplied by the strategy
request. The worker currently receives only indicator IDs, code IDs, hashes,
and contract versions; it must not start parsing or executing `contractTs` to
infer output types.

Generate per-indicator snapshot types from each contract's `outputSchema`.
Select the schema by the indicator's `codeId` and timeframe; these identify
which schema applies and do not duplicate output metadata. An RSI schema with
`nullable: true` makes `current.rsi` and `previous.rsi` have type
`number | null`; a non-nullable output has type `number`. Known output names
are exact properties and unknown names are rejected. This lets existing
`typeof value === "number"` checks narrow nullable outputs safely.

## Persistence and replay

Runtime strategy evaluation only needs the schema while validating and
executing the current backtest. Per-candle persistence can continue storing
value-only snapshots if replay consumers do not need output descriptions.

If completed backtests or replay responses must remain self-describing, store
`outputSchema` once per indicator (rather than repeating it for each candle),
add a migration for the local SQLite indicator metadata table, and expose the
schema in the replay/backtest metadata API. Keep the aligned series values in
the existing per-candle output table.

## Version compatibility

Keep the two version fields distinct:

- `schemaVersion` versions the result returned by `run`.
- `contractSchemaVersion` versions the published contract/catalog format.

Both need a v2 path for the proposed result. The strategy request parser and
worker currently accept only published contract version 1, so they must be
updated together with the catalog. Existing v1 contracts can either remain
supported through an explicit v1 adapter or be required to be republished as
v2. Do not silently interpret a v1 result as v2 or infer a v2 schema from
runtime values.

The initial `outputSchema` descriptor set is versioned by these existing v2
formats; do not add a third, nested schema version unless output descriptors
need to evolve independently later.

If output schema is stored in persisted backtests, retain historical schema-v1
records and make replay handle them explicitly; do not assume every saved
indicator has a v2 schema.

## Suggested implementation order

1. Add v2 compiler types, validation, examples, and tests.
2. Publish and retrieve validated schemas with the catalog version bump.
3. Add strategy request plumbing and schema-driven static types.
4. Add runtime schema validation and tests for key mismatch, alignment,
   nullable values, invalid value types, unknown TypeScript properties, and
   per-output nullable versus non-nullable typing.
5. Add persistence/replay metadata only if self-describing historical
   results are a product requirement.
6. Preserve or explicitly retire v1 compatibility and test both paths.
