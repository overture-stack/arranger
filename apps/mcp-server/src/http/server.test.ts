import assert from 'node:assert/strict';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import { after, before, suite, test } from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z as zod } from 'zod';

import { handlerReportedFields, hostAsUrlAuthority, startMcpHttpServer, type McpHttpServer } from '#http/server.js';
import { type ArrangerMcpConfig } from '#utils/config.js';

const MAX_BODY_BYTES = 1024;

const baseConfig = (mcp: Partial<ArrangerMcpConfig['mcp']>): ArrangerMcpConfig => ({
	arrangerBaseUrl: 'https://arranger.test',
	catalogues: ['participants'],
	requestTimeoutMs: 1000,
	mcp: {
		host: '127.0.0.1',
		port: 0,
		path: '/mcp',
		pingPath: '/ping',
		allowedHosts: ['arranger-mcp'],
		allowedOrigins: [],
		requestStateSecret: undefined,
		maxBodyBytes: MAX_BODY_BYTES,
		...mcp,
	},
});

/** A server with no registered surface: these tests assert transport behaviour, not tool behaviour. */
const emptyServerFactory = () => new McpServer({ name: 'transport-test', version: '0.0.0-test' });

type Response = { status: number; body: string; contentType: string | undefined };

/**
 * Sends a request with full control over the `Host` header, which `fetch` silently drops. A
 * fetch-based probe reports a false pass against Host validation, which is how the 403 this suite
 * pins went unnoticed.
 *
 * The default `Host` carries a port, because that is what a real client sends. The guard compares
 * `new URL('http://' + header).hostname`, so the port has to be stripped for the allowlist to match
 * at all; sending a bare hostname here would leave that stripping unexercised.
 */
const request = (
	port: number,
	{
		method = 'POST',
		path = '/mcp',
		headers = {},
		body,
		omitContentLength = false,
		connectHost = '127.0.0.1',
	}: {
		method?: string;
		path?: string;
		headers?: Record<string, string>;
		body?: string | Buffer;
		/** Sends the body with chunked transfer encoding, so its size is not declared up front. */
		omitContentLength?: boolean;
		/** Address to dial, for the tests that bind something other than IPv4 loopback. */
		connectHost?: string;
	},
): Promise<Response> =>
	new Promise((resolve, reject) => {
		const payload = typeof body === 'string' ? Buffer.from(body) : body;
		const req = http.request(
			{
				host: connectHost,
				port,
				path,
				method,
				headers: {
					host: `arranger-mcp:${port}`,
					'content-type': 'application/json',
					...(payload && !omitContentLength ? { 'content-length': String(payload.byteLength) } : {}),
					...headers,
				},
			},
			(res) => {
				let collected = '';
				res.on('data', (chunk) => (collected += chunk));
				res.on('end', () =>
					resolve({ status: res.statusCode ?? 0, body: collected, contentType: res.headers['content-type'] }),
				);
			},
		);
		req.on('error', reject);
		req.end(payload);
	});

/** A 2025-era `initialize`: no per-request `_meta` envelope, so the handler classifies it legacy. */
const legacyInitialize = JSON.stringify({
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: {
		protocolVersion: '2025-11-25',
		capabilities: {},
		clientInfo: { name: 'probe', version: '0.0.0' },
	},
});

