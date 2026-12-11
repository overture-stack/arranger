/**
 * A search engine stand-in for the saved-set provenance tests. It evaluates the query clauses the router compiles a
 * filter into (`bool`, `terms`, `exists` and `match_all`), and answers the id search and the provenance search from a
 * list of documents, so a test counts records the way the engine would. Its provenance answer can be altered, to test
 * each refusal, and its provenance search can be made to fail.
 */

const valuesOf = (document, field) => {
	const value = field === '_id' ? document._id : document[field];

	return value === undefined || value === null ? [] : [value].flat();
};

/** Whether a document matches a query clause, as the engine evaluates it. */
export const matches = (query, document) => {
	if (query === undefined || Object.keys(query).length === 0 || 'match_all' in query) {
		return true;
	}

	if ('terms' in query) {
		const [field, values] = Object.entries(query.terms).find(([key]) => key !== 'boost');

		return valuesOf(document, field).some((value) => values.includes(value));
	}

	if ('exists' in query) {
		return valuesOf(document, query.exists.field).length > 0;
	}

	if ('bool' in query) {
		const { filter = [], must = [], must_not: mustNot = [], should = [] } = query.bool;
		const required = [...must, ...filter];

		return (
			required.every((clause) => matches(clause, document)) &&
			!mustNot.some((clause) => matches(clause, document)) &&
			(required.length > 0 || should.length === 0 || should.some((clause) => matches(clause, document)))
		);
	}

	throw new Error(`The engine stand-in does not evaluate the clause ${JSON.stringify(query)}.`);
};

const aggregateOne = (aggregation, documents) => {
	if ('missing' in aggregation) {
		return {
			doc_count: documents.filter((document) => valuesOf(document, aggregation.missing.field).length === 0)
				.length,
		};
	}

	if ('terms' in aggregation) {
		const { field, size } = aggregation.terms;
		const groups = documents.reduce(
			(byValue, document) =>
				valuesOf(document, field).reduce(
					(acc, value) => new Map([...acc, [value, [...(acc.get(value) ?? []), document]]]),
					byValue,
				),
			new Map(),
		);
		const ordered = [...groups.entries()].sort(([, docsA], [, docsB]) => docsB.length - docsA.length);
		const buckets = ordered.slice(0, size).map(([key, docs]) => ({
			doc_count: docs.length,
			key,
			...(aggregation.aggs ? aggregate(aggregation.aggs, docs) : {}),
		}));

		return {
			buckets,
			doc_count_error_upper_bound: 0,
			sum_other_doc_count: ordered.slice(size).reduce((total, [, docs]) => total + docs.length, 0),
		};
	}

	if ('filters' in aggregation) {
		return {
			buckets: Object.fromEntries(
				Object.entries(aggregation.filters.filters).map(([name, query]) => [
					name,
					{ doc_count: documents.filter((document) => matches(query, document)).length },
				]),
			),
		};
	}

	throw new Error(`The engine stand-in does not evaluate the aggregation ${JSON.stringify(aggregation)}.`);
};

/** The aggregations a search asks for, answered over the documents it matched. */
const aggregate = (aggs, documents) =>
	Object.fromEntries(Object.entries(aggs).map(([name, aggregation]) => [name, aggregateOne(aggregation, documents)]));

const exactShards = { _shards: { failed: 0, successful: 1, total: 1 }, timed_out: false };

/**
 * A search engine stand-in over `documents`, with the mapping its sets index reports.
 *
 * @param args.documents the records of the catalogue, each with an `_id`.
 * @param args.mapping the properties the sets index maps.
 * @param args.answer alters the body of a provenance search's answer, so a test can make it inexact.
 * @param args.searchFails whether a provenance search throws.
 */
export const provenanceEngine = ({
	answer = (body) => body,
	documents = [],
	mapping = {},
	searchFails = false,
} = {}) => {
	const searches = [];
	const indexes = [];
	const mappingReads = [];
	const client = {
		index: async (params) => {
			indexes.push(params);

			return { body: { result: 'created' } };
		},
		indices: {
			getMapping: async (params) => {
				mappingReads.push(params);

				return { body: { [params.index]: { mappings: { properties: mapping } } } };
			},
		},
		search: async (params) => {
			searches.push(params);

			const matched = documents.filter((document) => matches(params.body?.query, document));

			if (params.size === 0 && params.body?.aggs) {
				if (searchFails) {
					throw new Error('The engine stand-in refused the provenance search.');
				}

				return {
					body: answer({
						...exactShards,
						aggregations: aggregate(params.body.aggs, matched),
						hits: { hits: [], total: { relation: 'eq', value: matched.length } },
					}),
				};
			}

			return {
				body: {
					...exactShards,
					hits: {
						hits: matched.map(({ _id, ...source }) => ({ _id, _source: source, sort: [_id] })),
						total: { relation: 'eq', value: matched.length },
					},
				},
			};
		},
	};

	return { client, indexes, mappingReads, searches };
};
