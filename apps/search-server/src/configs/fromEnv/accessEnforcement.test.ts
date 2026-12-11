import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, suite, test } from 'node:test';

import type { CataloguesMap } from '#configs/types/index.js';

import { parsedEventLine } from '../../eventLines.fixture.js';
import { catalogueAccessOf, refuseUndeclaredCatalogues } from './accessEnforcement.js';

const CHILD_TIMEOUT_MS = 30_000;
const FOLDER_CATALOGUE_IDS = ['alpha', 'beta'];
const RESTRICTED_STUDY = 'STUDY-A';
const RESULT_MARKER = '@@image-run-result@@';
const STARTUP_REFUSED_EVENT = 'access_enforcement.startup_refused';
const CATALOGUE_UNCONFIGURED_EVENT = 'access_enforcement.catalogue_unconfigured';

/** What the image logs about how many catalogues it serves each way. */
const catalogueAccessLog = ({
	enforced = 0,
	unconfigured = 0,
	unenforced = 0,
}: {
	enforced?: number;
	unconfigured?: number;
	unenforced?: number;
}): string => `access enforcement: ${enforced} enforced, ${unconfigured} unconfigured, ${unenforced} unenforced`;

/** What the image logs as the source of the server-side filter a catalogue without an auth.json applies. */
const FILTER_SOURCE_LOG = {
	embedding: 'server-side filter source: the embedding application',
	none: 'server-side filter source: none',
};

/** What each catalogue's router logs about the filter it was given, one line per catalogue. */
const ROUTER_LOG = {
	configured: 'server-side filter: configured',
	defaulted: 'server-side filter: none (defaulted)',
	explicit: 'server-side filter: none (explicit)',
};

/** The GraphQL error code, and the text, a catalogue denied to everyone answers with. */
const NO_ACCESS_CODE = 'ACCESS_ENFORCEMENT_DENIED';
const noAccessText = (catalogueId: string): string => `You have no access to catalogue "${catalogueId}".`;

const graphqlRouterUrl = import.meta.resolve('@overture-stack/arranger-graphql-router');
const serverModuleUrl = new URL('../../server.ts', import.meta.url).href;
const serverSideFiltersFixtureUrl = new URL(
	'../../../../../modules/graphql-router/src/accessControl/serverSideFilters.fixture.ts',
	import.meta.url,
).href;
const tsxLoaderUrl = import.meta.resolve('tsx');

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arranger-access-enforcement-test-'));
after(() => fs.rmSync(temporaryRoot, { force: true, recursive: true }));

/** A registration the Bridge would accept, which the image only parses while no access is configured. */
const AUTH_JSON = {
	auth: { categories: { global: {} }, kind: 'record', resourceFieldName: 'study', resources: [RESTRICTED_STUDY] },
};

const writeCatalogueFiles = (
	folderPath: string,
	catalogueId: string,
	{ access, withAuth = false }: { access?: string; withAuth?: boolean } = {},
): void => {
	fs.mkdirSync(folderPath, { recursive: true });
	fs.writeFileSync(
		path.join(folderPath, 'base.json'),
		JSON.stringify({
			...(access === undefined ? {} : { access }),
			catalogId: catalogueId,
			documentType: 'file',
			esIndex: `${catalogueId}_index`,
		}),
	);
	withAuth && fs.writeFileSync(path.join(folderPath, 'auth.json'), JSON.stringify(AUTH_JSON));
};

const subfolderPerCatalogueRoot = path.join(temporaryRoot, 'catalogues');
FOLDER_CATALOGUE_IDS.forEach((catalogueId) =>
	writeCatalogueFiles(path.join(subfolderPerCatalogueRoot, catalogueId), catalogueId),
);

const oneCatalogueFolder = path.join(temporaryRoot, 'one-catalogue');
writeCatalogueFiles(oneCatalogueFolder, 'solo');

const oneRegisteredCatalogueFolder = path.join(temporaryRoot, 'one-registered-catalogue');
writeCatalogueFiles(oneRegisteredCatalogueFolder, 'held', { withAuth: true });

const mixedCataloguesRoot = path.join(temporaryRoot, 'mixed-catalogues');
writeCatalogueFiles(path.join(mixedCataloguesRoot, 'held'), 'held', { withAuth: true });
writeCatalogueFiles(path.join(mixedCataloguesRoot, 'open'), 'open');

const declaredCatalogueFolder = path.join(temporaryRoot, 'declared-catalogue');
writeCatalogueFiles(declaredCatalogueFolder, 'declared', { access: 'unenforced' });

const contradictoryCatalogueFolder = path.join(temporaryRoot, 'contradictory-catalogue');
writeCatalogueFiles(contradictoryCatalogueFolder, 'both', { access: 'unenforced', withAuth: true });

const misdeclaredCatalogueFolder = path.join(temporaryRoot, 'misdeclared-catalogue');
writeCatalogueFiles(misdeclaredCatalogueFolder, 'typo', { access: 'unrestriced' });

/**
 * The ways the image finds its catalogues. The first three are separate code paths that have to carry the image's
 * access decisions: no configs folder (the environment alone), one catalogue's files directly in the folder, and a
 * subfolder per catalogue. The last two hold an auth.json: one catalogue alone, and one beside a catalogue without.
 */
