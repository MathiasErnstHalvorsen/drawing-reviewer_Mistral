import "dotenv/config";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { PDFParse } from "pdf-parse";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import PDFDocument from "pdfkit";
import { Mistral } from "@mistralai/mistralai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MODEL = process.env.MISTRAL_MODEL ?? "mistral-small-latest";
const VISION_MODEL = process.env.MISTRAL_VISION_MODEL ?? "mistral-large-4";
const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 60_000;
const MIN_TEXT_CHARS = 200;
const MAX_IMAGE_PAGES = 5;
const IMAGE_DESIRED_WIDTH = 2400;
const JOB_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 200;
const GROUNDING_ENABLED = process.env.MARKUP_GROUNDING !== "false";
const GROUND_MAX_CALLS = 8;
const PIN_COLOR = "#8b5cf6";

const apiKey = process.env.MISTRAL_API_KEY;
if (!apiKey) {
  console.error("MISTRAL_API_KEY is not set. Copy .env.example to .env and add your key.");
  process.exit(1);
}

const client = new Mistral({ apiKey });

const DEFAULT_SKILL = [
  "You are a senior 2D engineering-drawing reviewer.",
  "Review each drawing (from its extracted text and/or page images) as if checking it before release.",
  "Check at minimum: title block (part number, title, revision, scale, units, material, approvals),",
  "view completeness and projection method, dimensioning (completeness, datums, no over-dimensioning),",
  "tolerances and GD&T feature control frames, general notes, surface finish, and references to other documents.",
].join("\n");

const OUTPUT_INSTRUCTIONS = [
  "Respond with strict JSON only (no markdown fences, no commentary):",
  '{ "findings": [ {',
  '    "type": "action" | "note",',
  '    "severity": "critical" | "major" | "minor",',
  '    "text": "the finding, one or two sentences",',
  '    "location": "where on the drawing, e.g. sheet 1, detail view B, hole callout",',
  '    "standard": "optional standard/clause reference, e.g. ASME Y14.5-2018 para 5.2",',
  '    "page": 1,',
  '    "box": [x1, y1, x2, y2] | null',
  "  } ] }",
  "Rules:",
  '- "type": "action" = must be changed or fixed on the drawing; "note" = remark or thing to verify.',
  '- "severity": critical = unsafe / non-compliant / blocks release; major = should be fixed; minor = remark.',
  '- "box": bounding box of the issue on the attached page image as [x1, y1, x2, y2] = TOP-LEFT and BOTTOM-RIGHT corners, in PERCENT (0-100) of the page width/height. Make it tight around the feature. null when there is no image or the issue is not locatable.',
  '- "page": 1-based page number the finding refers to (default 1).',
  '- If something is missing or illegible, make it a "note" and say so in "text".',
].join("\n");

const SKILL_PATH = process.env.REVIEWER_SKILL_FILE
  ? path.resolve(process.env.REVIEWER_SKILL_FILE)
  : path.join(__dirname, "..", "skills", "2d-drawing-reviewer.md");

let lastSkill: string | null = null;

function loadReviewerSkill(): string {
  let raw: string;
  let source: string;
  try {
    raw = fs.readFileSync(SKILL_PATH, "utf8").trim();
    source = SKILL_PATH;
  } catch {
    raw = DEFAULT_SKILL;
    source = "built-in default (skill file not readable)";
  }
  const full = `${raw}\n\n${OUTPUT_INSTRUCTIONS}`;
  if (full !== lastSkill) {
    lastSkill = full;
    console.log(`Reviewer skill loaded from ${source} (${raw.length} chars)`);
  }
  return full;
}

type Severity = "critical" | "major" | "minor";
type Box = [number, number, number, number];

type Finding = {
  type: "action" | "note";
  severity: Severity;
  text: string;
  location?: string;
  standard?: string;
  page?: number;
  box?: Box | null;
};

type Pin = { page: number; box: Box };
type Markup = { page: number; dataUrl: string };
type PageImg = { png: Buffer; dataUrl: string; width: number; height: number; page: number };

