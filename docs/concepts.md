---
sidebar_position: 2
---

# Concepts

Arranger is a versatile, model-agnostic data discovery API for OpenSearch and Elasticsearch. It turns an index configuration into a working search API and MCP server for AI agent access. A React component library is available for building search UIs on top of it. This page defines the domain terms used throughout the Arranger documentation and codebase.

## Catalogues and configuration

A **catalogue** is one searchable dataset in Arranger. It maps to a single Elasticsearch index and carries its own set of JSON configuration files:

- `base.json`: the Elasticsearch index name and basic settings
- `extended.json`: display names, types, and visibility for each field
- `facets.json`: which fields to expose as filterable facet panels
- `table.json`: which fields to show as columns in the data table

A running Arranger server can host one or more catalogues, each in its own subdirectory under the configuration root directory.

A catalogue is identified two different ways, and they are not interchangeable:

- **`catalogueId`**: the actual unique identifier. Defaults to the config subdirectory name, overridable via `catalogId` in `base.json`. This is what routes requests (`/{catalogueId}/graphql` in multicatalogue mode) and what catalogues are keyed by internally; a server enforces this uniqueness structurally, by using it as a lookup key.
- **`documentType`**: the GraphQL root query field name for that catalogue's data. Since each catalogue gets its own independent GraphQL schema, nothing stops two different catalogues on the same server from configuring the same `documentType`. Do not treat `documentType` as a unique identifier, and do not build your own `documentType`-to-`catalogueId` lookup that assumes a single match: check for more than one, and fail rather than silently picking one, since nothing server-side prevents the collision.

The server itself follows this same rule where it accepts either value in a path (`/{catalogueId}/graphql`, `/introspection/:catalogueId`): a real `catalogueId` always matches first, and a `documentType` is only accepted when it names exactly one catalogue. A `documentType` shared by several catalogues gets a `409` with every matching `catalogueId`, not a silent, arbitrary pick. See [Introspection API](reference/05-introspection.md) for the exact response shape.

## Facets, buckets, and aggregations

When users explore a dataset they navigate it through **facets**: panels in the search UI, one per filterable field, each showing the distinct values present in the current result set.

Each option within a facet is a **bucket**: a distinct value paired with its document count. For a "Disease type" facet, the buckets might look like:

| Value    | Count |
| -------- | ----- |
| Leukemia | 42    |
| Lymphoma | 31    |
| Sarcoma  | 18    |

Behind each facet is an Elasticsearch **aggregation**: the query sent by Arranger to ES to compute those buckets. Aggregations are the technical backend; facets are their user-facing representation.

<a id="filters-filter-clauses-and-sqons"></a>

## Filters, conditions, and SQONs

When a user selects one or more facet options, their selection is encoded as a **SQON** (Serializable Query Object Notation), Arranger's query language. A SQON is a tree made up of **groups** (`and`, `or`, `not`) and **conditions**.

A **condition** is one test on one field:

```json
{
	"op": "in",
	"content": {
		"fieldName": "disease_type",
		"value": ["Leukemia", "Lymphoma"]
	}
}
```

Within a condition, the `content` object identifies which field the condition applies to. For most operators this is a single `fieldName` property (a string): the name of one index field. The `wildcard` text-search operator instead uses `fieldNames` (a string array), because it matches a single value against multiple fields simultaneously. A planned `fuzzy` operator will take the same `fieldNames` shape; it is not implemented yet.

`fieldName` and `fieldNames` are names for properties of the SQON schema, not references to a field as a catalogue-configuration concept. Do not abbreviate either to `field` in code, comments, parameters, or documentation: `field` is ambiguous, while `fieldName` and `fieldNames` are unambiguous.

A SQON wraps one or more conditions in a group:

```json
{
	"op": "and",
	"content": [
		{ "op": "in", "content": { "fieldName": "disease_type", "value": ["Leukemia"] } },
		{ "op": ">=", "content": { "fieldName": "age_at_diagnosis", "value": [18] } }
	]
}
```

The word **filter** is used two ways: as a verb ("users filter the dataset") and as a noun meaning a whole SQON. One test on one field is a condition, never a filter.

<a id="vocabulary-reference"></a>

## Glossary

