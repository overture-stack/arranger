import assert from 'node:assert';
import { suite, test } from 'node:test';

import includeEverything from '#accessControl/includeEverything.js';
import buildAggregations from '#middleware/buildAggregations/index.js';
import buildQuery from '#middleware/buildQuery/index.js';

/** The access-control query of a catalogue without access control: the compiled allow-all sentinel. */
const ALLOW_EVERYTHING_QUERY = buildQuery({ filters: includeEverything({}) });

suite('middleware/buildAggregations', () => {
	test('1.buildAggregations should handle nested aggregations', () => {
		const nestedFieldNames = [
			'annotations',
			'associated_entities',
			'cases',
			'cases.annotations',
			'cases.diagnoses',
			'cases.diagnoses.treatments',
			'cases.exposures',
			'cases.family_histories',
			'cases.samples',
			'cases.samples.annotations',
			'cases.samples.portions',
			'cases.samples.portions.analytes',
			'cases.samples.portions.analytes.aliquots',
			'cases.samples.portions.analytes.aliquots.annotations',
			'cases.samples.portions.analytes.annotations',
			'cases.samples.portions.annotations',
			'cases.samples.portions.slides',
			'cases.samples.portions.slides.annotations',
			'downstream_analyses',
			'downstream_analyses.output_files',
			'index_files',
			'metadata_files',
		];

		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				access: { buckets: { key: {} } },
				cases__samples__portions__is_ffpe: { buckets: { key: {} } },
				cases__samples__portions__slides__annotations__category: {
					buckets: { key: {} },
				},
				cases__samples__portions__slides__annotations__notes: {
					buckets: { key: {} },
				},
			},
			nestedFieldNames,
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon: null,
		};

		const expectedOutput = {
			access: { terms: { field: 'access', size: 300000 } },
			'access:missing': { missing: { field: 'access' } },
			'cases.samples.portions.is_ffpe:nested': {
				nested: { path: 'cases' },
				aggs: {
					'cases.samples.portions.is_ffpe:nested': {
						nested: { path: 'cases.samples' },
						aggs: {
							'cases.samples.portions.is_ffpe:nested': {
								nested: { path: 'cases.samples.portions' },
								aggs: {
									'cases.samples.portions.is_ffpe:missing': {
										aggs: { rn: { reverse_nested: {} } },
										missing: { field: 'cases.samples.portions.is_ffpe' },
									},
									'cases.samples.portions.is_ffpe': {
										aggs: { rn: { reverse_nested: {} } },
										terms: {
											field: 'cases.samples.portions.is_ffpe',
											size: 300000,
										},
									},
								},
							},
						},
					},
				},
			},
			'cases.samples.portions.slides.annotations.notes:nested': {
				nested: { path: 'cases' },
				aggs: {
					'cases.samples.portions.slides.annotations.notes:nested': {
						nested: { path: 'cases.samples' },
						aggs: {
							'cases.samples.portions.slides.annotations.notes:nested': {
								nested: { path: 'cases.samples.portions' },
								aggs: {
									'cases.samples.portions.slides.annotations.notes:nested': {
										nested: { path: 'cases.samples.portions.slides' },
										aggs: {
											'cases.samples.portions.slides.annotations.notes:nested': {
												nested: {
													path: 'cases.samples.portions.slides.annotations',
												},
												aggs: {
													'cases.samples.portions.slides.annotations.notes:missing': {
														aggs: { rn: { reverse_nested: {} } },
														missing: {
															field: 'cases.samples.portions.slides.annotations.notes',
														},
													},
													'cases.samples.portions.slides.annotations.notes': {
														aggs: { rn: { reverse_nested: {} } },
														terms: {
															field: 'cases.samples.portions.slides.annotations.notes',
															size: 300000,
														},
													},
												},
											},
										},
									},
								},
							},
						},
					},
				},
			},
			'cases.samples.portions.slides.annotations.category:nested': {
				nested: { path: 'cases' },
				aggs: {
					'cases.samples.portions.slides.annotations.category:nested': {
						nested: { path: 'cases.samples' },
						aggs: {
							'cases.samples.portions.slides.annotations.category:nested': {
								nested: { path: 'cases.samples.portions' },
								aggs: {
									'cases.samples.portions.slides.annotations.category:nested': {
										nested: { path: 'cases.samples.portions.slides' },
										aggs: {
											'cases.samples.portions.slides.annotations.category:nested': {
												nested: {
													path: 'cases.samples.portions.slides.annotations',
												},
												aggs: {
													'cases.samples.portions.slides.annotations.category:missing': {
														aggs: { rn: { reverse_nested: {} } },
														missing: {
															field: 'cases.samples.portions.slides.annotations.category',
														},
													},
													'cases.samples.portions.slides.annotations.category': {
														aggs: { rn: { reverse_nested: {} } },
														terms: {
															field: 'cases.samples.portions.slides.annotations.category',
															size: 300000,
														},
													},
												},
											},
										},
									},
								},
							},
						},
					},
				},
			},
		};

		const actualOutput = buildAggregations(input);

		assert.deepEqual(actualOutput, expectedOutput);
	});

	test('2.a nested facet not filtering itself, whose only conjunct names its own field, counts every permitted document', () => {
		// Given a facet on a nested field, and a client filter naming only that field
		const nestedFieldNames = ['participants'];
		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				participants__kf_id: { buckets: { key: {} } },
			},
			nestedFieldNames,
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon: {
				content: [
					{
						content: {
							fieldName: 'participants.kf_id',
							value: ['PT_87QW2JKA'],
						},
						op: 'in',
					},
				],
				op: 'and',
			},
		};

		// When the facet is built
		const actualOutput = buildAggregations(input);

		// Then it is counted apart from the search query under the access query alone, and its level is not narrowed
		assert.deepEqual(actualOutput, {
			'participants.kf_id:global': {
				global: {},
				aggs: {
					'participants.kf_id:filtered': {
						filter: ALLOW_EVERYTHING_QUERY,
						aggs: {
							'participants.kf_id:nested': {
								nested: { path: 'participants' },
								aggs: {
									'participants.kf_id:missing': {
										aggs: { rn: { reverse_nested: {} } },
										missing: { field: 'participants.kf_id' },
									},
									'participants.kf_id': {
										aggs: { rn: { reverse_nested: {} } },
										terms: { field: 'participants.kf_id', size: 300000 },
									},
								},
							},
						},
					},
				},
			},
		});
	});

	test('2b.buildAggregations applies a configured nestingPrefix to ES field paths while keeping response keys clean', () => {
		// Given a catalogue under a nesting prefix, a facet on a nested field, and a client filter naming only that field
		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				biomarker__alc: { buckets: { key: {} } },
			},
			nestedFieldNames: ['biomarker'],
			nestingPrefix: 'data',
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon: {
				content: [
					{
						content: {
							fieldName: 'biomarker.alc',
							value: ['5'],
						},
						op: 'in',
					},
				],
				op: 'and',
			},
		};

		// When the facet is built
		const actualOutput = buildAggregations(input);

		// Then every engine path carries the prefix, and every response key stays clean
		assert.deepEqual(actualOutput, {
			'biomarker.alc:global': {
				global: {},
				aggs: {
					'biomarker.alc:filtered': {
						filter: ALLOW_EVERYTHING_QUERY,
						aggs: {
							'biomarker.alc:nested': {
								nested: { path: 'data.biomarker' },
								aggs: {
									'biomarker.alc:missing': {
										aggs: { rn: { reverse_nested: {} } },
										missing: { field: 'data.biomarker.alc' },
									},
									'biomarker.alc': {
										aggs: { rn: { reverse_nested: {} } },
										terms: { field: 'data.biomarker.alc', size: 300000 },
									},
								},
							},
						},
					},
				},
			},
		});
	});

	test("2c.buildAggregations wraps a nested-within-nested field at each level, keeping an empty group as every item's filter", () => {
		// Given a facet two nested levels down, under a prefix, and an empty and as the client filter
		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				treatment__chemotherapy__drug_name: { buckets: { key: {} } },
			},
			nestedFieldNames: ['treatment', 'treatment.chemotherapy'],
			nestingPrefix: 'data',
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon: { op: 'and', content: [] },
		};

		// When the facet is built
		const actualOutput = buildAggregations(input);

		// Then each level is nested in turn, and each carries the empty group, which every item meets
		const everyItem = { bool: { must: [] } };
		assert.deepEqual(actualOutput, {
			'treatment.chemotherapy.drug_name:nested': {
				nested: { path: 'data.treatment' },
				aggs: {
					'data.treatment:filtered': {
						filter: everyItem,
						aggs: {
							'treatment.chemotherapy.drug_name:nested': {
								nested: { path: 'data.treatment.chemotherapy' },
								aggs: {
									'data.treatment.chemotherapy:filtered': {
										filter: everyItem,
										aggs: {
											'treatment.chemotherapy.drug_name': {
												aggs: { rn: { reverse_nested: {} } },
												terms: { field: 'data.treatment.chemotherapy.drug_name', size: 300000 },
											},
											'treatment.chemotherapy.drug_name:missing': {
												aggs: { rn: { reverse_nested: {} } },
												missing: { field: 'data.treatment.chemotherapy.drug_name' },
											},
										},
									},
								},
							},
						},
					},
				},
			},
		});
	});

	test('3.buildAggregations should handle `aggregations_filter_themselves` variable set to false', () => {
		// Given two flat facets, each named by the client filter, beside another conjunct
		const sqon = {
			content: [
				{
					content: {
						fieldName: 'acl',
						value: ['phs000178'],
					},
					op: 'in',
				},
				{
					content: {
						fieldName: 'mdx',
						value: 100,
					},
					op: '>=',
				},
				{
					content: {
						fieldName: 'mdx',
						value: 200,
					},
					op: '<=',
				},
			],
			op: 'and',
		};
		const input = {
			aggregationsFilterThemselves: false,
			nestedFieldNames: [],
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon,
			graphqlFields: {
				acl: {
					buckets: {
						doc_count: {},
						key: {},
					},
				},
				mdx: {
					stats: {
						max: {},
						min: {},
					},
				},
			},
		};

		// When the facets are built
		const actualOutput = buildAggregations(input);

		// Then each is counted apart, under the conjuncts not naming its own field beside the access query whole
		assert.deepEqual(actualOutput, {
			'acl:global': {
				aggs: {
					'acl:filtered': {
						aggs: {
							'acl:missing': {
								missing: { field: 'acl' },
							},
							acl: { terms: { field: 'acl', size: 300000 } },
						},
						filter: {
							bool: {
								must: [
									{
										bool: {
											must: [
												{ range: { mdx: { boost: 0, gte: 100 } } },
												{ range: { mdx: { boost: 0, lte: 200 } } },
											],
										},
									},
									ALLOW_EVERYTHING_QUERY,
								],
							},
						},
					},
				},
				global: {},
			},
			'mdx:global': {
				aggs: {
					'mdx:filtered': {
						aggs: { 'mdx:stats': { stats: { field: 'mdx' } } },
						filter: {
							bool: {
								must: [
									{ bool: { must: [{ terms: { acl: ['phs000178'], boost: 0 } }] } },
									ALLOW_EVERYTHING_QUERY,
								],
							},
						},
					},
				},
				global: {},
			},
		});
	});

	test('4.buildAggregations should handle `aggregations_filter_themselves` variable set to true', () => {
		const sqon = {
			content: [
				{
					content: {
						fieldName: 'acl',
						value: ['phs000178'],
					},
					op: 'in',
				},
				{
					content: {
						fieldName: 'mdx',
						value: 100,
					},
					op: '>=',
				},
				{
					content: {
						fieldName: 'mdx',
						value: 200,
					},
					op: '<=',
				},
			],
			op: 'and',
		};

		const input = {
			aggregationsFilterThemselves: true,
			graphqlFields: {
				acl: {
					buckets: {
						doc_count: {},
						key: {},
					},
				},
				mdx: {
					stats: {
						max: {},
						min: {},
					},
				},
			},
			nestedFieldNames: [],
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon,
		};

		const expected = {
			acl: { terms: { field: 'acl', size: 300000 } },
			'acl:missing': { missing: { field: 'acl' } },
			'mdx:stats': { stats: { field: 'mdx' } },
		};

		const actualOutput = buildAggregations(input);

		assert.deepEqual(actualOutput, expected);
	});

	test('5.a facet whose own field is the only conjunct is counted apart, and the other facet within the search query', () => {
		// Given two flat facets, and a client filter naming one of them
		const sqon = {
			content: [
				{
					content: {
						fieldName: 'case',
						value: [1],
					},
					op: 'in',
				},
			],
			op: 'and',
		};
		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				access: { buckets: { key: {} } },
				case: { buckets: { key: {} } },
			},
			nestedFieldNames: [],
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon,
		};

		// When the facets are built
		const actualOutput = buildAggregations(input);

		// Then the facet on the named field counts under the access query alone, and the other within the search query
		assert.deepEqual(actualOutput, {
			access: { terms: { field: 'access', size: 300000 } },
			'access:missing': { missing: { field: 'access' } },
			'case:global': {
				aggs: {
					'case:filtered': {
						aggs: {
							case: { terms: { field: 'case', size: 300000 } },
							'case:missing': { missing: { field: 'case' } },
						},
						filter: ALLOW_EVERYTHING_QUERY,
					},
				},
				global: {},
			},
		});
	});

	const mondoTerms = {
		terms: {
			'participants.diagnoses.mondo_id_diagnosis': ['SOME_VALUE'],
			boost: 0,
		},
	};
	const sourceTextTerms = {
		terms: {
			'participants.diagnoses.source_text_diagnosis': ['SOME_VALUE'],
			boost: 0,
		},
	};
	const inDiagnoses = (query) => ({
		nested: {
			path: 'participants.diagnoses',
			query: { bool: { must: [query] } },
		},
	});
	const sourceTextAggregations = {
		'participants.diagnoses.source_text_diagnosis': {
			aggs: {
				rn: {
					reverse_nested: {},
				},
			},
			terms: {
				field: 'participants.diagnoses.source_text_diagnosis',
				size: 300000,
			},
		},
		'participants.diagnoses.source_text_diagnosis:missing': {
			aggs: {
				rn: {
					reverse_nested: {},
				},
			},
			missing: {
				field: 'participants.diagnoses.source_text_diagnosis',
			},
		},
	};

	/** The facet on the diagnoses' source text, with each nested level filtered as given. */
	const sourceTextFacetFilteredBy = ({ diagnoses, participants }) => ({
		'participants.diagnoses.source_text_diagnosis:nested': {
			nested: {
				path: 'participants',
			},
			aggs: {
				'participants:filtered': {
					filter: participants,
					aggs: {
						'participants.diagnoses.source_text_diagnosis:nested': {
							nested: {
								path: 'participants.diagnoses',
							},
							aggs: {
								'participants.diagnoses:filtered': {
									filter: diagnoses,
									aggs: sourceTextAggregations,
								},
							},
						},
					},
				},
			},
		},
	});

	test("6.a condition on the facet's level filters each nested level it lies under, tested on that level's item", () => {
		// Given a facet on the diagnoses, and a client filter on another field of the diagnoses
		const nestedFieldNames = ['participants', 'participants.diagnoses'];
		const sqon = {
			content: [
				{
					content: {
						fieldName: 'participants.diagnoses.mondo_id_diagnosis',
						value: ['SOME_VALUE'],
					},
					op: 'in',
				},
			],
			op: 'and',
		};
		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				participants__diagnoses__source_text_diagnosis: { buckets: { key: {} } },
			},
			nestedFieldNames,
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon,
		};

		// When the facet is built
		const actualOutput = buildAggregations(input);

		// Then a participant counts through a diagnosis meeting the condition, and a diagnosis by meeting it itself
		assert.deepEqual(
			actualOutput,
			sourceTextFacetFilteredBy({
				diagnoses: { bool: { must: [mondoTerms] } },
				participants: { bool: { must: [inDiagnoses(mondoTerms)] } },
			}),
		);
	});

	test("7.a facet not filtering itself drops its own field's conjunct at every level and keeps the rest", () => {
		// Given a facet on the diagnoses' source text, and a client filter on it and on another diagnosis field
		const nestedFieldNames = ['participants', 'participants.diagnoses'];
		const sqon = {
			content: [
				{
					content: {
						fieldName: 'participants.diagnoses.mondo_id_diagnosis',
						value: ['SOME_VALUE'],
					},
					op: 'in',
				},
				{
					content: {
						fieldName: 'participants.diagnoses.source_text_diagnosis',
						value: ['SOME_VALUE'],
					},
					op: 'in',
				},
			],
			op: 'and',
		};
		const input = {
			aggregationsFilterThemselves: false,
			graphqlFields: {
				participants__diagnoses__source_text_diagnosis: { buckets: { key: {} } },
			},
			nestedFieldNames,
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon,
		};

		// When the facet is built
		const actualOutput = buildAggregations(input);

		// Then it is counted apart under the other conjunct beside the access query, which also filters each level
		assert.deepEqual(actualOutput, {
			'participants.diagnoses.source_text_diagnosis:global': {
				global: {},
				aggs: {
					'participants.diagnoses.source_text_diagnosis:filtered': {
						filter: {
							bool: {
								must: [
									{
										bool: {
											must: [
												{
													nested: {
														path: 'participants',
														query: { bool: { must: [inDiagnoses(mondoTerms)] } },
													},
												},
											],
										},
									},
									ALLOW_EVERYTHING_QUERY,
								],
							},
						},
						aggs: sourceTextFacetFilteredBy({
							diagnoses: { bool: { must: [mondoTerms] } },
							participants: { bool: { must: [inDiagnoses(mondoTerms)] } },
						}),
					},
				},
			},
		});
	});

	test('8.a facet filtering itself counts an item meeting any of the unpivoted conditions on its level', () => {
		// Given a facet on the diagnoses' source text, and two unpivoted conditions on the diagnoses under and
		const nestedFieldNames = ['participants', 'participants.diagnoses'];
		const sqon = {
			content: [
				{
					content: {
						fieldName: 'participants.diagnoses.mondo_id_diagnosis',
						value: ['SOME_VALUE'],
					},
					op: 'in',
				},
				{
					content: {
						fieldName: 'participants.diagnoses.source_text_diagnosis',
						value: ['SOME_VALUE'],
					},
					op: 'in',
				},
			],
			op: 'and',
		};
		const input = {
			aggregationsFilterThemselves: true,
			graphqlFields: {
				participants__diagnoses__source_text_diagnosis: { buckets: { key: {} } },
			},
			nestedFieldNames,
			serverSideQuery: ALLOW_EVERYTHING_QUERY,
			sqon,
		};

		// When the facet is built
		const actualOutput = buildAggregations(input);

		// Then each level holds the conditions under or, since a different diagnosis may meet each of them
		assert.deepEqual(
			actualOutput,
			sourceTextFacetFilteredBy({
				diagnoses: { bool: { should: [mondoTerms, sourceTextTerms] } },
				participants: { bool: { should: [inDiagnoses(mondoTerms), inDiagnoses(sourceTextTerms)] } },
			}),
		);
	});
});
