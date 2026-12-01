# 2D Drawing Reviewer

A browser app for reviewing 2D engineering drawings. Upload one or more PDF
drawings; the server extracts each PDF's text and sends it to the Mistral API
with your reviewer skill as the system prompt. You get back **actions** (things
to fix) and **notes** (remarks / things to verify) for **each** drawing.

The API uses the official TypeScript SDK
([`@mistralai/mistralai`](https://github.com/mistralai/client-ts)). The API key
stays on the server and is never sent to the browser.

Two review paths, chosen automatically per PDF:

- **Text layer present** (CAD-exported PDFs): the extracted text is reviewed
  with `MISTRAL_MODEL` (default `mistral-small-latest`).
- **Image-only / scanned PDF** (little or no extractable text, like the ones in
  your screenshot): the first pages are rendered to images and reviewed
  visually with `MISTRAL_VISION_MODEL` (default `mistral-small-latest`, which
  accepts images; note `pixtral-*` models were retired by Mistral — use e.g.
  `mistral-large-latest` for higher quality).

## Architecture

- `client/` — browser app (Vite + TypeScript SPA): multi-PDF upload UI and a
  results view. Talks only to `/api/review`.
- `src/server.ts` — Express API server. Receives the PDFs, extracts text with
  `pdf-parse`, calls Mistral per file, returns structured results. Holds
  `MISTRAL_API_KEY` (from `.env`).
- `skills/2d-drawing-reviewer.md` — **your reviewer skill**. Sent to the model
  as the system prompt for every drawing. Replace the default content with
  your own 2D-drawing-review skill; the app appends a fixed output-format
  instruction (strict JSON `actions`/`notes`), so your file only describes how
  to review. The file is **re-read on every review request**: just edit and
  save it — no restart needed (the Terminal logs "Reviewer skill loaded…" each
  time it changes). Point `REVIEWER_SKILL_FILE` in `.env` at a different file
  if you prefer.
- In dev, Vite (port 5173) proxies `/api/*` to the API server (port 3000).
- In production, `vite build` outputs the browser app into `public/`, which
  the Express server serves.

## Prerequisites

- Node.js 20 or newer

## Install dependencies

```bash
npm install
```

## Configure

```bash
cp .env.example .env
```

Then edit `.env`:

```
MISTRAL_API_KEY=your-mistral-api-key-here
```

Get a key from the [Mistral AI console](https://console.mistral.ai/api-keys/).
Optionally set `PORT` (default 3000), `MISTRAL_MODEL` (default
`mistral-small-latest`), and `MISTRAL_VISION_MODEL` (default
`mistral-small-latest`).

Put your own reviewer skill in `skills/2d-drawing-reviewer.md` (edit + save —
the app picks it up automatically on the next review, no restart needed).

## Run locally in the browser

```bash
npm run dev
```

Starts the API server on http://localhost:3000 and the browser app on
http://localhost:5173 (proxies `/api` to the API server). Open
**http://localhost:5173**, select your PDF drawings, and click
**Review drawings**.

Or run the two parts in separate terminals:

```bash
npm run dev:api   # terminal 1
npm run dev:web   # terminal 2
```

## Production-style run

```bash
npm run build     # compiles the API (tsc) and the browser app (vite build -> public/)
npm start         # serves everything on http://localhost:3000
```

## Other commands

```bash
npm run typecheck   # type-checks both the API server and the browser app
```

## API

`POST /api/review` — `multipart/form-data` with 1–10 PDF files in the `files`
field (max 25 MB each).

Response:

```json
{
  "results": [
    {
      "filename": "drawing-a.pdf",
      "pages": 1,
      "textChars": 298,
      "via": "text",
      "model": "mistral-small-latest",
      "actions": ["Add missing general tolerance block"],
      "notes": ["Revision C title block looks complete"]
    },
    {
      "filename": "scan.pdf",
      "pages": 1,
      "textChars": 16,
      "via": "images",
      "model": "mistral-small-latest",
      "imagePages": 1,
      "actions": ["..."],
      "notes": ["..."]
    }
  ]
}
```

Each file is reviewed independently; a failure on one PDF does not fail the
batch (it is reported in that file's `error` field).

## Limitations

- PDFs with a text layer are reviewed as text (cheap, fast). Image-only or
  scanned PDFs are rendered page-by-page (first 5 pages, ~1600 px wide PNG)
  and reviewed visually with the vision model — this uses more tokens per page.
- Up to 10 files per request, 25 MB per file, and extracted text is truncated
  to 60,000 characters per file before being sent to the model.