| Term                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **access-control decision**   | Which `getServerSideFilter` callback the GraphQL router applies, and whether it was configured or defaulted to `includeEverything`. Made once, when the GraphQL router is built, and placed on each request's context, never in a store; an export on that context applies it. Not Usher's access decision, made per request, which the Usher adapter turns into the filter its callback returns. |
| **aggregation**               | The Elasticsearch operation that computes buckets for a facet.                                                                                                                                                                                                                                                                                                                                    |
| **bookmarked query**          | A SQON a client application stores so a search can be run again, such as in a URL. Not a saved set, which stores document IDs.                                                                                                                                                                                                                                                                    |
| **bucket**                    | One option within a facet: a distinct value and its document count.                                                                                                                                                                                                                                                                                                                               |
| **caller**                    | Whoever sends a request, a person through an application or an application acting as itself. Not a client, which in OAuth's sense names a registered application.                                                                                                                                                                                                                                 |
| **catalogue**                 | One searchable dataset in Arranger, backed by an Elasticsearch index with its own configuration directory. Canadian spelling.                                                                                                                                                                                                                                                                     |
| **`catalogueId`**             | The unique identifier for a catalogue; defaults to its config subdirectory name. Routes requests in multicatalogue mode. Not the same as `documentType`; see "Catalogues and configuration" above.                                                                                                                                                                                                |
| **client**                    | In OAuth's sense, an application registered with an identity provider such as Keycloak; also a client library, such as the Elasticsearch or OpenSearch client. Whoever sends a request is a caller.                                                                                                                                                                                               |
| **compile**                   | To translate a SQON into the search engine's query, as the GraphQL router does before every search. Not reduce or normalize, which each return a SQON.                                                                                                                                                                                                                                            |
| **condition**                 | One test on one field, such as an `in` or a `gte`, or with `wildcard` on several fields at once; the sqon package types it `SqonLeaf`. Not a filter, which is a whole SQON.                                                                                                                                                                                                                       |
| **configuration**             | The JSON files defining a catalogue (base, extended, facets, table). Use "configuration" in prose; `config` is acceptable in code identifiers.                                                                                                                                                                                                                                                    |
| **directory**                 | A filesystem directory. Not "folder".                                                                                                                                                                                                                                                                                                                                                             |
| **document**                  | One item in a catalogue's index, and so one search hit. Other systems call it a record or a row.                                                                                                                                                                                                                                                                                                  |
| **`documentType`**            | The GraphQL root query field name for a catalogue's data. Not guaranteed unique across catalogues on the same server; never use it as a unique identifier in place of `catalogueId`.                                                                                                                                                                                                              |
| **envelope**                  | The top-level property a document wraps its content in, named by `nestingPrefix`, such as Lyric's `data`. A top-level field beside it is a root field, exposed only when `rootFields` lists it.                                                                                                                                                                                                   |
| **existential**               | Said of a condition on a nested field that holds when at least one nested item meets it, such as `not-in`: at least one item's value is outside the list. The opposite of universal.                                                                                                                                                                                                              |
| **export**                    | The feature that returns a catalogue's matching documents as a TSV or JSON file. `/download` names its route only.                                                                                                                                                                                                                                                                                |
| **facet**                     | A filterable field shown as a UI panel with selectable options (buckets).                                                                                                                                                                                                                                                                                                                         |
| **facet that filters itself** | A facet whose buckets apply the caller's own condition on that facet's field, as `aggregations_filter_themselves: true` asks. By default a facet does not, so selecting a value leaves the facet's other values visible.                                                                                                                                                                          |
| **fail closed**               | When the server-side filter cannot be produced or fails its checks, the request is refused with an error, never run without the filter.                                                                                                                                                                                                                                                           |
| **`fieldName`**               | The string property in a condition's `content` that names the condition's single index field. Used by most operators. Never abbreviate to `field`.                                                                                                                                                                                                                                                |
| **`fieldNames`**              | The string-array property used instead of `fieldName` by the multi-field `wildcard` text operator (and by the planned, not-yet-implemented `fuzzy`). Matches one value against all listed fields simultaneously. Never abbreviate to `fields` or `field`.                                                                                                                                         |
| **filter**                    | (verb) To narrow a dataset by selecting facet options. (noun) A whole SQON. One test on one field is a condition.                                                                                                                                                                                                                                                                                 |
| **generic message**           | Constant text a caller gets in place of a detail the server logs, such as "The request failed because of a problem on the server, not in the request." Not the rule a refused request broke, which the caller is told.                                                                                                                                                                            |
| **group**                     | An `and`, `or` or `not` node holding a list of nodes; an empty group matches every document. Written "SQON group" where Usher's Groups, collections of people and service accounts that a grant can name, are also in view.                                                                                                                                                                       |
| **item under test**           | The one item of a pivot's path that a pivoted group is tested against at a time: its conditions on the path must be met by that same item.                                                                                                                                                                                                                                                        |
| **JSON level**                | One level of object or array nesting in a SQON's JSON. `SQON_MAX_DEPTH` counts these, so its 128 allow about 62 nested groups, each group adding an object and its `content` list.                                                                                                                                                                                                                |
| **local node**                | In network search, this server's own catalogue, searched through its in-process resolvers rather than over HTTP. Not a SQON node.                                                                                                                                                                                                                                                                 |
| **model-agnostic**            | Arranger does not assume a specific data model or schema. Any correctly structured OpenSearch or Elasticsearch index can be used as a catalogue.                                                                                                                                                                                                                                                  |
| **network search**            | One query answered with aggregate counts from several Arranger servers, configured under `network`. Earlier documentation called it federated search.                                                                                                                                                                                                                                             |
| **normalize**                 | To rewrite operator aliases, such as `=`, as their canonical operators, as `normalizeSqonNode` does. Not reduce, which can merge conditions.                                                                                                                                                                                                                                                      |
| **pivot**                     | A node's `pivot`: the path of a nested field whose items a pivoted group is tested against one at a time. Not Solr's pivot faceting, which counts one field's values within each value of another.                                                                                                                                                                                                |
| **read path**                 | Each way the GraphQL router reads a catalogue's documents: hits, aggregations, a bucket's `filter_by_term`, saving a set, network search and an export through `/download`. The server-side filter applies on each, except that network search sends it to each remote node within the query, and only that node can apply it.                                                                    |
| **reduce**                    | The builder's simplification of a SQON, `reduceSqon`: it merges conditions on one field where the meaning stays the same, unwraps a group holding one node, and flattens a group into a parent with the same operator. Not normalize or compile.                                                                                                                                                  |
| **remote node**               | In network search, another Arranger server's catalogue, queried over GraphQL at its `graphqlUrl`. Not a SQON node.                                                                                                                                                                                                                                                                                |
| **root**                      | The top node of a SQON: a group, or a single condition.                                                                                                                                                                                                                                                                                                                                           |
| **root conjunct**             | Each member of a root `and` without a pivot; otherwise the root itself. Each must hold on its own for a document to match, which a member of a deeper `and` need not.                                                                                                                                                                                                                             |
| **saved set**                 | A stored list of document IDs in the sets index, saved with `saveSet` and selected in a filter by a `set_id:` reference. Not a bookmarked query, which stores a SQON.                                                                                                                                                                                                                             |
| **scalar field**              | A field that holds values, such as a `keyword`, a number or a date, rather than other fields, as an `object` or `nested` field does. Not a leaf, which in SQON is a condition.                                                                                                                                                                                                                    |
| **sentinel bucket**           | In network search, the bucket keyed `___aggregation_not_available___` that a node lacking a requested field contributes instead of that field's buckets, its `doc_count` the node's total hits for the query. Not a value of the field.                                                                                                                                                           |
| **server-side filter**        | The filter a host application's `getServerSideFilter` callback returns for each request, joined with `and` to the caller's filter on every read path. Not the caller's filter: the caller can neither remove nor weaken it.                                                                                                                                                                       |
| **settings**                  | Elasticsearch's own term for index-level configuration (the ES `settings` API). Use "configuration" for Arranger-level concepts; keep "settings" when mirroring ES language.                                                                                                                                                                                                                      |
| **SQON**                      | Serializable Query Object Notation: the structured query object passed to Arranger, a tree of groups and conditions. Its top node is the root.                                                                                                                                                                                                                                                    |
| **universal**                 | Said of a condition on a nested field that holds only when every nested item meets it, such as `some-not-in`: no item's value is in the list. The opposite of existential.                                                                                                                                                                                                                        |
| **Usher adapter**             | The optional adapter that supplies the GraphQL router's `getServerSideFilter`, turning Usher's access decision for each request into the server-side filter, which Usher's documents call the enforcement filter. It translates only: the GraphQL router applies the filter. Usher is Overture's access-control service. `ENABLE_ACCESS_CONTROL` set to `true` requires the adapter.              |
