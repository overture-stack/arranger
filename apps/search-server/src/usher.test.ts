import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import type { CatalogueIndex, CatalogueProvenance, UsherAccessControl } from '@overture-stack/arranger-usher-adapter';
import type { BridgeCore } from '@overture-stack/usher-bridge--express';
import { Router } from 'express';

import { buildCatalogueRouter } from './arrangerRoutes.js';
import { eventNameOf } from './eventLines.fixture.js';
import {
	ENFORCED_DOWNLOAD_MAX_ROWS,
	type ImageUsher,
	stopUsherBridge,
	verifyAndStartUsher,
	withCatalogueAccess,
	withNoAccess,
	withUsherFilters,
} from './usher.js';

/** What a fake's calls did, in the order they happened. */
type Step = 'rejected' | 'started' | 'stopped' | 'verified';

/** A Bridge whose start and stop are given, recording each step it reaches into `steps`. */
const bridgeWith = ({
	start = async () => undefined,
	steps,
	stop = async () => undefined,
}: {
	start?: () => Promise<void>;
	steps: Step[];
	stop?: () => Promise<void>;
}): BridgeCore => ({
	applyNotice: () => undefined,
	mode: () => 'normal',
	refreshAnonymous: async () => true,
	register: () => undefined,
	report: () => undefined,
	reset: () => undefined,
	resolve: async () => ({ kind: 'unavailable' }),
	start: async () => {
		await start();
		steps.push('started');
	},
	stop: async () => {
		await stop();
		steps.push('stopped');
	},
});

/** The image's Usher over `bridge`, its adapter's verification given. */
const usherOver = (bridge: BridgeCore, verify: UsherAccessControl['verify']): ImageUsher => ({
	accessControl: {
		artifactCreateFilterFor: () => () => {
			throw new Error('No request reaches a filter in these tests.');
		},
		filterFor: () => () => {
			throw new Error('No request reaches a filter in these tests.');
		},
		provenanceFor: () => undefined,
		requesterOf: () => {
			throw new Error('No request reaches a filter in these tests.');
		},
		verify,
	},
	bridge,
	layer: (_request, _response, next) => next(),
});

/** Settles on the next turn of the event loop, so a stop waiting on it is still running when awaited. */
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const INDICES: Readonly<Record<string, CatalogueIndex>> = {
	'catalogue-k7': {
		mapping: { study_id: { type: 'keyword' } },
		probe: {
			countMatching: async () => 1,
			countRecordsAndValues: async () => ({ records: 0, values: 0 }),
			readMappingMeta: async () => ({ 'catalogue-k7': { usher: 'protected' } }),
			validate: async () => ({ valid: true }),
		},
	},
};

