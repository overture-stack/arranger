import assert from 'node:assert/strict';
import path from 'path';
import { after, before, suite, test } from 'node:test';

import { type Client } from '@modelcontextprotocol/client';
import { stringToNumber } from '@overture-stack/arranger-types/tools';
import dotenv from 'dotenv';

import ArrangerServer from '../../../apps/search-server/src/server.js';
import { buildSearchClient } from '../../../modules/graphql-router/src/index.js';
import deniedBase from '../accessconfigs/catalogue-denied/base.json' with { type: 'json' };
import catalogueAMappings from './assets/catalogue_a.mappings.json' with { type: 'json' };
import { connectApprovingClient } from './mcpClient.js';
import { startMcpServerForTest, type StartedMcpServer } from './startMcpServer.js';

dotenv.config({ path: path.resolve('../../.env.test') });

// Own ports and indices, so this file can run beside index.test.ts.
const esHost = process.env.ES_HOST || 'http://127.0.0.1:9200';
const esPass = process.env.ES_PASS;
const esUser = process.env.ES_USER;
const setsIndex = 'arranger-sets-mcp-denied-testing';
const arrangerPort = stringToNumber(process.env.DENIED_SERVER_PORT, 5681);
const mcpPort = stringToNumber(process.env.DENIED_MCP_PORT, 3200);
const arrangerBaseUrl = `http://127.0.0.1:${arrangerPort}`;

const useESAuth = !!esPass && !!esUser;
const esClient = await buildSearchClient({
	client: 'elasticsearch',
	node: esHost,
	...(useESAuth && { username: esUser, password: esPass }),
});

const cleanupIndices = async () => {
	for (const index of [deniedBase.esIndex, setsIndex]) {
		try {
			await esClient.indices.delete({ index });
		} catch (err: any) {
			if (err?.meta?.body?.error?.type !== 'index_not_found_exception') {
				console.warn(`Warning: Could not delete index ${index}:`, err.message);
			}
		}
	}
};

suite('integration-tests/mcp-server: catalogue with auth.json and no Usher settings', { concurrency: false }, () => {
	let arrangerApp: Awaited<ReturnType<typeof ArrangerServer>> | undefined;
	let mcpServer: StartedMcpServer | undefined;
	let mcpClient: Client | undefined;

	before(async () => {
		await cleanupIndices().catch(() => undefined);
		await esClient.indices.create({ index: deniedBase.esIndex, body: catalogueAMappings });
		await esClient.indices.create({ index: setsIndex, body: {} });

		arrangerApp = await ArrangerServer({
			catalogueConfigsPath: './accessconfigs',
			disableDownloads: false,
			disableFilters: false,
			disablePlayground: false,
			enableAdmin: false,
			enableSets: false,
			esClient,
			serverPort: arrangerPort,
			setsIndex,
		});

		mcpServer = await startMcpServerForTest({
			arrangerBaseUrl,
			catalogues: [deniedBase.catalogId],
			requestTimeoutMs: 5000,
			mcp: {
				host: '127.0.0.1',
				port: mcpPort,
				path: '/mcp',
				pingPath: '/ping',
				allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
				allowedOrigins: ['localhost', '127.0.0.1', '[::1]'],
				requestStateSecret: undefined,
				maxBodyBytes: 102_400,
			},
		});

		mcpClient = await connectApprovingClient(mcpServer.url, 'arranger-mcp-server-access-denied-tests');
	});

	suite('execute_query', () => {
		test('answers the denial with guidance that forbids a retry, and never asks for a rebuilt filter', async () => {
			// Given a catalogue whose auth.json has no Usher settings, so Arranger answers ACCESS_ENFORCEMENT_DENIED
			// When execute_query runs against it
			assert.ok(mcpClient, 'MCP client has not been initialized');
			const result = await mcpClient.callTool({
				name: 'execute_query',
				arguments: {
					catalogueId: deniedBase.catalogId,
					sqon: { op: 'and', content: [] },
					fields: ['analysis_id'],
				},
			});

			// Then the tool answers an error whose guidance is the denial guidance, pinned against the router's code
			assert.equal(result.isError, true, `expected isError, got: ${JSON.stringify(result)}`);
			const text = (result.content as { type: string; text?: string }[])[0]?.text ?? '';
			assert.match(text, /\[code: ACCESS_ENFORCEMENT_DENIED\]/u);
			assert.match(
				text,
				/This user has no access to this catalogue\. Do not change the query or retry it; tell the user they do not have access\./u,
			);
			assert.ok(!text.includes('then retry'), 'expected no retry advice for an access denial');
		});
	});

	after(async () => {
		await mcpClient?.close().catch(() => undefined);
		await mcpServer?.shutdown().catch(() => undefined);
		arrangerApp?.close();
		await cleanupIndices().catch(() => undefined);
	});
});
