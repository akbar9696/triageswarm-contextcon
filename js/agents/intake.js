// Intake Agent — turns a free-form bug report into structured state.
// Pure function, no network, deterministic. Used by browser UI and Node tests.

const CLASS_PATTERNS = [
  ["IDOR", /\b(idor|insecure direct object|broken object level|bola|ownership check|other (user|customer|account)s?'? (data|invoice|order|record))/i],
  ["SQLi", /\b(sql injection|sqli|union select|order by clause|boolean-based)/i],
  ["XSS", /\b(xss|cross[- ]site scripting|script payload|reflected|stored xss)/i],
  ["SSRF", /\b(ssrf|server[- ]side request|metadata endpoint|169\.254)/i],
  ["RCE", /\b(rce|remote code execution|web ?shell|command injection|code execution)/i],
  ["CSRF", /\b(csrf|cross[- ]site request forgery)/i],
  ["AccessControl", /\b(broken access control|privilege escalation|admin (endpoint|export|panel)|role check|unauthorized access)/i],
  ["Auth", /\b(password reset|reset token|credential stuffing|rate limit|login (endpoint|attempts|rate)|session fixation|otp|2fa bypass|auth bypass)/i],
  ["InfoDisclosure", /\b(info(rmation)? disclosure|stack trace|verbose error|leaks?|exposed)/i],
];

function section(text, names) {
  const re = new RegExp(`(?:^|\\n)\\s*(?:${names})\\s*:\\s*([\\s\\S]*?)(?=\\n\\s*[A-Z][A-Za-z ]{2,30}:|$)`, "i");
  const m = text.match(re);
  return m ? m[1].trim() : "";
}

export function intakeAgent(raw, hints = {}) {
  const text = String(raw || "").trim();
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let title = section(text, "title|summary").split("\n")[0] || "";
  if (!title && lines.length) title = lines[0].replace(/^#+\s*/, "").slice(0, 140);

  const urlMatch = text.match(/https?:\/\/[^\s)>\]]+/i);
  const pathMatch = text.match(/\b(?:GET|POST|PUT|DELETE|PATCH)\s+(\/[^\s]*)/i) || text.match(/(\/api\/[^\s,)]+)/i);
  const target = hints.target || (urlMatch ? urlMatch[0] : "") || (pathMatch ? pathMatch[1] : "");

  let vulnClass = "Unknown";
  for (const [name, re] of CLASS_PATTERNS) {
    if (re.test(text)) { vulnClass = name; break; }
  }

  const stepsBlock = section(text, "steps to reproduce|steps|reproduction|poc|proof of concept");
  let steps = (stepsBlock || text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d+[.)]\s+/.test(l) || /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^\d+[.)]\s+|^[-*]\s+/, ""));

  const impact = section(text, "impact|business impact|risk");
  const expected = section(text, "expected(?: result| behavior)?");
  const actual = section(text, "actual(?: result| behavior)?");

  const evidence = [];
  for (const m of text.matchAll(/https?:\/\/[^\s)>\]]+/gi)) evidence.push(m[0]);
  if (/```/.test(text)) evidence.push("code-block");
  if (/\b(curl|http\/1\.[01]|status[: ]?200|response[: ])/i.test(text)) evidence.push("http-transcript");
  if (/\b(screenshot|video|recording|attached)\b/i.test(text)) evidence.push("attachment-mentioned");

  const claimMatch = text.match(/\b(critical|high|medium|low)\s*(severity)?\b/i);
  const claimedSeverity = claimMatch ? claimMatch[1].toLowerCase() : null;

  const missing = [];
  if (!title) missing.push("title");
  if (!target) missing.push("target");
  if (vulnClass === "Unknown") missing.push("vulnClass");
  if (steps.length < 2) missing.push("steps>=2");
  if (!impact) missing.push("impact");
  if (!evidence.length) missing.push("evidence");

  return {
    title, target, vulnClass, steps, impact, expected, actual,
    evidence: [...new Set(evidence)], claimedSeverity,
    wordCount: text.split(/\s+/).filter(Boolean).length,
    missing,
    completeness: Math.round(100 * (6 - missing.length) / 6),
  };
}
