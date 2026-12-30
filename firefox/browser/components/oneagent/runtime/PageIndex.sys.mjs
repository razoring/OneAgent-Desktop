/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const MAX_PAGES = 40;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const STOP_WORDS = new Set(["the", "a", "an", "of", "to", "in", "for", "on", "with", "at", "by", "from", "is", "are", "was", "were", "be", "this", "that", "and", "or", "it", "as"]);

function tokenize(text) {
  const raw = String(text || "")
    .toLowerCase()
    .replace(/(\d),(\d{3}\b)/g, "$1$2")
    .split(/[^a-z0-9$.]+/)
    .filter(t => t.length >= 2 && !STOP_WORDS.has(t));
  const out = [];
  for (const t of raw) {
    out.push(t);
    if (t.startsWith("$") && t.length > 2) {
      const bare = t.slice(1);
      out.push(bare);
      const intPart = bare.split(".")[0];
      if (intPart.length >= 2) {
        out.push(intPart);
      }
    } else if (/^\d+\.\d{2}$/.test(t)) {
      const intPart = t.split(".")[0];
      if (intPart.length >= 2) {
        out.push(intPart);
      }
    }
  }
  return out;
}

function chunkText(text, chunkSize = 480) {
  const clean = String(text || "").replace(/\r/g, "").trim();
  if (!clean) {
    return [];
  }
  const paras = clean.split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9])/);
  const chunks = [];
  let buf = "";
  for (const p of paras) {
    const part = p.trim();
    if (!part) {
      continue;
    }
    if (buf && buf.length + part.length + 1 > chunkSize) {
      chunks.push(buf);
      buf = part.slice(0, chunkSize * 2);
    } else {
      buf = buf ? `${buf} ${part}` : part;
    }
    while (buf.length > chunkSize * 2) {
      chunks.push(buf.slice(0, chunkSize));
      buf = buf.slice(chunkSize);
    }
  }
  if (buf) {
    chunks.push(buf);
  }
  return chunks;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

async function fetchEmbedding(text, timeoutMs = 300) {
  const provider = Services.prefs.getStringPref("browser.oneagent.llm.provider", "ollama");
  if (provider !== "ollama") {
    return null;
  }
  const model = Services.prefs.getStringPref("browser.oneagent.llm.embedModel", "nomic-embed-text").trim();
  if (!model) {
    return null;
  }
  const base = Services.prefs
    .getStringPref("browser.oneagent.llm.endpoint", "http://127.0.0.1:11434")
    .replace(/\/+$/, "")
    .replace(/\/api\/chat$/, "");
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt: String(text || "").slice(0, 1200) }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      return null;
    }
    const j = await res.json();
    return Array.isArray(j?.embedding) ? j.embedding : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(tid);
  }
}

/**
 * Per-chat host-side page index with hybrid BM25 + optional Ollama embeddings
 * (Reciprocal Rank Fusion). Gracefully degrades to BM25 if embeddings are unavailable.
 */
export class PageIndex {
  constructor() {
    this._pages = new Map(); // url -> { url, title, bytes, chunks: [{text, tokens, tf, vec?}], sourceId }
    this._totalBytes = 0;
    this._nextSourceId = 1;
    this._embedDisabled = false;
  }

  clear() {
    this._pages.clear();
    this._totalBytes = 0;
    this._nextSourceId = 1;
  }

  indexPage({ url, title = "", text = "", chunks = null }) {
    if (!url || (!text && !chunks?.length)) {
      return null;
    }
    if (this._pages.has(url)) {
      this._totalBytes -= this._pages.get(url).bytes;
      this._pages.delete(url);
    }
    const rawChunks = chunks?.length ? chunks : chunkText(text);
    const indexedChunks = rawChunks.slice(0, 80).map(c => {
      const cText = typeof c === "string" ? c : c.text;
      const tokens = tokenize(cText);
      const tf = new Map();
      for (const t of tokens) {
        tf.set(t, (tf.get(t) || 0) + 1);
      }
      return { text: cText, heading: c.heading || "", ref: c.ref || "", tokens, len: tokens.length, tf, vec: null };
    });
    const bytes = JSON.stringify(indexedChunks.map(c => c.text)).length;
    const entry = {
      url,
      title,
      bytes,
      sourceId: `s${this._nextSourceId++}`,
      chunks: indexedChunks,
    };
    this._pages.set(url, entry);
    this._totalBytes += bytes;
    while (this._pages.size > MAX_PAGES || this._totalBytes > MAX_TOTAL_BYTES) {
      const oldestKey = this._pages.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this._totalBytes -= this._pages.get(oldestKey).bytes;
      this._pages.delete(oldestKey);
    }
    // Fire-and-forget embedding warmup for top chunks
    if (!this._embedDisabled) {
      this._embedPageAsync(entry);
    }
    return entry.sourceId;
  }

