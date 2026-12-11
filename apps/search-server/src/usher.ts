import { AccessControlDeniedError } from '@overture-stack/arranger-graphql-router';
import { logEvent } from '@overture-stack/arranger-graphql-router/utils';
import { downloadProperties } from '@overture-stack/arranger-types/configs/constants';
import type { CatalogueIndex, UsherAccessControl } from '@overture-stack/arranger-usher-adapter';
import type { BridgeCore, KeyRegistration } from '@overture-stack/usher-bridge--express';
import type { RequestHandler } from 'express';

import type { CatalogueAccess } from '#configs/fromEnv/accessEnforcement.js';
import { readUsherBridgeEnv } from '#configs/fromEnv/usherBridgeEnv.js';
import type { CataloguesMap, UsherRegistrations, UsherSeam } from '#configs/types/index.js';

/** What the image holds once access enforcement is on: the adapter, the Bridge, and the Bridge's Express layer. */
export type ImageUsher = Readonly<{
	accessControl: UsherAccessControl;
	bridge: BridgeCore;
	layer: RequestHandler;
}>;

/** The Bridge built from the environment, writing its events and the adapter's to standard output as JSON lines. */
const usherFromEnvironment = async (): Promise<UsherSeam> => {
	const bridgeEnv = readUsherBridgeEnv();
	const [{ createBridgeCore }, { createBridgeLogger }] = await Promise.all([
		import('@overture-stack/usher-bridge--express'),
		import('@overture-stack/arranger-usher-adapter'),
	]);
	const logger = createBridgeLogger({ write: (line) => process.stdout.write(`${line}\n`) });

	return { bridge: createBridgeCore({ ...bridgeEnv, logger }), logger };
};

/**
 * Prepares the Usher adapter for the image, loading the Usher packages only now, so a deployment
 * without Usher's settings never loads them.
 *
 * @param catalogs the catalogues to enforce, each with an `auth.json` (see `catalogueAccessOf`).
 * @param seam a host's own Bridge and logger, used in place of the environment's.
 * @param usherRegistrations each catalogue's `auth.json`, by catalogue id.
 */
export const prepareUsher = async ({
	catalogs,
	seam,
	usherRegistrations,
}: {
	catalogs: CataloguesMap;
	seam?: UsherSeam;
	usherRegistrations: UsherRegistrations;
}): Promise<ImageUsher> => {
	const { bridge, logger } = seam ?? (await usherFromEnvironment());
	const [{ createUsherAccessControl }, { createUsherMiddleware }] = await Promise.all([
		import('@overture-stack/arranger-usher-adapter'),
		import('@overture-stack/usher-bridge--express'),
	]);
	// Each registration is read from its file unvalidated; the Bridge validates it when registering it.
	const catalogues = Object.fromEntries(
		Object.keys(catalogs).map((catalogueId) => [catalogueId, usherRegistrations[catalogueId] as KeyRegistration]),
	);

	return {
		accessControl: createUsherAccessControl({ bridge, catalogues, logger }),
		bridge,
		layer: createUsherMiddleware(bridge),
	};
};

/** The rows an enforced catalogue's export holds where the deployment sets no row limit. */
export const ENFORCED_DOWNLOAD_MAX_ROWS = 100;

/**
 * An enforced catalogue's downloads: its configured row limit, or 100 rows where the deployment sets none, as a
 * ceiling no request can lift, since a file is the read most easily taken further.
 */
const enforcedDownloads = (downloads: CataloguesMap[string]['downloads']) => ({
	...downloads,
	[downloadProperties.MAX_ROWS]: downloads?.[downloadProperties.MAX_ROWS] ?? ENFORCED_DOWNLOAD_MAX_ROWS,
	[downloadProperties.MAX_ROWS_IS_CEILING]: true,
});

/**
 * Each catalogue's configuration with the adapter's callbacks for it as its server-side filter and its artifact-create
 * filter, the adapter's answer to who made a request, which saved sets are scoped by, the adapter's provenance for it
 * as a function the router reads when a set is saved, and its row limit as a ceiling no request can lift. The adapter
 * is asked for no provenance until then, so a registration breaking a rule is refused at verification, not by building
 * the routers.
 *
 * @param catalogs the catalogues to enforce.
 * @param accessControl the adapter.
 */
