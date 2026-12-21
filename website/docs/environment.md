---
sidebar_position: 4
---

# Environment Variables

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

This page documents environment variables used by the project runtime, Docker Compose setup, frontend proxy server, and test tooling.

## Docker Compose (`docker-compose/.env`)

These variables are read by `docker-compose/docker-compose.yml`.

### Images and ports

- `BACKEND_IMAGE`
  - Backend container image tag (default example: `ghcr.io/mrgionsi/ring-intercom-control-backend:latest`)
- `FRONTEND_IMAGE`
  - Frontend container image tag (default example: `ghcr.io/mrgionsi/ring-intercom-control-frontend:latest`)
- `BACKEND_PORT`
  - Host port mapped to backend container port `3001`
- `FRONTEND_PORT`
  - Host port mapped to frontend container port `5173`

### Backend runtime (compose-provided)

- `NODE_ENV`
  - Backend runtime mode (Compose default: `production`)
- `TRUST_PROXY`
  - Number of trusted proxy hops used by Express (Compose example default: `0`)
  - Use `0` when the backend is reached directly, without a reverse proxy
  - Use `1` when the backend is behind one trusted reverse proxy hop, such as Traefik
- `LOG_LEVEL`
  - Backend log verbosity: `error`, `warn`, `info` or `debug` (Compose default: `info`)
  - Case-insensitive; set `debug` to troubleshoot Ring connection, auth and unlock issues
- `DB_PATH`
  - SQLite database path inside the backend container (Compose default: `/data/data.db`)
- `SESSION_DB_FILE`
  - SQLite session database filename stored next to `DB_PATH` (Compose default: `session.db`)
- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`
  - Only used with `docker-compose/docker-compose.postgres.yml` (see [Database](#database));
    `POSTGRES_PASSWORD` is required there, the others default to `ring` / `ring_intercom`
- `SESSION_SECRET`
  - Required; session signing secret
- `MASTER_KEY`
  - Required; base64 key for encrypting Ring refresh tokens (must decode to 32 bytes)
- `ADMIN_USERNAME`
  - Required; bootstrap admin username
- `ADMIN_PASSWORD_HASH`
  - Required; bcrypt hash for bootstrap admin password
- `CLIENT_ORIGIN`
  - Allowed browser origin for CORS (for example `http://localhost:5173`)
- `GUEST_INSTRUCTIONS_DIR`
  - Folder with the guest check-in instructions inside the backend container (Compose: `/app/guest-instructions`, bind-mounted read-only from `docker-compose/guest-instructions`)
  - See [Guest Check-in Instructions](./guest-instructions)

### Frontend runtime (compose-provided)

- `BACKEND_URL`
  - Backend origin used by the frontend Node server to proxy `/api/*` requests
  - Typical container value: `http://backend:3001`
- `PROXY_TIMEOUT_MS`
  - Timeout for frontend server proxy requests to backend (milliseconds)
- `MAX_BODY_BYTES`
  - Maximum proxied API request body size accepted by the frontend server (default `6291456`; keep it above 5 MB so guest instruction images can be uploaded)

### Portainer / Traefik-specific variables

- `TRAEFIK_HOST`
  - Optional hostname used by `docker-compose/docker-compose.portainer.yml` for the Traefik router rule
  - Default example: `intercom.srv.home.gionsi.me`

## Backend API (`backend/src/config.ts`)

Backend process variables and defaults:

- `NODE_ENV` (default: `development`)
- `TRUST_PROXY` (default: `0`; must be a non-negative integer)
- `PORT` (default: `3001`; must be a positive integer)
- `CLIENT_ORIGIN` (default: `http://localhost:5173`)
- `ADMIN_USERNAME` (required)
- `ADMIN_PASSWORD_HASH` (required)
- `SESSION_SECRET` (required; must be at least 32 characters when `NODE_ENV=production`)
- `MASTER_KEY` (required; must decode from base64 to exactly 32 bytes)
- `DB_CLIENT` (default: `sqlite`; `sqlite` or `postgres`, see [Database](#database))
- `DB_PATH` (default: `./data.db`; SQLite only)
- `SESSION_DB_FILE` (default: `session.db`; SQLite only)
- `DATABASE_URL` (Postgres only; when unset, the standard `PG*` variables are used)
- `UNLOCK_EVENTS_MAX` (default: `10000`; must be a positive integer)
- `LOG_LEVEL` (default: `info`; one of `error`, `warn`, `info`, `debug`, case-insensitive; unknown values fall back to `info` with a warning)
- `GUEST_INSTRUCTIONS_DIR` (default: `./guest-instructions`; folder with `<lang>.html` guest instructions and their images, see [Guest Check-in Instructions](./guest-instructions))
- `GUEST_INSTRUCTIONS_DATA_DIR` (default: `guest-instructions-data` next to `DB_PATH`, i.e. `/data/guest-instructions-data` in Docker; must not overlap `GUEST_INSTRUCTIONS_DIR`; writable folder for instructions and images edited on the Links page)

## Database

The backend supports two databases, chosen with `DB_CLIENT`. In both cases the
schema is created (or upgraded) automatically on startup.

### SQLite (default)

- `DB_CLIENT=sqlite` or unset.
- Data is stored in the file at `DB_PATH`; sessions in `SESSION_DB_FILE`, next
  to it. In Docker, mount `/data` as a volume.
- Existing SQLite files keep working as before, including databases created by
  older releases (missing tables and columns are added on startup).

### Postgres

- `DB_CLIENT=postgres`
- `DATABASE_URL`, for example
  `postgres://ring:password@db.example.lan:5432/ring_intercom`. Append
  `?sslmode=require` when the server requires TLS.
- Instead of `DATABASE_URL` you can use `PGHOST`, `PGPORT`, `PGUSER`,
  `PGPASSWORD` and `PGDATABASE`.
- The database must exist and the user needs permission to create tables in
  its default schema. Sessions are stored in the same database, in a table
  named `session`. `DB_PATH` and `SESSION_DB_FILE` are ignored.
- The backend exits at startup if it cannot connect.

With Docker Compose, `docker-compose/docker-compose.postgres.yml` adds a
`postgres` service and points the backend at it:

```bash
cd docker-compose
# set POSTGRES_PASSWORD (and optionally POSTGRES_USER / POSTGRES_DB) in .env
docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d
```

### Switching an existing install

Moving existing data from SQLite to Postgres is **not supported yet**: a new
Postgres database starts empty, so users, Ring accounts and guest links must be
created again. Your SQLite file is left untouched, so you can switch back by
removing `DB_CLIENT=postgres`.

## Frontend browser app (`frontend/src/api.ts`)

- `VITE_API_BASE`
  - Optional base URL prepended to frontend API requests
  - Typical local dev value: empty (frontend proxies `/api/*`)

## Frontend static/proxy server (`frontend/server.mjs`)

Variables used by the production frontend Node server:

- `PORT` (default: `5173`)
- `BACKEND_URL`
  - Backend origin used for proxying `/api/*` requests (required in container setup)
- `PROXY_TIMEOUT_MS` (default: `15000`)
- `MAX_BODY_BYTES` (default: `6291456`, 6 MiB, enough for 5 MB image uploads in the guest instructions editor)
- Optional HTTPS (see [Deployment → HTTPS without a reverse proxy](./deployment#https-without-a-reverse-proxy)):
  - `SSL_CERT_PATH` (default: `/certs/cert.pem`), `SSL_KEY_PATH` (default: `/certs/key.pem`)
  - `ENABLE_SSL` (default: `false`)
  - `SSL_SELF_SIGNED` (default: `false`), `SSL_SELF_SIGNED_HOSTS` (default: `localhost,127.0.0.1`)
  - `HTTPS_PORT` (default: `8443`)
  - `SSL_REDIRECT_HTTP` (default: `false`), `HTTPS_REDIRECT_PORT` (default: `443`)

## Test and utility variables (optional)

### Smoke test (`scripts/smoke-test.mjs`)

- `SMOKE_BASE_URL` (default: `http://localhost:3001`)
- `SMOKE_USERNAME`
- `SMOKE_PASSWORD`

### Backend tests (`backend/test`)

- `TEST_DATABASE_URL`
  - Optional; when set, `backend` tests also run the data-access suite against this Postgres database. Use a throwaway database: the app's tables are dropped first.

### Frontend E2E / Playwright (`frontend/playwright.config.ts`)

- `CI`
- `E2E_ADMIN_PASSWORD_HASH`
- `ADMIN_PASSWORD_HASH`
- `SESSION_SECRET`
- `E2E_USERNAME`
- `E2E_DB_PATH`

### Frontend E2E tests

- `E2E_PASSWORD` (used by `frontend/e2e/*.spec.ts`)
- `E2E_USERNAME` (used by `frontend/e2e/*.spec.ts`)

## Notes

- For Docker Compose local usage, edit `docker-compose/.env` rather than hardcoding values in `docker-compose/docker-compose.yml`.
- In production over HTTPS, keep backend `NODE_ENV=production` to preserve secure cookie behavior.
- Use `TRUST_PROXY=0` for direct deployments without a reverse proxy.
- Use `TRUST_PROXY=1` when the backend is behind one trusted reverse proxy hop, such as Traefik.
- `docker-compose/docker-compose.portainer.yml` expects the external Docker network `ring-intercom` to exist.
- `docker-compose/docker-compose.portainer.yml` also references `traefik_default`, which should already exist as the external network used by your Traefik deployment.
- Container stdout/stderr is visible via `docker logs` and `docker compose logs`.
- Set `LOG_LEVEL=debug` to get detailed backend logs (Ring API connection, 2FA flow, unlock attempts, auth rejections). Secrets such as passwords and Ring refresh tokens are never logged.
