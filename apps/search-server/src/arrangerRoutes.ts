import arrangerRouter, {
	type ArrangerBaseContext,
	classifyCatalogueFailureReason,
	type IndexProbe,
	planSetsIndexes,
	type SearchClient,
	type SetsIndexPeer,
	type SetsIndexResolution,
} from '@overture-stack/arranger-graphql-router';
import { logEvent, serializeError } from '@overture-stack/arranger-graphql-router/utils';
import type { ConfigsObject } from '@overture-stack/arranger-types/configs';
import { Router, type Router as ExpressRouter } from 'express';

import { type CatalogueStatusDetail, catalogueStatuses as CATALOGUE_STATUS } from '#availability/index.js';
import findCatalogueByIdentifier from '#catalogues/findCatalogueByIdentifier.js';
import { maxConcurrentSearchesOf } from '#configs/setsConcurrency.js';
import type { CataloguesMap } from '#configs/types/index.js';

/**
 * The failure behind a catalogue's rejection: an error's cause when that cause is itself an error, as when the GraphQL
 * router wraps a construction failure, and the rejection as it is otherwise.
 */
const originalFailureOf = (reason: unknown): unknown =>
	reason instanceof Error && reason.cause instanceof Error ? reason.cause : reason;

/**
 * Called with each catalogue's index mapping, as its GraphQL router fetched it, and the probe its router
 * built for the questions about the index the mapping cannot answer.
 */
export type CatalogueMappingHook = (
	catalogueId: string,
	mappingFromIndex: Record<string, unknown>,
	indexProbe: IndexProbe,
) => Promise<void> | void;

/** A catalogue's sets index as the planning of every catalogue's sets settles it, before its router is built. */
type PlannedSets = Readonly<{ peers: SetsIndexPeer[]; resolution?: SetsIndexResolution }>;

export const buildCatalogueRouter = async ({
	arrangerRouterFn = arrangerRouter,
	catalogueConfigs,
	catalogueId,
	enableDebug,
	esClient,
	onIndexMapping,
	setsIndexPeers,
	setsIndexResolution,
}: {
	/** The GraphQL router builder, injectable so a test can observe the options a catalogue's router is built with. */
	arrangerRouterFn?: typeof arrangerRouter;
	catalogueConfigs: CataloguesMap[string];
	catalogueId: string;
	enableDebug: boolean;
	esClient?: SearchClient;
	onIndexMapping?: CatalogueMappingHook;
	/** The catalogues that may hold saved sets in this one's sets index, as the planning of sets indexes groups them. */
	setsIndexPeers?: readonly SetsIndexPeer[];
	/** This catalogue's sets index as the planning of sets indexes resolved it. */
	setsIndexResolution?: SetsIndexResolution;
}): Promise<ExpressRouter> => {
	const { getArtifactCreateFilter, getRequester, getServerSideFilter, provenance, ...configs } = catalogueConfigs;
	return arrangerRouterFn({
		catalogueId,
		configs: { enableDebug, ...configs },
		esClient,
		getArtifactCreateFilter,
		getRequester,
		getServerSideFilter,
		maxConcurrentSearches: maxConcurrentSearchesOf(catalogueId, catalogueConfigs),
		provenance,
		setsIndexPeers,
		setsIndexResolution,
		...(onIndexMapping && {
			onIndexMapping: (mappingFromIndex: Record<string, unknown>, indexProbe: IndexProbe) =>
				onIndexMapping(catalogueId, mappingFromIndex, indexProbe),
		}),
	});
};

/** A catalogue that failed to build still gets a router, so requests get a clear status instead of a generic 404 or a crashed server. */
const buildFailedCatalogueRouter = ({
	catalogueConfigs,
	catalogueId,
	statusDetail,
}: {
	catalogueConfigs: CataloguesMap[string];
	catalogueId: string;
	statusDetail: Extract<CatalogueStatusDetail, { status: typeof CATALOGUE_STATUS.FAILED }>;
}): ExpressRouter => {
	const router = Router();
	const typedConfigs = catalogueConfigs as Partial<ConfigsObject<ArrangerBaseContext>>;
	const metadataBody = {
		catalogueId,
		...(typedConfigs.description ? { description: typedConfigs.description } : {}),
		documentType: typedConfigs.documentType || '',
		error: statusDetail.error,
		status: statusDetail.status,
	};

	router.get('/introspection', (_req, res) => res.json(metadataBody));
	router.use((_req, res) => res.status(404).json({ ...metadataBody, details: `/introspection/${catalogueId}` }));

	return router;
};

/**
 * Plans every catalogue's sets index before any router is built, so each router is given its resolution and the
 * catalogues that may share its index. Catalogues read with different search clients are planned apart, each group with
 * its own client, since a sets index is never shared across them. A catalogue with no search client is not planned, and
 * its router resolves its own.
 * A catalogue whose data index did not load keeps saved sets off, so its router makes no sets check, create or
 * mapping update, even if the data index loads on its own read.
 */
