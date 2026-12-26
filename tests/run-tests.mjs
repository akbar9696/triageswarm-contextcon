// Node unit tests for TriageSwarm agent logic. Run: node tests/run-tests.mjs
import assert from "node:assert";
import { intakeAgent } from "../js/agents/intake.js";
import { duplicateAgent, tokenize } from "../js/agents/duplicate.js";
import { severityAgent, cvssBaseScore, band } from "../js/agents/severity.js";
import { verifierAgent } from "../js/agents/verifier.js";
import { runSwarm } from "../js/orchestrator.js";
import { SCENARIOS } from "../js/scenarios.js";

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log("ok -", name); };
const ta = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };

// Intake
const valid = intakeAgent(SCENARIOS.valid.text);
t("intake parses title/target/class/steps", () => {
  assert.match(valid.title, /IDOR/);
  assert.equal(valid.vulnClass, "IDOR");
  assert.ok(valid.steps.length >= 4, `steps=${valid.steps.length}`);
  assert.ok(valid.target.includes("example.com"));
  assert.ok(valid.impact.length > 20);
  assert.ok(valid.evidence.length > 0);
});
t("intake flags weak report as incomplete", () => {
  const weak = intakeAgent(SCENARIOS.weak.text);
  assert.ok(weak.missing.length >= 3, JSON.stringify(weak.missing));
  assert.equal(weak.claimedSeverity, "critical");
});

// Duplicate
t("duplicate agent catches near-copy of corpus report", () => {
  const dup = duplicateAgent(intakeAgent(SCENARIOS.duplicate.text));
  assert.equal(dup.matches[0].id, "RPT-1042");
  assert.ok(dup.topSimilarity >= 0.32, `sim=${dup.topSimilarity}`);
  assert.notEqual(dup.verdict, "likely-unique");
});
t("duplicate agent rates unrelated report as unique-ish", () => {
  const other = intakeAgent("Title: Race condition in coupon redemption\nSteps:\n1. Send two parallel requests\n2. Coupon applies twice\nImpact: Discount applied twice per coupon.");
  const dup = duplicateAgent(other);
  assert.ok(dup.topSimilarity < 0.32, `sim=${dup.topSimilarity}`);
});
t("tokenize drops stopwords and punctuation", () => {
  assert.deepEqual(tokenize("The user, and the admin!"), ["admin"]);
});

