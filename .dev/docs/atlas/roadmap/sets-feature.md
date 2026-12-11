# Sets: full feature implementation

Detail layer for the corresponding [`.dev/roadmap.md`](../../../roadmap.md) entry. The roadmap carries what each item is and where it stands; this file holds the justification, alternatives considered, prior art, and history. Extracted verbatim 2026-08-18 under `roadmap_split: yes`.

---

## Sets: full feature implementation

_Priority: active. Backend exists but the feature is incomplete._

**Framing, from the developer 2026-08-25: under-developed rather than abandoned, and to be prioritized later.** Earlier notes here and in the auth subsystem read the sparse surface as neglect and reasoned toward removal. That is the wrong starting point: the feature is unfinished rather than dead, so proposals should assume it will be built out rather than retired.

**There is at least one real consumer, and Arranger's documentation did not know about it.** Downloads carry set IDs to Singularity, which uses them to query the search engine directly. Reported by the developer and recorded in [`sets-consumer-singularity.md`](../../sets-consumer-singularity.md), scoped to portal-ui's clinical download path; its environmental path builds downloads in the browser and touches neither sets nor Singularity. Two things follow immediately. `Singularity` appears nowhere in this repository, so an integration exists that is invisible to anyone working on sets here. And a consumer that reaches the search engine directly is outside all of Arranger's enforcement paths, which makes the question of whether it replays a set's materialized `ids` or re-runs its stored `sqon` load-bearing rather than academic: the first is a fixed document list that outlives any change to the index, the second is re-evaluated on use.

Sets are saved groupings of documents from a catalogue; think "save this search result for later" or "share this selection with a colleague." Confirmed backend inventory: exactly **one** operation exists end-to-end. `saveSet` (type def `modules/graphql-router/src/schema/Root.ts:68`, resolver `mapping/resolveSets.js:58-108`) runs a SQON as an ES query, walks every matching document via `search_after` pagination, and indexes a static snapshot (`{setId, createdAt, ids, type, path, sqon, userId, size}`, mapping in `schema/index.ts:11-20`) into a dedicated sets index. There is no `listSets`, `deleteSet`, `updateSet`, or `renameSet` anywhere in the codebase.

**Corrected 2026-08-25: there *is* a query path, and this entry previously said there was not.** `createSetsType` (`schema/index.ts:28`) builds the sets index as a pseudo-catalogue and passes it through `createConnectionResolvers` alongside the real document type (`schema/Root.ts:160-171`), so the schema exposes a full `sets` connection with both `hits` and `aggregations`, over the same fields declared by the mapping (`setId`, `userId`, `ids`, `sqon`, `type`, `path`, `size`, `createdAt`). So the surface is wider than "write-only" and wider than anyone designing the feature from this document would expect. Its access-control behaviour is tracked separately in `.dev/tech-debt.md` and in [`arranger-auth/debt.md`](../../arranger-auth/debt.md); the point here is only that the query surface exists.

What is genuinely absent is a *managed* read path: no named operation, no ownership scoping, and nothing a UI could build on without querying the sets index as though it were a catalogue. UI-side, the only artifact is `modules/components/src/utils/saveSet.js`, a thin mutation wrapper consumed inside `Arranger/MatchBox.jsx:265-289`; there is no create/view/manage/share panel of any kind.

The full scope includes:

