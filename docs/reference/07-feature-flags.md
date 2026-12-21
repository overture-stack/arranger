# Feature Flags

Arranger ships a set of boolean feature flags that turn optional behaviour on or off. Each can be set two ways:

- **Globally, via environment variable** (e.g. `DISABLE_GRAPHQL_INTROSPECTION=true`), applied to every catalogue on the server.
- **Per catalogue, in that catalogue's `base.json`** (e.g. `"disableGraphQLIntrospection": true`), which overrides the global env var for that catalogue only.

`apps/search-server/.env.schema` is the canonical list of every env var read by Arranger, with its default value. This page explains what each feature flag actually does and, where relevant, why the default is what it is.

For numeric query-validation limits (`GRAPHQL_MAX_ALIASES`, `GRAPHQL_MAX_DEPTH`, `MAX_RESULTS_WINDOW`) and other invisible query defaults, see [Defaults and Limits](./06-defaults-and-limits.md) instead; they're a related but separate category from the on/off flags on this page.

---

## How flag values are read

Every flag's environment variable is read by one rule:

| Value | Reads as |
| --- | --- |
| `true` or `1` | `true` |
| `false` or `0` | `false` |
| Unset, empty, or whitespace only | The flag's default |
| Anything else | The flag's default, with a startup warning naming the value (event `config.boolean_value_ignored`) |

Values are trimmed and read in any case, so `TRUE`, and `true` with spaces around it, both count as `true`. Word pairs such as `yes`/`no` and `on`/`off` are not accepted, since `no` and `on` are one transposition apart and mean opposites. An ignored value leaves the flag at its default, which can leave a hardening flag off while you believe it is on, so read the startup warnings after changing a flag.

In `base.json`, give a flag a JSON boolean, `true` or `false`. This value rule applies to environment variables only.

---

## Security hardening

These two flags close specific, identified attack surface. Both default to the permissive setting for backward compatibility, except where noted, so review them explicitly before a production deployment.

| Flag | Env var | Default | What it does | Recommendation |
| --- | --- | --- | --- | --- |
| `disableGraphQLIntrospection` | `DISABLE_GRAPHQL_INTROSPECTION` | `false` (`true` when `NODE_ENV=production`) | Disables GraphQL's built-in `__schema`/`__type` introspection system, which otherwise exposes full schema structure (type names, field names, arguments) to any caller. | Recommended in production (OWASP A02: Security Misconfiguration). See the [Introspection API](./05-introspection.md#graphql-introspection) page for full detail. **Caveat for [network search](../federated-search.md):** a node serving as a remote target must keep this flag `false`, since the querying node discovers its schema via `__type` at startup. |
| `enableGraphQLBatching` | `ENABLE_GRAPHQL_BATCHING` | `false` | Enables array-based GraphQL query batching (sending multiple operations in a single HTTP request, each executed in parallel). | Disabled by default and expected to stay that way: Arranger has no legitimate internal use for HTTP-level batching, and unrestricted batching can be used to bypass request-level rate limiting and amplify the cost of a single request. Only enable if a specific consumer genuinely relies on batched requests. |

Field-name suggestions in GraphQL error messages (`"Did you mean ...?"`, which can leak schema structure even with introspection disabled) are stripped unconditionally and have no flag; there's nothing to configure.

---

## Optional functionality

These flags turn off a feature entirely. None carry a security recommendation either way; the right setting depends on what your deployment needs.