suite('verifying and starting Usher before the image listens', () => {
	test('verifies every catalogue with its index, then starts the bridge', async () => {
		// Given an adapter whose verification passes
		const steps: Step[] = [];
		const handed: unknown[] = [];
		const usher = usherOver(bridgeWith({ steps }), async (indices) => {
			handed.push(indices);
			steps.push('verified');
		});

		// When Usher is verified and started
		await verifyAndStartUsher({ indices: INDICES, usher });

		// Then the adapter was handed each catalogue's index, and the Bridge started after it verified them
		assert.deepEqual(handed, [INDICES]);
		assert.deepEqual(steps, ['verified', 'started']);
	});

	test("refuses startup with the verification's own refusal, logged as access_enforcement.startup_refused, and never starts the bridge", async (context) => {
		// Given an adapter refusing a catalogue
		const errors = context.mock.method(console, 'error', () => undefined);
		const steps: Step[] = [];
		const refusal = new Error('catalogue "catalogue-k7": refused');
		const usher = usherOver(bridgeWith({ steps }), async () => {
			throw refusal;
		});

		// When Usher is verified and started, Then it rejects with that refusal, logged, and the Bridge never started
		await assert.rejects(verifyAndStartUsher({ indices: INDICES, usher }), (error: unknown) => error === refusal);
		assert.deepEqual(
			errors.mock.calls.map(({ arguments: args }) => eventNameOf(args)),
			['access_enforcement.startup_refused'],
		);
		assert.deepEqual(steps, []);
	});

	test("stops a bridge that fails to start, and rejects with the start's own error only once the stop has settled", async () => {
		// Given a Bridge whose start fails, and whose stop settles a turn later
		const steps: Step[] = [];
		const startFailure = new Error('the bridge could not start');
		const usher = usherOver(
			bridgeWith({
				start: async () => {
					throw startFailure;
				},
				steps,
				stop: nextTurn,
			}),
			async () => undefined,
		);

		// When Usher is verified and started
		const outcome = verifyAndStartUsher({ indices: INDICES, usher }).finally(() => steps.push('rejected'));

		// Then it rejects with the start's own error, after the stop has settled
		await assert.rejects(outcome, (error: unknown) => error === startFailure);
		assert.deepEqual(steps, ['stopped', 'rejected']);
	});

	test("rejects with the start's own error when the stop also fails, logging the stop's failure", async (context) => {
		// Given a Bridge whose start and stop both fail
		const errors = context.mock.method(console, 'error', () => undefined);
		const startFailure = new Error('the bridge could not start');
		const usher = usherOver(
			bridgeWith({
				start: async () => {
					throw startFailure;
				},
				steps: [],
				stop: async () => {
					throw new Error('the bridge could not stop');
				},
			}),
			async () => undefined,
		);

		// When Usher is verified and started, Then the start's error is the one rejected with, and the stop's
		// failure is logged
		await assert.rejects(
			verifyAndStartUsher({ indices: INDICES, usher }),
			(error: unknown) => error === startFailure,
		);
		assert.deepEqual(
			errors.mock.calls.map(({ arguments: args }) => eventNameOf(args)),
			['access_enforcement.bridge_stop_failed'],
		);
	});
});

suite('stopping the bridge', () => {
	test('settles only once the bridge has stopped', async () => {
		// Given a Bridge whose stop settles a turn later
		const steps: Step[] = [];
		const bridge = bridgeWith({ steps, stop: nextTurn });

		// When it is stopped, Then the stop has settled by the time stopping resolves
		await stopUsherBridge(bridge);
		assert.deepEqual(steps, ['stopped']);
	});

	test('resolves when the bridge fails to stop, logging the failure', async (context) => {
		// Given a Bridge whose stop fails
		const errors = context.mock.method(console, 'error', () => undefined);
		const bridge = bridgeWith({
			steps: [],
			stop: async () => {
				throw new Error('the bridge could not stop');
			},
		});

		// When it is stopped, Then stopping resolves, and the failure is logged
		await stopUsherBridge(bridge);
		assert.deepEqual(
			errors.mock.calls.map(({ arguments: args }) => eventNameOf(args)),
			['access_enforcement.bridge_stop_failed'],
		);
	});
});

