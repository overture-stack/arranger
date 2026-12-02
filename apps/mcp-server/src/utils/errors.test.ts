import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { z as zod } from 'zod';

import { ArrangerRequestError } from '#arranger/client.js';
import { describeExecutionError, formatGraphQLError, guidanceForGraphQLErrors } from '#utils/errors.js';

const DEFAULT_GUIDANCE =
	'Review the offending field(s) with get_catalogue_fields and rebuild the filter with build_sqon, then retry.';
const DENIED_GUIDANCE =
	'This user has no access to this catalogue. Do not change the query or retry it; tell the user they do not have access.';
const UNAVAILABLE_GUIDANCE =
	'The server cannot apply its access control right now. Do not change the query; tell the user, who can try again later.';
const SERVER_PROBLEM_GUIDANCE =
	'This is a problem on the server, not in the query. Do not retry; tell the user what happened.';
const QUERY_TOO_LARGE_GUIDANCE =
	'The search engine refused the query as too large once access control was applied. Retry at most once with a smaller filter (fewer values or clauses), never the same query again; if that also fails, tell the user.';

suite('formatGraphQLError', () => {
	test('returns the bare message when no code or path is present', () => {
		assert.equal(formatGraphQLError({ message: 'Something went wrong' }), 'Something went wrong');
	});

	test('appends the extensions code and dotted path when present', () => {
		const formatted = formatGraphQLError({
			message: 'Field "name" is not defined',
			extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
			path: ['file', 'hits', 'edges'],
		});

		assert.equal(formatted, 'Field "name" is not defined [code: GRAPHQL_VALIDATION_FAILED] (at file.hits.edges)');
	});
});

suite('guidanceForGraphQLErrors', () => {
	test('gives the denial guidance for an access denial, and never the retry advice', () => {
		// Given an access denial
		const errors = [{ message: 'No access', extensions: { code: 'ACCESS_ENFORCEMENT_DENIED' } }];

		// When the guidance is chosen
		const guidance = guidanceForGraphQLErrors(errors);

		// Then the guidance forbids a retry rather than asking for a rebuilt filter
		assert.equal(guidance, DENIED_GUIDANCE);
		assert.ok(!guidance.includes('then retry'));
	});

	test('gives the unavailable guidance for ACCESS_ENFORCEMENT_UNAVAILABLE', () => {
		// Given an access control outage
		const errors = [{ message: 'Unavailable', extensions: { code: 'ACCESS_ENFORCEMENT_UNAVAILABLE' } }];

		// When the guidance is chosen
		// Then the unavailable guidance is returned
		assert.equal(guidanceForGraphQLErrors(errors), UNAVAILABLE_GUIDANCE);
	});

	test('gives the server-problem guidance for INTERNAL_SERVER_ERROR', () => {
		// Given an internal server error
		const errors = [{ message: 'Boom', extensions: { code: 'INTERNAL_SERVER_ERROR' } }];

		// When the guidance is chosen
		// Then the server-problem guidance is returned
		assert.equal(guidanceForGraphQLErrors(errors), SERVER_PROBLEM_GUIDANCE);
	});

	test('gives the bounded-retry guidance for ACCESS_ENFORCEMENT_QUERY_TOO_LARGE', () => {
		// Given a query the engine refused as too large after access control
		const errors = [{ message: 'Too large', extensions: { code: 'ACCESS_ENFORCEMENT_QUERY_TOO_LARGE' } }];

		// When the guidance is chosen
		// Then the bounded-retry guidance is returned
		assert.equal(guidanceForGraphQLErrors(errors), QUERY_TOO_LARGE_GUIDANCE);
	});

	test('gives the denial guidance when a denial is mixed with a validation failure', () => {
		// Given a response carrying a denial and a validation failure
		const errors = [
			{ message: 'Field "name" is not defined', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } },
			{ message: 'No access', extensions: { code: 'ACCESS_ENFORCEMENT_DENIED' } },
		];

		// When the guidance is chosen
		// Then the denial wins, since it takes precedence over the default
		assert.equal(guidanceForGraphQLErrors(errors), DENIED_GUIDANCE);
	});

	test('gives the default guidance for an error without a code', () => {
		// Given an error with no extensions code
		const errors = [{ message: 'Something went wrong' }];

		// When the guidance is chosen
		// Then the default guidance is returned
		assert.equal(guidanceForGraphQLErrors(errors), DEFAULT_GUIDANCE);
	});
});

suite('describeExecutionError', () => {
	test('explains a timeout and suggests narrowing the query', () => {
		const message = describeExecutionError(
			new ArrangerRequestError({ message: 'timed out', url: '/graphql', isTimeout: true }),
		);

		assert.match(message, /timed out/);
		assert.match(message, /reduce "first" or narrow the SQON/);
	});

	test('surfaces the HTTP status and the Arranger response body', () => {
		const message = describeExecutionError(
			new ArrangerRequestError({
				message: 'bad request',
				url: '/graphql',
				status: 400,
				statusText: 'Bad Request',
				body: '{"errors":[{"message":"Syntax Error"}]}',
			}),
		);

		assert.match(message, /HTTP 400 Bad Request/);
		assert.match(message, /\{"errors":\[\{"message":"Syntax Error"\}\]\}/);
	});

	test('truncates an oversized response body', () => {
		const message = describeExecutionError(
			new ArrangerRequestError({ message: 'bad request', url: '/graphql', status: 400, body: 'x'.repeat(600) }),
		);

		assert.match(message, /… \(truncated\)$/);
		assert.ok(!message.includes('x'.repeat(600)), 'expected the body to be capped before 600 characters');
	});

	test('falls back to an unreachable-server message when there is no status or timeout', () => {
		const message = describeExecutionError(
			new ArrangerRequestError({ message: 'connection refused', url: '/graphql' }),
		);

		assert.match(message, /Could not reach the Arranger server/);
	});

	test('flags an introspection schema mismatch as a version issue, not a query problem', () => {
		const { error } = zod.object({ catalogId: zod.string() }).safeParse({});
		assert.ok(error, 'expected the schema parse to fail');

		const message = describeExecutionError(error);

		assert.match(message, /did not match the expected introspection schema/);
		assert.match(message, /version mismatch/);
	});

	test('includes the message for an unrecognised error', () => {
		assert.equal(describeExecutionError(new Error('boom')), 'Unexpected error while executing the query: boom');
	});
});
