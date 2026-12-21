# `sqon-builder` absorption into `@overture-stack/sqon`

## What was absorbed

`@overture-stack/sqon-builder` was a standalone package that provided a chainable builder API for
constructing SQON queries programmatically. It was used in `modules/components`, in
`graphql-router`'s `convertToSqon` path, and by external consumers.

The builder API (and its utilities) now lives in this package under `src/builder/`, and
`@overture-stack/sqon` is the single package for everything SQON: schema definitions, operator
metadata, JSON Schema, validation, and programmatic construction.

## Why

**Eliminate dual-package confusion.** Arranger already defined SQON schema and operator metadata
here. A separate builder package meant two packages describing the same domain, with diverging type
definitions and no enforced consistency between them.

**Fix the `& SQON` type anti-pattern.** `sqon-builder` typed its builder as `SQONBuilder & SQON`,
meaning the builder object was simultaneously the SQON data. This was incorrect: `SqonNode` (the
data type) is a plain JSON-serializable value. The builder is a construction utility. Conflating
them forced workarounds like `cloneDeepValues` and `StripFunctions<T>` to strip builder methods
before serialization, and caused a `@ts-expect-error` in downstream consumers where type boundaries
were unclear.

**Full operator coverage.** `sqon-builder` implemented `in`, `gt`, and `lt` only. It could not
build `not-in`, `some-not-in`, `all`, `gte`, `lte`, `between`, or `wildcard` queries - a gap that
had to be filled with ad-hoc object construction at call sites. The absorbed builder covers all
operators defined by the SQON schema.

**Single source of truth.** Any operator the schema can validate, the builder can construct. The
two are grounded in the same Zod schema and operator metadata, which eliminates the category of bug
where validation and construction diverge.

## Design decisions

### `SqonNode` at the boundary, `SqonBuilderHandle` as the local tool

`SqonNode` is the data type. It is a plain JSON-serializable object, passed at function boundaries,
stored, logged, sent over the wire, and parsed back with `SqonBuilder.from()`.

`SqonBuilderHandle` is the chainable wrapper. It holds a `SqonNode` internally and exposes
builder methods. It is a local construction utility, not a data type - it must never appear in
function signatures that cross module or service boundaries.

This is the direct correction of the `& SQON` anti-pattern. The separation means:
- Consumers are not forced to depend on the builder.
- `SqonNode` can be serialized without stripping methods.
- `cloneDeepValues` has no purpose and was not ported.

Extraction is explicit: call `.toValue()` to get the underlying `SqonNode`.

### `reduce` ported and grounded in Zod types

`reduceSQON` from `sqon-builder` was ported as `reduceSqon` in `src/builder/reduce.ts`. The
algorithm merges duplicate conditions under the same group (e.g. two `gt` on `and` collapses to
the larger value), unwraps single-item wrappers, and removes an empty `and` directly under an `and`,
where it changes nothing. Every other empty group stays where it is, since an empty group matches
every document.

The ported version operates on `SqonNode` types from this package's Zod schema, not `sqon-builder`'s
internal types.

### The single-item unwrap is real, and can surprise a consumer expecting a stable shape

`reduceSqon`'s single-item unwrap (ported from `sqon-builder`, not new here) means
`SqonBuilder.and([oneFilter]).toValue()` returns `oneFilter` itself, not
`{ op: 'and', content: [oneFilter] }`. A real incident: a consumer's SQON-rendering component
assumed the top level was always a group (`sqon.content.map(...)`, with no shape check) and
crashed as soon as a caller built its first condition through `SqonBuilder` instead of a hand-written
object literal, since a group holding one condition collapses to that condition and `content` stops being an array.

This isn't a bug to route around case by case: `asCombination(node, op = 'and')` is exported for
exactly this, wrap a node in a group if it isn't already one, without ever unwrapping a
single-item result the way builder methods do. Prefer it over a hand-rolled
`{ op: 'and', content: [node] }` literal wherever a stable, always-a-group shape is the actual
requirement.

### What was not ported

- `cloneDeepValues`: a workaround for the `& SQON` anti-pattern; has no purpose in the new design.
- `StripFunctions<T>`: same reason.
- `sqon-builder`'s constant names (`FilterKeys`, `ArrayFilterKeys`, etc.): superseded by
  `sqonFieldOperatorProperties`, `sqonCombinationProperties`, and `sqonAliasProperties`.
- The `& SQON` type intersection pattern: replaced by explicit `.toValue()` extraction.

## Migration for consumers of `sqon-builder`

Replace `@overture-stack/sqon-builder` with `@overture-stack/sqon`:

```ts
// Before
import SQONBuilder from '@overture-stack/sqon-builder';
const sqon = SQONBuilder.in('status', ['active']).gt('age', 18);

// After
import { SqonBuilder } from '@overture-stack/sqon';
const sqon = SqonBuilder.in('status', ['active']).gt('age', 18).toValue();
```

Key differences:
- Import is a named export, not a default export.
- Chain results must be extracted with `.toValue()` before passing outside the builder.
- `SqonBuilder.from(raw)` parses and validates an unknown input (was `SQON.parse(raw)` in some
  versions), and additionally normalizes operator aliases (`=`, `>=`, `filter`, ...) to their
  canonical form. **Prefer `SqonBuilder.from(raw).toValue()` over calling the exported `SqonSchema`
  Zod schema's own `.parse()` directly for this reason**: `SqonSchema.parse()` alone validates but
  does not normalize, so code that switches on `.op` after a bare `SqonSchema.parse()` can accept a
  query using an alias and then fail to match any canonical branch. Use the exported
  `normalizeSqonNode()` directly if you have a specific reason to call `SqonSchema.parse()` without
  the builder.
- All operators are available: `notIn`, `someNotIn`, `all`, `gte`, `lte`, `between`, `wildcard`.
- `sqon-builder`'s `isArrayFilter`/`isGreaterThanFilter`/`isCombination`-style type-guard functions
  aren't ported one-for-one, but the same two-way shape distinction they existed for (group
  vs. condition naming its field with `fieldName`) is exported as `isGroupNode`/`isFieldFilter`. Discriminating further, by
  specific operator, means checking `node.op` against the exported `sqonFieldOperatorProperties`
  constants directly; there's no schema-level type for e.g. "range-like ops only".
- Conditions and groups carry an optional `pivot` field (an ES/OpenSearch nested-path scoping
  concept). It changes what the conditions under it mean, so a consumer targeting a different data
  store (e.g. building raw SQL from a SQON) that cannot honour it must refuse a SQON carrying one
  rather than ignore it.
- A pivot given to a chained `.and(content, pivot)` or `.or(content, pivot)` scopes `content` only,
  beside the conditions the builder already holds. To hold several conditions to one nested item,
  pass them together in one call.
