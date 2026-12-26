/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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
      el.value?.toString()?.slice(0, 40) ||
      el.getAttribute?.("alt") ||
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

    return [...inView, ...offView].slice(0, maxCount);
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
    return (
      partial ||
      (preferInput ? this._queryAllDeep(doc, "input, textarea, [contenteditable='true']")[0] || null : null)
    );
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

  _annotateSom(doc, win) {
    this._clearSom(doc);
    const items = this._collectElements(doc, win, { scope: "viewport" }).slice(0, 60);
    const root = doc.documentElement || doc.body;
    if (!root || !items.length) {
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
    const marks = [];
    items.forEach((item, idx) => {
      const el = this._refToEl.get(item.ref);
      if (!el) {
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) {
        return;
      }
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
      tag.style.left = `${Math.max(0, Math.round(r.left))}px`;
      tag.style.top = `${Math.max(0, Math.round(r.top) - 14)}px`;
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
    const hit = doc.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      const blocker = hit.closest?.("button, a, [role='dialog'], dialog") || hit;
      const bRef = blocker.matches?.(INTERACTIVE_SELECTOR) ? this._getRef(blocker) : blocker.id || blocker.tagName.toLowerCase();
      return {
        ok: false,
        reason: `Covered by ${bRef} "${this._label(blocker).slice(0, 40)}"`,
      };
    }
    return { ok: true, cx: Math.round(cx), cy: Math.round(cy) };
  }

  _sendChord(win, chord) {
    const utils = win.windowUtils;
    if (!utils) {
      return false;
    }
    const parts = String(chord || "Enter").split("+").map(s => s.trim()).filter(Boolean);
    const key = parts.pop() || "Enter";
    let mods = 0;
    for (const p of parts) {
      const pl = p.toLowerCase();
      if (pl === "ctrl" || pl === "control") {
        mods |= 2;
      } else if (pl === "alt" || pl === "option") {
        mods |= 1;
      } else if (pl === "shift") {
        mods |= 4;
      } else if (pl === "meta" || pl === "cmd" || pl === "command") {
        mods |= 8;
      }
    }
    const keyMap = {
      Enter: 13, Escape: 27, Esc: 27, Tab: 9, Backspace: 8, Delete: 46,
      ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
      Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32, " ": 32,
    };
    const kc = keyMap[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const cc = key.length === 1 ? key.charCodeAt(0) : (key === "Space" ? 32 : 0);
    utils.sendKeyEvent("keydown", kc, cc, mods);
    utils.sendKeyEvent("keypress", kc, cc, mods);
    utils.sendKeyEvent("keyup", kc, cc, mods);
    return true;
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
          }
          let prevSig = "";
          let repeat = 0;
          for (const ch of el.children) {
            const sig = `${ch.tagName}:${ch.className || ""}`;
            if (sig === prevSig && ch.tagName === "LI") {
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
        const cards = this._queryAllDeep(doc, "article, li, [class*='card'], [class*='product'], [class*='prod'], [class*='item'], [class*='row']");
        const seen = new Set();
        const rows = [];
        for (const el of cards) {
          if (rows.length >= max) {
            break;
          }
          const fullTxt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          if (fullTxt.length < 10 || fullTxt.length > 600) {
            continue;
          }
          const heading = el.querySelector("h1, h2, h3, h4, [class*='title']");
          const link = el.querySelector("a[href]");
          const title = (heading?.textContent || link?.textContent || "").replace(/\s+/g, " ").trim();
          if (!title || seen.has(title.toLowerCase())) {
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
          seen.add(title.toLowerCase());
          const inStock = !/out\s*of\s*stock|sold\s*out|unavailable/i.test(fullTxt);
          rows.push({
            title: title.slice(0, 120),
            ...priceInfo,
            inStock,
            url: link?.href || doc.location?.href || "",
            ref: this._getRef(link || el),
          });
        }
        return { ok: true, result: { url: doc.location?.href || "", count: rows.length, rows } };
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
          return { ok: false, error: `Element not actionable: ${check.reason}` };
        }
        const m = this._metrics(el, win);
        el.focus?.();
        const utils = win.windowUtils;
        const btn = args.button === "right" ? 2 : args.button === "middle" ? 1 : 0;
        const clicks = args.double ? 2 : 1;
        if (utils && args.trusted !== false) {
          try {
            utils.sendMouseEvent("mousemove", m.cx, m.cy, 0, 0, 0);
            for (let c = 1; c <= clicks; c++) {
              utils.sendMouseEvent("mousedown", m.cx, m.cy, btn, c, 0);
              utils.sendMouseEvent("mouseup", m.cx, m.cy, btn, c, 0);
            }
            return { ok: true, result: m };
          } catch (e) {}
        }
        if (typeof el.doCommand === "function") {
          el.doCommand();
        } else {
          el.click?.();
        }
        return { ok: true, result: m };
      }
      if (cmd === "hover") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el) {
          return { ok: false, error: `Element not found: ${args.target}`, suggestions: this._suggestTargets(doc, win, args.target) };
        }
        const m = this._metrics(el, win);
        m.cursor = "pointer";
        const utils = win.windowUtils;
        try {
          utils?.sendMouseEvent("mousemove", m.cx, m.cy, 0, 0, 0);
        } catch (e) {}
        for (const t of ["pointerover", "mouseover", "mouseenter"]) {
          el.dispatchEvent(new win.MouseEvent(t, { bubbles: t !== "mouseenter", view: win, clientX: m.cx, clientY: m.cy }));
        }
        return { ok: true, result: m };
      }
      if (cmd === "type") {
        const el = this._resolveTarget(doc, win, args.target, true);
        if (!el) {
          return { ok: false, error: `Input not found: ${args.target}` };
        }
        const m = this._metrics(el, win);
        m.cursor = "text";
        el.focus?.();
        const text = String(args.text ?? "");
        const nextVal = args.clear === false ? (el.isContentEditable ? el.textContent : el.value || "") + text : text;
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
        if (args.submit) {
          const utils = win.windowUtils;
          if (utils) {
            try {
              utils.sendKeyEvent("keydown", 13, 0, 0);
              utils.sendKeyEvent("keypress", 13, 0, 0);
              utils.sendKeyEvent("keyup", 13, 0, 0);
            } catch (e) {}
          }
          if (el.form) {
            if (el.form.requestSubmit) {
              el.form.requestSubmit();
            } else {
              el.form.submit();
            }
          }
        }
        return { ok: true, result: m };
      }
      if (cmd === "pressKey") {
        const utils = win.windowUtils;
        const key = String(args.key || "Enter");
        const keyMap = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Space: 32 };
        const kc = keyMap[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
        const cc = key.length === 1 ? key.charCodeAt(0) : 0;
        let mods = 0;
        if (args.ctrl) {
          mods |= 2;
        }
        if (args.alt) {
          mods |= 1;
        }
        if (args.shift) {
          mods |= 4;
        }
        if (args.meta) {
          mods |= 8;
        }
        if (utils) {
          utils.sendKeyEvent("keydown", kc, cc, mods);
          utils.sendKeyEvent("keypress", kc, cc, mods);
          utils.sendKeyEvent("keyup", kc, cc, mods);
          return { ok: true, result: { key } };
        }
        return { ok: false, error: "windowUtils unavailable" };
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
        const cur = Boolean(el.checked ?? el.pressed ?? (el.getAttribute?.("aria-checked") === "true"));
        const want = typeof args.checked === "boolean" ? args.checked : !cur;
        if (cur !== want) {
          el.click?.();
        }
        return { ok: true, result: { ...m, checked: want } };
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
        if (args.container) {
          const cel = this._resolveTarget(doc, win, args.container, false);
          cel?.scrollBy?.({ top: dy, left: 0, behavior: "instant" });
        } else {
          win.scrollBy({ top: dy, left: 0, behavior: "instant" });
        }
        return { ok: true, result: { scrollY: Math.round(win.scrollY) } };
      }
      if (cmd === "blindFill") {
        const setVal = (el, v) => {
          const d = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value");
          d.set.call(el, v);
          el.dispatchEvent(new win.Event("input", { bubbles: true }));
          el.dispatchEvent(new win.Event("change", { bubbles: true }));
        };
        const pw = this._queryAllDeep(doc, "input[type='password']")[0];
        if (!pw) {
          return { ok: false, error: "No password field" };
        }
        const user = this._queryAllDeep(
          doc,
          "input[type='email'], input[type='text'], input[autocomplete='username'], input:not([type])"
        ).find(i => i.compareDocumentPosition(pw) & 4);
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
        return { ok: true };
      }
      if (cmd === "drag") {
        const ptFor = t => {
          if (t && typeof t === "object" && typeof t.x === "number" && typeof t.y === "number") {
            return { el: doc.elementFromPoint(t.x, t.y), cx: Math.round(t.x), cy: Math.round(t.y) };
          }
          const el = this._resolveTarget(doc, win, t, false);
          if (!el) {
            return null;
          }
          const m = this._metrics(el, win);
          return { el, cx: m.cx, cy: m.cy };
        };
        const a = ptFor(args.from);
        const b = ptFor(args.to);
        if (!a || !b) {
          return { ok: false, error: `Drag ${!a ? "source" : "target"} not found` };
        }
        const utils = win.windowUtils;
        const steps = Math.max(4, Math.min(30, Number(args.steps) || 12));
        const holdMs = Math.max(0, Math.min(400, Number(args.holdMs) || 60));
        const sleep = ms => new Promise(r => win.setTimeout(r, ms));
        const beforeParent = a.el?.parentElement;
        if (utils) {
          try {
            utils.sendMouseEvent("mousemove", a.cx, a.cy, 0, 0, 0);
            utils.sendMouseEvent("mousedown", a.cx, a.cy, 0, 1, 0);
            if (holdMs) {
              await sleep(holdMs);
            }
            for (let i = 1; i <= steps; i++) {
              const t = i / steps;
              const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
              const x = Math.round(a.cx + (b.cx - a.cx) * eased);
              const y = Math.round(a.cy + (b.cy - a.cy) * eased);
              utils.sendMouseEvent("mousemove", x, y, 0, 0, 0);
              await sleep(12);
            }
            utils.sendMouseEvent("mouseup", b.cx, b.cy, 0, 1, 0);
          } catch (e) {}
        }
        // HTML5 DnD fallback if draggable and DOM parent didn't change
        let html5Used = false;
        if (a.el && b.el && a.el.parentElement === beforeParent && a.el.draggable) {
          try {
            const dt = new win.DataTransfer();
            a.el.dispatchEvent(new win.DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: a.cx, clientY: a.cy }));
            b.el.dispatchEvent(new win.DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: b.cx, clientY: b.cy }));
            b.el.dispatchEvent(new win.DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: b.cx, clientY: b.cy }));
            b.el.dispatchEvent(new win.DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: b.cx, clientY: b.cy }));
            a.el.dispatchEvent(new win.DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: b.cx, clientY: b.cy }));
            html5Used = true;
          } catch (e) {}
        }
        return {
          ok: true,
          result: { from: [a.cx, a.cy], to: [b.cx, b.cy], html5Fallback: html5Used, moved: a.el?.parentElement !== beforeParent },
        };
      }
      if (cmd === "mouse") {
        const utils = win.windowUtils;
        if (!utils) {
          return { ok: false, error: "windowUtils unavailable" };
        }
        const x = Math.round(Number(args.x) || 0);
        const y = Math.round(Number(args.y) || 0);
        const btn = args.button === "right" ? 2 : args.button === "middle" ? 1 : 0;
        if (args.op === "move") {
          utils.sendMouseEvent("mousemove", x, y, 0, 0, 0);
        } else if (args.op === "down") {
          utils.sendMouseEvent("mousedown", x, y, btn, 1, 0);
        } else if (args.op === "up") {
          utils.sendMouseEvent("mouseup", x, y, btn, 1, 0);
        } else if (args.op === "click") {
          const clicks = args.double ? 2 : 1;
          utils.sendMouseEvent("mousemove", x, y, 0, 0, 0);
          for (let c = 1; c <= clicks; c++) {
            utils.sendMouseEvent("mousedown", x, y, btn, c, 0);
            utils.sendMouseEvent("mouseup", x, y, btn, c, 0);
          }
        } else if (args.op === "wheel") {
          win.scrollBy({ top: Number(args.deltaY) || 300, left: Number(args.deltaX) || 0, behavior: "instant" });
        }
        return { ok: true, result: { op: args.op, x, y } };
      }
      if (cmd === "typeChars") {
        const utils = win.windowUtils;
        const text = String(args.text ?? "");
        const el = args.target ? this._resolveTarget(doc, win, args.target, true) : doc.activeElement;
        if (el) {
          el.focus?.();
        }
        const delayMs = Math.max(0, Math.min(80, Number(args.delayMs) || 8));
        const sleep = ms => new Promise(r => win.setTimeout(r, ms));
        if (args.clear && el && !el.isContentEditable && "value" in el) {
          el.value = "";
          el.dispatchEvent(new win.Event("input", { bubbles: true }));
        }
        for (const ch of text) {
          const kc = ch.toUpperCase().charCodeAt(0);
          const cc = ch.charCodeAt(0);
          if (utils) {
            try {
              utils.sendKeyEvent("keydown", kc, cc, 0);
              utils.sendKeyEvent("keypress", kc, cc, 0);
              utils.sendKeyEvent("keyup", kc, cc, 0);
            } catch (e) {}
          }
          if (el) {
            if (el.isContentEditable) {
              el.textContent = (el.textContent || "") + ch;
            } else if ("value" in el) {
              const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
              const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
              const next = (el.value || "") + ch;
              if (desc?.set) {
                desc.set.call(el, next);
              } else {
                el.value = next;
              }
            }
            el.dispatchEvent(new win.Event("input", { bubbles: true }));
          }
          if (delayMs) {
            await sleep(delayMs);
          }
        }
        if (el) {
          el.dispatchEvent(new win.Event("change", { bubbles: true }));
        }
        if (args.submit) {
          this._sendChord(win, "Enter");
          if (el?.form) {
            el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
          }
        }
        return { ok: true, result: { typed: text.length } };
      }
      if (cmd === "pressChord") {
        const ok = this._sendChord(win, args.chord);
        return ok ? { ok: true, result: { chord: args.chord } } : { ok: false, error: "windowUtils unavailable" };
      }
      if (cmd === "slider") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el || el.type !== "range") {
          return { ok: false, error: `Range input not found: ${args.target}` };
        }
        const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value");
        desc.set.call(el, String(args.value));
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
        el.dispatchEvent(new win.Event("change", { bubbles: true }));
        return { ok: true, result: { value: el.value } };
      }
      if (cmd === "eval") {
        const sb = Cu.Sandbox([win], { sandboxPrototype: win, wantXrays: false });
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
