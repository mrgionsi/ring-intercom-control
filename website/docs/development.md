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

Backend tests use a temporary SQLite file. To also run the data-access tests
against Postgres, point `TEST_DATABASE_URL` at a throwaway database (its app
tables are dropped first):

```bash
cd backend
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/ring_test npm test
```

For example, start one with
`docker run --rm -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ring_test postgres:17-alpine`.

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