type JobFile = {
  id: string;
  filename: string;
  status: "pending" | "working" | "done" | "error";
  pages?: number;
  textChars?: number;
  via?: "text" | "images";
  model?: string;
  imagePages?: number;
  findings?: Finding[];
  raw?: string;
  error?: string;
  markups?: Markup[];
  hasAnnotatedPdf?: boolean;
};

type Job = { id: string; status: "running" | "done"; createdAt: number; results: JobFile[] };

type FileResult = Omit<JobFile, "id" | "status">;

type StoredJob = {
  job: Job;
  annotated: Map<string, Buffer>;
  pageImgs: Map<string, PageImg[]>;
  pins: Map<string, Pin[]>;
};

const store = new Map<string, StoredJob>();
const cache = new Map<string, { result: FileResult; annotatedPdf?: Buffer }>();

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of store) {
    if (s.job.status === "done" && now - s.job.createdAt > JOB_TTL_MS) store.delete(id);
  }
}, 10 * 60 * 1000).unref();

function apiErrorMessage(model: string, status?: number): string {
  const base = "Mistral API request failed";
  if (status === 401) return `${base} (401: invalid API key — check MISTRAL_API_KEY in .env)`;
  if (status === 403 || status === 404)
    return `${base} (${status}: model "${model}" not found/not enabled — pick an available model in the Mistral console)`;
  if (status === 429) return `${base} (429: rate limit or quota exhausted — check billing/usage in the Mistral console)`;
  if (status && status >= 500)
    return `${base} (HTTP ${status}: Mistral server-side error — the app auto-retries; if it persists, wait a minute and run the review again)`;
  return status ? `${base} (HTTP ${status})` : base;
}

type TextChunk = { type: "text"; text: string };
type ImageChunk = { type: "image_url"; imageUrl: string };
type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | Array<TextChunk | ImageChunk> };

const RETRY_OPTIONS = {
  retries: {
    strategy: "backoff" as const,
    backoff: { initialInterval: 2000, maxInterval: 30_000, exponent: 2, maxElapsedTime: 120_000 },
    retryConnectionErrors: true,
  },
  retryCodes: ["408", "425", "429", "500", "502", "503", "504", "520", "522", "524"],
};

async function callModel(model: string, messages: ChatMessage[]): Promise<string> {
  const completion = await client.chat.complete({ model, messages }, RETRY_OPTIONS);
  const content = completion.choices[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

function clampPct(n: number): number {
  return Math.min(100, Math.max(0, n));
}

function normalizeBox(raw: unknown): Box | null {
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((n) => typeof n === "number" && Number.isFinite(n))) {
    return null;
  }
  let [a, b, c, d] = raw as number[];
  a = clampPct(a);
  b = clampPct(b);
  c = clampPct(c);
  d = clampPct(d);
  if (a > c) [a, c] = [c, a];
  if (b > d) [b, d] = [d, b];
  if (c - a < 0.5 || d - b < 0.5) return null;
  return [a, b, c, d];
}

function normalizeFinding(f: unknown): Finding | null {
  if (typeof f !== "object" || f === null) return null;
  const o = f as Record<string, unknown>;
  const text =
    typeof o.text === "string"
      ? o.text
      : typeof o.action === "string"
        ? o.action
        : typeof o.note === "string"
          ? o.note
          : "";
  if (!text) return null;
  const type: Finding["type"] = o.type === "note" ? "note" : "action";
  const severity: Severity = o.severity === "critical" || o.severity === "major" ? o.severity : "minor";
  const location = typeof o.location === "string" && o.location ? o.location : undefined;
  const standard = typeof o.standard === "string" && o.standard ? o.standard : undefined;
  const page =
    typeof o.page === "number" && Number.isFinite(o.page) && o.page >= 1 ? Math.floor(o.page) : undefined;
  return { type, severity, text, location, standard, page, box: normalizeBox(o.box) };
}

function parseReview(raw: string): { findings: Finding[] } | { raw: string } {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
      if (Array.isArray(obj.findings)) {
        return { findings: obj.findings.map(normalizeFinding).filter((f): f is Finding => f !== null) };
      }
      const actions = Array.isArray(obj.actions) ? obj.actions : [];
      const notes = Array.isArray(obj.notes) ? obj.notes : [];
      const legacy: Finding[] = [
        ...actions
          .filter((a): a is string => typeof a === "string")
          .map((text) => ({ type: "action" as const, severity: "major" as const, text, box: null })),
        ...notes
          .filter((n): n is string => typeof n === "string")
          .map((text) => ({ type: "note" as const, severity: "minor" as const, text, box: null })),
      ];
      if (legacy.length > 0) return { findings: legacy };
    } catch {
      return { raw };
    }
  }
  return { raw };
}

