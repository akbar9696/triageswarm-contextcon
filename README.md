# TriageSwarm × Meko — Shared-Memory Bug Bounty Agent Swarm

**ContextCon: Remember Everything** (YugabyteDB × HackerEarth) entry —
theme **02 "Never Solve It Twice"** + **07 "Best Auditability"**.

Five cooperating agents triage a bug bounty report. What makes this build
different from a stateless pipeline: the swarm **remembers**. Before solving,
a Memory Agent searches shared memory for prior reports and past triage
decisions; after deciding, it writes the full decision trace back. The next
agent — next run, next session, next teammate — starts from everything the
swarm already learned instead of from zero.

## Live demo

- Demo: https://akbar9696.github.io/triageswarm-contextcon/
  (deep links: `?demo=valid` · `?demo=duplicate` · `?demo=weak`)
- Click **Valid IDOR** twice: the second run recalls the first run's
  decision trace from shared memory. That is "never solve it twice" in one
  click.

## How shared memory works (Meko)

```
report ─▶ Memory Agent · recall ──context_search──▶ Meko datapack
              │  prior reports + past decision traces
              ▼
        Intake ─▶ Duplicate ─▶ Severity ─▶ Verifier ─▶ Reporter
              (TF-IDF)   (CVSS v3.1)  (guardrail gate) (markdown)
              │
              ▼
        Memory Agent · remember ──memory_add──▶ Meko datapack
              decision trace: gate, severity, duplicate verdict,
              every agent's decision, in one auditable record
```

- **Backend 1 — Meko (production path).** `js/memory/shared-memory.js`
  speaks MCP (JSON-RPC `initialize` + `tools/call`) to the Meko endpoint:
  `context_search` before solving, `memory_add` for the decision trace,
  `memory_get_all` / `datapack_list` for inspection. Paste a Meko API key
  (and optional datapack ID) in the UI; it is stored only in your browser's
  localStorage. Every agent shares one datapack, so memory survives
  sessions and crosses tools.
  - **Browser-origin relay (verified live 2026-12-26).** Meko Cloud MCP
    answers any request carrying a browser `Origin` header with
    `403 "Forbidden: origin not allowed"` and no CORS headers — standard
    MCP DNS-rebinding protection, since MCP clients are expected to be
    non-browser agents. Direct browser calls therefore fail with
    "Failed to fetch". The fix is `proxy/meko-proxy-worker.js`, a thin
    Cloudflare Worker relay (free tier): it allows CORS only for this
    demo's origin, strips `Origin`/cookies, forwards your key per-request
    (never stored or logged), and relays only `initialize` / `ping` /
    allowlisted `tools/call` names, so it is not an open proxy. Deploy it
    with `cd proxy && npx wrangler deploy`, then paste the resulting
    `https://<worker>.workers.dev/mcp` URL into the UI's relay-endpoint
    field. Trade-off: one extra hop and a relay you control, in exchange
    for a browser demo that can use a real datapack; judges who prefer a
    native MCP client can skip the relay entirely with
    `mcp-config.example.json`.
- **Backend 2 — local fallback (zero-setup demo).** Same interface,
  deterministic token-overlap cosine search over seeded prior reports plus
  every decision trace written this browser. The UI always labels which
  backend served a run (`Served by: local` vs `meko`), and a Meko failure
  degrades to local with the error shown — local results are never
  presented as Meko results.

## The five agents

1. **Intake** — parses free-form text into structured state (title, target,
   vulnerability class, steps, impact, evidence signals, what's missing),
   with a fallback re-parse for sparse input.
2. **Duplicate** — TF-IDF cosine similarity against prior reports, verdict
   likely-unique / possible-duplicate / likely-duplicate with matches named.
3. **Severity** — infers a CVSS v3.1 vector from class + evidence keywords,
   computes the base score, explains every vector choice.
4. **Verifier** — guardrail gate PASS / WARN / BLOCK: reproducible steps,
   evidence, impact, duplicate risk, hype language, severity overclaiming,
   each failure with its exact fix.
5. **Reporter** — submittable markdown draft with CVSS vector, duplicate
   analysis, and triage notes.

Every run emits a trace log (agent, decision, duration) — the auditability
story — and that same trace is what gets written to shared memory.

## Run it

Static site, no build step:

```sh
python3 -m http.server 8000   # then open http://127.0.0.1:8000/?demo=valid
node tests/run-tests.mjs      # 25 unit tests, no dependencies
```

To use real Meko memory: create a free Meko account, create a datapack,
generate an API key, deploy the relay (`cd proxy && npx wrangler deploy`),
paste key + datapack ID + relay endpoint into the Shared Memory panel,
click **Connect Meko datapack**, run a scenario twice. The second run
should report `Served by: meko` and recall the first run's decision trace.

## Tests

25 Node unit tests (`tests/run-tests.mjs`): intake parsing, TF-IDF
duplicate detection, CVSS reference values (9.8 / 0), guardrail gate,
full pipeline, local memory recall, Meko MCP client request shape
(auth header, datapack routing, `context_search` / `memory_add`), SSE
response parsing, bucket normalization, honest fallback on Meko failure,
and recall-then-remember across two runs.

## Honest limitations

- The seeded corpus is 12 synthetic prior reports; local similarity is
  lexical, not semantic. On Meko, retrieval is Meko's hybrid
  semantic + keyword + entity search.
- CVSS vectors are inferred starting points for a human triager, with
  reasons shown so they can be overridden.
- The Meko client and relay are verified against the documented MCP tool
  contract with mocked transport in tests, and the browser-origin root
  cause was verified live against the real endpoint (403 with `Origin`,
  401 auth challenge without). Final served-by-Meko verification requires
  the entrant's own free Meko account key through the deployed relay
  (key never committed to this repo).
- No fabricated metrics anywhere. It assists triage — a human still decides.

## Disclosure

Vanilla JavaScript ES modules, hand-written HTML/CSS, no runtime
dependencies. TriageSwarm's five-agent core was first built by the author
for an earlier hackathon in Dec 2026; the shared-memory layer (Meko MCP
client, local fallback, recall/remember pipeline steps, memory UI, and its
tests) is new work built for ContextCon. MIT licensed.