const CONFIGS_LAYOUTS = {
	contradictory: { catalogueConfigsPath: contradictoryCatalogueFolder, catalogueCount: 1, graphqlPaths: [] },
	declared: { catalogueConfigsPath: declaredCatalogueFolder, catalogueCount: 1, graphqlPaths: ['/graphql'] },
	misdeclared: { catalogueConfigsPath: misdeclaredCatalogueFolder, catalogueCount: 1, graphqlPaths: [] },
	mixed: {
		catalogueConfigsPath: mixedCataloguesRoot,
		catalogueCount: 2,
		graphqlPaths: ['/held/graphql', '/open/graphql'],
	},
	none: {
		catalogueConfigsPath: path.join(temporaryRoot, 'no-configs-here'),
		catalogueCount: 1,
		graphqlPaths: ['/graphql'],
	},
	oneCatalogueFolder: { catalogueConfigsPath: oneCatalogueFolder, catalogueCount: 1, graphqlPaths: [] },
	oneRegisteredCatalogue: {
		catalogueConfigsPath: oneRegisteredCatalogueFolder,
		catalogueCount: 1,
		graphqlPaths: ['/graphql'],
	},
	subfolderPerCatalogue: {
		catalogueConfigsPath: subfolderPerCatalogueRoot,
		catalogueCount: FOLDER_CATALOGUE_IDS.length,
		graphqlPaths: [],
	},
};

type ConfigsLayout = keyof typeof CONFIGS_LAYOUTS;

/**
 * The image reads its whole configuration from the environment, so a developer's own USHER_*, CONFIGS_PATH or ES_*
 * would otherwise decide these outcomes. Only what a process needs in order to run at all is inherited.
 */
const inheritedEnvironment = Object.fromEntries(
	['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR'].flatMap((name) => {
		const value = process.env[name];
		return value === undefined ? [] : [[name, value]];
	}),
);

const catalogueEnvironment = { DOCUMENT_TYPE: 'file', ES_INDEX: 'file_centric' };

/**
 * Runs in a fresh process per scenario, because the image reads its environment once, when its
 * configuration module is first imported. It starts the image the way a host does, through
 * `arrangerServer` with an injected search client, and prints one result line for the parent.
 */
const CHILD_SOURCE = String.raw`
const scenario = JSON.parse(process.argv.at(-1));

const messageChain = (error) => (error ? [String(error.message ?? error), ...messageChain(error.cause)] : []);

const reportAndExit = (result) =>
	process.stdout.write(scenario.resultMarker + JSON.stringify(result) + '\n', () => process.exit(0));

const searchBodies = [];
const searchIndices = [];

const stubSearchClient = {
	cat: { aliases: async () => ({ body: [] }) },
	indices: {
		exists: async () => ({ body: true, statusCode: 200 }),
		getMapping: async ({ index }) => ({
			body: { [index]: { mappings: { properties: { name: { type: 'keyword' }, study: { type: 'keyword' } } } } },
		}),
	},
	search: async ({ body, index }) => {
		searchBodies.push(body);
		searchIndices.push(index);
		return {
			body: {
				_shards: { failed: 0, successful: 1, total: 1 },
				hits: { hits: [], total: { relation: 'eq', value: 0 } },
				timed_out: false,
				took: 0,
			},
		};
	},
};

const filtersOptionEntry = async (filtersOption) => {
	if (filtersOption === 'restricting') {
		const { restrictingFilter } = await import(scenario.serverSideFiltersFixtureUrl);
		return { filters: restrictingFilter({ fieldName: 'study', values: [scenario.restrictedStudy] }) };
	}

	if (filtersOption === 'includeEverything') {
		const { includeEverything } = await import(scenario.graphqlRouterUrl);
		if (typeof includeEverything === 'function') {
			return { filters: includeEverything };
		}
		throw new Error('@overture-stack/arranger-graphql-router exports no includeEverything function');
	}

	if (filtersOption === 'explicitlyUndefined') {
		return { filters: undefined };
	}

	if (filtersOption === 'null') {
		return { filters: null };
	}

	return {};
};

const requesterOptionEntry = (requesterOption) =>
	requesterOption === 'given' ? { getRequester: () => ({ kind: 'anonymous' }) } : {};

const askForHits = async (port, graphqlPath) => {
	const response = await fetch('http://127.0.0.1:' + port + graphqlPath, {
		body: JSON.stringify({ query: '{ file { hits { total } } }' }),
		headers: { 'content-type': 'application/json' },
		method: 'POST',
	});
	return { body: await response.json().catch(() => null), graphqlPath, status: response.status };
};

const run = async () => {
	const filters = await filtersOptionEntry(scenario.filtersOption).then(
		(entry) => ({ entry }),
		(error) => ({ error }),
	);
	if ('error' in filters) {
		return { messages: messageChain(filters.error), outcome: 'harnessError' };
	}

	const startup = await import(scenario.serverModuleUrl)
		.then(({ default: arrangerServer }) =>
			arrangerServer({
				catalogueConfigsPath: scenario.catalogueConfigsPath,
				esClient: stubSearchClient,
				serverPort: 0,
				...filters.entry,
				...requesterOptionEntry(scenario.requesterOption),
			}),
		)
		.then(
			(server) => ({ server }),
			(error) => ({ error }),
		);
	if ('error' in startup) {
		return { messages: messageChain(startup.error), outcome: 'refused' };
	}

	await new Promise((resolve) => (startup.server.listening ? resolve() : startup.server.once('listening', resolve)));
	const responses = await Promise.all(
		scenario.graphqlPaths.map((graphqlPath) => askForHits(startup.server.address().port, graphqlPath)),
	);
	startup.server.close();

	return { messages: [], outcome: 'started', responses, searchBodies, searchIndices };
};

run().then(reportAndExit, (error) => reportAndExit({ messages: messageChain(error), outcome: 'harnessError' }));
`;

