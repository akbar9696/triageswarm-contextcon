// TriageSwarm Meko CORS proxy (Cloudflare Worker, free tier).
//
// Why this exists: the Meko Cloud MCP endpoint (https://mcp.mekodata.ai/mcp)
// rejects every request that carries a browser Origin header with
// 403 "Forbidden: origin not allowed" and sends no CORS headers. That is
// standard MCP DNS-rebinding protection: MCP clients are expected to be
// non-browser agents. A static web demo therefore cannot call Meko directly
// from the browser ("Failed to fetch").
//
// This worker is a thin, honest relay:
//   browser demo --(CORS allowed for our origin)--> this worker
//                --(no Origin header)--> https://mcp.mekodata.ai/mcp
//
// Security properties:
// - The caller's Meko API key is forwarded per-request in the Authorization
//   header only. It is never stored, logged, or cached by this worker.
// - Only POST /mcp is relayed, only for the demo origin allowlist, and only
//   for JSON-RPC initialize / notifications/initialized / ping / tools/call
//   with an allowlisted tool name. It is not an open proxy.
// - Cookies and the browser Origin are stripped before forwarding.

const UPSTREAM = "https://mcp.mekodata.ai/mcp";
const ALLOWED_ORIGINS = new Set([
  "https://akbar9696.github.io",
  "http://127.0.0.1:8000",
  "http://localhost:8000",
]);
const ALLOWED_TOOLS = new Set([
  "context_search",
  "memory_add",
  "memory_search",
  "memory_get_all",
  "datapack_list",
]);
const ALLOWED_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/call",
]);
const MAX_BODY_BYTES = 256 * 1024;

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "authorization, content-type, accept, mcp-session-id, mcp-protocol-version",
    "Access-Control-Expose-Headers": "mcp-session-id, content-type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function jsonError(status, message, origin) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }),
    { status, headers: { "Content-Type": "application/json", ...corsHeaders(origin) } },
  );
}

export async function handleRequest(request, fetchFn = fetch) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin") || "";
  if (!ALLOWED_ORIGINS.has(origin)) {
    return new Response("Forbidden: origin not in demo allowlist", { status: 403 });
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST" || url.pathname !== "/mcp") {
    return jsonError(404, "Only POST /mcp is relayed", origin);
  }
  const auth = request.headers.get("Authorization") || "";
  if (!/^Bearer\s+\S+$/.test(auth)) {
    return jsonError(401, "Missing Bearer API key", origin);
  }
  const bodyText = await request.text();
  if (bodyText.length > MAX_BODY_BYTES) {
    return jsonError(413, "Request body too large", origin);
  }
  let rpc;
  try {
    rpc = JSON.parse(bodyText);
  } catch {
    return jsonError(400, "Body must be JSON-RPC", origin);
  }
  if (!ALLOWED_METHODS.has(rpc.method)) {
    return jsonError(403, `Method not relayed: ${rpc.method}`, origin);
  }
  if (rpc.method === "tools/call" && !ALLOWED_TOOLS.has(rpc.params?.name)) {
    return jsonError(403, `Tool not relayed: ${rpc.params?.name}`, origin);
  }

  const upstreamHeaders = {
    "Content-Type": "application/json",
    "Accept": request.headers.get("Accept") || "application/json, text/event-stream",
    "Authorization": auth,
    // Meko docs ask API-key clients to send a User-Agent. Browsers cannot set
    // it; the relay can. No Origin / Cookie headers are forwarded.
    "User-Agent": "triageswarm-meko-proxy/1.0",
  };
  const sessionId = request.headers.get("Mcp-Session-Id");
  if (sessionId) upstreamHeaders["Mcp-Session-Id"] = sessionId;
  const protocolVersion = request.headers.get("MCP-Protocol-Version");
  if (protocolVersion) upstreamHeaders["MCP-Protocol-Version"] = protocolVersion;

  let upstream;
  try {
    upstream = await fetchFn(UPSTREAM, {
      method: "POST",
      headers: upstreamHeaders,
      body: bodyText,
    });
  } catch (err) {
    return jsonError(502, `Upstream Meko unreachable: ${err.message}`, origin);
  }
  const headers = { ...corsHeaders(origin) };
  const contentType = upstream.headers.get("Content-Type");
  if (contentType) headers["Content-Type"] = contentType;
  const upstreamSession = upstream.headers.get("Mcp-Session-Id");
  if (upstreamSession) headers["Mcp-Session-Id"] = upstreamSession;
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  fetch(request) {
    return handleRequest(request);
  },
};
