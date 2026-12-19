import { makeExecutableSchema } from '@graphql-tools/schema';
import type { GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';
import { applyMiddleware } from 'graphql-middleware';

import type { GetSetProvenanceFn } from '#sets/setProvenance.js';
import type { GetRequesterFn, SetsScope } from '#sets/setsAccess.js';
import type { ArrangerBaseContext, GraphQLEndpointMiddleware } from '#types.js';

import { resolvers as generateResolvers, typeDefs as generateTypeDefs } from './Root.js';
import type { SchemaTypesTuple } from './types.js';

/**
 * The sets index's mapping. A set's `sqon` is stored with it and never indexed, so each saved set's filter is stored
 * exactly as saved, and its `attribution` records how it was saved, which ownership is read from.
 */
export const setsMapping = {
	attribution: { type: 'keyword' },
	catalogue: { type: 'keyword' },
	userId: { type: 'keyword' },
	sqon: { enabled: false, type: 'object' },
	ids: { type: 'keyword' },
	setId: { type: 'keyword' },
	type: { type: 'keyword' },
	path: { type: 'keyword' },
	size: { type: 'long' },
	createdAt: { type: 'date' },
	provenance: { type: 'keyword' },
	provenanceSemantics: { type: 'keyword' },
};

/**
 * Create the sets type to combine with the catalogue document type to create the complete schema.
 * Types are of the shape `[ 'documentName', {config, mapping, index, etc.}]`
 * The Sets type is only dependent on the `setsIndex`, which is the string name of the index in the
 * search engine that will store sets.
 */
export const createSetsType = (setsIndex: string | undefined): SchemaTypesTuple => {
	return [
		'sets',
		{
			index: setsIndex,
			name: 'sets',
			createState: false,
			nestedFieldNames: [],
			nested_fieldNames: [],
			indexPrefix: '',
			customFields: '',
			extendedFields: [
				{
					displayName: 'ids',
					fieldName: 'ids',
					isActive: false,
					isArray: true,
					type: 'keyword',
					unit: null,
				},
			],
			mapping: setsMapping,
		},
	];
};

export const createCatalogueResolvers = <Context extends ArrangerBaseContext>({
	debug = false,
	enableAdmin = false,
	enableSets = false,
	getArtifactCreateFilter,
	getRequester,
	getServerSideFilter,
	maxConcurrentSearches,
	provenance,
	rootTypes = [],
	scalarTypes = [],
	setsIndex,
	setsScope,
	types, // ['documentName', {configs, mapping, index, etc..}]
}: {
	debug?: boolean;
	enableAdmin?: boolean;
	enableSets?: boolean;
	getArtifactCreateFilter?: GetServerSideFilterFn<Context>;
	getRequester?: GetRequesterFn<Context>;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	/** The most searches one request runs at once against one catalogue's saved sets; a positive integer. */
	maxConcurrentSearches?: number;
	/** Gives what each saved set records of its provenance, read on each save; absent, none is recorded. */
	provenance?: GetSetProvenanceFn;
	rootTypes?: any[];
	scalarTypes?: any[];
	setsIndex?: string;
	setsScope?: SetsScope;
	types: SchemaTypesTuple;
}) => {
	const typesWithSets = [types, createSetsType(setsIndex)];

	const resolvers = generateResolvers<Context>({
		debug,
		enableAdmin,
		enableSets,
		getArtifactCreateFilter,
		getRequester,
		getServerSideFilter,
		maxConcurrentSearches,
		provenance,
		rootTypes,
		scalarTypes,
		setsIndex,
		setsScope,
		types: typesWithSets,
	});

	return { typesWithSets, resolvers };
};

export const createSchemaForResolvers = ({
	middleware = [],
	resolvers,
	rootTypes = [],
	scalarTypes = [],
	typesWithSets,
}: {
	middleware?: GraphQLEndpointMiddleware[];
	resolvers: any;
	rootTypes?: any[];
	scalarTypes?: any[];
	typesWithSets: SchemaTypesTuple[];
}) => {
	const typeDefs = generateTypeDefs({
		rootTypes,
		scalarTypes,
		types: typesWithSets,
	});

	const schema = makeExecutableSchema({
		typeDefs,
		resolvers,
		resolverValidationOptions: {
			// this disables a warning which we are ok with (https://github.com/prisma/prisma/issues/2225)
			requireResolversForResolveType: 'ignore',
		},
	});

	return applyMiddleware(schema, ...middleware);
};
