---
sidebar_position: 5
---

# Database

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

The backend stores users, Ring accounts, guest links, audit logs and settings
in **SQLite** (the default) or **Postgres**. You pick one with `DB_CLIENT`.
Login sessions are stored in the same database.

The schema is created automatically on startup and upgraded in place when a
new release adds tables or columns. There are no manual migration steps
between releases.

## Which one to use

| | SQLite (default) | Postgres |
| --- | --- | --- |
| Setup | Nothing to configure | A Postgres server (bundled in Compose, or your own) |
| Storage | One file on the `/data` volume | Postgres database |
| Good for | A single host, small to medium installs | Existing Postgres infrastructure, managed databases, central backups |
| Backups | [Built-in command](#backups) | [Built-in command](#backups), `pg_dump` or your provider's backups |

Both store exactly the same data and behave the same in the app. You can start
on SQLite and move to Postgres later (see
[Moving from SQLite to Postgres](#moving-from-sqlite-to-postgres)).

## SQLite

Used when `DB_CLIENT` is `sqlite` or unset.

- Data lives in the file at `DB_PATH` (`/data/data.db` in the Docker image).
- Sessions live in `SESSION_DB_FILE` (default `session.db`), in the same
  folder.
- In Docker, keep `/data` on a volume (`ring-intercom-data` in the Compose
  files) so data survives container updates.
- Databases created by older releases keep working: missing tables and
  columns are added on startup.

## Postgres

Used when `DB_CLIENT=postgres`. It is tested with Postgres 14 and 17; the
Compose files use `postgres:17-alpine`.

The connection comes from `DATABASE_URL`:

```text
postgres://USER:PASSWORD@HOST:5432/DATABASE
```

or, when `DATABASE_URL` is empty, from the standard `PGHOST`, `PGPORT`,
`PGUSER`, `PGPASSWORD` and `PGDATABASE` variables.

- The backend checks the connection at startup and exits with the error if it
  cannot connect, so a wrong setting shows up immediately in the logs.
- `DB_PATH` and `SESSION_DB_FILE` are ignored. Sessions are stored in a
  `session` table, created automatically.
- Put special characters in the password in URL-encoded form (for example
  `@` as `%40`), or use letters and digits only.

### With Docker Compose (bundled Postgres)

`docker-compose/docker-compose.yml` includes a `postgres` service. It starts
only with the `postgres` profile, so SQLite installs don't run it. Add to
`docker-compose/.env`:

```env
DB_CLIENT=postgres
COMPOSE_PROFILES=postgres
# letters and digits, e.g. from: openssl rand -hex 24
POSTGRES_PASSWORD=replace-with-random-password
# optional, these are the defaults
# POSTGRES_USER=ring
# POSTGRES_DB=ring_intercom
```

Then start the stack as usual:

```bash
cd docker-compose
docker compose up -d
```

The backend waits until Postgres is healthy, then connects through the default
`DATABASE_URL`, which points at the bundled service. Postgres data is kept on
the `ring-intercom-postgres` volume. The service publishes no ports: only the
backend can reach it.

### With Portainer

`docker-compose/docker-compose.portainer.yml` uses SQLite by default and ships
the same `postgres` service **commented out**. To enable it:

1. Uncomment the `postgres` service, the backend's `depends_on` block and the
   `ring-intercom-postgres` volume in the stack file.
2. In the stack environment, set `DB_CLIENT=postgres` and `POSTGRES_PASSWORD`.
3. Update the stack.

The service only joins the internal `ring-intercom` network.

### With your own Postgres server

Leave the bundled service off and set:

```env
DB_CLIENT=postgres
DATABASE_URL=postgres://ring:PASSWORD@db.example.lan:5432/ring_intercom
```

Prepare the database once, as a Postgres admin:

```sql
CREATE USER ring WITH PASSWORD 'change-me';
CREATE DATABASE ring_intercom OWNER ring;
```

The user needs permission to create tables. Making it the owner of the
database is the simplest way. Since Postgres 15, ordinary users can no longer
create tables in the `public` schema of a database they don't own.

Other options, added as query parameters to `DATABASE_URL`:

- **TLS:** `?sslmode=verify-full` encrypts the connection and checks the
  server certificate against the system's trusted CAs. For a self-signed
  certificate use `?sslmode=no-verify`, which encrypts without checking the
  certificate. `sslmode=require` currently behaves like `verify-full` in the
  driver the backend uses, and logs a deprecation warning.
- **Separate schema:** to keep the app's tables out of `public`, create a
  schema owned by the app user and add
  `?options=-c%20search_path%3Dring_intercom` (URL-encoded
  `-c search_path=ring_intercom`).

## Moving from SQLite to Postgres

The backend includes a command that copies all data from the SQLite file into
Postgres:

- It copies every table: settings, users, Ring accounts and their encrypted
  tokens, guest links and templates, unlock events, login attempts, the login
  audit, device health history and notification subscriptions.
- Row ids are kept, so links between rows stay intact. Postgres id sequences
  are moved past the copied ids.
- Everything is copied in one transaction. If anything fails, no data is
  written to Postgres.
- The SQLite file is opened read-only and never changed.
- It refuses to run if the Postgres tables already have data, unless you pass
  `--replace`, which deletes that data first.
- Login sessions are not copied: everyone logs in again after the switch.
- Afterwards it checks the row count of every table and prints a summary.

### Docker Compose

1. Switch `docker-compose/.env` to Postgres as described
   [above](#with-docker-compose-bundled-postgres), and start the stack. The
   SQLite volume stays mounted at `/data`.

   ```bash
   cd docker-compose
   docker compose up -d
   ```

2. Before anyone logs in, copy the data and restart the backend:

   ```bash
   docker compose exec backend /nodejs/bin/node dist/scripts/migrate-sqlite-to-postgres.js
   docker compose restart backend
   ```

Example output:

```text
Copying /data/data.db -> postgres://ring:***@postgres:5432/ring_intercom
  settings: 2 rows
  users: 2 rows
  ...
Done: 5 rows copied. Set DB_CLIENT=postgres and restart the backend.
```

If someone logged in before step 2, the command stops with "already has
data". Run it again with `--replace` at the end.

### Portainer

After enabling Postgres as described [above](#with-portainer), open the
backend container's **Console** in Portainer (or use `docker exec` on the
host) and run:

```bash
/nodejs/bin/node dist/scripts/migrate-sqlite-to-postgres.js
```

then restart the backend container.

### Without Docker

From `backend/`, with the usual `.env` in place:

```bash
npm run migrate:sqlite-to-postgres -- --from ./data.db --to postgres://ring:PASSWORD@localhost:5432/ring_intercom
```

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--from <file>` | `DB_PATH` | SQLite file to read |
| `--to <url>` | `DATABASE_URL`, then `PG*` variables | Postgres database to write |
| `--replace` | off | Delete existing Postgres data first |
| `--help` | | Show usage |

The command exits with code 0 on success and 1 on failure. On failure it
explains why, and Postgres and the SQLite file are left as they were.

### Switching back to SQLite

Set `DB_CLIENT=sqlite` (and remove `COMPOSE_PROFILES=postgres`), then restart.
The backend uses the SQLite file again, as it was before the switch. Changes
made while running on Postgres are not copied back.

## Backups

The backend includes commands to back up and restore everything: all tables,
and the guest instructions and photos edited in the app. The backup is one
compressed file that does not depend on the database type, so a SQLite backup
can be restored into Postgres and the other way round.

A backup contains password hashes and the encrypted Ring refresh tokens. Store
it as carefully as the live data, and keep `MASTER_KEY` too: without it the
Ring tokens in a restored backup cannot be decrypted. Your `.env` and the
host-mounted `guest-instructions` folder are not part of the backup.

### Back up

The backend can keep running. The file is written on the host:

```bash
cd docker-compose
docker compose exec -T backend /nodejs/bin/node dist/scripts/backup.js > ring-$(date +%F).backup.gz
```

Check that it ends with `Backup complete`. Without Docker, from `backend/`:

```bash
npm run backup -- --out ../ring.backup.gz
```

### Restore

Stop the backend first, then restore and start it again:

```bash
cd docker-compose
docker compose stop backend
docker compose run --rm -T backend dist/scripts/restore.js < ring-YYYY-MM-DD.backup.gz
docker compose start backend
```

Without Docker: `npm run restore -- --from ../ring.backup.gz`.

- Existing data is never overwritten by accident: the command stops if there
  is any. Add `--replace` to **delete the current data** and use the backup
  instead.
- The database is restored in one transaction. If that fails, the current data
  is left as it was.
- Everyone has to log in again.
- If the backup was made with a different `MASTER_KEY`, the command stops. Set
  the original key, or add `--ignore-master-key` and reconnect the Ring
  accounts afterwards.
- Restore with the release that made the backup or a newer one.

With Postgres you can also use `pg_dump`, `pg_restore` or your provider's
backups. They do not include the guest instructions edited in the app, which
are files on the `/data` volume.

## Troubleshooting

**The backend container is `unhealthy`.** The health check
(`/api/health`) also queries the database. Look for `Health check failed` in
the backend log. The backend reconnects by itself once the database is back.

**The backend exits at startup with `ECONNREFUSED` or `getaddrinfo ENOTFOUND postgres`.**
The backend can't reach Postgres. With Compose, check that `COMPOSE_PROFILES=postgres`
is set so the `postgres` service starts (`docker compose ps`). With your own
server, check the host and port in `DATABASE_URL` and that the backend's
network can reach it.

**`password authentication failed for user "ring"` after changing `POSTGRES_PASSWORD`.**
The Postgres image only uses `POSTGRES_PASSWORD` when it creates the database
for the first time, on an empty volume. Changing it later doesn't change the
real password. Either set the old password back, or change it inside Postgres
and then update `.env`:

```bash
docker compose exec postgres psql -U ring -d ring_intercom -c "ALTER USER ring PASSWORD 'new-password'"
```

**`permission denied for schema public`.**
The database user may not create tables. Make it the owner of the database
(`ALTER DATABASE ring_intercom OWNER TO ring;`), or grant it
`CREATE` on the schema.

**The migration says "The Postgres database already has data".**
The Postgres-backed app was already used (someone logged in, or the command
ran before). Add `--replace` to overwrite it with the SQLite data.

**The migration fails with a foreign key error.**
The SQLite file has a row that points at something that no longer exists, for
example from a crash in an old release. Nothing was written to Postgres. Open
an issue with the error message, so the row can be identified and removed
safely.

## Tables

| Table | Contents |
| --- | --- |
| `users` | Accounts, roles, profile fields, disabled flag |
| `ring_accounts` | Ring accounts per user, the default account and the encrypted refresh token |
| `user_tokens` | Refresh tokens from releases before multiple Ring accounts (read as a fallback) |
| `guest_links` | Guest links: validity window, usage limit and counter, disabled flag |
| `guest_link_templates` | Saved guest link presets per user |
| `unlock_events` | Unlock history (trimmed to the newest `UNLOCK_EVENTS_MAX`) |
| `login_attempts` | Failed login counters and lockouts |
| `login_audit` | Login history with IP and user agent |
| `device_health_history` | Battery, signal and firmware samples per intercom |
| `push_subscriptions` | Browsers that receive doorbell notifications |
| `settings` | Runtime settings such as rate limits, and the push notification keys (private key encrypted) |
| `session` | Login sessions (Postgres only; SQLite uses `session.db`) |

Ids are auto-incrementing integers. Dates are stored as ISO 8601 text in UTC,
and flags as `0`/`1`, on both databases.