  async _embedPageAsync(entry) {
    for (const ch of entry.chunks.slice(0, 12)) {
      if (this._embedDisabled || ch.vec) {
        break;
      }
      const vec = await fetchEmbedding(ch.text, 500);
      if (!vec) {
        this._embedDisabled = true;
        break;
      }
      ch.vec = vec;
    }
  }

  async search(query, { k = 6, tabs = "all", activeUrl = "" } = {}) {
    const qTokens = tokenize(query);
    const allChunks = [];
    for (const p of this._pages.values()) {
      if (tabs === "current" && activeUrl && p.url !== activeUrl) {
        continue;
      }
      for (const c of p.chunks) {
        allChunks.push({ page: p, chunk: c });
      }
    }
    if (!allChunks.length) {
      return { ranking: "bm25", results: [] };
    }

    // BM25 scoring
    const N = allChunks.length;
    const avgDl = allChunks.reduce((s, x) => s + (x.chunk.len || 1), 0) / N;
    const df = new Map();
    for (const t of new Set(qTokens)) {
      let cnt = 0;
      for (const x of allChunks) {
        if (x.chunk.tf.has(t)) {
          cnt++;
        }
      }
      df.set(t, cnt);
    }
    const k1 = 1.5;
    const b = 0.75;
    const wantsPrice = /\b(price|prices|cost|cheapest|lowest|cad|usd|deal|buy)\b|\$/i.test(query);
    const priceChunkRe = /(?:CA\$|C\$|US\$|CAD|USD|€|£|\$)\s*\d/;
    const bm25Scores = allChunks.map((x, idx) => {
      let score = 0;
      for (const t of qTokens) {
        const f = x.chunk.tf.get(t) || 0;
        if (!f) {
          continue;
        }
        const n = df.get(t) || 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * (x.chunk.len || 1)) / avgDl)));
      }
      if (score > 0 && wantsPrice && priceChunkRe.test(x.chunk.text)) {
        score *= 1.35;
      }
      return { idx, score };
    });
    const bm25Ranked = bm25Scores.filter(x => x.score > 0).sort((a, b2) => b2.score - a.score);

    // Optional Ollama embedding query fused via RRF
    let ranking = "bm25";
    const fused = new Map();
    bm25Ranked.forEach((item, rank) => {
      fused.set(item.idx, (fused.get(item.idx) || 0) + 1 / (60 + rank));
    });
    const hasVectors = allChunks.some(x => x.chunk.vec);
    if (!this._embedDisabled && hasVectors) {
      const qVec = await fetchEmbedding(query, 300);
      if (qVec) {
        ranking = "hybrid";
        const vecRanked = allChunks
          .map((x, idx) => ({ idx, score: x.chunk.vec ? cosine(qVec, x.chunk.vec) : 0 }))
          .filter(x => x.score > 0)
          .sort((a, b2) => b2.score - a.score);
        vecRanked.forEach((item, rank) => {
          fused.set(item.idx, (fused.get(item.idx) || 0) + 1 / (60 + rank));
        });
      }
    }

    const top = Array.from(fused.entries())
      .sort((a, b2) => b2[1] - a[1])
      .slice(0, k)
      .map(([idx, score]) => {
        const { page, chunk } = allChunks[idx];
        return {
          source: page.sourceId,
          url: page.url,
          title: page.title,
          ...(chunk.heading ? { heading: chunk.heading } : {}),
          ...(chunk.ref ? { ref: chunk.ref } : {}),
          text: chunk.text.slice(0, 420),
          score: Number(score.toFixed(4)),
        };
      });

    return { ranking, results: top };
  }
}