type FiltersOption = 'absent' | 'explicitlyUndefined' | 'includeEverything' | 'null' | 'restricting';

type ImageScenario = {
	configsLayout?: ConfigsLayout;
	/** Extra variables in the child's environment, such as a retired one or Usher's settings. */
	environment?: Record<string, string>;
	filtersOption?: FiltersOption;
	/** `given` passes the image a getRequester function of the host's own. */
	requesterOption?: 'absent' | 'given';
};

type ImageRun = {
	/** What the process wrote to stderr alone, where a refusal's detail is logged. */
	errorOutput: string;
	exitCode: number | null;
	messages: string[];
	outcome: 'exited' | 'harnessError' | 'refused' | 'started' | 'timedOut';
	/** Everything the process wrote to stdout and stderr, in order, without the result line. */
	output: string;
	responses: { body: unknown; graphqlPath: string; status: number }[];
	searchBodies: unknown[];
	/** The index each search named, in the order they ran. */
	searchIndices: unknown[];
};

const REPORTED_OUTCOMES: ImageRun['outcome'][] = ['harnessError', 'refused', 'started'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const parseImageRun = ({
	errorOutput,
	exitCode,
	output,
	timedOut,
}: {
	errorOutput: string;
	exitCode: number | null;
	output: string;
	timedOut: boolean;
}): ImageRun => {
	const lines = output.split('\n');
	const resultLine = lines.findLast((line) => line.startsWith(RESULT_MARKER));
	const otherOutput = lines.filter((line) => !line.startsWith(RESULT_MARKER)).join('\n');
	const reported: unknown = resultLine ? JSON.parse(resultLine.slice(RESULT_MARKER.length)) : undefined;

	if (isRecord(reported)) {
		return {
			errorOutput,
			exitCode,
			messages: Array.isArray(reported.messages) ? reported.messages.map(String) : [],
			outcome: REPORTED_OUTCOMES.find((outcome) => outcome === reported.outcome) ?? 'harnessError',
			output: otherOutput,
			responses: Array.isArray(reported.responses) ? reported.responses : [],
			searchBodies: Array.isArray(reported.searchBodies) ? reported.searchBodies : [],
			searchIndices: Array.isArray(reported.searchIndices) ? reported.searchIndices : [],
		};
	}

	return {
		errorOutput,
		exitCode,
		messages: [],
		outcome: timedOut ? 'timedOut' : 'exited',
		output: otherOutput,
		responses: [],
		searchBodies: [],
		searchIndices: [],
	};
};

const runImage = ({
	configsLayout = 'none',
	environment = {},
	filtersOption = 'absent',
	requesterOption = 'absent',
}: ImageScenario): Promise<ImageRun> =>
	new Promise((resolve) => {
		const { catalogueConfigsPath, graphqlPaths } = CONFIGS_LAYOUTS[configsLayout];
		const payload = {
			catalogueConfigsPath,
			filtersOption,
			graphqlPaths,
			requesterOption,
			graphqlRouterUrl,
			restrictedStudy: RESTRICTED_STUDY,
			resultMarker: RESULT_MARKER,
			serverModuleUrl,
			serverSideFiltersFixtureUrl,
		};

		const child = spawn(
			process.execPath,
			['--import', tsxLoaderUrl, '--input-type=module', '--eval', CHILD_SOURCE, JSON.stringify(payload)],
			{
				cwd: temporaryRoot,
				env: { ...inheritedEnvironment, ...catalogueEnvironment, ...environment },
			},
		);

		const outputChunks: string[] = [];
		const errorChunks: string[] = [];
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => outputChunks.push(chunk));
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			outputChunks.push(chunk);
			errorChunks.push(chunk);
		});

		const killTimer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
		child.on('close', (exitCode, signal) => {
			clearTimeout(killTimer);
			resolve(
				parseImageRun({
					errorOutput: errorChunks.join(''),
					exitCode,
					output: outputChunks.join(''),
					timedOut: signal === 'SIGKILL',
				}),
			);
		});
	});

/** Starts the image at most once per scenario, however many tests read the result. */
const sharedRun = (scenario: ImageScenario): (() => Promise<ImageRun>) => {
	const cache: { run?: Promise<ImageRun> } = {};
	return () => (cache.run ??= runImage(scenario));
};

