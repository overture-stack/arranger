import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import {
	applyNestingPrefix,
	applyNestingPrefixToFieldNames,
	applyNestingPrefixToSqon,
	unwrapHits,
	unwrapSource,
} from './nestingPrefix.js';

suite('applyNestingPrefix', () => {
	test('prepends the prefix to a field name', () => {
		assert.equal(applyNestingPrefix('age_at_menarche', 'data'), 'data.age_at_menarche');
	});

	test('returns the field name unchanged when no prefix is configured', () => {
		assert.equal(applyNestingPrefix('age_at_menarche', undefined), 'age_at_menarche');
	});

	test('returns the field name unchanged for an empty-string prefix', () => {
		assert.equal(applyNestingPrefix('age_at_menarche', ''), 'age_at_menarche');
	});

	test('returns undefined unchanged when there is no field name', () => {
		assert.equal(applyNestingPrefix(undefined, 'data'), undefined);
	});
});

suite('applyNestingPrefixToFieldNames', () => {
	test('prepends the prefix to every field name in the list', () => {
		assert.deepEqual(applyNestingPrefixToFieldNames(['biomarker', 'comorbidity'], 'data'), [
			'data.biomarker',
			'data.comorbidity',
		]);
	});

	test('returns the list unchanged when no prefix is configured', () => {
		const fieldNames = ['biomarker'];
		assert.equal(applyNestingPrefixToFieldNames(fieldNames, undefined), fieldNames);
	});
});

suite('applyNestingPrefixToSqon', () => {
	test('prefixes a leaf filter\'s fieldName', () => {
		const sqon = { op: 'in', pivot: null, content: { fieldName: 'age_at_menarche', value: [10] } };

		assert.deepEqual(applyNestingPrefixToSqon(sqon, 'data'), {
			op: 'in',
			pivot: null,
			content: { fieldName: 'data.age_at_menarche', value: [10] },
		});
	});

	test('prefixes every fieldName in a wildcard filter\'s fieldNames list', () => {
		const sqon = { op: 'filter', content: { fieldNames: ['biomarker.alc', 'bmi'], value: 'x' } };

		assert.deepEqual(applyNestingPrefixToSqon(sqon, 'data').content.fieldNames, [
			'data.biomarker.alc',
			'data.bmi',
		]);
	});

	test('recurses into a group filter\'s content array, prefixing every leaf', () => {
		const sqon = {
			op: 'and',
			pivot: null,
			content: [
				{ op: 'in', pivot: null, content: { fieldName: 'bmi', value: [1] } },
				{ op: 'in', pivot: null, content: { fieldName: 'biomarker.alc', value: [2] } },
			],
		};

		const result = applyNestingPrefixToSqon(sqon, 'data');

		assert.equal(result.content[0].content.fieldName, 'data.bmi');
		assert.equal(result.content[1].content.fieldName, 'data.biomarker.alc');
	});

	test('prefixes a real pivot value, but leaves the root pivot "." untouched', () => {
		const rootSqon = { op: 'and', pivot: '.', content: [] };
		const nestedSqon = { op: 'and', pivot: 'biomarker', content: [] };

		assert.equal(applyNestingPrefixToSqon(rootSqon, 'data').pivot, '.');
		assert.equal(applyNestingPrefixToSqon(nestedSqon, 'data').pivot, 'data.biomarker');
	});

	test('leaves a null pivot as null', () => {
		const sqon = { op: 'in', pivot: null, content: { fieldName: 'bmi', value: [1] } };

		assert.equal(applyNestingPrefixToSqon(sqon, 'data').pivot, null);
	});

	test('returns the sqon unchanged when no prefix is configured', () => {
		const sqon = { op: 'in', content: { fieldName: 'bmi', value: [1] } };

		assert.equal(applyNestingPrefixToSqon(sqon, undefined), sqon);
	});

	test('returns a falsy sqon unchanged', () => {
		assert.equal(applyNestingPrefixToSqon(null, 'data'), null);
	});
});

suite('unwrapSource', () => {
	test('merges a single-level envelope\'s own properties onto the top level', () => {
		const source = { data: { age_at_menarche: 12, bmi: 24.5 }, entityName: 'donor' };

		assert.deepEqual(unwrapSource(source, 'data'), {
			data: { age_at_menarche: 12, bmi: 24.5 },
			entityName: 'donor',
			age_at_menarche: 12,
			bmi: 24.5,
		});
	});

	test('walks a dotted, multi-level prefix', () => {
		const source = { envelope: { payload: { bmi: 24.5 } } };

		assert.deepEqual(unwrapSource(source, 'envelope.payload'), {
			envelope: { payload: { bmi: 24.5 } },
			bmi: 24.5,
		});
	});

	test('returns the source unchanged when no prefix is configured', () => {
		const source = { bmi: 24.5 };
		assert.equal(unwrapSource(source, undefined), source);
	});

	test('returns the source unchanged when the configured prefix is not found', () => {
		const source = { bmi: 24.5 };
		assert.equal(unwrapSource(source, 'data'), source);
	});

	test('returns undefined unchanged when there is no source', () => {
		assert.equal(unwrapSource(undefined, 'data'), undefined);
	});
});