const planSets = async ({
	catalogs,
	enableDebug,
	getSearchClientByCatalogue,
}: {
	catalogs: CataloguesMap;
	enableDebug: boolean;
	getSearchClientByCatalogue: (catalogueId: string) => SearchClient | undefined;
}): Promise<Record<string, PlannedSets & { loaded: boolean }>> => {
	const groups = Object.keys(catalogs).reduce((grouped, catalogueId) => {
		const esClient = getSearchClientByCatalogue(catalogueId);

		return esClient ? new Map([...grouped, [esClient, [...(grouped.get(esClient) ?? []), catalogueId]]]) : grouped;
	}, new Map<SearchClient, string[]>());

	const plans = await Promise.all(
		[...groups].map(([esClient, catalogueIds]) =>
			planSetsIndexes({
				catalogues: catalogueIds.map((catalogueId) => {
					const { getArtifactCreateFilter, getRequester, getServerSideFilter, ...configs } = catalogs[
						catalogueId
					] as CataloguesMap[string];

					return { catalogueId, configs, owned: getRequester !== undefined };
				}),
				enableDebug,
				esClient,
			}),
		),
	);

	return Object.assign({}, ...plans);
};

export default async ({
	buildCatalogueRouterFn = buildCatalogueRouter,
	catalogs,
	enableDebug,
	esClient,
	getSearchClientByCatalogue = () => esClient,
	onIndexMapping,
}: {
	buildCatalogueRouterFn?: typeof buildCatalogueRouter;
	catalogs: CataloguesMap;
	enableDebug: boolean;
	esClient?: SearchClient;
	/**
	 * Gets the search client a catalogue is read with, `esClient` for every one by default. A catalogue given none builds
	 * its own from its configuration.
	 */
	getSearchClientByCatalogue?: (catalogueId: string) => SearchClient | undefined;
	/** Called with each catalogue's index mapping and probe once its router fetched it; never for one failing first. */
	onIndexMapping?: CatalogueMappingHook;
}): Promise<{
	catalogueRouters: Record<string, ExpressRouter>;
	catalogueStatuses: Record<string, CatalogueStatusDetail>;
	router: Router;
}> => {
	const catalogueEntries = Object.entries(catalogs);
	const catalogueCount = catalogueEntries.length;

	if (catalogueCount === 0) {
		throw new Error('No catalogues configured');
	}

	const plan = await planSets({ catalogs, enableDebug, getSearchClientByCatalogue });

	const settledResults = await Promise.allSettled(
		catalogueEntries.map(([catalogueId, catalogueConfigs]) => {
			const planned = plan[catalogueId];

			return buildCatalogueRouterFn({
				catalogueConfigs:
					planned && !planned.loaded ? { ...catalogueConfigs, enableSets: false } : catalogueConfigs,
				catalogueId,
				enableDebug,
				esClient: getSearchClientByCatalogue(catalogueId),
				onIndexMapping,
				setsIndexPeers: planned?.peers,
				setsIndexResolution: planned?.resolution,
			});
		}),
	);

	const catalogueResults = settledResults.map((result, index) => {
		const [catalogueId, catalogueConfigs] = catalogueEntries[index] as [string, CataloguesMap[string]];

		if (result.status === 'fulfilled') {
			const statusDetail: CatalogueStatusDetail = { status: CATALOGUE_STATUS.AVAILABLE };
			return { catalogueId, catalogueRouter: result.value, statusDetail };
		}

		const error = classifyCatalogueFailureReason(result.reason);
		const statusDetail: CatalogueStatusDetail = { status: CATALOGUE_STATUS.FAILED, error };

		logEvent('error', 'catalogue.load_failed', {
			catalogue: catalogueId,
			code: error.code,
			error: enableDebug ? serializeError(originalFailureOf(result.reason), { stack: true }) : undefined,
			message: error.message,
		});

		return {
			catalogueId,
			catalogueRouter: buildFailedCatalogueRouter({ catalogueConfigs, catalogueId, statusDetail }),
			statusDetail,
		};
	});

	const catalogueRouters = Object.fromEntries(
		catalogueResults.map(({ catalogueId, catalogueRouter }) => [catalogueId, catalogueRouter]),
	);
	const catalogueStatuses = Object.fromEntries(
		catalogueResults.map(({ catalogueId, statusDetail }) => [catalogueId, statusDetail]),
	);

	const router = Router();
	const [singleResult] = catalogueResults;

	if (catalogueCount === 1 && singleResult) {
		router.use(singleResult.catalogueRouter);
	} else {
		for (const { catalogueId, catalogueRouter, statusDetail } of catalogueResults) {
			router.use(`/${catalogueId}`, catalogueRouter);
			console.log(`  - Catalogue mounted at /${catalogueId} (${statusDetail.status})`);
		}

		router.use('/:catalogueIdentifier', (req, res, next) => {
			const match = findCatalogueByIdentifier({
				catalogs,
				identifier: req.params.catalogueIdentifier,
			});

			if (match.outcome === 'ambiguous') {
				return res.status(409).json({
					documentType: req.params.catalogueIdentifier,
					error: {
						code: 'ambiguous_document_type',
						message: `documentType "${req.params.catalogueIdentifier}" matches multiple catalogues; use the catalogue id instead.`,
					},
					matchingCatalogueIds: match.matchingCatalogueIds,
				});
			}

			const catalogueRouter = match.outcome === 'matched' ? catalogueRouters[match.catalogueId] : undefined;
			if (!catalogueRouter) {
				return next();
			}

			return catalogueRouter(req, res, next);
		});
	}

	return { catalogueRouters, catalogueStatuses, router };
};
