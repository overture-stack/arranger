import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import Query, { withQuery } from './Query.js';

// Renders Query once on the server, where no effect runs, and returns what it handed to `render`.
const firstRenderState = (props) => {
	const states = [];

	renderToStaticMarkup(
		createElement(Query, {
			query: 'query { donor { hits { total } } }',
			render: (given) => {
				states.push(given);
				return null;
			},
			...props,
		}),
	);

	return states[0];
};

describe('Query', () => {
	it('fetches unless told otherwise, so it first renders as loading', () => {
		expect(firstRenderState({}).loading).toBe(true);
	});

	it('fetches when shouldFetch is undefined, as when it is left out', () => {
		expect(firstRenderState({ shouldFetch: undefined }).loading).toBe(true);
	});

	it('does not fetch when shouldFetch is false, so it first renders as not loading', () => {
		expect(firstRenderState({ shouldFetch: false }).loading).toBe(false);
	});
});

describe('withQuery', () => {
	it('hands the query state to the wrapped component under `response`, beside its own props', () => {
		const seen = [];
		const Probe = (props) => {
			seen.push(props);
			return null;
		};
		const WithQuery = withQuery(() => ({ shouldFetch: false }))(Probe);

		renderToStaticMarkup(createElement(WithQuery, { own: 'kept' }));

		expect(seen[0].own).toBe('kept');
		expect(seen[0].response).toEqual({ data: null, error: null, loading: false });
	});
});
