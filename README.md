<p align="center">
  <img src="frontend/public/ring_intercom_logo.png" alt="Ring Intercom Control logo" width="140" />
</p>

# Ring Intercom Control

Self-hosted web app to manage Ring Intercom access for B&B and small hospitality workflows.

Main use case: create temporary guest links (check-in/check-out window) so guests can unlock the door only during their stay.

Supported languages: English, Italian, Spanish, German.

## Documentation

Most project details are maintained in Docusaurus:

- Docs source: `website/`
- Intro: `website/docs/intro.md`
- Architecture: `website/docs/architecture.md`
- API (generated from backend docstrings): `website/docs/api/reference.md`
- Deployment: `website/docs/deployment.md`
- Development: `website/docs/development.md`
- Security: `website/docs/security.md`
- Contributing: `website/docs/contributing.md`

Published docs:
- `https://mrgionsi.github.io/ring-intercom-control/`

## Key Capabilities

- Ring account integration (single or multiple accounts per user)
- Intercom unlock from web dashboard
- Guest links with start/end window and max-use limit
- Customizable guest page: per-language check-in instructions with photos, edited in the app
- Doorbell notifications on your phone or computer when someone rings the intercom
- Admin/user role model
- Audit trails for unlocks and login attempts
- Backup and restore commands ([docs](website/docs/database.md#backups))

## UI Preview

### Login
![Login page](docs/screenshots/login.png)

### Dashboard
![Dashboard page](docs/screenshots/dashboard.png)

### Guest Links
![Guest links page](docs/screenshots/guest_link.png)

### Settings
![Settings page](docs/screenshots/settings.png)

### Users (Admin)
![Users page](docs/screenshots/users.png)

## Quick Start

Prerequisite: Node.js `24.14.1` or newer. The repository includes `.nvmrc`
with the CI/docs baseline (`24.14.1`).

```bash
cd backend && npm install
cd ../frontend && npm install
```

```bash
cd backend
cp .env.example .env
openssl rand -hex 32
openssl rand -base64 32
npm run hash-password -- yourAdminPassword
```

If you prefer not to use `npm run`, generate the same bcrypt hash directly with
Node after `backend/npm install`:

```bash
node -e "const bcrypt=require('./backend/node_modules/bcryptjs'); console.log(bcrypt.hashSync('yourAdminPassword', 12));"
```

Set the generated values in `backend/.env`:

```env
ADMIN_USERNAME=admin
ADMIN_PASSWORD_HASH=<paste the hash from `npm run hash-password -- yourAdminPassword`>
SESSION_SECRET=<paste the hex value from `openssl rand -hex 32`>
MASTER_KEY=<paste the Base64 value from `openssl rand -base64 32`>
```

`MASTER_KEY` must be a Base64-encoded 32-byte key because the backend uses
AES-256-GCM to encrypt Ring refresh tokens.

If you place `ADMIN_PASSWORD_HASH` directly in Docker Compose YAML, escape each
`$` as `$$`. Bcrypt hashes contain `$` separators and Docker Compose treats `$`
as variable interpolation syntax. In Portainer stack deployments, keep the same
rule and escape the bcrypt hash as `$$` there as well.

```bash
cd backend
npm run dev
```

```bash
cd frontend
npm run dev
```

App URLs:

- Frontend: `http://localhost:5173`
- Backend: `http://localhost:3001`

For complete setup, security, Docker, and CI/CD instructions, use the Docusaurus docs above.

## Docker Deployment

The project supports containerized deployment for both backend and frontend.

- Backend image: `backend/Dockerfile`
- Frontend image: `frontend/Dockerfile`
- Compose stack: `docker-compose/docker-compose.yml`
- Optional HTTPS override: `docker-compose/docker-compose.https.yml`
- Env template: `docker-compose/.env.example`

### Frontend Container (Standalone)

Build:

```bash
docker build ./frontend -t mrgionsi/ring-intercom-control-frontend:0.2.0-beta
```

Run:

```bash
docker run --rm -p 5173:5173 \
  -e PORT=5173 \
  -e BACKEND_URL=http://host.docker.internal:3001 \
  mrgionsi/ring-intercom-control-frontend:0.2.0-beta
```

Notes:

- `BACKEND_URL` is optional. If set, `/api/*` requests are proxied to backend.
- `host.docker.internal` works by default on Docker Desktop (Windows/macOS). On Linux, add:
  - `--add-host=host.docker.internal:host-gateway`
- Health endpoint inside container: `GET /health` returns `{ "ok": true }`.
- Static cache policy:
  - `index.html`: `no-cache`
  - `/assets/*`: `public, max-age=31536000, immutable`

### Docker Compose (Backend + Frontend)

Files:

- `docker-compose/docker-compose.yml`
- `docker-compose/.env`
- `docker-compose/docker-compose.portainer.yml`

Run:

```bash
cd docker-compose
cp .env.example .env
docker compose up -d
```

Environment notes:

- `NODE_ENV=production`: use for real deployments. Cookies are treated as
  secure in current releases, so pair this with HTTPS.
- `NODE_ENV=development`: useful for local or private-LAN HTTP testing when you
  are not terminating TLS yet.
- `TRUST_PROXY=0`: use this when the backend is not behind a reverse proxy. Use
  this for plain Docker Compose setups where requests go straight to the app
  containers.
- `TRUST_PROXY=1`: use this when the backend sits behind one trusted proxy hop,
  for example Traefik or another HTTPS-terminating reverse proxy. This affects
  `req.ip`, login audit IPs, rate limiting, and secure-cookie handling behind
  HTTPS termination.
- `LOG_LEVEL=info`: backend log verbosity. Accepts `error`, `warn`, `info`
  (default) or `debug`, case-insensitive. Use `LOG_LEVEL=debug` to troubleshoot
  Ring connection, 2FA, unlock and authentication issues; secrets such as
  passwords and Ring refresh tokens are never logged.
- `CLIENT_ORIGIN`: set this to the browser-facing frontend URL, for example
  `http://192.168.1.50:5173`.
- `BACKEND_URL` in the frontend container should usually point to the Docker
  service name, for example `http://backend:3001`, not the host LAN IP.

### Database: SQLite (default) or Postgres

The backend stores its data in a SQLite file (`DB_PATH`, `/data/data.db` on the
`ring-intercom-data` volume) by default. Existing installs need no changes.

To use Postgres, `docker-compose.yml` includes a `postgres` service that only
starts with the `postgres` profile. Add to `docker-compose/.env`:

```env
DB_CLIENT=postgres
COMPOSE_PROFILES=postgres
POSTGRES_PASSWORD=<letters and digits, e.g. from `openssl rand -hex 24`>
```

then run `docker compose up -d` as usual. The backend creates the schema on
startup and keeps login sessions in the same database. To use your own
Postgres server instead, set `DB_CLIENT=postgres` and `DATABASE_URL` and leave
`COMPOSE_PROFILES` unset.

**Moving an existing SQLite install to Postgres:** switch `.env` as above, run
`docker compose up -d`, then copy the data before anyone logs in:

```bash
docker compose exec backend /nodejs/bin/node dist/scripts/migrate-sqlite-to-postgres.js
docker compose restart backend
```

The command copies every table (users, Ring accounts, guest links, audit logs,
settings) in one transaction, keeps row ids, and refuses to run if Postgres
already has data (add `--replace` to overwrite it). The SQLite file is only
read, so you can switch back by setting `DB_CLIENT=sqlite`. Users have to log
in again after the switch. Details:
[Database docs](https://mrgionsi.github.io/ring-intercom-control/docs/database).

Stop:

```bash
cd docker-compose
docker compose down
```

Container logs are written to stdout/stderr, so they are visible with:

```bash
docker logs ring-intercom-backend
docker logs ring-intercom-frontend
```

### HTTPS without a reverse proxy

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

#### Quick start: self-signed certificate (Docker Compose)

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

#### Using your own certificate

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

#### HTTPS variables (frontend container)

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

### Guest Check-in Instructions

The guest page can show your own check-in instructions (directions, a photo of
the front door, floor and apartment number...) right below the language
selector.

The easiest way is the **Guest page instructions** section on the **Links**
page: pick a language, write with the toolbar (headings, bold, bulleted and
numbered lists, links, images uploaded from your device) and save. Each account
has its own text, stored on the backend data volume (`/data/guest-instructions-data`).

As a fallback (for example a default for all accounts), they can also come from
plain HTML files in the folder set by
`GUEST_INSTRUCTIONS_DIR` (default `./guest-instructions`; `/app/guest-instructions`
in the backend container):

- one file per language, named after the language code: `en.html`, `it.html`,
  `es.html`, `de.html`
- fallback order: the guest's language, then `default.html`, then `en.html`;
  with no file, no section is shown
- images (`.png`, `.jpg`, `.webp`, `.gif`, `.avif`, `.svg`) and `.pdf` files go in
  the same folder and are referenced by relative path, e.g.
  `<img src="front-door.jpg">`
- the HTML is sanitized before display: headings, paragraphs, lists, links,
  images and tables are kept; scripts, styles, forms and iframes are removed

`docker-compose.yml` mounts `docker-compose/guest-instructions` read-only. Start
from the example:

```bash
cd docker-compose
mkdir -p guest-instructions
cp -R ../examples/guest-instructions/. guest-instructions/
chmod -R a+rX guest-instructions
```

Edits are picked up on the next page load. Full guide:
[Guest Check-in Instructions](https://mrgionsi.github.io/ring-intercom-control/docs/guest-instructions).

### Portainer + Traefik

Use `docker-compose/docker-compose.portainer.yml` when exposing only the
frontend through Traefik and keeping the backend private on the internal
`ring-intercom` Docker network.

Create the external Docker networks first if they do not already exist:

```bash
docker network create ring-intercom
```

Portainer notes:

- Import or paste `docker-compose/docker-compose.portainer.yml` into a stack.
- Add the required environment variables in Portainer.
- Set `TRUST_PROXY=1` when running behind Traefik.
- `frontend` is attached to both `traefik_default` and `ring-intercom`.
- `backend` is attached only to `ring-intercom` and is not exposed publicly.
- `CLIENT_ORIGIN` should be the public browser URL, for example
  `https://intercom.srv.home.gionsi.me`.
- `BACKEND_URL` should stay internal as `http://backend:3001`.
- `traefik_default` is expected to already exist as the external network used by
  your Traefik deployment.
- In Portainer stack deployments, escape bcrypt `$` characters as `$$` for
  `ADMIN_PASSWORD_HASH`.
- SQLite is the default. For Postgres, uncomment the `postgres` service (and
  its `depends_on` and volume) in the stack file and set `DB_CLIENT=postgres`
  and `POSTGRES_PASSWORD`; or set `DATABASE_URL` for an external server. See
  [Database: With Portainer](https://mrgionsi.github.io/ring-intercom-control/docs/database#with-portainer).

## Validation and QA

### Build Checks

```bash
cd backend && npm run build
cd ../frontend && npm run build
```

### Smoke Tests

PowerShell:

```powershell
scripts/smoke-test.ps1
```

Bash:

```bash
scripts/smoke-test.sh
```

Optional authenticated smoke checks:

- `SMOKE_USERNAME=<username>`
- `SMOKE_PASSWORD=<password>`
- `SMOKE_BASE_URL=http://localhost:3001`

### Security Audit

PowerShell:

```powershell
scripts/security-check.ps1
```

Bash:

```bash
scripts/security-check.sh
```

## Known Dependency Advisories

Current `npm audit` reports high-severity vulnerabilities in transitive dependencies:

- `ip` via `ring-client-api` -> `werift` / `werift-ice`; `ip@2.0.1` is still
  the latest published version and npm's fix path is a breaking downgrade of
  `ring-client-api`.

These are currently tracked and deferred until upstream fix availability.

The docs site currently reports moderate dev-server advisories through
Docusaurus' `webpack-dev-server` -> `sockjs` -> `uuid` dependency chain. The
static production docs build is successful, and npm reports no available
Docusaurus fix yet.

## Branching Model

- `main`: stable, production-ready branch
- `dev`: integration and pre-release branch
- `feature/*`: short-lived implementation branches
- `hotfix/*`: emergency fixes from `main`

## Roadmap

- Optional managed DB migration path (Supabase/Postgres)
- Extended automated test coverage (API + UI)

## License

- See `LICENSE`.

## Community

- Contribution guide: `CONTRIBUTING.md`
- Security policy: `SECURITY.md`
- Support: `SUPPORT.md`
- Issues: `https://github.com/mrgionsi/ring-intercom-control/issues`