suite('startMcpHttpServer', () => {
	let server: McpHttpServer;
	let port: number;

	before(async () => {
		server = await startMcpHttpServer(baseConfig({}), emptyServerFactory);
		port = (server.httpServer.address() as AddressInfo).port;
	});

	after(async () => {
		await server.close();
	});

	suite('DNS rebinding guards', () => {
		test('serves a request whose Host header is in the allowlist', async () => {
			const { status } = await request(port, { body: legacyInitialize });

			// Reaching the handler at all is the assertion: it answers, rather than the guard refusing.
			assert.equal(status, 400);
		});

		test('serves a Host header carrying no port', async () => {
			const { status } = await request(port, { headers: { host: 'arranger-mcp' }, body: legacyInitialize });

			assert.notEqual(status, 403);
		});

		test('refuses a Host header outside the allowlist', async () => {
			const { status, body } = await request(port, {
				headers: { host: 'evil.example.com' },
				body: legacyInitialize,
			});

			assert.equal(status, 403);
			assert.match(body, /Invalid Host/);
		});

		test('refuses a request with no Host header', async () => {
			// `http.request` supplies one unless it is explicitly emptied.
			const { status } = await request(port, { headers: { host: '' }, body: legacyInitialize });

			assert.equal(status, 403);
		});

		test('refuses a browser Origin when the allowlist is empty', async () => {
			const { status, body } = await request(port, {
				headers: { origin: 'https://portal.example.com' },
				body: legacyInitialize,
			});

			assert.equal(status, 403);
			assert.match(body, /Origin/i);
		});

		test('allows a request carrying no Origin, which is every non-browser MCP client', async () => {
			const { status } = await request(port, { body: legacyInitialize });

			assert.notEqual(status, 403);
		});
	});

	suite('request body cap', () => {
		test('refuses a body over the cap declared by content-length', async () => {
			const { status, body } = await request(port, { body: 'x'.repeat(MAX_BODY_BYTES + 1) });

			assert.equal(status, 413);
			assert.match(body, /exceeds the 1024 byte limit/);
			// Classified with the endpoint's other HTTP-layer refusals, which the SDK answers -32000,
			// rather than as an error about a message that was read. Nothing else pins this.
			assert.equal(JSON.parse(body).error.code, -32000);
		});

		// The content-length check is only an early out. Chunked encoding declares no size, so this
		// is the case the running byte count has to catch on its own.
		test('refuses an oversized body that hides its size with chunked encoding', async () => {
			const { status } = await request(port, {
				body: 'x'.repeat(MAX_BODY_BYTES + 1),
				omitContentLength: true,
			});

			assert.equal(status, 413);
		});

		// The check is `received > maxBytes`, so a body of exactly the cap is served. Pinned because
		// nothing else would catch that becoming `>=`.
		test('serves a body of exactly the cap', async () => {
			const envelope = { jsonrpc: '2.0', id: 1, method: 'initialize', pad: '' };
			const padding = 'a'.repeat(MAX_BODY_BYTES - Buffer.byteLength(JSON.stringify(envelope)));
			const payload = JSON.stringify({ ...envelope, pad: padding });
			assert.equal(Buffer.byteLength(payload), MAX_BODY_BYTES, 'test payload must sit exactly on the cap');

			const { status } = await request(port, { body: payload });

			assert.notEqual(status, 413);
		});

		test('serves a body just under the cap', async () => {
			const envelope = { jsonrpc: '2.0', id: 1, method: 'initialize', pad: '' };
			const padding = 'a'.repeat(MAX_BODY_BYTES - JSON.stringify(envelope).length);
			const payload = JSON.stringify({ ...envelope, pad: padding });
			assert.ok(Buffer.byteLength(payload) <= MAX_BODY_BYTES, 'test payload must fit under the cap');

			const { status } = await request(port, { body: payload });

			assert.notEqual(status, 413);
		});
	});

	suite('malformed input', () => {
		test('answers a body that is not valid JSON with a parse error', async () => {
			const { status, body } = await request(port, { body: '{ not json' });

			assert.equal(status, 400);
			assert.equal(JSON.parse(body).error.code, -32700);
		});
	});

	suite('routing', () => {
		test('answers a path other than the configured MCP endpoint with 404', async () => {
			const { status, body } = await request(port, { path: '/not-mcp', body: legacyInitialize });

			assert.equal(status, 404);
			assert.match(body, /The MCP endpoint is \/mcp/);
			// Not `METHOD_NOT_FOUND`: the path is checked before the body is read, so no method was
			// ever parsed to be missing. Same HTTP-layer classification as the body cap above.
			assert.equal(JSON.parse(body).error.code, -32000);
		});

		test('ignores a query string when matching the endpoint', async () => {
			const { status } = await request(port, { path: '/mcp?trace=1', body: legacyInitialize });

			assert.notEqual(status, 404);
		});
	});

	suite('liveness route', () => {
		test('answers GET on the ping path with 200 when the Host header is not allowed', async () => {
			const { status, body, contentType } = await request(port, {
				method: 'GET',
				path: '/ping',
				headers: { host: 'evil.example.com' },
			});

			assert.equal(status, 200);
			assert.equal(contentType, 'application/json');
			assert.deepEqual(JSON.parse(body), { message: 'Reporting for duty...' });
		});

		test('answers HEAD on the ping path with 200 and no body', async () => {
			const { status, body } = await request(port, { method: 'HEAD', path: '/ping' });

			assert.equal(status, 200);
			assert.equal(body, '');
		});

		test('does not answer POST on the ping path with the ping body', async () => {
			const { status, body } = await request(port, { method: 'POST', path: '/ping', body: legacyInitialize });

			assert.equal(status, 404);
			assert.doesNotMatch(body, /Reporting for duty/);
		});
	});

	suite('protocol era', () => {
		test('refuses a 2025-era request, naming the revision this endpoint serves', async () => {
			const { status, body } = await request(port, { body: legacyInitialize });
			const { error } = JSON.parse(body);

			assert.equal(status, 400);
			assert.equal(error.code, -32022);
			assert.deepEqual(error.data.supported, ['2026-07-28']);
		});

		test('answers a 2025-era session GET without opening a stream', async () => {
			const { status } = await request(port, { method: 'GET', headers: { accept: 'text/event-stream' } });

			assert.equal(status, 405);
		});
	});
});

