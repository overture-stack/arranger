# Typed `top_hits`: the top records per facet bucket

Detail layer for the corresponding [`.dev/roadmap.md`](../../../roadmap.md) entry. The roadmap carries what the item is and where it stands; this file holds the design, its access rules, the tests, the migration and the ordering.

---

## The question it answers

"The top two records of each group, by the value in a field": for instance, each study's two most recent samples. SQON can't express this, since it filters and doesn't group, rank or limit. `hits` gives the top N across everything matching, not per group. A facet bucket's `top_hits` is the natural place for it, but today it can't answer:

- It returns `JSON`, the first record's `_source` alone, whatever `size` asks for.
- It takes no sort, so which record comes back is the engine's order among equal scores.
- It reads its arguments by position, so a query passing `size` alone loses it.
- The bucket of records missing the faceted field gets no record.

## Design

`top_hits(first, sort): [Node]` on the shared `Bucket` type. Every catalogue's generated record type, `<DocumentType>Node`, already implements the `Node` interface, so a client selects fields with an inline fragment naming its own catalogue's type. In this illustration, `<documentType>`, `group_field` and `rank_field` stand for a catalogue's own names:

```graphql
query {
	<documentType> {
		aggregations(filters: $sqon) {
			group_field {
				buckets {
					key
					doc_count
					top_hits(first: 2, sort: [{ fieldName: "rank_field", order: desc }]) {
						... on <DocumentType>Node {
							id
							rank_field
						}
					}
				}
			}
		}
	}
}
```