// Severity (CVSS reference values)
t("cvss: network/no-priv/no-ui full impact = 9.8", () => {
  assert.equal(cvssBaseScore({ AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "H", I: "H", A: "H" }), 9.8);
});
t("cvss: no impact = 0", () => {
  assert.equal(cvssBaseScore({ AV: "N", AC: "L", PR: "N", UI: "N", S: "U", C: "N", I: "N", A: "N" }), 0);
});
t("severity: IDOR lands in medium/high band with vector string", () => {
  const sev = severityAgent(valid, SCENARIOS.valid.text);
  assert.ok(sev.score >= 4 && sev.score <= 8.5, `score=${sev.score}`);
  assert.match(sev.vectorString, /^CVSS:3\.1\//);
  assert.equal(band(sev.score), sev.band);
});
t("severity: unauthenticated keyword drops PR to none", () => {
  const r = intakeAgent("Title: IDOR unauthenticated\nSteps:\n1. Open /api/receipts/1 without logging in\n2. See other customer data\nImpact: anyone can read receipts");
  const sev = severityAgent(r, "unauthenticated, anyone");
  assert.equal(sev.vector.PR, "N");
});

// Verifier gate
t("gate passes a complete report", () => {
  const dup = duplicateAgent(valid);
  const sev = severityAgent(valid, SCENARIOS.valid.text);
  const v = verifierAgent(valid, dup, sev, SCENARIOS.valid.text);
  assert.notEqual(v.gate, "BLOCK", JSON.stringify(v.checks));
});
t("gate blocks the weak hype report", () => {
  const weak = intakeAgent(SCENARIOS.weak.text);
  const v = verifierAgent(weak, duplicateAgent(weak), severityAgent(weak, SCENARIOS.weak.text), SCENARIOS.weak.text);
  assert.equal(v.gate, "BLOCK");
  assert.ok(v.hardFails >= 2);
});

// Orchestrator end-to-end
await ta("orchestrator runs 5 agents + 2 memory steps with trace + draft", async () => {
  const state = await runSwarm(SCENARIOS.valid.text);
  assert.equal(state.trace.filter((e) => e.phase === "done").length, 7);
  assert.match(state.draft.markdown, /Steps to reproduce/);
  assert.match(state.draft.markdown, /CVSS:3\.1/);
});
await ta("orchestrator fallback survives garbage input", async () => {
  const state = await runSwarm("bug");
  assert.equal(state.verifier.gate, "BLOCK");
  assert.ok(state.draft.markdown.length > 50);
});

// Shared memory layer (ContextCon)
const { LocalMemory, MekoMemory, SharedMemory, parseMcpResponse, normalizeSearchResults } =
  await import("../js/memory/shared-memory.js");
const { CORPUS } = await import("../js/corpus.js");

await ta("local memory recalls seeded prior report by similarity", async () => {
  const m = new LocalMemory({ seed: CORPUS.map((c) => ({ id: c.id, text: `${c.title}. ${c.text}` })) });
  const hits = await m.search("invoice download other customers enumerate ids ownership", 3);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].id, "RPT-1042");
});
await ta("local memory add then search finds decision trace", async () => {
  const m = new LocalMemory();
  await m.add({ kind: "decision-trace", text: "Triage decision gate BLOCK duplicate XSS profile display name" });
  const hits = await m.search("duplicate XSS profile", 3);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "decision-trace");
});
await ta("meko client sends MCP tools/call with auth + datapack", async () => {
  let seen = null;
  const fetchFn = async (url, opts) => {
    seen = { url, opts, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, text: async () => JSON.stringify({
      jsonrpc: "2.0", id: seen.body.id,
      result: { structuredContent: { results: { memory: [
        { id: "m1", text: "prior IDOR decision", score: 0.9 }] } } },
    }) };
  };
  const meko = new MekoMemory({ apiKey: "test-key", datapackId: "dp-1", fetchFn });
  const hits = await meko.search("idor invoice", 5);
  assert.equal(seen.body.method, "tools/call");
  assert.equal(seen.body.params.name, "context_search");
  assert.equal(seen.body.params.arguments.datapack_id, "dp-1");
  assert.equal(seen.opts.headers.Authorization, "Bearer test-key");
  assert.equal(hits[0].id, "m1");
});
await ta("meko memory_add posts decision trace text", async () => {
  let body = null;
  const fetchFn = async (url, opts) => {
    body = JSON.parse(opts.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({
      jsonrpc: "2.0", id: body.id, result: { structuredContent: { id: "mem-9" } } }) };
  };
  const meko = new MekoMemory({ apiKey: "k", fetchFn });
  const r = await meko.add({ kind: "decision-trace", text: "gate PASS" });
  assert.equal(body.params.name, "memory_add");
  assert.match(body.params.arguments.text, /decision-trace/);
  assert.equal(r.id, "mem-9");
});
t("parseMcpResponse handles SSE framing + tool errors", () => {
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"ok":true}}}\n\n';
  assert.deepEqual(parseMcpResponse(sse), { ok: true });
  assert.throws(() => parseMcpResponse(JSON.stringify(
    { jsonrpc: "2.0", id: 1, error: { message: "bad datapack" } })), /bad datapack/);
});
t("normalizeSearchResults merges buckets sorted by score", () => {
  const rows = normalizeSearchResults({ results: {
    memory: [{ id: "a", text: "x", score: 0.4 }],
    knowledge_base: [{ id: "b", text: "y", score: 0.8 }],
    conversation: { hits: [{ id: "c", text: "z", score: 0.6 }] } } });
  assert.deepEqual(rows.map((r) => r.id), ["b", "c", "a"]);
});
await ta("shared memory falls back to local honestly on meko failure", async () => {
  const failing = { backend: "meko",
    search: async () => { throw new Error("HTTP 503"); },
    add: async () => { throw new Error("HTTP 503"); } };
  const local = new LocalMemory({ seed: [{ id: "s1", text: "invoice idor ownership check" }] });
  const shared = new SharedMemory({ meko: failing, local });
  const hits = await shared.search("invoice idor", 3);
  assert.equal(hits[0].id, "s1");
  assert.match(shared.servedBy, /fallback/);
  assert.match(shared.lastError, /503/);
});
await ta("orchestrator recalls then remembers across two runs (never twice)", async () => {
  const local = new LocalMemory({ seed: CORPUS.map((c) => ({ id: c.id, text: `${c.title}. ${c.text}` })) });
  const shared = new SharedMemory({ local });
  const first = await runSwarm(SCENARIOS.valid.text, {}, () => {}, 0, shared);
  assert.ok(first.memory.recalled.length >= 1);
  assert.ok(first.memory.saved.id);
  const second = await runSwarm(SCENARIOS.valid.text, {}, () => {}, 0, shared);
  assert.ok(second.memory.recalled.some((h) => h.kind === "decision-trace"),
    "second run must recall the first run's decision trace");
});

