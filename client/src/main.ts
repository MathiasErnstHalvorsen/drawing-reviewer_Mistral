import "./style.css";

type Severity = "critical" | "major" | "minor";

type Finding = {
  type: "action" | "note";
  severity: Severity;
  text: string;
  location?: string;
  standard?: string;
  page?: number;
  box?: [number, number, number, number] | null;
};

type Markup = { page: number; dataUrl: string };

type Pin = { page: number; box: [number, number, number, number] };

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

const filesInput = document.getElementById("files") as HTMLInputElement;
const dropzone = document.getElementById("dropzone") as HTMLLabelElement;
const reviewBtn = document.getElementById("review") as HTMLButtonElement;
const fileList = document.getElementById("filelist") as HTMLDivElement;
const statusEl = document.getElementById("status") as HTMLSpanElement;
const resultsEl = document.getElementById("results") as HTMLDivElement;
const reportBar = document.getElementById("reportbar") as HTMLDivElement;
const reportLink = document.getElementById("reportLink") as HTMLAnchorElement;
const jsonBtn = document.getElementById("jsonBtn") as HTMLButtonElement;

let selectedFiles: File[] = [];
let lastJob: Job | null = null;
let pollTimer: number | undefined;
const pinsByFile = new Map<string, Pin[]>();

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
    const okType =
      ["application/pdf", "image/png", "image/jpeg"].includes(f.type) || /\.(pdf|png|jpe?g)$/i.test(f.name);
    if (okType && !selectedFiles.some((x) => x.name === f.name && x.size === f.size)) {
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

function metaChips(r: JobFile): HTMLElement {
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
  return meta;
}

function renderFindings(r: JobFile): HTMLElement {
  const wrap = document.createElement("div");
  const ul = document.createElement("ul");
  ul.className = "findings";
  (r.findings ?? []).forEach((f, i) => {
    const li = document.createElement("li");
    li.className = `finding sev-${f.severity} type-${f.type}`;
    const num = document.createElement("span");
    num.className = "fnum";
    num.textContent = String(i + 1);
    num.title = "Redline number on the annotated PDF";
    const sev = document.createElement("span");
    sev.className = `sev sev-${f.severity}`;
    sev.textContent = f.severity.toUpperCase();
    const body = document.createElement("div");
    body.className = "fbody";
    const text = document.createElement("span");
    text.textContent = `${f.type === "action" ? "\u26a0 " : "\u2139 "}${f.text}`;
    body.appendChild(text);
    const chips = document.createElement("div");
    chips.className = "fchips";
    if (f.location) {
      const c = document.createElement("span");
      c.className = "fchip";
      c.textContent = `\ud83d\udccd ${f.location}${f.page ? ` (p.${f.page})` : ""}`;
      chips.appendChild(c);
    }
    if (f.standard) {
      const c = document.createElement("span");
      c.className = "fchip";
      c.textContent = f.standard;
      chips.appendChild(c);
    }
    if (chips.childNodes.length > 0) body.appendChild(chips);
    li.append(num, sev, body);
    ul.appendChild(li);
  });
  wrap.appendChild(ul);
  return wrap;
}

function renderMarkups(r: JobFile, jobId: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "markups";
  for (const m of r.markups ?? []) {
    const holder = document.createElement("div");
    holder.className = "mk";
    const img = document.createElement("img");
    img.src = m.dataUrl;
    img.alt = `Annotated page ${m.page}`;
    img.title = "Click to drop a manual correction pin at that spot";
    img.addEventListener("click", (e) => {
      const rect = img.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width) * 100;
      const y = ((e.clientY - rect.top) / rect.height) * 100;
      const half = 3;
      const box: Pin["box"] = [
        Math.max(0, x - half),
        Math.max(0, y - half),
        Math.min(100, x + half),
        Math.min(100, y + half),
      ];
      const pins = pinsByFile.get(r.id) ?? [];
      pins.push({ page: m.page, box });
      void postPins(r.id, jobId, pins);
    });
    holder.appendChild(img);
    const cap = document.createElement("div");
    cap.className = "mk-cap";
    cap.textContent = `page ${m.page} \u00b7 click image to add a pin`;
    holder.appendChild(cap);
    wrap.appendChild(holder);
  }
  const pinBar = document.createElement("div");
  pinBar.className = "pin-bar";
  const count = document.createElement("span");
  count.className = "meta-chip";
  count.textContent = `${(pinsByFile.get(r.id) ?? []).length} manual pin(s) (purple M markers)`;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "btn-ghost btn-small";
  undo.textContent = "Undo last pin";
  undo.addEventListener("click", () => {
    const pins = pinsByFile.get(r.id) ?? [];
    pins.pop();
    void postPins(r.id, jobId, pins);
  });
  pinBar.append(count, undo);
  wrap.appendChild(pinBar);
  return wrap;
}

