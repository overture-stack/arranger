import type { SqonNode } from '@overture-stack/sqon';

import { isAsyncFunction } from '#accessControl/filterCallback.js';

/** A query clause in the search engine's own language, as a category's filter compiles to. */
export type EngineQuery = Readonly<Record<string, unknown>>;

/**
 * The sets index field a saved set's provenance is stored in, beside `PROVENANCE_SEMANTICS_FIELD`. No read of a set
 * document returns it: each excludes it from the stored document it asks the engine for.
 */
export const PROVENANCE_FIELD = 'provenance';

/**
 * The sets index field holding what the category tests a saved set's provenance was recorded by mean: the option's
 * `testSemantics`, written whenever `PROVENANCE_FIELD` is, and withheld from every read as it is.
 *
 * Contract for any reader of provenance: read the stored provenance only where this field holds the semantics the
 * reader evaluates by. A set whose value is missing or different holds provenance of unknown meaning, which the reader
 * refuses rather than evaluating anything stored. A set saved before this field existed holds none, so its provenance
 * is unknown.
 */
export const PROVENANCE_SEMANTICS_FIELD = 'provenanceSemantics';

/**
 * What a saved set records of its records' provenance, as the router's `provenance` function gives it on each save: the
 * field each record's resource is read from, the categories a record may draw on, and what their tests mean. A category
 * with a `resourceId` applies to the records of that resource alone; one without applies to every resource.
 */
export type SetProvenanceOption = {
	/** The categories, each with the test a record matches to draw on it, and the full name recorded for it. */
	categories: readonly { filter: SqonNode; name: string; resourceId?: string }[];
	/** The field a record's resource is read from, named as the filters name fields. */
	fieldName: string;
	/**
	 * A non-empty name for what the categories' tests mean, stored beside each saved set's provenance in
	 * `PROVENANCE_SEMANTICS_FIELD`. The router stores it as given and never interprets it.
	 *
	 * Contract for any reader of provenance: provenance recorded under one meaning is never read as another. A reader
	 * treats a set whose stored value is missing or differs from the semantics it evaluates by as unknown, and refuses it
	 * without evaluating what is stored.
	 */
	testSemantics: string;
	/** The name recorded under a resource for each of its records that match none of the categories applying to it. */
	unmatched: string;
};

/**
 * The router's `provenance` option: a non-async function, called once for each save of a set, and answering the option
 * that save records by. Answering undefined records no provenance for that save.
 */
export type GetSetProvenanceFn = () => SetProvenanceOption | undefined;

/**
 * The most distinct resource values one provenance search reads from a chunk of saved values. A chunk whose records
 * hold more is refused by the exactness check, never counted short.
 */
export const PROVENANCE_RESOURCE_LIMIT = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const isRecordName = (value: unknown): value is string => isNonEmptyString(value) && !value.includes(':');

const describeValue = (value: unknown): string => {
	if (value === null) {
		return 'null';
	}

	return Array.isArray(value) ? 'an array' : typeof value;
};

const describeMalformedCategory = (category: unknown): string | undefined => {
	if (!isRecord(category)) {
		return 'a category is not an object';
	}

	if (typeof category.name === 'string' && category.name.includes(':')) {
		return 'a category name holds a colon';
	}

	if (!isRecordName(category.name)) {
		return 'a category has no non-empty name';
	}

	if (category.resourceId === undefined) {
		return undefined;
	}

	if (!isNonEmptyString(category.resourceId)) {
		return 'a resourceId is not a non-empty string';
	}

	return category.resourceId.includes(':') ? 'a resourceId holds a colon' : undefined;
};

/**
 * Why `value` cannot serve as the provenance option, or undefined when it can: an object naming a non-empty field,
 * semantics and unmatched name, and a list of categories each with a non-empty name, and a resourceId where one is
 * given, that holds no colon. No reason quotes a value of the option.
 *
 * @param value the candidate option, of any type.
 */