export const withUsherFilters = (catalogs: CataloguesMap, accessControl: UsherAccessControl): CataloguesMap =>
	Object.fromEntries(
		Object.entries(catalogs).map(([catalogueId, configs]) => [
			catalogueId,
			{
				...configs,
				downloads: enforcedDownloads(configs.downloads),
				getArtifactCreateFilter: accessControl.artifactCreateFilterFor(catalogueId),
				getRequester: accessControl.requesterOf,
				getServerSideFilter: accessControl.filterFor(catalogueId),
				provenance: () => accessControl.provenanceFor(catalogueId),
			},
		]),
	);

/**
 * Each catalogue's configuration denying every read and every write, as Usher denies a principal holding no grants
 * (`no-access`), before any query reaches the engine: a catalogue with an `auth.json` serves only what Usher grants,
 * and with no access configured, nothing is granted.
 *
 * @param catalogs the unconfigured catalogues.
 */
export const withNoAccess = (catalogs: CataloguesMap): CataloguesMap =>
	Object.fromEntries(
		Object.entries(catalogs).map(([catalogueId, configs]) => {
			const deny = (): never => {
				throw new AccessControlDeniedError({ catalogue: catalogueId, kind: 'no-access' });
			};

			return [
				catalogueId,
				{
					...configs,
					downloads: enforcedDownloads(configs.downloads),
					getArtifactCreateFilter: deny,
					getRequester: deny,
					getServerSideFilter: deny,
				},
			];
		}),
	);

/** The catalogues named, as `catalogs` holds them. */
export const cataloguesNamed = (catalogs: CataloguesMap, catalogueIds: readonly string[]): CataloguesMap =>
	Object.fromEntries(
		catalogueIds.flatMap((catalogueId) => (catalogs[catalogueId] ? [[catalogueId, catalogs[catalogueId]]] : [])),
	);

/**
 * Every catalogue as the image serves it: an enforced one through the adapter, an unconfigured one denying everything,
 * and an unenforced one as configured.
 *
 * @param catalogs every catalogue the image loaded.
 * @param access how each is served (see `catalogueAccessOf`).
 * @param usher the adapter, prepared when any catalogue is enforced.
 */
export const withCatalogueAccess = (
	catalogs: CataloguesMap,
	access: CatalogueAccess,
	usher: ImageUsher | undefined,
): CataloguesMap => ({
	...catalogs,
	...(usher ? withUsherFilters(cataloguesNamed(catalogs, access.enforced), usher.accessControl) : {}),
	...withNoAccess(cataloguesNamed(catalogs, access.unconfigured)),
});

/**
 * Stops the Bridge and waits until its work in flight has ended. A stop that fails is logged as
 * `access_enforcement.bridge_stop_failed` rather than thrown, so whatever led to the stop keeps its own outcome.
 *
 * @param bridge the image's Bridge.
 */
export const stopUsherBridge = async (bridge: Pick<BridgeCore, 'stop'>): Promise<void> => {
	await Promise.resolve()
		.then(() => bridge.stop())
		.catch((error: unknown) => {
			logEvent('error', 'access_enforcement.bridge_stop_failed', {
				message: error instanceof Error ? error.message : String(error),
			});
		});
};

/**
 * Verifies every loaded catalogue against its index, which registers every catalogue with the Bridge,
 * then starts the Bridge, before the image listens. A verification's refusal is logged as
 * `access_enforcement.startup_refused`. A Bridge failing to start is stopped, and the start's own error is
 * rejected with once the stop has settled, so none of the Bridge's work outlives the refused startup.
 *
 * @param indices each loaded catalogue's index mapping and probe, by catalogue id.
 * @param usher what `prepareUsher` returned.
 */
export const verifyAndStartUsher = async ({
	indices,
	usher,
}: {
	indices: Readonly<Record<string, CatalogueIndex>>;
	usher: ImageUsher;
}): Promise<void> => {
	try {
		await usher.accessControl.verify(indices);
	} catch (error) {
		logEvent('error', 'access_enforcement.startup_refused', {
			message: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}

	try {
		await usher.bridge.start();
	} catch (error) {
		await stopUsherBridge(usher.bridge);
		throw error;
	}
};
