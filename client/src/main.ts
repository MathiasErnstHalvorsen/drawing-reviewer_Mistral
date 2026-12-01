import "./style.css";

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

const filesInput = document.getElementById("files") as HTMLInputElement;
const reviewBtn = document.getElementById("review") as HTMLButtonElement;
const fileList = document.getElementById("filelist") as HTMLUListElement;
const statusEl = document.getElementById("status") as HTMLDivElement;
const resultsEl = document.getElementById("results") as HTMLDivElement;

function renderFileList(): void {
  fileList.innerHTML = "";
  const files = filesInput.files;
  if (!files) return;
  for (const f of Array.from(files)) {
    const li = document.createElement("li");
    li.textContent = `${f.name} (${(f.size / 1024).toFixed(1)} KB)`;
    fileList.appendChild(li);
  }
}

function listSection(title: string, items: string[], cls: string): HTMLElement {
  const wrap = document.createElement("div");
  const h = document.createElement("h4");
  h.textContent = title;
  wrap.appendChild(h);
  const ul = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    li.className = cls;
    li.textContent = item;
    ul.appendChild(li);
  }
  wrap.appendChild(ul);
  return wrap;
}

function renderResult(r: ReviewResult): void {
  const card = document.createElement("div");
  card.className = "card";
  const h = document.createElement("h3");
  h.textContent = r.filename;
  card.appendChild(h);
  const meta = document.createElement("p");
  meta.className = "meta";
  meta.textContent = [
    r.pages !== undefined ? `${r.pages} page(s)` : null,
    r.textChars !== undefined ? `${r.textChars} chars extracted` : null,
    r.via ? `reviewed via ${r.via === "images" ? `page images (${r.imagePages ?? "?"} shown)` : "text"}` : null,
    r.model ?? null,
  ]
    .filter(Boolean)
    .join(" \u00b7 ");
  card.appendChild(meta);
  if (r.error) {
    const p = document.createElement("p");
    p.className = "error";
    p.textContent = r.error;
    card.appendChild(p);
  } else {
    if (r.actions && r.actions.length > 0) card.appendChild(listSection("Actions", r.actions, "action"));
    if (r.notes && r.notes.length > 0) card.appendChild(listSection("Notes", r.notes, "note"));
    if (r.raw) {
      const pre = document.createElement("pre");
      pre.textContent = r.raw;
      card.appendChild(pre);
    }
  }
  resultsEl.appendChild(card);
}

filesInput.addEventListener("change", renderFileList);

reviewBtn.addEventListener("click", async () => {
  const files = filesInput.files;
  if (!files || files.length === 0) {
    statusEl.textContent = "Select at least one PDF first.";
    return;
  }
  const form = new FormData();
  for (const f of Array.from(files)) form.append("files", f, f.name);
  reviewBtn.disabled = true;
  statusEl.textContent = `Reviewing ${files.length} drawing(s)\u2026`;
  resultsEl.innerHTML = "";
  try {
    const res = await fetch("/api/review", { method: "POST", body: form });
    const data = (await res.json()) as { results?: ReviewResult[]; error?: string };
    if (!res.ok) throw new Error(data.error ?? "Review request failed");
    statusEl.textContent = "Done";
    for (const r of data.results ?? []) renderResult(r);
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : "Review request failed";
  } finally {
    reviewBtn.disabled = false;
  }
});
