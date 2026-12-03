/**
 * The key, in the `_meta` of an index's mapping, holding its `usher` value: whether the index's content needs Usher's
 * enforcement. `_meta` changes in place, with no reindex.
 */
export const USHER_MARKER_KEY = 'usher';

/** The `usher` values an index may declare: its content needs Usher's enforcement, or it needs none. */
export const USHER_MARKER_VALUES = ['protected', 'unprotected'] as const;

/** An index's `usher` value, or `unset` where its mapping's `_meta` holds no `usher` key. */
export type UsherMarker = (typeof USHER_MARKER_VALUES)[number] | 'unset';

/** A catalogue's `usher` value as its indices declare it, `invalid` where they declare none it can be served by. */
export type UsherMarkerOutcome = UsherMarker | 'invalid';

/** What a catalogue's indices declare: the `usher` value they share, or why they declare none it can be served by. */
export type UsherMarkerReading =
	| Readonly<{ indexNames: readonly string[]; kind: 'invalid'; reason: string }>
	| Readonly<{ indexNames: readonly string[]; kind: 'read'; marker: UsherMarker }>;

type IndexMarker = Readonly<{ kind: 'invalid'; reason: string }> | Readonly<{ kind: 'read'; marker: UsherMarker }>;

const isMarkerValue = (value: unknown): value is (typeof USHER_MARKER_VALUES)[number] =>
	USHER_MARKER_VALUES.some((markerValue) => markerValue === value);

const ACCEPTED_VALUES = USHER_MARKER_VALUES.map((value) => `"${value}"`).join(' or ');

const indexMarkerOf = (indexName: string, meta: unknown): IndexMarker => {
	const fields = typeof meta === 'object' && meta !== null && !Array.isArray(meta) ? Object.entries(meta) : [];
	const caseVariantKeys = fields
		.map(([key]) => key)
		.filter((key) => key !== USHER_MARKER_KEY && key.toLowerCase() === USHER_MARKER_KEY);

	if (caseVariantKeys.length > 0) {
		return {
			kind: 'invalid',
			reason: `index "${indexName}" holds the _meta key ${caseVariantKeys.map((key) => `"${key}"`).join(', ')}, which is not "${USHER_MARKER_KEY}": the key is lower case`,
		};
	}

	const markerField = fields.find(([key]) => key === USHER_MARKER_KEY);

	if (markerField) {
		const [, value] = markerField;

		return isMarkerValue(value)
			? { kind: 'read', marker: value }
			: {
					kind: 'invalid',
					reason: `index "${indexName}" declares "${USHER_MARKER_KEY}": ${String(JSON.stringify(value))}, and the accepted values are ${ACCEPTED_VALUES}`,
				};
	}

	return { kind: 'read', marker: 'unset' };
};

/**
 * Reads a catalogue's `usher` value from the `_meta` of every index its configured index or alias covers. Values match
 * exactly, case included. The indices must agree, an unset one included, so one value describes all the catalogue
 * serves.
 *
 * @param metaByIndex each covered index's `_meta`, keyed by its name, as `IndexProbe.readMappingMeta` reads it.
 * @returns the value they share, or why they declare none the catalogue can be served by, naming each index at fault.
 */
export const usherMarkerOf = (metaByIndex: Readonly<Record<string, unknown>>): UsherMarkerReading => {
	const indexNames = Object.keys(metaByIndex).sort();
	const indexMarkers = indexNames.map((indexName) => ({
		indexName,
		...indexMarkerOf(indexName, metaByIndex[indexName]),
	}));
	const reasons = indexMarkers.flatMap((indexMarker) => (indexMarker.kind === 'invalid' ? [indexMarker.reason] : []));

	if (indexNames.length === 0) {
		return {
			indexNames,
			kind: 'invalid',
			reason: 'its configured index covers no index whose mapping could be read',
		};
	}

	if (reasons.length > 0) {
		return { indexNames, kind: 'invalid', reason: reasons.join('; ') };
	}

	const markers = [
		...new Set(indexMarkers.map((indexMarker) => (indexMarker.kind === 'read' ? indexMarker.marker : 'unset'))),
	];
	const [marker] = markers;

	if (markers.length === 1 && marker) {
		return { indexNames, kind: 'read', marker };
	}

	return {
		indexNames,
		kind: 'invalid',
		reason: `the indices its configured index covers declare different "${USHER_MARKER_KEY}" values: ${indexMarkers
			.map((indexMarker) =>
				indexMarker.kind === 'read' && indexMarker.marker !== 'unset'
					? `"${indexMarker.indexName}" is "${indexMarker.marker}"`
					: `"${indexMarker.indexName}" is unset`,
			)
			.join(', ')}, and every index behind one name must declare the same value`,
	};
};