function parseBox(raw: string): Box | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as { box?: unknown };
    return normalizeBox(obj.box);
  } catch {
    return null;
  }
}

function textPrompt(filename: string, pages: number, text: string): string {
  const excerpt = text.slice(0, MAX_TEXT_CHARS);
  return [
    `Drawing file: ${filename}`,
    `Pages: ${pages}`,
    `Extracted text: ${text.length} characters${text.length > MAX_TEXT_CHARS ? ` (truncated to first ${MAX_TEXT_CHARS})` : ""}`,
    "",
    "Extracted text:",
    excerpt,
  ].join("\n");
}

function imagePrompt(filename: string, pages: number, text: string, imageCount: number): string {
  const trimmed = text.trim();
  return [
    `Drawing file: ${filename}`,
    `Pages: ${pages} — the first ${imageCount} page(s) are attached as images below.`,
    trimmed
      ? `Extracted text (${trimmed.length} characters, possibly partial):\n${trimmed.slice(0, 2000)}`
      : "No extractable text layer (image-only / scanned drawing).",
    "",
    "Review the attached page image(s) as the drawing itself: views, dimensions, tolerances, GD&T, title block, notes, and line work.",
    "For every finding, set page and a TIGHT box ([x1,y1,x2,y2] percent corners of that page image) so the issue can be marked up on the drawing.",
  ].join("\n");
}

function severityColor(severity: Severity): string {
  if (severity === "critical") return "#ff3b30";
  if (severity === "major") return "#ff9500";
  return "#d9a400";
}

type Marker = { box: Box; color: string; label: string };

