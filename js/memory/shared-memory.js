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
export class MekoMemory {
  constructor({ endpoint = "https://mcp.mekodata.ai/mcp", apiKey, datapackId = null,
                agentId = "triageswarm", fetchFn = null } = {}) {
    if (!apiKey) throw new Error("MekoMemory requires an API key");
    this.backend = "meko";
    this.endpoint = endpoint;
    this.apiKey = apiKey;
    this.datapackId = datapackId;
    this.agentId = agentId;
    this.fetchFn = fetchFn || ((...a) => fetch(...a));
    this.conversationId = newId("conv").replace(/-/g, "").padEnd(32, "0").slice(0, 32);
    this.rpcId = 0;
  }
  async callTool(name, args = {}) {
    const payload = {
      jsonrpc: "2.0", id: ++this.rpcId, method: "tools/call",
      params: { name, arguments: {
        agent_id: this.agentId,
        conversation_id: this.conversationId,
        ...(this.datapackId ? { datapack_id: this.datapackId } : {}),
        ...args,
      } },
    };
    const res = await this.fetchFn(this.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`Meko MCP ${name} HTTP ${res.status}`);
    const raw = await res.text();
    return parseMcpResponse(raw, name);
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
