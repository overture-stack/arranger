import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { type MarkedCatalogueAccess, type UsherMarker, usherMarkerOf, usherMarkerVerdictOf } from './usherMarker.js';

suite("reading a catalogue's usher value from its indices' _meta", () => {
	(['protected', 'unprotected'] as const).forEach((value) => {
		test(`reads "usher": "${value}", beside other _meta keys`, () => {
			assert.deepEqual(usherMarkerOf({ donors: { owner: 'genomics', usher: value } }), {
				indexNames: ['donors'],
				kind: 'read',
				marker: value,
			});
		});
	});

	test('reads an index with no _meta, or _meta without the key, as unset', () => {
		assert.deepEqual(usherMarkerOf({ donors: undefined }), {
			indexNames: ['donors'],
			kind: 'read',
			marker: 'unset',
		});
		assert.deepEqual(usherMarkerOf({ donors: { owner: 'genomics' } }), {
			indexNames: ['donors'],
			kind: 'read',
			marker: 'unset',
		});
	});

	['Protected', 'PROTECTED', 'protected ', 'public', '', true, null, ['protected'], { level: 'protected' }].forEach(
		(value) => {
			test(`refuses "usher": ${JSON.stringify(value)}, naming the value and the two accepted ones`, () => {
				const reading = usherMarkerOf({ donors: { usher: value } });

				assert.deepEqual(reading, {
					indexNames: ['donors'],
					kind: 'invalid',
					reason: `index "donors" declares "usher": ${JSON.stringify(value)}, and the accepted values are "protected" or "unprotected"`,
				});
			});
		},
	);

	['Usher', 'USHER', 'uSHER'].forEach((key) => {
		test(`refuses the _meta key "${key}", naming it, even beside a valid "usher"`, () => {
			[{ [key]: 'protected' }, { [key]: 'protected', usher: 'protected' }].forEach((meta) => {
				assert.deepEqual(usherMarkerOf({ donors: meta }), {
					indexNames: ['donors'],
					kind: 'invalid',
					reason: `index "donors" holds the _meta key "${key}", which is not "usher": the key is lower case`,
				});
			});
		});
	});

	test('reads the value every index behind an alias shares', () => {
		assert.deepEqual(usherMarkerOf({ 'donors-v1': { usher: 'protected' }, 'donors-v2': { usher: 'protected' } }), {
			indexNames: ['donors-v1', 'donors-v2'],
			kind: 'read',
			marker: 'protected',
		});
	});

	test('refuses indices behind one alias that disagree, an unset one included, naming each and its value', () => {
		assert.deepEqual(
			usherMarkerOf({
				'donors-v1': { usher: 'unprotected' },
				'donors-v2': { usher: 'protected' },
				'donors-v3': undefined,
			}),
			{
				indexNames: ['donors-v1', 'donors-v2', 'donors-v3'],
				kind: 'invalid',
				reason: 'the indices its configured index covers declare different "usher" values: "donors-v1" is "unprotected", "donors-v2" is "protected", "donors-v3" is unset, and every index behind one name must declare the same value',
			},
		);
	});

	test('names every invalid index behind an alias', () => {
		const reading = usherMarkerOf({ 'donors-v1': { usher: 'yes' }, 'donors-v2': { Usher: 'protected' } });

		assert.equal(reading.kind, 'invalid');
		assert.match(
			reading.kind === 'invalid' ? reading.reason : '',
			/"donors-v1" declares .*; index "donors-v2" holds/u,
		);
	});

	test('refuses a configured index covering no index', () => {
		assert.equal(usherMarkerOf({}).kind, 'invalid');
	});
});

suite("what a catalogue's usher value asks of it", () => {
	const verdictOf = (marker: UsherMarker, access: MarkedCatalogueAccess, protectedAccountSet = true) =>
		usherMarkerVerdictOf({ access, catalogueId: 'donors', marker, protectedAccountSet });

	test('fails a protected catalogue with no auth.json', () => {
		const verdict = verdictOf('protected', 'unenforced');

		assert.equal(verdict.kind === 'refuse' && verdict.rule, 'marked_protected_without_auth_json');
	});

	test("confirms a protected, enforced catalogue's protection when the protected account is set", () => {
		assert.deepEqual(verdictOf('protected', 'enforced'), { kind: 'confirmProtection' });
	});

	test('fails a protected, enforced catalogue when the protected account is unset, naming both variables', () => {
		const verdict = verdictOf('protected', 'enforced', false);

		assert.equal(verdict.kind === 'refuse' && verdict.rule, 'marked_protected_without_protected_account');
		assert.match(
			verdict.kind === 'refuse' ? verdict.reason : '',
			/SEARCH_ENGINE_PROTECTED_USER and SEARCH_ENGINE_PROTECTED_PASSWORD are unset/u,
		);
	});

	test('serves a protected catalogue with an auth.json and no Usher settings as unconfigured, serving nothing', () => {
		assert.deepEqual(verdictOf('protected', 'unconfigured', false), { kind: 'serve' });
	});

	(['enforced', 'unconfigured'] as const).forEach((access) => {
		test(`fails an unprotected catalogue with an auth.json, ${access}`, () => {
			const verdict = verdictOf('unprotected', access);

			assert.equal(verdict.kind === 'refuse' && verdict.rule, 'marked_unprotected_with_auth_json');
		});
	});

	test('serves an unprotected catalogue with no auth.json', () => {
		assert.deepEqual(verdictOf('unprotected', 'unenforced', false), { kind: 'serve' });
	});

	(['enforced', 'unconfigured', 'unenforced'] as const).forEach((access) => {
		test(`serves an unset catalogue, ${access}, as it would be served without the value`, () => {
			assert.deepEqual(verdictOf('unset', access, false), { kind: 'serve' });
		});
	});
});
