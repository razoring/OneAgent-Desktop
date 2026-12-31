/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { NativeInput } from "moz-src:///browser/components/oneagent/actors/OneAgentInput.sys.mjs";

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input",
  "textarea",
  "select",
  "summary",
  "option",
  "[role='button']",
  "[role='link']",
  "[role='textbox']",
  "[role='searchbox']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='option']",
  "[contenteditable='true']",
  "[draggable='true']",
  "[tabindex]",
  "toolbarbutton",
  "menuitem",
  "checkbox",
  "radio",
  "richlistitem",
  "moz-button",
  "moz-toggle",
  "moz-select",
].join(", ");

let gRefEpoch = 0;

export class OneAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._elToRef = new WeakMap();
    this._refToEl = new Map();
    this._refFingerprints = new Map();
    this._styledWins = new WeakSet();
    this._highlightRanges = new WeakMap();
    this._pdfCache = new Map();
    this._nextId = null;
  }

  async _extractPdfPages(win) {
    try {
      const key = String(win.document?.location?.href || "").split("#")[0];
      const app = win?.wrappedJSObject?.PDFViewerApplication || Cu.waiveXrays(win)?.PDFViewerApplication;
      if (this._pdfCache.has(key)) {
        return { ...this._pdfCache.get(key), curPage: Number(app?.page) || 1 };
      }
      let pdfDoc = app?.pdfDocument;
      let loadedToDestroy = null;
      if (!pdfDoc?.numPages && (win.document?.contentType === "application/pdf" || /\.pdf(?:$|[?#])/i.test(key))) {
        const resp = await fetch(key);
        if (!resp.ok) {
          return null;
        }
        const data = new Uint8Array(await resp.arrayBuffer());
        const pdfjs = await import("resource://pdf.js/build/pdf.mjs");
        if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
          pdfjs.GlobalWorkerOptions.workerSrc = "resource://pdf.js/build/pdf.worker.mjs";
        }
        loadedToDestroy = await pdfjs.getDocument({ data, useSystemFonts: true, disableFontFace: true }).promise;
        pdfDoc = loadedToDestroy;
      }
      if (!pdfDoc?.numPages) {
        return null;
      }
      const total = Math.min(pdfDoc.numPages, 250);
      const pages = [];
      for (let p = 1; p <= total; p++) {
        const pg = await pdfDoc.getPage(p);
        const tc = await pg.getTextContent();
        const txt = (tc?.items || [])
          .map(it => (it.str || "") + (it.hasEOL ? "\n" : " "))
          .join("")
          .replace(/[ \t]+/g, " ")
          .replace(/\s*\n\s*/g, "\n")
          .trim();
        pages.push(txt);
      }
      const fullText = pages
        .map((t, i) => `[Page ${i + 1}]\n${t}`)
        .join("\n\n")
        .slice(0, 200000);
      const entry = { numPages: pdfDoc.numPages, pages, fullText };
      this._pdfCache.set(key, entry);
      if (this._pdfCache.size > 6) {
        this._pdfCache.delete(this._pdfCache.keys().next().value);
      }
      if (loadedToDestroy) {
        loadedToDestroy.destroy?.().catch?.(() => {});
      }
      return { ...entry, curPage: Number(app?.page) || 1 };
    } catch (e) {
      console.error("OneAgent _extractPdfPages error:", e);
      return null;
    }
  }

  _ensureRefSeed(win) {
    if (this._nextId !== null) {
      return;
    }
    if (gRefEpoch === 0 && (win?.history?.length || 1) <= 1) {
      gRefEpoch = 1;
      this._nextId = 0;
    } else {
      const iw = Number(this.manager?.innerWindowId || 0);
      const slot = ((iw + gRefEpoch++) % 8) + 1;
      this._nextId = slot * 100;
    }
  }

  get _input() {
    this._inputInst ||= new NativeInput(this.contentWindow);
    return this._inputInst;
  }

  _landmarkFor(el) {
    const lm = el?.closest?.("header, nav, main, aside, footer, form, dialog, [role='dialog'], [role='main'], [role='navigation'], [role='form'], section");
    return lm ? `${lm.tagName.toLowerCase()}${lm.getAttribute("aria-label") ? `[${lm.getAttribute("aria-label").slice(0, 24)}]` : ""}` : "";
  }

  _getRef(el) {
    this._ensureRefSeed(this.contentWindow);
    let ref = this._elToRef.get(el);
    if (!ref) {
      ref = `@e${++this._nextId}`;
      this._elToRef.set(el, ref);
    }
    this._refToEl.set(ref, el);
    this._refFingerprints.set(ref, {
      tag: (el.tagName || "").toLowerCase(),
      role: (el.getAttribute?.("role") || "").toLowerCase(),
      label: this._label(el).toLowerCase(),
      landmark: this._landmarkFor(el),
    });
    return ref;
  }

  _healRef(doc, win, ref) {
    const fp = this._refFingerprints.get(ref);
    if (!fp || !fp.label) {
      return null;
    }
    const pool = this._queryAllDeep(doc, fp.tag || INTERACTIVE_SELECTOR);
    let best = null;
    let bestScore = 0;
    for (const el of pool) {
      if (!el.isConnected) {
        continue;
      }
      const lbl = this._label(el).toLowerCase();
      let score = 0;
      if (lbl === fp.label) {
        score += 5;
      } else if (lbl && lbl.includes(fp.label)) {
        score += 2;
      }
      if (fp.role && (el.getAttribute?.("role") || "").toLowerCase() === fp.role) {
        score += 2;
      }
      if (fp.landmark && this._landmarkFor(el) === fp.landmark) {
        score += 1;
      }
      if (score > bestScore && score >= 5) {
        bestScore = score;
        best = el;
      }
    }
    if (best) {
      this._refToEl.set(ref, best);
      this._elToRef.set(best, ref);
    }
    return best;
  }

  _suggestTargets(doc, win, query) {
    const q = String(query || "").toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    const els = this._collectElements(doc, win, { scope: "full" });
    return els
      .map(item => {
        const hay = `${item.label} ${item.tag} ${item.href || ""}`.toLowerCase();
        let s = 0;
        for (const t of tokens) {
          if (hay.includes(t)) {
            s += 2;
          }
        }
        return { item, s };
      })
      .filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 3)
      .map(x => `${x.item.ref} "${x.item.label}" (${x.item.tag})`);
  }

  _pruneRefs(doc) {
    if (doc?.location) {
      const docKey = `${doc.location.origin || ""}${doc.location.pathname || ""}${doc.location.search || ""}`;
      if (this._lastDocKey && this._lastDocKey !== docKey) {
        this._refToEl.clear();
        this._refFingerprints.clear();
        this._elToRef = new WeakMap();
        this._nextId = (((++gRefEpoch) % 8) + 1) * 100;
      }
      this._lastDocKey = docKey;
    }
    for (const [ref, el] of this._refToEl) {
      if (!el || !el.isConnected) {
        this._refToEl.delete(ref);
      }
    }
  }

  _isVisiblePriceAria(el) {
    const raw = el?.textContent || "";
    if (!raw || raw.length > 40) {
      return false;
    }
    return /(?:CA\$|C\$|US\$|USD|CAD|EUR|GBP|€|£|\$)\s*\d|\d{1,3}(?:[,\s]\d{3})*\.\d{2}\b/i.test(raw);
  }

  _spacedText(root) {
    if (!root) {
      return "";
    }
    const parts = [];
    const walk = node => {
      if (!node) {
        return;
      }
      if (node.nodeType === 3) {
        const v = node.nodeValue || "";
        if (v) {
          parts.push(v);
        }
        return;
      }
      if (node.nodeType !== 1) {
        return;
      }
      const tag = node.tagName.toLowerCase();
      if (
        ["script", "style", "noscript", "svg", "template"].includes(tag) ||
        node.hidden ||
        (node.getAttribute?.("aria-hidden") === "true" && !this._isVisiblePriceAria(node))
      ) {
        return;
      }
      if (node.shadowRoot) {
        for (const ch of node.shadowRoot.childNodes) {
          walk(ch);
        }
      }
      for (const ch of node.childNodes) {
        walk(ch);
      }
      if (["div", "p", "li", "tr", "br", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article"].includes(tag)) {
        parts.push("\n");
      } else {
        parts.push(" ");
      }
    };
    walk(root);
    return parts
      .join("")
      .replace(/([$€£])\s+(\d)/g, "$1$2")
      .replace(/(\d)\s+\.(\d{2}\b)/g, "$1.$2")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .trim();
  }

  _isNoiseContainer(el) {
    if (!el || el.nodeType !== 1) {
      return false;
    }
    const tag = el.tagName.toLowerCase();
    if (["nav", "footer"].includes(tag)) {
      return true;
    }
    const role = (el.getAttribute?.("role") || "").toLowerCase();
    if (["navigation", "contentinfo"].includes(role)) {
      return true;
    }
    const idCls = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`.toLowerCase();
    if (/\b(?:cookie-banner|onetrust|cybotcookiebot|skip-link|skiplink|shortcuts-menu|s-refinements|filter-box|facet-list|refinements|applied-filter|breadcrumbs?)\b/.test(idCls)) {
      return true;
    }
    return false;
  }

  _extractCleanText(doc, win, { viewportOnly = false, maxChars = 45000 } = {}) {
    const root = doc.body || doc.documentElement;
    if (!root) {
      return "";
    }
    const hasMain = Boolean(doc.querySelector("main, [role='main'], article"));
    const vh = win.innerHeight || 800;
    const lines = [];
    const seen = new Set();
    let total = 0;

    const pushLine = raw => {
      const s = String(raw || "").replace(/\s+/g, " ").trim();
      if (s.length < 2 || /^skip to (?:main|content)/i.test(s)) {
        return;
      }
      const key = s.toLowerCase();
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      lines.push(s);
      total += s.length + 1;
    };

    const visit = el => {
      if (!el || el.nodeType !== 1 || total >= maxChars) {
        return;
      }
      const tag = el.tagName.toLowerCase();
      const ariaPrice = el.getAttribute?.("aria-hidden") === "true" && this._isVisiblePriceAria(el);
      if (
        ["script", "style", "noscript", "svg", "template"].includes(tag) ||
        el.hidden ||
        (el.getAttribute?.("aria-hidden") === "true" && !ariaPrice)
      ) {
        return;
      }
      const inOverlay = this._isInOverlay(doc, win, el);
      if (!inOverlay) {
        if (this._isNoiseContainer(el)) {
          return;
        }
        if (hasMain && (tag === "header" || tag === "aside" || el.getAttribute?.("role") === "banner" || el.getAttribute?.("role") === "complementary")) {
          return;
        }
      }
      const st = win.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 && r.height < 2 && el.children.length === 0) {
        return;
      }
      if (viewportOnly && vh > 0 && (r.bottom < -60 || r.top > vh + 140)) {
        return;
      }
      if (ariaPrice) {
        if (r.width >= 4 && r.height >= 4) {
          const txt = this._spacedText(el).replace(/\n+/g, " ");
          if (txt.length >= 2) {
            pushLine(txt);
          }
        }
        return;
      }

      const isBlockUnit = ["p", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd", "figcaption", "summary"].includes(tag);
      const childElements = el.children;
      if (isBlockUnit || childElements.length === 0) {
        const txt = this._spacedText(el).replace(/\n+/g, " ");
        if (txt.length >= 2 && txt.length <= 600) {
          pushLine(txt);
          return;
        }
      }
      // Check direct text nodes mixed with element children
      for (const node of el.childNodes) {
        if (total >= maxChars) {
          break;
        }
        if (node.nodeType === 3) {
          const t = (node.nodeValue || "").replace(/\s+/g, " ").trim();
          if (t.length >= 3) {
            pushLine(t);
          }
        } else if (node.nodeType === 1) {
          visit(node);
        }
      }
      if (el.shadowRoot) {
        for (const sc of el.shadowRoot.children) {
          visit(sc);
        }
      }
    };

    visit(root);
    let out = lines.join("\n").slice(0, maxChars);
    // Fallback if strict main-only stripping yielded almost nothing (e.g. minimalist interstitial/landing page)
    if (out.length < 60 && !viewportOnly) {
      out = (root.innerText || root.textContent || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, maxChars);
    }
    return out;
  }

  _classify(el) {
    if (!el) {
      return "default";
    }
    const tag = (el.tagName || "").toLowerCase();
    const type = (el.type || "").toLowerCase();
    const role = (el.getAttribute?.("role") || "").toLowerCase();
    if (
      tag === "textarea" ||
      el.isContentEditable ||
      role === "textbox" ||
      role === "searchbox" ||
      (tag === "input" &&
        !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image"].includes(type))
    ) {
      return "text";
    }
    if (
      tag === "a" ||
      tag === "button" ||
      tag === "select" ||
      tag === "summary" ||
      tag.startsWith("moz-") ||
      ["button", "link", "tab", "menuitem", "checkbox", "switch", "option"].includes(role) ||
      (tag === "input" && ["button", "submit", "reset", "checkbox", "radio"].includes(type)) ||
      typeof el.onclick === "function"
    ) {
      return "pointer";
    }
    return "default";
  }

  _label(el) {
    if (!el) {
      return "";
    }
    return (
      el.getAttribute?.("aria-label") ||
      el.getAttribute?.("label") ||
      el.placeholder ||
      el.title ||
      el.getAttribute?.("tooltiptext") ||
      el.innerText?.replace(/\s+/g, " ")?.trim()?.slice(0, 70) ||
      el.textContent?.replace(/\s+/g, " ")?.trim()?.slice(0, 70) ||
      el.labels?.[0]?.textContent?.replace(/\s+/g, " ")?.trim()?.slice(0, 70) ||
      (el.type === "checkbox" || el.type === "radio" ? "" : el.value?.toString()?.slice(0, 40)) ||
      el.getAttribute?.("alt") ||
      (["checkbox", "radio"].includes(el.type) || el.tagName === "BUTTON"
        ? (() => {
            const p = el.parentElement?.innerText?.replace(/\s+/g, " ")?.trim();
            return p && p.length <= 120 ? p.slice(0, 70) : "";
          })()
        : "") ||
      el.id ||
      el.tagName?.toLowerCase() ||
      ""
    ).trim();
  }

  _queryAllDeep(root, selector) {
    const out = [];
    const seen = new Set();
    const visit = node => {
      if (!node || typeof node.querySelectorAll !== "function") {
        return;
      }
      if (node.shadowRoot) {
        visit(node.shadowRoot);
      }
      for (const el of node.querySelectorAll(selector)) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) {
          visit(el.shadowRoot);
        }
      }
    };
    visit(root);
    return out;
  }

  _collectElements(doc, win, opts = {}) {
    this._pruneRefs(doc);
    const nodes = this._queryAllDeep(doc, INTERACTIVE_SELECTOR);
    const scope = opts.scope || "full";
    const queryFilter = opts.query ? String(opts.query).toLowerCase() : "";
    const maxCount = opts.brief ? 30 : 100;
    const candidates = [];

    for (const el of nodes) {
      if (el.hidden || el.getAttribute?.("aria-hidden") === "true" || el.closest?.("[aria-hidden='true']")) {
        continue;
      }
      const tag = el.tagName.toLowerCase();
      const type = (el.type || "").toLowerCase();
      if (tag === "input" && type === "hidden") {
        continue;
      }
      // Skip non-control landmark containers that merely carry tabindex="-1"
      if (["nav", "main", "header", "footer", "section", "article"].includes(tag)) {
        continue;
      }
      const st = win.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 3 || r.height < 3) {
        continue;
      }
      const visible =
        win.innerHeight <= 0 ||
        (r.bottom >= 0 && r.top <= win.innerHeight && r.right >= 0 && r.left <= win.innerWidth);
      if (scope === "viewport" && !visible) {
        continue;
      }
      const label = this._label(el);
      const isTextControl = this._classify(el) === "text";
      const isButtonControl = tag === "button" || (tag === "input" && ["submit", "button"].includes(type));
      // Drop meaningless generic elements ("div", "a", "span", skip-links, keyboard-shortcut no-ops)
      if (!isTextControl && !isButtonControl && (!label || label.toLowerCase() === tag)) {
        continue;
      }
      const rawHref = tag === "a" && el.href ? String(el.href) : "";
      if (
        rawHref &&
        (/#skip/i.test(rawHref) ||
          (/^javascript:/i.test(rawHref) && /\b(?:alt|shift|ctrl|shortcut)\b/i.test(label)))
      ) {
        continue;
      }
      if (/^go to slide \d+$/i.test(label)) {
        continue;
      }
      if (queryFilter) {
        const hay = `${label} ${tag} ${el.id || ""} ${el.name || ""}`.toLowerCase();
        if (!hay.includes(queryFilter)) {
          continue;
        }
      }
      const ref = this._getRef(el);
      const item = {
        ref,
        tag,
        type: el.type || undefined,
        label,
      };
      if (!visible) {
        item.offscreen = true;
      }
      if (el.disabled || el.getAttribute?.("aria-disabled") === "true") {
        item.disabled = true;
      }
      if (el.checked || el.pressed || el.getAttribute?.("aria-checked") === "true") {
        item.checked = true;
      }
      const exp = el.getAttribute?.("aria-expanded");
      if (exp === "true" || exp === "false") {
        item.expanded = exp === "true";
      }
      if (rawHref && !/^javascript:/i.test(rawHref)) {
        item.href = this._cleanUrl(rawHref).slice(0, 120);
      } else if ((tag === "input" || tag === "textarea" || tag === "select") && el.value) {
        item.value = tag === "input" && type === "password" ? "••••" : String(el.value).slice(0, 60);
      }
      if (tag === "select" && el.options?.length) {
        item.options = Array.from(el.options)
          .slice(0, 12)
          .map(o => o.text?.trim() || o.value);
      }
      const inChromeBand = Boolean(el.closest?.("header, nav, footer, aside, [role='navigation'], [role='banner'], [role='contentinfo']"));
      const isSearchControl =
        (isTextControl && (type === "search" || el.getAttribute?.("role") === "searchbox" || /search/i.test(label))) ||
        (isButtonControl && /^search$/i.test(label));
      let prio = 2;
      if (this._isInOverlay(doc, win, el)) {
        prio = 5;
      } else if (isSearchControl) {
        prio = 4;
      } else if (!inChromeBand && isTextControl) {
        prio = 4;
      } else if (isButtonControl && !inChromeBand && /search|go|submit|continue|accept|stay/i.test(label)) {
        prio = 4;
      } else if (el.closest?.("main, [role='main'], article")) {
        prio = 3;
      } else if (inChromeBand) {
        prio = 1;
      }
      candidates.push({ item, prio, vis: visible ? 1 : 0, idx: candidates.length, hrefKey: rawHref && !/^javascript:/i.test(rawHref) ? this._canonicalProductKey(rawHref) : "" });
    }

    candidates.sort((a, b) => b.prio - a.prio || b.vis - a.vis || a.idx - b.idx);
    const out = [];
    const seenHrefIdx = new Map();
    const isNoiseLabel = lbl => /^(?:\(\d+\)|\d+|shop now|buy now|learn more|view details|details)$/i.test(String(lbl || "").trim());
    for (const c of candidates) {
      if (out.length >= maxCount) {
        break;
      }
      if (c.hrefKey && seenHrefIdx.has(c.hrefKey)) {
        const prevIdx = seenHrefIdx.get(c.hrefKey);
        const prev = out[prevIdx];
        if (isNoiseLabel(prev.label) && !isNoiseLabel(c.item.label)) {
          out[prevIdx] = c.item;
        }
        continue;
      }
      if (c.hrefKey) {
        seenHrefIdx.set(c.hrefKey, out.length);
      }
      out.push(c.item);
    }
    if (out.length < maxCount) {
      for (const cv of this._queryAllDeep(doc, "canvas")) {
        if (out.length >= maxCount) {
          break;
        }
        const st = win.getComputedStyle(cv);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
          continue;
        }
        const r = cv.getBoundingClientRect();
        if (r.width < 120 || r.height < 120) {
          continue;
        }
        const vis = win.innerHeight <= 0 || (r.bottom >= 0 && r.top <= win.innerHeight && r.right >= 0 && r.left <= win.innerWidth);
        if (scope === "viewport" && !vis) {
          continue;
        }
        out.push({
          ref: this._getRef(cv),
          tag: "canvas",
          label: cv.getAttribute?.("aria-label") || cv.id || "canvas",
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          ...(!vis ? { offscreen: true } : {}),
        });
      }
    }
    return out;
  }

  _resolveTarget(doc, win, target, preferInput = false) {
    if (!target) {
      if (preferInput) {
        return (
          this._queryAllDeep(
            doc,
            "input[type='search'], input[type='text'], input:not([type]), textarea, [contenteditable='true'], [role='searchbox'], [role='textbox']"
          )[0] || null
        );
      }
      return doc.activeElement || doc.body || doc.documentElement;
    }
    let str = String(target).trim();
    const refPrefix = str.match(/^@?(e\d+)(?:\s|$)/i);
    if (refPrefix) {
      str = `@${refPrefix[1].toLowerCase()}`;
    }
    if (this._refToEl.has(str)) {
      const el = this._refToEl.get(str);
      if (el && el.isConnected) {
        return el;
      }
      const healed = this._healRef(doc, win, str);
      if (healed) {
        return healed;
      }
    }
    if (/^@e\d+$/i.test(str)) {
      this._collectElements(doc, win, { scope: "full" });
      return this._refToEl.get(str) || null;
    }
    try {
      const bySel = doc.querySelector(str) || this._queryAllDeep(doc, str)[0];
      if (bySel) {
        return bySel;
      }
    } catch (e) {}

    const needle = str.toLowerCase();
    const pool = preferInput
      ? this._queryAllDeep(doc, "input, textarea, [contenteditable='true'], [role='textbox'], [role='searchbox']")
      : this._queryAllDeep(doc, `${INTERACTIVE_SELECTOR}, h1, h2, h3`);
    let partial = null;
    for (const el of pool) {
      const lbl = this._label(el).toLowerCase();
      if (lbl === needle || (el.id && el.id.toLowerCase() === needle)) {
        return el;
      }
      if (!partial && `${lbl} ${el.name || ""} ${el.id || ""}`.toLowerCase().includes(needle)) {
        partial = el;
      }
    }
    return partial || null;
  }

  _metrics(el, win) {
    if (!el) {
      return {
        cx: Math.round(win.innerWidth * 0.5),
        cy: Math.round(win.innerHeight * 0.4),
        viewW: Math.max(1, win.innerWidth),
        viewH: Math.max(1, win.innerHeight),
        cursor: "default",
        label: "",
      };
    }
    try {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    } catch (e) {}
    const r = el.getBoundingClientRect();
    return {
      cx: Math.round(Math.max(4, Math.min((win.innerWidth || 1280) - 4, r.left + r.width / 2))),
      cy: Math.round(Math.max(4, Math.min((win.innerHeight || 800) - 4, r.top + r.height / 2))),
      viewW: Math.max(1, win.innerWidth),
      viewH: Math.max(1, win.innerHeight),
      cursor: this._classify(el),
      label: this._label(el),
    };
  }

  _getTargetSelection(win) {
    try {
      const selCtrl = win?.docShell
        ?.QueryInterface(Ci.nsIInterfaceRequestor)
        ?.getInterface(Ci.nsISelectionDisplay)
        ?.QueryInterface(Ci.nsISelectionController);
      return {
        selCtrl,
        targetSel: selCtrl?.getSelection(Ci.nsISelectionController.SELECTION_TARGET_TEXT) || null,
      };
    } catch (e) {
      return { selCtrl: null, targetSel: null };
    }
  }

  _clearHighlights(doc, win) {
    try {
      win.CSS?.highlights?.delete("oneagent-source");
    } catch (e) {}
    try {
      const { targetSel } = this._getTargetSelection(win);
      const prev = this._highlightRanges.get(win);
      if (targetSel && prev?.length) {
        for (const r of prev) {
          try {
            targetSel.removeRange(r);
          } catch (e) {}
        }
      }
      this._highlightRanges.delete(win);
    } catch (e) {}
    try {
      for (const mk of doc.querySelectorAll("mark[data-oneagent-highlight]")) {
        const p = mk.parentNode;
        if (p) {
          p.replaceChild(doc.createTextNode(mk.textContent || ""), mk);
          p.normalize();
        }
      }
    } catch (e) {}
  }

  _buildTextIndex(doc, win) {
    const visCache = new WeakMap();
    const isVisibleEl = el => {
      if (!el) {
        return false;
      }
      if (visCache.has(el)) {
        return visCache.get(el);
      }
      let cur = el;
      let ok = true;
      const chain = [];
      while (cur && cur.nodeType === 1) {
        if (visCache.has(cur)) {
          ok = visCache.get(cur);
          break;
        }
        chain.push(cur);
        const tag = cur.tagName?.toLowerCase();
        if (
          tag === "script" ||
          tag === "style" ||
          tag === "noscript" ||
          tag === "template" ||
          tag === "textarea" ||
          tag === "input" ||
          cur.hidden
        ) {
          ok = false;
          break;
        }
        const st = win?.getComputedStyle?.(cur);
        if (st && (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0)) {
          ok = false;
          break;
        }
        cur = cur.parentElement;
      }
      if (ok && typeof el.getClientRects === "function" && el.getClientRects().length === 0) {
        ok = false;
      }
      for (const node of chain) {
        visCache.set(node, ok);
      }
      return ok;
    };

    const walker = doc.createTreeWalker(doc.body || doc.documentElement, 4, {
      acceptNode(node) {
        const pe = node.parentElement;
        if (!pe || !isVisibleEl(pe)) {
          return 2;
        }
        return 1;
      },
    });
    let norm = "";
    const map = [];
    let prevSpace = true;
    let node;
    while ((node = walker.nextNode())) {
      const str = node.nodeValue || "";
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (/\s/.test(ch)) {
          if (!prevSpace && norm.length > 0) {
            norm += " ";
            map.push({ node, offset: i });
            prevSpace = true;
          }
        } else {
          norm += ch.toLowerCase();
          map.push({ node, offset: i });
          prevSpace = false;
        }
      }
      if (!prevSpace && norm.length > 0) {
        norm += " ";
        map.push({ node, offset: str.length });
        prevSpace = true;
      }
    }
    return { norm, map };
  }

  _applyHighlights(doc, win, quotes = [], shouldScroll = true) {
    this._clearHighlights(doc, win);
    const cleanQuotes = (Array.isArray(quotes) ? quotes : [quotes])
      .map(q => String(q || "").replace(/\s+/g, " ").trim())
      .filter(q => q.length >= 2);
    if (!cleanQuotes.length || !(doc.body || doc.documentElement)) {
      return 0;
    }
    if (!this._styledWins.has(win)) {
      this._styledWins.add(win);
      const css = `::target-text,::highlight(oneagent-source){background-color:rgba(250,204,21,0.45)!important;color:inherit!important;border-radius:2px;} mark[data-oneagent-highlight]{background-color:rgba(250,204,21,0.45)!important;color:inherit!important;border-radius:2px;padding:0 1px;}`;
      let loaded = false;
      try {
        const utils = win.windowUtils;
        if (utils?.loadSheetUsingURIString) {
          utils.loadSheetUsingURIString(
            `data:text/css;charset=utf-8,${encodeURIComponent(css)}`,
            utils.USER_SHEET
          );
          loaded = true;
        }
      } catch (e) {}
      if (!loaded && !doc.getElementById("oneagent-highlight-style")) {
        try {
          const styleEl = doc.createElement("style");
          styleEl.id = "oneagent-highlight-style";
          styleEl.textContent = css;
          (doc.head || doc.documentElement).appendChild(styleEl);
        } catch (e) {}
      }
    }
    const { norm, map } = this._buildTextIndex(doc, win);
    // Build alphanumeric-only index as fallback when span boundaries or spacing differ
    let alnum = "";
    const alnumMap = [];
    for (let i = 0; i < norm.length; i++) {
      if (/[\p{L}\p{N}]/u.test(norm[i])) {
        alnum += norm[i];
        alnumMap.push(map[i]);
      }
    }
    const makeVisibleRange = (haystack, needle, activeMap) => {
      if (!needle || needle.length < 3) {
        return null;
      }
      let from = 0;
      while (from <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, from);
        if (idx === -1 || idx + needle.length > activeMap.length) {
          return null;
        }
        const startEntry = activeMap[idx];
        const endEntry = activeMap[idx + needle.length - 1];
        if (startEntry && endEntry) {
          try {
            const range = doc.createRange();
            range.setStart(startEntry.node, startEntry.offset);
            const endMax = endEntry.node.nodeValue ? endEntry.node.nodeValue.length : 0;
            range.setEnd(endEntry.node, Math.min(endMax, endEntry.offset + 1));
            const rects = typeof range.getClientRects === "function" ? range.getClientRects() : null;
            if (!rects || rects.length > 0) {
              return range;
            }
          } catch (e) {}
        }
        from = idx + 1;
      }
      return null;
    };

    const ranges = [];
    for (const rawQ of cleanQuotes) {
      const qLower = rawQ.toLowerCase();
      let range = makeVisibleRange(norm, qLower, map);
      if (!range) {
        const trimmed = qLower.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (trimmed.length >= 3) {
          range = makeVisibleRange(norm, trimmed, map);
        }
      }
      if (!range) {
        const qAlnum = qLower.replace(/[^\p{L}\p{N}]+/gu, "");
        if (qAlnum.length >= 4) {
          range = makeVisibleRange(alnum, qAlnum, alnumMap);
        }
      }
      if (!range) {
        const words = qLower.split(" ").filter(Boolean);
        for (const len of [6, 4, 3]) {
          if (words.length < len) {
            continue;
          }
          const head = words.slice(0, len).join(" ");
          range = makeVisibleRange(norm, head, map);
          if (range) {
            break;
          }
          const headAlnum = head.replace(/[^\p{L}\p{N}]+/gu, "");
          if (headAlnum.length >= 6) {
            range = makeVisibleRange(alnum, headAlnum, alnumMap);
            if (range) {
              break;
            }
          }
        }
      }
      if (range) {
        ranges.push(range);
      }
    }
    if (!ranges.length) {
      return 0;
    }
    let paintedNative = false;
    try {
      const { selCtrl, targetSel } = this._getTargetSelection(win);
      if (targetSel) {
        for (const r of ranges) {
          targetSel.addRange(r);
        }
        this._highlightRanges.set(win, ranges);
        selCtrl?.repaintSelection?.(Ci.nsISelectionController.SELECTION_TARGET_TEXT);
        if (shouldScroll) {
          selCtrl?.scrollSelectionIntoView?.(
            Ci.nsISelectionController.SELECTION_TARGET_TEXT,
            Ci.nsISelectionController.SELECTION_ANCHOR_REGION,
            Ci.nsISelectionController.SCROLL_VERTICAL_CENTER
          );
        }
        paintedNative = true;
      }
    } catch (e) {}
    if (win.CSS?.highlights && typeof win.Highlight === "function") {
      try {
        win.CSS.highlights.set("oneagent-source", new win.Highlight(...ranges));
        paintedNative = true;
      } catch (e) {}
    }
    if (!paintedNative) {
      for (const r of ranges) {
        try {
          const mk = doc.createElement("mark");
          mk.setAttribute("data-oneagent-highlight", "true");
          r.surroundContents(mk);
        } catch (e) {}
      }
    }
    if (shouldScroll) {
      try {
        ranges[0].startContainer?.parentElement?.scrollIntoView({
          block: "center",
          inline: "nearest",
          behavior: "smooth",
        });
      } catch (e) {}
    }
    return ranges.length;
  }

  _clearSom(doc) {
    try {
      doc.getElementById("oneagent-som-overlay")?.remove();
    } catch (e) {}
  }

  _extractCardPrice(el, win, fullTxt = "") {
    const priceRe = /(?:(CA\$|C\$|US\$|USD|CAD|EUR|GBP|€|£|\$)\s*(\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2})|\d{1,5}(?:\.\d{2})?)|(\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2}))\s*(USD|CAD|EUR|GBP))/i;
    const candidates = [el, ...el.querySelectorAll("[class*='price'], li, span, strong, b, div, p, ins, em")];
    for (const node of candidates) {
      if (node !== el && node.closest("del, s, strike, [class*='price-was'], [class*='old-price']")) {
        continue;
      }
      const st = win.getComputedStyle(node);
      if (st.display === "none" || st.visibility === "hidden" || st.textDecorationLine?.includes("line-through")) {
        continue;
      }
      const nt = this._spacedText(node).replace(/\s+/g, " ").trim();
      if (!nt || nt.length > 52 || /per\s+month|\/mo\b|equal\s+monthly/i.test(nt)) {
        continue;
      }
      // Reject filter/facet price-range labels (e.g. "$1500 - $2000", "$500 to $1,000", "Under $500", "$1,000+")
      if (
        /(?:CA\$|C\$|US\$|€|£|\$)\s*[\d,]+(?:\.\d{2})?\s*(?:-|–|—|\bto\b)\s*(?:CA\$|C\$|US\$|€|£|\$)?\s*[\d,]+(?:\.\d{2})?/i.test(nt) ||
        /^(?:under|over|up\s+to|above|below)\s+(?:CA\$|C\$|US\$|€|£|\$)\s*[\d,]+/i.test(nt) ||
        /(?:CA\$|C\$|US\$|€|£|\$)\s*[\d,]+\s*\+$/i.test(nt)
      ) {
        continue;
      }
      if (/^(?:save|save:|discount|off|coupon|rebate)\b/i.test(nt)) {
        continue;
      }
      const m = nt.match(priceRe);
      if (m) {
        const beforeMatch = nt.slice(0, m.index).trim();
        if (/\b(?:save|off|discount|was|list)\s*:?$/i.test(beforeMatch)) {
          continue;
        }
        const raw = m[0].trim();
        const num = Number((m[2] || m[3] || "").replace(/[,\s]/g, ""));
        const sym = (m[1] || m[4] || "").toUpperCase();
        const cur = /CA\$|C\$|CAD/.test(sym)
          ? "CAD"
          : /US\$|USD/.test(sym)
            ? "USD"
            : /€|EUR/.test(sym)
              ? "EUR"
              : /£|GBP/.test(sym)
                ? "GBP"
                : /\busd\b/i.test(fullTxt)
                  ? "USD"
                  : /\bcad\b/i.test(fullTxt)
                    ? "CAD"
                    : "$";
        if (Number.isFinite(num) && num > 0) {
          return { price: num, currency: cur, rawPrice: raw };
        }
      }
    }
    return null;
  }

  _cleanUrl(rawUrl) {
    if (!rawUrl) {
      return "";
    }
    try {
      const u = new URL(String(rawUrl));
      u.hash = "";
      u.pathname = u.pathname.replace(/\/ref=[^/]+$/i, "");
      for (const k of Array.from(u.searchParams.keys())) {
        const v = u.searchParams.get(k) || "";
        if (/^(?:utm_|fbclid$|gclid$|mc_eid$|dib$|dib_tag$|crid$|sprefix$|qid$|ref$|pf_rd_)/i.test(k) || v.length > 80) {
          u.searchParams.delete(k);
        }
      }
      return u.href;
    } catch (e) {
      return String(rawUrl).split("#")[0];
    }
  }

  _canonicalProductKey(rawUrl) {
    const cleaned = this._cleanUrl(rawUrl);
    try {
      const u = new URL(cleaned);
      u.pathname = u.pathname.replace(/\/+$/, "");
      return `${u.origin}${u.pathname}${u.search}`.toLowerCase();
    } catch (e) {
      return cleaned.toLowerCase();
    }
  }

  _composedParent(el) {
    return el?.parentElement || el?.getRootNode?.()?.host || null;
  }

  _hitTest(doc, x, y) {
    let hit = doc.elementFromPoint?.(x, y);
    for (let i = 0; i < 8 && hit?.shadowRoot; i++) {
      const inner = hit.shadowRoot.elementFromPoint?.(x, y);
      if (!inner || inner === hit) {
        break;
      }
      hit = inner;
    }
    return hit;
  }

  _isInOverlay(doc, win, el) {
    let cur = el;
    while (cur && cur !== doc.body && cur !== doc.documentElement) {
      if (
        cur.tagName === "DIALOG" ||
        cur.getAttribute?.("role") === "dialog" ||
        cur.getAttribute?.("aria-modal") === "true"
      ) {
        return true;
      }
      const st = win.getComputedStyle(cur);
      if ((st.position === "fixed" || st.position === "absolute") && Number(st.zIndex) >= 10) {
        const r = cur.getBoundingClientRect();
        if (r.width >= 180 && r.height >= 80) {
          return true;
        }
      }
      cur = this._composedParent(cur);
    }
    return false;
  }

  _isOccluded(doc, win, el, r) {
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 800;
    const cx = Math.max(1, Math.min(vw - 1, r.left + r.width / 2));
    const cy = Math.max(1, Math.min(vh - 1, r.top + r.height / 2));
    const hit = this._hitTest(doc, cx, cy);
    const path = hit?.composedPath?.();
    return Boolean(
      hit &&
      hit !== el &&
      !path?.includes(el) &&
      !el.contains(hit) &&
      !hit.contains(el)
    );
  }

  _describeBlockerControls(doc, win, hit) {
    // Walk up to the enclosing overlay/modal container generically
    let container = hit;
    let cur = hit;
    for (let i = 0; i < 6 && cur && cur !== doc.body && cur !== doc.documentElement; i++) {
      const st = win.getComputedStyle(cur);
      if (
        cur.tagName === "DIALOG" ||
        cur.getAttribute?.("role") === "dialog" ||
        cur.getAttribute?.("aria-modal") === "true" ||
        (cur.id && /modal|dialog|overlay|popup|interstitial|banner|consent/i.test(cur.id)) ||
        (typeof cur.className === "string" && /modal|dialog|overlay|popup|interstitial|consent/i.test(cur.className)) ||
        ((st.position === "fixed" || st.position === "absolute") && Number(st.zIndex) >= 10)
      ) {
        container = cur;
        break;
      }
      if (cur.querySelectorAll(INTERACTIVE_SELECTOR).length >= 2) {
        container = cur;
      }
      cur = this._composedParent(cur);
    }
    // Check sibling dialog container if hit is a dimmed backdrop div
    let controls = this._queryAllDeep(container, INTERACTIVE_SELECTOR);
    if (!controls.length && container.parentElement) {
      controls = this._queryAllDeep(container.parentElement, INTERACTIVE_SELECTOR);
    }
    const out = [];
    for (const c of controls) {
      if (out.length >= 6) {
        break;
      }
      const st = win.getComputedStyle(c);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
        continue;
      }
      const r = c.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || this._isOccluded(doc, win, c, r)) {
        continue;
      }
      out.push(`${this._getRef(c)} ${c.tagName.toLowerCase()} "${this._label(c).slice(0, 40)}"`);
    }
    return out;
  }

  _annotateSom(doc, win) {
    this._clearSom(doc);
    const allItems = this._collectElements(doc, win, { scope: "viewport" });
    const root = doc.documentElement || doc.body;
    if (!root || !allItems.length) {
      return [];
    }
    // Prioritize foreground overlay/modal controls, then main content, over header/nav clutter
    const prio = item => {
      const el = this._refToEl.get(item.ref);
      if (!el) {
        return 0;
      }
      if (this._isInOverlay(doc, win, el)) {
        return 4;
      }
      if (el.closest("main, [role='main'], article, form")) {
        return 3;
      }
      if (el.closest("header, nav, footer, [role='navigation'], [role='banner']")) {
        return 1;
      }
      return 2;
    };
    const sorted = allItems
      .map(item => ({ item, p: prio(item), el: this._refToEl.get(item.ref) }))
      .filter(x => x.el)
      .sort((a, b) => b.p - a.p);

    const acceptedRects = [];
    const selected = [];
    for (const { item, el } of sorted) {
      if (selected.length >= 50) {
        break;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) {
        continue;
      }
      // Skip elements covered by a foreground modal/overlay so SoM only marks actionable controls
      if (this._isOccluded(doc, win, el, r)) {
        continue;
      }
      // Skip duplicate marks that sit virtually on top of an already marked element
      const dup = acceptedRects.some(a => {
        const ix = Math.max(0, Math.min(a.right, r.right) - Math.max(a.left, r.left));
        const iy = Math.max(0, Math.min(a.bottom, r.bottom) - Math.max(a.top, r.top));
        const inter = ix * iy;
        const minArea = Math.min(a.width * a.height, r.width * r.height);
        return minArea > 0 && inter / minArea > 0.85;
      });
      if (dup) {
        continue;
      }
      acceptedRects.push(r);
      selected.push({ item, r });
    }
    if (!selected.length) {
      return [];
    }
    if (!this._somStyledWins?.has(win)) {
      this._somStyledWins ||= new WeakSet();
      this._somStyledWins.add(win);
      try {
        const css = `#oneagent-som-overlay{position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;font-family:monospace;}.oa-som-box{position:fixed;border:1.5px solid #ef4444;box-sizing:border-box;border-radius:3px;}.oa-som-tag{position:fixed;color:#fff;font-size:10px;font-weight:700;line-height:13px;padding:0 3px;border-radius:2px;white-space:nowrap;}`;
        win.windowUtils?.loadSheetUsingURIString?.(
          `data:text/css;charset=utf-8,${encodeURIComponent(css)}`,
          win.windowUtils.USER_SHEET
        );
      } catch (e) {}
    }
    const overlay = doc.createElement("div");
    overlay.id = "oneagent-som-overlay";
    const colors = ["#ef4444", "#2563eb", "#059669", "#d97706", "#7c3aed"];
    const tagRects = [];
    const marks = [];
    selected.forEach(({ item, r }, idx) => {
      const col = colors[idx % colors.length];
      const box = doc.createElement("div");
      box.className = "oa-som-box";
      box.style.left = `${Math.round(r.left)}px`;
      box.style.top = `${Math.round(r.top)}px`;
      box.style.width = `${Math.round(r.width)}px`;
      box.style.height = `${Math.round(r.height)}px`;
      box.style.borderColor = col;
      const tag = doc.createElement("span");
      tag.className = "oa-som-tag";
      let tx = Math.max(0, Math.round(r.left));
      let ty = r.top >= 15 ? Math.round(r.top) - 14 : Math.max(0, Math.round(r.top));
      const tw = 24;
      const th = 14;
      for (let nudge = 0; nudge < 3; nudge++) {
        if (!tagRects.some(tr => tx < tr.x + tw && tx + tw > tr.x && ty < tr.y + th && ty + th > tr.y)) {
          break;
        }
        tx = Math.min((win.innerWidth || 1280) - tw, tx + tw + 2);
      }
      tagRects.push({ x: tx, y: ty });
      tag.style.left = `${tx}px`;
      tag.style.top = `${ty}px`;
      tag.style.backgroundColor = col;
      tag.textContent = item.ref.slice(1);
      overlay.append(box, tag);
      marks.push({
        ref: item.ref,
        tag: item.tag,
        label: item.label,
        ...(item.rect ? { rect: item.rect } : {}),
        ...(item.value ? { value: item.value } : {}),
      });
    });
    root.appendChild(overlay);
    return marks;
  }

  _waitForSettled(doc, win, maxWaitMs = 1500, quietMs = 80) {
    return new Promise(resolve => {
      const root = doc.documentElement || doc.body;
      if (!root) {
        resolve({ settled: true });
        return;
      }
      let quietTimer = null;
      let maxTimer = null;
      const done = () => {
        obs.disconnect();
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        resolve({ settled: true });
      };
      const bump = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(done, quietMs);
      };
      const obs = new win.MutationObserver(bump);
      obs.observe(root, { childList: true, subtree: true, attributes: true });
      maxTimer = setTimeout(done, maxWaitMs);
      bump();
    });
  }

  async _checkActionable(doc, win, el) {
    if (!el || !el.isConnected) {
      return { ok: false, reason: "Element not attached to DOM" };
    }
    try {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    } catch (e) {}
    const st = win.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
      return { ok: false, reason: "Element is hidden" };
    }
    if (el.disabled || el.getAttribute?.("aria-disabled") === "true") {
      return { ok: false, reason: "Element is disabled" };
    }
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) {
      return { ok: false, reason: "Element has zero size" };
    }
    const cx = Math.max(1, Math.min((win.innerWidth || 1280) - 1, r.left + r.width / 2));
    const cy = Math.max(1, Math.min((win.innerHeight || 800) - 1, r.top + r.height / 2));
    const hit = this._hitTest(doc, cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      const blocker = hit.closest?.("button, a, [role='dialog'], dialog") || hit;
      const bRef = blocker.matches?.(INTERACTIVE_SELECTOR) ? this._getRef(blocker) : blocker.id || blocker.tagName.toLowerCase();
      const blockerControls = this._describeBlockerControls(doc, win, hit);
      const hint = blockerControls.length
        ? `. Clickable controls inside blocker: ${blockerControls.join(", ")}`
        : "";
      return {
        ok: false,
        reason: `Covered by ${bRef} "${this._label(blocker).slice(0, 40)}"${hint}`,
        blockerControls,
      };
    }
    return { ok: true, cx: Math.round(cx), cy: Math.round(cy) };
  }

  async receiveMessage(msg) {
    if (msg.name !== "OneAgent:Command") {
      return undefined;
    }
    const { cmd, args = {} } = msg.data || {};
    const win = this.contentWindow;
    const doc = win?.document;
    if (cmd === "ping") {
      return { ok: true };
    }
    if (!win || !doc) {
      return { ok: false, error: "No content document" };
    }
    try {
      if (cmd === "snapshot") {
        const scopeRoot = args.scope && args.scope !== "viewport" && args.scope !== "full"
          ? this._resolveTarget(doc, win, args.scope, false) || doc.body
          : doc.body || doc.documentElement;
        const maxChars = Number(args.max) || 1500;
        const lines = [];
        let len = 0;
        const emit = (depth, line) => {
          if (len >= maxChars) {
            return false;
          }
          const s = `${"  ".repeat(Math.min(depth, 4))}${line}`;
          lines.push(s);
          len += s.length + 1;
          return true;
        };
        const walk = (el, depth) => {
          if (!el || el.nodeType !== 1 || len >= maxChars) {
            return;
          }
          const tag = el.tagName.toLowerCase();
          if (["script", "style", "noscript", "svg", "template"].includes(tag) || el.hidden || el.getAttribute?.("aria-hidden") === "true") {
            return;
          }
          if (!args.full && !this._isInOverlay(doc, win, el) && this._isNoiseContainer(el)) {
            return;
          }
          const st = win.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden") {
            return;
          }
          const isHeading = /^h[1-6]$/.test(tag);
          const isLandmark = ["header", "nav", "main", "aside", "footer", "form", "section", "dialog"].includes(tag) || el.getAttribute?.("role") === "dialog";
          const isInteractive = el.matches?.(INTERACTIVE_SELECTOR);
          if (isHeading || isInteractive || isLandmark) {
            const label = isHeading || isInteractive ? this._label(el).slice(0, 60) : (el.getAttribute?.("aria-label") || "");
            const ref = isInteractive ? ` ${this._getRef(el)}` : "";
            const line = `${tag}${label ? ` "${label}"` : ""}${ref}`;
            if (!emit(depth, line)) {
              return;
            }
            depth += 1;
          } else if (el.children.length === 0) {
            const txt = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
            if (txt.length >= 2) {
              emit(depth, `"${txt}"`);
            }
            return;
          }
          let prevSig = "";
          let repeat = 0;
          for (const ch of el.children) {
            const sig = `${ch.tagName}:${typeof ch.className === "string" ? ch.className : ""}`;
            if (sig === prevSig && ["LI", "TR", "OPTION"].includes(ch.tagName)) {
              repeat++;
              if (repeat > 3) {
                continue;
              }
            } else {
              if (repeat > 3) {
                emit(depth, `... (+${repeat - 3} more ${prevSig.split(":")[0].toLowerCase()})`);
              }
              prevSig = sig;
              repeat = 1;
            }
            walk(ch, depth);
          }
          if (repeat > 3) {
            emit(depth, `... (+${repeat - 3} more ${prevSig.split(":")[0].toLowerCase()})`);
          }
        };
        if (scopeRoot) {
          walk(scopeRoot, 0);
        }
        return { ok: true, result: { url: doc.location?.href || "", title: doc.title || "", snapshot: lines.join("\n") } };
      }
      if (cmd === "grep") {
        const rawPat = args.pattern;
        const terms = Array.isArray(rawPat)
          ? rawPat.map(s => String(s || "").trim()).filter(Boolean)
          : [String(rawPat || "").trim()].filter(Boolean);
        if (!terms.length) {
          return { ok: false, error: "pattern required" };
        }
        const joinedPat = terms.join(" ");
        const ctxLen = Number(args.ctx) || 180;
        const maxHits = Number(args.max) || 10;
        let re = null;
        const slashRe = !Array.isArray(rawPat) && String(rawPat).match(/^\/(.+)\/([gimsuy]*)$/);
        const looksRegex = !Array.isArray(rawPat) && /(?:\||\.[\*+]|\\[dswb]|\[[^\]]+\])/i.test(joinedPat);
        if (args.regex || slashRe || looksRegex) {
          try {
            re = slashRe
              ? new RegExp(slashRe[1], slashRe[2] || "gi")
              : new RegExp(joinedPat, "gi");
          } catch (e) {
            if (args.regex) {
              return { ok: false, error: `Invalid regex: ${e.message}` };
            }
          }
        }
        if (!re && terms.length === 1) {
          re = new RegExp(terms[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
        }
        const kwTokens = joinedPat
          .toLowerCase()
          .split(/\s+/)
          .map(t => t.replace(/^[^\p{L}\p{N}$]+|[^\p{L}\p{N}]+$/gu, ""))
          .filter(t => t.length >= 2);
        const pdf = await this._extractPdfPages(win);
        if (pdf) {
          const pdfHits = [];
          for (let pi = 0; pi < pdf.pages.length && pdfHits.length < maxHits; pi++) {
            const pText = pdf.pages[pi].replace(/\s+/g, " ").trim();
            if (!pText) {
              continue;
            }
            let matchIdx = -1;
            if (re) {
              re.lastIndex = 0;
              const m = re.exec(pText);
              if (m) {
                matchIdx = m.index;
              }
            }
            if (matchIdx === -1 && kwTokens.length) {
              const low = pText.toLowerCase();
              let matchedToks = 0;
              for (const tok of kwTokens) {
                const idx = low.indexOf(tok);
                if (idx !== -1) {
                  matchedToks++;
                  if (matchIdx === -1 || idx < matchIdx) {
                    matchIdx = idx;
                  }
                }
              }
              const minNeeded = kwTokens.length <= 2 ? kwTokens.length : Math.ceil(kwTokens.length * 0.75);
              if (matchedToks < minNeeded) {
                matchIdx = -1;
              }
            }
            if (matchIdx !== -1) {
              const start = Math.max(0, matchIdx - Math.floor(ctxLen * 0.45));
              const end = Math.min(pText.length, start + ctxLen * 2);
              pdfHits.push({
                index: pdfHits.length + 1,
                page: pi + 1,
                text: pText.slice(start, end).trim(),
                inViewport: pi + 1 === pdf.curPage,
              });
            }
          }
          return {
            ok: true,
            result: {
              url: this._cleanUrl(doc.location?.href || ""),
              totalPages: pdf.numPages,
              count: pdfHits.length,
              hits: pdfHits,
            },
          };
        }
        const priceRe = /(?:CA\$|C\$|US\$|USD|CAD|EUR|GBP|€|£|\$)\s*\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2})?/;

        // Collect visible semantic blocks so multi-tag text & prices stay together
        const blockCandidates = this._queryAllDeep(
          doc,
          "article, li, tr, [class*='card'], [class*='product'], [class*='item'], p, section, dd, blockquote, h1, h2, h3, h4, div"
        );
        const scored = [];
        for (const el of blockCandidates) {
          if (el.hidden || el.getAttribute?.("aria-hidden") === "true" || el.closest?.("[aria-hidden='true']")) {
            continue;
          }
          if (!args.includeNav && !this._isInOverlay(doc, win, el) && (this._isNoiseContainer(el) || el.closest?.("nav, footer, [role='navigation'], [role='contentinfo']"))) {
            continue;
          }
          const st = win.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
            continue;
          }
          const txt = this._spacedText(el).replace(/\s+/g, " ").trim();
          if (txt.length < 6 || txt.length > 950) {
            continue;
          }
          // Skip giant wrapper divs that contain multiple product headings
          if (el.tagName === "DIV" && el.querySelectorAll("h1, h2, h3, h4").length > 2) {
            continue;
          }
          let score = 0;
          let matchIdx = -1;
          if (re) {
            re.lastIndex = 0;
            const m = re.exec(txt);
            if (m) {
              score += 10;
              matchIdx = m.index;
            }
          }
          if (kwTokens.length) {
            const low = txt.toLowerCase();
            let matchedToks = 0;
            let firstIdx = -1;
            for (const tok of kwTokens) {
              const idx = low.indexOf(tok);
              if (idx !== -1) {
                matchedToks++;
                if (firstIdx === -1 || idx < firstIdx) {
                  firstIdx = idx;
                }
              }
            }
            const minNeeded = kwTokens.length <= 2 ? kwTokens.length : Math.ceil(kwTokens.length * 0.75);
            if (matchedToks >= minNeeded) {
              score += matchedToks * 3;
              if (matchIdx === -1) {
                matchIdx = firstIdx;
              }
            }
          }
          if (score <= 0) {
            continue;
          }
          const pInfo = this._extractCardPrice(el, win, txt);
          if (pInfo) {
            score += 2.5;
          }
          if (el.closest?.("main, [role='main'], article")) {
            score += 2;
          }
          // Prefer tight, self-contained blocks over oversized wrappers
          score -= txt.length / 600;
          scored.push({ el, txt, score, matchIdx: Math.max(0, matchIdx), price: pInfo ? pInfo.rawPrice : undefined });
        }

        scored.sort((a, b) => b.score - a.score);
        const acceptedEls = [];
        const seenSnips = new Set();
        const hits = [];
        for (const cand of scored) {
          if (hits.length >= maxHits) {
            break;
          }
          if (acceptedEls.some(a => a.contains(cand.el) || cand.el.contains(a))) {
            continue;
          }
          const start = Math.max(0, cand.matchIdx - Math.floor(ctxLen * 0.45));
          const end = Math.min(cand.txt.length, start + ctxLen * 2);
          const snippet = cand.txt.slice(start, end).trim();
          const snipKey = snippet.toLowerCase().slice(0, 100);
          if (seenSnips.has(snipKey)) {
            continue;
          }
          seenSnips.add(snipKey);
          acceptedEls.push(cand.el);
          const r = cand.el.getBoundingClientRect?.();
          const inViewport = r ? (r.bottom >= 0 && r.top <= (win.innerHeight || 800)) : true;
          const headingEl = cand.el.querySelector?.("h1, h2, h3, h4") || cand.el.closest?.("section, article")?.querySelector?.("h1, h2, h3, h4");
          const linkEl = cand.el.tagName === "A" ? cand.el : cand.el.querySelector?.("a[href]");
          const interactiveEl = linkEl || (cand.el.matches?.(INTERACTIVE_SELECTOR) ? cand.el : cand.el.querySelector?.(INTERACTIVE_SELECTOR)) || cand.el.closest?.(INTERACTIVE_SELECTOR);
          hits.push({
            index: hits.length + 1,
            text: snippet,
            ...(cand.price ? { price: cand.price } : {}),
            ...(headingEl ? { heading: this._spacedText(headingEl).replace(/\s+/g, " ").slice(0, 70) } : {}),
            ...(linkEl?.href && !/^javascript:/i.test(linkEl.href) ? { url: this._cleanUrl(linkEl.href) } : {}),
            ...(interactiveEl ? { ref: this._getRef(interactiveEl) } : {}),
            inViewport,
          });
        }
        const looksSelector = !Array.isArray(rawPat) && /^[.#][a-zA-Z_-][\w-]*$/.test(joinedPat);
        return {
          ok: true,
          result: {
            url: this._cleanUrl(doc.location?.href || ""),
            count: hits.length,
            hits,
            ...(hits.length === 0 && looksSelector
              ? { hint: `"${joinedPat}" looks like a CSS selector. page.grep() searches text; use page.query("${joinedPat}") or page.products().` }
              : {}),
          },
        };
      }
      if (cmd === "outline") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el) {
          return { ok: false, error: `Element not found: ${args.target}`, suggestions: this._suggestTargets(doc, win, args.target) };
        }
        const maxDepth = Number(args.depth) || 3;
        const ser = (node, d) => {
          if (d > maxDepth || !node || node.nodeType !== 1) {
            return null;
          }
          const out = { tag: node.tagName.toLowerCase() };
          if (node.id) {
            out.id = node.id;
          }
          if (node.getAttribute?.("role")) {
            out.role = node.getAttribute("role");
          }
          if (node.matches?.(INTERACTIVE_SELECTOR)) {
            out.ref = this._getRef(node);
          }
          const directTxt = Array.from(node.childNodes)
            .filter(c => c.nodeType === 3)
            .map(c => c.nodeValue.trim())
            .filter(Boolean)
            .join(" ")
            .slice(0, 60);
          if (directTxt) {
            out.text = directTxt;
          }
          if (d < maxDepth && node.children.length) {
            out.children = Array.from(node.children).slice(0, 12).map(c => ser(c, d + 1)).filter(Boolean);
          }
          return out;
        };
        return { ok: true, result: ser(el, 0) };
      }
      if (cmd === "query") {
        const sel = String(args.selector || "");
        const max = Number(args.max) || 50;
        const fields = Array.isArray(args.fields) ? args.fields : ["text", "href"];
        const nodes = this._queryAllDeep(doc, sel).slice(0, max);
        const rows = nodes.map(el => {
          const row = { ref: this._getRef(el) };
          for (const f of fields) {
            if (f === "text") {
              row.text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200);
            } else if (f === "href") {
              row.href = el.href || el.querySelector?.("a[href]")?.href || undefined;
            } else if (f === "price") {
              const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ");
              const m = txt.match(/(?:CA\$|C\$|US\$|€|£|\$)\s*\d{1,3}(?:,\d{3})*(?:\.\d{2})?/);
              if (m) {
                row.price = m[0];
              }
            } else {
              row[f] = el.getAttribute?.(f) ?? undefined;
            }
          }
          return row;
        });
        return { ok: true, result: { count: rows.length, rows } };
      }
      if (cmd === "text") {
        const pdf = await this._extractPdfPages(win);
        const full = pdf
          ? pdf.fullText
          : (doc.body?.innerText || doc.documentElement?.textContent || "").replace(/\s+/g, " ").trim();
        const offset = Math.max(0, Number(args.offset) || 0);
        const len = Math.min(8000, Number(args.len) || 3000);
        return {
          ok: true,
          result: {
            url: doc.location?.href || "",
            ...(pdf ? { totalPages: pdf.numPages } : {}),
            totalLen: full.length,
            offset,
            text: full.slice(offset, offset + len),
          },
        };
      }
      if (cmd === "products") {
        const max = Number(args.max) || 30;
        const priceRe = /(?:(CA\$|C\$|US\$|USD|CAD|EUR|GBP|€|£|\$)\s*(\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2})|\d{1,5}(?:\.\d{2})?)|(\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2}))\s*(USD|CAD|EUR|GBP))/i;
        const priceOnlyRe = /^(?:CA\$|C\$|US\$|USD|CAD|EUR|GBP|€|£|\$|[\d.,\s/-]|from|list|price|was|save|off|each|mo|month)+$/i;
        const cards = this._queryAllDeep(doc, "article, li, [class*='card'], [class*='product'], [class*='prod'], [class*='item'], [class*='row']");
        const acceptedCards = new Set();
        const seenTitles = new Set();
        const seenUrls = new Set();
        const rows = [];
        const hasAcceptedAncestor = node => {
          let p = this._composedParent(node);
          while (p) {
            if (acceptedCards.has(p)) {
              return true;
            }
            p = this._composedParent(p);
          }
          return false;
        };
        for (const el of cards) {
          if (rows.length >= max) {
            break;
          }
          if (hasAcceptedAncestor(el)) {
            continue;
          }
          // Never treat navigation, footer, sidebar, or filter/facet/refinement bars as product cards
          if (
            this._isNoiseContainer(el) ||
            el.closest?.("nav, footer, aside, [role='navigation'], [role='complementary'], [role='contentinfo'], [class*='filter-'], [class*='filters'], [class*='facet'], [class*='refinement'], [id*='refinement'], [class*='breadcrumb']")
          ) {
            continue;
          }
          const fullTxt = this._spacedText(el).replace(/\s+/g, " ").trim();
          if (fullTxt.length < 15 || fullTxt.length > 1500) {
            continue;
          }
          // Skip wrapper containers that hold multiple distinct product headings
          const headings = el.querySelectorAll("h1, h2, h3, h4");
          if (headings.length > 3) {
            continue;
          }
          const heading = el.querySelector("h1, h2, h3, h4, [role='heading'], [class*='title']");
          const links = Array.from(el.querySelectorAll("a[href]"));
          const bestLink = links.find(a => {
            const t = this._spacedText(a).replace(/\s+/g, " ").trim();
            return t.length >= 6 && !priceOnlyRe.test(t);
          }) || links[0] || null;
          let title = this._spacedText(heading || bestLink).replace(/\s+/g, " ").trim();
          if (!title || title.length < 4 || priceOnlyRe.test(title) || !/[a-zA-Z]{2,}/.test(title)) {
            continue;
          }
          const cleanedUrl = this._cleanUrl(bestLink?.href || doc.location?.href || "");
          const urlKey = bestLink?.href ? this._canonicalProductKey(bestLink.href) : "";
          if (seenTitles.has(title.toLowerCase()) || (urlKey && seenUrls.has(urlKey))) {
            continue;
          }
          const priceInfo = this._extractCardPrice(el, win, fullTxt);
          if (!priceInfo) {
            continue;
          }
          acceptedCards.add(el);
          seenTitles.add(title.toLowerCase());
          if (urlKey) {
            seenUrls.add(urlKey);
          }
          const inStock = !/out\s*of\s*stock|sold\s*out|unavailable/i.test(fullTxt);
          rows.push({
            index: rows.length + 1,
            title: title.slice(0, 90),
            ...priceInfo,
            inStock,
            url: cleanedUrl,
            ref: this._getRef(bestLink || el),
          });
        }
        return { ok: true, result: { url: this._cleanUrl(doc.location?.href || ""), count: rows.length, rows } };
      }
      if (cmd === "observe") {
        const elements = this._collectElements(doc, win, args);
        const pdf = await this._extractPdfPages(win);
        const scrollMax = Math.max(0, Math.round((doc.documentElement?.scrollHeight || 0) - (win.innerHeight || 0)));
        if (pdf) {
          const curTxt = pdf.pages[(pdf.curPage || 1) - 1] || pdf.pages[0] || "";
          return {
            ok: true,
            result: {
              url: doc.location?.href || "",
              title: doc.title || "",
              text: `[Page ${pdf.curPage}/${pdf.numPages}]\n${curTxt}`.slice(0, 2800),
              fullText: args.brief ? undefined : pdf.fullText,
              totalPages: pdf.numPages,
              scrollY: Math.round(win.scrollY || 0),
              scrollMax,
              elements,
            },
          };
        }
        const viewportText = this._extractCleanText(doc, win, { viewportOnly: true, maxChars: 2800 });
        const fullClean = args.brief ? undefined : this._extractCleanText(doc, win, { viewportOnly: false, maxChars: 45000 });
        return {
          ok: true,
          result: {
            url: doc.location?.href || "",
            title: doc.title || "",
            text: (viewportText || fullClean || "").slice(0, 2800),
            fullText: fullClean,
            scrollY: Math.round(win.scrollY || 0),
            scrollMax,
            elements,
          },
        };
      }
      if (cmd === "locate") {
        const el = this._resolveTarget(doc, win, args.target, args.preferInput);
        return { ok: Boolean(el), result: this._metrics(el, win) };
      }
      if (cmd === "highlight") {
        const matched = this._applyHighlights(
          doc,
          win,
          args.quotes ?? args.text ?? [],
          args.scroll !== false
        );
        return { ok: true, result: { matched, url: doc.location?.href || "" } };
      }
      if (cmd === "clearHighlights") {
        this._clearHighlights(doc, win);
        return { ok: true };
      }
      if (cmd === "annotateSom") {
        return { ok: true, result: { marks: this._annotateSom(doc, win) } };
      }
      if (cmd === "clearSom") {
        this._clearSom(doc);
        return { ok: true };
      }
      if (cmd === "waitForSettled") {
        return { ok: true, result: await this._waitForSettled(doc, win, args.maxWaitMs, args.quietMs) };
      }
      if (cmd === "click") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el) {
          return { ok: false, error: `Element not found: ${args.target}`, suggestions: this._suggestTargets(doc, win, args.target) };
        }
        const check = await this._checkActionable(doc, win, el);
        if (!check.ok && args.force !== true) {
          return {
            ok: false,
            error: `Element not actionable: ${check.reason}`,
            blockerControls: check.blockerControls,
          };
        }
        const m = this._metrics(el, win);
        const x = check.cx ?? m.cx;
        const y = check.cy ?? m.cy;
        if (args.trusted !== false) {
          try {
            const res = await this._input.click(x, y, {
              button: args.button,
              double: args.double,
              ctrl: args.ctrl,
              alt: args.alt,
              shift: args.shift,
              meta: args.meta,
            });
            return { ok: true, result: { ...m, prevented: res.prevented, trusted: true } };
          } catch (e) {}
        }
        if (typeof el.doCommand === "function") {
          el.doCommand();
        } else {
          el.click?.();
        }
        return { ok: true, result: { ...m, trusted: false } };
      }
      if (cmd === "hover") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el) {
          return { ok: false, error: `Element not found: ${args.target}`, suggestions: this._suggestTargets(doc, win, args.target) };
        }
        const m = this._metrics(el, win);
        m.cursor = "pointer";
        try {
          await this._input.moveTo(m.cx, m.cy);
        } catch (e) {}
        return { ok: true, result: m };
      }
      if (cmd === "type") {
        const el = this._resolveTarget(doc, win, args.target, true);
        if (!el) {
          return { ok: false, error: `Input not found: ${args.target}` };
        }
        if (this._classify(el) !== "text") {
          return {
            ok: false,
            error: `Target ${args.target} (<${el.tagName?.toLowerCase()}> "${this._label(el).slice(0, 40)}") is not a text input`,
            suggestions: this._suggestTargets(doc, win, "search"),
          };
        }
        const m = this._metrics(el, win);
        m.cursor = "text";
        const text = String(args.text ?? "");
        const readVal = () => (el.isContentEditable ? el.textContent : el.value || "");
        try {
          if (doc.activeElement !== el) {
            await this._input.click(m.cx, m.cy);
          }
          if (args.clear !== false && readVal()) {
            await this._input.clearFocused();
          }
          await this._input.typeText(text, { delayMs: args.delayMs });
          if (args.submit) {
            await this._input.pressKey("Enter");
          }
          return { ok: true, result: { ...m, value: readVal(), typed: text.length, trusted: true } };
        } catch (e) {
          const nextVal = args.clear === false ? readVal() + text : text;
          if (el.isContentEditable) {
            el.textContent = nextVal;
          } else {
            const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
            const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
            if (desc?.set) {
              desc.set.call(el, nextVal);
            } else {
              el.value = nextVal;
            }
          }
          el.dispatchEvent(new win.Event("input", { bubbles: true }));
          el.dispatchEvent(new win.Event("change", { bubbles: true }));
          if (args.submit && el.form) {
            el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
          }
          return { ok: true, result: { ...m, value: readVal(), typed: text.length, trusted: false } };
        }
      }
      if (cmd === "pressKey") {
        const key = String(args.key || "Enter");
        const chord = [
          args.ctrl ? "Control" : "",
          args.alt ? "Alt" : "",
          args.shift ? "Shift" : "",
          args.meta ? "Meta" : "",
          key,
        ].filter(Boolean).join("+");
        try {
          const res = await this._input.pressChord(chord, { holdMs: args.holdMs });
          return { ok: true, result: { key, consumed: res.consumed, trusted: true } };
        } catch (e) {
          return { ok: false, error: e?.message || String(e) };
        }
      }
      if (cmd === "select") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el || el.tagName?.toLowerCase() !== "select") {
          return { ok: false, error: `Select element not found: ${args.target}` };
        }
        const m = this._metrics(el, win);
        const want = String(args.value ?? "").toLowerCase();
        const opt = Array.from(el.options).find(
          o => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want
        );
        if (!opt) {
          return { ok: false, error: `Option not found: ${args.value}` };
        }
        el.value = opt.value;
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
        el.dispatchEvent(new win.Event("change", { bubbles: true }));
        return { ok: true, result: { ...m, value: el.value } };
      }
      if (cmd === "check") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el) {
          return { ok: false, error: `Element not found: ${args.target}`, suggestions: this._suggestTargets(doc, win, args.target) };
        }
        const m = this._metrics(el, win);
        const readState = () => Boolean(el.checked ?? el.pressed ?? (el.getAttribute?.("aria-checked") === "true"));
        const cur = readState();
        const want = typeof args.checked === "boolean" ? args.checked : !cur;
        if (cur !== want) {
          try {
            const check = await this._checkActionable(doc, win, el);
            await this._input.click(check.cx ?? m.cx, check.cy ?? m.cy);
          } catch (e) {
            el.click?.();
          }
          if (readState() !== want) {
            el.click?.();
          }
        }
        return { ok: true, result: { ...m, checked: readState() } };
      }
      if (cmd === "scroll") {
        const dir = args.dir;
        let dy = 420;
        if (typeof dir === "number") {
          dy = dir;
        } else if (dir === "up") {
          dy = -420;
        } else if (dir === "top") {
          dy = -win.scrollY;
        } else if (dir === "bottom") {
          dy = (doc.documentElement?.scrollHeight || 2000) - win.scrollY;
        }
        const dx = Number(args.deltaX) || 0;
        const beforeY = Math.round(win.scrollY || 0);
        try {
          if (args.container) {
            const cel = this._resolveTarget(doc, win, args.container, false);
            const r = cel?.getBoundingClientRect();
            if (r) {
              const cBeforeY = Math.round(cel.scrollTop || 0);
              await this._input.wheel(r.left + r.width / 2, r.top + r.height / 2, dx, dy);
              await new Promise(res => setTimeout(res, 60));
              if (dy !== 0 && Math.abs(Math.round(cel.scrollTop || 0) - cBeforeY) < 2) {
                cel.scrollBy?.({ top: dy, left: dx, behavior: "instant" });
                await new Promise(res => setTimeout(res, 40));
              }
              return { ok: true, result: { scrollY: Math.round(cel.scrollTop), scrollX: Math.round(cel.scrollLeft), trusted: true } };
            }
          }
          await this._input.wheel(
            (win.innerWidth || 800) / 2,
            (win.innerHeight || 600) / 2,
            dx,
            dy
          );
        } catch (e) {
          if (args.container) {
            const cel = this._resolveTarget(doc, win, args.container, false);
            cel?.scrollBy?.({ top: dy, left: 0, behavior: "instant" });
          } else {
            win.scrollBy({ top: dy, left: 0, behavior: "instant" });
          }
        }
        await new Promise(r => setTimeout(r, 60));
        if (!args.container && dy !== 0 && Math.round(win.scrollY || 0) === beforeY) {
          win.scrollBy({ top: dy, left: dx, behavior: "instant" });
          await new Promise(r => setTimeout(r, 40));
        }
        const scrollMax = Math.max(0, Math.round((doc.documentElement?.scrollHeight || 0) - (win.innerHeight || 0)));
        const curY = Math.round(win.scrollY || 0);
        return {
          ok: true,
          result: {
            scrollY: curY,
            scrollX: Math.round(win.scrollX || 0),
            scrollMax,
            atBottom: curY >= scrollMax - 8,
            viewportText: this._extractCleanText(doc, win, { viewportOnly: true, maxChars: 900 }),
            elements: this._collectElements(doc, win, { scope: "viewport", brief: true }).slice(0, 8),
          },
        };
      }
      if (cmd === "blindFill") {
        const pw = this._queryAllDeep(doc, "input[type='password']")[0];
        if (!pw) {
          return { ok: false, error: "No password field" };
        }
        const user = this._queryAllDeep(
          doc,
          "input[type='email'], input[type='text'], input[autocomplete='username'], input:not([type])"
        ).find(i => i.compareDocumentPosition(pw) & 4);
        const fill = async (el, v) => {
          const m = this._metrics(el, win);
          await this._input.click(m.cx, m.cy);
          await this._input.clearFocused();
          await this._input.typeText(String(v ?? ""), { delayMs: 4 });
        };
        try {
          if (user && args.username) {
            await fill(user, args.username);
          }
          await fill(pw, args.password);
          if (args.submit) {
            await this._input.pressKey("Enter");
          }
          return { ok: true, result: { trusted: true } };
        } catch (e) {
          const setVal = (el, v) => {
            const d = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value");
            d.set.call(el, v);
            el.dispatchEvent(new win.Event("input", { bubbles: true }));
            el.dispatchEvent(new win.Event("change", { bubbles: true }));
          };
          if (user && args.username) {
            setVal(user, args.username);
          }
          setVal(pw, args.password);
          if (args.submit) {
            if (pw.form?.requestSubmit) {
              pw.form.requestSubmit();
            } else {
              pw.form?.submit();
            }
          }
          return { ok: true, result: { trusted: false } };
        }
      }
      if (cmd === "drag") {
        const ptFor = t => {
          if (t && typeof t === "object" && typeof t.x === "number" && typeof t.y === "number") {
            return { el: doc.elementFromPoint(t.x, t.y), x: Math.round(t.x), y: Math.round(t.y) };
          }
          const el = this._resolveTarget(doc, win, t, false);
          if (!el) {
            return null;
          }
          const m = this._metrics(el, win);
          return { el, x: m.cx, y: m.cy };
        };
        const a = ptFor(args.from);
        const b = ptFor(args.to);
        if (!a || !b) {
          return { ok: false, error: `Drag ${!a ? "source" : "target"} not found` };
        }
        const beforeParent = a.el?.parentElement;
        const opts = { steps: args.steps, holdMs: args.holdMs };
        let res;
        try {
          const html5 =
            args.html5 === true ||
            (args.html5 !== false && NativeInput.isHtml5Draggable(a.el));
          if (html5) {
            res = await this._input.html5Drag(a, b, opts);
            if (res.fallback) {
              res = await this._input.pointerDrag(a, b, opts);
            }
          } else {
            res = await this._input.pointerDrag(a, b, opts);
          }
        } catch (e) {
          return { ok: false, error: e?.message || String(e), from: [a.x, a.y], to: [b.x, b.y] };
        }
        return {
          ok: true,
          result: {
            from: [a.x, a.y],
            to: [b.x, b.y],
            html5: Boolean(res.html5),
            dragStarted: res.dragStarted,
            dropped: res.dropped,
            dropAccepted: res.dropAccepted,
            types: res.types,
            moved: a.el ? a.el.parentElement !== beforeParent : undefined,
            trusted: true,
          },
        };
      }
      if (cmd === "console") {
        const storage = Cc["@mozilla.org/consoleAPI-storage;1"]
          ?.getService(Ci.nsIConsoleAPIStorage);
        const innerId = win.windowUtils?.currentInnerWindowID ?? win.windowGlobalChild?.innerWindowId;
        let msgs = (innerId && storage?.getEvents?.(innerId)) || [];
        if (!msgs.length) {
          msgs = storage?.getEvents?.() || [];
        }
        const level = args.level;
        const since = Number(args.since) || 0;
        const max = Number(args.max) || 30;
        const filtered = msgs
          .filter(m => (!level || m.level === level) && (m.timeStamp || 0) >= since)
          .slice(-max)
          .map(m => ({
            level: m.level,
            ts: m.timeStamp,
            text: Array.from(m.arguments || []).map(a => String(a)).join(" ").slice(0, 240),
          }));
        return { ok: true, result: filtered };
      }
      if (cmd === "mouse" || cmd === "pointer") {
        let x = Number(args.x);
        let y = Number(args.y);
        if (typeof args.x === "string" && !Number.isFinite(x)) {
          const el = this._resolveTarget(doc, win, args.x, false);
          if (!el) {
            return { ok: false, error: `Target not found: ${args.x}` };
          }
          const m = this._metrics(el, win);
          x = m.cx;
          y = m.cy;
        } else {
          x = Math.round(x || 0);
          y = Math.round(y || 0);
        }
        const o = {
          button: args.button,
          ctrl: args.ctrl,
          alt: args.alt,
          shift: args.shift,
          meta: args.meta,
          pressure: args.pressure,
        };
        try {
          if (args.op === "move") {
            await this._input.moveTo(x, y, { steps: args.steps, pressure: args.pressure });
          } else if (args.op === "down") {
            await this._input.down(x, y, o);
          } else if (args.op === "up") {
            await this._input.up(x, y, o);
          } else if (args.op === "click") {
            await this._input.click(x, y, { ...o, double: args.double });
          } else if (args.op === "wheel") {
            await this._input.wheel(x, y, Number(args.deltaX) || 0, Number(args.deltaY) || 300);
          } else {
            return { ok: false, error: `Unknown pointer op: ${args.op}` };
          }
        } catch (e) {
          return { ok: false, error: e?.message || String(e) };
        }
        return { ok: true, result: { op: args.op, x, y, trusted: true } };
      }
      if (cmd === "typeChars") {
        const text = String(args.text ?? "");
        const el = args.target ? this._resolveTarget(doc, win, args.target, true) : doc.activeElement;
        if (!el || (el === doc.body && args.target)) {
          const swapped = args.target && text ? this._resolveTarget(doc, win, text, true) : null;
          const swapHint = swapped && swapped !== doc.body
            ? ` Did you swap arguments? "${text}" matches ${this._getRef(swapped)} — usage: page.type(target, text).`
            : "";
          return {
            ok: false,
            error: `Input not found: ${args.target || "(no focused element)"}${swapHint}`,
            suggestions: args.target ? this._suggestTargets(doc, win, args.target) : undefined,
          };
        }
        if (this._classify(el) !== "text") {
          return {
            ok: false,
            error: `Target ${args.target || el.tagName} (<${el.tagName?.toLowerCase()}> "${this._label(el).slice(0, 40)}") is not a text input. Refresh refs with page.snapshot() or activeTab.elements.`,
            suggestions: this._suggestTargets(doc, win, "search"),
          };
        }
        if (args.target) {
          const check = await this._checkActionable(doc, win, el);
          if (!check.ok && args.force !== true) {
            return { ok: false, error: `Input not actionable: ${check.reason}` };
          }
        }
        const readVal = () => (el.isContentEditable ? el.textContent : el.value || "");
        const setNativeVal = next => {
          if (el.isContentEditable) {
            el.textContent = next;
          } else {
            const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
            const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
            if (desc?.set) {
              desc.set.call(el, next);
            } else {
              el.value = next;
            }
          }
          el.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
          el.dispatchEvent(new win.Event("change", { bubbles: true }));
        };
        const submitForm = () => {
          if (!args.submit) {
            return;
          }
          if (el.form?.requestSubmit) {
            el.form.requestSubmit();
          } else if (el.form?.submit) {
            el.form.submit();
          }
        };
        const beforeVal = readVal();
        let trusted = true;
        try {
          if (el !== doc.activeElement) {
            const m = this._metrics(el, win);
            await this._input.click(m.cx, m.cy);
            if (doc.activeElement !== el) {
              el.focus?.({ preventScroll: true });
            }
          }
          if (args.clear && readVal()) {
            await this._input.clearFocused();
            if (readVal()) {
              setNativeVal("");
            }
          }
          await this._input.typeText(text, { delayMs: args.delayMs });
          const afterVal = readVal();
          // Verify typing actually landed (background tabs can drop TIP keys if OS window lacks focus)
          if (text.length > 0 && afterVal === beforeVal) {
            const expected = (args.clear ? "" : beforeVal) + text;
            setNativeVal(expected);
            trusted = false;
          }
          if (args.submit) {
            let submitted = false;
            const onSub = () => {
              submitted = true;
            };
            if (el.form) {
              el.form.addEventListener("submit", onSub, { once: true, capture: true });
            }
            try {
              if (trusted) {
                await this._input.pressKey("Enter");
              }
              if (!submitted && el.form && (!trusted || !win.document.hasFocus())) {
                submitForm();
              }
            } finally {
              el.form?.removeEventListener("submit", onSub, { capture: true });
            }
          }
          return { ok: true, result: { typed: text.length, value: readVal(), trusted } };
        } catch (e) {
          if (!el.isContentEditable && "value" in el) {
            const next = (args.clear ? "" : el.value || "") + text;
            setNativeVal(next);
            submitForm();
            return { ok: true, result: { typed: text.length, value: readVal(), trusted: false } };
          }
          return { ok: false, error: e?.message || String(e) };
        }
      }
      if (cmd === "pressChord") {
        try {
          const res = await this._input.pressChord(args.chord, { holdMs: args.holdMs });
          return { ok: true, result: { chord: args.chord, consumed: res.consumed, trusted: true } };
        } catch (e) {
          return { ok: false, error: e?.message || String(e) };
        }
      }
      if (cmd === "keyState") {
        try {
          const res = await this._input.keyState(args.key, Boolean(args.down));
          return { ok: true, result: { ...res, trusted: true } };
        } catch (e) {
          return { ok: false, error: e?.message || String(e) };
        }
      }
      if (cmd === "slider") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el || el.type !== "range") {
          return { ok: false, error: `Range input not found: ${args.target}` };
        }
        const m = this._metrics(el, win);
        const r = el.getBoundingClientRect();
        const min = parseFloat(el.min || "0") || 0;
        const max = parseFloat(el.max || "100") || 100;
        const step = parseFloat(el.step || "1") || 1;
        const want = Number(args.value);
        const clamp01 = v => Math.max(0, Math.min(1, v));
        const pad = Math.min(12, r.width / 6);
        const track = Math.max(1, r.width - 2 * pad);
        const fracFor = v => clamp01((v - min) / (max - min || 1));
        const xFor = v => Math.round(r.left + pad + fracFor(v) * track);
        try {
          await this._input.pointerDrag(
            { x: xFor(parseFloat(el.value)), y: m.cy },
            { x: xFor(want), y: m.cy },
            { steps: 16, holdMs: 60 }
          );
        } catch (e) {}
        const got = parseFloat(el.value);
        if (Math.abs(got - want) > step / 2 + 0.0001) {
          const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value");
          desc.set.call(el, String(want));
          el.dispatchEvent(new win.Event("input", { bubbles: true }));
          el.dispatchEvent(new win.Event("change", { bubbles: true }));
        }
        return { ok: true, result: { value: el.value, trusted: Math.abs(got - want) <= step / 2 + 0.0001 } };
      }
      if (cmd === "eval") {
        const sb = Cu.Sandbox(win.document.nodePrincipal, {
          sandboxPrototype: Cu.waiveXrays(win),
          wantXrays: false,
        });
        const val = await Cu.evalInSandbox(`(async () => { ${args.code}\n })()`, sb);
        let safeVal = null;
        try {
          safeVal = JSON.parse(JSON.stringify(val ?? null));
        } catch (e) {
          safeVal = String(val);
        }
        return { ok: true, result: safeVal };
      }
      return { ok: false, error: `Unknown command: ${cmd}` };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }
}
