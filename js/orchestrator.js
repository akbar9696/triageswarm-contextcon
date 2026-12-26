// Orchestrator — runs the five agents as a pipeline over shared state,
// with a full trace (input summary, decision, duration) and fallbacks.
import { intakeAgent } from "./agents/intake.js?v=20261226b";
import { duplicateAgent } from "./agents/duplicate.js?v=20261226b";
import { severityAgent } from "./agents/severity.js?v=20261226b";
import { verifierAgent } from "./agents/verifier.js?v=20261226b";
import { reporterAgent } from "./agents/reporter.js?v=20261226b";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const AGENTS = [
  { id: "memory-recall", name: "Memory Agent · recall", role: "Searches shared memory (Meko datapack) before solving — never solve it twice" },
  { id: "intake", name: "Intake Agent", role: "Parses free-form text into structured report state" },
  { id: "duplicate", name: "Duplicate Agent", role: "TF-IDF cosine similarity vs prior reports" },
  { id: "severity", name: "Severity Agent", role: "Infers CVSS v3.1 vector and base score" },
  { id: "verifier", name: "Verifier Agent", role: "Guardrail checks and submit gate" },
  { id: "reporter", name: "Reporter Agent", role: "Assembles the submittable markdown report" },
  { id: "memory-write", name: "Memory Agent · remember", role: "Writes the decision trace back to shared memory for the next agent" },
];

export async function runSwarm(rawText, hints = {}, onEvent = () => {}, pacingMs = 0, memory = null) {
  const state = { rawText, hints };
  const trace = [];
  const emit = (e) => { trace.push(e); onEvent(e, state); };

  async function step(id, fn, summarize) {
    emit({ agent: id, phase: "start", at: new Date().toISOString() });
    if (pacingMs) await sleep(pacingMs);
    const t0 = now();
    try {
      const out = await fn();
      const ms = Math.max(1, Math.round(now() - t0));
      emit({ agent: id, phase: "done", ms, decision: summarize(out) });
      return out;
    } catch (err) {
      emit({ agent: id, phase: "error", ms: Math.max(1, Math.round(now() - t0)), decision: `failed: ${err.message}` });
      throw err;
    }
  }

  state.memory = { backend: memory ? memory.backend : "none", recalled: [] };
  state.memory.recalled = await step("memory-recall", async () => {
    if (!memory) return [];
    return memory.search(rawText.slice(0, 600), 5);
  }, (hits) => memory
    ? `${hits.length} prior memor${hits.length === 1 ? "y" : "ies"} recalled from ${memory.servedBy || memory.backend}${hits[0] ? `, top: ${hits[0].id} (${(hits[0].score * 100).toFixed(0)}%)` : ""}`
    : "no shared memory configured");

  state.report = await step("intake", () => {
    let r = intakeAgent(rawText, hints);
    if (r.missing.length >= 4) {
      // Fallback retry: treat the whole text as summary+impact so downstream
      // agents still have something to reason about, and flag it in trace.
      r = intakeAgent(`Title: ${r.title}\nImpact: ${rawText}`, hints);
      r.fallbackUsed = true;
    }
    return r;
  }, (r) => `${r.vulnClass}, completeness ${r.completeness}%${r.fallbackUsed ? " (fallback parse)" : ""}, missing: ${r.missing.join(", ") || "none"}`);

  state.duplicate = await step("duplicate", () => duplicateAgent(state.report),
    (d) => `${d.verdict}, top ${(d.topSimilarity * 100).toFixed(0)}% vs ${d.matches[0]?.id || "none"}`);

  state.severity = await step("severity", () => severityAgent(state.report, rawText),
    (s) => `${s.band} ${s.score.toFixed(1)} (${s.vectorString})`);

  state.verifier = await step("verifier", () => verifierAgent(state.report, state.duplicate, state.severity, rawText),
    (v) => `gate ${v.gate}, readiness ${v.readiness}%, ${v.hardFails} hard fail(s)`);

  state.draft = await step("reporter",
    () => reporterAgent(state.report, state.duplicate, state.severity, state.verifier),
    (d) => `markdown draft, ${d.markdown.split(/\s+/).length} words`);

  state.memory.saved = await step("memory-write", async () => {
    if (!memory) return null;
    const traceText = trace.filter((e) => e.phase === "done")
      .map((e) => `${e.agent}: ${e.decision}`).join(" | ");
    return memory.add({
      kind: "decision-trace",
      text: `Triage decision for "${state.report.title || "untitled"}" (${state.report.vulnClass}): gate ${state.verifier.gate}, severity ${state.severity.band} ${state.severity.score.toFixed(1)} ${state.severity.vectorString}, duplicate verdict ${state.duplicate.verdict} top ${(state.duplicate.topSimilarity * 100).toFixed(0)}% vs ${state.duplicate.matches[0]?.id || "none"}. Trace: ${traceText}`,
      meta: { gate: state.verifier.gate, vulnClass: state.report.vulnClass },
    });
  }, (r) => r ? `decision trace saved to ${r.backend} as ${r.id}` : "not saved (no shared memory)");
  state.memory.servedBy = memory ? (memory.servedBy || memory.backend) : "none";
  state.memory.lastError = memory ? memory.lastError : null;

  state.trace = trace;
  state.finishedAt = new Date().toISOString();
  return state;
}
