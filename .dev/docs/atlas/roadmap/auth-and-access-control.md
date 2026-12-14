# Auth, ABAC, and the admin access model

Detail layer for the corresponding [`.dev/roadmap.md`](../../../roadmap.md) entries. The roadmap carries what each item is and where it stands; this file holds the justification, alternatives considered, prior art, and history. Extracted verbatim 2026-08-18 under `roadmap_split: yes`.

---

## Auth and field/record-level access control

_Priority: medium. Resource-level enforcement through Usher is built. Record-level narrowing comes after MVP, and field-level access is not designed._

**Settled.** Usher is the Overture platform's access-control design, and Arranger consumes it rather than owning a model of its own:

- **Where enforcement lives:** at the query-building boundary, where one additional filter reaches every read path. The Usher adapter translates the Bridge's result into that filter; see [`arranger-auth/design.md`](../../arranger-auth/design.md).
- **Consistency across Overture apps:** one shared Bridge, and one adapter per application, as Usher's `.dev/design/adapter-integration.md` sets out.
- **Server-side filters:** the adapter's filter is ANDed with any caller's `getServerSideFilter`, never ORed and never replaced (`modules/graphql-router/src/accessControl/resolveServerSideFilter.ts`). Usher's filter is per catalogue, from each catalogue's `auth.json`, so Usher needs no global layer; a global filter would be Arranger's alone, bound by the same AND rule.
- **Existence disclosure and admin listing/access separation** are decided at the Usher level, in Usher's `.dev/design/permissions-model.md`, sections "Visibility of private records" and "No system-wide access to private data". Arranger implements whatever the adapter communicates.

**Safety defaults, built.** Any enforcement failure refuses the request, and every denial is logged as a structured `access_enforcement.*` event. Treating an enforcement failure as an implicit allow would be an access-control failure (OWASP A01:2025), not graceful degradation. The denial's principal is the server-derived `sub`, named `actorId` or to match it, never a client-supplied `userId`; reconciling the per-request event with that is open, owned by Arranger with Usher (see [Structured request logging as a prerequisite for ABAC](../../../roadmap.md#structured-request-logging-as-a-prerequisite-for-abac)).

**Open on Arranger's side:**

- **Record-level access:** after MVP, on Usher's roadmap as record-level narrowing on a field an instance already supplies.
- **Field-level access:** not designed, on Usher's roadmap as research after MVP. **A known incompatibility to resolve:** a catalogue with `nestingPrefix` configured has `resolveHits.js` request the entire enveloped `_source` from ES per hit, regardless of which fields the GraphQL query actually selected, a deliberate correctness-over-bandwidth tradeoff made before any field-level access model existed. Any field-level implementation must account for this: fetching a field's raw value from ES and then filtering it out of the response is not equivalent to never having fetched it (it has already crossed into application memory and, depending on logging/tracing configuration, potentially into logs), so a naive post-fetch filter layered on top of this fetch-everything behaviour would not actually prevent an unauthorized field's value from reaching somewhere it shouldn't. Whatever field-level layer gets built needs to either narrow this `_source` request to the caller's actually-granted fields (still within the envelope) or explicitly document why fetching the full envelope and filtering after is an accepted risk for enveloped catalogues specifically.

**Open on Usher's side,** each Usher's to design unless noted:

- Saved-set sharing, and an administrator listing across users. Owner-only reach is what ships.
- How an adapter learns that a principal is an Usher administrator, designed with the administrator bypass, which is not built and is off by default for health-data instances.
- Step-up: carrying "a stronger sign-in is needed" in the Bridge's result. Not part of MVP.
- Recording the delegate on each search. For now the Controller records it at the token exchange only.
- Federation posture, which is the developer's to decide. Network search is refused under access control until then.

This intersects with Sets (access to saved queries) and the Admin/user access model. The Arranger core module extraction is Arranger's own direction and was never a prerequisite for enforcement.

---

## Admin and user access model

_Priority: medium. Blocked on design decision._

The `enableAdmin` flag is inherited from the original codebase. In its current form, "admin mode" exposes additional API surface (primarily mapping introspection) but its intent was never clearly defined. Before this is extended or built upon, the access model needs to be designed from first principles:

- What actions should require elevated access that a regular user cannot perform?
- Is "admin" the right conceptual boundary, or should this be a more granular role system?
- Should the flag be renamed to better reflect what it actually gates?

**Correction/narrowing (2026-08-17):** the flag's own reachable effect today is narrower than the above implies, a single conditional field resolver in `createConnectionResolvers.ts` (`mapping`), already tested. Three separate in-code comments suggest the actual unblock may be narrower than a full access-model design: `createConnectionResolvers.ts` carries a 2023-02 TODO calling the flag a workaround for an `aggregation`-vs-`numericAggregation` resolution issue it "prevents an error" for; `modules/types/src/configs/constants.ts`'s own constant definition has a `FIXME: must be removed, untangle the facets agg vs numericAggs`, a more decisive statement than "needs a design decision"; and the one integration test gated on the flag literally asks in its own description, "should this even require admin?" Before scoping this as an access-model redesign, worth checking whether fixing the underlying `aggregation`/`numericAggregation` resolution bug the flag was papering over would let it be deleted outright, independent of the larger role-system question.

Until these questions are answered, the `enableAdmin` flag and its associated code should not be extended. The decision has downstream implications for the Sets ABAC model as well; the two features should be designed together or at least in awareness of each other.