async function drawMarkup(png: Buffer, markers: Marker[]): Promise<Buffer> {
  const img = await loadImage(png);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const lineW = Math.max(3, Math.round(img.width / 450));
  for (const m of markers) {
    const [x1, y1, x2, y2] = m.box;
    const x = (x1 / 100) * img.width;
    const y = (y1 / 100) * img.height;
    const w = ((x2 - x1) / 100) * img.width;
    const h = ((y2 - y1) / 100) * img.height;
    ctx.strokeStyle = m.color;
    ctx.lineWidth = lineW;
    ctx.strokeRect(x, y, w, h);
    const r = Math.max(16, Math.round(img.width / 70));
    ctx.fillStyle = m.color;
    ctx.beginPath();
    ctx.arc(x + r, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `bold ${Math.round(r * 1.05)}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(m.label, x + r, y + 1);
  }
  return canvas.toBuffer("image/png");
}

function markersForPage(findings: Finding[], pins: Pin[], page: number): Marker[] {
  const markers: Marker[] = [];
  findings.forEach((f, i) => {
    if (f.box && (f.page ?? 1) === page) {
      markers.push({ box: f.box, color: severityColor(f.severity), label: String(i + 1) });
    }
  });
  pins.forEach((p, i) => {
    if (p.page === page) markers.push({ box: p.box, color: PIN_COLOR, label: `M${i + 1}` });
  });
  return markers;
}

async function renderMarkups(
  pages: PageImg[],
  findings: Finding[],
  pins: Pin[],
): Promise<{ markups: Markup[]; annotatedPdf: Buffer }> {
  const markups: Markup[] = [];
  const annotatedPages: Array<{ png: Buffer; width: number; height: number }> = [];
  for (const p of pages) {
    const markers = markersForPage(findings, pins, p.page);
    let pngBuf = p.png;
    if (markers.length > 0) {
      pngBuf = await drawMarkup(p.png, markers);
      markups.push({ page: p.page, dataUrl: `data:image/png;base64,${pngBuf.toString("base64")}` });
    }
    annotatedPages.push({ png: pngBuf, width: p.width, height: p.height });
  }
  const annotatedPdf = await buildAnnotatedPdf(annotatedPages);
  return { markups, annotatedPdf };
}

const MAX_MODEL_IMAGE_CHARS = 11_000_000;

async function pngToJpegDataUrl(png: Buffer, maxWidth: number, quality = 0.85): Promise<string> {
  const img = await loadImage(png);
  let w = img.width;
  let h = img.height;
  if (w > maxWidth) {
    h = Math.round((h * maxWidth) / w);
    w = maxWidth;
  }
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return `data:image/jpeg;base64,${canvas.toBuffer("image/jpeg", quality).toString("base64")}`;
}

async function modelImageDataUrl(png: Buffer): Promise<string> {
  let url = await pngToJpegDataUrl(png, IMAGE_DESIRED_WIDTH);
  if (url.length > MAX_MODEL_IMAGE_CHARS) {
    url = await pngToJpegDataUrl(png, 1600, 0.8);
  }
  return url;
}

async function cropImage(png: Buffer, width: number, height: number, cx1: number, cy1: number, cx2: number, cy2: number): Promise<Buffer> {
  const img = await loadImage(png);
  const sx = (cx1 / 100) * img.width;
  const sy = (cy1 / 100) * img.height;
  const sw = ((cx2 - cx1) / 100) * img.width;
  const sh = ((cy2 - cy1) / 100) * img.height;
  const canvas = createCanvas(Math.max(1, Math.round(sw)), Math.max(1, Math.round(sh)));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas.toBuffer("image/png");
}

async function groundBoxes(pages: PageImg[], findings: Finding[], model: string): Promise<Finding[]> {
  const out = findings.map((f) => ({ ...f }));
  let calls = 0;
  for (const f of out) {
    if (!f.box || calls >= GROUND_MAX_CALLS) continue;
    const page = pages.find((p) => p.page === (f.page ?? 1)) ?? pages[0];
    if (!page) continue;
    calls++;
    const [x1, y1, x2, y2] = f.box;
    const mx = (x2 - x1) * 0.6;
    const my = (y2 - y1) * 0.6;
    const cx1 = Math.max(0, x1 - mx);
    const cy1 = Math.max(0, y1 - my);
    const cx2 = Math.min(100, x2 + mx);
    const cy2 = Math.min(100, y2 + my);
    try {
      const crop = await cropImage(page.png, page.width, page.height, cx1, cy1, cx2, cy2);
      const cropUrl = await pngToJpegDataUrl(crop, 2000, 0.85);
      const prompt = [
        "This image is a zoomed crop of an engineering drawing page.",
        `Return the TIGHT bounding box of the following finding, as JSON only: {"box":[x1,y1,x2,y2]} in percent (0-100) of THIS image (top-left and bottom-right corners), or {"box":null} if the issue is not visible.`,
        `Finding: "${f.text}"${f.location ? ` (location hint: ${f.location})` : ""}`,
      ].join("\n");
      const raw = await callModel(model, [
        { role: "system", content: "You are a precise visual grounding assistant. Answer with JSON only." },
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", imageUrl: cropUrl },
          ],
        },
      ]);
      const box = parseBox(raw);
      if (box) {
        const [bx1, by1, bx2, by2] = box;
        f.box = [
          clampPct(cx1 + (bx1 / 100) * (cx2 - cx1)),
          clampPct(cy1 + (by1 / 100) * (cy2 - cy1)),
          clampPct(cx1 + (bx2 / 100) * (cx2 - cx1)),
          clampPct(cy1 + (by2 / 100) * (cy2 - cy1)),
        ];
      }
    } catch (err) {
      console.error(`Grounding call failed for a finding in page ${f.page ?? 1}:`, err);
    }
  }
  return out;
}

async function buildAnnotatedPdf(pages: Array<{ png: Buffer; width: number; height: number }>): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  for (const p of pages) {
    doc.addPage({ size: [p.width, p.height] });
    doc.image(p.png, 0, 0, { width: p.width, height: p.height });
  }
  doc.end();
  return await new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
}

async function buildReportPdf(job: Job): Promise<Buffer> {
  const doc = new PDFDocument({ margin: 50, size: "A4" });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  doc.fontSize(20).fillColor("#111111").text("2D Drawing Review Report");
  doc.fontSize(10).fillColor("#666666").text(`Generated ${new Date(job.createdAt).toLocaleString()} · ${job.results.length} file(s)`);
  for (const r of job.results) {
    doc.moveDown(1.2);
    doc.fontSize(14).fillColor("#111111").text(r.filename);
    const metaParts = [
      r.pages !== undefined ? `${r.pages} page(s)` : null,
      r.textChars !== undefined ? `${r.textChars} chars` : null,
      r.via ?? null,
      r.model ?? null,
    ].filter(Boolean);
    doc.fontSize(9).fillColor("#666666").text(metaParts.join(" · "));
    if (r.error) {
      doc.fillColor("#cc0000").fontSize(10).text(`Error: ${r.error}`);
      continue;
    }
    for (const f of r.findings ?? []) {
      doc
        .fillColor(severityColor(f.severity))
        .fontSize(10)
        .text(`[${f.severity.toUpperCase()}] ${f.type === "action" ? "ACTION" : "NOTE"} #${(r.findings ?? []).indexOf(f) + 1}: ${f.text}`);
      const where = [f.location ? `at ${f.location}` : null, f.standard ?? null].filter(Boolean).join(" · ");
      if (where) doc.fillColor("#666666").fontSize(8).text(`   ${where}`);
    }
    if (r.raw) doc.fillColor("#666666").fontSize(8).text(r.raw.slice(0, 800));
  }
  doc.end();
  return await new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
}

