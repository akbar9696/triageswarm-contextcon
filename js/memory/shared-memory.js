// Shared memory layer for TriageSwarm (ContextCon adaptation).
//
// One interface, two backends:
//   1. MekoMemory  — talks to a Meko datapack over its MCP endpoint
//      (JSON-RPC tools/call: context_search, memory_add, datapack_list).
//      This is the production path: every agent reads/writes the same
//      governed datapack, so one agent's triage decision becomes every
//      later agent's starting context ("never solve it twice").
//   2. LocalMemory — deterministic in-browser fallback with the same
//      interface (token-overlap cosine search over stored memories).
//      Used when no Meko key is configured, so judges can run the full
//      demo with zero setup. The UI always labels which backend served
//      a run; local results are never presented as Meko results.
//
// Interface (all async):
//   backend            -> "meko" | "local"
//   search(query, limit) -> [{ id, text, score, kind, source }]
//   add({ kind, text, meta }) -> { id, backend }
//   list(limit)        -> [{ id, kind, text, at }]

const STOP = new Set("the a an and or of to in on for with without is are was were be by at from as it its this that any all can".split(" "));
export function tokenize(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
}

function cosine(aTokens, bTokens) {
  const freq = (ts) => { const m = new Map(); for (const t of ts) m.set(t, (m.get(t) || 0) + 1); return m; };
  const A = freq(aTokens), B = freq(bTokens);
  let dot = 0, na = 0, nb = 0;
  for (const v of A.values()) na += v * v;
  for (const v of B.values()) nb += v * v;
  for (const [t, v] of A) if (B.has(t)) dot += v * B.get(t);
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

let seq = 0;
const newId = (p) => `${p}-${Date.now().toString(36)}-${(++seq).toString(36)}`;

export class LocalMemory {
  constructor({ storage = null, storageKey = "triageswarm-memory", seed = [] } = {}) {
    this.backend = "local";
    this.storage = storage;
    this.storageKey = storageKey;
    this.items = [];
    if (storage) {
      try { this.items = JSON.parse(storage.getItem(storageKey) || "[]"); } catch { this.items = []; }
    }
    for (const s of seed) {
      if (!this.items.some((i) => i.id === s.id)) {
        this.items.push({ id: s.id, kind: s.kind || "prior-report", text: s.text, meta: s.meta || {}, at: s.at || null });
      }
    }
  }
  persist() {
    if (this.storage) {
      try { this.storage.setItem(this.storageKey, JSON.stringify(this.items.slice(-200))); } catch { /* quota: keep in-memory */ }
    }
  }
  async add({ kind = "memory", text, meta = {} }) {
    const item = { id: newId("mem"), kind, text: String(text), meta, at: new Date().toISOString() };
    this.items.push(item);
    this.persist();
    return { id: item.id, backend: this.backend };
  }
  async search(query, limit = 5) {
    const q = tokenize(query);
    return this.items
      .map((i) => ({ id: i.id, text: i.text, kind: i.kind, source: "local", score: cosine(q, tokenize(i.text)) }))
      .filter((r) => r.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
  async list(limit = 20) {
    return this.items.slice(-limit).reverse()
      .map((i) => ({ id: i.id, kind: i.kind, text: i.text, at: i.at }));
  }
}

// --- Meko MCP client -------------------------------------------------------
// Streamable-HTTP MCP: POST JSON-RPC 2.0 to the endpoint, Accept both
// application/json and text/event-stream, parse either shape.
//
// Verified live 2026-12-26: https://mcp.mekodata.ai/mcp answers any request
// carrying a browser Origin header with 403 "Forbidden: origin not allowed"
// and no CORS headers (standard MCP DNS-rebinding protection; MCP clients
// are expected to be non-browser agents). A browser demo must therefore go
// through the relay in proxy/meko-proxy-worker.js, which strips Origin and
// forwards the caller's key per-request. Point `endpoint` at that relay
// (https://<worker>.workers.dev/mcp). Direct browser calls fail honestly
// and the UI says why.
export const MEKO_DIRECT_ENDPOINT = "https://mcp.mekodata.ai/mcp";
// Meko keys are bare mko_tkn_… tokens sent as "Authorization: Bearer <key>".
// Users often paste the whole header or pick up stray whitespace/newlines
// from the portal dialog; normalize instead of sending a doomed token.
export function sanitizeApiKey(raw) {
  return String(raw || "").trim().replace(/^Bearer\s+/i, "").replace(/\s+/g, "");
}
// Distinguish a genuinely rejected key (401/403 invalid_token) from a
// request-shape/validation error, where auth already passed and telling
// the user to regenerate their key would be wrong.
export function classifyMekoError(err) {
  const msg = String(err?.message || err || "");
  if (/HTTP 40[13]\b|invalid_token|unauthorized|forbidden/i.test(msg)) return "auth";
  if (/validation error|unexpected keyword|unexpected argument/i.test(msg)) return "validation";
  return "other";
}
export class MekoMemory {
  constructor({ endpoint = MEKO_DIRECT_ENDPOINT, apiKey, datapackId = null,
                agentId = "triageswarm", fetchFn = null } = {}) {
    if (!sanitizeApiKey(apiKey)) throw new Error("MekoMemory requires an API key");
    this.backend = "meko";
    this.endpoint = endpoint;
    this.apiKey = sanitizeApiKey(apiKey);
    this.datapackId = datapackId;
    this.agentId = agentId;
    this.fetchFn = fetchFn || ((...a) => fetch(...a));
    this.conversationId = newId("conv").replace(/-/g, "").padEnd(32, "0").slice(0, 32);
    this.rpcId = 0;
    this.sessionId = null;
    this.initialized = false;
  }
  async rpc(method, params, { notification = false } = {}) {
    const payload = { jsonrpc: "2.0", method, params };
    if (!notification) payload.id = ++this.rpcId;
    let res;
    try {
      res = await this.fetchFn(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/event-stream",
          "Authorization": `Bearer ${this.apiKey}`,
          ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      // Browser fetch rejects with TypeError "Failed to fetch" when the
      // preflight/response has no CORS headers — exactly what Meko's origin
      // policy produces for direct browser calls.
      throw new Error(
        `Meko unreachable from browser (${err.message}). Meko MCP rejects ` +
        `browser Origin headers (403 origin not allowed, no CORS); route ` +
        `through the relay in proxy/ and set its URL as the endpoint.`);
    }
    const session = res.headers?.get?.("Mcp-Session-Id");
    if (session) this.sessionId = session;
    if (notification) return null;
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      throw new Error(`Meko MCP ${method} HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    return parseMcpResponse(await res.text(), method);
  }
  async ensureInitialized() {
    if (this.initialized) return;
    this.initialized = true; // one attempt; stateless servers skip the rest
    try {
      await this.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "triageswarm", version: "1.1.0" },
      });
      await this.rpc("notifications/initialized", {}, { notification: true });
    } catch (err) {
      // A network/CORS failure here will fail tools/call too — surface it.
      if (/unreachable from browser/.test(err.message)) throw err;
      // Auth failures will fail tools/call identically; surface them now
      // instead of masking a bad/revoked key behind a stateless retry.
      if (/HTTP 40[13]\b/.test(err.message)) throw err;
      // Otherwise the server may be stateless; proceed to tools/call.
    }
  }
  async callTool(name, args = {}) {
    await this.ensureInitialized();
    return this.rpc("tools/call", { name, arguments: this.toolArguments(name, args) });
  }
  // Per-tool argument allowlists from the official Meko MCP reference
  // (docs.mekodata.ai/reference/mcp-server/, verified 2026-12-26).
  // Meko validates strictly: an unexpected argument is a hard error.
  // Notably datapack_list takes conversation_id/query/limit/datapack_id
  // and rejects agent_id, while the memory/context tools accept
  // agent_id + conversation_id + datapack_id for trace attribution.
  toolArguments(name, args = {}) {
    const identity = {
      agent_id: this.agentId,
      conversation_id: this.conversationId,
      ...(this.datapackId ? { datapack_id: this.datapackId } : {}),
    };
    const allowed = {
      context_search: ["query", "conversation_id", "agent_id", "datapack_id", "limit", "force_source"],
      memory_add: ["text", "conversation_id", "agent_id", "run_id", "metadata", "messages", "datapack_id"],
      memory_search: ["query", "conversation_id", "agent_id", "limit", "datapack_id", "run_id"],
      memory_get_all: ["conversation_id", "agent_id", "datapack_id", "promoted", "page", "page_size"],
      datapack_list: ["conversation_id", "query", "limit", "datapack_id"],
    }[name];
    const merged = { ...identity, ...args };
    if (!allowed) return merged;
    return Object.fromEntries(Object.entries(merged).filter(([k]) => allowed.includes(k)));
  }
  async search(query, limit = 5) {
    const out = await this.callTool("context_search", { query, limit });
    return normalizeSearchResults(out).slice(0, limit);
  }
  async add({ kind = "memory", text }) {
    const out = await this.callTool("memory_add", { text: `[${kind}] ${text}` });
    const id = out?.id || out?.memory_id || newId("meko");
    return { id, backend: this.backend };
  }
  async list(limit = 20) {
    const out = await this.callTool("memory_get_all", { page_size: limit });
    const rows = out?.memories || out?.results || out?.items || [];
    return rows.map((r) => ({ id: r.id || newId("meko"), kind: "memory",
      text: r.text || r.content || r.memory || "", at: r.created_at || null }));
  }
  async datapacks() {
    return this.callTool("datapack_list", {});
  }
}

export function parseMcpResponse(raw, toolName = "tool") {
  let msg = null;
  const trimmed = String(raw || "").trim();
  if (trimmed.startsWith("{")) {
    msg = JSON.parse(trimmed);
  } else {
    // SSE framing: take the last data: line that parses as JSON-RPC.
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        try { msg = JSON.parse(line.slice(5).trim()); } catch { /* keep scanning */ }
      }
    }
  }
  if (!msg) throw new Error(`Meko MCP ${toolName}: unparseable response`);
  if (msg.error) throw new Error(`Meko MCP ${toolName}: ${msg.error.message || JSON.stringify(msg.error)}`);
  const result = msg.result ?? msg;
  if (result?.isError) {
    const t = result.content?.map((c) => c.text).join(" ") || "tool error";
    throw new Error(`Meko MCP ${toolName}: ${t}`);
  }
  // MCP tools commonly return structuredContent and/or text content blocks.
  if (result?.structuredContent) return result.structuredContent;
  const texts = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text);
  for (const t of texts) { try { return JSON.parse(t); } catch { /* plain text */ } }
  return texts.length ? { text: texts.join("\n") } : result;
}

export function normalizeSearchResults(out) {
  const buckets = out?.results || out || {};
  const rows = [];
  const push = (arr, source) => {
    for (const r of arr || []) {
      rows.push({
        id: r.id || r.memory_id || newId("hit"),
        text: r.text || r.content || r.memory || r.snippet || "",
        score: typeof r.score === "number" ? r.score : 0,
        kind: r.kind || source,
        source,
      });
    }
  };
  if (Array.isArray(buckets)) push(buckets, "meko");
  else {
    push(buckets.memory, "memory");
    push(buckets.knowledge_base, "knowledge_base");
    push(buckets.conversation?.hits || buckets.conversation, "conversation");
  }
  return rows.filter((r) => r.text).sort((a, b) => b.score - a.score);
}

// Facade: prefer Meko when configured; on any Meko failure fall back to
// local for that call and record the degradation honestly in `lastError`.
export class SharedMemory {
  constructor({ meko = null, local }) {
    this.meko = meko;
    this.local = local;
    this.lastError = null;
    this.servedBy = meko ? "meko" : "local";
  }
  get backend() { return this.meko ? "meko" : "local"; }
  async search(query, limit = 5) {
    if (this.meko) {
      try {
        const hits = await this.meko.search(query, limit);
        this.servedBy = "meko"; this.lastError = null;
        return hits;
      } catch (err) {
        this.lastError = err.message; this.servedBy = "local (Meko fallback)";
      }
    }
    return this.local.search(query, limit);
  }
  async add(entry) {
    // Always keep the local mirror so the demo history survives offline.
    const localResult = await this.local.add(entry);
    if (this.meko) {
      try {
        const r = await this.meko.add(entry);
        this.servedBy = "meko"; this.lastError = null;
        return { ...r, localId: localResult.id };
      } catch (err) {
        this.lastError = err.message; this.servedBy = "local (Meko fallback)";
      }
    }
    return localResult;
  }
  async list(limit = 20) { return this.local.list(limit); }
}