export const describeMalformedSetProvenance = (value: unknown): string | undefined => {
	if (!isRecord(value)) {
		return `received ${describeValue(value)}`;
	}

	if (!isNonEmptyString(value.fieldName)) {
		return 'its fieldName is not a non-empty string';
	}

	if (!isNonEmptyString(value.testSemantics)) {
		return 'its testSemantics is not a non-empty string';
	}

	if (!isNonEmptyString(value.unmatched)) {
		return 'its unmatched name is not a non-empty string';
	}

	if (!Array.isArray(value.categories)) {
		return 'its categories are not a list';
	}

	return value.categories.map(describeMalformedCategory).find((problem) => problem !== undefined);
};

/**
 * Refuses, at construction, a `provenance` given that is not a non-async function, naming what was received instead.
 * The function is not called until a set is saved. Left out, nothing is checked.
 *
 * @param details the value as given, and the function it was given to, for the message.
 * @throws {TypeError} when the value is given and is neither a non-async function nor undefined.
 */
export const assertSetProvenanceFn = ({ provenance, receiver }: { provenance: unknown; receiver: string }): void => {
	if (provenance === undefined || (typeof provenance === 'function' && !isAsyncFunction(provenance))) {
		return;
	}

	const received = isAsyncFunction(provenance)
		? 'an async function, whose every answer would be a promise'
		: describeValue(provenance);

	throw new TypeError(`${receiver}: provenance must be left out or a non-async function, but received ${received}.`);
};

const MISSING_AGGREGATION = 'provenance_missing';
const RESOURCES_AGGREGATION = 'provenance_resources';
const TESTS_AGGREGATION = 'provenance_tests';

type TestMeaning =
	| { kind: 'global'; name: string }
	| { kind: 'resource'; name: string; resourceId: string }
	| { kind: 'unmatched'; resourceId?: string };

/** One filter of the provenance search, keyed as its bucket names it, and what a count under it records. */
export type ProvenanceTest = { key: string; meaning: TestMeaning; query: EngineQuery };

/** What one provenance search asks, and how its answer is read. */
export type ProvenancePlan = {
	/** The aggregations a chunk's search carries, under the names `recordedProvenanceOf` reads. */
	aggregations: Record<string, unknown>;
	/** The resources that have categories of their own, in the order the option names them. */
	resourcesWithOwnCategories: readonly string[];
	/** The filters each resource bucket counts, in the order they were planned. */
	tests: readonly ProvenanceTest[];
};

/**
 * The searches a set's provenance is read by. Each global category's test is compiled as it is; each resource
 * category's test is scoped to its resource. A resource with categories of its own has an unmatched filter that holds
 * its records matching none of the global tests or its own; every other resource has one default unmatched filter,
 * matching none of the global tests. Unmatched filters are composed as a `bool` of `must_not` over the compiled tests,
 * so a `must_not` over no test matches every record.
 *
 * @param details the option, the field a resource is read from as the engine names it, and the compiler of one
 *   category's filter into an engine query.
 */
export const provenancePlanOf = ({
	compile,
	engineField,
	option,
}: {
	compile: (filter: SqonNode) => EngineQuery;
	engineField: string;
	option: SetProvenanceOption;
}): ProvenancePlan => {
	const resourceClause = (resourceId: string): EngineQuery => ({ terms: { [engineField]: [resourceId] } });
	const globals = option.categories
		.filter((category) => category.resourceId === undefined)
		.map(({ filter, name }) => ({ meaning: { kind: 'global' as const, name }, query: compile(filter) }));
	const scoped = option.categories.flatMap(({ filter, name, resourceId }) =>
		resourceId === undefined
			? []
			: [
					{
						meaning: { kind: 'resource' as const, name, resourceId },
						query: { bool: { filter: [resourceClause(resourceId), compile(filter)] } },
					},
				],
	);
	const resourcesWithOwnCategories = [...new Set(scoped.map(({ meaning }) => meaning.resourceId))];
	const globalQueries = globals.map(({ query }) => query);

	const entries: { meaning: TestMeaning; query: EngineQuery }[] = [
		...globals,
		...scoped,
		...resourcesWithOwnCategories.map((resourceId) => ({
			meaning: { kind: 'unmatched' as const, resourceId },
			query: {
				bool: {
					filter: [
						resourceClause(resourceId),
						{
							bool: {
								must_not: [
									...globalQueries,
									...scoped
										.filter(({ meaning }) => meaning.resourceId === resourceId)
										.map(({ query }) => query),
								],
							},
						},
					],
				},
			},
		})),
		{ meaning: { kind: 'unmatched' as const }, query: { bool: { must_not: globalQueries } } },
	];

	const tests = entries.map(({ meaning, query }, index) => ({ key: `t${index}`, meaning, query }));

	return {
		aggregations: {
			[MISSING_AGGREGATION]: { missing: { field: engineField } },
			[RESOURCES_AGGREGATION]: {
				aggs: {
					[TESTS_AGGREGATION]: {
						filters: {
							filters: Object.fromEntries(tests.map(({ key, query }) => [key, query])),
						},
					},
				},
				terms: { field: engineField, size: PROVENANCE_RESOURCE_LIMIT },
			},
		},
		resourcesWithOwnCategories,
		tests,
	};
};