const describeRun = (run: ImageRun): string =>
	[
		`outcome: ${run.outcome}, exit code: ${run.exitCode}`,
		...run.messages.map((message) => `message: ${message}`),
		'output, last 30 lines:',
		...run.output.split('\n').slice(-30),
	].join('\n');

const assertStarted = (run: ImageRun): void => {
	assert.equal(run.outcome, 'started', `expected the image to start\n${describeRun(run)}`);
};

/**
 * A rejected startup and a process that ends with a failing exit code before reporting are both
 * refusals: the image's own entry point turns the first into the second. A process that ends with
 * exit code 0 is not, because that reports success to whatever started it.
 */
const assertRefusedAtStartup = (run: ImageRun): void => {
	assert.ok(
		run.outcome === 'refused' || (run.outcome === 'exited' && run.exitCode !== 0),
		`expected startup to be refused\n${describeRun(run)}`,
	);
};

/**
 * Where the reason for a refusal is read. For a rejected startup that is the rejection's message chain and stderr,
 * but not the startup log on stdout, which could name what a check looks for and satisfy it for a refusal that
 * happened for some unrelated reason. A process that exits before reporting leaves only its output.
 */
const refusalText = (run: ImageRun): string =>
	run.outcome === 'exited' ? run.output : [...run.messages, run.errorOutput].join('\n');

const countLinesContaining = (text: string, phrase: string): number =>
	text.split('\n').filter((line) => line.includes(phrase)).length;

const assertLoggedOnce = (run: ImageRun, phrase: string): void => {
	assert.equal(
		countLinesContaining(run.output, phrase),
		1,
		`expected one line reading "${phrase}"\n${describeRun(run)}`,
	);
};

/** Asserts the image logged `filter` as the source of the server-side filter, and not the other source. */
const assertFilterSourceLogged = (run: ImageRun, filter: string): void => {
	Object.values(FILTER_SOURCE_LOG).forEach((phrase) => {
		assert.equal(run.output.includes(phrase), phrase === filter, `expected "${filter}" alone\n${describeRun(run)}`);
	});
};

const assertEveryCatalogueReports = (run: ImageRun, phrase: string, catalogueCount: number): void => {
	assert.equal(
		countLinesContaining(run.output, phrase),
		catalogueCount,
		`expected ${catalogueCount} line(s) reading "${phrase}"\n${describeRun(run)}`,
	);

	Object.values(ROUTER_LOG)
		.filter((otherPhrase) => otherPhrase !== phrase)
		.forEach((otherPhrase) => {
			assert.equal(
				countLinesContaining(run.output, otherPhrase),
				0,
				`did not expect "${otherPhrase}"\n${describeRun(run)}`,
			);
		});
};

const responseAt = (run: ImageRun, graphqlPath: string) => {
	const response = run.responses.find((candidate) => candidate.graphqlPath === graphqlPath);
	assert.ok(response, `no read of ${graphqlPath}\n${describeRun(run)}`);
	return response;
};

const assertServed = (run: ImageRun, graphqlPath: string): void => {
	const { body, status } = responseAt(run, graphqlPath);
	assert.equal(status, 200, `read of ${graphqlPath}: ${JSON.stringify(body)}`);
	assert.ok(
		isRecord(body) && body.errors === undefined && isRecord(body.data),
		`read of ${graphqlPath}: ${JSON.stringify(body)}`,
	);
};

const assertServedReads = (run: ImageRun): void => {
	assert.ok(run.responses.length > 0, `expected at least one read\n${describeRun(run)}`);
	run.responses.forEach(({ graphqlPath }) => assertServed(run, graphqlPath));
};

/** Asserts the read of `graphqlPath` was denied as to a principal holding no grants, with no records. */
const assertDeniedToEveryone = (run: ImageRun, graphqlPath: string, catalogueId: string): void => {
	const { body } = responseAt(run, graphqlPath);
	const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];

	assert.deepEqual(
		errors.map((error) => [
			isRecord(error) && isRecord(error.extensions) ? error.extensions.code : undefined,
			isRecord(error) ? error.message : undefined,
		]),
		[[NO_ACCESS_CODE, noAccessText(catalogueId)]],
		`read of ${graphqlPath}: ${JSON.stringify(body)}`,
	);
	assert.equal(
		isRecord(body) && isRecord(body.data) ? JSON.stringify(body.data).includes('total') : false,
		false,
		`read of ${graphqlPath}: ${JSON.stringify(body)}`,
	);
};

const asList = (value: unknown): unknown[] => {
	if (Array.isArray(value)) {
		return value;
	}

	return value === undefined ? [] : [value];
};

/** Values a query requires `fieldName` to hold: `terms` reached only through `must` or `filter`, since one under `must_not` or `should` does not restrict. */
const requiredTermsValues = (clause: unknown, fieldName: string): unknown[] => {
	if (!isRecord(clause)) {
		return [];
	}

	const ownValues = isRecord(clause.terms) ? asList(clause.terms[fieldName]) : [];
	const requiredChildren = isRecord(clause.bool) ? [clause.bool.must, clause.bool.filter].flatMap(asList) : [];

	return [...ownValues, ...requiredChildren.flatMap((child) => requiredTermsValues(child, fieldName))];
};