// Meko browser-origin fix: relay proxy + initialize handshake + honest error
const { handleRequest } = await import("../proxy/meko-proxy-worker.js");
const proxyReq = (body, headers = {}) => new Request("https://relay.example/mcp", {
  method: "POST",
  headers: { Origin: "https://akbar9696.github.io",
    Authorization: "Bearer test-key", "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});
await ta("proxy relays tools/call, strips Origin, forwards key per-request", async () => {
  let seen = null;
  const fetchFn = async (url, opts) => {
    seen = { url, opts };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
      { status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" } });
  };
  const res = await handleRequest(proxyReq(
    { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "context_search", arguments: { query: "idor" } } }), fetchFn);
  assert.equal(res.status, 200);
  assert.equal(seen.url, "https://mcp.mekodata.ai/mcp");
  assert.equal(seen.opts.headers.Authorization, "Bearer test-key");
  assert.equal(seen.opts.headers.Origin, undefined);
  assert.match(seen.opts.headers["User-Agent"], /triageswarm/);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://akbar9696.github.io");
  assert.equal(res.headers.get("Mcp-Session-Id"), "sess-1");
});
await ta("proxy preflight + allowlist guards (origin, tool, method, auth)", async () => {
  const fetchFn = async () => { throw new Error("must not be called"); };
  const pre = await handleRequest(new Request("https://relay.example/mcp", {
    method: "OPTIONS", headers: { Origin: "https://akbar9696.github.io" } }), fetchFn);
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("Access-Control-Allow-Headers"), /authorization/);
  const badOrigin = await handleRequest(new Request("https://relay.example/mcp", {
    method: "POST", headers: { Origin: "https://evil.example", Authorization: "Bearer k" },
    body: "{}" }), fetchFn);
  assert.equal(badOrigin.status, 403);
  const badTool = await handleRequest(proxyReq(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_delete_all" } }), fetchFn);
  assert.equal(badTool.status, 403);
  const noAuth = await handleRequest(new Request("https://relay.example/mcp", {
    method: "POST", headers: { Origin: "https://akbar9696.github.io" }, body: "{}" }), fetchFn);
  assert.equal(noAuth.status, 401);
});
await ta("meko client initializes session then calls tool with session id", async () => {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ body, headers: opts.headers });
    if (body.method === "initialize") {
      return { ok: true, status: 200,
        headers: { get: (n) => (n === "Mcp-Session-Id" ? "sess-42" : null) },
        text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id,
          result: { protocolVersion: "2025-03-26" } }) };
    }
    if (body.method === "notifications/initialized") {
      return { ok: true, status: 202, headers: { get: () => null }, text: async () => "" };
    }
    return { ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id,
        result: { structuredContent: { results: { memory: [] } } } }) };
  };
  const meko = new MekoMemory({ apiKey: "k", endpoint: "https://relay.example/mcp", fetchFn });
  await meko.search("idor", 3);
  assert.deepEqual(calls.map((c) => c.body.method),
    ["initialize", "notifications/initialized", "tools/call"]);
  assert.equal(calls[2].headers["Mcp-Session-Id"], "sess-42");
});
await ta("meko client explains browser-origin failure instead of bare fetch error", async () => {
  const meko = new MekoMemory({ apiKey: "k",
    fetchFn: async () => { throw new TypeError("Failed to fetch"); } });
  await assert.rejects(() => meko.search("idor", 3), /origin not allowed.*relay/s);
});