/** How a catalogue is served, as the `usher` value's rules read it. */
export type MarkedCatalogueAccess = 'enforced' | 'unconfigured' | 'unenforced';

/** A rule a catalogue breaks given its `usher` value, as `access_enforcement.catalogue_refused` names it. */
export type UsherMarkerRule =
	| 'marked_protected_readable_with_es_user'
	| 'marked_protected_unconfirmed'
	| 'marked_protected_without_auth_json'
	| 'marked_protected_without_protected_account'
	| 'marked_unprotected_with_auth_json'
	| 'usher_marker_invalid';

/** What a catalogue's `usher` value asks of it: to be served, to have its indices' protection confirmed, or to fail. */
export type UsherMarkerVerdict =
	| Readonly<{ kind: 'confirmProtection' }>
	| Readonly<{ kind: 'refuse'; reason: string; rule: UsherMarkerRule }>
	| Readonly<{ kind: 'serve' }>;

/**
 * Decides what a catalogue's `usher` value asks of it, given how it is configured. A `protected` catalogue must be
 * enforced with the protected search account, and then have its indices refused to ES_USER; one with an `auth.json`
 * and no Usher settings serves nothing anyway. An `unprotected` catalogue must have no `auth.json`. An unset value asks
 * nothing.
 *
 * @param details how the catalogue is served, its id, its `usher` value, and whether the protected account is set.
 */
export const usherMarkerVerdictOf = ({
	access,
	catalogueId,
	marker,
	protectedAccountSet,
}: {
	access: MarkedCatalogueAccess;
	catalogueId: string;
	marker: UsherMarker;
	protectedAccountSet: boolean;
}): UsherMarkerVerdict => {
	if (marker === 'protected') {
		if (access === 'unenforced') {
			return {
				kind: 'refuse',
				reason: `Catalogue "${catalogueId}"'s index declares "${USHER_MARKER_KEY}": "protected", and the catalogue has no auth.json, so its access would not be enforced. Add an auth.json beside its base.json, or set its index's "${USHER_MARKER_KEY}" to "unprotected" if its content needs no enforcement.`,
				rule: 'marked_protected_without_auth_json',
			};
		}

		if (access === 'enforced' && protectedAccountSet) {
			return { kind: 'confirmProtection' };
		}

		if (access === 'enforced') {
			return {
				kind: 'refuse',
				reason: `Catalogue "${catalogueId}"'s index declares "${USHER_MARKER_KEY}": "protected", and SEARCH_ENGINE_PROTECTED_USER and SEARCH_ENGINE_PROTECTED_PASSWORD are unset, so the catalogue would be read with ES_USER. Set both, naming an account whose role alone reaches the catalogue's index and its saved-sets index.`,
				rule: 'marked_protected_without_protected_account',
			};
		}

		return { kind: 'serve' };
	}

	if (marker === 'unprotected' && access !== 'unenforced') {
		return {
			kind: 'refuse',
			reason: `Catalogue "${catalogueId}"'s index declares "${USHER_MARKER_KEY}": "unprotected", and the catalogue has an auth.json, so the two disagree on whether its access is enforced. Remove the auth.json to serve it unenforced, or set its index's "${USHER_MARKER_KEY}" to "protected".`,
			rule: 'marked_unprotected_with_auth_json',
		};
	}

	return { kind: 'serve' };
};
