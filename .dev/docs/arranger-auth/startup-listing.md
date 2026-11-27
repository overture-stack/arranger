# Startup listing of each category's condition per catalogue

The Usher adapter's `verify` already checks every condition at startup, as `modules/usher-adapter/README.md` § What startup checks describes: field types, the engine's validation of each compiled condition, and one resource value per record. Step 3 also counts the records each condition matches, warning only on zero. This plan adds what is left of that startup check: a listing of each category's condition per catalogue, side by side, with its counts, and the cross-catalogue checks the listing makes possible.

## Readers

| Reader         | When                                            | Needs                                                                                                                           |
| -------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The operator   | At deploy                                       | Pass or fail, and for a failure, the catalogue, the category and what to change                                                 |
| A data steward | When a category or a catalogue's schema changes | What one category means in each catalogue, how many records it matches, and how many records of each resource carry no category |

A category's condition legitimately differs between catalogues whose records have different fields. iMicroSeq's clinical and environmental catalogues are the case in view: the same category reads different fields in each, so the steward compares meaning, not text.

## What is already in place

| Part                                                                                                | Where                                                                                   |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Each condition validated by the engine, refusing startup on an invalid one                          | `indexProblemsOf.ts`, `validationProblemOf` and `categoryProblemOf`                     |
| Each valid condition counted, a resource's own category within that resource alone, warning on zero | `indexProblemsOf.ts`, `countProblemOf` and `countedConditionOf`                         |
| One resource value per record, refusing otherwise                                                   | `indexProblemsOf.ts`, `resourceFieldProblemOf`                                          |
| Exact counts from the engine                                                                        | `modules/graphql-router/src/indexProbe.ts`, `countMatching` and `countRecordsAndValues` |

Not in place: a listing, any comparison across catalogues, unmarked counts, and any rendering of a condition as text. `absentCategories` and `resources` are passed to the Bridge but never read by the adapter.

## Design

**One log line per catalogue and category, one per catalogue, and one summary line, written through the adapter's logger after every catalogue has been checked.** The lines go to the server's log alone. No endpoint, page or GraphQL field carries them, since they reveal classification rules and counts.

