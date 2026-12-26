import { runSwarm, AGENTS } from "./orchestrator.js?v=20261226b";
import { SCENARIOS } from "./scenarios.js?v=20261226b";
import { CORPUS } from "./corpus.js?v=20261226b";
import { LocalMemory, MekoMemory, SharedMemory, classifyMekoError } from "./memory/shared-memory.js?v=20261226b";

const $ = (id) => document.getElementById(id);
const input = $("reportInput"), runBtn = $("runBtn"), traceEl = $("trace");
let lastDraft = "";

function buildMemory() {
  const local = new LocalMemory({
    storage: typeof localStorage !== "undefined" ? localStorage : null,
    seed: CORPUS.map((c) => ({ id: c.id, kind: "prior-report",
      text: `${c.id} [${c.status}] ${c.title}. ${c.text}` })),
  });
  const key = localStorage.getItem("triageswarm-meko-key") || "";
  const datapack = localStorage.getItem("triageswarm-meko-datapack") || "";
  const endpoint = localStorage.getItem("triageswarm-meko-endpoint") || "https://triageswarm-meko-proxy.akbarmaulana6699.workers.dev/mcp";
  const meko = key ? new MekoMemory({ apiKey: key, datapackId: datapack || null,
    ...(endpoint ? { endpoint } : {}) }) : null;
  return new SharedMemory({ meko, local });
}
let memory = buildMemory();
function renderMemoryStatus() {
  $("memoryStatus").textContent = memory.meko
    ? "Backend: Meko datapack via MCP relay (context_search + memory_add). Meko rejects direct browser calls, so the key is forwarded per-request through the proxy/ relay and never stored server-side. Local mirror kept for offline history."
    : "Backend: local demo memory (seeded prior reports). Connect a Meko datapack to share memory across agents and sessions.";
}
$("mekoKey").value = localStorage.getItem("triageswarm-meko-key") || "";
$("mekoDatapack").value = localStorage.getItem("triageswarm-meko-datapack") || "";
$("mekoEndpoint").value = localStorage.getItem("triageswarm-meko-endpoint") || "https://triageswarm-meko-proxy.akbarmaulana6699.workers.dev/mcp";
$("mekoSave").addEventListener("click", async () => {
  localStorage.setItem("triageswarm-meko-key", $("mekoKey").value.trim());
  localStorage.setItem("triageswarm-meko-datapack", $("mekoDatapack").value.trim());
  localStorage.setItem("triageswarm-meko-endpoint", $("mekoEndpoint").value.trim());
  memory = buildMemory(); renderMemoryStatus();
  if (!memory.meko) { $("mekoSave").textContent = "Connect Meko datapack"; return; }
  // Verify the key against Meko immediately (datapack_list) so a bad or
  // revoked key fails here with the real error, not silently at run time.
  $("mekoSave").textContent = "Verifying key with Meko\u2026";
  try {
    await memory.meko.datapacks();
    $("mekoSave").textContent = "Meko connected \u2713 key verified (next run recalls from datapack)";
  } catch (err) {
    // Only an auth failure means the key itself is bad. A validation or
    // transport error means auth passed (or never ran) — don't tell the
    // user to regenerate a working key.
    $("mekoSave").textContent = classifyMekoError(err) === "auth"
      ? `Meko key rejected: ${err.message} — generate a fresh key in Meko Settings > API Keys, paste it here, reconnect.`
      : `Meko connection error (key not rejected): ${err.message}`;
  }
});
renderMemoryStatus();

$("pipeline").innerHTML = AGENTS.map((a) => `
  <li class="agent" id="agent-${a.id}">
    <div class="a-head"><span class="a-name">${a.name}</span><span class="a-ms" id="ms-${a.id}"></span></div>
    <div class="a-role">${a.role}</div>
    <div class="a-decision" id="decision-${a.id}"></div>
  </li>`).join("");

document.querySelectorAll("[data-scenario]").forEach((btn) => {
  btn.addEventListener("click", () => {
    input.value = SCENARIOS[btn.dataset.scenario].text;
    run();
  });
});

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

function loadHistory() {
  try { return JSON.parse(localStorage.getItem("triageswarm-history") || "[]"); } catch { return []; }
}
function renderHistory() {
  const h = loadHistory();
  $("history").innerHTML = h.length
    ? h.map((r, i) => `<li data-i="${i}">${esc(r.at)} · <b>${esc(r.gate)}</b> · ${esc(r.band)} ${r.score} · ${esc(r.title.slice(0, 52))}</li>`).join("")
    : `<li class="empty">No runs yet.</li>`;
  document.querySelectorAll("#history li[data-i]").forEach((li) => {
    li.addEventListener("click", () => { input.value = loadHistory()[+li.dataset.i].text; });
  });
}
renderHistory();