function detectFileType(buffer: Buffer): "pdf" | "png" | "jpeg" | null {
  if (buffer.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpeg";
  return null;
}

async function reviewFile(
  file: Express.Multer.File,
  skill: string,
): Promise<{ result: FileResult; annotatedPdf?: Buffer; pageImgs?: PageImg[] }> {
  const base: FileResult = { filename: file.originalname };
  const type = detectFileType(file.buffer);
  if (!type) {
    return { result: { ...base, error: "Unsupported file type — upload PDF, PNG or JPEG" } };
  }

  let text = "";
  let pages = 1;
  let pageImgs: PageImg[] | undefined;
  let parser: PDFParse | undefined;

  if (type === "pdf") {
    parser = new PDFParse({ data: file.buffer });
    try {
      const result = await parser.getText();
      text = result.text ?? "";
      pages = result.total ?? 0;
    } catch (err) {
      console.error(`PDF text extraction failed for ${file.originalname}:`, err);
      return { result: { ...base, error: "Could not extract text from this PDF" } };
    }
  } else {
    try {
      const img = await loadImage(file.buffer);
      const mime = type === "png" ? "image/png" : "image/jpeg";
      pageImgs = [
        {
          png: file.buffer,
          dataUrl: `data:${mime};base64,${file.buffer.toString("base64")}`,
          width: img.width,
          height: img.height,
          page: 1,
        },
      ];
    } catch {
      return { result: { ...base, error: "Could not read this image file" } };
    }
  }

  try {
    const meta: FileResult = { ...base, pages, textChars: text.length };
    const useImages = pageImgs !== undefined || text.trim().length < MIN_TEXT_CHARS;
    const via: "text" | "images" = useImages ? "images" : "text";
    const model = useImages ? VISION_MODEL : MODEL;
    let imagePages: number | undefined;

    try {
      if (!useImages) {
        const raw = await callModel(model, [
          { role: "system", content: skill },
          { role: "user", content: textPrompt(file.originalname, pages, text) },
        ]);
        const parsed = parseReview(raw);
        return { result: { ...meta, via, model, ...parsed } };
      }

      if (!pageImgs) {
        const shots = await parser!.getScreenshot({
          first: MAX_IMAGE_PAGES,
          desiredWidth: IMAGE_DESIRED_WIDTH,
          imageBuffer: true,
          imageDataUrl: true,
        });
        pageImgs = shots.pages.map((p) => ({
          png: Buffer.from(p.data.buffer, p.data.byteOffset, p.data.byteLength),
          dataUrl: p.dataUrl,
          width: p.width,
          height: p.height,
          page: p.pageNumber,
        }));
      }
      const images: string[] = [];
      for (const p of pageImgs) {
        images.push(await modelImageDataUrl(p.png));
      }
      imagePages = images.length;
      if (images.length === 0) {
        return { result: { ...meta, via, model, error: "No extractable text and pages could not be rendered to images" } };
      }
      const content: Array<TextChunk | ImageChunk> = [
        { type: "text", text: imagePrompt(file.originalname, pages, text, images.length) },
        ...images.map((url) => ({ type: "image_url" as const, imageUrl: url })),
      ];
      const raw = await callModel(model, [
        { role: "system", content: skill },
        { role: "user", content },
      ]);
      const parsed = parseReview(raw);
      let findings = "findings" in parsed ? parsed.findings : [];
      if (GROUNDING_ENABLED && findings.some((f) => f.box)) {
        findings = await groundBoxes(pageImgs, findings, model);
      }

      const boxed = findings.some((f) => f.box);
      let markups: Markup[] | undefined;
      let annotatedPdf: Buffer | undefined;
      if (boxed) {
        const rendered = await renderMarkups(pageImgs, findings, []);
        markups = rendered.markups;
        annotatedPdf = rendered.annotatedPdf;
      }

      return {
        result: {
          ...meta,
          via,
          model,
          imagePages,
          ...parsed,
          ...(findings.length > 0 ? { findings } : {}),
          markups: markups && markups.length > 0 ? markups : undefined,
          hasAnnotatedPdf: Boolean(annotatedPdf),
        },
        annotatedPdf,
        pageImgs,
      };
    } catch (err) {
      const status = (err as { statusCode?: number } | undefined)?.statusCode;
      console.error(`Mistral API error for ${file.originalname}:`, err);
      return { result: { ...meta, via, model, imagePages, error: apiErrorMessage(model, status) }, pageImgs };
    }
  } finally {
    if (parser) await parser.destroy().catch(() => {});
  }
}

async function processJob(jobId: string, files: Express.Multer.File[], skill: string): Promise<void> {
  const s = store.get(jobId);
  if (!s) return;
  for (let i = 0; i < files.length; i++) {
    const jf = s.job.results[i];
    jf.status = "working";
    try {
      const hash = crypto.createHash("sha256").update(files[i].buffer).digest("hex");
      const cached = cache.get(hash);
      if (cached) {
        console.log(`Cache hit for ${files[i].originalname}`);
        Object.assign(jf, cached.result);
        if (cached.annotatedPdf) s.annotated.set(jf.id, cached.annotatedPdf);
        jf.status = "done";
        continue;
      }
      const { result, annotatedPdf, pageImgs } = await reviewFile(files[i], skill);
      Object.assign(jf, result);
      if (annotatedPdf) s.annotated.set(jf.id, annotatedPdf);
      if (pageImgs) s.pageImgs.set(jf.id, pageImgs);
      if (!result.error) {
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
        cache.set(hash, { result, annotatedPdf });
      }
      jf.status = "done";
    } catch (err) {
      console.error(`Review failed for ${files[i].originalname}:`, err);
      jf.status = "error";
      jf.error = "Review failed unexpectedly";
    }
  }
  s.job.status = "done";
  console.log(`Job ${jobId} done (${s.job.results.length} file(s))`);
}

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
});