suite("each catalogue's access control under Usher", () => {
	test("gives each catalogue the adapter's filter callback for it, and the adapter's answer to who made a request", () => {
		// Given an adapter whose callbacks and requester answer are told apart by identity
		const callbacks = new Map<string, ReturnType<UsherAccessControl['filterFor']>>();
		const artifactCreateCallbacks = new Map<string, ReturnType<UsherAccessControl['artifactCreateFilterFor']>>();
		const requesterOf: UsherAccessControl['requesterOf'] = () => ({ id: 'subject-k7', kind: 'principal' });
		const accessControl: UsherAccessControl = {
			artifactCreateFilterFor: (catalogueId) => {
				const callback = (() => {
					throw new Error(`No request reaches ${catalogueId}'s artifact-create filter in this test.`);
				}) as ReturnType<UsherAccessControl['artifactCreateFilterFor']>;
				artifactCreateCallbacks.set(catalogueId, callback);
				return callback;
			},
			filterFor: (catalogueId) => {
				const callback = (() => {
					throw new Error(`No request reaches ${catalogueId}'s filter in this test.`);
				}) as ReturnType<UsherAccessControl['filterFor']>;
				callbacks.set(catalogueId, callback);
				return callback;
			},
			provenanceFor: () => undefined,
			requesterOf,
			verify: async () => undefined,
		};

		// When the image attaches it to two catalogues
		const catalogs = withUsherFilters(
			{ 'catalogue-k7': { esIndex: 'k7' }, 'catalogue-k8': { esIndex: 'k8' } },
			accessControl,
		);

		// Then each keeps its own configuration, with its own callback and the one requester answer
		assert.deepEqual(
			Object.entries(catalogs).map(([catalogueId, configs]) => [
				catalogueId,
				configs.esIndex,
				configs.getServerSideFilter === callbacks.get(catalogueId),
				configs.getRequester === requesterOf,
				configs.getArtifactCreateFilter === artifactCreateCallbacks.get(catalogueId),
			]),
			[
				['catalogue-k7', 'k7', true, true, true],
				['catalogue-k8', 'k8', true, true, true],
			],
		);
	});

	test("makes each catalogue's configured row limit a ceiling, keeping its other download settings, whatever its files say", () => {
		// Given two catalogues, one whose files allow custom row limits and say the limit is no ceiling
		const accessControl = {
			artifactCreateFilterFor: () =>
				(() => ({ content: [], op: 'and' })) as unknown as ReturnType<
					UsherAccessControl['artifactCreateFilterFor']
				>,
			filterFor: () =>
				(() => ({ content: [], op: 'and' })) as unknown as ReturnType<UsherAccessControl['filterFor']>,
			provenanceFor: () => undefined,
			requesterOf: () => ({ kind: 'anonymous' }),
			verify: async () => undefined,
		} as unknown as UsherAccessControl;

		// When the image attaches the adapter to them
		const catalogs = withUsherFilters(
			{
				'catalogue-k7': {
					downloads: { allowCustomMaxRows: true, maxRows: 50, maxRowsIsCeiling: false },
					esIndex: 'k7',
				},
				'catalogue-k8': { esIndex: 'k8' },
			},
			accessControl,
		);

		// Then both limits are ceilings, the first keeping the rest of its download settings, and the second, which
		// sets no limit, holding 100 rows
		assert.deepEqual(catalogs['catalogue-k7']?.downloads, {
			allowCustomMaxRows: true,
			maxRows: 50,
			maxRowsIsCeiling: true,
		});
		assert.deepEqual(catalogs['catalogue-k8']?.downloads, {
			maxRows: ENFORCED_DOWNLOAD_MAX_ROWS,
			maxRowsIsCeiling: true,
		});
	});

	test("gives each catalogue the adapter's provenance for it, as a function its router reads when a set is saved", async () => {
		// Given an adapter holding provenance for one catalogue and none for the other
		const provenance: CatalogueProvenance = {
			categories: [
				{
					filter: { content: { fieldName: 'study_id', value: ['STUDY-1'] }, op: 'in' },
					name: 'global.controlled',
				},
			],
			fieldName: 'organization',
			testSemantics: 'semantics-r7',
			unmatched: 'global.unmarked',
		};
		const unreached = (): never => {
			throw new Error('No request reaches a filter in this test.');
		};
		const accessControl: UsherAccessControl = {
			artifactCreateFilterFor: () => unreached,
			filterFor: () => unreached,
			provenanceFor: (catalogueId) => (catalogueId === 'catalogue-k7' ? provenance : undefined),
			requesterOf: unreached,
			verify: async () => undefined,
		};

		// When the image attaches it, and each catalogue's router is built from its configs
		const catalogs = withUsherFilters(
			{ 'catalogue-k7': { esIndex: 'k7' }, 'catalogue-k8': { esIndex: 'k8' } },
			accessControl,
		);
		const built = new Map<string, unknown>();
		await Promise.all(
			Object.entries(catalogs).map(([catalogueId, catalogueConfigs]) =>
				buildCatalogueRouter({
					arrangerRouterFn: async (options) => {
						built.set(catalogueId, options.provenance);
						return Router();
					},
					catalogueConfigs,
					catalogueId,
					enableDebug: false,
				}),
			),
		);

		// Then each router is built with a function giving its catalogue's provenance, which is the adapter's answer
		assert.equal(typeof built.get('catalogue-k7'), 'function');
		assert.deepEqual((built.get('catalogue-k7') as () => unknown)(), provenance);
		assert.equal((built.get('catalogue-k8') as () => unknown)(), undefined);
	});

	test('asks the adapter for no provenance while the routers are built, and only for a catalogue whose provenance is read', () => {
		// Given an adapter counting the catalogues it is asked provenance for
		const asked: string[] = [];
		const accessControl = {
			artifactCreateFilterFor: () => () => undefined,
			filterFor: () => () => undefined,
			provenanceFor: (catalogueId: string) => {
				asked.push(catalogueId);
				return undefined;
			},
			requesterOf: () => ({ kind: 'anonymous' }),
			verify: async () => undefined,
		} as unknown as UsherAccessControl;

		// When the image attaches it to two catalogues, which builds their routers
		const catalogs = withUsherFilters(
			{ 'catalogue-k7': { esIndex: 'k7' }, 'catalogue-k8': { esIndex: 'k8' } },
			accessControl,
		);

		// Then the adapter has been asked for no provenance
		assert.deepEqual(asked, []);

		// When a saved set reads the provenance of one catalogue
		catalogs['catalogue-k7']?.provenance?.();

		// Then the adapter was asked for that catalogue alone
		assert.deepEqual(asked, ['catalogue-k7']);
	});

	test('keeps an explicit row limit of 0, which exports every row', () => {
		const catalogs = withUsherFilters({ 'catalogue-k7': { downloads: { maxRows: 0 }, esIndex: 'k7' } }, {
			artifactCreateFilterFor: () => () => undefined,
			filterFor: () => () => undefined,
			provenanceFor: () => undefined,
			requesterOf: () => ({ kind: 'anonymous' }),
			verify: async () => undefined,
		} as unknown as UsherAccessControl);

		assert.deepEqual(catalogs['catalogue-k7']?.downloads, { maxRows: 0, maxRowsIsCeiling: true });
	});
});

