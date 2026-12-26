// Duplicate Agent — TF-IDF cosine similarity against the embedded corpus.
import { CORPUS } from "../corpus.js?v=20261226b";

const STOP = new Set(("the a an and or of to in on for with without is are be can this that it as at by from any other user users account").split(" "));

export function tokenize(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9_/{}. ]/g, " ")
    .split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
}

function tfidfVectors(docs) {
  const df = new Map();
  const tfs = docs.map((d) => {
    const tf = new Map();
    for (const w of tokenize(d)) tf.set(w, (tf.get(w) || 0) + 1);
    for (const w of tf.keys()) df.set(w, (df.get(w) || 0) + 1);
    return tf;
  });
  const n = docs.length;
  return tfs.map((tf) => {
    const vec = new Map();
    for (const [w, c] of tf) vec.set(w, (1 + Math.log(c)) * (Math.log((n + 1) / (df.get(w) + 1)) + 1));
    return vec;
  });
}

export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (const [w, v] of a) { na += v * v; if (b.has(w)) dot += v * b.get(w); }
  for (const v of b.values()) nb += v * v;
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function duplicateAgent(report, corpus = CORPUS) {
  const query = `${report.title} ${report.vulnClass} ${report.steps.join(" ")} ${report.impact}`;
  const docs = [query, ...corpus.map((c) => `${c.title} ${c.vulnClass} ${c.text}`)];
  const vectors = tfidfVectors(docs);
  const matches = corpus.map((c, i) => ({
    id: c.id, title: c.title, vulnClass: c.vulnClass, status: c.status,
    similarity: Math.round(cosine(vectors[0], vectors[i + 1]) * 1000) / 1000,
  })).sort((x, y) => y.similarity - x.similarity);

  const top = matches[0] || { similarity: 0 };
  const verdict = top.similarity >= 0.55 ? "likely-duplicate"
    : top.similarity >= 0.32 ? "possible-duplicate" : "likely-unique";
  return { verdict, topSimilarity: top.similarity, matches: matches.slice(0, 3), corpusSize: corpus.length };
}
