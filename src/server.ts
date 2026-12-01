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
const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 60_000;

const apiKey = process.env.MISTRAL_API_KEY;
if (!apiKey) {
  console.error("MISTRAL_API_KEY is not set. Copy .env.example to .env and add your key.");
  process.exit(1);
}

const client = new Mistral({ apiKey });

const DEFAULT_SKILL = [
  "You are a senior 2D engineering-drawing reviewer.",
  "For each drawing, check at minimum: title block (part number, title, revision, scale, units, material, approvals),",
  "view completeness and projection method, dimensioning (completeness, datums, no over-dimensioning),",
  "tolerances and GD&T feature control frames, general notes, surface finish, and references to other documents.",
].join("\n");

const OUTPUT_INSTRUCTIONS = [
  "Respond with strict JSON only (no markdown fences, no commentary):",
  '{ "actions": ["required change 1", "..."], "notes": ["observation 1", "..."] }',
  '"actions" = things that must be changed or fixed on the drawing.',
  '"notes" = remarks, questions, or items to verify. If something is missing or not verifiable from the extracted text, say so in "notes".',
].join("\n");

function loadReviewerSkill(): string {
  const skillPath = path.join(__dirname, "..", "skills", "2d-drawing-reviewer.md");
  try {
    const skill = fs.readFileSync(skillPath, "utf8").trim();
    console.log(`Loaded reviewer skill from ${skillPath} (${skill.length} chars)`);
    return skill;
  } catch {
    console.warn("skills/2d-drawing-reviewer.md not found; using built-in default skill.");
    return DEFAULT_SKILL;
  }
}

const reviewerSkill = `${loadReviewerSkill()}\n\n${OUTPUT_INSTRUCTIONS}`;

type ReviewResult = {
  filename: string;
  pages?: number;
  textChars?: number;
  actions?: string[];
  notes?: string[];
  raw?: string;
  error?: string;
};

async function extractPdfText(buffer: Buffer): Promise<{ text: string; pages: number }> {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return { text: result.text ?? "", pages: result.total ?? 0 };
  } finally {
    await parser.destroy().catch(() => {});
  }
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

async function reviewFile(file: Express.Multer.File): Promise<ReviewResult> {
  const base: ReviewResult = { filename: file.originalname };
  if (file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
    return { ...base, error: "Not a PDF file (missing %PDF header)" };
  }

  let text: string;
  let pages: number;
  try {
    ({ text, pages } = await extractPdfText(file.buffer));
  } catch (err) {
    console.error(`PDF extraction failed for ${file.originalname}:`, err);
    return { ...base, error: "Could not extract text from this PDF" };
  }

  const withMeta: ReviewResult = { ...base, pages, textChars: text.length };
  const excerpt = text.slice(0, MAX_TEXT_CHARS);
  const userPrompt = [
    `Drawing file: ${file.originalname}`,
    `Pages: ${pages}`,
    `Extracted text: ${text.length} characters${text.length > MAX_TEXT_CHARS ? ` (truncated to first ${MAX_TEXT_CHARS})` : ""}`,
    "",
    "Extracted text:",
    excerpt || "(no extractable text — the PDF may be a scanned/image-only drawing)",
  ].join("\n");

  try {
    const completion = await client.chat.complete({
      model: MODEL,
      messages: [
        { role: "system", content: reviewerSkill },
        { role: "user", content: userPrompt },
      ],
    });
    const content = completion.choices[0]?.message?.content;
    const raw = typeof content === "string" ? content : "";
    return { ...withMeta, ...parseReview(raw) };
  } catch (err) {
    console.error(`Mistral API error for ${file.originalname}:`, err);
    return { ...withMeta, error: "Mistral API request failed" };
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
  const results = await Promise.all(files.map(reviewFile));
  return res.json({ model: MODEL, results });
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