/** Asserts every search the image ran held the host's restricting filter. */
const assertEveryReadHeldHostFilter = (run: ImageRun): void => {
	assert.ok(run.searchBodies.length > 0, describeRun(run));
	run.searchBodies.forEach((searchBody) => {
		const query = isRecord(searchBody) ? searchBody.query : undefined;
		assert.deepEqual(
			[...new Set(requiredTermsValues(query, 'study'))],
			[RESTRICTED_STUDY],
			JSON.stringify(searchBody),
		);
	});
};

const valueLabel = (rawValue: string): string => JSON.stringify(rawValue);

/** Every one of Usher's settings the Bridge requires, none of them a real value. */
const USHER_SETTINGS = {
	USHER_AUDIENCE: 'test-audience',
	USHER_CONTROLLER_URL: 'http://127.0.0.1:9',
	USHER_EVENT_SOURCE: 'test-source',
	USHER_ISSUER: 'http://127.0.0.1:9',
	USHER_KEY: 'not-a-real-key',
};

const noAuthRun = sharedRun({});
const unconfiguredRun = sharedRun({ configsLayout: 'oneRegisteredCatalogue' });
const mixedRun = sharedRun({ configsLayout: 'mixed' });

suite('search-server image: no catalogue with an auth.json, and no Usher settings', { concurrency: 3 }, () => {
	test('starts and serves reads, as every deployment without Usher does', async () => {
		const run = await noAuthRun();

		assertStarted(run);
		assertServedReads(run);
	});

	test('logs every catalogue as unenforced, and no server-side filter', async () => {
		const run = await noAuthRun();

		assertStarted(run);
		assertLoggedOnce(run, catalogueAccessLog({ unenforced: 1 }));
		assertFilterSourceLogged(run, FILTER_SOURCE_LOG.none);
		assert.equal(countLinesContaining(run.output, CATALOGUE_UNCONFIGURED_EVENT), 0, describeRun(run));
	});

	test('passes the router no filter at all, so the catalogue reports its server-side filter as none (defaulted)', async () => {
		const run = await noAuthRun();

		assertStarted(run);
		assertEveryCatalogueReports(run, ROUTER_LOG.defaulted, 1);
	});
});

suite('search-server image: variables that once decided access enforcement', { concurrency: 4 }, () => {
	const retiredSettings: { description: string; environment: Record<string, string>; named: string }[] = [
		...['true', 'false', '', '0', 'yes'].map((rawValue) => ({
			description: `ENABLE_ACCESS_ENFORCEMENT set to ${valueLabel(rawValue)}`,
			environment: { ENABLE_ACCESS_ENFORCEMENT: rawValue },
			named: 'ENABLE_ACCESS_ENFORCEMENT is set',
		})),
		...['true', ''].map((rawValue) => ({
			description: `ENABLE_ACCESS_CONTROL set to ${valueLabel(rawValue)}`,
			environment: { ENABLE_ACCESS_CONTROL: rawValue },
			named: 'ENABLE_ACCESS_CONTROL is set',
		})),
		{
			description: 'both set',
			environment: { ENABLE_ACCESS_CONTROL: 'true', ENABLE_ACCESS_ENFORCEMENT: 'false' },
			named: 'ENABLE_ACCESS_CONTROL and ENABLE_ACCESS_ENFORCEMENT are set',
		},
	];

	retiredSettings.forEach(({ description, environment, named }) => {
		test(`refuses to start with ${description}, saying an auth.json decides enforcement now`, async () => {
			const run = await runImage({ environment });

			assertRefusedAtStartup(run);
			assert.equal(
				run.messages[0],
				`${named}, but whether access is enforced is no longer a setting: a catalogue with an auth.json is always enforced, and Usher's settings only make access possible. The server will not guess what the variable meant. Remove ${named.includes(' and ') ? 'them' : 'it'}.`,
				describeRun(run),
			);
		});
	});
});

