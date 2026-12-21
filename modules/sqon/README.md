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
`SqonBuilder.from()` rewrites every condition's `op` to its canonical form (`in`, `gte`, `wildcard`, ...)
before you ever see it. If you switch on `node.op` after parsing, go through `SqonBuilder.from()`,
not `SqonSchema.parse()` directly: the raw schema validates aliases but does not rewrite them, so a
switch that only checks canonical strings can accept a query that then silently falls through to an
"unsupported operator" branch. Call the exported `normalizeSqonNode()` yourself if you have a reason
to use `SqonSchema.parse()` without the builder.

### Reading a SQON node by node

`readSqon(sqon)` checks a SQON against the schema one node at a time and returns a reading: one visit per
node, in written order, each saying where its node sits. Code that walks a SQON reads it through `readSqon`
rather than descending `content` itself, so a root that is a single condition, an empty group and an aliased
operator all reach that code: the first two as written, and the alias under its canonical operator, its node
unchanged. No node is skipped. The terms used here are defined under [Terms](#terms).

```ts
import { readSqon } from '@overture-stack/sqon';

const sqon = {
	content: [
		{ content: { fieldName: 'study', value: ['A'] }, op: '=' },
		{ content: [{ content: { fieldName: 'tier', value: ['1'] }, op: 'in' }], op: 'not' },
	],
	op: 'and',
};

const { visits } = readSqon(sqon);
```

| `index` | `kind`  | `op`              | `location` | `negations` | `ancestors`, each `op` and `pivot` |
| ------- | ------- | ----------------- | ---------- | ----------- | ---------------------------------- |
| 0       | `group` | `and`             | `[]`       | 0           | none                               |
| 1       | `leaf`  | `in`, written `=` | `[0]`      | 0           | `and`, `null`                      |
| 2       | `group` | `not`             | `[1]`      | 0           | `and`, `null`                      |
| 3       | `leaf`  | `in`              | `[1, 0]`   | 1           | `and`, `null`; `not`, `null`       |

Each visit also carries `node`, the input's own object by reference; `pivot`, the node's own pivot or `null`;
`parentIndex`; and `childIndexes`, its children's indexes in written order. `kind` narrows `node` and `op`: a
group's node is a `SqonCombination`, and a condition's node is a `SqonLeaf` and its `op` a field operator.

- **Total, or refused.** `readSqon` accepts exactly what `SqonSchema` accepts, aliases included, and throws a
  `SqonReadError` for anything else. It never returns part of a reading.
- **Every node, once, in written order.** Visits are pre-order, children in written order, the root at
  index 0. `readSqon` takes no options, so nothing can be skipped, filtered or stopped early.
- **Polarity and ancestry on every visit.** Each visit carries `negations`, how many enclosing groups are
  `not`, and the `op` and `pivot` of each enclosing group in `ancestors`, so code collecting the conditions on
  a field can tell which are negated and which hold only within a pivoted group.
- **Empty groups as written.** An empty `and`, `or` or `not` is one visit with no children, wherever it sits.
  The reader never drops, flattens or rewrites one; see [Empty groups](#empty-groups) for what one means.
- **Read-only, and by reference.** `readSqon` never changes its input, and the reading, each visit and each list in a visit are frozen. Each visit holds its node by reference, not a copy, so a reading holds only while its SQON is unchanged: change the SQON, and read it again. It reads raw and normalized SQONs alike, and normalizes neither.
- **Depth-limited.** A SQON nesting deeper than `SQON_MAX_DEPTH` JSON levels is refused before any node is read.

A `SqonReadError` names the rule broken in `problem`, and where in `location`, a path of SQON's own keys and
list indexes, such as `['content', 1, 'op']`. Its message says both and never repeats a value from the SQON, so it
can be shown to whoever sent the SQON.

| `problem`  | The SQON holds                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `content`  | A group whose `content` is not a list                                                                                                                                          |
| `depth`    | More than `SQON_MAX_DEPTH` JSON levels; checked before anything else                                                                                                           |
| `leaf`     | A condition refused by its operator's schema: a `null` value, a `between` without exactly two values, an `all` with none, no `fieldName`, or a `wildcard` without `fieldNames` |
| `node`     | A node that is not an object, such as `null`, a string or a list                                                                                                               |
| `operator` | No `op`, or one outside SQON's operators and their aliases, such as `nand` or `AND`                                                                                            |
| `pivot`    | A `pivot` that is neither a string nor `null`                                                                                                                                  |

`foldSqon(reading, { group, leaf })` folds a reading bottom-up into a value of your own: each condition
once through `leaf`, and each group once through `group`, with its children's results in written order. It refuses with a `TypeError` anything without the mark `readSqon` sets, which a copy of a reading or of its visits lacks, and any reading whose visits do not form one tree: `childIndexes` that loop, repeat, point past the last visit or leave a visit out, or nesting deeper than any SQON `readSqon` accepts. The mark is registered through `Symbol.for`, so a reading from another copy of this package, such as its CommonJS build, folds.

```ts
import { foldSqon, readSqon } from '@overture-stack/sqon';

// 'and(in, not(in))' for the SQON above: its shape, with every alias in its canonical form
const shape = foldSqon<string>(readSqon(sqon), {
	group: ({ op }, children) => `${op}(${children.join(', ')})`,
	leaf: ({ op }) => op,
});
```

#### Using a reading in access control

- **Rewrite only the caller's filter.** Logic that drops or changes nodes, such as a facet leaving out its
  own field, applies to the filter the caller sent. The server-side filter is joined afterwards with `and`, whole and
  unchanged. Compiling and normalizing it are not rewriting it.
- **Remove only what cannot widen the filter past its purpose.** Dropping a root conjunct leaves the rest
  meaning what it meant; dropping a condition under a `not`, or inside a pivoted group, does not. Read
  `negations` and the ancestors' pivots before removing anything, and leave whole any group you cannot rewrite
  soundly.
- **Decide what an empty group means by [Empty groups](#empty-groups).** The reader only reports one. Refuse a
  server-side filter that holds one anywhere, since an empty group matches everything.
- **Express a denial yourself.** Answer a principal with no access with
  [`SqonBuilder.matchNothing(fieldName)`](#match-none-filters) before any filter is built; never rely on the
  reader to refuse one.

#### Terms

Each of these words has one meaning throughout this package's API and documentation.

| Term            | Means                                                                                                                                                                                                                   | Not to be confused with                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| condition       | One test on a field, such as an `in`, or for a `wildcard` on several fields at once. Its node is a `SqonLeaf`                                                                                                           | "filter", which means a whole SQON; an Usher category's condition, which is a whole SQON                                                                                                        |
| group           | A `SqonCombination`: an `and`, `or` or `not` around a list of nodes, which may be empty                                                                                                                                 |                                                                                                                                                                                                 |
| item under test | The one item of a pivot's path that a pivoted group is tested against at a time: its conditions on the path must be met by that same item. Where the path holds no item, the group is tested once with none             | a nested field's items as a whole, which a condition off the path, or a `some-not-in`, reads                                                                                                    |
| leaf            | `SqonLeaf`, the type of a condition's node, and the `kind` of a condition's visit and description                                                                                                                       | a condition, the word used in prose                                                                                                                                                             |
| negations       | How many of the groups enclosing a node are `not`                                                                                                                                                                       | a `not-in` or `some-not-in` condition's own negation, which `negations` does not count                                                                                                          |
| on the path     | Said of a condition under a pivoted group, other than a `some-not-in`, whose field lies within the pivot's path, such as `donors.age` under `donors`, at any depth under the group. Any other condition is off the path | held to one item of every path below the pivot's: a condition on a path inside it, such as `donors.samples.type` under `donors`, may be met by any `donors.samples` item of the item under test |
| pivot           | A node's `pivot`: the path of a nested field, whose items a pivoted group is tested against one at a time, as [Pivot](../../docs/reference/04-sqon-in-detail.md#pivot) defines                                          | Solr's pivot faceting, which counts one field's values within each value of another                                                                                                             |
| reading         | The checked, complete list of visits returned by `readSqon`                                                                                                                                                             | a walk in progress, which a consumer never sees                                                                                                                                                 |
| root conjunct   | Each child of the root, when the root is an `and` without a pivot; otherwise the root itself. Each one must hold on its own for a document to match                                                                     | a member of a deeper `and`, or of a pivoted root `and`, which is one root conjunct whole                                                                                                        |

### Describing a SQON in words

Code that shows a SQON to people, such as Arranger's `SQONViewer` or a summary of a query written for a person to confirm, words each node the same way, so a reader meets one vocabulary wherever a SQON is described. `describeSqon` applies the rules below and returns the description as data, and `describeSqonAsText` gives it as one line of text: see [Describing a SQON in code](#describing-a-sqon-in-code). Both take a reading from `readSqon`, so an alias is worded as the operator it stands for.

A condition is worded as its field's name followed by these words:

| Operator                                                                              | One value                | Several values, or none  |
| ------------------------------------------------------------------------------------- | ------------------------ | ------------------------ |
| `in`, and its aliases `=`, `==` and `===`                                             | is F                     | is one of ( F, M )       |
| `all`                                                                                 | has x                    | has all of ( x, y )      |
| `not-in`, its aliases `!=` and `!==`, or `some-not-in`, on a field that is not nested | is not F                 | is none of ( F, M )      |
| `not-in` or `some-not-in`, on a nested field, or where unsure                         | the operator, as written | the operator, as written |
| Any other operator, such as `gte`, `between` or `wildcard`                            | the operator, as written | the operator, as written |

Values other than a single one read within brackets, an empty list included: an `in` with no values reads "is one of ( )", and matches nothing, as the words say, while a group with no nodes matches everything and reads "( matches anything )". On a nested field, `not-in` and `some-not-in` test different things, which "is none of" would blur, so they keep their own names there. Where the describing code cannot tell whether a field is nested, it keeps them as written too.

A condition's own pivot changes what it means only on an `all` of several values on a field within the pivot's path, which one item then has to hold together, so it reads "donors.tags has all of ( x, y ) on the same donors item". Without the pivot, each value may sit on a different item. No other condition's own pivot changes what it means, so none is named.

A group is worded by what it requires:

| Group                                                                                            | Words                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `and`                                                                                            | A and B, within brackets when it sits inside a group                                                                          |
| `or`                                                                                             | A or B, within brackets when it sits inside a group                                                                           |
| `not` holding several nodes                                                                      | none of ( A, B )                                                                                                              |
| `not` with a pivot, holding several nodes                                                        | not all of ( A, B )                                                                                                           |
| `not` whose only node is an `and` holding nodes                                                  | not all of ( that group's nodes )                                                                                             |
| `not` whose only node is an `or` holding nodes                                                   | none of ( that group's nodes )                                                                                                |
| `not` whose only node is a condition, another `not`, or an empty group                           | not ( A )                                                                                                                     |
| Any group with a pivot, after its words, but a `not` worded "none of" or "not"                   | on the same _pivot_ item, as in "on the same donors item"                                                                     |
| A `not` worded "none of" or "not", with a pivot, or over a group with one                        | on any _pivot_ item, since no single item is shared                                                                           |
| A pivot whose conditions can also be met where its path holds no item, after an `and` or an `or` | ", or with no _pivot_ item", as in "( not ( donors.status is "deceased" ) ) on the same donors item, or with no donors item"  |
| The same, after a `not`                                                                          | ", nor with no _pivot_ item", as in "not ( not ( donors.status is "deceased" ) ) on any donors item, nor with no donors item" |
| `or` with a pivot, holding nodes both on and off its path                                        | an `or` of those on the path, with the pivot, and each of the others, as in "( A ) on the same _pivot_ item or B"             |
| `not` with a pivot, holding nodes both on and off its path                                       | a `not` of those on the path, then "and" a `not` of the others, as in "not ( A ) on any _pivot_ item and not ( B )"           |
| Any group with no nodes, a `not` included                                                        | ( matches anything )                                                                                                          |

A pivot counts only where it scopes a condition: where the group holds, at any depth, a condition on a field within the pivot's path, such as `donors.age` under `donors`. A pivot over no such condition has no effect, so the group is worded as though it had none; so is a pivot of `''` or `'.'`, which names no nested field.

A pivoted group is tested one item of its path at a time, and its conditions on the path, at any depth, must be met by that same item; its other nodes read the document as a whole, as they would without a pivot. `some-not-in` counts as off the path, since no pivot narrows it, so a pivot over no other condition on its path is not named. A pivoted `and` is worded whole, since its other nodes must hold whichever item is under test. A pivoted `or` holding nodes on and off its path is worded as an `or` of those on the path, with the pivot, and each of the others, since those others match a document with no item at all: "( donors.status is "alive" ) on the same donors item or study is "A"". A pivoted `not` holding nodes on and off its path is worded as two `not`s joined by "and": those on the path by the rules for a pivoted `not`, then the others as an unpivoted `not`, as in "not all of ( donors.status is "alive", donors.age gte 90 ) on the same donors item and none of ( study is "A", year gte 2020 )".

Where the path holds no item, the group is tested once with none, and its conditions on the path are unmet. A pivot whose conditions can be met that way is marked: its words end with ", or with no <path> item", or ", nor with no <path> item" after a `not`. An unmarked pivot's conditions need an item of its path.

A `not` without a pivot excludes a document matching any one of its nodes, so "none of" says what it requires. A `not` with a pivot excludes a document when one item meets all of its nodes on the pivot's path, so it reads "not all of", and its pivot says which item. A `not` worded "none of" excludes a document where any one item meets one of its nodes, so it names the pivot as "on any" item. A `not` of an empty group reads "not ( ( matches anything ) )": the empty group matches every document, so the `not` matches none, where "none of ( )" would say the opposite. An empty group of any kind, an empty `not` included, reads "( matches anything )", since it matches every document: `and[a = 1, not[]]` reads `a is "1" and ( matches anything )`. See [Empty groups](#empty-groups) for what an empty group means.

#### Describing a SQON in code

`describeSqon(reading, options)` returns the description as data, so every consumer words a SQON the same way and chooses only how it looks. `describeSqonAsText(reading, options)` gives the same description as one line of text.

```ts
import { describeSqon, describeSqonAsText, readSqon } from '@overture-stack/sqon';

const reading = readSqon({
	content: [
		{ content: { fieldName: 'donors.status', value: ['alive'] }, op: 'in' },
		{ content: { fieldName: 'donors.sex', value: ['F'] }, op: 'in' },
	],
	op: 'not',
	pivot: 'donors',
});

describeSqonAsText(reading);
// 'not all of ( donors.status is "alive", donors.sex is "F" ) on the same donors item'

describeSqon(reading);
// {
// 	bracketed: true,
// 	children: [
// 		{ fieldNames: ['donors.status'], index: 1, kind: 'leaf', phrase: 'is', pivots: [], values: ['alive'], writtenOp: 'in' },
// 		{ fieldNames: ['donors.sex'], index: 2, kind: 'leaf', phrase: 'is', pivots: [], values: ['F'], writtenOp: 'in' },
// 	],
// 	index: 0,
// 	kind: 'group',
// 	pivots: [{ path: 'donors', scope: 'same' }],
// 	words: 'notAllOf',
// }
```

| Option                   | Used by | Default                                                                                                                                                                                                       |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isFlatField(fieldName)` | both    | none: no field is known to be flat, so `not-in` and `some-not-in` read as written                                                                                                                             |
| `fieldLabel(fieldName)`  | text    | the name as written, or as `JSON.stringify` gives it where it holds anything but letters, digits, `_`, `.` and `-`, with invisible and control characters escaped as `\uXXXX`; it shows each pivot's path too |
| `formatValue(value)`     | text    | a string as `JSON.stringify` gives it, with invisible and control characters escaped as `\uXXXX`; a number or boolean as `String` gives it                                                                    |
| `words`                  | text    | `SQON_DESCRIPTION_WORDS`, the English words; give any of them to replace them, and an entry given as `undefined` or blank keeps the default                                                                   |

`describeSqonAsText` quotes what could otherwise read as part of its words, so `{ op: 'in', content: { fieldName: 'name', value: ['1 or b is 2'] } }` reads `name is "1 or b is 2"`, one condition, and an empty string shows as `""`. The `SQONViewer` shows each value in a bubble of its own, unquoted.

- A condition's `phrase` is a key of `SQON_DESCRIPTION_WORDS`, or `asWritten`, which shows `writtenOp`. `values` is always a list, and `fieldNames` holds several names only for a `wildcard`. `pivots` holds the condition's own pivot only where it changes what the condition means. `index` is the condition's visit index in the reading, so a consumer can reach its node, such as to remove one of its values.
- A group's `words` is `and`, `or`, `noneOf`, `notAllOf` or `not`. For a `not` whose only node is an `and` or an `or` holding nodes, `children` holds that group's nodes and `index` is the `not`'s. `pivots` lists, in reading order, each pivot named after the brackets and its `scope`, `same` or `any`. Each pivot also carries `metWithNoItem`: true where the conditions it is named over can be met where its path holds no item, which its words then say. `bracketed` is false only for a root `and` or `or` naming no pivot. A pivoted `or` holding nodes on and off its path is described as an `or` whose first child is a pivoted `or` of the nodes on the path, followed by the others; both `or`s carry its `index`. A pivoted `not` holding both is described as an `and` of two `not`s, the first of the nodes on the path, naming the pivot, the second of the others; all three carry the `not`'s `index`. A group with no children matches every document, whatever its `words`, and reads `( matches anything )`.
- `SQON_DESCRIPTION_WORDS` holds the words for each phrase and group, and `onTheSameItem` and `onAnyItem` for a pivot, where `{path}` stands for the pivot's path, wherever a translation places it. `orWithNoItem` and `norWithNoItem` follow a pivot marked `metWithNoItem`, after an `and` or an `or` and after a `not` respectively, and take `{path}` as the other pivot words do. `matchesEverything` fills the brackets of a group with no nodes.
- A SQON whose root is a group with no nodes requires nothing, and `describeSqonAsText` gives the empty string for it.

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
non-empty string such as a date, or a valid `Date`, and `between` takes exactly two. A valid `Date` is written as its ISO 8601 string, since `SqonSchema` holds no `Date`: `gt('diagnosed', new Date('2024-01-01T00:00:00Z'))` holds `'2024-01-01T00:00:00.000Z'`. Every builder method returns a SQON `SqonSchema` accepts, or throws a refusal naming the rule broken: a `TypeError` for a `fieldName` that is not a non-empty string, a listed value that is not a string, a finite number or a boolean, a `wildcard` with no field name or an empty pattern, a `setFilter` operator outside its type map, or a pivot that is neither a string nor `null`; a `RangeError` for an `all` with no value, or a result nesting deeper than `SQON_MAX_DEPTH` JSON levels; and a `SqonReadError` for a node given to `and`, `or` or `not` that `SqonSchema` refuses.

### Combining filters

```ts
SqonBuilder.and([SqonBuilder.in('status', ['active']).toValue(), SqonBuilder.gt('age', 18).toValue()]).toValue();

// or chain them:
SqonBuilder.in('status', ['active'])
	.and(SqonBuilder.gt('age', 18).toValue())
	.not(SqonBuilder.in('type', ['internal']).toValue())
	.toValue();
```

A pivot given to `.and(content, pivot)` or `.or(content, pivot)` on a builder already holding conditions scopes `content` only: `SqonBuilder.in('study', ['A']).and(SqonBuilder.gt('donors.age', 18).toValue(), 'donors')` gives `and[in study [A], and(pivot donors)[gt donors.age 18]]`. To hold several conditions to one nested item, pass them together in one call.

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

All three act only on the root conjuncts: the members of a root `and` without a pivot, or the root itself when it is a single condition. A condition nested inside a group is not touched, and the two removal methods leave a root `or`, `not` or pivoted group whole, as `setFilter` keeps it whole. None of the three touches a `wildcard`, which names its fields in `fieldNames`. Pivot affects each one differently:

| Method                               | What it changes                                                                                                                                                                                                                                                                                                                                                                                                                          | Pivot                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `removeFilter(fieldName)`            | Removes every condition on `fieldName`.                                                                                                                                                                                                                                                                                                                                                                                                  | Matches pivoted and unpivoted conditions. |
| `removeFilter(fieldName, op)`        | Removes every `op` condition on `fieldName`.                                                                                                                                                                                                                                                                                                                                                                                             | Matches pivoted and unpivoted conditions. |
| `removeFilter(fieldName, op, value)` | Removes the listed values from each `op` condition on `fieldName`. A condition goes when the list covers every value it holds, whatever else it lists; listing only values it does not hold leaves it unchanged. A condition holding no value, such as a [match-none filter](#match-none-filters), is never removed this way: remove it with the first two forms. A range or `between` condition keeps its bounds unless all are listed. | Matches pivoted and unpivoted conditions. |
| `removeExactFilter(filter)`          | Removes every condition with the same `op`, `fieldName`, `pivot` and value set. Value order is ignored. Throws a `TypeError` for anything but a condition naming its field with `content.fieldName`.                                                                                                                                                                                                                                     | Must match the given `pivot`.             |
| `setFilter(fieldName, op, value)`    | Replaces the unpivoted `op` condition on `fieldName` in a top-level `and`, or adds one there if there is none. Any other root is kept whole as one root conjunct, and the new condition must hold beside it.                                                                                                                                                                                                                             | Never touches a pivoted condition.        |

Only the root conjuncts of an unpivoted `and` must all hold, so only they can be replaced. A root that is an
`or`, a `not`, a pivoted group or a condition on another field is one [root conjunct](#terms): `setFilter` keeps it whole and
puts it in an `and` with the new condition, so setting a condition always narrows the match. Setting `sex` to `F` on
a root matching study `A` or tier `1` gives `and[or[study A, tier 1], sex F]`. Such a root comes from the
builder too, since it reduces an `and` holding one group to that group.

`setFilter` always builds an unpivoted condition, so replacing a pivoted one would silently drop its nested
scope. It throws a `RangeError` when `op` is `gt`, `gte`, `lt`, `lte` or `between` and `value` cannot bound a
range. See [Building filters](#building-filters).

### Toggling one value of a facet

A facet checkbox adds or removes one value of one field. Under `and`, two `in` conditions on one field mean
their intersection, so the helper below keeps a field's selected values in one `in` condition (see
[Same-field merge rules](#same-field-merge-rules)). It reads them through `readSqon` (see
[Reading a SQON node by node](#reading-a-sqon-node-by-node)), from the first unpivoted `in` condition on the field
among the root conjuncts. The reading takes a root that is a single condition as readily as a group, and reports the
alias `=` as `in`. The values come back as a list, since an `in` condition's value may be a single value.

```ts
import { isFieldFilter, readSqon, SqonBuilder, type SqonNode, type SqonVisit } from '@overture-stack/sqon';

// A child of a root `and` without a pivot, or any other root
const isRootConjunct = ({ ancestors, kind, op, pivot }: SqonVisit) =>
	ancestors.length === 1
		? ancestors[0]?.op === 'and' && ancestors[0]?.pivot === null
		: ancestors.length === 0 && !(kind === 'group' && op === 'and' && pivot === null);

const selectedValues = (sqon: SqonNode | null, fieldName: string) => {
	const [values = []] = (sqon ? readSqon(sqon).visits : []).flatMap((visit) =>
		isRootConjunct(visit) &&
		visit.op === 'in' &&
		visit.pivot === null &&
		isFieldFilter(visit.node) &&
		visit.node.content.fieldName === fieldName
			? [visit.node.content.value]
			: [],
	);

	return Array.isArray(values) ? values : [values];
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
where gender is the only condition, removing `F` and then `M` gives `{"op":"and","content":[]}`, the canonical
"no filter". From step 3, the same removals leave `{"op":"in","content":{"fieldName":"study","value":["A"]}}`,
because the `and` collapses to its one remaining condition.

### Empty groups

An empty group such as `{ op: 'or', content: [] }` means every document, whatever its operator or
pivot. The builder reduces every value it holds, and reduction keeps an empty group where it is
written, never flattening it into a parent with the same operator: `or[A, or[]]` matches every
document rather than `A`. The one removal is an empty `and` directly under an `and`, which changes
nothing. A root `and[]` is the canonical "no filter".

The builder is the one place that reads an empty group as no filter yet: when the builder's value is a
an empty group, such as its `empty()` start or a group left empty by `removeFilter`, combining
onto it gives just the incoming content.

### Same-field merge rules

When two conditions on the same field end up under the same `and`/`or`, the builder's reduction merges
them into one only where merging preserves meaning; which rule applies depends on both the operator
and the group's operator:

- `in` merges under `or` only: `OR(in:[A], in:[B])` = `in:[A,B]`, since either condition widens the
  match to "any of these values". Under `and`, both conditions must hold at once, meaning their
  **intersection**, not their union, so `in` conditions are left unmerged there instead. Elasticsearch
  already evaluates two `terms` clauses under `and` as an intersection on its own, so nothing is lost.
- `some-not-in`, and `all` without a pivot, merge under `and` only: no item holding a value from either list is the same as no item holding one from their union, and each value of an unpivoted `all` may sit on any item.
- `not-in`, and `all` with a pivot, never merge: on a nested field each such condition may be met by a different item, and the reducer cannot tell a nested field from a flat one.
- `gt`/`gte`/`lt`/`lte` merge under both, keeping whichever bound is correct for the group
  (the stricter bound under `and`, the looser one under `or`), when both bounds are numbers, both
  are `YYYY-MM-DD` dates, or the two are identical. Any other pair, such as quoted numbers, date
  math, other date formats or datetimes, is kept as two conditions: how a string bound sorts depends on
  the field's mapping, which the reducer cannot see, and applying both conditions always gives the same
  result. Merging only saves a condition: a bound in any date format is accepted, and reaches the search
  engine unchanged.
- `between` is never merged: always kept as separate conditions, under any group.
- Nothing merges under `not`: a `not`'s children are negated independently, so merging them the way
  `and`'s children merge would need an operator flip (two `not-in` conditions would need to become an
  `in` of their intersection) that no rule performs.

**A facet union is `or`, not `and`.** Selecting two values in one facet means "either", so build it
as `SqonBuilder.or([...])` (or a single `in` condition carrying both values), not by `.and()`-ing two
single-value `in` conditions and relying on merging to combine them: `or` produces the identical SQON
regardless of these rules. If a result set changed unexpectedly after upgrading, see the "Two `in`
filters on the same field no longer merge under `and`" section of the
[3.1 migration guide](../../docs/reference/08-Migration/v3.1.md).

### Match-none filters

`SqonBuilder.matchNothing(fieldName)` produces a filter that matches nothing and stays that way
whatever it is later combined with. It's an `in` condition with an empty value list under the hood.

Three properties hold that guarantee together, and being a condition is only the first of them:

- It's a condition rather than a group, and the builder's reduction never drops a condition: an empty
  `and` directly under an `and` is the only node it removes.
- Nothing merges under `not`, and `in` never merges under `and` (see
  [Same-field merge rules](#same-field-merge-rules) above), so a permission on the same field cannot
  absorb it into a wider filter during composition.
- An empty `in` compiles to an empty `terms` clause, which the search engine matches no document
  against. The guarantee rests there in the end, rather than on any reduction rule.

`fieldName` has no effect on the result: an empty `in` matches nothing regardless of which field it
names, including one absent from the mapping. A field name is still required, since an `in`
condition needs one; pick any field already in the mapping.

```ts
SqonBuilder.matchNothing('study').toValue();
// { op: 'in', content: { fieldName: 'study', value: [] } }
```

Use this to express "match nothing" (for example, a denied principal in a server-side filter)
rather than building it by hand from an empty group such as `not[and[]]`. An empty group
means every document (see [Empty groups](#empty-groups) above). A query compiler may refuse a filter
holding one, and Arranger's GraphQL router refuses a server-side filter holding one anywhere.

### Preserving a stable top-level shape

Any `SqonBuilder` construction collapses a single-item `and`/`or` group down to its sole
child: `SqonBuilder.and([oneFilter]).toValue()` returns `oneFilter` itself, not
`{ op: 'and', content: [oneFilter] }`. That's deliberate, it's why building one condition gives you
back the condition alone instead of a pointless wrapper, but it means the shape of a builder's output
depends on how many items ended up in it, not just what you called.

If something downstream needs the top level to always be a group (for example, code that
does `sqon.content.map(...)` assuming `content` is always an array), reach for `asCombination()`
instead of a builder call for that specific construction: it wraps a lone node in a group but
never unwraps one that's already there, so the result's `content` is always an array, regardless of
how many items it holds. Its `op` is `and`, the default, or `or`: a `not` would negate the node rather than wrap it, so the type excludes it and a `not` from untyped code throws a `TypeError`. Code reading a SQON, whatever its root, reads it through `readSqon` instead: see
[Reading a SQON node by node](#reading-a-sqon-node-by-node).

```ts
import { asCombination, SqonBuilder, type SqonNode } from '@overture-stack/sqon';

function addFirstFilter(newFilter: SqonNode): SqonNode {
	// Always { op: 'and', content: [newFilter] }, never collapsed to newFilter itself.
	return asCombination(newFilter);
}
```

### Type reference

| Type                | What it is                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `SqonNode`          | Plain JSON-serializable SQON data. Use in function signatures.                                                         |
| `SqonBuilder`       | The factory object type. Use only when holding or passing the factory itself.                                          |
| `SqonBuilderHandle` | The chainable handle returned by factory methods. Rarely needs explicit annotation.                                    |
| `SqonFieldFilter`   | A condition naming its field with `content.fieldName`: any `SqonLeaf` but a `wildcard`. Used with `removeExactFilter`. |
| `SqonLeaf`          | A condition, `wildcard` included: one test on one or more fields. The `node` of a `leaf` visit in a reading.           |

### Type guards

| Function              | What it checks                                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `isGroupNode(node)`   | Narrows to `SqonCombination`: true for `and`/`or`/`not` nodes.                                                       |
| `isFieldFilter(node)` | Narrows to `SqonFieldFilter`: true for a condition naming its field with `content.fieldName`, so never a `wildcard`. |

Use these to discriminate a `SqonNode` by shape (group or condition) instead of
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
- Runtime-specific behaviour (for example, warnings, normalization side-effects, ACL) belongs in consuming services.
- The `wildcard` builder method emits `op: 'wildcard'`. The schema also accepts `op: 'filter'` as a legacy alias; `SqonBuilder.from()` normalizes it to `wildcard` (see "Parsing and validating an incoming SQON" above).
- `pivot` (on any condition or group) is an optional ES/OpenSearch nested-path scoping field. It changes what the conditions under it mean (see [Pivot](https://github.com/overture-stack/arranger/blob/main/docs/reference/04-sqon-in-detail.md#pivot)), so a consumer that cannot honour a pivot, such as one querying a flat table, must refuse a SQON carrying one rather than ignore it.
- `SqonBuilder` always collapses a single-item `and`/`or` down to its sole child; use `asCombination()` when a stable, always-a-group shape matters more than the minimal form (see "Preserving a stable top-level shape" above).
