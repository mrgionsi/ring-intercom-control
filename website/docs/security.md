---
sidebar_position: 6
---

# Security

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

## Secrets

- Never commit `.env` with real values.
- Keep `MASTER_KEY` and `SESSION_SECRET` in secret storage.
- Use rotated credentials for production deployments.

## Token handling

- Ring refresh tokens are encrypted at rest.
- Plain Ring credentials are only used during onboarding and should not be stored.

## Doorbell notifications

- A notification contains the intercom's name and a short text, encrypted for
  the receiving browser. The browser vendor's push service delivers it but
  cannot read it.
- The backend only sends to the known push services of Google, Mozilla, Apple
  and Microsoft, whatever address a client submits.
- Notifications cannot open the door: opening one leads to the app, which
  requires a login.
- Logging out does not turn notifications off. On a shared device, turn them
  off on the Settings page first.

## Database

- With Postgres, use a dedicated database user that owns only the app's
  database, and a random password.
- The bundled Compose/Portainer `postgres` service publishes no ports; keep it
  that way. For a remote server, use `?sslmode=verify-full` in `DATABASE_URL`
  so the connection is encrypted and the certificate checked.
- Backups contain password hashes and encrypted Ring tokens: protect them like
  the live data, and store `MASTER_KEY` separately but safely, since restored
  tokens cannot be decrypted without it.
- `DATABASE_URL` contains the database password: treat it as a secret. The
  migration command hides the password when it prints the URL.

## Transport and cookies

- Use HTTPS in production.
- Keep `NODE_ENV=production` for secure cookie behavior.

## Reporting

For vulnerability reporting, please use private channels described in the repository security policy:

- https://github.com/mrgionsi/ring-intercom-control/blob/main/SECURITY.md
