# 2D Drawing Reviewer

A browser app for reviewing 2D engineering drawings. Upload one or more
drawings — **PDF, PNG or JPG** (images are treated as single-page drawings);
the server extracts each PDF's text (or uses the image directly) and sends it
to the Mistral API with your reviewer skill as the system prompt. You get back
**actions** (things to fix) and **notes** (remarks / things to verify) for
**each** file.

The API uses the official TypeScript SDK
([`@mistralai/mistralai`](https://github.com/mistralai/client-ts)). The API key
stays on the server and is never sent to the browser.

Two review paths, chosen automatically per PDF:

- **Text layer present** (CAD-exported PDFs): the extracted text is reviewed
  with `MISTRAL_MODEL` (default `mistral-small-latest`).
- **Image-only / scanned PDF** (little or no extractable text, like the ones in
  your screenshot): the first pages are rendered to images and reviewed
  visually with `MISTRAL_VISION_MODEL` (default `mistral-large-4`, Mistral's
  flagship multimodal model — best accuracy for reading drawings, but pricier
  per token than small; set `MISTRAL_VISION_MODEL=mistral-small-latest` to
  save cost).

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
`mistral-small-latest`), and `MISTRAL_VISION_MODEL` (default `mistral-large-4`).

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

## Features

- **Structured findings** — each finding has `type` (action/note), `severity`
  (critical/major/minor), `text`, plus `location`, `standard` (e.g. ASME
  clause) and `page` when the model can place it.
- **Live per-file progress** — reviews run as a background job; the UI polls
  and shows each file as queued → reviewing → done.
- **Redline markups** — for visual reviews, findings with a `box` ([x1, y1,
  x2, y2] percent corners of the page image) are drawn as numbered,
  severity-colored boxes on the page. Pages are rendered at 2400 px and each
  box is refined by a second "grounding" pass on a zoomed crop
  (`MARKUP_GROUNDING=false` in `.env` disables it). Each card shows the
  annotated page image and an **Annotated PDF** download.
- **Manual correction pins** — click anywhere on the annotated page image to
  drop a purple `M` pin at the exact spot (undo available). Pins are merged
  with the model's boxes and included in the Annotated PDF, so a human always
  has the final say on placement.
- **Result cache** — files are hashed (SHA-256); re-uploading an unchanged PDF
  returns the cached result instantly (errors are never cached).
- **Export** — combined **Report (PDF)** for the whole batch and a **Findings
  (JSON)** download.

## API

`POST /api/review` — `multipart/form-data` with 1–10 files (PDF, PNG or JPEG)
in the `files` field (max 25 MB each). Returns `202 { "jobId": "…" }`
immediately; files are reviewed sequentially in the background.

`GET /api/jobs/:id` — poll for progress:

```json
{
  "job": {
    "id": "…", "status": "running" | "done", "createdAt": 1234567890,
    "results": [
      {
        "id": "…", "filename": "scan.pdf", "status": "done",
        "pages": 1, "textChars": 16, "via": "images", "model": "mistral-large-4",
        "imagePages": 1, "hasAnnotatedPdf": true,
        "markups": [{ "page": 1, "dataUrl": "data:image/png;base64,…" }],
        "findings": [
          {
            "type": "action", "severity": "major",
            "text": "No general tolerance block in the title block.",
            "location": "sheet 1, title block", "standard": "ASME Y14.5-2018",
            "page": 1, "box": [55, 88, 40, 10]
          }
        ]
      }
    ]
  }
}
```

`GET /api/jobs/:id/report.pdf` — combined PDF report of the whole job.
`GET /api/jobs/:id/files/:fileId/annotated.pdf` — redlined PDF for one file
(only when findings have boxes). Jobs expire after 1 h.

Each file is reviewed independently; a failure on one PDF does not fail the
batch (it is reported in that file's `error` field).

## Limitations

- PDFs with a text layer are reviewed as text (cheap, fast). Image-only or
  scanned PDFs are rendered page-by-page (first 5 pages, ~1600 px wide PNG)
  and reviewed visually with the vision model — this uses more tokens per page.
- Up to 10 files per request, 25 MB per file, and extracted text is truncated
  to 60,000 characters per file before being sent to the model.
- Redline boxes come from the model's own coordinates plus the grounding pass
  — treat them as a guide; use click-to-pin for exact placement.
- **Resilience:** page images are sent to the model as JPEG (auto-downscaled if
  over ~8 MB), and API calls retry with backoff on 408/429/5xx including 520
  (Cloudflare origin errors). If a file still fails with a 5xx, just run the
  review again after a minute.
