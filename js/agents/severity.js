// Severity Agent — CVSS v3.1-style base score from an inferred vector.
// The vector is inferred from vuln class + report keywords, and every
// inference is explained so a human triager can override it.

const CLASS_VECTOR = {
  IDOR:          { PR: "L", UI: "N", C: "H", I: "L", A: "N" },
  SQLi:          { PR: "N", UI: "N", C: "H", I: "H", A: "H" },
  XSS:           { PR: "L", UI: "R", C: "L", I: "L", A: "N" },
  SSRF:          { PR: "L", UI: "N", C: "H", I: "L", A: "N" },
  RCE:           { PR: "L", UI: "N", C: "H", I: "H", A: "H" },
  CSRF:          { PR: "N", UI: "R", C: "N", I: "H", A: "N" },
  AccessControl: { PR: "L", UI: "N", C: "H", I: "H", A: "N" },
  Auth:          { PR: "N", UI: "N", C: "H", I: "H", A: "N" },
  InfoDisclosure:{ PR: "N", UI: "N", C: "L", I: "N", A: "N" },
  Unknown:       { PR: "L", UI: "R", C: "L", I: "L", A: "N" },
};

const W = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  PR_U: { N: 0.85, L: 0.62, H: 0.27 },
  UI: { N: 0.85, R: 0.62 },
  CIA: { N: 0, L: 0.22, H: 0.56 },
};

export function cvssBaseScore(v) {
  const iss = 1 - (1 - W.CIA[v.C]) * (1 - W.CIA[v.I]) * (1 - W.CIA[v.A]);
  const impact = v.S === "U" ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
  const exploit = 8.22 * W.AV[v.AV] * W.AC[v.AC] * W.PR_U[v.PR] * W.UI[v.UI];
  if (impact <= 0) return 0;
  const raw = v.S === "U" ? Math.min(impact + exploit, 10) : Math.min(1.08 * (impact + exploit), 10);
  return Math.ceil(raw * 10) / 10;
}

export function band(score) {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return "none";
}

export function severityAgent(report, rawText = "") {
  const text = `${report.title} ${report.steps.join(" ")} ${report.impact} ${rawText}`.toLowerCase();
  const base = CLASS_VECTOR[report.vulnClass] || CLASS_VECTOR.Unknown;
  const vector = { AV: "N", AC: "L", S: "U", ...base };
  const reasons = [`Base vector for ${report.vulnClass}: network-reachable, low complexity.`];

  if (/\b(unauthenticated|no auth|without (logging|authentication)|anyone)\b/.test(text) && vector.PR !== "N") {
    vector.PR = "N"; reasons.push("Report says unauthenticated, so privileges required = none.");
  }
  if (/\b(admin|administrator)\b/.test(text) && /requires? (an )?admin|admin account/.test(text)) {
    vector.PR = "H"; reasons.push("Exploit requires an admin account, so privileges required = high.");
  }
  if (/\b(victim (clicks|visits|opens)|user interaction|crafted link)\b/.test(text) && vector.UI === "N") {
    vector.UI = "R"; reasons.push("Victim interaction is required.");
  }
  if (/\b(account takeover|password (reset|change)|full (database|user) (export|dump)|credentials)\b/.test(text)) {
    if (vector.C !== "H") { vector.C = "H"; reasons.push("Impact reaches credentials/account takeover, confidentiality = high."); }
    if (vector.I === "N") { vector.I = "H"; reasons.push("Attacker can modify account state, integrity = high."); }
  }
  if (/\b(enumerat|all (users|customers|invoices|orders)|mass)\b/.test(text)) {
    reasons.push("Mass enumeration is possible, which raises real-world priority even when the base score is unchanged.");
  }

  const score = cvssBaseScore(vector);
  const vectorString = `CVSS:3.1/AV:${vector.AV}/AC:${vector.AC}/PR:${vector.PR}/UI:${vector.UI}/S:${vector.S}/C:${vector.C}/I:${vector.I}/A:${vector.A}`;
  return { score, band: band(score), vector, vectorString, reasons };
}
