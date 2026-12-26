// Verifier / Guardrail Agent — decides whether a report is safe to submit.
// Gate outcomes: PASS (submit), WARN (submit with fixes), BLOCK (do not submit).

export function verifierAgent(report, duplicate, severity, rawText = "") {
  const checks = [];
  const add = (name, ok, detail, hard = false) => checks.push({ name, ok, detail, hard });

  add("Reproducible steps", report.steps.length >= 2,
    report.steps.length >= 2 ? `${report.steps.length} steps parsed.` : "Fewer than 2 numbered steps. Triagers close reports they cannot reproduce.", true);
  add("Evidence attached", report.evidence.length > 0,
    report.evidence.length ? `Evidence signals: ${report.evidence.join(", ")}.` : "No URL, transcript, code block or attachment mentioned.", true);
  add("Impact stated", Boolean(report.impact),
    report.impact ? "Impact section present." : "No impact section. Say what an attacker gains, in one or two sentences.", true);
  add("Target identified", Boolean(report.target),
    report.target ? `Target: ${report.target}` : "No URL or endpoint found in the report.");
  add("Vuln class classified", report.vulnClass !== "Unknown",
    report.vulnClass !== "Unknown" ? `Classified as ${report.vulnClass}.` : "Could not classify. Name the vulnerability type explicitly.");
  add("Not a likely duplicate", duplicate.verdict !== "likely-duplicate",
    duplicate.verdict === "likely-duplicate"
      ? `Top match ${duplicate.matches[0].id} at ${(duplicate.topSimilarity * 100).toFixed(0)}% similarity. Check it before submitting.`
      : `Top corpus similarity ${(duplicate.topSimilarity * 100).toFixed(0)}%.`,
    duplicate.verdict === "likely-duplicate");

  const hype = /\b(critical!!+|very dangerous|hack(ed)? (the )?(whole|entire)|trust me|100% working)\b/i.test(rawText);
  add("No unsupported hype", !hype,
    hype ? "Strong claims without matching evidence read as noise to triagers. Tone it down and show proof." : "Tone is factual.");

  if (report.claimedSeverity) {
    const order = ["none", "low", "medium", "high", "critical"];
    const diff = Math.abs(order.indexOf(report.claimedSeverity) - order.indexOf(severity.band));
    add("Severity claim matches evidence", diff <= 1,
      diff <= 1 ? `Claimed ${report.claimedSeverity}, computed ${severity.band} (${severity.score}).`
        : `Claimed ${report.claimedSeverity} but evidence supports ${severity.band} (${severity.score}). Overclaiming hurts credibility.`);
  }

  const hardFails = checks.filter((c) => !c.ok && c.hard).length;
  const softFails = checks.filter((c) => !c.ok && !c.hard).length;
  const gate = hardFails > 0 ? "BLOCK" : softFails > 0 ? "WARN" : "PASS";
  const readiness = Math.round(100 * checks.filter((c) => c.ok).length / checks.length);
  return { gate, readiness, checks, hardFails, softFails };
}
