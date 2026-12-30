/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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

export class OneAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._elToRef = new WeakMap();
    this._refToEl = new Map();
    this._refFingerprints = new Map();
    this._styledWins = new WeakSet();
    this._highlightRanges = new WeakMap();
    this._nextId = 0;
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

  _pruneRefs() {
    for (const [ref, el] of this._refToEl) {
      if (!el || !el.isConnected) {
        this._refToEl.delete(ref);
      }
    }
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
    this._pruneRefs();
    const nodes = this._queryAllDeep(doc, INTERACTIVE_SELECTOR);
    const scope = opts.scope || "full";
    const queryFilter = opts.query ? String(opts.query).toLowerCase() : "";
    const maxCount = opts.brief ? 30 : 100;
    const inView = [];
    const offView = [];

    for (const el of nodes) {
      const st = win.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 && r.height < 2) {
        continue;
      }
      const visible =
        win.innerHeight <= 0 ||
        (r.bottom >= 0 && r.top <= win.innerHeight && r.right >= 0 && r.left <= win.innerWidth);
      if (scope === "viewport" && !visible) {
        continue;
      }
      const label = this._label(el);
      const tag = el.tagName.toLowerCase();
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
      if (tag === "a" && el.href) {
        item.href = String(el.href).slice(0, 120);
      } else if ((tag === "input" || tag === "textarea" || tag === "select") && el.value) {
        item.value = tag === "input" && el.type === "password" ? "••••" : String(el.value).slice(0, 60);
      }
      if (tag === "select" && el.options?.length) {
        item.options = Array.from(el.options)
          .slice(0, 12)
          .map(o => o.text?.trim() || o.value);
      }
      (visible ? inView : offView).push(item);
    }

    const ordered = [...inView, ...offView];
    // Float interactive elements inside an active modal/overlay to the front
    const modalPrio = item => {
      const el = this._refToEl.get(item.ref);
      return el && this._isInOverlay(doc, win, el) ? 1 : 0;
    };
    ordered.sort((a, b) => modalPrio(b) - modalPrio(a));
    return ordered.slice(0, maxCount);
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
    const str = String(target).trim();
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
    if (str.startsWith("@e")) {
      this._collectElements(doc, win, { scope: "full" });
      if (this._refToEl.has(str)) {
        return this._refToEl.get(str);
      }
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
      marks.push({ ref: item.ref, tag: item.tag, label: item.label, ...(item.value ? { value: item.value } : {}) });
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
        win.clearTimeout(quietTimer);
        win.clearTimeout(maxTimer);
        resolve({ settled: true });
      };
      const bump = () => {
        win.clearTimeout(quietTimer);
        quietTimer = win.setTimeout(done, quietMs);
      };
      const obs = new win.MutationObserver(bump);
      obs.observe(root, { childList: true, subtree: true, attributes: true });
      maxTimer = win.setTimeout(done, maxWaitMs);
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
          if (["script", "style", "noscript", "svg", "template"].includes(tag) || el.hidden) {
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
        const pattern = String(args.pattern || "");
        if (!pattern) {
          return { ok: false, error: "pattern required" };
        }
        const ctxLen = Number(args.ctx) || 120;
        const maxHits = Number(args.max) || 10;
        let re;
        try {
          re = args.regex ? new RegExp(pattern, "gi") : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
        } catch (e) {
          return { ok: false, error: `Invalid regex: ${e.message}` };
        }
        const hits = [];
        const visitRoot = root => {
          const walker = doc.createTreeWalker(root, 4);
          let n;
          while ((n = walker.nextNode()) && hits.length < maxHits) {
            const pe = n.parentElement;
            if (!pe || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(pe.tagName)) {
              continue;
            }
            const val = n.nodeValue || "";
            re.lastIndex = 0;
            const m = re.exec(val);
            if (!m) {
              continue;
            }
            const start = Math.max(0, m.index - ctxLen);
            const end = Math.min(val.length, m.index + m[0].length + ctxLen);
            const r = pe.getBoundingClientRect?.();
            const offscreen = r ? (r.bottom < 0 || r.top > win.innerHeight) : false;
            const headingEl = pe.closest("section, article, main, div")?.querySelector?.("h1, h2, h3, h4");
            const interactiveEl = pe.closest(INTERACTIVE_SELECTOR) || pe.querySelector?.(INTERACTIVE_SELECTOR);
            hits.push({
              text: val.slice(start, end).replace(/\s+/g, " ").trim(),
              ...(headingEl ? { heading: headingEl.textContent?.trim()?.slice(0, 60) } : {}),
              ...(interactiveEl ? { ref: this._getRef(interactiveEl) } : {}),
              offscreen,
            });
          }
          for (const el of root.querySelectorAll?.("*") || []) {
            if (el.shadowRoot && hits.length < maxHits) {
              visitRoot(el.shadowRoot);
            }
          }
        };
        visitRoot(doc.body || doc.documentElement);
        return { ok: true, result: { url: doc.location?.href || "", count: hits.length, hits } };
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
        const full = (doc.body?.innerText || doc.documentElement?.textContent || "").replace(/\s+/g, " ").trim();
        const offset = Math.max(0, Number(args.offset) || 0);
        const len = Math.min(8000, Number(args.len) || 3000);
        return {
          ok: true,
          result: {
            url: doc.location?.href || "",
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
          const fullTxt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          if (fullTxt.length < 15 || fullTxt.length > 900) {
            continue;
          }
          // Skip wrapper containers that hold multiple distinct product headings
          const headings = el.querySelectorAll("h1, h2, h3, h4");
          if (headings.length > 2) {
            continue;
          }
          const heading = el.querySelector("h1, h2, h3, h4, [role='heading'], [class*='title']");
          const links = Array.from(el.querySelectorAll("a[href]"));
          const bestLink = links.find(a => {
            const t = (a.textContent || "").replace(/\s+/g, " ").trim();
            return t.length >= 6 && !priceOnlyRe.test(t);
          }) || links[0] || null;
          let title = (heading?.textContent || bestLink?.textContent || "").replace(/\s+/g, " ").trim();
          if (!title || title.length < 4 || priceOnlyRe.test(title) || !/[a-zA-Z]{2,}/.test(title)) {
            continue;
          }
          const cleanedUrl = this._cleanUrl(bestLink?.href || doc.location?.href || "");
          const urlKey = bestLink?.href ? this._canonicalProductKey(bestLink.href) : "";
          if (seenTitles.has(title.toLowerCase()) || (urlKey && seenUrls.has(urlKey))) {
            continue;
          }
          // Extract visible non-strikethrough price
          let priceInfo = null;
          for (const node of el.querySelectorAll("span, strong, b, div, p, em")) {
            if (node.closest("del, s, strike")) {
              continue;
            }
            const st = win.getComputedStyle(node);
            if (st.textDecorationLine?.includes("line-through")) {
              continue;
            }
            const nt = (node.textContent || "").trim();
            if (nt.length > 40 || /per\s+month|\/mo\b/i.test(nt)) {
              continue;
            }
            const m = nt.match(priceRe);
            if (m) {
              const raw = m[0].trim();
              const num = Number((m[2] || m[3] || "").replace(/[,\s]/g, ""));
              const sym = (m[1] || m[4] || "").toUpperCase();
              const cur = /CA\$|C\$|CAD/.test(sym) ? "CAD" : /US\$|USD/.test(sym) ? "USD" : /€|EUR/.test(sym) ? "EUR" : /£|GBP/.test(sym) ? "GBP" : /\busd\b/i.test(fullTxt) ? "USD" : /\bcad\b/i.test(fullTxt) ? "CAD" : "$";
              if (Number.isFinite(num) && num > 0) {
                priceInfo = { price: num, currency: cur, rawPrice: raw };
                break;
              }
            }
          }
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
        const bodyText = (doc.body?.innerText || doc.documentElement?.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        return {
          ok: true,
          result: {
            url: doc.location?.href || "",
            title: doc.title || "",
            text: bodyText.slice(0, 3600),
            fullText: args.brief ? undefined : bodyText.slice(0, 15000),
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
        try {
          if (args.container) {
            const cel = this._resolveTarget(doc, win, args.container, false);
            const r = cel?.getBoundingClientRect();
            if (r) {
              await this._input.wheel(r.left + r.width / 2, r.top + r.height / 2, dx, dy);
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
        return { ok: true, result: { scrollY: Math.round(win.scrollY), scrollX: Math.round(win.scrollX) } };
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
      if (cmd === "mouse" || cmd === "pointer") {
        const x = Math.round(Number(args.x) || 0);
        const y = Math.round(Number(args.y) || 0);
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
