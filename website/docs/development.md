---
sidebar_position: 5
---

# Development

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

## Prerequisites

- Node.js `24.14.1` or newer
  - `.nvmrc` pins the local baseline to `24.14.1`
  - CI currently runs the app test jobs on Node `24.14.1`
- npm bundled with your selected Node runtime

## Local run

Terminal 1:

```bash
cd backend
npm install
npm run dev
```

Terminal 2:

```bash
cd frontend
npm install
npm run dev
```

## Tests

```bash
cd backend && npm test
cd ../frontend && npm test
```

Backend tests use temporary SQLite files. Set `TEST_DATABASE_URL` to also run
every database test against Postgres: data access, the adapter, schema
creation and upgrades, the app with sessions in Postgres, and the SQLite to
Postgres migration. Each test file creates and drops its own schema in that
database, so use a throwaway database:

```bash
cd backend
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/ring_test npm test
```

For example, start one with
`docker run --rm -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ring_test postgres:17-alpine`.
CI runs the backend tests this way, against a `postgres:17-alpine` service, so
both databases are tested on every pull request into `main` or `dev`.

Database code layout:

- `backend/src/dbClient.ts`: the `SqlClient` adapter for SQLite and Postgres
- `backend/src/db.ts`: schema creation and upgrades, and all queries
- `backend/src/migrateSqliteToPostgres.ts` and
  `backend/src/scripts/migrate-sqlite-to-postgres.ts`: the migration and its CLI

Write new queries once with `?` placeholders and SQL both databases accept, and
add a test to `backend/test/db.test.ts`, which runs on both.

## Docs site

```bash
cd website
npm install
npm run start
```

## Security audit

```bash
cd backend && npm run security:check
cd ../frontend && npm run security:check
cd ../website && npm audit
```

Known residual audit findings are documented in the root README. Avoid
`npm audit fix --force` unless you have validated the resulting major-version
changes against Ring integration behavior.