| Event                                  | Level                     | One per                                                        | Fields                                                                                                                                                                                                                                                          |
| -------------------------------------- | ------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `access_enforcement.category_listed`   | info                      | Catalogue and category, a resource's own category per resource | `catalogue`, `category`, `resourceId` for a resource's own category, `condition` (the SQON, in canonical form), `conditionText`, `matched`, `status` (`valid` or `refused`), `differsFrom` (the catalogues where the same category's condition differs in text) |
| `access_enforcement.catalogue_listed`  | info                      | Catalogue                                                      | `catalogue`, `categories`, `absentCategories`, `unmarkedByResource` (a map from each resource the catalogue holds to its unmarked count)                                                                                                                        |
| `access_enforcement.categories_listed` | info, or error on refusal | Startup                                                        | `result` (`pass` or `fail`), `catalogues`, `categories`, `differing` (categories whose condition differs in text between catalogues), `warnings`, `refusals`                                                                                                    |

- **`matched`** is the count step 3 already takes, kept instead of discarded. A record matching several categories is counted under each, by design, so the counts of one catalogue can sum past its record count.
- **Unmarked** is a record of resource R matching no global condition of its catalogue and none of R's own. It is a count, never an error: unmarked records are part of the design, and a count the steward did not expect is how a controlled record that its condition misses shows up. Resources without their own categories are counted together, in one composite aggregation on the resource field filtered by the negation of every global condition. A resource with its own categories gets one count, under the negation of the global conditions and its own. Unmarked is what the partitioning categories leave, so an overlay category, such as a principal-relative `own`, is left out of the negation once a registration holds one, per the decision "A category either partitions or overlays, and only the first decides what `unmarked` covers" (`.dev/design/decisions.md` in Usher's repository).
- **`condition`** is the SQON after `reduceSqon`, with keys and values in a stable order, so two conditions meaning the same filter print the same. **`conditionText`** renders it for a person, such as `sample_type in [clinical] and collection_date between [2020-01-01, 2023-12-31]`.
- **A refused condition is still listed**, with `status: refused` and no count, so the operator sees it beside the catalogue's other categories.
- **A count from 1 to 4 is written as `<5`**, in `matched` and in `unmarkedByResource` alike, and 0 as 0. A count of records in a sensitive category is a disclosure (`.dev/design/admin-model.md` § Not visible, in Usher's repository), and a log line travels as far as the deployment's log collection does. Exact counts come only from the read-only command, run deliberately by a steward.

### Startup refusals

Startup is refused where it already is, and in one more case.

| Refuses when                                                            | Status                                      |
| ----------------------------------------------------------------------- | ------------------------------------------- |
| A field a condition reads is not keyword, date or numeric, or is nested | Built                                       |
| The engine refuses a compiled condition, date bounds included           | Built                                       |
| A record holds more than one value in the resource field                | Built; the reason gains how many records do |
| A global category is missing from a catalogue holding records           | New                                         |

**A global category is missing** when it is defined in one catalogue and neither defined nor declared absent in another catalogue holding records.

**A resource's own category missing from a catalogue is warned of, without refusing**, as `access_enforcement.resource_category_missing`, naming the catalogue, the resource and the category. It is missing when it is defined for resource R in one catalogue and not in another catalogue serving R, which is one whose `resources` lists R, or whose records hold R in the resource field. A registration can declare only global categories absent, so a refusal would force a condition matching nothing, while the Bridge already withholds R from that catalogue at request time.

The Bridge's rule, from the decision "A catalogue's category gap is found by the Bridge, from the categories each resource offers" (`.dev/design/decisions.md` in Usher's repository), already covers both kinds of category, at request time. A missing global denies the catalogue's whole result. A missing resource category withholds that resource from the catalogue. Either way, `category.unmapped` is logged. This check finds the same gap at startup, before a request is denied.

**A category whose condition differs in text between catalogues is marked, not warned of**: `differsFrom` on its `category_listed` line, at info, and counted in the summary's `differing`. A difference is expected where the catalogues' fields differ, as in iMicroSeq's clinical and environmental catalogues, so a warning would fire on every startup and stop being read. A warning is given only when a category's text changes against the previous listing, as part of the diff.

## Estimate

| Part                                                                                                                     | Days     |
| ------------------------------------------------------------------------------------------------------------------------ | -------- |
| Probe: a per-value count under a condition (composite aggregation, paged)                                                | 0.5      |
| Canonical form and `conditionText` rendering, with tests                                                                 | 0.75     |
| Listing lines: kept counts, unmarked counts, refused conditions listed                                                   | 1        |
| Cross-catalogue checks: missing globals refused, missing resource categories warned, differing text marked               | 1        |
| Resource-field refusal names how many records                                                                            | 0.25     |
| An integration suite against the engine, with two catalogues whose fields differ                                         | 0.75     |
| README § What startup checks and the events table                                                                        | 0.25     |
| **Before the cutover**                                                                                                   | **4.5**  |
| A read-only command printing the same listing without starting the server, reusing the catalogues' loading and the probe | 1.25     |
| A diff against the previous listing, kept in a file the command names, warning on a category whose text changed          | 1        |
| **Nice to have, not before the cutover**                                                                                 | **2.25** |

### Later: a study's categories across catalogues

Once one study can span sample types, a study held in two catalogues must carry the same categories in both. Today each study has one sample type, so each study sits in one catalogue and the check has nothing to compare. When it is needed: a composite aggregation per catalogue over the study identifier field and each category's condition, compared across catalogues, refusing or warning on a study whose categories differ. About 1.5 days, plus a registration setting naming the study identifier field where it is not the resource field.
