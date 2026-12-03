import { logEvent } from '@overture-stack/arranger-graphql-router/utils';
import { configRootProperties } from '@overture-stack/arranger-types/configs/constants';

import type { CataloguesMap, ExternalConfigs, UsherRegistrations } from '#configs/types/index.js';
import { USHER_MARKER_KEY, type UsherMarkerOutcome } from '#usherMarker.js';

/**
 * The variables that once decided whether access is enforced. A catalogue's `auth.json` decides it now, so either one
 * set, to anything, empty included, refuses startup rather than being read as what it once meant.
 */
export const RETIRED_ACCESS_ENFORCEMENT_VARIABLES = ['ENABLE_ACCESS_CONTROL', 'ENABLE_ACCESS_ENFORCEMENT'] as const;

/** The file holding a catalogue's registration with Usher's Bridge, beside its `base.json`. */
const REGISTRATION_FILE = 'auth.json';

/**
 * The key, in a catalogue's `base.json`, declaring how its access is served. Its one accepted value,
 * `ACCESS_UNENFORCED`, lets a catalogue without an `auth.json` be served unenforced beside Usher's settings.
 */
export const ACCESS_KEY = 'access';

/** The value of `ACCESS_KEY` declaring a catalogue unenforced. */
export const ACCESS_UNENFORCED = 'unenforced';

/** How a catalogue's configuration reaches the image: from a configs folder, or from the environment alone. */
export type CatalogueSource = 'environment' | 'folder';

/**
 * How each catalogue is served, decided at startup from whether it has an `auth.json` and whether Usher's settings
 * are present. A catalogue with an `auth.json` is never served unenforced: with Usher's settings it is `enforced`,
 * through the Usher adapter; without them its access is `unconfigured`, and it serves nothing, since no access can be
 * granted. A catalogue without one is `unenforced`, served as it would be with no Usher at all.
 */
export type CatalogueAccess = Readonly<{
	/** Served through the Usher adapter. */
	enforced: readonly string[];
	/** Holding an `auth.json` with no access configured, so serving nothing. */
	unconfigured: readonly string[];
	/**
	 * Among the unenforced, those beside Usher's settings declaring nothing in their `base.json`, served only where
	 * their index's `usher` value is `unprotected` (see `refuseUndeclaredCatalogues`).
	 */
	undeclared: readonly string[];
	/** Holding no `auth.json`, so served as without Usher. */
	unenforced: readonly string[];
}>;

const quotedList = (values: readonly string[]): string => values.map((value) => `"${value}"`).join(', ');

/**
 * Logs `reason` as one line under `access_enforcement.startup_refused`, and returns the error refusing startup.
 *
 * @param reason fixed text naming what is wrong, never a value it found.
 */
export const startupRefusal = (reason: string): Error => {
	logEvent('error', 'access_enforcement.startup_refused', { message: reason });
	return new Error(reason);
};

/**
 * The refusal of catalogues served beside Usher's settings without anything declaring how their access is served.
 *
 * @param undeclared the catalogues declaring nothing.
 * @param catalogueSource where the catalogues were configured.
 */
const undeclaredRefusal = (undeclared: readonly string[], catalogueSource: CatalogueSource): Error =>
	startupRefusal(
		catalogueSource === 'environment'
			? `Usher's settings are present, and the catalogue is configured from the environment alone, which can hold neither an ${REGISTRATION_FILE} nor a declaration of how its access is served, and its index does not declare "${USHER_MARKER_KEY}": "unprotected" in its mapping's _meta. Configure it from a configs folder, with an ${REGISTRATION_FILE} beside its base.json to enforce its access, or "${ACCESS_KEY}": "${ACCESS_UNENFORCED}" in its base.json to serve it unenforced, or set "_meta": { "${USHER_MARKER_KEY}": "unprotected" } in its index's mapping.`
			: `Usher's settings are present, and catalogue ${quotedList(undeclared)} has no ${REGISTRATION_FILE}, does not declare itself unenforced, and its index does not declare "${USHER_MARKER_KEY}": "unprotected" in its mapping's _meta. Add an ${REGISTRATION_FILE} beside its base.json to enforce its access, or set "${ACCESS_KEY}": "${ACCESS_UNENFORCED}" in its base.json, or "_meta": { "${USHER_MARKER_KEY}": "unprotected" } in its index's mapping, to serve it unenforced.`,
	);

