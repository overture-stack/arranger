import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { SqonBuilder, SqonReadError } from '@overture-stack/sqon';

import { SCHEMA_REFUSED_FILTERS, schemaRefusalOf } from '#sqonSchemaRefusals.fixture.js';

import { AccessControlError } from './AccessControlError.js';
import includeEverything from './includeEverything.js';
import {
	NETWORK_SERVER_SIDE_FILTER,
	serverSideFilterFor,
	withNetworkServerSideFilter,
} from './networkServerSideFilter.js';

const CATALOGUE_FILTER = Object.freeze({ content: { fieldName: 'study', value: ['A'] }, op: 'in' });
const NETWORK_FILTER = Object.freeze({ content: { fieldName: 'consent', value: ['general'] }, op: 'in' });
const CLIENT_ARGS = Object.freeze({ filters: { content: { fieldName: 'donor_id', value: ['DO_01'] }, op: 'in' } });

/** The `AccessControlError` `read` throws, failing the test where it throws nothing or anything else. */
const refusalOf = (read: () => unknown): AccessControlError => {
	try {
		read();
	} catch (error) {
		return error instanceof AccessControlError ? error : assert.fail(`threw ${String(error)}`);
	}

	return assert.fail('the read was not refused');
};

/** The rule and place a schema refusal carried as `cause` names, or `undefined` where the cause is none. */
const schemaProblemOf = ({ cause }: { cause?: unknown }): Pick<SqonReadError, 'location' | 'problem'> | undefined =>
	cause instanceof SqonReadError ? { location: cause.location, problem: cause.problem } : undefined;

suite(
	"a local node in network search applies the server-side filter evaluated for network search as well as its catalogue's own",
	() => {
		test("applies the catalogue's own server-side filter alone, as the same value, when network search handed none", () => {
			// Given a read's arguments carrying no server-side filter from network search
			// When the server-side filter the read applies is taken
			const applied = serverSideFilterFor({ args: CLIENT_ARGS, serverSideFilter: CATALOGUE_FILTER });

			// Then it is the catalogue's own filter, unchanged
			assert.equal(applied, CATALOGUE_FILTER);
		});

		test('applies both under an and, each whole and unchanged, when network search handed its filter', () => {
			// Given a read's arguments carrying the server-side filter network search evaluated
			const args = withNetworkServerSideFilter(CLIENT_ARGS, NETWORK_FILTER);

			// When the server-side filter the read applies is taken
			const applied = serverSideFilterFor({ args, serverSideFilter: CATALOGUE_FILTER });

			// Then the catalogue's filter and network search's both apply, each by reference
			assert.deepEqual(applied, { content: [CATALOGUE_FILTER, NETWORK_FILTER], op: 'and' });
			assert.ok(typeof applied === 'object' && applied !== null && 'content' in applied);
			assert.equal((applied.content as unknown[])[0], CATALOGUE_FILTER);
			assert.equal((applied.content as unknown[])[1], NETWORK_FILTER);
		});

		test('refuses the read when network search handed a filter that would match broadly', () => {
			// Given network search's filter slot holding nothing, or an empty combination
			for (const networkFilter of [undefined, null, { content: [], op: 'or' }]) {
				const args = withNetworkServerSideFilter(CLIENT_ARGS, networkFilter);

				// When the server-side filter the read applies is taken
				// Then the read is refused as an access-control failure, rather than served without network search's filter
				assert.throws(
					() => serverSideFilterFor({ args, serverSideFilter: CATALOGUE_FILTER }),
					AccessControlError,
					JSON.stringify(networkFilter),
				);
			}
		});

		test("refuses the read when the catalogue's own filter is absent, though network search handed one", () => {
			// Given network search's filter, and a catalogue callback that returned nothing
			const args = withNetworkServerSideFilter(CLIENT_ARGS, NETWORK_FILTER);

			// When the server-side filter the read applies is taken
			// Then the read is refused as an access-control failure
			assert.throws(() => serverSideFilterFor({ args, serverSideFilter: undefined }), AccessControlError);
		});

		for (const [description, filter] of SCHEMA_REFUSED_FILTERS) {
			test(`refuses the read when network search handed a filter holding ${description}, stating the schema's rule`, () => {
				// Given network search's filter holding a shape SQON's schema refuses, and a catalogue filter it accepts
				const args = withNetworkServerSideFilter(CLIENT_ARGS, filter);

				// When the server-side filter the read applies is taken
				const refusal = refusalOf(() => serverSideFilterFor({ args, serverSideFilter: CATALOGUE_FILTER }));

				// Then the read is refused as an access-control failure carrying the schema's refusal of that filter
				assert.deepEqual(schemaProblemOf(refusal), schemaProblemOf({ cause: schemaRefusalOf(filter) }));
			});

			test(`refuses the read when the catalogue's own filter holds ${description}, stating the schema's rule`, () => {
				// Given a catalogue filter holding a shape SQON's schema refuses, and network search's filter it accepts
				const args = withNetworkServerSideFilter(CLIENT_ARGS, NETWORK_FILTER);

				// When the server-side filter the read applies is taken
				const refusal = refusalOf(() => serverSideFilterFor({ args, serverSideFilter: filter }));

				// Then the read is refused as an access-control failure carrying the schema's refusal of that filter
				assert.deepEqual(schemaProblemOf(refusal), schemaProblemOf({ cause: schemaRefusalOf(filter) }));
			});
		}

		test('applies a filter that matches nothing from either side, under an and', () => {
			// Given each side denying in turn, with matchNothing, beside the other's restricting filter
			const denial = SqonBuilder.matchNothing('study').toValue();

			for (const [catalogueFilter, networkFilter] of [
				[denial, NETWORK_FILTER],
				[CATALOGUE_FILTER, denial],
			]) {
				// When the server-side filter the read applies is taken
				const applied = serverSideFilterFor({
					args: withNetworkServerSideFilter(CLIENT_ARGS, networkFilter),
					serverSideFilter: catalogueFilter,
				});

				// Then both apply, the denial included
				assert.deepEqual(applied, { content: [catalogueFilter, networkFilter], op: 'and' });
			}
		});

		test('restricts no record when both filters are includeEverything', () => {
			// Given network search and the catalogue both allowing every record
			const args = withNetworkServerSideFilter(CLIENT_ARGS, includeEverything(undefined));

			// When the server-side filter the read applies is taken
			const applied = serverSideFilterFor({ args, serverSideFilter: includeEverything(undefined) });

			// Then it is every member of an and being includeEverything's filter
			assert.deepEqual(applied, {
				content: [includeEverything(undefined), includeEverything(undefined)],
				op: 'and',
			});
		});
	},
);

