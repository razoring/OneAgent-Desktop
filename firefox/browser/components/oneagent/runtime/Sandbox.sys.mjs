/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { TraceLogger } from "moz-src:///browser/components/oneagent/runtime/TraceLogger.sys.mjs";

const VARIANT_TOKENS = ["ti", "super", "xt", "pro", "max", "plus", "bundle", "psu", "combo", "mini", "oc"];

/** Generic price extraction (currency-aware, ignores per-month/was lines when labelled). */
export function extractPrices(input) {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  const out = [];
  const re = /(?:(CA\$|C\$|US\$|USD|CAD|EUR|GBP|€|£|\$)\s*(\d{1,3}(?:[,\s]\d{3})*(?:[.,]\d{2})|\d{1,5}(?:\.\d{2})?)|(\d{1,3}(?:[,\s]\d{3})*(?:[.,]\d{2}))\s*(USD|CAD|EUR|GBP|€))/gi;
  for (const m of text.matchAll(re)) {
    const raw = m[0].trim();
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 18).toLowerCase();
    if (/^\s*(?:\/\s*mo\b|per\s+month\b|monthly\b)/.test(after)) {
      continue;
    }
    const sym = (m[1] || m[4] || "").toUpperCase();
    const numStr = (m[2] || m[3] || "").replace(/\s+/g, "");
    const normalized = /,\d{2}$/.test(numStr) && !numStr.includes(".")
      ? numStr.replace(",", ".")
      : numStr.replace(/,/g, "");
    const amount = Number(normalized);
    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }
    let currency = "UNKNOWN";
    if (sym === "CA$" || sym === "C$" || sym === "CAD") {
      currency = "CAD";
    } else if (sym === "US$" || sym === "USD") {
      currency = "USD";
    } else if (sym === "€" || sym === "EUR") {
      currency = "EUR";
    } else if (sym === "£" || sym === "GBP") {
      currency = "GBP";
    } else if (sym === "$") {
      currency = /\busd\b/i.test(after) ? "USD" : /\bcad\b/i.test(after) ? "CAD" : "$";
    }
    out.push({ amount, currency, raw });
  }
  return out;
}

/** Strict model token matcher rejecting unrequested variant tokens (Ti/Super/bundle/etc.). */
export function matchModel(title, query) {
  const tNorm = String(title || "").toLowerCase();
  const qNorm = String(query || "").toLowerCase();
  const qTokens = qNorm.split(/\s+/).filter(Boolean);
  for (const tok of qTokens) {
    if (!tNorm.includes(tok)) {
      return false;
    }
  }
  for (const v of VARIANT_TOKENS) {
    if (v === "oc") {
      continue; // OC is normally same GPU tier
    }
    const re = new RegExp(`\\b${v}\\b`, "i");
    if (re.test(tNorm) && !re.test(qNorm)) {
      return false;
    }
  }
  return true;
}

/** Host-side numeric comparator so small models never mis-rank numbers. */
export function compareRows(rows, { by = "price", dir = "asc" } = {}) {
  let src = rows;
  if (!Array.isArray(src) && Array.isArray(src?.rows)) {
    src = src.rows;
  }
  if (!Array.isArray(src)) {
    throw new Error("compare(rows) expects an array (did you forget 'await' on page.products() or pass a Promise's .rows?)");
  }
  const arr = [...src];
  const sign = dir === "desc" ? -1 : 1;
  arr.sort((a, b) => {
    const va = typeof a?.[by] === "number" ? a[by] : parseFloat(String(a?.[by] ?? "").replace(/[^\d.-]/g, ""));
    const vb = typeof b?.[by] === "number" ? b[by] : parseFloat(String(b?.[by] ?? "").replace(/[^\d.-]/g, ""));
    if (!Number.isFinite(va) && !Number.isFinite(vb)) {
      return 0;
    }
    if (!Number.isFinite(va)) {
      return 1;
    }
    if (!Number.isFinite(vb)) {
      return -1;
    }
    return (va - vb) * sign;
  });
  return arr;
}

