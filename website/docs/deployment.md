---
sidebar_position: 3
---

# Deployment

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

## Docker images

The project publishes two images:

- backend: `ghcr.io/mrgionsi/ring-intercom-control-backend`
- frontend: `ghcr.io/mrgionsi/ring-intercom-control-frontend`

Tags include package version, sha-based tags, and optional manual release tags.

## Deploy via Docker Compose

Use `docker-compose/docker-compose.yml` with `docker-compose/.env`.

For a complete variable reference, see [Environment Variables](./environment).

Recommended flow:

1. Copy the example env file.
2. Fill in the required secrets.
3. Start the stack.

```bash
cd docker-compose
cp .env.example .env
docker compose up -d
```

Notes:

- Set `CLIENT_ORIGIN` to the browser-facing frontend URL, for example
  `http://192.168.1.50:5173`.
- In the frontend container, `BACKEND_URL` should normally point to the Docker
  service name, for example `http://backend:3001`.
- Set `TRUST_PROXY=0` when the backend is not behind a reverse proxy or `TRUST_PROXY=1` if you run backend behind proxy (i.e. Traefik)
- If you paste `ADMIN_PASSWORD_HASH` directly into Compose YAML, escape each
  `$` as `$$`.
- Guest check-in instructions are read from `docker-compose/guest-instructions`,
  mounted read-only into the backend. See
  [Guest Check-in Instructions](./guest-instructions).

### Using Postgres

SQLite is the default. To store data in the bundled Postgres service, add to
`.env`:

```env
DB_CLIENT=postgres
COMPOSE_PROFILES=postgres
POSTGRES_PASSWORD=replace-with-random-password
```

and run `docker compose up -d`. To move an existing SQLite install, copy its
data once Postgres is up:

```bash
docker compose exec backend /nodejs/bin/node dist/scripts/migrate-sqlite-to-postgres.js
docker compose restart backend
```