suite('unwrapHits', () => {
	test('unwraps every hit\'s _source in a hits response', () => {
		const hits = {
			hits: [
				{ _id: '1', _source: { data: { bmi: 24.5 } } },
				{ _id: '2', _source: { data: { bmi: 30 } } },
			],
			total: { value: 2 },
		};

		const result = unwrapHits(hits, 'data');

		assert.deepEqual(result?.hits[0]?._source, { data: { bmi: 24.5 }, bmi: 24.5 });
		assert.deepEqual(result?.hits[1]?._source, { data: { bmi: 30 }, bmi: 30 });
		assert.equal(result?.total.value, 2);
	});

	test('returns hits unchanged when no prefix is configured', () => {
		const hits = { hits: [{ _id: '1', _source: { bmi: 24.5 } }] };
		assert.equal(unwrapHits(hits, undefined), hits);
	});

	test('returns undefined unchanged when there are no hits', () => {
		assert.equal(unwrapHits(undefined, 'data'), undefined);
	});
});

suite('applyNestingPrefix with root fields', () => {
	test('resolves a root field, written with its _ marker, to its engine path without the prefix', () => {
		// Given a catalogue whose record holds systemId beside its data envelope
		// When Arranger names the root field as _systemId
		// Then the engine path is systemId, with no envelope prefix
		assert.equal(applyNestingPrefix('_systemId', 'data', ['systemId']), 'systemId');
	});

	test('resolves a dotted path under a root object field to its engine path without the prefix', () => {
		// Given a root field organization that is an object
		// When Arranger names one of its children as _organization.name
		// Then the engine path is organization.name
		assert.equal(applyNestingPrefix('_organization.name', 'data', ['organization']), 'organization.name');
	});

	test('prefixes an underscore-led name that is not a root field', () => {
		// Given a catalogue whose envelope holds a field named _version_tag
		// When Arranger names it _version_tag, and systemId is the only root field
		// Then the name takes the envelope prefix as before
		assert.equal(applyNestingPrefix('_version_tag', 'data', ['systemId']), 'data._version_tag');
	});

	test('prefixes an envelope field as before when root fields exist', () => {
		// Given a catalogue with a root field systemId
		// When Arranger names an envelope field age_at_menarche
		// Then the name takes the envelope prefix
		assert.equal(applyNestingPrefix('age_at_menarche', 'data', ['systemId']), 'data.age_at_menarche');
	});

	test('passes the engine _id field through unchanged under a prefix', () => {
		// Given a catalogue with an envelope prefix
		// When a filter, sort or aggregation names _id
		// Then the engine's own id is used, not data._id
		assert.equal(applyNestingPrefix('_id', 'data', []), '_id');
	});
});

suite('applyNestingPrefixToSqon with root fields', () => {
	test('keeps a filter on _id unprefixed, as the engine id', () => {
		// Given a filter on the engine's _id
		// When the prefix is applied
		// Then fieldName stays _id
		const sqon = { op: 'in', pivot: null, content: { fieldName: '_id', value: ['DO_1'] } };

		assert.deepEqual(applyNestingPrefixToSqon(sqon, 'data', []).content.fieldName, '_id');
	});

	test('resolves a filter on a root field to its engine path', () => {
		// Given a filter on _systemId, a root field
		// When the prefix is applied
		// Then fieldName becomes systemId
		const sqon = { op: 'in', pivot: null, content: { fieldName: '_systemId', value: ['YTPR2SY6'] } };

		assert.deepEqual(applyNestingPrefixToSqon(sqon, 'data', ['systemId']), {
			op: 'in',
			pivot: null,
			content: { fieldName: 'systemId', value: ['YTPR2SY6'] },
		});
	});

	test('resolves every root field in a fieldNames list while prefixing the envelope fields', () => {
		// Given a wildcard filter over an envelope field and a root field
		// When the prefix is applied
		// Then each name resolves by its own kind
		const sqon = { op: 'filter', content: { fieldNames: ['_organization', 'bmi'], value: 'x' } };

		assert.deepEqual(applyNestingPrefixToSqon(sqon, 'data', ['organization']).content.fieldNames, [
			'organization',
			'data.bmi',
		]);
	});
});

suite('unwrapSource with root fields', () => {
	test('exposes each root field in the node as _name, beside the envelope fields merged as before', () => {
		// Given a record with an envelope data and root fields systemId and organization
		const source = {
			entityName: 'donor',
			data: { age: 40 },
			organization: 'OICR',
			isValid: true,
			systemId: 'YTPR2SY6',
		};

		// When the source is unwrapped with those root fields
		// Then the node holds the envelope fields, the root fields as _systemId and _organization,
		// and the raw root fields beside them, since nothing already in the source is removed
		assert.deepEqual(unwrapSource(source, 'data', ['systemId', 'organization']), {
			entityName: 'donor',
			data: { age: 40 },
			age: 40,
			organization: 'OICR',
			_organization: 'OICR',
			isValid: true,
			systemId: 'YTPR2SY6',
			_systemId: 'YTPR2SY6',
		});
	});

	test('leaves the source unchanged when no root fields are named', () => {
		// Given a source under an envelope
		// When no root fields are passed
		// Then the result is the envelope merge alone, as before
		const source = { data: { age: 40 }, systemId: 'YTPR2SY6' };

		assert.deepEqual(unwrapSource(source, 'data', []), { data: { age: 40 }, age: 40, systemId: 'YTPR2SY6' });
	});
});

