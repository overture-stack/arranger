import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import QuickSearchQuery, { getQuickSearchQueryOptions } from './QuickSearchQuery.js';

describe('getQuickSearchQueryOptions', () => {
	it('passes apiUrl through as url, so QuickSearch queries reach the same catalogue-scoped base as the rest of the provider', () => {
		const options = getQuickSearchQueryOptions({
			apiUrl: 'https://arranger-search.dev.overture.bio/donor',
			documentType: 'donor',
			queryCallback: () => {},
			searchFields: [{ fieldName: 'name', gqlField: 'name', query: 'name' }],
			searchText: 'ab',
		});

		expect(options.url).toBe('https://arranger-search.dev.overture.bio/donor');
	});

	it('passes url as undefined when apiUrl is omitted (single-catalogue mode)', () => {
		const options = getQuickSearchQueryOptions({
			documentType: 'donor',
			queryCallback: () => {},
			searchFields: [{ fieldName: 'name', gqlField: 'name', query: 'name' }],
			searchText: 'ab',
		});

		expect(options.url).toBeUndefined();
	});

	it('only sets shouldFetch when the search text is long enough and search fields exist, unaffected by apiUrl', () => {
		const tooShort = getQuickSearchQueryOptions({
			apiUrl: 'https://example.com',
			documentType: 'donor',
			searchFields: [{ fieldName: 'name', gqlField: 'name', query: 'name' }],
			searchText: 'a',
		});
		const noFields = getQuickSearchQueryOptions({
			apiUrl: 'https://example.com',
			documentType: 'donor',
			searchFields: [],
			searchText: 'ab',
		});
		const valid = getQuickSearchQueryOptions({
			apiUrl: 'https://example.com',
			documentType: 'donor',
			searchFields: [{ fieldName: 'name', gqlField: 'name', query: 'name' }],
			searchText: 'ab',
		});

		expect(tooShort.shouldFetch).toBeFalsy();
		expect(noFields.shouldFetch).toBeFalsy();
		expect(valid.shouldFetch).toBeTruthy();
	});
});

// Renders the default export once on the server, where no effect runs, and returns what it handed to `render`.
const firstRenderProps = (props) => {
	const seen = [];

	renderToStaticMarkup(
		createElement(QuickSearchQuery, {
			displayField: { fieldName: 'donor.id', jsonPath: '$..id', query: 'donor.id' },
			documentType: 'donor',
			searchFields: [
				{ fieldName: 'donor.name', gqlField: 'donor__name', jsonPath: '$..name', query: 'donor.name' },
			],
			render: (given) => {
				seen.push(given);
				return null;
			},
			...props,
		}),
	);

	return seen[0];
};

describe('QuickSearchQuery', () => {
	it('splits the search text on the delimiters and searches each part with a wildcard across every field', () => {
		const { searchTextParts, sqon } = firstRenderProps({ searchText: 'ab,cd', searchTextDelimiters: [','] });

		expect(searchTextParts).toEqual(['ab', 'cd']);
		expect(sqon).toEqual({
			content: [
				{ content: { fieldNames: ['donor.name'], value: '*ab*' }, op: 'wildcard' },
				{ content: { fieldNames: ['donor.name'], value: '*cd*' }, op: 'wildcard' },
			],
			op: 'or',
		});
	});

	it('searches each field for the whole parts when the match must be exact', () => {
		const { sqon } = firstRenderProps({ exact: true, searchText: 'ab,cd', searchTextDelimiters: [','] });

		expect(sqon).toEqual({
			content: [{ content: { fieldName: 'donor.name', value: ['ab', 'cd'] }, op: 'in' }],
			op: 'or',
		});
	});

	it('lowercases the parts only when asked to', () => {
		expect(firstRenderProps({ searchText: 'AB', searchLowercase: true }).searchTextParts).toEqual(['ab']);
		expect(firstRenderProps({ searchText: 'AB' }).searchTextParts).toEqual(['AB']);
	});

	it('reports loading while a search that will run waits for its response, and not for text too short to run', () => {
		expect(firstRenderProps({ searchText: 'ab' }).loading).toBeTruthy();
		expect(firstRenderProps({ searchText: 'a' }).loading).toBeFalsy();
	});
});