suite('search-server image: a catalogue with an auth.json, and no Usher settings', { concurrency: 4 }, () => {
	test('starts, and denies every read as to a principal holding no grants, sending the engine nothing', async () => {
		const run = await unconfiguredRun();

		assertStarted(run);
		assertDeniedToEveryone(run, '/graphql', 'held');
		assert.deepEqual(run.searchBodies, [], describeRun(run));
	});

	test('logs the catalogue as unconfigured, once, naming it and saying no access is configured', async () => {
		const run = await unconfiguredRun();

		assertStarted(run);
		assertLoggedOnce(run, catalogueAccessLog({ unconfigured: 1 }));
		const [line, ...others] = run.output
			.split('\n')
			.filter((candidate) => candidate.includes(CATALOGUE_UNCONFIGURED_EVENT));
		assert.deepEqual(others, [], describeRun(run));
		const { catalogue, event, level, message } = parsedEventLine([line]);
		assert.deepEqual([catalogue, event, level], ['held', CATALOGUE_UNCONFIGURED_EVENT, 'warn'], describeRun(run));
		assert.match(String(message), /no access is configured/u);
	});

	test('serves a catalogue without an auth.json beside it as before, and denies the one with', async () => {
		const run = await mixedRun();

		assertStarted(run);
		assertLoggedOnce(run, catalogueAccessLog({ unconfigured: 1, unenforced: 1 }));
		assertDeniedToEveryone(run, '/held/graphql', 'held');
		assertServed(run, '/open/graphql');
		assert.ok(run.searchIndices.length > 0, describeRun(run));
		assert.deepEqual([...new Set(run.searchIndices)], ['open_index'], describeRun(run));
	});

	test("refuses to start when the host passes filters, naming the catalogue, since a filter cannot be combined with an auth.json's", async () => {
		const run = await runImage({ configsLayout: 'mixed', filtersOption: 'restricting' });

		assertRefusedAtStartup(run);
		assert.equal(
			run.messages[0],
			'The code starting this server passes it a `filters` function, but catalogue "held" has an auth.json, and Arranger cannot yet apply both to the same catalogue. Remove `filters` from that code, or remove the auth.json of each catalogue that function should serve.',
			describeRun(run),
		);
	});

	test('refuses to start when the host passes getRequester, since who is asking comes from Usher alone', async () => {
		const run = await runImage({ configsLayout: 'oneRegisteredCatalogue', requesterOption: 'given' });

		assertRefusedAtStartup(run);
		assert.match(refusalText(run), /`getRequester`/u, describeRun(run));
		assert.match(refusalText(run), /"held" has an auth\.json/u, describeRun(run));
	});
});

suite("search-server image: Usher's settings", { concurrency: 4 }, () => {
	test('refuses to start when some are set and others the Bridge requires are not, naming those and never a value', async () => {
		const run = await runImage({
			configsLayout: 'oneRegisteredCatalogue',
			environment: { USHER_KEY: USHER_SETTINGS.USHER_KEY },
		});

		assertRefusedAtStartup(run);
		assert.match(
			refusalText(run),
			/USHER_AUDIENCE, USHER_CONTROLLER_URL, USHER_EVENT_SOURCE, USHER_ISSUER are unset/u,
			describeRun(run),
		);
		assert.equal(refusalText(run).includes(USHER_SETTINGS.USHER_KEY), false, describeRun(run));
	});

	test('refuses to start when any is set beside a catalogue with no auth.json, no declaration and an unset usher value, naming it and each fix', async () => {
		const run = await runImage({ configsLayout: 'mixed', environment: USHER_SETTINGS });

		assertRefusedAtStartup(run);
		assert.equal(
			run.messages[0],
			'Usher\'s settings are present, and catalogue "open" has no auth.json, does not declare itself unenforced, and its index does not declare "usher": "unprotected" in its mapping\'s _meta. Add an auth.json beside its base.json to enforce its access, or set "access": "unenforced" in its base.json, or "_meta": { "usher": "unprotected" } in its index\'s mapping, to serve it unenforced.',
			describeRun(run),
		);
	});

	test('refuses to start when any is set and the catalogue comes from the environment alone, saying to use a configs folder', async () => {
		const run = await runImage({ environment: USHER_SETTINGS });

		assertRefusedAtStartup(run);
		assert.match(refusalText(run), /configured from the environment alone/u, describeRun(run));
		assert.match(refusalText(run), /configs folder/u, describeRun(run));
	});

	test('ignores one set blank, as unset', async () => {
		const run = await runImage({ environment: { USHER_KEY: '  ' } });

		assertStarted(run);
		assertLoggedOnce(run, catalogueAccessLog({ unenforced: 1 }));
	});
});

suite("search-server image: a host's programmatic filters option, with no auth.json", { concurrency: 4 }, () => {
	test("applies the host's filter on every read", async () => {
		const run = await runImage({ filtersOption: 'restricting' });

		assertStarted(run);
		assertServedReads(run);
		assertEveryReadHeldHostFilter(run);
		assertFilterSourceLogged(run, FILTER_SOURCE_LOG.embedding);
		assertEveryCatalogueReports(run, ROUTER_LOG.configured, 1);
	});

	test("starts with includeEverything as filters, applying it as the host's own", async () => {
		const run = await runImage({ filtersOption: 'includeEverything' });

		assertStarted(run);
		assertFilterSourceLogged(run, FILTER_SOURCE_LOG.embedding);
		assertEveryCatalogueReports(run, ROUTER_LOG.explicit, 1);
	});

	test('treats a null filters option as given, the catalogue failing to load', async () => {
		const run = await runImage({ filtersOption: 'null' });

		assertStarted(run);
		assert.match(run.output, /"event":"catalogue\.load_failed"/u, describeRun(run));
	});

	test('treats an explicitly undefined filters option as absent', async () => {
		const run = await runImage({ filtersOption: 'explicitlyUndefined' });

		assertStarted(run);
		assertFilterSourceLogged(run, FILTER_SOURCE_LOG.none);
		assertEveryCatalogueReports(run, ROUTER_LOG.defaulted, 1);
	});
});

