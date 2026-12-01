import "dotenv/config";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { PDFParse } from "pdf-parse";
import { Mistral } from "@mistralai/mistralai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MODEL = process.env.MISTRAL_MODEL ?? "mistral-small-latest";
const VISION_MODEL = process.env.MISTRAL_VISION_MODEL ?? "mistral-small-latest";
const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 60_000;
const MIN_TEXT_CHARS = 200;
const MAX_IMAGE_PAGES = 5;
const IMAGE_DESIRED_WIDTH = 1600;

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
  '{ "actions": ["required change 1", "..."], "notes": ["observation 1", "..."] }',
  '"actions" = things that must be changed or fixed on the drawing.',
  '"notes" = remarks, questions, or items to verify. If something is missing or illegible, say so in "notes".',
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

type TextChunk = { type: "text"; text: string };
type ImageChunk = { type: "image_url"; imageUrl: string };
type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | Array<TextChunk | ImageChunk> };

type ReviewResult = {
  filename: string;
  pages?: number;
  textChars?: number;
  via?: "text" | "images";
  model?: string;
  imagePages?: number;
  actions?: string[];
  notes?: string[];
  raw?: string;
  error?: string;
};

function apiErrorMessage(model: string, status?: number): string {
  const base = "Mistral API request failed";
  if (status === 401) return `${base} (401: invalid API key — check MISTRAL_API_KEY in .env)`;
  if (status === 403 || status === 404)
    return `${base} (${status}: model "${model}" not found/not enabled — pick an available model in the Mistral console)`;
  if (status === 429) return `${base} (429: rate limit or quota exhausted — check billing/usage in the Mistral console)`;
  return status ? `${base} (HTTP ${status})` : base;
}

async function callModel(model: string, messages: ChatMessage[]): Promise<string> {
  const completion = await client.chat.complete({ model, messages });
  const content = completion.choices[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

function parseReview(raw: string): Pick<ReviewResult, "actions" | "notes"> | Pick<ReviewResult, "raw"> {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(raw.slice(start, end + 1)) as { actions?: unknown; notes?: unknown };
      const toStrings = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      return { actions: toStrings(obj.actions), notes: toStrings(obj.notes) };
    } catch {
      // fall through to raw
    }
  }
  return { raw };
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
  ].join("\n");
}

async function reviewFile(file: Express.Multer.File, reviewerSkill: string): Promise<ReviewResult> {
  const base: ReviewResult = { filename: file.originalname };
  if (file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
    return { ...base, error: "Not a PDF file (missing %PDF header)" };
  }

  const parser = new PDFParse({ data: file.buffer });
  try {
    let text: string;
    let pages: number;
    try {
      const result = await parser.getText();
      text = result.text ?? "";
      pages = result.total ?? 0;
    } catch (err) {
      console.error(`PDF text extraction failed for ${file.originalname}:`, err);
      return { ...base, error: "Could not extract text from this PDF" };
    }
    const withMeta: ReviewResult = { ...base, pages, textChars: text.length };
    const useImages = text.trim().length < MIN_TEXT_CHARS;
    const via: "text" | "images" = useImages ? "images" : "text";
    const model = useImages ? VISION_MODEL : MODEL;
    let imagePages: number | undefined;

    try {
      if (!useImages) {
        const raw = await callModel(model, [
          { role: "system", content: reviewerSkill },
          { role: "user", content: textPrompt(file.originalname, pages, text) },
        ]);
        return { ...withMeta, via, model, ...parseReview(raw) };
      }

      const shots = await parser.getScreenshot({
        first: MAX_IMAGE_PAGES,
        desiredWidth: IMAGE_DESIRED_WIDTH,
        imageDataUrl: true,
      });
      const images = shots.pages.map((p) => p.dataUrl).filter((u): u is string => Boolean(u));
      imagePages = images.length;
      if (images.length === 0) {
        return {
          ...withMeta,
          via,
          model,
          error: "No extractable text and pages could not be rendered to images",
        };
      }
      const content: Array<TextChunk | ImageChunk> = [
        { type: "text", text: imagePrompt(file.originalname, pages, text, images.length) },
        ...images.map((url) => ({ type: "image_url" as const, imageUrl: url })),
      ];
      const raw = await callModel(model, [
        { role: "system", content: reviewerSkill },
        { role: "user", content },
      ]);
      return {
        ...withMeta,
        via,
        model,
        imagePages,
        ...parseReview(raw),
      };
    } catch (err) {
      const status = (err as { statusCode?: number } | undefined)?.statusCode;
      console.error(`Mistral API error for ${file.originalname}:`, err);
      return { ...withMeta, via, model, imagePages, error: apiErrorMessage(model, status) };
    }
  } finally {
    await parser.destroy().catch(() => {});
  }
}

const app = express();
app.use(express.static(path.join(__dirname, "..", "public")));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
});

app.post("/api/review", upload.array("files", MAX_FILES), async (req, res) => {
  const files = req.files as Express.Multer.File[] | undefined;
  if (!files || files.length === 0) {
    return res.status(400).json({ error: `Upload 1-${MAX_FILES} PDF files in the "files" field` });
  }
  const reviewerSkill = loadReviewerSkill();
  const results = await Promise.all(files.map((f) => reviewFile(f, reviewerSkill)));
  return res.json({ results });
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