| Aspect               | Design                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| Result               | `[Node]`, each a `<DocumentType>Node`: typed records, the same type `hits` returns                              |
| Fields returned      | The fragment's selection, which drives `_source` as the selection does for `hits`                               |
| Arguments            | `first` and `sort`, named and typed as on `hits`, read by name                                                  |
| Sort fields          | Validated as `hits`' `Sort` is: mapped fields only, no scripts                                                  |
| Record building      | Reuses `resolveHits`' record building (nested fields, copied fields), so the two can't drift apart              |
| Schema               | `Bucket` and `Aggregations` keep their names and stay shared: only `top_hits`' arguments and result type change |
| Missing-value bucket | Gets records like any other bucket, and keeps its absent `key_as_string`                                        |
| Nested facets        | Step back up to the parent record (`reverse_nested`), so they return records too                                |
| Limits               | See [Limits](#limits)                                                                                           |

**Why the shared `Bucket`, not a bucket type per document type.** A per-type bucket needs per-type facet types, `<DocumentType>Aggregations` in place of `Aggregations`. `modules/charts` reads each facet's `__typename` and draws buckets only for `Aggregations`, so a server upgraded before its portal's charts would render every term chart empty, with no error. Keeping the shared types leaves charts and every other client reading type names as they are.

## Limits

| Limit          | Rule                                                                                                                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `first`        | Defaults to 1, with a ceiling of 100, the engine's default `index.max_inner_result_window`                                                                                                                                                                                     |
| `buckets(max)` | Keeps its default whether or not `top_hits` is selected, so adding `top_hits` never silently drops buckets a query returned before                                                                                                                                             |
| Record budget  | Buckets times `first`, counted across the whole response rather than per facet, default 1,000 records. Past it, the GraphQL router refuses with an error naming the budget and the facets contributing most, and saying that a lower `buckets(max)` brings the query within it |
| Bucket bound   | The MCP server's `maxBuckets` ceiling sits at or below the GraphQL router's, so the GraphQL router's ceiling is the one documented limit                                                                                                                                       |

A record budget does not bound bytes, since a record's size depends on the fields selected. The MCP server keeps its own size bound for that. The MCP server's `execute_query` selects `top_hits` only with a `maxBuckets` bound and a result-size bound in place.

## Access rules

**Records leave the GraphQL router only under the `record.view` filter, on every read path.** The GraphQL router owns this guarantee rather than leaving it to the filter callback.

- Aggregations and `hits` get the same access filter today, so the rule holds. The GraphQL router checks that equality as a precondition: where the aggregation read path's access filter isn't the `record.view` one, it refuses `top_hits` with an error naming this rule.
- Upgrade path for a count-only access level (`record.count` without `record.view`, in Usher's `.dev/docs/atlas/roadmap/count-only-principal.md`): that design can replace the refusal by wrapping `top_hits` in a filter aggregation carrying the view filter.

**`Node`'s type resolution takes the type from the resolver's context, the catalogue and document type being queried, never from anything in the record**, such as `_index` or a source field. Records come only from the queried catalogue's index under its own filter, so nothing crosses catalogues, and record data can't steer which type a record is presented as. A fragment naming another catalogue's type selects nothing.

## Network search

Network search refuses `top_hits`, with an error naming why, until federated record governance exists. Merging re-sorted records from remote nodes would mean trusting each node's record governance. Federated record governance has no design yet. Its bucket merge sums `doc_count` and carries no records.

## Tests

| Case                                                                                                                                        | Kind                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Each bucket's `top_hits` holds only permitted records, checked over every record in the bucket, with `sort` putting a withheld record first | Integration, Usher and GraphQL-router-only                                              |
| The same, when the facet sets aside a client filter on its own field                                                                        | Integration, Usher and GraphQL-router-only                                              |
| A nested facet stepping back up through `reverse_nested`, on the set-aside path                                                             | Integration                                                                             |
| The missing-value bucket's records                                                                                                          | Integration                                                                             |
| Network search refuses `top_hits`                                                                                                           | Integration                                                                             |
| The GraphQL router refuses `top_hits` where the aggregation filter isn't the `record.view` one                                              | Integration if the harness can build a mismatched filter, else a unit test on the check |
| `Node`'s type comes from the queried catalogue, whatever a record's `_index` or source fields hold                                          | Unit                                                                                    |
| The budget refuses past its limit                                                                                                           | Unit or integration                                                                     |

Every access case gets a mutation check: dropping the access filter must fail it. The explicit `sort` replaces the two existing `top_hits` tests' reliance on indexing withheld records first, and the control test guarding that order.

## Migration section

Text for the release's migration guide:

> **`top_hits` returns records.** A facet bucket's `top_hits` now returns a list of the catalogue's typed records, in the order `sort` gives, rather than a JSON copy of one record.
>
> | Before                                               | After                                                      |
> | ---------------------------------------------------- | ---------------------------------------------------------- |
> | `top_hits(_source: ["a", "b"], size: 1)`             | `top_hits(first: 1) { ... on <DocumentType>Node { a b } }` |
> | A JSON object: the first record's fields             | A list of records, in `sort` order                         |
> | No sort                                              | `sort`, as on `hits`                                       |
> | The bucket of records missing a value returns `null` | It returns records too                                     |
>
> To migrate a query:
>
> 1. Replace `_source` with an inline fragment on your catalogue's `<DocumentType>Node`, selecting the same fields.
> 2. Replace `size` with `first`.
> 3. Where code read `top_hits.<field>`, read `top_hits[0].<field>`, or loop over the list.
> 4. Add `sort` wherever the record you get must be a particular one.
>
> Network search refuses `top_hits`.

## Ordering and prerequisites

- Built after the Usher integration merges, on a branch from `main`, not on `feat/usher-adapter`, which merges as one commit. Starting earlier would rebase over the integration's changes to `resolveAggregations`, `buildAggregations` and `resolveHits`, and couldn't include the access checks that need the Usher adapter.
- Known consumers of `top_hits`: Arranger's components carry a stale type for it, removed in the same change, and send no query using it; Stage, the iMicroSeq portal and OHCRN's researcher UI don't use it. `modules/charts` reads facet type names, which this design leaves unchanged.
