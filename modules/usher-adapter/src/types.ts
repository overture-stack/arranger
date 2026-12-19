import type { IndexProbe, RequesterAnswer } from '@overture-stack/arranger-graphql-router';
import type { SqonNode } from '@overture-stack/sqon';
import type { BridgeCore, BridgeLogger, KeyRegistration } from '@overture-stack/usher-bridge--express';

/** One catalogue's index: its mapping, and the probe that asks the engine what the mapping cannot answer. */
export type CatalogueIndex = Readonly<{ mapping: Readonly<Record<string, unknown>>; probe: IndexProbe }>;

/**
 * One category a saved set's provenance is read under: its test, which a record meets when it carries the category,
 * and its full scoped name. A resource's own category names that resource in `resourceId`; a global one has none.
 */
export type ProvenanceCategory = Readonly<{ filter: SqonNode; name: string; resourceId?: string }>;

/**
 * What a saved set records about its records' resources, for one record-key catalogue: each category's test, the
 * field holding a record's resource, what the tests mean, and the category recorded for a record matching none of the
 * categories that apply to it.
 */
export type CatalogueProvenance = Readonly<{
	categories: readonly ProvenanceCategory[];
	fieldName: string;
	/**
	 * What each category's test means: usher-types' `CATEGORY_TEST_SEMANTICS`, for the tests its `categoryTest` builds.
	 * The GraphQL router stores it beside each saved set's provenance, and a reader of that provenance treats a set
	 * whose stored value is missing or different as unknown, refusing it without evaluating what is stored.
	 */
	testSemantics: string;
	unmatched: string;
}>;

/** Receives each log line: one JSON object, holding no line break of its own. */
export type LineWriter = (line: string) => void;

/** Access enforcement over a set of catalogues: a filter callback for each, and the one verification of them all. */
export type UsherAccessControl = Readonly<{
	/**
	 * The filter callback for the records `catalogueId` lets a requester create an artifact (a saved set) from. It is
	 * read from the same request access as `filterFor`, and serves nothing until `verify` has checked that catalogue.
	 * A deny is thrown as a `no-artifact-create` denial when the grants do not cover a record, or as misconfigured
	 * for a result missing from the request.
	 *
	 * @throws {Error} naming the catalogue, when no registration is configured for it.
	 */
	artifactCreateFilterFor: (catalogueId: string) => UsherFilterCallback;

	/**
	 * The filter callback for `catalogueId`, which serves nothing until `verify` has checked that
	 * catalogue and registered it.
	 *
	 * @throws {Error} naming the catalogue, when no registration is configured for it.
	 */
	filterFor: (catalogueId: string) => UsherFilterCallback;

	/**
	 * What a saved set records about its records under `catalogueId`, read from the registration, so it does not wait
	 * for `verify`. Undefined for a catalogue open by configuration.
	 *
	 * @throws {Error} naming the catalogue, when no registration is configured for it.
	 * @throws {UsherContractError} for a category whose condition the condition grammar refuses, or which reads the
	 *   resource field, naming the rule broken and never a value of the condition.
	 */
	provenanceFor: (catalogueId: string) => CatalogueProvenance | undefined;

	/** Who made a request, for the GraphQL router's `getRequester`, read from the principal the Bridge attached. */
	requesterOf: (context: unknown) => RequesterAnswer;

	/**
	 * Checks each loaded catalogue, then registers every configured catalogue with the Bridge in one
	 * call. Each catalogue is held, in order, to Usher's registration format, then to its index mapping,
	 * then to what its index holds, each step running only once the one before it passed: no record may
	 * hold several values in the resource field, and every category condition must be one the engine
	 * accepts. A condition matching no record is logged as a warning and passes. A configured catalogue
	 * missing from `indices` is registered and never verified, so its callback refuses every request.
	 * Verification runs once.
	 *
	 * @param indices each loaded catalogue's index, by catalogue key.
	 * @returns a promise rejecting with an `Error` that names every reason found across every catalogue,
	 *   each naming its catalogue and never a value, when any check refuses, when an index names a
	 *   catalogue with no registration, or when verification has already started; nothing is registered
	 *   then. It also rejects with the Bridge's own refusal of a registration, positioned under its catalogue.
	 */
	verify: (indices: Readonly<Record<string, CatalogueIndex>>) => Promise<void>;
}>;

/** The Bridge, each catalogue's registration by key, passed to the Bridge untouched, and the logger. */
export type UsherAccessControlOptions = Readonly<{
	bridge: Pick<BridgeCore, 'register'>;
	catalogues: Readonly<Record<string, KeyRegistration>>;
	logger: BridgeLogger;
}>;

/**
 * A catalogue's filter callback, given the request context and the read path. A read path it does not
 * know is served, except to a suspended principal. A deny is thrown as an `AccessControlDeniedError`, so
 * the catalogue's index is never searched for it.
 */
export type UsherFilterCallback = (context: unknown, details?: { readPath?: string }) => SqonNode;
