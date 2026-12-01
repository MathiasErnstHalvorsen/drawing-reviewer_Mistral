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
const dropzone = document.getElementById("dropzone") as HTMLLabelElement;
const reviewBtn = document.getElementById("review") as HTMLButtonElement;
const fileList = document.getElementById("filelist") as HTMLDivElement;
const statusEl = document.getElementById("status") as HTMLSpanElement;
const resultsEl = document.getElementById("results") as HTMLDivElement;

let selectedFiles: File[] = [];

function fmtSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

function syncInput(): void {
  const dt = new DataTransfer();
  for (const f of selectedFiles) dt.items.add(f);
  filesInput.files = dt.files;
  renderChips();
}

function addFiles(list: Iterable<File>): void {
  for (const f of list) {
    const isPdf = f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf");
    if (isPdf && !selectedFiles.some((x) => x.name === f.name && x.size === f.size)) {
      selectedFiles.push(f);
    }
  }
  syncInput();
}

function renderChips(): void {
  fileList.innerHTML = "";
  for (const f of selectedFiles) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const name = document.createElement("span");
    name.className = "chip-name";
    name.textContent = f.name;
    name.title = f.name;
    const size = document.createElement("span");
    size.className = "chip-size";
    size.textContent = fmtSize(f.size);
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "chip-x";
    rm.textContent = "\u00d7";
    rm.title = "Remove";
    rm.addEventListener("click", () => {
      selectedFiles = selectedFiles.filter((x) => x !== f);
      syncInput();
    });
    chip.append(name, size, rm);
    fileList.appendChild(chip);
  }
  reviewBtn.disabled = selectedFiles.length === 0;
}

function showEmpty(msg: string): void {
  resultsEl.innerHTML = "";
  const d = document.createElement("div");
  d.className = "empty";
  d.textContent = msg;
  resultsEl.appendChild(d);
}

function listSection(title: string, items: string[], cls: string): HTMLElement {
  const sec = document.createElement("div");
  sec.className = `section ${cls}`;
  const h = document.createElement("h4");
  h.textContent = title;
  sec.appendChild(h);
  const ul = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item;
    ul.appendChild(li);
  }
  sec.appendChild(ul);
  return sec;
}

function renderResult(r: ReviewResult): void {
  const card = document.createElement("article");
  card.className = "card" + (r.error ? " card-error" : "");

  const head = document.createElement("div");
  head.className = "card-head";
  const icon = document.createElement("span");
  icon.className = "file-icon";
  icon.textContent = "\uD83D\uDCC4";
  const name = document.createElement("h3");
  name.textContent = r.filename;
  name.title = r.filename;
  head.append(icon, name);
  card.appendChild(head);

  const meta = document.createElement("div");
  meta.className = "meta";
  const parts: string[] = [];
  if (r.pages !== undefined) parts.push(`${r.pages} page${r.pages === 1 ? "" : "s"}`);
  if (r.textChars !== undefined) parts.push(`${r.textChars} chars extracted`);
  if (r.via === "images") parts.push(`visual review \u00b7 ${r.imagePages ?? 0} image${r.imagePages === 1 ? "" : "s"}`);
  if (r.via === "text") parts.push("text review");
  if (r.model) parts.push(r.model);
  for (const p of parts) {
    const c = document.createElement("span");
    c.className = "meta-chip";
    c.textContent = p;
    meta.appendChild(c);
  }
  card.appendChild(meta);

  if (r.error) {
    const p = document.createElement("p");
    p.className = "error";
    p.textContent = r.error;
    card.appendChild(p);
  } else {
    if (r.actions && r.actions.length > 0) card.appendChild(listSection("Actions", r.actions, "actions"));
    if (r.notes && r.notes.length > 0) card.appendChild(listSection("Notes", r.notes, "notes"));
    if (r.raw) {
      const pre = document.createElement("pre");
      pre.textContent = r.raw;
      card.appendChild(pre);
    }
    if (!r.actions?.length && !r.notes?.length && !r.raw) {
      const p = document.createElement("p");
      p.className = "meta";
      p.textContent = "No findings — the drawing looks fine per your skill.";
      card.appendChild(p);
    }
  }
  resultsEl.appendChild(card);
}

filesInput.addEventListener("change", () => addFiles(filesInput.files ?? []));

for (const ev of ["dragenter", "dragover"] as const) {
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
}
for (const ev of ["dragleave", "drop"] as const) {
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
  });
}
dropzone.addEventListener("drop", (e) => {
  if (e.dataTransfer) addFiles(Array.from(e.dataTransfer.files));
});

reviewBtn.addEventListener("click", async () => {
  if (selectedFiles.length === 0) return;
  const form = new FormData();
  for (const f of selectedFiles) form.append("files", f, f.name);
  reviewBtn.disabled = true;
  statusEl.innerHTML = `<span class="spinner"></span> Reviewing ${selectedFiles.length} drawing${selectedFiles.length === 1 ? "" : "s"}\u2026`;
  resultsEl.innerHTML = "";
  try {
    const res = await fetch("/api/review", { method: "POST", body: form });
    const data = (await res.json()) as { results?: ReviewResult[]; error?: string };
    if (!res.ok) throw new Error(data.error ?? "Review request failed");
    const results = data.results ?? [];
    if (results.length === 0) showEmpty("No results returned.");
    for (const r of results) renderResult(r);
    statusEl.textContent = `Done \u2014 ${results.length} drawing${results.length === 1 ? "" : "s"} reviewed`;
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : "Review request failed";
    showEmpty("Review failed \u2014 see the message above.");
  } finally {
    reviewBtn.disabled = selectedFiles.length === 0;
  }
});