suite('a catalogue with an auth.json and no access configured', () => {
	test('denies every read, every write and every requester answer as no-access, naming the catalogue', () => {
		// Given an unconfigured catalogue
		const { 'catalogue-k7': configs } = withNoAccess({ 'catalogue-k7': { esIndex: 'k7' } });

		// When each of its callbacks is asked, Then each throws the no-access denial
		[configs?.getServerSideFilter, configs?.getArtifactCreateFilter, configs?.getRequester].forEach((callback) => {
			assert.throws(() => (callback as (context: unknown) => unknown)({}), {
				catalogue: 'catalogue-k7',
				kind: 'no-access',
				name: 'AccessControlDeniedError',
			});
		});
	});

	test('gives a catalogue with no access configured no provenance for its router', () => {
		const { 'catalogue-k7': configs } = withNoAccess({ 'catalogue-k7': { esIndex: 'k7' } });

		assert.equal(configs !== undefined && 'provenance' in configs, false);
	});

	test('bounds its export as an enforced catalogue is bounded', () => {
		const { 'catalogue-k7': configs } = withNoAccess({ 'catalogue-k7': { esIndex: 'k7' } });

		assert.deepEqual(configs?.downloads, { maxRows: ENFORCED_DOWNLOAD_MAX_ROWS, maxRowsIsCeiling: true });
	});
});

suite('every catalogue as the image serves it', () => {
	test('leaves an unenforced catalogue exactly as configured, beside an unconfigured one', () => {
		const unenforced = { esIndex: 'k8' };
		const catalogs = withCatalogueAccess(
			{ 'catalogue-k7': { esIndex: 'k7' }, 'catalogue-k8': unenforced },
			{ enforced: [], unconfigured: ['catalogue-k7'], undeclared: [], unenforced: ['catalogue-k8'] },
			undefined,
		);

		assert.equal(catalogs['catalogue-k8'], unenforced);
		assert.equal(typeof catalogs['catalogue-k7']?.getServerSideFilter, 'function');
	});
});
