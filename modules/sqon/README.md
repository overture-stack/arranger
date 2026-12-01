# @overture-stack/sqon

Shared SQON definitions and query builder for Overture services.

## Purpose

- Define SQON syntax in a centralized place, using Zod schemas.
- Export TypeScript types from the same shared source code.
- Export a JSON Schema derived from the Zod schema.
- Provide a programmatic builder API for constructing SQON queries.

## Migrating from `sqon-builder`?

See [docs/sqon-builder-absorption.md](docs/sqon-builder-absorption.md) for what changed, why, and a
before/after migration example.

<!-- TODO: remove this section once a stable (non-RC) 1.0.0 ships, and revert package.json's description to drop the "(see README...)" suffix -->

**No stable release yet.** `npm install @overture-stack/sqon` resolves to the `latest` dist-tag,
which only updates on a real release cut and can lag behind current work. Install
`@overture-stack/sqon@rc` for the current pre-release build, and check `npm view
@overture-stack/sqon dist-tags` before assuming `latest` reflects this README.

## Usage

### The recommended pattern: accept `SqonNode`, compose locally

Functions should accept and return `SqonNode` (the plain data type) at their boundaries. Use
`SqonBuilder` inside the function when you need to compose or modify the SQON, then extract the
result with `.toValue()`.

```ts
import { SqonBuilder, type SqonNode } from '@overture-stack/sqon';

function addStatusFilter(sqon: SqonNode, statuses: string[]): SqonNode {
	return SqonBuilder.from(sqon).in('status', statuses).toValue();
}

function buildDefaultQuery(): SqonNode {
	return SqonBuilder.empty().in('status', ['active']).gt('age', 18).toValue();
}
```

**Why `SqonNode` at the boundary, not `SqonBuilderHandle`?** `SqonNode` is a plain JSON-serializable
object - it can be stored, logged, sent over the wire, and parsed back with `SqonBuilder.from()`.
A `SqonBuilderHandle` is a local utility object. Keeping `SqonNode` as the shared currency means
callers are not forced to depend on the builder.

### Parsing and validating an incoming SQON

`SqonBuilder.from()` parses and validates an unknown value (object or JSON string). It throws a
`ZodError` if the input is not a valid SQON, and a `SyntaxError` for a string that is not JSON. Both make it
suitable for service boundaries, where input must be validated.

```ts
import { SqonBuilder, type SqonNode } from '@overture-stack/sqon';

function parseFilter(raw: unknown): SqonNode {
	return SqonBuilder.from(raw).toValue();
}
```

**`SqonBuilder.from()` also normalizes operator aliases.** The schema accepts legacy aliases
(`=`, `>=`, `filter`, etc., see `SQON_OP_ALIASES`) so existing serialized SQONs keep validating, but
`SqonBuilder.from()` rewrites every leaf's `op` to its canonical form (`in`, `gte`, `wildcard`, ...)
before you ever see it. If you switch on `node.op` after parsing, go through `SqonBuilder.from()`,
not `SqonSchema.parse()` directly: the raw schema validates aliases but does not rewrite them, so a
switch that only checks canonical strings can accept a query that then silently falls through to an
"unsupported operator" branch. Call the exported `normalizeSqonNode()` yourself if you have a reason
to use `SqonSchema.parse()` without the builder.

### Building filters

```ts
SqonBuilder.in('status', ['active', 'pending']);
SqonBuilder.notIn('type', ['internal']);
SqonBuilder.gt('age', 18);
SqonBuilder.between('score', [50, 100]);
SqonBuilder.wildcard(['donor.name', 'donor.alias'], 'jo*');
```