suite('search-server image: catalogues loaded from a configs folder', { concurrency: 4 }, () => {
	const folderLayouts: { configsLayout: ConfigsLayout; description: string }[] = [
		{ configsLayout: 'oneCatalogueFolder', description: "one catalogue's files directly in the folder" },
		{ configsLayout: 'subfolderPerCatalogue', description: 'a subfolder per catalogue' },
	];

	folderLayouts.forEach(({ configsLayout, description }) => {
		const { catalogueCount } = CONFIGS_LAYOUTS[configsLayout];

		test(`with no auth.json and ${description}, passes every catalogue's router nothing`, async () => {
			const run = await runImage({ configsLayout });

			assertStarted(run);
			assertEveryCatalogueReports(run, ROUTER_LOG.defaulted, catalogueCount);
			assertLoggedOnce(run, catalogueAccessLog({ unenforced: catalogueCount }));
		});
	});
});

suite(`search-server image: the ${STARTUP_REFUSED_EVENT} event`, { concurrency: 4 }, () => {
	const refusals: { description: string; scenario: ImageScenario }[] = [
		{
			description: 'ENABLE_ACCESS_ENFORCEMENT set',
			scenario: { environment: { ENABLE_ACCESS_ENFORCEMENT: 'true' } },
		},
		{
			description: 'ENABLE_ACCESS_ENFORCEMENT holding a line break',
			scenario: { environment: { ENABLE_ACCESS_ENFORCEMENT: 'yes\nno' } },
		},
		{ description: 'ENABLE_ACCESS_CONTROL set', scenario: { environment: { ENABLE_ACCESS_CONTROL: 'true' } } },
		{
			description: 'filters beside an auth.json',
			scenario: { configsLayout: 'oneRegisteredCatalogue', filtersOption: 'restricting' },
		},
		{
			description: "some of Usher's settings unset",
			scenario: { configsLayout: 'oneRegisteredCatalogue', environment: { USHER_KEY: 'not-a-real-key' } },
		},
	];

	refusals.forEach(({ description, scenario }) => {
		test(`is logged on stderr as one line given ${description}, carrying the refusal's own message and nothing more`, async () => {
			const run = await runImage(scenario);

			assertRefusedAtStartup(run);
			const refusalLines = run.errorOutput.split('\n').filter((line) => line.includes(STARTUP_REFUSED_EVENT));
			assert.equal(refusalLines.length, 1, describeRun(run));
			const { event, level, message } = parsedEventLine(refusalLines);
			assert.deepEqual(
				[event, level, message],
				[STARTUP_REFUSED_EVENT, 'error', run.messages[0]],
				describeRun(run),
			);
		});
	});

	[
		{ description: 'no auth.json', run: noAuthRun },
		{ description: 'an auth.json and no Usher settings', run: unconfiguredRun },
	].forEach(({ description, run: startedRun }) => {
		test(`is not logged when the image starts, given ${description}`, async () => {
			const run = await startedRun();

			assertStarted(run);
			assert.equal(countLinesContaining(run.output, STARTUP_REFUSED_EVENT), 0, describeRun(run));
		});
	});
});

suite('search-server image: a catalogue declaring itself unenforced', { concurrency: 3 }, () => {
	test('starts and serves it as without Usher, the declaration changing nothing while no Usher settings are present', async () => {
		const run = await runImage({ configsLayout: 'declared' });

		assertStarted(run);
		assertServedReads(run);
		assertLoggedOnce(run, catalogueAccessLog({ unenforced: 1 }));
	});

	test('refuses to start when the catalogue also has an auth.json, naming it and both files', async () => {
		const run = await runImage({ configsLayout: 'contradictory' });

		assertRefusedAtStartup(run);
		assert.equal(
			run.messages[0],
			'Catalogue "both" has an auth.json, so its access is enforced, and its base.json also declares it unenforced with "access": "unenforced". Remove the auth.json to serve it unenforced, or the declaration to enforce its access.',
			describeRun(run),
		);
	});

	test('refuses to start on any other value, naming the catalogue and the one accepted value', async () => {
		const run = await runImage({ configsLayout: 'misdeclared' });

		assertRefusedAtStartup(run);
		assert.equal(
			run.messages[0],
			'Catalogue "typo" sets "access" to a value it does not accept. The one accepted value is "unenforced", declaring the catalogue unenforced; leave the key out otherwise.',
			describeRun(run),
		);
	});
});

