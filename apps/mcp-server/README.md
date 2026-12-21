# Arranger MCP Server

This app is an MCP server that learns how to talk to Arranger by consuming Arranger's introspection endpoints.

It serves the Streamable HTTP transport on **v2** of the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), speaking protocol revision **`2026-07-28`**.

## Tools

The server registers five tools that cover the full query lifecycle:

| Tool                   | Purpose                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list_catalogues`      | Returns the catalogues exposed by the connected Arranger.                                                                                                                                                                                  |
| `get_sqon_schema`      | Returns a compact SQON quick reference (grammar, operators, worked examples) plus the full machine-readable SQON JSON Schema.                                                                                                              |
| `get_catalogue_fields` | Returns field introspection for one catalogue: each field's type, display name, unit, description, and valid operators.                                                                                                                    |
| `build_sqon`           | Builds a validated SQON from plain field, operator, and value conditions, with a plain-English summary. Builds only; it executes nothing.                                                                                                  |
| `execute_query`        | Builds, confirms, and executes a SQON-filtered query against a catalogue and returns the matching documents. Requires a client that supports elicitation, and refuses one that does not, since the query must be confirmed before it runs. |

The intended call order is `list_catalogues` → `get_catalogue_fields` → `build_sqon` → `execute_query`, which is what `SERVER_INSTRUCTIONS` and the `query_arranger` prompt both describe. `build_sqon` covers every operator `modules/sqon` implements: the single-field operators (`in`, `not-in`, `some-not-in`, `all`, `gt`, `gte`, `lt`, `lte`, `between`) with `fieldName`, and `wildcard` text search across several fields with `fieldNames`. Mixed combinators and the planned `fuzzy` operator are not supported, so those still need a hand-written `sqon` passed to `execute_query`.

## Directory Structure

Tests are co-located (`*.test.ts` beside the file they cover) and omitted below.

```text
src/
├── arranger/
│   ├── client.ts               # fetches Arranger introspection endpoints
│   ├── conditionInputValidation.ts # validates build_sqon conditions against a catalogue
│   ├── queryBuilder.ts         # utilities for building GQL queries
│   ├── queryResults.ts         # utilities for compressing GQL query results
│   ├── queryValidation.ts      # Arranger query validation
│   ├── sqonSummary.ts          # renders a SQON as plain English, and counts its conditions
│   ├── types.ts                # response types for introspection payloads
│   └── validation.ts           # validates the connection to Arranger
├── http/
│   ├── requestBody.ts          # reads and size-caps the request body
│   └── server.ts               # serves the MCP handler on node:http, with Host and Origin guards
├── mcp/
│   ├── buildSqonTool.ts        # build SQON tool
│   ├── cacheHints.ts           # freshness hints published on cacheable results
│   ├── executeQueryTool.ts     # execute query tool
│   ├── instructions.ts         # server instructions, returned by server/discover
│   ├── prompts.ts              # registers MCP prompts
│   ├── requestState.ts         # signs and verifies execute_query's confirmation state
│   ├── resources.ts            # registers MCP resources
│   ├── sqonCheatSheet.ts       # compact SQON reference, returned by get_sqon_schema
│   └── tools.ts                # registers MCP tools
├── utils/
│   ├── config.ts               # env/config parsing
│   ├── errors.ts               # error handling utilities
│   └── logger.ts               # pino logger wrapper
├── index.ts                    # entrypoint for the application
└── server.ts                   # creates the MCP server
```

## Quick Start

1. Install dependencies:

```bash
# from project root
npm ci
```

2. Configure environment variables:

> [!NOTE]
> See [Configuration](#configuration) for more details. This copies `.env.schema` and generates the signing key it cannot carry.

```bash
# from project root
npm run mcp-server:setup-env
```

3. Build Arranger modules:

```bash
# from project root
npm run modules:build
```

4. (Optional) Ensure Elasticsearch and Arranger Server are running.

> [!NOTE]
> This is only necessary if you are developing against a local Arranger Server. See [Testing](#testing) for more details.

```bash
# from project root
make start-es
ES_INDEX=file_centric DOCUMENT_TYPE=file CONFIGS_PATH=$(pwd)/docker/server npm run dev:server
```

5. Start the MCP Server:

```bash
# from project root
npm run mcp-server:dev
```

## Configuration

Configuration of this application is done by providing [environment variables](#environment-variables) to the application at run time.

> [!WARNING]
> If **required** environment variables are not available or misconfigured at run time, the application will shut down immediately.

An example environment variables file is located at [`.env.schema`](./.env.schema). This example file lists all available configuration variables, prepopulated with working defaults. Because its `MCP_HOST` of `0.0.0.0` binds every interface, two variables are demanded of it that a loopback bind would not need: `MCP_ALLOWED_HOSTS`, which it sets for you, and `MCP_REQUEST_STATE_SECRET`, which it cannot, since no secret belongs in a committed file. Copy the file and generate that one value:

```bash
# from apps/mcp-server
npm run setup-env
```

It does not overwrite an existing `.env` with the template, but it fills in the key if that is missing. Two narrower commands exist for the cases it does not cover:

| Command                         | Does                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `npm run generate-secret`       | Writes a key into an existing `.env`, without printing it.                   |
| `npm run generate-secret:print` | Prints a key to stdout and touches no file, to paste into a secrets manager. |

Each has a `mcp-server:`-prefixed alias at the repository root. Both refuse to replace a key `.env` already holds; to override that, run `npm run generate-secret -- --force` from `apps/mcp-server`, where `--` is npm's separator for passing an argument to the script rather than to npm itself. Run it from the root instead and npm reads the flag before the script can, so the refusal stands. Both generate with `node:crypto` rather than `openssl`, which is absent from the `node:24-alpine` deploy image and from a stock Windows shell.

Setting `MCP_HOST=127.0.0.1` instead is the other way to start: a loopback bind requires neither variable.

### Environment Variables

| Name                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Type     | Required     | Default                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------ | ------------------------------------------------------- |
| `ARRANGER_BASE_URL`           | URL for the Arranger Server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `string` | **Required** | `http://localhost:5050`                                 |
| `ARRANGER_CATALOGUES`         | Comma-separated list of Arranger catalogues to expose to the MCP Server                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `string` | **Required** | `server`                                                |
| `ARRANGER_REQUEST_TIMEOUT_MS` | Timeout for requests to Arranger                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `number` | Optional     | `10_000`                                                |
| `MCP_HOST`                    | Interface the MCP Server binds to. A loopback value (`127.0.0.1`, `localhost`, `::1`) defaults both allowlists below to the localhost hostnames; any other value requires `MCP_ALLOWED_HOSTS` and `MCP_REQUEST_STATE_SECRET`.                                                                                                                                                                                                                                                                                                                      | `string` | Optional     | `0.0.0.0`                                               |
| `MCP_PORT`                    | Port the MCP Server will listen for requests on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `number` | Optional     | `3100`                                                  |
| `MCP_PATH`                    | Endpoint for the MCP Streamable HTTP transport                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `string` | Optional     | `/mcp`                                                  |
| `PING_PATH`                   | Endpoint for liveness probes, answered with `200` and a JSON body. The route answers before the Host and Origin guards, so a probe connecting to the pod IP is not refused, and it checks no dependency. Must start with `/` and differ from `MCP_PATH`.                                                                                                                                                                                                                                                                                           | `string` | Optional     | `/ping`                                                 |
| `MCP_ALLOWED_HOSTS`           | Comma-separated hostnames clients use to reach this server (e.g. `arranger-mcp,mcp.example.org`), matched against the `Host` header for DNS rebinding protection. **Required whenever `MCP_HOST` is not loopback**: the server exits at startup rather than bind a routable interface unguarded. Set it to `*` only when an upstream gateway validates `Host` on your behalf.                                                                                                                                                                      | `string` | Conditional  | localhost hostnames on a loopback bind                  |
| `MCP_ALLOWED_ORIGINS`         | Comma-separated browser origin hostnames allowed to call this server. An empty list is still a live check, not a disabled one: a request carrying no `Origin` header (every non-browser MCP client) passes, and any browser origin is refused.                                                                                                                                                                                                                                                                                                     | `string` | Optional     | localhost hostnames on a loopback bind, otherwise empty |
| `MCP_REQUEST_STATE_SECRET`    | HMAC key used by the server to sign `execute_query` confirmations, so the query approved by a user is the query that runs. Must be at least 32 bytes; generate one with `npm run generate-secret`. **Required whenever `MCP_HOST` is not loopback**, and the server exits at startup without it: each process would otherwise sign with a key it generated for itself, so a second replica cannot verify a confirmation issued by the first one and every confirmed query fails. On a loopback bind it is optional, and a per-process key is used. | `string` | Conditional  | a key generated per process, on a loopback bind only    |
| `MCP_MAX_BODY_BYTES`          | Largest request body accepted, in bytes; anything above it is refused with `413`. The default preserves the `100kb` limit `express.json()` applied before this app served MCP on plain `node:http`, which the MCP SDK does not replace. Raise it if a legitimate payload is found to exceed it, for example an `execute_query` SQON filtering on a very large set of identifiers.                                                                                                                                                                  | `number` | Optional     | `102_400` (100kb)                                       |
| `LOG_LEVEL`                   | Pino [log level](https://getpino.io/#/docs/api?id=level-1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `string` | Optional     | `info`                                                  |

## Testing

### Local Arranger

To test the MCP Server against a **local** instance of Arranger Server:

1. Confirm your [`apps/mcp-server/.env`](.env) configuration aligns with your local Arranger server.

2. Ensure ES and Arranger Server are running:

```bash
# from project root

# start ES (note: you may need to seed ES with `make seed-es` after if this is your first time)
make start-es

# start Arranger Server (config may vary)
ES_INDEX=file_centric DOCUMENT_TYPE=file CONFIGS_PATH=$(pwd)/docker/server npm run dev:server
```

3. Start the MCP Server:

```bash
# from project root
npm run mcp-server:dev
```

4. Start the [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```bash
# from project root
npm run mcp-server:inspect
```

5. You can then open the MCP Inspector URL in your web browser (`http://localhost:6274/?MCP_PROXY_AUTH_TOKEN={AUTH_TOKEN}`), connect to the MCP Server via Streamable HTTP, and test the Resources and Tools.

### Remote Arranger

To test against a **remote** instance of Arranger Server:

1. Update the `ARRANGER_BASE_URL` and `ARRANGER_CATALOGUES` in your MCP Server `.env` file to point to and reflect the state of your remote Arranger.
2. Follow steps 3-5 of the [**local**](#local-arranger) testing instructions.

### Chatting with an LLM

`execute_query` needs a client that speaks the `2026-07-28` MCP spec and supports elicitation, which most model hosts (including LM Studio) do not yet. Until Arranger has its own chat host, use the MCP TypeScript SDK's example CLI host, which works with any OpenAI-compatible endpoint, including Ollama.

You need Node 20 or later, pnpm 10, and an Ollama server, local or remote, with a tool-calling model.

1. Start the MCP Server against a local Arranger (steps 1-3 of [Local Arranger](#local-arranger)) or a remote one ([Remote Arranger](#remote-arranger)).

2. Pull a model, unless your Ollama server already has one:

```bash
ollama pull gemma4:e4b
```

3. Clone and build the SDK's CLI host:

```bash
# from outside this project
git clone https://github.com/modelcontextprotocol/typescript-sdk.git
cd typescript-sdk
git checkout @modelcontextprotocol/client@2.1.0
pnpm install
pnpm build:all
```

4. From the `typescript-sdk` clone, start a chat:

```bash
OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_API_KEY=ollama \
  pnpm --filter @mcp-examples/cli-client start -- \
  --server http://127.0.0.1:3100/mcp \
  --protocol-version 2026-07-28 \
  --provider openai \
  --model gemma4:e4b
```

| Setting                         | Description                                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `OPENAI_BASE_URL`               | The model endpoint. For a remote server, use `http://<host>:11434/v1`.                                          |
| `OPENAI_API_KEY`                | The client refuses to start without one. Ollama ignores the value.                                              |
| `--protocol-version 2026-07-28` | Without it, the client can fall back to the 2025-era handshake, which this server refuses.                      |
| `--provider openai`             | Without it, the client picks a provider from whichever API key your shell has set, such as `ANTHROPIC_API_KEY`. |
| `--model`                       | Required, or set `OPENAI_MODEL`. The client's own default only finds OpenAI models.                             |

5. Type `/servers` and check that the negotiated protocol is `2026-07-28`. `/tools` should list five tools.

6. Ask something that needs the whole workflow, such as `what catalogues are there, and how many records are in the first one?`

Each tool call prints as `→ mcp__127__list_catalogues {…}`. Expect `list_catalogues`, `get_catalogue_fields`, `build_sqon`, then `execute_query`. `execute_query` then pauses under `[elicitation request]`, showing the GraphQL query and variables it built, and asks `Execute this query? (...) [yes/no] (required):`:

- `yes` runs the query.
- `no`, `decline` or `cancel` skips it. The tool returns `executed: false` and nothing is sent to Arranger.

Answer within 10 minutes. After that the confirmation expires, the call fails, and the model has to call `execute_query` again.

**Limits of this client:**

- **Tool rounds:** at most 8 model replies with tool calls per question. A model that retries a lot after validation errors can hit this, and the client prints `(stopped: tool-call round limit reached)`. Ask again, or narrow the question.
- **Reply length:** each model reply is capped at 1024 tokens. A thinking model can spend that on reasoning and return an empty or cut-off answer. If that happens, try `llama3.1:8b`.
- **System prompt:** there is no option to set one. The client uses its own short prompt plus this server's instructions, which is the combination worth testing.

**Troubleshooting:**

| Symptom                                         | Cause                                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `No mainline gpt-<version> model found`         | Neither `--model` nor `OPENAI_MODEL` is set.                                                                                                     |
| Unsupported protocol version (`-32022`)         | `--protocol-version 2026-07-28` is missing.                                                                                                      |
| `Invalid Host` (HTTP `403`)                     | The hostname you dialled is not in `MCP_ALLOWED_HOSTS`. Dial `127.0.0.1`, or add the hostname.                                                   |
| The model chats but never calls a tool          | The model does not support tool calling. Try `qwen3:8b` or `llama3.1:8b`.                                                                        |
| The model ignores the workflow or forgets tools | Ollama silently truncates prompts past its context window. Raise it on the Ollama server, with `OLLAMA_CONTEXT_LENGTH` or a Modelfile `num_ctx`. |
| `Invalid or expired requestState`               | The confirmation waited more than 10 minutes, or the server restarted without `MCP_REQUEST_STATE_SECRET` set.                                    |

## Not Implemented Yet

- stdin/stdout server transport
- authentication