suite('startMcpHttpServer with a custom ping path', () => {
	let server: McpHttpServer;
	let port: number;

	before(async () => {
		server = await startMcpHttpServer(baseConfig({ pingPath: '/healthz' }), emptyServerFactory);
		port = (server.httpServer.address() as AddressInfo).port;
	});

	after(async () => {
		await server.close();
	});

	test('answers GET on the configured ping path', async () => {
		const { status, body } = await request(port, { method: 'GET', path: '/healthz' });

		assert.equal(status, 200);
		assert.deepEqual(JSON.parse(body), { message: 'Reporting for duty...' });
	});

	test('does not answer GET on the default ping path', async () => {
		const { status, body } = await request(port, { method: 'GET', path: '/ping' });

		assert.equal(status, 404);
		assert.doesNotMatch(body, /Reporting for duty/);
	});
});

/**
 * The rest of this file asserts what the transport refuses. This suite asserts that it serves:
 * guards passed, body read and parsed, the web-standard handler bridged back onto `node:http`, and a
 * real answer returned. Without it the file would pass against a server that refuses everything.
 *
 * It uses a real client rather than a hand-built request because a `2026-07-28` call carries a
 * per-request `_meta` envelope that is not worth reproducing by hand. The client is a devDependency,
 * so it does not reach the published image.
 */
suite('startMcpHttpServer serving a modern client', () => {
	let server: McpHttpServer;
	let client: Client;

	before(async () => {
		server = await startMcpHttpServer(
			// The client dials 127.0.0.1, so that is the hostname its `Host` header carries.
			baseConfig({ allowedHosts: ['127.0.0.1'] }),
			() => {
				const mcpServer = new McpServer({ name: 'transport-test', version: '0.0.0-test' });
				mcpServer.registerTool(
					'echo',
					{ description: 'Returns what it was given.', inputSchema: zod.object({ value: zod.string() }) },
					({ value }) => ({ content: [{ type: 'text', text: `echoed ${value}` }] }),
				);
				return mcpServer;
			},
		);

		const { port } = server.httpServer.address() as AddressInfo;
		client = new Client(
			{ name: 'transport-test-client', version: '0.0.0-test' },
			// Pinned, not 'auto': 'auto' falls back to the 2025 handshake, which this endpoint
			// refuses, and the fallback is silent.
			{ versionNegotiation: { mode: { pin: '2026-07-28' } } },
		);
		await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
	});

	after(async () => {
		await client.close();
		await server.close();
	});

	test('completes the connect handshake and reports the server it reached', () => {
		assert.equal(client.getServerVersion()?.name, 'transport-test');
	});

	test('serves tools/list', async () => {
		const { tools } = await client.listTools();

		assert.deepEqual(
			tools.map(({ name }) => name),
			['echo'],
		);
	});

	test('serves tools/call, round-tripping arguments and result', async () => {
		const result = await client.callTool({ name: 'echo', arguments: { value: 'hello' } });

		assert.deepEqual(result.content, [{ type: 'text', text: 'echoed hello' }]);
	});
});