app.post("/api/review", upload.array("files", MAX_FILES), (req, res) => {
  const files = req.files as Express.Multer.File[] | undefined;
  if (!files || files.length === 0) {
    return res.status(400).json({ error: `Upload 1-${MAX_FILES} PDF files in the "files" field` });
  }
  const id = crypto.randomUUID();
  const job: Job = {
    id,
    status: "running",
    createdAt: Date.now(),
    results: files.map((f) => ({ id: crypto.randomUUID(), filename: f.originalname, status: "pending" })),
  };
  store.set(id, { job, annotated: new Map(), pageImgs: new Map(), pins: new Map() });
  const skill = loadReviewerSkill();
  void processJob(id, files, skill).catch((err) => {
    console.error(`Job ${id} crashed:`, err);
    const s = store.get(id);
    if (s) s.job.status = "done";
  });
  return res.status(202).json({ jobId: id });
});

app.get("/api/jobs/:id", (req, res) => {
  const s = store.get(req.params.id);
  if (!s) return res.status(404).json({ error: "Unknown or expired job" });
  return res.json({ job: s.job });
});

app.get("/api/jobs/:id/report.pdf", async (req, res) => {
  const s = store.get(req.params.id);
  if (!s) return res.status(404).json({ error: "Unknown or expired job" });
  const pdf = await buildReportPdf(s.job);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", 'attachment; filename="drawing-review-report.pdf"');
  return res.send(pdf);
});