async function run() {
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  runBtn.disabled = true; runBtn.textContent = "Swarm running…";
  traceEl.textContent = "";
  for (const a of AGENTS) {
    const el = $(`agent-${a.id}`);
    el.className = "agent"; $(`decision-${a.id}`).textContent = ""; $(`ms-${a.id}`).textContent = "";
  }
  const t0 = performance.now();
  const state = await runSwarm(text, { target: $("targetHint").value.trim() }, (e) => {
    const el = $(`agent-${e.agent}`);
    if (e.phase === "start") {
      el.classList.add("active");
      traceEl.textContent += `→ ${e.agent} started\n`;
    } else {
      el.classList.remove("active"); el.classList.add("done");
      $(`decision-${e.agent}`).textContent = e.decision;
      $(`ms-${e.agent}`).textContent = `${e.ms} ms`;
      traceEl.textContent += `✓ ${e.agent} (${e.ms} ms): ${e.decision}\n`;
    }
    traceEl.scrollTop = traceEl.scrollHeight;
  }, 420, memory);
  const totalMs = Math.round(performance.now() - t0);
  traceEl.textContent += `■ pipeline finished in ${totalMs} ms (incl. demo pacing)\n`;
  render(state);
  const recalled = state.memory?.recalled || [];
  $("memoryList").innerHTML = recalled.length
    ? recalled.map((h) => `<li><b>${esc(h.id)}</b> · ${(h.score * 100).toFixed(0)}% · ${esc(h.text.slice(0, 140))}</li>`).join("")
      + `<li>Served by: <b>${esc(state.memory.servedBy)}</b>${state.memory.saved ? ` · trace saved as ${esc(state.memory.saved.id)}` : ""}${state.memory.lastError ? ` · Meko error: ${esc(state.memory.lastError)}` : ""}</li>`
    : `<li class="empty">No prior memories matched. Served by: ${esc(state.memory?.servedBy || "none")}.</li>`;
  const h = loadHistory();
  h.unshift({ at: new Date().toLocaleTimeString(), gate: state.verifier.gate, band: state.severity.band,
    score: state.severity.score, title: state.report.title || "(untitled)", text });
  localStorage.setItem("triageswarm-history", JSON.stringify(h.slice(0, 8)));
  renderHistory();
  runBtn.disabled = false; runBtn.textContent = "▶ Run the swarm";
}

function render(state) {
  const { report, duplicate, severity, verifier, draft } = state;
  const gateText = {
    PASS: "Ready to submit. All guardrail checks passed.",
    WARN: "Submittable, but fix the warnings below first.",
    BLOCK: "Do not submit yet. Hard guardrail failures below would likely get this report closed.",
  }[verifier.gate];
  $("verdict").className = `verdict ${verifier.gate.toLowerCase()}`;
  $("verdict").innerHTML = `<div class="gate">${verifier.gate}</div>
    <p><b>${esc(report.title || "Untitled report")}</b><br>${gateText}</p>`;

  $("scores").innerHTML = `
    <div class="score"><div class="s-head"><span>Duplicate risk (TF-IDF vs ${duplicate.corpusSize} prior reports)</span><b>${(duplicate.topSimilarity * 100).toFixed(0)}%</b></div>
      <div class="bar dup"><i style="width:${Math.round(duplicate.topSimilarity * 100)}%"></i></div>
      <div class="s-note">Verdict: ${esc(duplicate.verdict)}</div>
      ${duplicate.matches.map((m) => `<div class="match"><b>${m.id}</b> · ${(m.similarity * 100).toFixed(0)}% · ${esc(m.title)} <span>(${esc(m.status)})</span></div>`).join("")}
    </div>
    <div class="score"><div class="s-head"><span>Severity (CVSS v3.1 inferred)</span><b>${esc(severity.band)} · ${severity.score.toFixed(1)}/10</b></div>
      <div class="bar sev"><i style="width:${severity.score * 10}%"></i></div>
      <div class="s-note">${esc(severity.vectorString)}</div>
      ${severity.reasons.map((r) => `<div class="match">${esc(r)}</div>`).join("")}
    </div>
    <div class="score"><div class="s-head"><span>Report readiness</span><b>${verifier.readiness}%</b></div>
      <div class="bar"><i style="width:${verifier.readiness}%"></i></div>
      <div class="s-note">Intake completeness ${report.completeness}% · class ${esc(report.vulnClass)} · ${report.steps.length} steps · ${report.wordCount} words</div>
    </div>`;

  $("checks").innerHTML = `<h3>Guardrail checks</h3>` + verifier.checks.map((c) => `
    <div class="check ${c.ok ? "ok" : "fail"}"><span class="ic">${c.ok ? "✓" : "✗"}</span>
    <span>${esc(c.name)}${c.hard && !c.ok ? " (blocking)" : ""}<small>${esc(c.detail)}</small></span></div>`).join("");

  lastDraft = draft.markdown;
  $("draft").textContent = lastDraft;
  $("draftWrap").hidden = false;
}

runBtn.addEventListener("click", run);
$("copyBtn").addEventListener("click", async () => {
  await navigator.clipboard.writeText(lastDraft);
  $("copyBtn").textContent = "Copied ✓";
  setTimeout(() => ($("copyBtn").textContent = "Copy"), 1500);
});
$("downloadBtn").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lastDraft], { type: "text/markdown" }));
  a.download = "bug-report.md"; a.click();
  URL.revokeObjectURL(a.href);
});

// Deep link for judges / demo capture: ?demo=valid|duplicate|weak auto-runs.
const demo = new URLSearchParams(location.search).get("demo");
if (demo && SCENARIOS[demo]) { input.value = SCENARIOS[demo].text; run(); }