suite("no value a client sends reaches network search's filter slot", () => {
	test('reads the slot by its symbol alone, never by a string key a client could send', () => {
		// Given arguments holding a filter under string keys named like the slot, as JSON could carry them
		const args = {
			...CLIENT_ARGS,
			[NETWORK_SERVER_SIDE_FILTER.description ?? '']: NETWORK_FILTER,
			[String(NETWORK_SERVER_SIDE_FILTER)]: NETWORK_FILTER,
			networkServerSideFilter: NETWORK_FILTER,
		};

		// When the server-side filter the read applies is taken
		const applied = serverSideFilterFor({ args, serverSideFilter: CATALOGUE_FILTER });

		// Then only the catalogue's own filter applies
		assert.equal(applied, CATALOGUE_FILTER);
	});

	test('reads only a slot on the arguments themselves, never one inherited', () => {
		// Given arguments whose prototype holds the slot
		const args = Object.assign(Object.create({ [NETWORK_SERVER_SIDE_FILTER]: NETWORK_FILTER }), CLIENT_ARGS);

		// When the server-side filter the read applies is taken
		const applied = serverSideFilterFor({ args, serverSideFilter: CATALOGUE_FILTER });

		// Then only the catalogue's own filter applies
		assert.equal(applied, CATALOGUE_FILTER);
	});

	test('leaves the arguments it is given unchanged, and the slot out of their JSON', () => {
		// Given a client's arguments
		const copy = structuredClone(CLIENT_ARGS);

		// When network search's filter is added for a local node
		const args = withNetworkServerSideFilter(CLIENT_ARGS, NETWORK_FILTER);

		// Then the client's arguments are as they were, and the slot never serializes
		assert.deepEqual(CLIENT_ARGS, copy);
		assert.notEqual(args, CLIENT_ARGS);
		assert.equal(JSON.stringify(args), JSON.stringify(CLIENT_ARGS));
	});
});