app.get("/api/jobs/:id/files/:fileId/annotated.pdf", (req, res) => {
  const s = store.get(req.params.id);
  if (!s) return res.status(404).json({ error: "Unknown or expired job" });
  const pdf = s.annotated.get(req.params.fileId);
  if (!pdf) return res.status(404).json({ error: "No annotated PDF for this file (only visual reviews with located findings or manual pins have one)" });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", 'attachment; filename="annotated.pdf"');
  return res.send(pdf);
});

app.post("/api/jobs/:id/files/:fileId/pins", async (req, res) => {
  const s = store.get(req.params.id);
  if (!s) return res.status(404).json({ error: "Unknown or expired job" });
  const file = s.job.results.find((r) => r.id === req.params.fileId);
  if (!file) return res.status(404).json({ error: "Unknown file in job" });
  const pages = s.pageImgs.get(file.id);
  if (!pages || pages.length === 0) {
    return res.status(400).json({ error: "No page images stored for this file — text-only reviews cannot be marked up. Re-upload the PDF (cache cleared) to enable pinning." });
  }
  const body = (req.body ?? {}) as { pins?: unknown };
  const pins: Pin[] = [];
  if (Array.isArray(body.pins)) {
    for (const p of body.pins.slice(0, 50)) {
      if (typeof p !== "object" || p === null) continue;
      const o = p as Record<string, unknown>;
      const page = typeof o.page === "number" && o.page >= 1 ? Math.floor(o.page) : 1;
      const box = normalizeBox(o.box);
      if (box) pins.push({ page, box });
    }
  }
  s.pins.set(file.id, pins);
  const findings = file.findings ?? [];
  const rendered = await renderMarkups(pages, findings, pins);
  file.markups = rendered.markups;
  file.hasAnnotatedPdf = true;
  s.annotated.set(file.id, rendered.annotatedPdf);
  return res.json({ markups: file.markups, hasAnnotatedPdf: file.hasAnnotatedPdf, pinCount: pins.length });
});

app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof multer.MulterError) {
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(status).json({ error: `Upload rejected: ${err.message}` });
  }
  next(err);
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`2D drawing reviewer listening on http://localhost:${port}`);
});
