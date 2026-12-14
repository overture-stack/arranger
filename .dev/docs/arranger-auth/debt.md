# Arranger auth: known defects

A scoped view of `.dev/tech-debt.md` entries that sit on an access-control path, plus why each one matters for this subsystem specifically.

**This file is an index, not a second store.** Canonical entries live in `.dev/tech-debt.md`, which is what the session-start checklist reads. Anything recorded only here would be invisible to that routine. Add new findings there and index them here.

---

## Blocking: fix before building enforcement on this seam

**Four entries that stood here are resolved as of 2026-08-24 and have been removed**, along with the canonical entries they indexed: the export path bypassing server-side filters, aggregations escaping via the ES `global` wrapper, federation never composing the filter, and the documented `getServerSideFilter` example that compiled to a null clause. What replaced them is recorded in [`usher-adapter.md`](usher-adapter.md) § Audit consequences. One qualification survives their closure: federation now *forwards* the filter, which is not the same as enforcing it, since a remote that ignores the SQON applies nothing and this node cannot tell.

**Nothing here blocks now.** The last two entries are resolved or narrowed: the multi-valued one is under [Resolved](#resolved-recorded-so-it-is-not-re-litigated), and the logging one under [Constrains the design](#constrains-the-design-not-blocking).

---

## Constrains the design, not blocking

### The per-request event is not built, and its principal field needs reconciling first

**Canonical entry:** `.dev/roadmap.md` § Structured request logging as a prerequisite for ABAC
**Effect:** denials and refusals already land as structured `access_enforcement.*` events. The per-request event does not exist yet: its principal is the server-derived `sub`, named `actorId` or to match it, never the client-supplied `userId`, and it is reconciled with Usher before it is built. Bypass events still need a destination, which waits on how an adapter learns that a principal is an Usher administrator.

### `resolveHits` requests the whole `_source` envelope for prefixed catalogues

**Canonical:** noted in `.dev/roadmap.md` § Auth and field/record-level access control
**Effect:** record-level scoping (the Usher case) is unaffected. Any later *field*-level phase is: fetching a field and then filtering it out of the response is not equivalent to never fetching it, since the value has already crossed into application memory and possibly into logs. A naive post-fetch filter layered on this would not actually prevent an unauthorized field's value reaching somewhere it should not.

### `ENABLE_SETS` does not gate the Sets query path

**Canonical entry:** `.dev/tech-debt.md` § graphql-router, "`ENABLE_SETS` flag does not fully gate the Sets query path"
**Effect:** `set_id:` expansion runs regardless of the flag, and nothing reads the `userId` the sets index stores. Sets ABAC is downstream of this subsystem's model; the flag is not currently a kill switch. Binding a set to its owner is Phase 1 item 8.

### Display labels on a field that access control keys on must be narrowed per principal

**Canonical entry:** `.dev/tech-debt.md` § graphql-router
**Effect:** configuration is not query output, so the server-side filter does not narrow it. A label map on the field that access control keys on has to be narrowed per principal or not configured. Phase 1 item 9.

### `modules/components` never inspects GraphQL `errors`

**Canonical entry:** `.dev/tech-debt.md` § modules/components
**Effect:** a permission denial will render as empty UI with no error state, indistinguishable from a genuinely empty result. Needs fixing for denial UX to be possible at all, and is worth fixing generally rather than as a Usher-specific addition.

### `SqonSchema` has no recursion-depth limit

**Canonical entry:** `.dev/tech-debt.md` § modules/sqon
**Effect:** relevant because the Usher adapter composes SQON. A `safeParse` that throws rather than returning `{success: false}` on adversarial input is a poor foundation for a component on an auth path, where fail-closed behaviour has to be reliable.

---

## Also from the Phase 0 sweep

Lower-severity but on the same seam, all canonical in `.dev/tech-debt.md`: `sets` is a root-level searchable catalogue returning other users' set contents with no ownership check; `stringToBool` silently ignores the hardening direction of every `DISABLE_*` flag; an empty `ALLOWED_CORS_ORIGINS` yields wildcard CORS; and the MCP server sends no caller identity, so every MCP user is the same principal.

Two entries stood in that list and are now closed. **`disableFilters` bypassable by renaming a GraphQL variable or inlining the filter as a literal** is fixed by P0-c: enforcement moved to `compileFilter`, where the value is a parsed SQON whatever encoding carried it, so the variable's name no longer matters. **`resolveAggregations` tolerating a missing filter callback where `resolveHits` throws** is fixed as a side effect of P0-a: the tolerant call site still returns `undefined`, but `compileFilter` now rejects it, so both paths fail loudly instead of one serving unfiltered aggregations.

Recorded rather than deleted because this file is an index, and both lines had outlived the canonical entries they pointed at. An index entry for a resolved defect is worse than a missing one: it reads as a live finding and there is nothing left to follow the pointer to.

## Resolved, recorded so it is not re-litigated

### A field becoming multi-valued could widen the enforcement clause

**Resolved for the Usher adapter.** Under the settled category model, an extra value cannot widen access through categories: the rendering excludes a record when any of its resources lacks a category matched by the record, and no resource's unmarked records pass by matching another resource's category, multi-valued records included (Usher's `.dev/design/decisions.md`, the rendering under the category model), covered by the Bridge's rendering conformance suite. The one clause relying on a single value per record is the resource clause. It is held by the adapter's startup check, which refuses a catalogue holding records with more than one resource value (`modules/usher-adapter/src/indexProblemsOf.ts`, tested in `startup.test.ts` and `integration-tests/server`), and by the rendering's exclusion of records holding a known resource missing from the principal's grants (Usher's `.dev/design/adapter-integration.md`, the four checks on a resource field). What remains is a second value registered nowhere, held by the contract.

**No canonical entry.** The `.dev/tech-debt.md` entry indexed here, on a wrong or missing `nestedFieldNames`, was removed once its access-control half closed: nesting is derived from the mapping at every call site, and the adapter refuses at startup any resource or condition field inside a nested mapping. Both the positive match on held resources and the exclusion of unheld ones fail closed on a wrong field or a second value, by design (Usher's `.dev/design/adapter-integration.md`, the failure table). What remained, a filter outside enforcement matching any value of a multi-valued field, is Elasticsearch's defined matching rather than a defect.

### An empty grant set compiles to match-all

**Resolved, retained because the reasoning is still load-bearing for the Usher adapter.** Three of four natural encodings of "restrict to nothing" granted full-index access, and the Usher adapter could not work around it, because the failure was in how the seam compiled an empty group. The seam now rejects a server-side filter with no leaf clause at any depth, and the allow-all sentinel carries a leaf so its shape is unreachable by pruning. The Usher adapter's obligation is unchanged: emit a deny as a leaf, never as a negated empty group.

The root cause was not where it was first looked for, which is worth keeping. Arranger's own allow-all sentinel was `{op:'not', content:[]}`, byte-identical to what a deny becomes after reduction, so "allow everything" and "deny everything, corrupted" were the same value and no downstream guard could distinguish them.

Corrected: an earlier version of this line called an empty grant set the Usher adapter's most common input, listing the unauthenticated, grants-unloaded, and entitled-to-nothing cases. None of the three is an empty grant set. Under Usher's grants model, a principal holding nothing for a queried type produces an empty *intersection* against that type's configured resources, and an unresolved payload is a 503 from the Bridge rather than an empty payload handed on. The danger is unchanged and is what keeps this entry load-bearing: a deny must never reach filter composition in a shape that compiles to match-all, which is why the deny encoding has to be a leaf rather than a combination.