suite('unwrapHits with root fields', () => {
	test('unwraps root fields in every hit', () => {
		// Given two hits, each with a root systemId
		const hits = {
			hits: [
				{ _id: 'a', _source: { data: { age: 1 }, systemId: 'S1' } },
				{ _id: 'b', _source: { data: { age: 2 }, systemId: 'S2' } },
			],
		};

		// When unwrapped with systemId as a root field
		// Then each node carries its own _systemId
		const unwrapped = unwrapHits(hits, 'data', ['systemId']);

		assert.deepEqual(
			(unwrapped?.hits ?? []).map((hit) => hit._source?.['_systemId']),
			['S1', 'S2'],
		);
	});
});


suite('root-field resolution: mutants and fail-closed', () => {
	test('resolves _systemId to the envelope-free name only for the exact root field, not a root field it starts with', () => {
		// Given a root field named system, and an underscore name _systemId that merely starts with it
		// When _systemId is resolved under the data prefix
		// Then it takes the prefix, since systemId is not a root field
		assert.equal(applyNestingPrefix('_systemId', 'data', ['system']), 'data._systemId');
	});

	test('resolves a plain systemId in a prefixed catalogue to the envelope path, never to the root field', () => {
		// Given a root field systemId, and a plain name systemId
		// When the plain name is resolved under the data prefix
		// Then it resolves to data.systemId, since only _systemId names the root field
		assert.equal(applyNestingPrefix('systemId', 'data', ['systemId']), 'data.systemId');
	});

	test('resolves a pivot naming a root field to its engine path without the prefix', () => {
		// Given a nested filter whose pivot names the root field _systemId
		const sqon = { op: 'and', pivot: '_systemId', content: [] };

		// When the prefix is applied
		// Then the pivot is the root field's engine path
		assert.equal(applyNestingPrefixToSqon(sqon, 'data', ['systemId']).pivot, 'systemId');
	});

	test('resolves a dotted path under a root object, _organization.child, to organization.child', () => {
		// Given a root object organization with a child name
		// When a filter names _organization.name under the data prefix
		// Then it resolves to organization.name
		const sqon = { op: 'in', content: { fieldName: '_organization.name', value: ['OICR'] } };

		assert.equal(applyNestingPrefixToSqon(sqon, 'data', ['organization']).content.fieldName, 'organization.name');
	});

	test('throws naming the field when a prefixed catalogue has no root fields to resolve an underscore name against', () => {
		// Given a prefixed catalogue whose root field names are missing from its config
		// When an underscore name is resolved
		// Then resolution fails rather than sending _organization to data._organization
		assert.throws(
			() => applyNestingPrefix('_organization', 'data', undefined),
			(error: unknown) =>
				error instanceof Error && /_organization/.test(error.message) && /root fields are unknown/.test(error.message),
		);
	});

	test('still resolves _id and plain names under a prefix when the root field names are missing', () => {
		// Given a prefixed catalogue whose root field names are missing
		// When the engine id and a plain name are resolved
		// Then neither throws, since neither is a root field name
		assert.equal(applyNestingPrefix('_id', 'data', undefined), '_id');
		assert.equal(applyNestingPrefix('bmi', 'data', undefined), 'data.bmi');
	});

	test('throws from a server-side filter naming an underscore field, so a not-in deny cannot become an allow', () => {
		// Given a prefixed catalogue with no root field names, and a server-side not-in on _organization
		const sqon = { op: 'and', content: [{ op: 'not-in', content: { fieldName: '_organization', value: ['X'] } }] };

		// When the filter is applied to the prefix
		// Then it throws, rather than rewriting the field to data._organization
		assert.throws(() => applyNestingPrefixToSqon(sqon, 'data', undefined), /_organization/);
	});

	test('resolves _systemId unchanged in a catalogue without a prefix, as main does', () => {
		// Given a catalogue with no envelope, whose fields include no underscore names
		// When _systemId is resolved, with no root field names or an empty list
		// Then it is returned as _systemId, and a filter on it is left as written
		assert.equal(applyNestingPrefix('_systemId', undefined, undefined), '_systemId');
		assert.equal(applyNestingPrefix('_systemId', undefined, []), '_systemId');
		const sqon = { op: 'in', content: { fieldName: '_systemId', value: ['SYS1'] } };
		assert.equal(applyNestingPrefixToSqon(sqon, undefined, []), sqon);
	});

	test('does not throw for an underscore name when no prefix is configured', () => {
		// Given a catalogue with no envelope and no root field names
		// When an underscore name is resolved
		// Then it is returned unchanged, as before
		assert.equal(applyNestingPrefix('_version', undefined, undefined), '_version');
	});
});