| Builder method                   | Op produced                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------- |
| `in(fieldName, value)`           | `in`                                                                                |
| `notIn(fieldName, value)`        | `not-in`                                                                            |
| `someNotIn(fieldName, value)`    | `some-not-in`                                                                       |
| `all(fieldName, value)`          | `all`                                                                               |
| `gt(fieldName, value)`           | `gt`                                                                                |
| `gte(fieldName, value)`          | `gte`                                                                               |
| `lt(fieldName, value)`           | `lt`                                                                                |
| `lte(fieldName, value)`          | `lte`                                                                               |
| `between(fieldName, [min, max])` | `between`                                                                           |
| `wildcard(fieldNames, value)`    | `wildcard`                                                                          |
| `matchNothing(fieldName)`        | `in`, with an empty value list; see [Match-none filters](#match-none-filters) below |

The range methods `gt`, `gte`, `lt`, `lte` and `between` throw a `RangeError` for a value that cannot
bound a range, and so does `setFilter` given one of those operators. A bound is a finite number, a
non-empty string such as a date, or a valid `Date`, and `between` takes exactly two.

### Combining filters

```ts
SqonBuilder.and([SqonBuilder.in('status', ['active']).toValue(), SqonBuilder.gt('age', 18).toValue()]).toValue();

// or chain them:
SqonBuilder.in('status', ['active'])
	.and(SqonBuilder.gt('age', 18).toValue())
	.not(SqonBuilder.in('type', ['internal']).toValue())
	.toValue();
```

### Changing an existing filter

`SqonBuilder.from(sqon)` starts a handle from an existing SQON, validated as in [Parsing and validating an incoming SQON](#parsing-and-validating-an-incoming-sqon); `null` is refused. When a query has no filter yet, start from `SqonBuilder.empty()` instead.

Three methods return a new handle with the SQON changed, so they chain like the builder methods above.

```ts
removeFilter(fieldName: string, op?: SqonFieldFilterKey, value?: SqonScalarOrArray): SqonBuilderHandle;
removeExactFilter(filter: SqonFieldFilter): SqonBuilderHandle;
setFilter<K extends SqonFieldFilterKey>(fieldName: string, op: K, value: SqonFieldFilterTypeMap[K]): SqonBuilderHandle;
```

The type of `value` for `setFilter` depends on `op`: `between` takes a pair of bounds, and `in`, `not-in`,
`some-not-in` and `all` take a value or a list.

All three look only at the top level of the current SQON. A filter nested inside a combination is not
touched. Pivot affects each one differently:

| Method                               | What it changes                                                                                                                                                                                                                                                               | Pivot                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `removeFilter(fieldName)`            | Removes every field filter on `fieldName`.                                                                                                                                                                                                                                    | Matches pivoted and unpivoted filters. |
| `removeFilter(fieldName, op)`        | Removes every `op` filter on `fieldName`.                                                                                                                                                                                                                                     | Matches pivoted and unpivoted filters. |
| `removeFilter(fieldName, op, value)` | Removes the listed values from each `op` filter on `fieldName`. A filter whose values are exactly those listed is removed; listing all its values plus others leaves an `in` with no values, which matches nothing; listing only values it does not hold leaves it unchanged. | Matches pivoted and unpivoted filters. |
| `removeExactFilter(filter)`          | Removes every field filter with the same `op`, `fieldName`, `pivot` and value set. Value order is ignored.                                                                                                                                                                    | Must match the given `pivot`.          |
| `setFilter(fieldName, op, value)`    | Replaces the unpivoted `op` filter on `fieldName` in a top-level `and`, or adds one there if there is none. Any other root is kept whole as one condition, and the new filter must hold beside it.                                                                            | Never touches a pivoted filter.        |

Only the conditions of an unpivoted `and` must all hold, so only they can be replaced. A root that is an
`or`, a `not`, a pivoted group or a filter on another field is one condition: `setFilter` keeps it whole and
puts it in an `and` with the new filter, so setting a filter always narrows the match. Setting `sex` to `F` on
a root matching study `A` or tier `1` gives `and[or[study A, tier 1], sex F]`. Such a root comes from the
builder too, since it reduces an `and` holding one group to that group.

`setFilter` always builds an unpivoted filter, so replacing a pivoted one would silently drop its nested
scope. It throws a `RangeError` when `op` is `gt`, `gte`, `lt`, `lte` or `between` and `value` cannot bound a
range. See [Building filters](#building-filters).

### Toggling one value of a facet

A facet checkbox adds or removes one value of one field. Under `and`, two `in` filters on one field mean
their intersection, so the helper below keeps a field's selected values in one `in` filter (see
[Same-field merge rules](#same-field-merge-rules)). It reads them through `asCombination`, since the root may be a
single filter, and as a list, since an `in` filter's value may be a single value.

```ts
import { asCombination, isFieldFilter, SqonBuilder, type SqonNode } from '@overture-stack/sqon';

const selectedValues = (sqon: SqonNode | null, fieldName: string) => {
	const values = sqon
		? asCombination(sqon).content.find(
				(node) =>
					isFieldFilter(node) &&
					node.op === 'in' &&
					node.content.fieldName === fieldName &&
					node.pivot === undefined,
			)?.content.value
		: undefined;

	return values === undefined ? [] : Array.isArray(values) ? values : [values];
};

const toggleValue = (sqon: SqonNode | null, fieldName: string, value: string): SqonNode => {
	const current = selectedValues(sqon, fieldName);
	const handle = sqon ? SqonBuilder.from(sqon) : SqonBuilder.empty();
	return current.includes(value)
		? handle.removeFilter(fieldName, 'in', [value]).toValue()
		: handle.setFilter(fieldName, 'in', [...current, value]).toValue();
};
```

Toggling values on, in order, gives these results:

| Step | Action                                | Result                                                                                                                                              |
| ---- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Toggle `gender` `F` on, no filter yet | `{"op":"in","content":{"fieldName":"gender","value":["F"]}}`                                                                                        |
| 2    | Toggle `gender` `M` on                | `{"op":"in","content":{"fieldName":"gender","value":["F","M"]}}`                                                                                    |
| 3    | Toggle `study` `A` on                 | `{"op":"and","content":[{"op":"in","content":{"fieldName":"gender","value":["F","M"]}},{"op":"in","content":{"fieldName":"study","value":["A"]}}]}` |

Removing every gender value gives different results depending on what else is in the query. From step 2,
where gender is the only filter, removing `F` and then `M` gives `{"op":"and","content":[]}`, the canonical
"no filter". From step 3, the same removals leave `{"op":"in","content":{"fieldName":"study","value":["A"]}}`,
because the `and` collapses to its one remaining clause.

### Empty groups

An empty group such as `{ op: 'or', content: [] }` means every document, whatever its operator or
pivot. The builder reduces every value it holds, and reduction keeps an empty group where it is
written, never flattening it into a parent with the same operator: `or[A, or[]]` matches every
document rather than `A`. The one removal is an empty `and` directly under an `and`, which changes
nothing. A root `and[]` is the canonical "no filter".

The builder is the one place that reads an empty group as no filter yet: when the builder's value is a
group with no clauses, such as its `empty()` start or a group left empty by `removeFilter`, combining
onto it gives just the incoming content.

### Same-field merge rules

When two filters on the same field end up under the same `and`/`or`, the builder's reduction merges
them into one only where merging preserves meaning; which rule applies depends on both the operator
and the combination type:

- `in` merges under `or` only: `OR(in:[A], in:[B])` = `in:[A,B]`, since either clause widens the
  match to "any of these values". Under `and`, both clauses must hold at once, meaning their
  **intersection**, not their union, so `in` clauses are left unmerged there instead. Elasticsearch
  already evaluates two `terms` clauses under `and` as an intersection on its own, so nothing is lost.
- `not-in`/`some-not-in`/`all` merge under `and` only, for the same intersecting reason.
- `gt`/`gte`/`lt`/`lte` merge under both, keeping whichever bound is correct for the combination
  (the stricter bound under `and`, the looser one under `or`), when both bounds are numbers, both
  are `YYYY-MM-DD` dates, or the two are identical. Any other pair, such as quoted numbers, date
  math, other date formats or datetimes, is kept as two clauses: how a string bound sorts depends on
  the field's mapping, which the reducer cannot see, and applying both clauses always gives the same
  result. Merging only saves a clause: a bound in any date format is accepted, and reaches the search
  engine unchanged.
- `between` is never merged: always kept as separate clauses, under any combination.
- Nothing merges under `not`: a `not`'s children are negated independently, so merging them the way
  `and`'s children merge would need an operator flip (two `not-in` clauses would need to become an
  `in` of their intersection) that no rule performs.

**A facet union is `or`, not `and`.** Selecting two values in one facet means "either", so build it
as `SqonBuilder.or([...])` (or a single `in` filter carrying both values), not by `.and()`-ing two
single-value `in` filters and relying on merging to combine them: `or` produces the identical SQON
regardless of these rules. If a result set changed unexpectedly after upgrading, see the "Two `in`
filters on the same field no longer merge under `and`" section of the
[3.1 migration guide](../../docs/reference/08-Migration/v3.1.md).

### Match-none filters

`SqonBuilder.matchNothing(fieldName)` produces a filter that matches nothing and stays that way
whatever it is later combined with. It's an `in` filter with an empty value list under the hood.

Three properties hold that guarantee together, and being a leaf is only the first of them:

- It's a leaf rather than a combination, and the builder's reduction never drops a leaf: an empty
  `and` directly under an `and` is the only node it removes.
- Nothing merges under `not`, and `in` never merges under `and` (see
  [Same-field merge rules](#same-field-merge-rules) above), so a permission on the same field cannot
  absorb it into a wider filter during composition.
- An empty `in` compiles to an empty `terms` clause, which the search engine matches no document
  against. The guarantee rests there in the end, rather than on any reduction rule.

`fieldName` has no effect on the result: an empty `in` matches nothing regardless of which field it
names, including one absent from the mapping. A field name is still required, since every leaf
operator needs one; pick any field already in the mapping.

```ts
SqonBuilder.matchNothing('study').toValue();
// { op: 'in', content: { fieldName: 'study', value: [] } }
```

Use this to express "match nothing" (for example, a denied principal in an access-control filter)
rather than building it by hand from an empty combination such as `not[and[]]`. An empty combination
means every document (see [Empty groups](#empty-groups) above). A query compiler may refuse a filter
holding one, and Arranger's GraphQL router refuses an access-control filter holding one anywhere.

### Preserving a stable top-level shape

Any `SqonBuilder` construction collapses a single-item `and`/`or` combination down to its sole
child: `SqonBuilder.and([oneFilter]).toValue()` returns `oneFilter` itself, not
`{ op: 'and', content: [oneFilter] }`. That's deliberate, it's why building one filter gives you
back a clean leaf instead of a pointless wrapper, but it means the shape of a builder's output
depends on how many items ended up in it, not just what you called.

If something downstream needs the top level to always be a combination (for example, code that
does `sqon.content.map(...)` assuming `content` is always an array), reach for `asCombination()`
instead of a builder call for that specific construction: it wraps a lone node in a combination but
never unwraps one that's already there, so the result's `content` is always an array, regardless of
how many items it holds.

```ts
import { asCombination, SqonBuilder, type SqonNode } from '@overture-stack/sqon';

function addFirstFilter(newFilter: SqonNode): SqonNode {
	// Always { op: 'and', content: [newFilter] }, never collapsed to newFilter itself.
	return asCombination(newFilter);
}
```

### Type reference

| Type                | What it is                                                                          |
| ------------------- | ----------------------------------------------------------------------------------- |
| `SqonNode`          | Plain JSON-serializable SQON data. Use in function signatures.                      |
| `SqonBuilder`       | The factory object type. Use only when holding or passing the factory itself.       |
| `SqonBuilderHandle` | The chainable handle returned by factory methods. Rarely needs explicit annotation. |
| `SqonFieldFilter`   | A field-based leaf node (has `content.fieldName`). Used with `removeExactFilter`.   |

### Type guards

| Function              | What it checks                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `isGroupNode(node)`   | Narrows to `SqonCombination`: true for `and`/`or`/`not` nodes.                                            |
| `isFieldFilter(node)` | Narrows to `SqonFieldFilter`: true for a field-based leaf (has `content.fieldName`, excludes `wildcard`). |

Use these to discriminate a `SqonNode` by shape (combination vs. field filter) instead of
hand-rolling the same check against `node.op`.

### Utility exports

The package also exports these helpers for comparing SQON values. They are plain functions, not builder methods.

| Export                | Signature                                                              | What it does                                                                                                             |
| --------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `emptySqon`           | `emptySqon(): SqonNode`                                                | Returns `{ op: 'and', content: [] }`, the canonical "no filter".                                                         |
| `checkMatchingArrays` | `checkMatchingArrays<T>(a: T[], b: T[]): boolean`                      | Set equality: true when both arrays hold the same values, ignoring order and duplicates. Compares primitive values only. |
| `checkMatchingFilter` | `checkMatchingFilter(a: SqonFieldFilter, b: SqonFieldFilter): boolean` | True when `op`, `fieldName` and `pivot` are equal and the value sets match, ignoring value order.                        |

## Notes

- This package is intentionally both transport- and endpoint-agnostic.
- Runtime-specific behavior (for example, warnings, normalization side-effects, ACL) belongs in consuming services.
- The `wildcard` builder method emits `op: 'wildcard'`. The schema also accepts `op: 'filter'` as a legacy alias; `SqonBuilder.from()` normalizes it to `wildcard` (see "Parsing and validating an incoming SQON" above).
- `pivot` (on any leaf or combination node) is an optional ES/OpenSearch nested-path scoping field. It has no meaning for a non-ES/OS consumer (e.g. a flat JSONB column): safe to ignore rather than an oversight if your SQL/query generation doesn't reference it.
- `SqonBuilder` always collapses a single-item `and`/`or` down to its sole child; use `asCombination()` when a stable, always-a-combination shape matters more than the minimal form (see "Preserving a stable top-level shape" above).