See [Database](./environment#database) for external servers and migration
details. For Portainer, see [Postgres in Portainer](#postgres-in-portainer).

## Deploy via Portainer

Use `docker-compose/docker-compose.portainer.yml` when deploying behind Traefik
and keeping the backend private on the internal `ring-intercom` Docker
network.

Recommended flow:

1. Create the external Docker networks if they do not already exist:
   `ring-intercom`.
2. Open Portainer and create a new stack.
3. Paste or import `docker-compose/docker-compose.portainer.yml`.
4. Add the environment variables in the Portainer stack UI.
5. Deploy the stack.

Notes:

- In Portainer, bcrypt hashes for `ADMIN_PASSWORD_HASH` should also be escaped
  as `$$` when they are consumed by the stack. This applies even when you enter
  the value through Portainer's variables UI.
- Set `TRUST_PROXY=1` when running behind Traefik or another single trusted
  reverse proxy hop or `TRUST_PROXY=0` if you are exposing direct IP.
- `frontend` is attached to both `traefik_default` and `ring-intercom`.
- `backend` is attached only to `ring-intercom` and is not exposed publicly.

### Postgres in Portainer

The stack uses SQLite by default. `docker-compose.portainer.yml` contains a
commented-out `postgres` service (internal `ring-intercom` network only, no
published ports). To enable it:

1. Uncomment the `postgres` service, the backend's `depends_on` block and the
   `ring-intercom-postgres` volume.
2. In the stack environment, set `DB_CLIENT=postgres` and `POSTGRES_PASSWORD`
   (letters and digits, or URL-encoded). `POSTGRES_USER` and `POSTGRES_DB`
   default to `ring` / `ring_intercom`.
3. Update the stack. To keep existing data, open the backend container's
   console in Portainer (or use `docker exec`) before anyone logs in, run
   `/nodejs/bin/node dist/scripts/migrate-sqlite-to-postgres.js`, then restart
   the backend container.

To use an external Postgres server instead, leave the service commented out
and set `DB_CLIENT=postgres` and `DATABASE_URL`.
- Keep `CLIENT_ORIGIN` set to the frontend URL seen by the browser.
- Keep `BACKEND_URL` in the frontend container pointed at the internal Docker
  service, usually `http://backend:3001`.
- `traefik_default` is expected to already exist as the external network used by
  your Traefik deployment.

Create the networks from the Docker host if needed:

```bash
docker network create ring-intercom
```

## HTTPS without a reverse proxy

Traefik (or any other reverse proxy) is not required for HTTPS. The frontend
container can terminate TLS itself. HTTPS is opt-in: without the variables
below the container serves plain HTTP on port `5173`, exactly as before.

When HTTPS is enabled the container serves:

- HTTPS on `HTTPS_PORT` (default `8443`; map it to `443` on the host);
- plain HTTP on `PORT` (default `5173`), either as before or, with
  `SSL_REDIRECT_HTTP=true`, as a redirect to HTTPS. Requests from inside the
  container (the Docker health check) are never redirected.

The `/api/*` proxy to the backend works the same over HTTPS, and the frontend
adds `X-Forwarded-Proto: https` so the backend can set secure session cookies.
Set `TRUST_PROXY=1` on the backend so it trusts that header, and set
`CLIENT_ORIGIN` to the HTTPS URL, for example `https://192.168.1.50`.

### Quick start: self-signed certificate (Docker Compose)

`docker-compose/docker-compose.https.yml` turns HTTPS on for the standard
stack. It generates a self-signed certificate on first start and keeps it in
the `ring-intercom-certs` volume, so it stays the same across restarts:

```bash
cd docker-compose
docker compose -f docker-compose.yml -f docker-compose.https.yml up -d
```

Then open `https://<host>/` and accept the browser warning once (or import
`/certs/cert.pem` from the volume into your devices' trust store). List the
names and IPs you use to reach the app in `SSL_SELF_SIGNED_HOSTS`, for example
`SSL_SELF_SIGNED_HOSTS=localhost,127.0.0.1,192.168.1.50,intercom.lan` in
`.env`; delete the volume to regenerate the certificate after changing it.

### Using your own certificate

Create a self-signed certificate with one openssl command (or use one from
your own CA or Let's Encrypt):

```bash
mkdir -p certs && openssl req -x509 -newkey rsa:2048 -nodes -days 825 -keyout certs/key.pem -out certs/cert.pem -subj "/CN=intercom.lan" -addext "subjectAltName=DNS:intercom.lan,DNS:localhost,IP:192.168.1.50"
```

The container runs as uid `65532`, so make sure it can read both files
(`chmod 644 certs/*.pem`, or `chown 65532 certs/key.pem`). Mount them and point
the container at them:

```yaml
services:
  frontend:
    environment:
      SSL_CERT_PATH: /certs/cert.pem
      SSL_KEY_PATH: /certs/key.pem
      SSL_REDIRECT_HTTP: "true"
    ports:
      - "5173:5173"
      - "443:8443"
    volumes:
      - ./certs:/certs:ro
```

Or with `docker run`:

```bash
docker run --rm -p 5173:5173 -p 443:8443 -v "$PWD/certs:/certs:ro" -e SSL_CERT_PATH=/certs/cert.pem -e SSL_KEY_PATH=/certs/key.pem -e BACKEND_URL=http://host.docker.internal:3001 ghcr.io/mrgionsi/ring-intercom-control-frontend:latest
```

### HTTPS variables (frontend container)

| Variable | Default | Meaning |
| --- | --- | --- |
| `SSL_CERT_PATH` | `/certs/cert.pem` | PEM certificate (chain). Setting it enables HTTPS. |
| `SSL_KEY_PATH` | `/certs/key.pem` | PEM private key. Setting it enables HTTPS. |
| `ENABLE_SSL` | `false` | Enable HTTPS with the default paths above. |
| `SSL_SELF_SIGNED` | `false` | If the files are missing, generate a self-signed certificate and save it there. Enables HTTPS. |
| `SSL_SELF_SIGNED_HOSTS` | `localhost,127.0.0.1` | Comma-separated DNS names and IPs for the generated certificate. |
| `HTTPS_PORT` | `8443` | Port the HTTPS server listens on inside the container. |
| `SSL_REDIRECT_HTTP` | `false` | Redirect HTTP on `PORT` to HTTPS. |
| `HTTPS_REDIRECT_PORT` | `443` | Host port used in the redirect URL (the published HTTPS port). |

If HTTPS is enabled but the files are missing and `SSL_SELF_SIGNED` is not
set, the container exits with an error instead of silently falling back to
HTTP.

## Required backend environment

- `SESSION_SECRET`
- `MASTER_KEY` (base64, 32-byte decoded key)
- `ADMIN_USERNAME`
- `ADMIN_PASSWORD_HASH`

### Variable details and generation

- `SESSION_SECRET`
  - Purpose: signs and verifies session cookies.
  - Generate:
    - `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`

- `MASTER_KEY`
  - Purpose: encrypts stored Ring refresh tokens (AES-256-GCM).
  - Must decode to exactly 32 bytes.
  - Generate:
    - `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
  - Validate length:
    - `node -e "const k=process.env.MASTER_KEY||''; console.log(Buffer.from(k,'base64').length)"`
    - expected output: `32`

- `ADMIN_USERNAME`
  - Purpose: bootstrap administrator login username.
  - Example: `admin`

- `ADMIN_PASSWORD_HASH`
  - Purpose: bcrypt hash used to verify admin password.
  - Generate hash (from backend directory):
    - `npm run hash-password -- yourStrongPassword`
  - In Docker Compose and Portainer stack deployments, escape each `$` as `$$`
    when the value is consumed by the stack configuration.

## `NODE_ENV` guidance

- `NODE_ENV=production`
  - Use for real deployments.
  - In current releases, this expects secure cookies, so pair it with HTTPS.

- `NODE_ENV=development`
  - Use for local development or plain HTTP testing on a trusted private LAN.
  - If you must run the current release over plain `http://`, prefer
    `NODE_ENV=development` so authentication cookies work without TLS.

## `TRUST_PROXY` guidance

- `TRUST_PROXY=0`
  - Use when the backend receives requests directly.
  - This is the safe default when no reverse proxy is in front of the app, for
    example a direct Docker Compose deployment.

- `TRUST_PROXY=1`
  - Use when the backend is behind one trusted reverse proxy hop, such as
    Traefik.
  - This affects `req.ip`, login audit IP capture, rate limiting, and secure
    cookie behavior when HTTPS is terminated at the proxy.

## Production checklist

- Serve over HTTPS: behind a reverse proxy such as Traefik, or with the
  frontend container's built-in HTTPS (see above)
- Set `CLIENT_ORIGIN` to real public frontend origin
- Protect secrets via secret manager
- Back up the SQLite volume (or the Postgres database) regularly
- Monitor logs and failed auth attempts

## Logs

Backend request logs, startup output, and runtime errors are written to
stdout/stderr. The frontend static/proxy server does the same. In Docker and
Docker Compose deployments, inspect them with:

```bash
docker logs ring-intercom-backend
docker logs ring-intercom-frontend
```

or:

```bash
cd docker-compose
docker compose logs backend
docker compose logs frontend
```
