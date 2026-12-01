# 2D Drawing Reviewer

A browser app for reviewing 2D engineering drawings. Upload one or more PDF
drawings; the server extracts each PDF's text and sends it to the Mistral API
with your reviewer skill as the system prompt. You get back **actions** (things
to fix) and **notes** (remarks / things to verify) for **each** drawing.

The API uses the official TypeScript SDK
([`@mistralai/mistralai`](https://github.com/mistralai/client-ts)), model
`mistral-small-latest` by default (override with `MISTRAL_MODEL`). The API key
stays on the server and is never sent to the browser.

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
  to review.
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
Optionally set `MISTRAL_MODEL` (default `mistral-small-latest`) and `PORT`
(default 3000).

Put your own reviewer skill in `skills/2d-drawing-reviewer.md`.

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
  "model": "mistral-small-latest",
  "results": [
    {
      "filename": "drawing-a.pdf",
      "pages": 1,
      "textChars": 298,
      "actions": ["Add missing general tolerance block"],
      "notes": ["Revision C title block looks complete"]
    },
    { "filename": "scan.pdf", "error": "Could not extract text from this PDF" }
  ]
}
```

Each file is reviewed independently; a failure on one PDF does not fail the
batch (it is reported in that file's `error` field).

## Limitations

- Review is based on the PDF's **extracted text** (dimensions, notes, title
  block text in CAD-exported PDFs). Purely scanned/image-only drawings yield
  little text; the model is told to flag that. For visual review of
  image-only drawings you would need a vision model and page rendering — not
  included in this minimal version.
- Up to 10 files per request, 25 MB per file, and extracted text is truncated
  to 60,000 characters per file before being sent to the model.
