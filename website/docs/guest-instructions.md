---
sidebar_position: 5
---

# Guest Check-in Instructions

Live docs URL: `https://mrgionsi.github.io/ring-intercom-control/`

The guest page can show your own check-in instructions right below the
language selector, so guests find the whole self check-in procedure on one
page: how to get to the property, a photo of the front door, which floor the
apartment is on, the Wi-Fi name, and so on.

There are two ways to write them:

- **In the app** (recommended): the **Guest page instructions** section on the
  **Links** page, with a simple editor. Each host account has its own text.
- **As files**: plain HTML files in a folder mounted into the backend. Useful
  as a default for all accounts or to manage the text outside the app.

Text written in the app wins; the files are the fallback. No rebuild or restart
is needed either way: the backend reads the content on each guest page load.

## Editing in the app

Open **Links** and scroll to **Guest page instructions**.

1. Pick a language tab: **EN**, **IT**, **ES**, **DE**, or **Other languages**
   (shown to guests whose language has no text of its own). A dot on a tab means
   it already has text.
2. Write in the editor. The toolbar has:
   - **H2** / **H3**: heading and subheading; **¶**: back to normal text
   - **B** / **I**: bold and italic
   - bulleted and numbered lists
   - insert link (web address, email or phone number) and remove link
   - insert image: pick a PNG, JPEG, GIF or WebP photo (up to 5 MB); it is
     uploaded and placed where the cursor is
   - undo and redo
3. Click **Save**. **Discard changes** goes back to the saved text, and
   **Delete** removes the text for that language.

Pasted content is cleaned up the same way as files (see
[Writing the HTML](#writing-the-html)). To check the result, open one of your
guest links.

The text and uploaded images are stored on the backend's data volume, under
`guest-instructions-data/users/<account id>/` next to the database (in Docker:
`/data/guest-instructions-data`). Set `GUEST_INSTRUCTIONS_DATA_DIR` to store
them elsewhere, but never in the same folder as `GUEST_INSTRUCTIONS_DIR`. They use the same file names as the folder below, so you can also
back them up or copy them as files.

Guests see the instructions while their link is valid and also before it starts,
so they can find their way in advance. Once a link expires, is used up or is
disabled, its guest page no longer shows them.

The language fallback is the same as for files. The guest page looks through
the link owner's text from the app first, then the mounted folder.

## Folder layout

Put the files in one folder, the **instructions folder**:

```text
guest-instructions/
├── en.html          # English
├── it.html          # Italian
├── de.html          # German
├── default.html     # optional: used for any language without its own file
├── front-door.jpg   # images referenced by the HTML files
└── images/
    └── gate.png     # subfolders are fine too
```

The folder is set with the backend variable `GUEST_INSTRUCTIONS_DIR`
(default: `./guest-instructions`, relative to the backend's working directory;
in the backend container it is `/app/guest-instructions`).

A ready-to-edit example (English, Italian and an image) is in
[`examples/guest-instructions`](https://github.com/mrgionsi/ring-intercom-control/tree/main/examples/guest-instructions).

## File naming and language fallback

Name each file after the language code the guest picks on the guest page
(`en`, `it`, `es`, `de`), lowercase, with the `.html` extension. When a guest
views the page in a language, the backend uses the first file that exists:

1. `<language>.html`, for example `it.html` (a regional code such as `pt-br`
   also tries `pt-br.html` before `pt.html`)
2. `default.html`
3. `en.html`

If none of these files exist, or the folder does not exist, the guest page
simply shows no instructions section.

## Writing the HTML

Write an HTML fragment: no `<html>`, `<head>` or `<body>` needed. For example:

```html
<h2>Welcome!</h2>
<p>From the station take bus <strong>12</strong> to Piazza Example.</p>
<ol>
  <li>Walk to the green door at Via Example 12.</li>
  <li>Slide the button below to unlock it.</li>
</ol>
<img src="front-door.jpg" alt="The green front door">
<p><a href="https://www.openstreetmap.org/">Open the map</a></p>
```

The HTML is **sanitized** in the browser (with DOMPurify) before it is shown.
These elements are kept:

- headings `h1`–`h6`, paragraphs, line breaks, horizontal rules, `div`, `span`,
  `section`, `blockquote`, `pre`, `code`
- text formatting: `strong`, `b`, `em`, `i`, `u`, `s`, `small`, `mark`, `sub`, `sup`
- lists: `ul`, `ol`, `li`, `dl`, `dt`, `dd`
- links (`a href`), images (`img src alt width height`), `figure`, `figcaption`
- tables and `details` / `summary`

Everything else is removed, including `<script>`, `<style>`, inline `style`
attributes, event handlers such as `onclick`, forms, iframes and
`javascript:` links. Links open in a new tab. The page's own styles take care
of headings, lists and images (images are scaled to the card's width).

## Images and files

Place images next to the HTML files (or in subfolders) and reference them by
relative path: `<img src="front-door.jpg">` or `<img src="images/gate.png">`.
The backend serves them only to holders of a guest link, from
`/api/guest/<token>/instructions/assets/<path>`.

Allowed file types: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.svg`
and `.pdf` (for example a printable map you link with `<a href="map.pdf">`).
Hidden files and other types are never served. Keep images reasonably small
(for example under 500 KB): guests often open the page on mobile data.

Images from other websites (`https://...`) are allowed in the HTML, but they
are blocked by the backend's Content Security Policy when the app is served by
the backend in production, so prefer local files.

## Docker Compose

`docker-compose/docker-compose.yml` mounts `docker-compose/guest-instructions`
read-only into the backend container:

```yaml
services:
  backend:
    environment:
      GUEST_INSTRUCTIONS_DIR: /app/guest-instructions
    volumes:
      - ring-intercom-data:/data
      - ./guest-instructions:/app/guest-instructions:ro
```

To get started, copy the example and edit it:

```bash
cd docker-compose
mkdir -p guest-instructions
cp -R ../examples/guest-instructions/. guest-instructions/
```

The backend container runs as a non-root user, so the files must be readable by
everyone (`chmod -R a+rX guest-instructions`). Changes are picked up on the next
guest page load.

For Portainer (`docker-compose.portainer.yml`), uncomment the bind mount in the
backend service and point it at an absolute folder on the Docker host.

## Running without Docker

Create `backend/guest-instructions/` (ignored by git), or set
`GUEST_INSTRUCTIONS_DIR` in `backend/.env` to any folder:

```bash
mkdir -p backend/guest-instructions
cp -R examples/guest-instructions/. backend/guest-instructions/
```
