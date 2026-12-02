import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import buildQuery from '#middleware/buildQuery/index.js';
import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';

const serverSideOnOrganization = { op: 'in', content: { fieldName: '_organization', value: ['x'] } };

suite('buildQuery passes the unlisted root names to resolution', () => {
	test('Given an unlisted root field in a filter, When compiled, Then it fails closed with a plain Error, not a prefixed path', () => {
		assert.throws(
			() =>
				buildQuery({
					filters: serverSideOnOrganization,
					nestingPrefix: 'data',
					rootFieldNames: ['systemId'],
					unlistedRootFieldNames: ['organization'],
				}),
			(error) =>
				error instanceof Error &&
				!(error instanceof InvalidFilterError) &&
				/does not list in rootFields/.test(error.message),
		);
	});

	test('Given a listed root field in a filter, When compiled, Then it resolves to the raw name', () => {
		const query = buildQuery({
			filters: { op: 'in', content: { fieldName: '_systemId', value: ['S-1'] } },
			nestingPrefix: 'data',
			rootFieldNames: ['systemId'],
			unlistedRootFieldNames: ['organization'],
		});

		assert.ok(JSON.stringify(query).includes('"systemId"'));
		assert.equal(JSON.stringify(query).includes('data._systemId'), false);
	});
});