suite('handlerReportedFields', () => {
	test('carries the event name and the message and no stack, so the warn line stays one parseable line', () => {
		// Given the handler reports an error with a stack
		const err = new Error('Method not allowed.');

		// When the warn-line fields are built
		const fields = handlerReportedFields(err);

		// Then the line names its event and the SDK's message, and holds no stack
		assert.deepEqual(fields, { event: 'mcp.handler_reported', message: 'Method not allowed.' });
	});
});

suite('hostAsUrlAuthority', () => {
	test('brackets a bare IPv6 literal so the logged URL is dialable', () => {
		assert.equal(hostAsUrlAuthority('::1'), '[::1]');
		assert.equal(hostAsUrlAuthority('::'), '[::]');
	});

	test('leaves an already-bracketed literal and every non-IPv6 host alone', () => {
		assert.equal(hostAsUrlAuthority('[::1]'), '[::1]');
		assert.equal(hostAsUrlAuthority('127.0.0.1'), '127.0.0.1');
		assert.equal(hostAsUrlAuthority('0.0.0.0'), '0.0.0.0');
		assert.equal(hostAsUrlAuthority('localhost'), 'localhost');
	});
});

/**
 * Whether this machine can bind IPv6 loopback at all.
 *
 * Container images and CI runners routinely run with IPv6 disabled, where binding `::1` fails with
 * `EADDRNOTAVAIL`. The test below is skipped there rather than failed, since that would be the
 * environment failing rather than the code.
 */
const ipv6LoopbackAvailable = (): Promise<boolean> =>
	new Promise((resolve) => {
		const probe = http.createServer();
		probe.once('error', () => resolve(false));
		probe.listen(0, '::1', () => probe.close(() => resolve(true)));
	});

suite('startMcpHttpServer on an IPv6 bind', () => {
	test('serves a request when the bind address is an unbracketed IPv6 literal', async (t) => {
		if (!(await ipv6LoopbackAvailable())) {
			t.skip('IPv6 loopback is unavailable on this machine');
			return;
		}

		// `::1` is documented as a supported MCP_HOST. Resolving the request path against it made
		// `new URL` throw `Invalid URL`, so every request was answered 500 before it reached the
		// handler, on a configuration nothing else in this suite covers.
		const server = await startMcpHttpServer(
			baseConfig({ host: '::1', allowedHosts: ['[::1]'] }),
			emptyServerFactory,
		);
		const port = (server.httpServer.address() as AddressInfo).port;

		try {
			const { status } = await request(port, {
				connectHost: '::1',
				headers: { host: `[::1]:${port}` },
				body: legacyInitialize,
			});

			// 400 is this endpoint refusing the 2025 era, which means the request reached the
			// handler. Anything 500 is the bug this test exists for.
			assert.equal(status, 400);
		} finally {
			await server.close();
		}
	});
});

suite('startMcpHttpServer with Host validation delegated', () => {
	test('serves any Host header when MCP_ALLOWED_HOSTS is "*"', async () => {
		const server = await startMcpHttpServer(baseConfig({ allowedHosts: 'any' }), emptyServerFactory);
		const port = (server.httpServer.address() as AddressInfo).port;

		try {
			const { status } = await request(port, {
				headers: { host: 'anything.example.com' },
				body: legacyInitialize,
			});

			assert.notEqual(status, 403);
		} finally {
			await server.close();
		}
	});
});
