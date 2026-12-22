---
sidebar_position: 7
---

# Doorbell notifications

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

The app can notify your phone or computer when someone rings a Ring Intercom,
even when the app is closed.

## Turn them on

1. Open the app over HTTPS and go to **Settings**.
2. Under **Doorbell notifications**, choose **Turn on** and allow
   notifications when the browser asks.
3. Choose **Send a test** to check that they arrive.

Do this on every device that should be notified. You get rings from all
intercoms on your own Ring accounts. Texts use the app language selected in
that browser.

On **iPhone and iPad** (iOS 16.4 or later), first add the app to the Home
Screen from the Share menu, then open it from there.

## Requirements

- **HTTPS with a certificate the device trusts.** Browsers do not allow
  notifications on plain `http://` pages, except on `localhost`. With the
  self-signed certificate from `docker-compose.https.yml`, install and trust
  the certificate on the device; accepting the browser warning is not enough.
- **Outgoing connections from the backend:**
  - `mtalk.google.com` on TCP port 5228, where Ring announces rings
  - HTTPS to the push services: `fcm.googleapis.com` (Chrome, Edge on
    Android), `*.push.services.mozilla.com` (Firefox), `*.push.apple.com`
    (Safari), `*.notify.windows.com` (Edge on Windows)

No configuration is needed. The backend creates its notification keys on first
use and stores them in the database.

## Troubleshooting

**The test arrives, but rings do not.** The backend is not hearing from Ring.
Look for `Listening for rings from N intercom(s)` in its log. If the line is
there but followed by `Ring: Failed to connect push notification receiver` or
`Ring: Connection to the push notification server has failed`, check that port
5228 and `mtalk.google.com` are not blocked by a firewall or DNS filter. If it says `Cannot listen for rings`, the Ring account
could not be reached; the backend tries again every 5 minutes. Each ring it
does receive is logged as `Intercom ... rang`.

**The test does not arrive.** Check that the operating system allows
notifications from the browser and that no focus mode is active, then turn
notifications off and on again.

On a Mac, Chrome has two entries under **System Settings > Notifications**:
**Google Chrome** and **Google Chrome Helper (Alerts)**. Allow both. Doorbell
notifications stay on screen until dismissed, so Chrome sends them through the
second one. If it is off, the app still reports the test as sent.

**Nothing arrives after restoring a backup or changing `MASTER_KEY`.** Turn
notifications off and on again on each device.