await ta("meko client sanitizes pasted key (Bearer prefix + whitespace)", async () => {
  let seenAuth = null;
  const fetchFn = async (url, opts) => {
    seenAuth = opts.headers.Authorization;
    const body = JSON.parse(opts.body);
    return { ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id,
        result: { structuredContent: { results: { memory: [] } } } }) };
  };
  const meko = new MekoMemory({ apiKey: "  Bearer mko_tkn_abc\n123 ", fetchFn });
  await meko.search("idor", 3);
  assert.equal(seenAuth, "Bearer mko_tkn_abc123");
});
await ta("meko client surfaces 401 invalid_token instead of masking it", async () => {
  const fetchFn = async () => ({ ok: false, status: 401,
    headers: { get: () => null },
    text: async () => JSON.stringify({ error: "invalid_token" }) });
  const meko = new MekoMemory({ apiKey: "mko_tkn_dummy", fetchFn });
  await assert.rejects(() => meko.datapacks(), /HTTP 401.*invalid_token/s);
});

// Per-tool argument schemas (docs.mekodata.ai/reference/mcp-server/):
// datapack_list rejects agent_id; memory/context tools accept identity args.
const { classifyMekoError } = await import("../js/memory/shared-memory.js");
const captureToolCall = () => {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    return { ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id,
        result: { structuredContent: { results: { memory: [] }, memories: [], id: "m1" } } }) };
  };
  return { calls, fetchFn,
    toolArgs: () => calls.find((c) => c.method === "tools/call").params.arguments };
};
await ta("datapack_list sends no agent_id (official schema)", async () => {
  const cap = captureToolCall();
  const meko = new MekoMemory({ apiKey: "k", datapackId: "dp-1", fetchFn: cap.fetchFn });
  await meko.datapacks();
  const args = cap.toolArgs();
  assert.equal("agent_id" in args, false, JSON.stringify(args));
  assert.ok(args.conversation_id);
  assert.equal(args.datapack_id, "dp-1");
});
await ta("context_search/memory_add/memory_get_all keep identity args", async () => {
  for (const run of [
    (m) => m.search("idor", 5),
    (m) => m.add({ kind: "decision-trace", text: "gate PASS" }),
    (m) => m.list(20),
  ]) {
    const cap = captureToolCall();
    const meko = new MekoMemory({ apiKey: "k", datapackId: "dp-1", fetchFn: cap.fetchFn });
    await run(meko);
    const args = cap.toolArgs();
    assert.equal(args.agent_id, "triageswarm", JSON.stringify(args));
    assert.ok(args.conversation_id);
    assert.equal(args.datapack_id, "dp-1");
  }
});
t("classifyMekoError separates auth rejection from validation errors", () => {
  assert.equal(classifyMekoError(new Error(
    'Meko MCP tools/call HTTP 401: {"error":"invalid_token"}')), "auth");
  assert.equal(classifyMekoError(new Error(
    "Meko MCP tools/call: 1 validation error for call[datapack_list] " +
    "agent_id Unexpected keyword argument")), "validation");
  assert.equal(classifyMekoError(new Error("Meko unreachable from browser")), "other");
});

console.log(`\n${passed} tests passed`);
