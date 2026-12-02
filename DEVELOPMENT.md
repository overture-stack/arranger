# Development Guide

Internal guide for developers working on this codebase: local setup, repo structure, development workflow, and AI tooling conventions.

For community contribution guidelines (forks, PRs, code of conduct) see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Prerequisites

- [Node.js](https://nodejs.org/) v24 or higher
- [Docker](https://www.docker.com/) v4.39.0 or higher

---

## Repo structure

This is an npm workspaces monorepo managed with [Turborepo](https://turbo.build/).

```
modules/
  types          : shared TypeScript types; consumed by all other modules
  sqon           : SQON query builder
  graphql-router : GraphQL server, query validation, SearchClient abstraction
  components     : React UI component library
  charts         : chart components

apps/
  search-server  : Express server; reads process.env, wires modules together
  mcp-server     : MCP server

integration-tests/
  server         : full-stack integration tests against a running search engine
  import         : npm package import/indexing integration tests
```

**Key convention:** modules do not read `process.env`. Configuration flows in as typed function parameters. Only `apps/` read the environment.

---

## Local development

Start a local search engine and seed test data:

```bash
make start-es       # starts Elasticsearch alone, for a host-run dev server
make seed-es        # seeds test documents into file_centric_1.0
```

`make start` brings up Elasticsearch, Kibana and a containerized Arranger server together; prefer `make start-es` when you are going to run the server yourself with `npm run dev:server`.

**If `make start-es`/`make start` fails with a container name conflict** (`Container name ".../elasticsearch.local" is already in use`): a stopped container from a previous session already exists under that name, outside this run's compose project. Start it directly instead of letting compose recreate it: `docker start elasticsearch.local`. Confirm it's actually healthy, not just running, since Docker's own health-check label can lag behind the real state right after startup: `curl -u elastic:unsafePassword123 "http://localhost:9200/_cluster/health?pretty"`, looking for `"status": "green"`.

**No OpenSearch equivalent exists yet.** `docker ps -a` may show a stopped `opensearch.local` container from earlier ad hoc testing, but there is no `docker-compose.yml` service or Makefile target for it: `make start-es`/`make start` are Elasticsearch-only today. Tracked under the OpenSearch-first migration in [`.dev/roadmap.md`](.dev/roadmap.md).

The local cluster **does** run with authentication: `docker-compose.yml` sets `xpack.security.enabled: "true"`, and the Makefile passes the credentials it defines (`ES_USER=elastic`, `ES_PASS=unsafePassword123`) through to both the cluster and the containerized server. Use those same values in `apps/search-server/.env` when running the server on the host. For the minimum permissions each feature needs on a cluster you do not control, see the [search engine permissions reference](docs/setup.md#search-engine-permissions) in the setup documentation.

Start the development server (watches `sqon`, `types`, `graphql-router`, and `search-server`):

```bash
npm run dev:server
```

Start component development (watches `types` and `components`):

```bash
npm run dev:components
```

### Two build entry points: turbo and wireit

Two tools build the packages, each for its own job, and they must not overlap:

| Tool | Job | Script it runs |
| --- | --- | --- |
| Turborepo | Builds and tests across packages, in dependency order, rebuilding only what changed: CI, `npm run modules:build`, `npx turbo run build` | Each package's `build` |
| wireit | Watches a package and its local dependencies while you edit, as `npm run watch` and `npm run dev:components` do, for example with the components linked into a local portal | `build:with-dependencies`, in `sqon`, `types` and `components` |

**A package's `build` script builds that package alone and never another.** A `build` that builds another package runs a rebuild turbo did not schedule, so it can empty a `dist/` that tests turbo started are reading, and those tests then fail at random. Cross-package dependencies belong in the wireit script `build:with-dependencies` only.

To build one package with its local dependencies outside watch mode, run `npm run build:with-dependencies` in it, which the root `npm run components:build` and `npm run types:build` also do, or `npx turbo run build --filter=<package>...` from the root.

---

## Tests

Run all module and app unit tests:

```bash
npm run test
```

Run the subset used during local development (excludes integration tests):

```bash
npm run test:dev
```

Run tests for a specific workspace:

```bash
npm run test -w modules/graphql-router
```

Integration tests require a running search engine:

```bash
make start
npm run test -w integration-tests/server
```

The search engine's own protection of enforced catalogues' indices is tested by a separate run, against OpenSearch with its security plugin on. It needs Docker, which it reaches through Testcontainers as the Docker CLI would, `DOCKER_HOST` included, and starts and removes a throwaway container of its own on a port Docker picks:

```bash
npm run test:secured -w integration-tests/server
```

It creates an account for `ES_USER` and one for `SEARCH_ENGINE_PROTECTED_USER`, each with a role reaching only its own catalogues' indices, and checks that each account reads only those, that a search server reads an enforced catalogue through the protected account, that one reading it with `ES_USER` alone serves none of its records, and that a catalogue whose index declares an `usher` value is held to it. The plain `test` script skips these files. The run covers OpenSearch only: an Elasticsearch deployment needs the same roles written in Elasticsearch's own privilege syntax. `npm run test:secured -w integration-tests/server -- --setup-only` starts the engine and sets it up without running the tests.

**Note:** always run tests from the monorepo root using `-w <workspace>`: never `cd` into a module. This matches the Jenkins pipeline behaviour.

---

## Working documents

The `.dev/` directory is the shared context layer for this project. It is the canonical record of planned work, known issues, and session history. It is read by developers, AI coding agents, and anyone onboarding to the project.

- [`.dev/roadmap.md`](.dev/roadmap.md): planned features, architectural evolution, CI/CD phases. Items are open unless marked `[done]` or `[in progress]`.
- [`.dev/tech-debt.md`](.dev/tech-debt.md): known issues and design weaknesses found during development. Entries marked `standalone: yes` can be picked up freely; others depend on roadmap work.
- [`.dev/sessions/`](.dev/sessions/): one file per contributor per day (`YYYY-MM-DDTHHMMSS.md`), logging what was done each session, key decisions made, and open threads.

**Session discipline:** at the end of any meaningful work session, update these documents to reflect what changed. This keeps the documents useful for the next person (or agent) who picks up the work.
If working with an AI agent, this process will be done automatically by stating "we're done here" or similar (note: WIP).

---

## Using a custom search client

`arrangerRouter` accepts an optional `esClient` parameter. If you pass one in, Arranger skips its own client setup and uses yours directly. This is the right approach when you need connection behaviour Arranger does not configure itself - for example, AWS IAM authentication for Amazon OpenSearch Service.

**AWS example** (in your own server, not in Arranger):

```ts
import { Client } from '@opensearch-project/opensearch';
import { AwsSigv4Signer } from '@opensearch-project/opensearch/aws';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import arrangerRouter from '@overture-stack/arranger-graphql-router';

const esClient = new Client({
  ...AwsSigv4Signer({
    region: 'us-east-1',
    service: 'es',              // 'es' for OpenSearch Service, 'aoss' for Serverless
    getCredentials: () => defaultProvider()(),
  }),
  node: 'https://your-cluster.us-east-1.es.amazonaws.com',
});

const router = await arrangerRouter({
  esClient,
  configs: {
    esIndex: 'your-index',
    documentType: 'YourType',
  },
});
```

`defaultProvider` resolves credentials from wherever they are available in the environment: the `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` env vars, an IAM role attached to the instance or container, a local `~/.aws` profile, and so on. It is part of the AWS SDK v3 (`@aws-sdk/credential-provider-node`) and is a dependency of your server, not of Arranger.

---

## AI coding tools

This project has first-class support for AI coding assistants. Agent instruction files at the root tell each tool about project conventions, working documents, and session discipline:

- [`CLAUDE.md`](CLAUDE.md): Claude (Claude Code CLI and desktop)
- [`AGENTS.md`](AGENTS.md): Codex, GitHub Copilot, and other general-purpose agents

`CLAUDE.md` only points Claude at `AGENTS.md`, which is the single canonical source for this project's conventions, so update `AGENTS.md`.

Copilot previously had its own `.github/copilot-instructions.md`; it was retired 2026-08-17 because Copilot's coding agent, CLI, and VS Code Chat all read `AGENTS.md` directly now, so a second copy only created drift. See agentics' `CHANGELOG.md` § `copilot-instructions-retire-not-sync`.

**Start of session:** read `roadmap.md`, `tech-debt.md`, and the most recent file(s) in `.dev/sessions/` before starting work. The agent instruction files embed a checklist for this.

**End of session:** update the `.dev/` documents and extend today's file in `.dev/sessions/`. This is the handoff to the next session: whether that is you, a colleague, or an AI agent.
