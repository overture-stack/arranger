import { sanitizeGraphqlFlatName } from '@overture-stack/arranger-types/tools';
import { JSONPath } from 'jsonpath-plus';
import { capitalize, flatMap, isArray, isEmpty } from 'lodash-es';

import { withQuery } from '#Query.js';
import { DEBUG } from '#utils/config.js';
import splitString from '#utils/splitString.js';

const isValidValue = (value) => value?.trim()?.length > 1;

export const decorateFieldWithColumnsState = ({ tableConfigs, fieldName }) => {
	if (fieldName) {
		const columnsStateField =
			tableConfigs?.columns?.find((column) => column.fieldName === fieldName) ||
			tableConfigs?.columns?.find((column) => column.fieldName === tableConfigs.rowIdFieldName) ||
			{};

		const splitFieldName = fieldName?.split?.('.');

		return {
			...columnsStateField,
			gqlField: sanitizeGraphqlFlatName(fieldName),
			jsonPath: `$..${splitFieldName?.length === 1 ? fieldName : splitFieldName.slice(-1)}`,
			query: columnsStateField.query || fieldName,
		};
	}

	DEBUG && console.info('Could not find fieldName to use for QuickSearch');

	return null;
};

const isMatching = ({ value = '', searchText = '', exact = false, who }) => {
	return exact ? value === searchText : value.toLowerCase().includes(searchText.toLowerCase());
};

// Builds the options `Query` (via `withQuery`) fetches with. `url: apiUrl` matters: without it,
// this request falls back to the fetcher's own unscoped default, ignoring `catalogue` scoping
// entirely, the same bug already found and fixed in `aggregations/AggsQuery.jsx`.
export const getQuickSearchQueryOptions = ({
	apiUrl,
	displayField,
	documentType,
	queryCallback,
	searchFields,
	searchText,
	size = 5,
	sqon,
}) => {
	return {
		callback: queryCallback,
		debounceTime: 300,
		endpointTag: 'Arranger-QuickSearch',
		query: `query ${capitalize(documentType)}QuickSearchResults($sqon: JSON, $size: Int) {
			${documentType} {
				hits(filters: $sqon, first: $size) {
				total
				edges {
					node {
					${!isEmpty(displayField?.query) ? `primaryKey: ${displayField?.query}` : ''}
					${searchFields
				?.filter?.((field) => field.gqlField && field.query)
				.map?.((field) => `${field.gqlField}: ${field.query}`)
				.join?.('\n') || ''
			}
					}
				}
				}
			}
			}
		`,
		shouldFetch: isValidValue(searchText) && (searchFields || []).length,
		url: apiUrl,
		variables: { size, sqon },
	};
};

// Derives the parts of the search text, and the SQON that searches for them, from the props given.
const getSearchProps = ({
	exact,
	searchFields,
	searchLowercase,
	searchText,
	searchTextDelimiters,
	searchTextParts = splitString({
		split: searchTextDelimiters,
		str: searchText,
	}).map((part) => (searchLowercase ? part.toLowerCase() : part)),
}) => {
	return {
		searchTextParts,
		sqon: {
			content: exact
				? searchFields?.map(({ fieldName }) => ({
					content: {
						fieldName,
						value: searchTextParts,
					},
					op: 'in',
				}))
				: searchTextParts.map((part) => ({
					content: {
						fieldNames: searchFields?.map((field) => field.fieldName || field),
						value: `*${part}*`,
					},
					op: 'wildcard',
				})),
			op: 'or',
		},
	};
};

// Derives the results, grouped by field and flat, from the `response` that `withQuery` adds.
const getResultsProps = ({
	displayField,
	documentType,
	exact,
	isNewSearch,
	response: { data, loading },
	searchFields,
	searchResultsByEntity: givenSearchResultsByEntity,
	searchText,
	searchTextParts,
}) => {
	const searchResultsByEntity =
		givenSearchResultsByEntity ||
		searchFields?.map((field) => {
			return {
				...field,
				results: data?.[documentType]?.hits?.edges
					?.map(({ node }) => {
						const primaryKey =
							typeof node.primaryKey === 'string'
								? node.primaryKey
								: JSONPath({
									json: node.primaryKey,
									path: displayField.jsonPath
								})[0];
						const result = field?.jsonPath &&
							JSONPath({
								json: node,
								path: field.jsonPath,
							});

						return {
							primaryKey,
							entityName: field.entityName,
							...searchTextParts?.reduce(
								(acc, part) => {
									if (isArray(result)) {
										const r = result.find((value) => {
											return value ? isMatching({ value, searchText: part, exact }) : value;
										});

										if (r) {
											return { input: part, result: r };
										}
										return acc;
									}

									if (result && isMatching({ value: result, searchText: part, exact })) {
										return { input: part, result };
									}

									return acc;
								},
								{ input: '', result: '' },
							),
						};
					})
					?.filter((x) => isValidValue(searchText) && x.input),
			};
		}) ||
		[];

	return {
		searchResultsByEntity,
		searchResultsLoading: isNewSearch || loading,
		searchResults: flatMap(
			searchResultsByEntity
				?.filter((value) => value?.results?.length)
				?.map(({ entityName, field, results }) =>
					results?.map(({ input, primaryKey, result }) => ({
						entityName,
						field,
						input,
						primaryKey,
						result,
					})),
				),
		),
	};
};

const QuickSearchQuery = ({
	apiFetcher,
	mapResults = () => ({}),
	render,
	searchResults,
	searchResultsByEntity,
	searchResultsLoading,
	searchTextParts,
	sqon,
}) => {
	const props = {
		apiFetcher,
		loading: searchResultsLoading,
		results: searchResults,
		resultsByEntity: searchResultsByEntity,
		searchTextParts,
		sqon,
	};

	return render({ ...props, ...mapResults(props) });
};

// Hands `QuickSearchQuery` the results derived from the response `withQuery` adds.
const QuickSearchQueryWithResults = (props) => (
	<QuickSearchQuery
		{...props}
		{...getResultsProps(props)}
	/>
);

const QuickSearchQueryWithResponse = withQuery(getQuickSearchQueryOptions)(QuickSearchQueryWithResults);

/**
 * Searches `searchFields` for each part of `searchText`, split on `searchTextDelimiters`, and hands `render` the results,
 * the `sqon` that searched for them and whether they are still `loading`.
 */
const EnhancedQuickSearchQuery = (props) => (
	<QuickSearchQueryWithResponse
		{...props}
		{...getSearchProps(props)}
	/>
);

export default EnhancedQuickSearchQuery;
