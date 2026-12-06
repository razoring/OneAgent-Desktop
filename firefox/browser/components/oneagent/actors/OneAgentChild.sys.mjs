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
    this._styledWins = new WeakSet();
    this._nextId = 0;
  }

  _getRef(el) {
    let ref = this._elToRef.get(el);
    if (!ref) {
      ref = `@e${++this._nextId}`;
      this._elToRef.set(el, ref);
    }
    this._refToEl.set(ref, el);
    return ref;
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

  _clearHighlights(doc, win) {
    try {
      win.CSS?.highlights?.delete("oneagent-source");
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

  _buildTextIndex(doc) {
    const walker = doc.createTreeWalker(doc.body || doc.documentElement, 4, {
      acceptNode(node) {
        const tag = node.parentElement?.tagName?.toLowerCase();
        if (!tag || tag === "script" || tag === "style" || tag === "noscript" || tag === "textarea" || tag === "input") {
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
      const css = `::highlight(oneagent-source){background-color:rgba(250,204,21,0.45)!important;color:inherit!important;border-radius:2px;} mark[data-oneagent-highlight]{background-color:rgba(250,204,21,0.45)!important;color:inherit!important;border-radius:2px;padding:0 1px;}`;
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
    const { norm, map } = this._buildTextIndex(doc);
    const ranges = [];
    for (const rawQ of cleanQuotes) {
      const qLower = rawQ.toLowerCase();
      let idx = norm.indexOf(qLower);
      let matchLen = qLower.length;
      if (idx === -1) {
        const trimmed = qLower.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (trimmed.length >= 3) {
          idx = norm.indexOf(trimmed);
          matchLen = trimmed.length;
        }
      }
      if (idx === -1) {
        const words = qLower.split(" ").filter(Boolean);
        if (words.length >= 4) {
          const head = words.slice(0, Math.min(6, words.length)).join(" ");
          idx = norm.indexOf(head);
          matchLen = head.length;
        }
      }
      if (idx === -1 || idx + matchLen > map.length) {
        continue;
      }
      const startEntry = map[idx];
      const endEntry = map[idx + matchLen - 1];
      if (!startEntry || !endEntry) {
        continue;
      }
      try {
        const range = doc.createRange();
        range.setStart(startEntry.node, startEntry.offset);
        const endMax = endEntry.node.nodeValue ? endEntry.node.nodeValue.length : 0;
        range.setEnd(endEntry.node, Math.min(endMax, endEntry.offset + 1));
        ranges.push(range);
      } catch (e) {}
    }
    if (!ranges.length) {
      return 0;
    }
    if (win.CSS?.highlights && typeof win.Highlight === "function") {
      win.CSS.highlights.set("oneagent-source", new win.Highlight(...ranges));
    } else {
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
      if (cmd === "waitForSettled") {
        return { ok: true, result: await this._waitForSettled(doc, win, args.maxWaitMs, args.quietMs) };
      }
      if (cmd === "click") {
        const el = this._resolveTarget(doc, win, args.target, false);
        if (!el) {
          return { ok: false, error: `Element not found: ${args.target}` };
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
          return { ok: false, error: `Element not found: ${args.target}` };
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
          return { ok: false, error: `Element not found: ${args.target}` };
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