/** The count a bucket or aggregation reports, or a refusal where it reports none. */
const countOf = (value: unknown): number => {
	if (!isRecord(value) || typeof value.doc_count !== 'number') {
		throw new Error('The provenance search did not answer a count it was asked for.');
	}

	return value.doc_count;
};

/**
 * The tests whose counts under `resource` record something: every global one, its own resource tests and its unmatched
 * filter.
 */
const testsRecordedUnder = (plan: ProvenancePlan, resource: string): ProvenanceTest[] =>
	plan.tests.filter(({ meaning }) => {
		if (meaning.kind === 'global') {
			return true;
		}

		if (meaning.kind === 'resource') {
			return meaning.resourceId === resource;
		}

		return meaning.resourceId === undefined
			? !plan.resourcesWithOwnCategories.includes(resource)
			: meaning.resourceId === resource;
	});

/**
 * The provenance entries a chunk's answer records: each resource holding a record, then each category or unmatched
 * name that a record under it matches. Where the answer is not exact, or a record holds no resource value, nothing is
 * recorded and the answer is refused.
 *
 * @param details the search's aggregations as the engine answered them, the plan that asked, and the unmatched name.
 * @throws {Error} when a record holds no resource value, when resource buckets are left uncounted, when a bucket is
 *   not keyed by a string, or when a count the plan asked for is missing.
 */
export const recordedProvenanceOf = ({
	aggregations,
	plan,
	unmatched,
}: {
	aggregations: unknown;
	plan: ProvenancePlan;
	unmatched: string;
}): string[] => {
	const answered = isRecord(aggregations) ? aggregations : {};

	if (countOf(answered[MISSING_AGGREGATION]) > 0) {
		throw new Error(
			'A record of the saved set holds no value in the resource field, so its provenance is not recorded.',
		);
	}

	const resources = answered[RESOURCES_AGGREGATION];

	if (!isRecord(resources) || !Array.isArray(resources.buckets)) {
		throw new Error('The provenance search did not answer the resources of the saved set.');
	}

	if (typeof resources.sum_other_doc_count === 'number' && resources.sum_other_doc_count > 0) {
		throw new Error('The provenance search left resource values uncounted, so it could not count them exactly.');
	}

	return resources.buckets.flatMap((bucket: unknown) => {
		const resource = isRecord(bucket) ? (bucket.key_as_string ?? bucket.key) : undefined;

		if (!isRecord(bucket) || typeof resource !== 'string') {
			throw new Error('A resource bucket of the provenance search is not keyed by a string.');
		}

		const tests = bucket[TESTS_AGGREGATION];
		const counts = isRecord(tests) && isRecord(tests.buckets) ? tests.buckets : undefined;

		if (!counts) {
			throw new Error('The provenance search did not answer the categories of a resource.');
		}

		const recorded = testsRecordedUnder(plan, resource)
			.filter(({ key }) => countOf(counts[key]) > 0)
			.map(({ meaning }) => `${resource}:${meaning.kind === 'unmatched' ? unmatched : meaning.name}`);

		return [resource, ...recorded];
	});
};
