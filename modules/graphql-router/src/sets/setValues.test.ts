import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { setValuesFieldOf, setValuesTermsOf } from './setValues.js';

suite('setValuesFieldOf', () => {
	test("matches a set saved by _id on the engine's own _id, under a prefix", () => {
		assert.equal(setValuesFieldOf({ fieldName: '_id', nestingPrefix: 'data', rootFieldNames: [] }), '_id');
	});

	test('reads an envelope path under the prefix', () => {
		assert.equal(
			setValuesFieldOf({ fieldName: 'donor_id', nestingPrefix: 'data', rootFieldNames: ['systemId'] }),
			'data.donor_id',
		);
	});

	test('reads a listed root field _name at name, beside the envelope', () => {
		assert.equal(
			setValuesFieldOf({ fieldName: '_systemId', nestingPrefix: 'data', rootFieldNames: ['systemId'] }),
			'systemId',
		);
	});

	test('refuses a root field the catalogue does not list, naming it', () => {
		assert.throws(
			() =>
				setValuesFieldOf({
					fieldName: '_organization',
					nestingPrefix: 'data',
					rootFieldNames: ['systemId'],
					unlistedRootFieldNames: ['organization'],
				}),
			{ name: 'RootFieldResolutionError', message: /"_organization".*does not list in rootFields/u },
		);
	});

	test('leaves a path as it is without a prefix', () => {
		assert.equal(setValuesFieldOf({ fieldName: 'donor_id', nestingPrefix: undefined }), 'donor_id');
	});
});

suite('setValuesTermsOf', () => {
	test("builds the terms clause on a listed root field's own path", () => {
		assert.deepEqual(
			setValuesTermsOf({
				fieldName: '_systemId',
				nestingPrefix: 'data',
				rootFieldNames: ['systemId'],
				values: ['S1', 'S2'],
			}),
			{ terms: { systemId: ['S1', 'S2'] } },
		);
	});
});