| Flag                | Env var                      | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ---------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disableDownloads`  | `DISABLE_DOWNLOADS`          | `false` | Disables a catalogue's `/download` endpoint, which then answers `404` for every method and path beneath it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `disableFilters`    | `DISABLE_FILTERS`            | `false` | Drops the caller's filter for a catalogue: a request whose GraphQL variables carry `filters` or `sqon` is refused with `400`, and a filter written inline in the query, or sent as an export's `sqon`, is left out of the search query and of every facet, a bucket's `filter_by_term` included, and a saved set records none. The server-side filter still applies.                                                                                                                                                                                                                                                        |
| `disablePlayground` | `DISABLE_GRAPHQL_PLAYGROUND` | `false` | Disables the GraphQL Playground UI at the catalogue's GraphQL endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `enableSets`        | `ENABLE_SETS`                | `false` | Enables saved sets. With it off, the server creates no sets index, and saving a set, reading the `sets` connection and filtering by a saved set (`set_id:`) are each refused with the code `SETS_DISABLED` before any search engine request. Turning it off deletes no existing sets index. 3.0.x had no switch and always served saved sets: see [Saved sets are opt-in](./08-Migration/v3.1.md#saved-sets-opt-in). The feature is incomplete: see the [Sets roadmap item](https://github.com/overture-stack/arranger/blob/main/.dev/roadmap.md#sets-full-feature-implementation) before enabling it in a real deployment. |

Leaving `disablePlayground` at `false` doesn't guarantee Playground/Sandbox actually loads: a restrictive `ALLOWED_CORS_ORIGINS` blocks it too when opened directly in a browser, since the embedded Sandbox UI runs from Apollo's own origin (`studio.apollographql.com`), not from any origin on that list. That origin isn't added automatically: doing so would hardcode a third-party origin into a security-relevant allowlist based on an unrelated feature flag. Add it explicitly to `ALLOWED_CORS_ORIGINS` if Sandbox access against a CORS-restricted deployment is actually wanted; otherwise use curl/Postman/Insomnia against the endpoint instead.

---

## Server-level flags

Unlike the flags above, these apply to the whole server process, not to an individual catalogue, and cannot be set per catalogue in `base.json`.

| Flag | Env var | Default | What it does |
| --- | --- | --- | --- |
| `enableAdmin` | `ENABLE_ADMIN` | `false` | Exposes additional API surface, primarily mapping introspection. **The access model behind this flag is not fully defined** (see the roadmap's "Admin and user access model" item); do not extend functionality behind this flag without reading that context first. |
| `enableDebug` | `ENABLE_DEBUG` | `false` | Enables verbose debug logging in server console output. Not a security control; safe to enable in any environment, though noisy in production. |
| `enableLogs` | `ENABLE_LOGS` | `false` | Enables request logging. |

---

## Access control

Whether a catalogue's access is enforced is decided by its own configuration, not by a setting: **a catalogue with an `auth.json` beside its `base.json` is never served unenforced**, and Usher's settings, the variables below, only make access possible. Each catalogue is in one of three states:

| State          | Means                                                                                                                                                                                           | Served                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `enforced`     | The catalogue has an `auth.json`, and Usher's settings are present                                                                                                                              | Through the Usher adapter: each read is filtered by what Usher grants the caller; see [With access enforcement on](#with-access-enforcement-on) |
| `unconfigured` | The catalogue has an `auth.json`, and Usher's settings are absent: its access is to be enforced, and nothing is configured to grant any                                                         | Nothing, to anyone. Every read and write is answered as to a principal holding no grants, and its index is never searched                       |
| `unenforced`   | The catalogue has no `auth.json`. With Usher's settings present, its `base.json` must declare `"access": "unenforced"`, or its index's [`usher` value](#an-indexs-usher-value) be `unprotected` | As without Usher. An embedding application's `filters` option applies                                                                           |

`unconfigured` names the catalogue's access, not its configuration files: its `base.json` and the rest load as usual. The startup log's `access_enforcement.catalogues` line counts each, as `access enforcement: 1 enforced, 0 unconfigured, 2 unenforced`, and lists the catalogues under `enforced`, `unconfigured` and `unenforced`. Each unconfigured catalogue is also warned of under `access_enforcement.catalogue_unconfigured`.

**Usher's settings are present** when any of the Bridge's variables below is set and not blank. Any one present means every one the Bridge requires must be, or the server refuses to start, naming each one missing.

The server refuses to start, under `access_enforcement.startup_refused`:

- **with Usher's settings present, for a catalogue with no `auth.json` that does not declare itself unenforced, and whose index's `usher` value is unset or could not be read**, naming it and each fix, once the catalogues have loaded and before the server listens. A catalogue configured from the environment alone, with no configs folder, can hold neither file, so it is refused too unless its index's value is `unprotected`, and the refusal says to use a configs folder. Without Usher's settings, the declaration is accepted and changes nothing;
- **for a catalogue with an `auth.json` whose `base.json` also declares it unenforced**, as contradictory, with or without Usher's settings;
- **for an `access` value other than `unenforced`**, naming the catalogue;
- **when the code starting the server passes it a `filters` or `getRequester` function while any catalogue has an `auth.json`**, naming each such catalogue: each catalogue takes one filter and Usher's fills it, and who made a request comes from Usher alone;
- **for a catalogue with an `auth.json` that configures network search**, which access enforcement does not serve yet;
- **when `ENABLE_ACCESS_ENFORCEMENT` or `ENABLE_ACCESS_CONTROL` is set**, to anything, empty included. Each once decided whether access was enforced; an `auth.json` decides it now, so the server does not guess what the variable meant.

### With access enforcement on

The Usher adapter enforces access on every catalogue with an `auth.json` while Usher's settings are present: Usher's Bridge resolves each request's credential, and the catalogue's router filters each read by the Bridge's result for that catalogue. Each such catalogue's `auth.json` holds under its one key, `auth`, that catalogue's registration with the Bridge: its resource field, and each category it defines as the category condition, a SQON, a record meets to carry it, or `{ "kind": "open" }` for a catalogue open by configuration. An `auth` key in any other file of the catalogue's folder, or an `auth.json` holding anything beside it, refuses startup, so each catalogue's rules come from one file. A template is in the [search server's `configTemplates`](https://github.com/overture-stack/arranger/tree/main/apps/search-server/configTemplates). Each registration is checked when the server starts, as [Checking each catalogue at startup](#checking-each-catalogue-at-startup) describes.

The Bridge reads these variables:

| Variable | Holds |
| --- | --- |
| `ACCESS_CONTROL_FILTER_CLAUSE_LIMIT` | Optional: the most clauses the Bridge lets one principal's filter hold, a positive integer, the Bridge's own `1024` when unset |
| `USHER_AUDIENCE` | The identifier Usher's Controller generated when this application was registered, the audience of the tokens it issues for it |
| `USHER_CONTROLLER_URL` | The Controller's base URL, `https`, or plain `http` to loopback only |
| `USHER_EVENT_SOURCE` | This deployment's event source, a URI reference, the same on every replica |
| `USHER_ISSUER` | The issuer named in Usher's tokens |
| `USHER_KEY` | A secret: the key Usher's Controller shows, once, when this application is registered with it. Give each application its own, and keep it out of version control. Whitespace around it is ignored, so a trailing newline pasted with it does no harm |
| `USHER_PAYLOAD_VERSIONS` | Optional: the payload versions read by the Bridge, as a comma list, `1` when unset |

A refusal names each variable missing or malformed, never its value.

#### Checking each catalogue at startup

Before the server listens, the Usher adapter checks every enforced catalogue that loaded, in three steps, each running only once the one before it passed for that catalogue. Startup is refused, with one `access_enforcement.startup_refused` listing every reason across every catalogue, when:

| Step | Refused when |
| --- | --- |
| The registration | It breaks a rule of Usher's registration format |
| The index mapping | The resource field is not a keyword outside any nested mapping, or a field a category condition reads is absent, nested, or not a keyword, date or numeric field, or a category condition's value is not in its field's form |
| The index | Some record holds more than one value in the resource field, the search engine refuses a category condition's query, or the search engine fails to answer any of these checks |

Each reason names the catalogue and the field or category at fault, never a value from a category condition or a record. Three events are logged beside these:

- **`access_enforcement.category_condition_refused`**, at error, once for each category condition the search engine refuses, carrying the engine's explanation, which can quote a value from the category condition, so it stays in the server's log;
- **`access_enforcement.startup_check_failed`**, at error, once for each check the search engine fails to answer, carrying the check and the engine's cause, which can quote a value, so it stays in the server's log;
- **`access_enforcement.category_matches_no_record`**, at warn, for a category whose category condition matches no record, a resource's own category counted within that resource. Startup proceeds.

A category declared absent is not checked against the index. The [adapter's README](https://github.com/overture-stack/arranger/blob/main/modules/usher-adapter/README.md#what-startup-checks) lists every rule.

The search engine role an enforced catalogue is read with needs these privileges on its index. Without search or query validation, the catalogue's startup checks fail and startup is refused under `access_enforcement.startup_refused`; without reading the mapping, the catalogue fails to load and serves nothing.

The names are the search engine's action names; where access is granted in another policy language, such as a cloud provider's, grant the requests beside them.

| Privilege | Request | Why |
| --- | --- | --- |
| Search (`indices:data/read/search`) | `POST <index>/_search` | To serve reads, and at startup to count the records and the values they hold in the resource field |
| Reading the mapping (`indices:admin/mappings/get`) | `GET <index>/_mapping` | To build the catalogue's schema, which every deployment needs, to read its [`usher` value](#an-indexs-usher-value), on every index an alias covers, and to check each registration's fields against it |
| Validating a query (`indices:admin/validate/query`) | `POST <index>/_validate/query` | To check, at startup, that the search engine accepts each category condition; only access control needs it |

With saved sets enabled, it also needs these on the sets index, since a saved set belongs to the principal who saved it only where the index records how each set was saved:

| Privilege | Request | Why |
| --- | --- | --- |
| Reading the mapping (`indices:admin/mappings/get`) | `GET <sets index>/_mapping` | To check, at each save, that the index maps `attribution`, and `provenance` and `provenanceSemantics` where the router records them, as keywords; a save it cannot check is refused |
| Updating the mapping (`indices:admin/mapping/put`) | `PUT <sets index>/_mapping` on Elasticsearch, `POST <sets index>/_mapping` on OpenSearch | To add `attribution`, and `provenance` and `provenanceSemantics` where the router records them, at startup to a sets index lacking them. Without it, add them by hand, as the [`attribution` section](./08-Migration/v3.1.md#sets-index-attribution) and the [`provenance` section](./08-Migration/v3.1.md#sets-index-provenance) of the migration guide describe |

The sets index's other privileges, to save sets, read them and look them up, are unchanged by access control.

#### Protected indices

An enforced catalogue's index and its saved-sets index can be kept behind the search engine's own permissions, so that only an account of their own reads them, and `ES_USER` cannot. Its saved-sets index holds record ids and filters from protected data, so it is protected with it.

| Variable | Holds |
| --- | --- |
| `SEARCH_ENGINE_PROTECTED_USER` | The search engine account every enforced catalogue's index and saved-sets index are read with |
| `SEARCH_ENGINE_PROTECTED_PASSWORD` | A secret: that account's password, handled as `ES_PASS` is and never logged |

The two are set together or not at all: one without the other refuses startup, naming both and never a value. While they are unset, enforced catalogues are read with `ES_USER`, except one whose index's [`usher` value](#an-indexs-usher-value) is `protected`, which fails. Unenforced and unconfigured catalogues are always read with `ES_USER`; an unconfigured catalogue whose index `ES_USER` cannot read fails to load, which changes nothing, since it serves nothing either way. A host building the server itself passes the account's client as `protectedSearchClient`, beside `esClient`.

At startup, once Usher's checks pass, the server reads each enforced catalogue's index and saved-sets index once with `ES_USER`, and warns of each it can read, as `access_enforcement.index_unprotected`, naming the catalogue and the index: that index is not protected at the search engine, so whoever holds `ES_USER`'s credentials reads it whatever Usher grants. The warning is given for every enforced catalogue while `SEARCH_ENGINE_PROTECTED_USER` is unset, and says so. A read the engine refuses with `401` or `403` passes silently. An index that does not exist is logged at info as `access_enforcement.index_protection_unchecked`, with status `404`: of the two saved-sets indices a catalogue without its own `sets.index` may resolve to, the one it does not use always answers so. A read failing in any other way is warned of under the same event, naming the status, so a check that could not run never reads as passed. The check never refuses startup. A catalogue whose index's `usher` value is `protected` has a stricter check, which fails it instead, as [An index's `usher` value](#an-indexs-usher-value) describes.

The server refuses to start, under `access_enforcement.startup_refused`, when an enforced catalogue's saved-sets index may also be the saved-sets index of a catalogue that is not enforced: its own `sets.index`, or, with none configured, the shared index `ES_ARRANGER_SETS_INDEX` names, which every catalogue without its own may resolve to. That catalogue would read the index with `ES_USER`, so it could not be protected. Give each enforced catalogue a sets index of its own.

The roles, as the search engine's own permissions grant them:

- **`ES_USER`'s role** keeps what it holds on every unenforced catalogue's index and saved-sets index, and holds nothing on an enforced catalogue's. No wildcard pattern or alias in it may reach an enforced catalogue's index or its saved-sets index, since a pattern or an alias grants every index it resolves to.
- **The protected account's role** holds, on each enforced catalogue's index and saved-sets index, the privileges listed above for an enforced catalogue.

#### An index's `usher` value

An index declares whether its content needs Usher's enforcement with its `usher` value, a marker in the `_meta` of its mapping, so the data says what it needs whatever a catalogue's configuration says. The search engine stores `_meta` and never reads it.

| `_meta` | Means |
| --- | --- |
| `{ "usher": "protected" }` | The index's content needs Usher's enforcement |
| `{ "usher": "unprotected" }` | It needs none |
| No `usher` key | Unset |

Values match exactly, case included. Every catalogue's value is read at startup, with the account its mapping is read with, from every index its configured index or alias covers, and decides:

| `usher` value | Catalogue | Result |
| --- | --- | --- |
| `protected` | No `auth.json` | Fails |
| `protected` | An `auth.json`, and Usher's settings present | Enforced. Fails while `SEARCH_ENGINE_PROTECTED_USER` is unset, or when the engine does not refuse `ES_USER` a read of any index the catalogue may read |
| `protected` | An `auth.json`, and Usher's settings absent | `unconfigured`, serving nothing, as without the value |
| `unprotected` | An `auth.json` | Fails |
| `unprotected` | No `auth.json` | `unenforced`, read with `ES_USER`. Beside Usher's settings, the value stands in for `"access": "unenforced"`, which may also be set |
| Unset | Any | As the catalogue's configuration alone decides, warned of under `access_enforcement.usher_marker_unset`, naming the catalogue and its indices, on every start |

The value is also refused, failing the catalogue, when it is neither of the two, when a `_meta` key equals `usher` but for its case, such as `Usher`, and when the indices an alias covers disagree, an unset one included. A value that cannot be read fails the catalogue too, logged under `access_enforcement.usher_marker_unread`.

**A catalogue fails alone.** It reports `failed`, with error code `access_enforcement_refused` and a message saying the server log names the rule, while the others keep serving. The log names it under `access_enforcement.catalogue_refused`, at error, with the catalogue, the indices concerned and the rule.

**Confirming a `protected` catalogue's protection.** Once its `usher` value is read, an enforced `protected` catalogue read with the protected account has every index it may read searched once with `ES_USER`: its configured index or alias, each index the alias covers, and its saved-sets index, whether or not that exists yet. Only a refusal with `401` or `403` confirms it. A search answered fails the catalogue, as does a `404` or any other failure, since a check that cannot confirm protection must not pass. The fix is to narrow `ES_USER`'s role, except where the index is one of the catalogue's saved-sets indices, such as the shared one `ES_ARRANGER_SETS_INDEX` names, which unenforced catalogues may still read with `ES_USER`: give the catalogue a saved-sets index of its own instead, with `"sets": { "index": ... }` in its `base.json`. So:

- **The engine has to refuse a name outside `ES_USER`'s role with `403`**, whether or not an index exists under it, as Elasticsearch and OpenSearch with their security on do. OpenSearch's `do_not_fail_on_forbidden` leaves forbidden indices out of a search's answer instead of refusing it, so with it on, a `protected` catalogue fails on every start.
- **An engine running without security answers every read**, so a `protected` catalogue always fails on it. Leave the value unset, or `unprotected`, for local development against such an engine.

**Setting the value.** Arranger never writes it. Set it on each index, with an account holding `indices:admin/mapping/put` on that index:

```
PUT <index>/_mapping
{ "_meta": { "usher": "protected" } }
```

The change takes effect at the server's next start, with no reindex. The request replaces `_meta` whole, so include every other key it holds. Set `protected` only once the protected account and both roles are in place, since the catalogue fails until they are.

#### Once running

Raise `ACCESS_CONTROL_FILTER_CLAUSE_LIMIT` only together with the engine's `indices.query.bool.max_clause_count`, and never above it. The Bridge weighs a filter so the engine's limit binds no earlier than its own, so a filter too large is denied with the Bridge's reason, `filter-limit`, before the engine would fail the query. The Bridge can deny a filter the engine would have run.

- **The liveness route never depends on the Bridge.** Readiness answers `503` while the Bridge has not yet completed its first check, since it answers every request `503` until then, and otherwise follows the catalogues' status as without access control.
- **A catalogue that fails to load serves nothing**, and is reported `failed` as without access control, while the others serve normally.
- **An enforced catalogue's export holds at most 100 rows where no row limit is set**, by `DOWNLOAD_MAX_ROWS` or the catalogue's own `downloads.maxRows`. An explicit value applies as written, `0` meaning every row. The configured limit is a ceiling: where `ALLOW_CUSTOM_DOWNLOAD_MAX_ROWS` allows a request its own `maxRows`, that applies only when it is smaller. For an unenforced catalogue, an unset limit exports every row, and a request's own limit replaces the configured one, as before.
- **The Bridge answers a credential it can't use before the server sees the request:** `401`, "Sign in again for a new token, or leave the token out to get the data available to everyone.", for one Usher refuses; `400`, "This request was not served: send one credential, as a Bearer token in the Authorization header, and never in the address.", for two credentials, a scheme other than Bearer, an empty Bearer value or a credential in the address.
- **A signed-in principal unconfirmed by the Bridge is served the open tier alone** on searches and facets, and the response carries `Usher-Suspended: true`, readable by a browser, so an interface can say its results are reduced. Its exports and saved sets are refused for now: `503` with `Retry-After` on an export, and a GraphQL error coded `ACCESS_ENFORCEMENT_UNAVAILABLE` on saving a set.
- **A catalogue the Bridge denies is refused on every read path**, naming the catalogue and nothing finer, and its index is not searched. A principal holding no grant on it is told they have no access: `403` on an export, and a GraphQL error coded `ACCESS_ENFORCEMENT_DENIED`. Grants more than the catalogue's filter can express, a problem in the catalogue's access configuration and the Bridge's own fault answer as a problem on the server: `500`, and `INTERNAL_SERVER_ERROR`. The [adapter's README](https://github.com/overture-stack/arranger/blob/main/modules/usher-adapter/README.md#what-a-request-gets) lists each reason.
- **A saved set belongs to the principal who saved it.** A principal is listed their own sets and the unattributed ones, a set fetched by its id holds only the records they may see, and its stored filter goes to whoever saved it, whatever their access reaches. A set with no owner gives its stored filter only to a reader whose access reaches every record the set lists; any other reader who reaches the set is given its records narrowed to their access, and no filter. A set an anonymous request saves belongs to no one, and is listed to no one: it is reached only by its id. A suspended principal reads saved sets as an anonymous request does and is refused saving one, answered as access unavailable, to retry later, and nothing is stored.
- **Each request carries an identifier generated on the server**, named in the access-control events logged for it: `access_enforcement.permitted`, `access_enforcement.denied` and `access_enforcement.unavailable`.


---

## Where these are declared

The canonical property names live in `modules/types/src/configs/constants.ts` (`configArrangerFeatureFlagProperties` for the per-catalogue group, `configRuntimeFeatureFlagProperties` for the server-level group). The env var to property mapping is wired in `apps/search-server/src/configs/fromEnv/localEnvs.ts`. If you're adding a new flag, both files, plus `apps/search-server/.env.schema` and `configTemplates/configs.json.schema`, need to agree. Whether a catalogue's access is enforced is decided in `apps/search-server/src/configs/fromEnv/accessEnforcement.ts`, from its `auth.json` and its `access` key, and the retired `ENABLE_ACCESS_ENFORCEMENT` and `ENABLE_ACCESS_CONTROL` are refused there.