async function postPins(fileId: string, jobId: string, pins: Pin[]): Promise<void> {
  pinsByFile.set(fileId, pins);
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/files/${encodeURIComponent(fileId)}/pins`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pins }),
    });
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      statusEl.textContent = d.error ?? "Could not save pins";
      return;
    }
    const data = (await res.json()) as { markups?: Markup[]; hasAnnotatedPdf?: boolean };
    if (lastJob) {
      const f = lastJob.results.find((x) => x.id === fileId);
      if (f) {
        f.markups = data.markups;
        f.hasAnnotatedPdf = data.hasAnnotatedPdf;
      }
      renderJob(lastJob);
    }
  } catch {
    statusEl.textContent = "Could not save pins (server unreachable)";
  }
}

function renderResult(r: JobFile, jobId: string): void {
  const card = document.createElement("article");
  card.className = "card" + (r.status === "error" || r.error ? " card-error" : "");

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
  card.appendChild(metaChips(r));

  if (r.status === "pending" || r.status === "working") {
    const p = document.createElement("p");
    p.className = "pending";
    p.innerHTML = `<span class="spinner"></span> ${r.status === "working" ? "Reviewing\u2026" : "Queued\u2026"}`;
    card.appendChild(p);
  } else if (r.error) {
    const p = document.createElement("p");
    p.className = "error";
    p.textContent = r.error;
    card.appendChild(p);
  } else {
    if (r.findings && r.findings.length > 0) card.appendChild(renderFindings(r));
    else if (r.raw) {
      const pre = document.createElement("pre");
      pre.textContent = r.raw;
      card.appendChild(pre);
    } else {
      const p = document.createElement("p");
      p.className = "meta";
      p.textContent = "No findings — the drawing looks fine per your skill.";
      card.appendChild(p);
    }
    if (r.markups && r.markups.length > 0) {
      card.appendChild(renderMarkups(r, jobId));
    }
    if (r.hasAnnotatedPdf) {
      const a = document.createElement("a");
      a.className = "btn-ghost btn-small";
      a.href = `/api/jobs/${jobId}/files/${r.id}/annotated.pdf`;
      a.download = `${r.filename.replace(/\.pdf$/i, "")}.annotated.pdf`;
      a.textContent = "\u2b07 Annotated PDF (redlines)";
      card.appendChild(a);
    }
  }
  resultsEl.appendChild(card);
}

function renderJob(job: Job): void {
  lastJob = job;
  resultsEl.innerHTML = "";
  for (const r of job.results) renderResult(r, job.id);
  const done = job.results.filter((r) => r.status === "done").length;
  const total = job.results.length;
  if (job.status === "done") {
    statusEl.textContent = `Done \u2014 ${done}/${total} reviewed`;
    reportBar.hidden = false;
    reportLink.href = `/api/jobs/${job.id}/report.pdf`;
  } else {
    statusEl.innerHTML = `<span class="spinner"></span> Reviewing\u2026 ${done}/${total} done`;
    reportBar.hidden = true;
  }
}

async function poll(jobId: string): Promise<void> {
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (!res.ok) {
      statusEl.textContent = "Job not found (it may have expired).";
      return;
    }
    const data = (await res.json()) as { job: Job };
    renderJob(data.job);
    if (data.job.status === "done") return;
    pollTimer = window.setTimeout(() => void poll(jobId), 800);
  } catch {
    pollTimer = window.setTimeout(() => void poll(jobId), 1500);
  }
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

jsonBtn.addEventListener("click", () => {
  if (!lastJob) return;
  const blob = new Blob([JSON.stringify(lastJob, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "drawing-review.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

reviewBtn.addEventListener("click", async () => {
  if (selectedFiles.length === 0) return;
  if (pollTimer !== undefined) window.clearTimeout(pollTimer);
  pinsByFile.clear();
  const form = new FormData();
  for (const f of selectedFiles) form.append("files", f, f.name);
  reviewBtn.disabled = true;
  statusEl.innerHTML = `<span class="spinner"></span> Uploading ${selectedFiles.length} drawing${selectedFiles.length === 1 ? "" : "s"}\u2026`;
  resultsEl.innerHTML = "";
  reportBar.hidden = true;
  try {
    const res = await fetch("/api/review", { method: "POST", body: form });
    const data = (await res.json()) as { jobId?: string; error?: string };
    if (!res.ok || !data.jobId) throw new Error(data.error ?? "Review request failed");
    await poll(data.jobId);
  } catch (err) {
    statusEl.textContent = err instanceof Error ? err.message : "Review request failed";
    showEmpty("Review failed \u2014 see the message above.");
  } finally {
    reviewBtn.disabled = selectedFiles.length === 0;
  }
});