- **Backend:** `saveSet` (create) exists; `listSets`, `deleteSet`, and `updateSet` are entirely missing, not partially built. Error handling on the existing path is unverified.
- **UI:** Components for creating, viewing, managing, and sharing sets, integrated with the existing filter/search UI. Zero UI exists beyond the MatchBox save affordance.
- **Access control:** Sets should support Attribute-Based Access Control (ABAC). A set has an owner; it can be private, shared with specific users, or public. This design needs to be done before the backend is completed, as it affects the data model. Confirmed: the sets ES mapping stores `userId` per set today, but nothing anywhere reads or enforces it, and the query-time resolution path (`set_id:` filter expansion) is not even gated by `ENABLE_SETS`, only index creation is (see [tech-debt: `ENABLE_SETS` flag does not fully gate the Sets query path](../../../tech-debt.md#enable_sets-flag-does-not-fully-gate-the-sets-query-path)). This is a live gap, not only a forward-looking design question.
- **Virtual cohorts:** Rather than storing a static list of document IDs, a set can be defined as a saved filter/query that resolves dynamically at query time. Confirmed: today's `ids` field is a frozen snapshot taken at creation time; the `sqon` is stored alongside it but never re-run. Virtual cohorts would be a genuinely new resolution mode, not an extension of the existing one.

This is a substantial multi-sprint effort. Backend and UI work can be parallelized once the ABAC model is defined. The `ENABLE_SETS` feature flag exists precisely because this is a work in progress; it should remain until the feature is complete and stable.

## Open: where a set lives once a query spans catalogues or network nodes

A set records the values of one field, its `path`, from the documents returned by one catalogue under that catalogue's access filter. So it can already filter any catalogue whose documents carry the same identifier. Once each catalogue has its own sets index, that settles where a set lives while every query has one catalogue. Two future shapes reopen it, and this is the leaning rather than a decision:

| The query spans | Where the set lives | How another catalogue or node uses it |
| --- | --- | --- |
| One catalogue | That catalogue's sets index | Looked up there, as today |
| Several catalogues on one server | The catalogue whose documents produced the values, where the query ran and its access filter applied. A selection across catalogues is one set per catalogue, linked by a shared identifier, so no index has to own the whole | The reference names its home catalogue, and the catalogue using it still applies its own access filter |
| Several network nodes | The originating node, which holds the user's identity and records what the set was drawn from | Expanded into its values before the query is forwarded, since a remote node cannot resolve a set it does not hold. The cost is query size, bounded by the engine's terms limit, and a large set can reach it |

**Two constraints hold whichever way it lands.** A saved set records the resources and categories it drew on, in `provenance` (see [usher-adapter.md § What a saved set records](../../arranger-auth/usher-adapter.md#what-a-saved-set-records)), and no read consults it, since every read narrows a set's records to the reader's own access; where a set feeds something that cannot be narrowed per reader, such as a query forwarded to another node, a reader must hold every one of them, which is Usher's provenance ceiling on derived artifacts. And values, not references, cross a trust boundary, the same rule Usher's Bridge follows when it writes a set into an access filter as one value list.

## Saved sets of any size usable as filters

A saved set is used as a filter through a terms lookup: the compiled query names the set's document in the sets index, and the search engine fetches its `ids` list while it runs the query. The engine applies the data index's `index.max_terms_count` to the list it fetched, 65,536 by default on Elasticsearch and OpenSearch, and refuses the query past it with a `400`, a lookup the same as ids listed inline. `saveSet` stores every matching id, so a set larger than the limit saves, but no `set_id:` filter over it can run.

The plan:

- **Chunked ids:** a set's document holds its ids as several lists of at most N ids each, N being 65,536 by default and configurable.
- **One query:** a `set_id:` filter compiles to one lookup per chunk, combined, so it stays one query, and sorting, paging and counts are unchanged.
- **A startup check:** a chunk size above a data index's own `index.max_terms_count` refuses startup, naming the index.
- **What reads the chunks:** the saved-set read check (iMicroSeq #319), which already batches in chunks, reads the same chunks; Singularity's set bundles, which do their own lookup, could read them too.

Measured on 5 million records, on both engines, with one shard: checking a 65,000-id set by lookup took about 100 to 140 ms warm, 10 checks at once cost 1.0 to 1.8 times one, and a 65,537-id set was refused on both engines, by lookup and inline alike.

## Saved sets move into per-catalogue indices

**The interim, decided by the developer on 2026-11-24.** A catalogue's sets index is its own `sets.index`, else the index the deprecated `ES_ARRANGER_SETS_INDEX` names, used only where it exists, else `arranger-sets-<catalogueId>`. Each new set records its catalogue as `catalogue`. A 3.0.x deployment that saved sets without naming an index keeps them by naming `arranger-sets`, which the v3.1 migration guide says, in its section on each catalogue keeping its saved sets in its own index.

**Why a named index rather than a probe.** Finding pre-3.1 sets automatically means asking the search engine whether `arranger-sets` exists and holds sets, on every deployment, including ones that never had it. That makes startup depend on a privilege on an index the deployment may no longer use: a role granted only `arranger-sets-*` cannot answer, and the pattern does not match `arranger-sets` itself. Nothing the server can do with a refused answer is right for every deployment: refusing saved sets breaks new deployments, and falling through to the default splits an old deployment's sets without saying so. Naming the index makes the operator's knowledge the input, and keeps the engine away from any index nothing names.

**What a migration covers.**

| Case | Today | What a migration does |
| --- | --- | --- |
| A shared index named by `ES_ARRANGER_SETS_INDEX` or by several catalogues' `sets.index` | Read in place; under `getRequester` a set recording no catalogue resolves only where its `type` belongs to one catalogue sharing the index | Copies each set into its catalogue's own index with `catalogue` set, then lets the shared name be dropped |
| A set whose `type` several sharing catalogues have | Answers as missing under `getRequester`; resolves as before without it | Needs a rule or an operator's mapping to decide its catalogue; `path` and the set's `ids` matched against each catalogue's index are candidate signals |
| A set whose catalogue no longer exists, or failed to load | Not read | Reported, never moved silently |

**Open decisions.** Whether it runs as an explicit command or at startup (writes at startup surprise operators, and the developer prefers no surprise); which privileges it needs on the source and each target, and how it fails without them; whether it is idempotent and resumable for large indices; how a deployment verifies counts per catalogue before retiring the shared index; and what a reader naming a set that moved is told, if its `setId` is kept.

## Set operations

Compare two or three operands over one catalogue, and act on any region of their Venn diagram, or on a union of regions: count it, view it as the active filter, download it, or save it as a new set.

**SQONs are the currency (decided 2026-11-15).** Each operand is a SQON, so any kind can be compared with any other:

| Operand | Its SQON |
| --- | --- |
| A saved set | `in` on the set's `path`, with the value `set_id:<id>` |
| The current filters | The filters as they stand |
| A saved filter (a virtual cohort, above) | The SQON it stores |

A region is the `and` of the operands it lies inside and of the negation of each operand it lies outside, and a union of regions is their `or`. With operands A, B and C:

| Region | SQON |
| --- | --- |
| In all three | `and[A, B, C]` |
| In A and B, not C | `and[A, B, not[C]]` |
| In A only | `and[A, not[B], not[C]]` |
| The union of the two above | `or[and[A, B, not[C]], and[A, not[B], not[C]]]` |

n operands give 2^n − 1 regions, generated from the operands rather than listed. The Venn diagram draws two or three; four or more would need another display.

Where it lives:

- **`modules/sqon`:** the region builder, a pure function from labelled operands to labelled region SQONs. Its property tests can check that every document matching any operand falls in exactly one region.
- **`modules/components`:** the Venn diagram and its tables, taking the operands as props, so a host app supplies them until a managed set list exists.
- **The search server:** nothing new.

| Action | How | Writes |
| --- | --- | --- |
| Count | One GraphQL request, with one aliased `hits(filters) { total }` per region, per operand and for the selected union | None |
| View | The host app's filter state takes the region's SQON | None |
| Download | The download route, which takes a SQON | None |
| Save | `saveSet` with the region's SQON | One set |

Counts are documents of the catalogue the operands run on. A saved set whose `path` is not the documents' own identifier counts the documents carrying its values, which can differ from its saved `size`, so the component names the unit beside its counts. It also shows each saved set's stored `size` beside its current count, which shows when a set has gone stale. A region with no documents cannot be selected, and the diagram, its tables and their checkboxes carry accessible labels.

### Prior art: the GDC portal's set operations

Two versions, both Apache-2.0, both limited to sets or cohorts of one entity type:

| | 2017, NCI-GDC/portal-ui (f24e643e3) | Current, NCI-GDC/gdc-frontend-framework | This design |
| --- | --- | --- | --- |
| Operands | 2 or 3 saved sets | 2 or 3 saved sets, or cohorts, each cohort first saved as a temporary (`ephemeral`) set | 2 or 3 SQONs of any kind, with no write |
| Regions | 3 or 7, written out by hand | The same, in a `switch` | Generated from the operands |
| Difference | `exclude` | `exclude` | `not`; Arranger has had no `exclude` since 2018 |
| Counts | One request per region and per set | One request per region, the sets' counts in one | One request for all |
| View | Saves a new set, then filters by it | Saves a `frozen` set and builds a cohort on it | The region's SQON, with no write |
| Download | Saves a new set, then calls the GDC's `/tar_sets` | Saves an `instant` set, then calls `/tar_sets` | The download route, with the region's SQON |
| Diagram | d3 through react-faux-dom, with clip paths | ECharts, with fixed coordinates over about 900 lines | Plain SVG: two or three circles need no charting library |

**Not a port.** Neither version's code carries over: both write the regions out by hand and bind them to the GDC's own state, routes and set types. This is a third version, reimplemented from the idea.

**Alternatives considered:**

- **Saving each operand as a set first**, as the GDC's current version does for cohorts. Every comparison then writes to the sets index and leaves sets to clean up, and a comparison of live filters is frozen at the moment it opened. Region SQONs need no writes.
- **Saved sets as the only operands**, as in both GDC versions. That leaves out the current filters and virtual cohorts.

**Depends on:**

- [Saved sets of any size usable as filters](#saved-sets-of-any-size-usable-as-filters): a region naming a set above `index.max_terms_count` cannot run without it.
- The saved-set read check (iMicroSeq #319): every set a region names goes through it, as a set used alone does.
- A managed set list (`listSets`, above) for a set picker. Not blocking, since the host app can supply the operands.
- One catalogue per comparison. Comparing across catalogues follows [where a set lives once a query spans catalogues](#open-where-a-set-lives-once-a-query-spans-catalogues-or-network-nodes).

## Anonymous saved sets expire

Under `getRequester`, a set an anonymous request saves is recorded with `attribution` `anonymous` and `userId` null. No reader is listed it; a reader naming it by `setId` is served its records narrowed to that reader's filter, and its stored filter only when that reader's access reaches every record the set lists (Usher's decisions.md entry "An unowned set's saved query goes only to a reader reaching every record it lists"; see [Who is given a saved set's filter](../../arranger-auth/usher-adapter.md#who-is-given-a-saved-sets-filter)). It works as a link, shared by whoever holds the id, and nothing ends it: there is no `deleteSet`, and no listing reaches it.

**The plan:** each anonymous set carries an expiry date, and a cleanup removes the sets past it. The date is a new field in the sets mapping, added to an existing index the way `attribution` is.

**Why an expiry rather than a cap on how many:** a cap needs something to count saves against, and a save made without signing in carries nothing that holds from one save to the next. A cap per requester can't be enforced reliably, and one cap over every anonymous save lets one requester's saves use up everyone's. An expiry needs no key.

**Scope:** anonymous sets alone. Sets a principal owns and unattributed sets, the unmarked sets read as unattributed included, are untouched.

**Open decisions:**

| Decision | What it settles |
|---|---|
| The expiry length | how long an anonymous set stays reachable after it is saved, and whether a deployment sets it |
| Who runs the cleanup | the GraphQL router, the search server, or the deployment, and how often |
| What a reader naming an expired set is told | on the sets connection, and where a filter names it by `set_id:` |
| Anonymous sets saved before expiry exists | whether they are given a date, kept, or removed |