suite('catalogueAccessOf', () => {
	const catalogue = (overrides: Record<string, unknown> = {}) => ({
		documentType: 'file',
		esIndex: 'file_index',
		...overrides,
	});
	const REGISTRATION = { categories: { global: {} }, kind: 'record' };
	const decide = (
		catalogs: Record<string, unknown>,
		usherRegistrations: Record<string, unknown>,
		usherConfigured: boolean,
	) =>
		catalogueAccessOf({
			catalogs: catalogs as CataloguesMap,
			filters: undefined,
			getRequester: undefined,
			usherConfigured,
			usherRegistrations,
		});

	test("with Usher's settings, enforces a catalogue with an auth.json and serves a declared one unenforced", () => {
		assert.deepEqual(
			decide({ held: catalogue(), open: catalogue({ access: 'unenforced' }) }, { held: REGISTRATION }, true),
			{ enforced: ['held'], unconfigured: [], undeclared: [], unenforced: ['open'] },
		);
	});

	test("without Usher's settings, leaves a catalogue with an auth.json unconfigured and serves the others unenforced, declared or not", () => {
		assert.deepEqual(
			decide(
				{ declared: catalogue({ access: 'unenforced' }), held: catalogue(), plain: catalogue() },
				{ held: REGISTRATION },
				false,
			),
			{ enforced: [], unconfigured: ['held'], undeclared: [], unenforced: ['declared', 'plain'] },
		);
	});

	test("with Usher's settings, serves a catalogue with neither an auth.json nor a declaration unenforced, listed as undeclared until its usher value is read", () => {
		assert.deepEqual(decide({ held: catalogue(), plain: catalogue() }, { held: REGISTRATION }, true), {
			enforced: ['held'],
			unconfigured: [],
			undeclared: ['plain'],
			unenforced: ['plain'],
		});
	});

	suite('refuseUndeclaredCatalogues', () => {
		test('refuses startup for an undeclared catalogue whose usher value is unset or was never read, naming each', () => {
			assert.throws(
				() =>
					refuseUndeclaredCatalogues({
						markers: { plain: 'unset' },
						undeclared: ['failed', 'plain'],
					}),
				{
					message:
						'Usher\'s settings are present, and catalogue "failed", "plain" has no auth.json, does not declare itself unenforced, and its index does not declare "usher": "unprotected" in its mapping\'s _meta. Add an auth.json beside its base.json to enforce its access, or set "access": "unenforced" in its base.json, or "_meta": { "usher": "unprotected" } in its index\'s mapping, to serve it unenforced.',
				},
			);
		});

		test('serves an undeclared catalogue whose index declares "usher": "unprotected"', () => {
			assert.doesNotThrow(() =>
				refuseUndeclaredCatalogues({ markers: { plain: 'unprotected' }, undeclared: ['plain'] }),
			);
		});

		test('leaves to its own failure an undeclared catalogue whose usher value is protected or invalid', () => {
			assert.doesNotThrow(() =>
				refuseUndeclaredCatalogues({
					markers: { invalid: 'invalid', marked: 'protected' },
					undeclared: ['invalid', 'marked'],
				}),
			);
		});

		test('says to use a configs folder or the usher value for a catalogue configured from the environment alone', () => {
			assert.throws(
				() => refuseUndeclaredCatalogues({ catalogueSource: 'environment', markers: {}, undeclared: ['file'] }),
				{ message: /configured from the environment alone.*"_meta": \{ "usher": "unprotected" \}/u },
			);
		});
	});

	// Enforcement comes from an auth.json alone, so no value of the key may turn it on, nor read as the declaration.
	['enforced', 'Unenforced', 'un-enforced'].forEach((value) => {
		test(`refuses "access": ${JSON.stringify(value)}, naming the catalogue and the one accepted value, whether Usher is configured or not`, () => {
			[true, false].forEach((usherConfigured) => {
				assert.throws(() => decide({ plain: catalogue({ access: value }) }, {}, usherConfigured), {
					message:
						'Catalogue "plain" sets "access" to a value it does not accept. The one accepted value is "unenforced", declaring the catalogue unenforced; leave the key out otherwise.',
				});
			});
		});
	});

	test('refuses an auth.json beside the declaration, whether Usher is configured or not', () => {
		[true, false].forEach((usherConfigured) => {
			assert.throws(
				() => decide({ both: catalogue({ access: 'unenforced' }) }, { both: REGISTRATION }, usherConfigured),
				{ message: /Catalogue "both" has an auth\.json, so its access is enforced/u },
			);
		});
	});
});

suite('search-server image: the protected search account', { concurrency: 3 }, () => {
	const halves: { environment: Record<string, string>; set: string }[] = [
		{ environment: { SEARCH_ENGINE_PROTECTED_USER: 'arranger-protected' }, set: 'the user alone' },
		{ environment: { SEARCH_ENGINE_PROTECTED_PASSWORD: 'not-a-real-password' }, set: 'the password alone' },
	];

	halves.forEach(({ environment, set }) => {
		test(`refuses to start with ${set}, naming both variables and never a value`, async () => {
			const run = await runImage({ environment });

			assertRefusedAtStartup(run);
			assert.equal(
				run.messages[0],
				"SEARCH_ENGINE_PROTECTED_USER and SEARCH_ENGINE_PROTECTED_PASSWORD are set together or not at all, and only one is set. Set both to read enforced catalogues' indices with that account, or neither to read them with ES_USER.",
				describeRun(run),
			);
			Object.values(environment).forEach((value) =>
				assert.equal(refusalText(run).includes(value), false, describeRun(run)),
			);
		});
	});

	test('starts with both set and no catalogue enforced, the account unused', async () => {
		const run = await runImage({
			environment: {
				SEARCH_ENGINE_PROTECTED_PASSWORD: 'not-a-real-password',
				SEARCH_ENGINE_PROTECTED_USER: 'arranger-protected',
			},
		});

		assertStarted(run);
		assertServedReads(run);
		assert.equal(run.output.includes('not-a-real-password'), false, describeRun(run));
	});
});