/**
 * Refuses startup when a catalogue served beside Usher's settings declares nothing about its access and its index's
 * `usher` value does not make up for it: only `unprotected` does. A catalogue whose `usher` value is `protected` or
 * invalid has already failed on that value alone, so it is not refused here; one whose value is unset, or was never
 * read, is.
 *
 * @param details where the catalogues were configured, each one's `usher` value as read, and the undeclared ones.
 * @throws {Error} logged as `access_enforcement.startup_refused`, naming each such catalogue.
 */
export const refuseUndeclaredCatalogues = ({
	catalogueSource = 'folder',
	markers,
	undeclared,
}: {
	catalogueSource?: CatalogueSource;
	markers: Readonly<Record<string, UsherMarkerOutcome>>;
	undeclared: readonly string[];
}): void => {
	const unresolved = undeclared.filter((catalogueId) => [undefined, 'unset'].includes(markers[catalogueId]));

	if (unresolved.length > 0) {
		throw undeclaredRefusal(unresolved, catalogueSource);
	}
};

/**
 * Refuses startup when a variable that once decided access enforcement is still set, since what it meant then is no
 * longer what the server would do: a deployment setting it false beside an `auth.json` would otherwise be enforced
 * without anyone having asked for it.
 *
 * @param setVariables the retired variables the environment sets, empty included.
 * @throws {Error} logged as `access_enforcement.startup_refused`, when any is set.
 */
export const refuseRetiredAccessVariables = (setVariables: readonly string[]): void => {
	if (setVariables.length > 0) {
		const single = setVariables.length === 1;

		throw startupRefusal(
			`${setVariables.join(' and ')} ${single ? 'is' : 'are'} set, but whether access is enforced is no longer a setting: a catalogue with an ${REGISTRATION_FILE} is always enforced, and Usher's settings only make access possible. The server will not guess what the variable meant. Remove ${single ? 'it' : 'them'}.`,
		);
	}
};

/**
 * Decides how each catalogue is served, or refuses startup where that cannot be done safely.
 *
 * - A catalogue's `access` key, when set, must be `unenforced`, and a catalogue with an `auth.json` may not set it.
 * - With Usher's settings present, a catalogue without an `auth.json` that does not declare itself unenforced is listed
 *   as `undeclared`, to be served only where its index's `usher` value is `unprotected`. Without them, the declaration
 *   is accepted and changes nothing.
 * - A catalogue with an `auth.json` never takes the host's own `filters` or `getRequester`, which are refused while
 *   any catalogue has one, and never configures network search, which access enforcement does not serve yet.
 *
 * Each refusal is logged as `access_enforcement.startup_refused`.
 *
 * @param details every loaded catalogue, each one's `auth.json`, whether Usher's settings are present, and the host's
 *   own `filters` and `getRequester`.
 * @throws {Error} on any of the refusals above.
 */