/** Cap serialized return value to protect LLM context window without breaking JSON. */
export function capReturn(value, maxChars) {
  const limit = maxChars || Services.prefs.getIntPref("browser.oneagent.runtime.maxReturnChars", 2000);
  const scrubbed = TraceLogger.scrub(value);
  let json;
  try {
    json = JSON.stringify(scrubbed ?? null);
  } catch (e) {
    json = JSON.stringify(String(scrubbed));
  }
  if (json.length <= limit) {
    return scrubbed;
  }
  // Truncate arrays by whole items so the model always sees valid structured objects.
  if (Array.isArray(scrubbed)) {
    const out = [];
    for (const item of scrubbed) {
      out.push(item);
      if (JSON.stringify(out).length > limit - 160) {
        out.pop();
        break;
      }
    }
    return {
      truncated: true,
      shown: out.length,
      total: scrubbed.length,
      items: out,
      hint: `Showing ${out.length}/${scrubbed.length} complete items. Use page.grep("term"), page.query(sel), or slice the array in JS.`,
    };
  }
  if (scrubbed && typeof scrubbed === "object") {
    for (const k of ["rows", "hits", "results", "marks", "elements", "links", "passages"]) {
      if (Array.isArray(scrubbed[k]) && scrubbed[k].length > 1) {
        const total = scrubbed[k].length;
        const copy = { ...scrubbed, [k]: [], truncated: true, shown: 0, total };
        const kept = [];
        for (const item of scrubbed[k]) {
          kept.push(item);
          copy[k] = kept;
          copy.shown = kept.length;
          copy.hint = `Showing ${kept.length}/${total} ${k}. Slice in JS or use page.grep("term")/page.query(sel).`;
          if (JSON.stringify(copy).length > limit) {
            kept.pop();
            copy[k] = kept;
            copy.shown = kept.length;
            copy.hint = `Showing ${kept.length}/${total} ${k}. Slice in JS or use page.grep("term")/page.query(sel).`;
            break;
          }
        }
        return copy;
      }
    }
  }
  const extra = json.length - limit;
  return {
    truncated: true,
    preview: json.slice(0, Math.max(200, limit - 120)),
    hint: `+[${extra} chars omitted; use page.grep("term"), page.query(sel), or page.text({offset,len})]`,
  };
}

/** Pre-execution JS syntax check with helpful line/col message. */
export function checkSyntax(code, sandbox) {
  try {
    Cu.evalInSandbox(`(async () => {\n${code}\n})`, sandbox);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `SyntaxError: ${err?.message || String(err)}${err?.lineNumber ? ` (line ${err.lineNumber})` : ""}`,
    };
  }
}

/** Auto-add `return` on a single bare expression when model forgot it. */
export function normalizeCode(rawCode) {
  const code = String(rawCode || "").trim();
  if (!code) {
    return code;
  }
  const lines = code.split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("//"));
  if (
    lines.length === 1 &&
    !/^(return|const|let|var|if|for|while|try|throw|switch|function|class|\{)\b/.test(lines[0])
  ) {
    return `return ${lines[0].replace(/;$/, "")};`;
  }
  return code;
}

/** Compact diff between pre- and post-action browser states. */
export function computeEffect(before, after) {
  const diff = {};
  if (before.url !== after.url) {
    diff.urlChanged = after.url;
  }
  if (before.title !== after.title) {
    diff.titleChanged = after.title;
  }
  if (before.tabCount !== after.tabCount) {
    diff.tabDelta = after.tabCount - before.tabCount;
  }
  if (typeof before.domCount === "number" && typeof after.domCount === "number" && before.domCount !== after.domCount) {
    diff.domDelta = after.domCount - before.domCount;
  }
  if (after.focused && after.focused !== before.focused) {
    diff.focused = after.focused;
  }
  return Object.keys(diff).length ? diff : undefined;
}