export const catalogueAccessOf = ({
	catalogs,
	filters,
	getRequester,
	usherConfigured,
	usherRegistrations,
}: {
	catalogs: CataloguesMap;
	filters: ExternalConfigs['filters'];
	getRequester: ExternalConfigs['getRequester'];
	usherConfigured: boolean;
	usherRegistrations: UsherRegistrations;
}): CatalogueAccess => {
	const catalogueIds = Object.keys(catalogs);
	const registered = catalogueIds.filter((catalogueId) => Object.hasOwn(usherRegistrations, catalogueId));
	const unregistered = catalogueIds.filter((catalogueId) => !registered.includes(catalogueId));
	const declarationOf = (catalogueId: string): unknown =>
		(catalogs[catalogueId] as Record<string, unknown> | undefined)?.[ACCESS_KEY];
	const misdeclared = catalogueIds.filter((catalogueId) => {
		const declaration = declarationOf(catalogueId);
		return declaration !== undefined && declaration !== ACCESS_UNENFORCED;
	});
	const declaredUnenforced = catalogueIds.filter((catalogueId) => declarationOf(catalogueId) === ACCESS_UNENFORCED);

	if (misdeclared.length > 0) {
		throw startupRefusal(
			`Catalogue ${quotedList(misdeclared)} sets "${ACCESS_KEY}" to a value it does not accept. The one accepted value is "${ACCESS_UNENFORCED}", declaring the catalogue unenforced; leave the key out otherwise.`,
		);
	}

	const contradictory = registered.filter((catalogueId) => declaredUnenforced.includes(catalogueId));

	if (contradictory.length > 0) {
		throw startupRefusal(
			`Catalogue ${quotedList(contradictory)} has an ${REGISTRATION_FILE}, so its access is enforced, and its base.json also declares it unenforced with "${ACCESS_KEY}": "${ACCESS_UNENFORCED}". Remove the ${REGISTRATION_FILE} to serve it unenforced, or the declaration to enforce its access.`,
		);
	}

	const undeclared = unregistered.filter((catalogueId) => !declaredUnenforced.includes(catalogueId));

	if (registered.length > 0 && filters !== undefined) {
		throw startupRefusal(
			`The code starting this server passes it a \`filters\` function, but catalogue ${quotedList(registered)} has an ${REGISTRATION_FILE}, and Arranger cannot yet apply both to the same catalogue. Remove \`filters\` from that code, or remove the ${REGISTRATION_FILE} of each catalogue that function should serve.`,
		);
	}

	if (registered.length > 0 && getRequester !== undefined) {
		throw startupRefusal(
			`The code starting this server passes it a \`getRequester\` function, but catalogue ${quotedList(registered)} has an ${REGISTRATION_FILE}, and with Usher's access enforcement, who made a request comes from Usher alone. Remove \`getRequester\` from that code, or remove the ${REGISTRATION_FILE} of each catalogue that function should serve.`,
		);
	}

	const configuringNetwork = registered.filter(
		(catalogueId) => catalogs[catalogueId]?.[configRootProperties.NETWORK_AGGREGATION] !== undefined,
	);

	if (configuringNetwork.length > 0) {
		throw startupRefusal(
			`Catalogue ${quotedList(configuringNetwork)} has an ${REGISTRATION_FILE} and configures network search, which access enforcement does not serve yet. Remove its network configuration to start with access enforcement.`,
		);
	}

	return usherConfigured
		? { enforced: registered, unconfigured: [], undeclared, unenforced: unregistered }
		: { enforced: [], unconfigured: registered, undeclared: [], unenforced: unregistered };
};

/**
 * Logs how each catalogue is served, as one `access_enforcement.catalogues` line, and warns of each unconfigured
 * catalogue under `access_enforcement.catalogue_unconfigured`, since it serves nothing until access is configured.
 *
 * @param access what `catalogueAccessOf` decided.
 */
export const logCatalogueAccess = ({ enforced, unconfigured, unenforced }: CatalogueAccess): void => {
	logEvent('info', 'access_enforcement.catalogues', {
		enforced: [...enforced],
		message: `access enforcement: ${enforced.length} enforced, ${unconfigured.length} unconfigured, ${unenforced.length} unenforced`,
		unconfigured: [...unconfigured],
		unenforced: [...unenforced],
	});

	unconfigured.forEach((catalogueId) => {
		logEvent('warn', 'access_enforcement.catalogue_unconfigured', {
			catalogue: catalogueId,
			message: `Catalogue "${catalogueId}" has an ${REGISTRATION_FILE} and no access is configured, since Usher's settings are absent, so its access is unconfigured: it serves nothing to anyone.`,
		});
	});
};
