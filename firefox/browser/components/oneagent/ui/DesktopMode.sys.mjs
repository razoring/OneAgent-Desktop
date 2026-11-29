/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const PIP_URI = "chrome://browser/content/oneagent/desktop-pip.xhtml";
const OLLAMA_CHAT_URL = "http://127.0.0.1:11434/api/chat";
const OLLAMA_MODEL = "gemma4:e4b";

const CURSOR_PATHS = {
  default: "M5 3l14 9.5-6.2 1.6 3.1 6-2.3 1.2-3.1-6L6 18.5z",
  pointer:
    "M9.5 2.5a1.5 1.5 0 0 1 1.5 1.5v6.2a1.4 1.4 0 0 1 2.2-.2c.4.3.6.7.7 1.1a1.4 1.4 0 0 1 2.3-.2c.4.3.6.8.7 1.2a1.4 1.4 0 0 1 2.1 1.2v4.3c0 2.7-2.2 4.9-4.9 4.9h-2.2c-1.6 0-3-.8-3.9-2.1L5.1 16a1.4 1.4 0 0 1 2-1.8L8 15V4a1.5 1.5 0 0 1 1.5-1.5z",
  text: "M8.5 4h7v1.8h-2.6v12.4h2.6V20h-7v-1.8h2.6V5.8H8.5z",
  grab: "M8.5 11.5V5.3a1.1 1.1 0 0 1 2.2 0v5h.8V4.2a1.1 1.1 0 0 1 2.2 0v6.1h.8V5.1a1.1 1.1 0 0 1 2.2 0v5.7h.8V7.6a1.1 1.1 0 0 1 2.2 0v7.1c0 3-2.3 5.3-5.3 5.3h-2.1c-1.7 0-3.3-.9-4.2-2.4l-2.3-3.8a1.2 1.2 0 0 1 1.9-1.4l.8.8z",
  grabbing:
    "M7.5 11.5V8.3a1.2 1.2 0 0 1 2.4 0v1.5h.6V7.6a1.2 1.2 0 0 1 2.4 0v2.2h.6V8a1.2 1.2 0 0 1 2.4 0v2h.6V9.2a1.2 1.2 0 0 1 2.4 0v5.5c0 2.9-2.3 5.3-5.2 5.3h-2.2c-1.7 0-3.2-.8-4.1-2.2l-1.9-3a1.3 1.3 0 0 1 2-1.6z",
};

const CONTENT_BRIDGE_SCRIPT = function () {
  if (content && content.__oneAgentBridgeInstalled) {
    return;
  }
  if (content) {
    content.__oneAgentBridgeInstalled = true;
  }
  const refMap = new Map();

  function classifyElement(el) {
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
      ["button", "link", "tab", "menuitem", "checkbox", "switch", "option"].includes(role) ||
      (tag === "input" && ["button", "submit", "reset", "checkbox", "radio"].includes(type)) ||
      typeof el.onclick === "function"
    ) {
      return "pointer";
    }
    return "default";
  }

  function getLabel(el) {
    if (!el) {
      return "";
    }
    return (
      el.getAttribute?.("aria-label") ||
      el.placeholder ||
      el.title ||
      el.innerText?.replace(/\s+/g, " ")?.trim()?.slice(0, 60) ||
      el.value?.toString()?.slice(0, 40) ||
      el.getAttribute?.("alt") ||
      el.id ||
      el.tagName?.toLowerCase() ||
      ""
    ).trim();
  }

  function collectElements(doc, win) {
    refMap.clear();
    const query =
      "a[href], button, input, textarea, select, summary, [role='button'], [role='link'], [role='textbox'], [role='searchbox'], [role='tab'], [contenteditable='true']";
    const nodes = Array.from(doc.querySelectorAll(query));
    const list = [];
    let idx = 0;
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) {
        continue;
      }
      if (r.bottom < 0 || r.top > win.innerHeight || r.right < 0 || r.left > win.innerWidth) {
        continue;
      }
      const st = win.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
        continue;
      }
      idx++;
      const ref = `@e${idx}`;
      refMap.set(ref, el);
      list.push({
        ref,
        tag: el.tagName.toLowerCase(),
        type: el.type || undefined,
        label: getLabel(el),
        cursor: classifyElement(el),
        cx: Math.round(r.left + r.width / 2),
        cy: Math.round(r.top + r.height / 2),
      });
      if (list.length >= 40) {
        break;
      }
    }
    return list;
  }

  function resolveTarget(doc, win, target, preferInput = false) {
    if (!target) {
      if (preferInput) {
        return doc.querySelector(
          "input[type='search'], input[type='text'], input:not([type]), textarea, [contenteditable='true'], [role='searchbox'], [role='textbox']"
        );
      }
      return doc.activeElement || doc.body;
    }
    const str = String(target).trim();
    if (refMap.has(str)) {
      const el = refMap.get(str);
      if (el && doc.contains(el)) {
        return el;
      }
    }
    if (str.startsWith("@e")) {
      collectElements(doc, win);
      if (refMap.has(str)) {
        return refMap.get(str);
      }
    }
    try {
      const bySel = doc.querySelector(str);
      if (bySel) {
        return bySel;
      }
    } catch (e) {}

    const needle = str.toLowerCase();
    const pool = preferInput
      ? Array.from(
          doc.querySelectorAll(
            "input, textarea, [contenteditable='true'], [role='textbox'], [role='searchbox']"
          )
        )
      : Array.from(
          doc.querySelectorAll(
            "a, button, input, textarea, select, summary, [role='button'], [role='link'], [role='tab'], [contenteditable='true'], h1, h2, h3"
          )
        );
    for (const el of pool) {
      const hay = `${getLabel(el)} ${el.name || ""} ${el.id || ""}`.toLowerCase();
      if (hay.includes(needle)) {
        return el;
      }
    }
    return preferInput
      ? doc.querySelector("input, textarea, [contenteditable='true']")
      : null;
  }

  function getElementMetrics(el, win) {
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
      cx: Math.round(Math.max(8, Math.min(win.innerWidth - 8, r.left + r.width / 2))),
      cy: Math.round(Math.max(8, Math.min(win.innerHeight - 8, r.top + r.height / 2))),
      viewW: Math.max(1, win.innerWidth),
      viewH: Math.max(1, win.innerHeight),
      cursor: classifyElement(el),
      label: getLabel(el),
    };
  }

  addMessageListener("OneAgent:Command", async msg => {
    const { id, cmd, args = {} } = msg.data || {};
    const win = content;
    const doc = win?.document;
    if (!win || !doc) {
      sendAsyncMessage("OneAgent:Result", { id, ok: false, error: "No content document" });
      return;
    }
    try {
      if (cmd === "observe") {
        const elements = collectElements(doc, win);
        const text = (doc.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 1600);
        sendAsyncMessage("OneAgent:Result", {
          id,
          ok: true,
          result: {
            url: doc.location?.href || "",
            title: doc.title || "",
            text,
            elements,
          },
        });
        return;
      }
      if (cmd === "locate") {
        const el = resolveTarget(doc, win, args.target, args.preferInput);
        sendAsyncMessage("OneAgent:Result", {
          id,
          ok: Boolean(el),
          result: getElementMetrics(el, win),
        });
        return;
      }
      if (cmd === "click") {
        const el = resolveTarget(doc, win, args.target, false);
        if (!el) {
          sendAsyncMessage("OneAgent:Result", {
            id,
            ok: false,
            error: `Element not found: ${args.target}`,
          });
          return;
        }
        const metrics = getElementMetrics(el, win);
        el.focus?.();
        for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
          el.dispatchEvent(
            new win.MouseEvent(type, {
              bubbles: true,
              cancelable: true,
              view: win,
              clientX: metrics.cx,
              clientY: metrics.cy,
            })
          );
        }
        el.click?.();
        sendAsyncMessage("OneAgent:Result", { id, ok: true, result: metrics });
        return;
      }
      if (cmd === "type") {
        const el = resolveTarget(doc, win, args.target, true);
        if (!el) {
          sendAsyncMessage("OneAgent:Result", {
            id,
            ok: false,
            error: `Input not found: ${args.target}`,
          });
          return;
        }
        const metrics = getElementMetrics(el, win);
        metrics.cursor = "text";
        el.focus?.();
        const text = String(args.text ?? "");
        if (el.isContentEditable) {
          el.textContent = args.clear === false ? el.textContent + text : text;
        } else {
          el.value = args.clear === false ? (el.value || "") + text : text;
        }
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
        el.dispatchEvent(new win.Event("change", { bubbles: true }));
        if (args.submit) {
          for (const kType of ["keydown", "keypress", "keyup"]) {
            el.dispatchEvent(
              new win.KeyboardEvent(kType, {
                key: "Enter",
                code: "Enter",
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
              })
            );
          }
          if (el.form) {
            if (el.form.requestSubmit) {
              el.form.requestSubmit();
            } else {
              el.form.submit();
            }
          }
        }
        sendAsyncMessage("OneAgent:Result", { id, ok: true, result: metrics });
        return;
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
        win.scrollBy({ top: dy, left: 0, behavior: "smooth" });
        sendAsyncMessage("OneAgent:Result", {
          id,
          ok: true,
          result: { scrollY: Math.round(win.scrollY + dy) },
        });
        return;
      }
      if (cmd === "eval") {
        const sb = Cu.Sandbox([win], {
          sandboxPrototype: win,
          wantXrays: false,
        });
        const val = await Cu.evalInSandbox(`(async () => { ${args.code}\n })()`, sb);
        let safeVal = null;
        try {
          safeVal = JSON.parse(JSON.stringify(val ?? null));
        } catch (e) {
          safeVal = String(val);
        }
        sendAsyncMessage("OneAgent:Result", { id, ok: true, result: safeVal });
        return;
      }
      sendAsyncMessage("OneAgent:Result", { id, ok: false, error: `Unknown command: ${cmd}` });
    } catch (err) {
      sendAsyncMessage("OneAgent:Result", {
        id,
        ok: false,
        error: err?.message || String(err),
      });
    }
  });
};

export class DesktopMode {
  static _state = new WeakMap();

  static _getState(win) {
    let state = this._state.get(win);
    if (!state) {
      state = {
        active: false,
        running: true,
        paused: false,
        pipWindow: null,
        streamTimer: null,
        capturing: false,
        chromeCanvas: null,
        chromeDirty: false,
        compositeCanvas: null,
        savedUrl: null,
        embedTimer: null,
        embedCapturing: false,
        demoTimer: null,
        cmdSeq: 0,
        agentTab: null,
        mentionedTabs: new Set(),
        chat: {
          title: "New chat",
          messages: [],
          turns: [],
          running: false,
          abortController: null,
        },
        cursorState: {
          active: false,
          x: "48%",
          y: "22%",
          fromX: 48,
          fromY: 22,
          toX: 48,
          toY: 22,
          animStart: 0,
          cursor: "default",
          brief: "",
          badge: "live",
          clicking: false,
        },
      };
      this._state.set(win, state);
    }
    return state;
  }

  static initWindow(win) {
    if (!win?.document) {
      return;
    }
    win.DesktopMode = DesktopMode;
    const toggleBtn = win.document.getElementById("desktop-mode-button");
    if (toggleBtn && !toggleBtn._desktopModeBound) {
      toggleBtn._desktopModeBound = true;
      toggleBtn.addEventListener("command", () => this.toggle(win));
    }
    const powerBtn = win.document.getElementById("desktop-mode-power-btn");
    if (powerBtn && !powerBtn._desktopModeBound) {
      powerBtn._desktopModeBound = true;
      powerBtn.addEventListener("click", () => this.toggleBrowserPower(win));
    }
    const sidebar = win.document.getElementById("desktop-chat-sidebar");
    const sidebarToggle = win.document.getElementById("desktop-chat-sidebar-toggle");
    const headerSidebarToggle = win.document.getElementById("desktop-chat-header-sidebar-toggle");
    if (sidebar && !sidebar._desktopModeBound) {
      sidebar._desktopModeBound = true;
      const setSidebarCollapsed = collapsed => {
        sidebar.toggleAttribute("collapsed", collapsed);
        if (headerSidebarToggle) {
          headerSidebarToggle.hidden = !collapsed;
        }
      };
      sidebarToggle?.addEventListener("click", () => setSidebarCollapsed(true));
      headerSidebarToggle?.addEventListener("click", () => setSidebarCollapsed(false));
      for (const id of ["desktop-chat-browser-btn", "desktop-chat-top-browser-btn"]) {
        win.document.getElementById(id)?.addEventListener("click", () => this.exitToBrowserMode(win));
      }
      win.document.getElementById("desktop-chat-new-btn")?.addEventListener("click", () => {
        this.resetChat(win);
      });
      win.document.getElementById("desktop-chat-messages")?.addEventListener("click", e => {
        const pill = e.target.closest(".desktop-suggestion-pill");
        if (pill?.dataset?.prompt) {
          this.sendUserMessage(win, {
            text: pill.dataset.prompt,
            chips: [],
            chipMap: new Map(),
          });
        }
      });
      win.document
        .getElementById("desktop-composer-send-btn")
        ?.addEventListener("click", () => {
          const input = win.document.getElementById("desktop-chat-input");
          if (win.OneAgentUI?.sendPromptFromInput) {
            win.OneAgentUI.sendPromptFromInput(input);
          } else if (this.isAgentRunning(win)) {
            this.stopAgent(win);
          }
        });
      win.gBrowser?.tabContainer?.addEventListener("TabSelect", () => {
        this._syncCursorOverlays(win);
      });
    }
    const doc = win.document;
    this._ensureCursorDOM(doc.getElementById("browser-agent-cursor"), doc);
    this._ensureCursorDOM(doc.getElementById("desktop-operator-cursor"), doc);
    win.addEventListener(
      "unload",
      () => {
        this._closePip(win);
      },
      { once: true }
    );
  }

  static toggle(win) {
    if (!win?.document) {
      return;
    }
    const state = this._getState(win);
    if (state.active) {
      this.exitToBrowserMode(win);
    } else {
      this.enterDesktopMode(win);
    }
  }

  static _captureChromeBackdrop(win) {
    const state = this._getState(win);
    const doc = win.document;
    const dmCanvas = doc.getElementById("desktop-mode-canvas");
    const wasDesktop = doc.documentElement.hasAttribute("desktop-mode");
    const wasHidden = dmCanvas?.hidden;
    doc.documentElement.setAttribute("desktop-capturing", "true");
    if (wasDesktop) {
      doc.documentElement.removeAttribute("desktop-mode");
    }
    if (dmCanvas) {
      dmCanvas.hidden = true;
    }
    try {
      const w = Math.max(1, win.innerWidth);
      const h = Math.max(1, win.innerHeight);
      if (!state.chromeCanvas) {
        state.chromeCanvas = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "canvas"
        );
      }
      state.chromeCanvas.width = w;
      state.chromeCanvas.height = h;
      const ctx = state.chromeCanvas.getContext("2d");
      ctx.drawWindow(win, 0, 0, w, h, "rgb(19, 18, 21)");
    } catch (e) {
    } finally {
      doc.documentElement.removeAttribute("desktop-capturing");
      if (wasDesktop) {
        doc.documentElement.setAttribute("desktop-mode", "true");
      }
      if (dmCanvas) {
        dmCanvas.hidden = Boolean(wasHidden);
      }
    }
  }

  static enterDesktopMode(win) {
    const state = this._getState(win);
    // Snapshot the full browser window before overlaying the Desktop Mode canvas
    if (!state.active) {
      this._captureChromeBackdrop(win);
    }
    state.active = true;
    state.paused = false;

    const doc = win.document;
    doc.documentElement.setAttribute("desktop-mode", "true");

    const canvas = doc.getElementById("desktop-mode-canvas");
    if (canvas) {
      canvas.hidden = false;
    }

    const btn = doc.getElementById("desktop-mode-button");
    if (btn) {
      btn.setAttribute("label", "Browser Mode");
      btn.setAttribute("tooltiptext", "Switch to Browser Mode");
      btn.toggleAttribute("checked", true);
    }

    // Keep browser running without losing state; open PiP if running
    if (state.running) {
      this._openPip(win);
    }
    this._syncCanvasUI(win);
    this._startEmbedStream(win);
    this._syncCursorOverlays(win);
    this._syncActiveTurnUI(win);
  }

  static exitToBrowserMode(win) {
    const state = this._getState(win);
    state.active = false;
    state.paused = false;
    this._closePip(win);
    this._stopEmbedStream(win);
    this._syncCursorOverlays(win);
    this._syncActiveTurnUI(win);

    const doc = win.document;
    doc.documentElement.removeAttribute("desktop-mode");

    const canvas = doc.getElementById("desktop-mode-canvas");
    if (canvas) {
      canvas.hidden = true;
    }

    const btn = doc.getElementById("desktop-mode-button");
    if (btn) {
      btn.setAttribute("label", "Desktop Mode");
      btn.setAttribute("tooltiptext", "Switch to Desktop Mode");
      btn.toggleAttribute("checked", false);
    }

    win.focus();
  }

  static toggleBrowserPower(win) {
    const state = this._getState(win);
    if (state.running) {
      this.stopBrowser(win);
    } else {
      this.startBrowser(win);
    }
  }

  static _restoreStoppedBrowser(win) {
    const state = this._getState(win);
    try {
      const browser = win.gBrowser?.selectedBrowser;
      if (browser && state.savedUrl) {
        const cur = browser.currentURI?.spec || "";
        if (!cur || cur === "about:blank") {
          browser.fixupAndLoadURIString(state.savedUrl, {
            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          });
        }
        state.savedUrl = null;
      }
      const tab = win.gBrowser?.selectedTab;
      if (tab && tab.hasAttribute("discarded")) {
        win.gBrowser.reloadTab(tab);
      }
    } catch (e) {}
  }

  static startBrowser(win) {
    const state = this._getState(win);
    state.running = true;
    state.paused = false;

    this._restoreStoppedBrowser(win);
    this._openPip(win);
    this._syncCanvasUI(win);
  }

  static stopBrowser(win) {
    const state = this._getState(win);
    state.running = false;
    state.paused = false;
    this._closePip(win);

    // Save current tab URL and unload/blank tabs to free browser resources
    try {
      const browser = win.gBrowser?.selectedBrowser;
      const curUrl = browser?.currentURI?.spec;
      if (curUrl && curUrl !== "about:blank") {
        state.savedUrl = curUrl;
      }
      if (browser) {
        browser.fixupAndLoadURIString("about:blank", {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      }
      const tabs = Array.from(win.gBrowser?.tabs || []);
      for (const tab of tabs) {
        if (tab !== win.gBrowser.selectedTab && !tab.pinned) {
          win.gBrowser.discardBrowser(tab, true);
        }
      }
    } catch (e) {}

    this._syncCanvasUI(win);
  }

  static setPaused(win, paused) {
    const state = this._getState(win);
    state.paused = !!paused;
    this._syncCanvasUI(win);
  }

  static onPipClosed(win) {
    const state = this._getState(win);
    if (state.streamTimer) {
      win.clearInterval(state.streamTimer);
      state.streamTimer = null;
    }
    state.pipWindow = null;
  }

  static _syncCanvasUI(win) {
    const state = this._getState(win);
    const doc = win.document;
    const powerBtn = doc.getElementById("desktop-mode-power-btn");
    const statusEl = doc.getElementById("desktop-mode-status");
    if (powerBtn) {
      powerBtn.textContent = state.running ? "Stop Browser" : "Start Browser";
      powerBtn.toggleAttribute("running", state.running);
    }
    if (statusEl) {
      if (!state.running) {
        statusEl.textContent = "Browser stopped — resources freed";
      } else if (state.paused) {
        statusEl.textContent = "Picture-in-Picture paused";
      } else {
        statusEl.textContent = "Browser streaming in Picture-in-Picture";
      }
    }
  }

  static async _captureCompositeFrame(win) {
    const state = this._getState(win);
    const winW = Math.max(1, win.innerWidth);
    const winH = Math.max(1, win.innerHeight);

    if (!state.compositeCanvas) {
      state.compositeCanvas = win.document.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "canvas"
      );
    }
    if (state.compositeCanvas.width !== winW || state.compositeCanvas.height !== winH) {
      state.compositeCanvas.width = winW;
      state.compositeCanvas.height = winH;
    }

    const compCtx = state.compositeCanvas.getContext("2d");
    if (
      state.chromeDirty ||
      !state.chromeCanvas ||
      state.chromeCanvas.width !== winW ||
      state.chromeCanvas.height !== winH
    ) {
      state.chromeDirty = false;
      this._captureChromeBackdrop(win);
    }
    if (state.chromeCanvas) {
      compCtx.drawImage(state.chromeCanvas, 0, 0, winW, winH);
    } else {
      compCtx.fillStyle = "rgb(19, 18, 21)";
      compCtx.fillRect(0, 0, winW, winH);
    }

    const browser = win.gBrowser?.selectedBrowser;
    if (browser) {
      const rect = browser.getBoundingClientRect();
      const wgp = browser.browsingContext?.currentWindowGlobal;
      if (wgp && rect.width > 0 && rect.height > 0) {
        const snap = await wgp.drawSnapshot(null, 1, "rgba(0, 0, 0, 0)");
        if (snap) {
          compCtx.drawImage(snap, rect.left, rect.top, rect.width, rect.height);
          snap.close?.();
        }
      }
    }

    const appbarBox = win.document.getElementById("appbar-box");
    if (appbarBox && !appbarBox.hidden) {
      const appbarBrowser =
        win.AppbarController?.tabManager?.currentTab?.browser ||
        win.document.getElementById("appbar");
      if (appbarBrowser) {
        const aRect = appbarBrowser.getBoundingClientRect();
        const aWgp = appbarBrowser.browsingContext?.currentWindowGlobal;
        if (aWgp && aRect.width > 0 && aRect.height > 0) {
          const aSnap = await aWgp.drawSnapshot(null, 1, "rgba(0, 0, 0, 0)");
          if (aSnap) {
            compCtx.drawImage(aSnap, aRect.left, aRect.top, aRect.width, aRect.height);
            aSnap.close?.();
          }
        }
      }
    }

    return state.compositeCanvas;
  }

  static async _renderPipFrame(win) {
    return this._renderStreamTick(win);
  }

  static async _renderStreamTick(win) {
    const state = this._getState(win);
    const pipWin = state.pipWindow;
    const pipDoc = pipWin && !pipWin.closed ? pipWin.document : null;
    const pipCanvas = pipDoc?.getElementById("pip-stream");
    const embedCanvas = win.document.getElementById("desktop-browser-embed");

    const needPip = Boolean(state.active && !state.paused && pipCanvas);
    const needEmbed = Boolean(state.active && embedCanvas);
    if ((!needPip && !needEmbed) || state.capturing) {
      return;
    }

    const browser = win.gBrowser?.selectedBrowser;
    const pipTitle = pipDoc?.getElementById("pip-title");
    if (pipTitle && browser) {
      pipTitle.textContent =
        win.gBrowser.selectedTab?.label || browser.contentTitle || "Browser";
    }

    state.capturing = true;
    try {
      let comp = null;
      if (state.running) {
        comp = await this._captureCompositeFrame(win);
      }

      if (needEmbed) {
        const ctx = embedCanvas.getContext("2d");
        const viewportEl = embedCanvas.parentElement;
        if (comp) {
          if (embedCanvas.width !== comp.width || embedCanvas.height !== comp.height) {
            embedCanvas.width = comp.width;
            embedCanvas.height = comp.height;
          }
          if (viewportEl) {
            viewportEl.style.aspectRatio = `${comp.width} / ${comp.height}`;
          }
          ctx.drawImage(comp, 0, 0);
        } else {
          ctx.fillStyle = "#1c1b22";
          ctx.fillRect(0, 0, embedCanvas.width, embedCanvas.height);
          ctx.fillStyle = "#fbfbfe";
          ctx.font = "600 18px system-ui, sans-serif";
          ctx.fillText("Browser stopped — resources freed", 36, 56);
        }
      }

      if (needPip && comp) {
        if (pipCanvas.width !== comp.width || pipCanvas.height !== comp.height) {
          pipCanvas.width = comp.width;
          pipCanvas.height = comp.height;
        }
        pipCanvas.getContext("2d").drawImage(comp, 0, 0);
        const emptyEl = pipDoc.getElementById("pip-empty");
        if (emptyEl) {
          emptyEl.hidden = true;
        }
      }
    } catch (e) {
    } finally {
      state.capturing = false;
    }
  }

  static _bindPipWindow(win, pipWin) {
    const state = this._getState(win);
    const pipDoc = pipWin.document;
    const overlayEl = pipDoc.getElementById("pip-overlay");
    const badgeEl = pipDoc.getElementById("pip-badge");
    const pauseBtn = pipDoc.getElementById("pip-pause-btn");
    const pauseIcon = pipDoc.getElementById("pip-pause-icon");
    const pauseLabel = pipDoc.getElementById("pip-pause-label");
    const controlBtn = pipDoc.getElementById("pip-control-btn");
    const closeBtn = pipDoc.getElementById("pip-close-btn");

    pauseBtn?.addEventListener("click", () => {
      state.paused = !state.paused;
      overlayEl?.classList.toggle("paused", state.paused);
      if (badgeEl) {
        badgeEl.textContent = state.paused ? "PAUSED" : "LIVE";
        badgeEl.classList.toggle("paused", state.paused);
        badgeEl.classList.toggle("live", !state.paused);
      }
      if (pauseLabel) {
        pauseLabel.textContent = state.paused ? "Resume" : "Pause";
      }
      if (pauseIcon) {
        pauseIcon.src = state.paused
          ? "chrome://global/skin/media/play-fill.svg"
          : "chrome://global/skin/media/pause-fill.svg";
      }
      this._syncCanvasUI(win);
      if (!state.paused) {
        this._renderPipFrame(win);
      }
    });

    controlBtn?.addEventListener("click", () => {
      this.exitToBrowserMode(win);
    });

    closeBtn?.addEventListener("click", () => {
      this.stopBrowser(win);
    });

    pipWin.addEventListener(
      "unload",
      () => {
        this.onPipClosed(win);
      },
      { once: true }
    );

    if (state.streamTimer) {
      win.clearInterval(state.streamTimer);
    }
    this._syncCursorOverlays(win);
    this._renderStreamTick(win);
    state.streamTimer = win.setInterval(() => this._renderStreamTick(win), 50);
  }

  static _openPip(win) {
    const state = this._getState(win);
    if (state.pipWindow && !state.pipWindow.closed) {
      state.pipWindow.focus();
      return;
    }

    const width = 520;
    const height = 320;
    const left = Math.max(24, (win.screen?.availWidth || 1280) - width - 32);
    const top = Math.max(24, (win.screen?.availHeight || 800) - height - 64);

    const features =
      `chrome,alwaysontop,resizable,dialog,titlebar=no,` +
      `left=${Math.round(left)},top=${Math.round(top)},` +
      `outerWidth=${width},outerHeight=${height}`;

    const pipWin = Services.ww.openWindow(win, PIP_URI, null, features, null);
    state.pipWindow = pipWin;

    pipWin.addEventListener(
      "load",
      () => {
        this._bindPipWindow(win, pipWin);
      },
      { once: true }
    );
  }

  static _closePip(win) {
    const state = this._getState(win);
    if (state.streamTimer) {
      win.clearInterval(state.streamTimer);
      state.streamTimer = null;
    }
    if (state.pipWindow && !state.pipWindow.closed) {
      try {
        state.pipWindow.close();
      } catch (e) {}
    }
    state.pipWindow = null;
  }

  static _startEmbedStream(win) {
    const state = this._getState(win);
    if (state.embedTimer) {
      win.clearInterval(state.embedTimer);
    }
    this._renderStreamTick(win);
    state.embedTimer = win.setInterval(() => this._renderStreamTick(win), 50);
  }

  static _stopEmbedStream(win) {
    const state = this._getState(win);
    if (state.embedTimer) {
      win.clearInterval(state.embedTimer);
      state.embedTimer = null;
    }
  }

  static _ensureCursorDOM(el, doc) {
    if (!el || el._cursorBuilt) {
      return;
    }
    el._cursorBuilt = true;
    const SVG_NS = "http://www.w3.org/2000/svg";
    for (const [key, d] of Object.entries(CURSOR_PATHS)) {
      const svg = doc.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", `cursor-svg cursor-${key}`);
      svg.setAttribute("viewBox", "0 0 24 24");
      const path = doc.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
      el.appendChild(svg);
    }
    const brief = doc.createElement("div");
    brief.className = "desktop-cursor-brief";
    const briefText = doc.createElement("span");
    briefText.className = "desktop-cursor-brief-text";
    const briefState = doc.createElement("span");
    briefState.className = "desktop-cursor-brief-state";
    brief.append(briefText, briefState);
    el.appendChild(brief);
  }

  static _getAgentTab(win) {
    const state = this._getState(win);
    const t = state.agentTab;
    if (t && !t.closing && t.parentNode) {
      return t;
    }
    return win.gBrowser?.selectedTab || null;
  }

  static _getAgentBrowser(win) {
    return this._getAgentTab(win)?.linkedBrowser || null;
  }

  static _syncCursorOverlays(win) {
    const state = this._getState(win);
    const cs = state.cursorState;
    const onAgentTab = !state.agentTab || win.gBrowser?.selectedTab === state.agentTab;
    const pipDoc =
      state.pipWindow && !state.pipWindow.closed ? state.pipWindow.document : null;
    const targets = [
      [win.document, "browser-agent-cursor", cs.active && !state.active && onAgentTab],
      [win.document, "desktop-operator-cursor", state.active && cs.active && onAgentTab],
      [pipDoc, "pip-agent-cursor", Boolean(pipDoc && cs.active && onAgentTab)],
    ];
    const numX = parseFloat(cs.x) || 48;
    const numY = parseFloat(cs.y) || 22;
    for (const [targetDoc, id, visible] of targets) {
      const el = targetDoc?.getElementById(id);
      if (!el) {
        continue;
      }
      this._ensureCursorDOM(el, targetDoc);
      el.hidden = !visible;
      el.style.left = cs.x;
      el.style.top = cs.y;
      el.setAttribute("data-cursor", cs.cursor || "default");
      el.toggleAttribute("data-flip-x", numX > 62);
      el.toggleAttribute("data-flip-y", numY > 70);
      el.toggleAttribute("data-clicking", Boolean(cs.clicking));
      const textEl = el.querySelector(".desktop-cursor-brief-text");
      const badgeEl = el.querySelector(".desktop-cursor-brief-state");
      if (textEl) {
        textEl.textContent = cs.brief || "";
      }
      if (badgeEl) {
        badgeEl.textContent = cs.badge || "";
      }
    }
  }

  static _setCursor(win, { x, y, cursor = "default", brief = "", badge = "live", clicking = false }) {
    const state = this._getState(win);
    const cs = state.cursorState;
    const nextX = typeof x === "number" ? x : parseFloat(x ?? cs.toX ?? 48);
    const nextY = typeof y === "number" ? y : parseFloat(y ?? cs.toY ?? 22);
    const clampedX = Math.max(4, Math.min(94, nextX));
    const clampedY = Math.max(4, Math.min(92, nextY));
    state.cursorState = {
      active: true,
      x: `${clampedX.toFixed(1)}%`,
      y: `${clampedY.toFixed(1)}%`,
      fromX: cs.toX ?? clampedX,
      fromY: cs.toY ?? clampedY,
      toX: clampedX,
      toY: clampedY,
      animStart: win.performance.now(),
      cursor,
      brief,
      badge,
      clicking,
    };
    this._syncCursorOverlays(win);
  }

  static _hideCursor(win) {
    const state = this._getState(win);
    state.cursorState.active = false;
    state.cursorState.clicking = false;
    this._syncCursorOverlays(win);
  }

  static _wait(win, ms) {
    return new Promise(resolve => win.setTimeout(resolve, ms));
  }

  static _getChromeCoords(win, selectorOrEl) {
    const doc = win.document;
    const el =
      typeof selectorOrEl === "string" ? doc.querySelector(selectorOrEl) : selectorOrEl;
    const winW = Math.max(1, win.innerWidth);
    const winH = Math.max(1, win.innerHeight);
    if (!el) {
      return { x: 45, y: 8 };
    }
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) {
      return { x: 45, y: 8 };
    }
    return {
      x: ((r.left + r.width / 2) / winW) * 100,
      y: ((r.top + r.height / 2) / winH) * 100,
    };
  }

  static _mapContentToWindowCoords(win, metrics) {
    const browser = this._getAgentBrowser(win) || win.gBrowser?.selectedBrowser;
    const winW = Math.max(1, win.innerWidth);
    const winH = Math.max(1, win.innerHeight);
    const bRect = browser?.getBoundingClientRect() || {
      left: 0,
      top: 40,
      width: winW,
      height: Math.max(1, winH - 40),
    };
    const rx = (metrics?.cx ?? metrics?.viewW * 0.5 ?? 300) / Math.max(1, metrics?.viewW || bRect.width);
    const ry = (metrics?.cy ?? metrics?.viewH * 0.4 ?? 200) / Math.max(1, metrics?.viewH || bRect.height);
    const px = (bRect.left || 0) + rx * (bRect.width || winW);
    const py = (bRect.top || 0) + ry * (bRect.height || winH);
    return {
      x: (px / winW) * 100,
      y: (py / winH) * 100,
    };
  }

  static _ensureContentBridge(browser) {
    if (!browser?.messageManager) {
      return;
    }
    if (!browser._oneAgentBridgeLoaded) {
      browser._oneAgentBridgeLoaded = true;
      const src = `data:application/javascript;charset=utf-8,${encodeURIComponent(
        `(${CONTENT_BRIDGE_SCRIPT.toString()})()`
      )}`;
      browser.messageManager.loadFrameScript(src, true);
    }
  }

  static _sendContentCommand(win, cmd, args = {}, timeoutMs = 3500) {
    const state = this._getState(win);
    const browser = this._getAgentBrowser(win);
    if (!browser?.messageManager) {
      return Promise.resolve({ ok: false, error: "No active browser tab" });
    }
    this._ensureContentBridge(browser);
    const id = `oa_${++state.cmdSeq}_${Date.now()}`;
    const mm = browser.messageManager;
    return new Promise(resolve => {
      let timer = null;
      const onMsg = msg => {
        if (msg.data?.id !== id) {
          return;
        }
        mm.removeMessageListener("OneAgent:Result", onMsg);
        if (timer) {
          win.clearTimeout(timer);
        }
        resolve(msg.data);
      };
      mm.addMessageListener("OneAgent:Result", onMsg);
      timer = win.setTimeout(() => {
        mm.removeMessageListener("OneAgent:Result", onMsg);
        resolve({ ok: false, error: `Timeout waiting for ${cmd}` });
      }, timeoutMs);
      mm.sendAsyncMessage("OneAgent:Command", { id, cmd, args });
    });
  }

  static async _waitForTabReady(win, browser, maxWaitMs = 3800) {
    if (!browser) {
      return;
    }
    await this._wait(win, 250);
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      if (!browser.webProgress?.isLoadingDocument) {
        break;
      }
      await this._wait(win, 180);
    }
    await this._wait(win, 180);
    this._getState(win).chromeDirty = true;
  }

  static async _collectBrowserContext(win) {
    const gBrowser = win.gBrowser;
    const agentTab = this._getAgentTab(win);
    const tabs = Array.from(gBrowser?.tabs || []).map((t, index) => ({
      index,
      title: t.label || "",
      url: t.linkedBrowser?.currentURI?.spec || "",
      active: t === gBrowser.selectedTab,
      agentTarget: t === agentTab,
      pinned: Boolean(t.pinned),
    }));
    const obsRes = await this._sendContentCommand(win, "observe", {}, 1800);
    const page = obsRes?.ok
      ? obsRes.result
      : {
          url: agentTab?.linkedBrowser?.currentURI?.spec || "",
          title: agentTab?.label || "",
          text: "",
          elements: [],
        };
    const chromeControls = Array.from(
      win.document.querySelectorAll(
        "#nav-bar toolbarbutton[id], #TabsToolbar toolbarbutton[id], #urlbar-input, #star-button-box, #reader-mode-button, #sidebar-button, #PanelUI-menu-button"
      )
    )
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .slice(0, 24)
      .map(el => ({
        id: `#${el.id}`,
        label:
          el.getAttribute("label") ||
          el.getAttribute("tooltiptext") ||
          el.getAttribute("aria-label") ||
          el.id,
      }));
    return {
      activeTab: {
        url: page.url,
        title: page.title,
        textExcerpt: (page.text || "").slice(0, 900),
        interactiveElements: (page.elements || []).slice(0, 25).map(e => ({
          ref: e.ref,
          tag: e.tag,
          type: e.type,
          label: e.label,
        })),
      },
      tabs,
      chromeControls,
      sidebarOpen: Boolean(win.SidebarController?.isOpen),
      sidebarId: win.SidebarController?.currentID || "",
      verticalTabs: Services.prefs.getBoolPref("sidebar.verticalTabs", false),
      appbarOpen: Boolean(win.AppbarController?.isOpen),
    };
  }

  static async _executeBrowserScript(win, code, onStep) {
    const state = this._getState(win);
    const logs = [];
    let stepIdx = 0;

    const stepCursor = async (opts, waitMs = 680) => {
      stepIdx++;
      const pct = Math.min(92, 18 + stepIdx * 18);
      this._setCursor(win, opts);
      onStep?.({
        brief: opts.brief,
        badge: opts.badge,
        progress: pct,
      });
      await this._wait(win, waitMs);
      if (opts.clicking) {
        state.cursorState.clicking = false;
        this._syncCursorOverlays(win);
      }
    };

    const resolveTab = target => {
      const tabs = Array.from(win.gBrowser?.tabs || []);
      if (target === undefined || target === null) {
        return win.gBrowser?.selectedTab;
      }
      if (typeof target === "number") {
        return tabs[target] || tabs[0];
      }
      const q = String(target).toLowerCase();
      return (
        tabs.find(
          t =>
            (t.label || "").toLowerCase().includes(q) ||
            (t.linkedBrowser?.currentURI?.spec || "").toLowerCase().includes(q)
        ) || win.gBrowser?.selectedTab
      );
    };

    const pageAPI = {
      observe: async () => {
        const c = this._mapContentToWindowCoords(win, { cx: 400, cy: 240, viewW: 800, viewH: 600 });
        await stepCursor({ ...c, cursor: "default", brief: "Scanning active page elements…", badge: "scan" }, 340);
        const res = await this._sendContentCommand(win, "observe");
        const out = res.ok ? res.result : { error: res.error };
        logs.push({ action: "page.observe", result: { url: out.url, title: out.title, count: out.elements?.length || 0 } });
        return out;
      },
      read: async brief => {
        const c = this._mapContentToWindowCoords(win, { cx: 400, cy: 240, viewW: 800, viewH: 600 });
        await stepCursor(
          {
            ...c,
            cursor: "default",
            brief: brief || `Reading "${this._getAgentTab(win)?.label || "active tab"}"…`,
            badge: "read",
          },
          580
        );
        const res = await this._sendContentCommand(win, "observe");
        const out = res.ok ? { url: res.result.url, title: res.result.title, text: res.result.text } : { error: res.error };
        logs.push({ action: "page.read", result: { url: out.url, title: out.title } });
        return out;
      },
      click: async (target, brief) => {
        const loc = await this._sendContentCommand(win, "locate", { target, preferInput: false });
        const coords = this._mapContentToWindowCoords(win, loc.result);
        const label = loc.result?.label || String(target);
        await stepCursor(
          {
            ...coords,
            cursor: loc.result?.cursor === "text" ? "text" : "pointer",
            brief: brief || `Clicking "${label}"…`,
            badge: "click",
            clicking: true,
          },
          480
        );
        const res = await this._sendContentCommand(win, "click", { target });
        await this._waitForTabReady(win, this._getAgentBrowser(win), 1600);
        logs.push({ action: `page.click(${JSON.stringify(target)})`, ok: res.ok, label });
        return res.ok ? res.result : { error: res.error };
      },
      type: async (target, text, opts = {}) => {
        if (typeof text === "object" && text !== null && opts === undefined) {
          opts = text;
        }
        const loc = await this._sendContentCommand(win, "locate", { target, preferInput: true });
        const coords = this._mapContentToWindowCoords(win, loc.result);
        const label = loc.result?.label || String(target || "input");
        await stepCursor(
          {
            ...coords,
            cursor: "text",
            brief: opts.brief || `Typing "${String(text).slice(0, 28)}" into ${label}…`,
            badge: "type",
            clicking: true,
          },
          520
        );
        const res = await this._sendContentCommand(win, "type", {
          target,
          text,
          submit: Boolean(opts.submit),
          clear: opts.clear !== false,
        });
        if (opts.submit) {
          await this._waitForTabReady(win, this._getAgentBrowser(win), 2400);
        }
        logs.push({ action: `page.type(${JSON.stringify(target)}, ${JSON.stringify(text)})`, ok: res.ok });
        return res.ok ? res.result : { error: res.error };
      },
      scroll: async (dir = "down", brief) => {
        const c1 = this._mapContentToWindowCoords(win, { cx: 440, cy: 340, viewW: 800, viewH: 600 });
        await stepCursor(
          {
            ...c1,
            cursor: "grab",
            brief: brief || `Preparing to scroll page ${dir}…`,
            badge: "grab",
          },
          280
        );
        const res = await this._sendContentCommand(win, "scroll", { dir });
        const c2 = this._mapContentToWindowCoords(win, {
          cx: 440,
          cy: dir === "up" ? 420 : 220,
          viewW: 800,
          viewH: 600,
        });
        await stepCursor(
          {
            ...c2,
            cursor: "grabbing",
            brief: brief || `Scrolling page ${dir}…`,
            badge: String(dir),
          },
          440
        );
        state.chromeDirty = true;
        logs.push({ action: `page.scroll(${JSON.stringify(dir)})`, result: res.result });
        return res.result;
      },
      hover: async (target, brief) => {
        const loc = await this._sendContentCommand(win, "locate", { target });
        const coords = this._mapContentToWindowCoords(win, loc.result);
        await stepCursor({
          ...coords,
          cursor: loc.result?.cursor || "pointer",
          brief: brief || `Hovering ${loc.result?.label || target}…`,
          badge: "hover",
        });
        return loc.result;
      },
      eval: async codeOrFn => {
        const body =
          typeof codeOrFn === "function"
            ? `return (${codeOrFn.toString()})(document, window);`
            : String(codeOrFn);
        const res = await this._sendContentCommand(win, "eval", { code: body });
        logs.push({ action: "page.eval", ok: res.ok, result: res.result });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const browserAPI = {
      navigate: async (url, brief) => {
        const fullUrl = /^https?:\/\/|^about:|^chrome:|^file:/i.test(String(url))
          ? String(url)
          : `https://${url}`;
        const norm = u => String(u || "").replace(/\/+$/, "").toLowerCase();
        const openMatch = Array.from(win.gBrowser?.tabs || []).find(tab => {
          const spec = tab.linkedBrowser?.currentURI?.spec || "";
          return norm(spec) === norm(fullUrl);
        });
        if (openMatch && (openMatch !== this._getAgentTab(win) || state.mentionedTabs?.has(openMatch))) {
          state.agentTab = openMatch;
          this._syncCursorOverlays(win);
          const centerCoords = this._mapContentToWindowCoords(win, {
            cx: 400,
            cy: 240,
            viewW: 800,
            viewH: 600,
          });
          await stepCursor(
            {
              ...centerCoords,
              cursor: "default",
              brief: brief || `Inspecting open tab "${openMatch.label}"…`,
              badge: "read",
            },
            620
          );
          const obs = await this._sendContentCommand(win, "observe");
          const info = {
            url: openMatch.linkedBrowser?.currentURI?.spec || fullUrl,
            title: openMatch.label || obs.result?.title || "",
            text: obs.result?.text || "",
            alreadyOpen: true,
          };
          logs.push({ action: `browser.tabs.target(${JSON.stringify(openMatch.label)})`, result: { url: info.url, title: info.title } });
          return info;
        }
        const coords = this._getChromeCoords(win, "#urlbar-input, #urlbar");
        await stepCursor(
          {
            ...coords,
            cursor: "text",
            brief: brief || `Typing ${fullUrl} in address bar…`,
            badge: "nav",
            clicking: true,
          },
          680
        );
        const t = this._getAgentTab(win);
        const b = t?.linkedBrowser;
        if (b) {
          b.fixupAndLoadURIString(fullUrl, {
            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          });
          const centerCoords = this._mapContentToWindowCoords(win, {
            cx: 400,
            cy: 240,
            viewW: 800,
            viewH: 600,
          });
          await stepCursor(
            {
              ...centerCoords,
              cursor: "default",
              brief: `Loading ${fullUrl}…`,
              badge: "load",
            },
            450
          );
          await this._waitForTabReady(win, b, 4200);
        }
        const obs = await this._sendContentCommand(win, "observe");
        const info = {
          url: b?.currentURI?.spec || fullUrl,
          title: t?.label || obs.result?.title || "",
        };
        logs.push({ action: `browser.navigate(${JSON.stringify(fullUrl)})`, result: info });
        return info;
      },
      back: async brief => {
        const coords = this._getChromeCoords(win, "#back-button");
        await stepCursor({ ...coords, cursor: "pointer", brief: brief || "Going back in tab history…", badge: "back", clicking: true });
        const b = this._getAgentBrowser(win);
        b?.goBack?.();
        await this._waitForTabReady(win, b, 2000);
        logs.push({ action: "browser.back()" });
        return { url: b?.currentURI?.spec };
      },
      forward: async brief => {
        const coords = this._getChromeCoords(win, "#forward-button");
        await stepCursor({ ...coords, cursor: "pointer", brief: brief || "Going forward in tab history…", badge: "forward", clicking: true });
        const b = this._getAgentBrowser(win);
        b?.goForward?.();
        await this._waitForTabReady(win, b, 2000);
        logs.push({ action: "browser.forward()" });
        return { url: b?.currentURI?.spec };
      },
      reload: async brief => {
        const coords = this._getChromeCoords(win, "#reload-button");
        await stepCursor({ ...coords, cursor: "pointer", brief: brief || "Reloading active tab…", badge: "reload", clicking: true });
        const t = this._getAgentTab(win);
        if (t) {
          win.gBrowser?.reloadTab(t);
        }
        await this._waitForTabReady(win, t?.linkedBrowser, 2400);
        logs.push({ action: "browser.reload()" });
        return { reloaded: true };
      },
      tabs: {
        list: async () => {
          const list = Array.from(win.gBrowser?.tabs || []).map((t, index) => ({
            index,
            title: t.label || "",
            url: t.linkedBrowser?.currentURI?.spec || "",
            active: t === win.gBrowser.selectedTab,
            pinned: Boolean(t.pinned),
          }));
          logs.push({ action: "browser.tabs.list()", count: list.length });
          return list;
        },
        open: async (url = "about:newtab", opts = {}) => {
          const fullUrl =
            !url || url === "about:newtab"
              ? "about:newtab"
              : /^https?:\/\/|^about:|^chrome:/i.test(String(url))
                ? String(url)
                : `https://${url}`;
          const coords = this._getChromeCoords(win, "#tabs-newtab-button, #new-tab-button");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: opts.brief || `Opening new tab (${fullUrl})…`,
            badge: "tab",
            clicking: true,
          });
          const tab = win.gBrowser.addTrustedTab(fullUrl, {
            inBackground: opts.active === false,
          });
          state.agentTab = tab;
          if (opts.active !== false) {
            win.gBrowser.selectedTab = tab;
          }
          this._syncCursorOverlays(win);
          await this._waitForTabReady(win, tab.linkedBrowser, 3500);
          const res = {
            index: Array.from(win.gBrowser.tabs).indexOf(tab),
            title: tab.label,
            url: tab.linkedBrowser?.currentURI?.spec || fullUrl,
          };
          logs.push({ action: `browser.tabs.open(${JSON.stringify(fullUrl)})`, result: res });
          return res;
        },
        target: async (target, brief) => {
          const tab = resolveTab(target);
          if (tab) {
            state.agentTab = tab;
            this._syncCursorOverlays(win);
            const c = this._mapContentToWindowCoords(win, {
              cx: 400,
              cy: 240,
              viewW: 800,
              viewH: 600,
            });
            await stepCursor(
              {
                ...c,
                cursor: "default",
                brief: brief || `Inspecting "${tab.label}"…`,
                badge: "tab",
              },
              600
            );
          }
          logs.push({ action: `browser.tabs.target(${JSON.stringify(target)})`, title: tab?.label });
          return { title: tab?.label, url: tab?.linkedBrowser?.currentURI?.spec };
        },
        switch: async (target, brief) => {
          const tab = resolveTab(target);
          if (tab) {
            const coords = this._getChromeCoords(win, tab);
            await stepCursor({
              ...coords,
              cursor: "pointer",
              brief: brief || `Switching to tab "${tab.label}"…`,
              badge: "tab",
              clicking: true,
            });
            state.agentTab = tab;
            win.gBrowser.selectedTab = tab;
            state.chromeDirty = true;
            this._syncCursorOverlays(win);
          }
          logs.push({ action: `browser.tabs.switch(${JSON.stringify(target)})`, title: tab?.label });
          return { title: tab?.label, url: tab?.linkedBrowser?.currentURI?.spec };
        },
        close: async (target, brief) => {
          const tab = resolveTab(target);
          const label = tab?.label || "";
          if (tab && win.gBrowser.tabs.length > 1) {
            const coords = this._getChromeCoords(win, tab);
            await stepCursor({
              ...coords,
              cursor: "pointer",
              brief: brief || `Closing tab "${label}"…`,
              badge: "close",
              clicking: true,
            });
            win.gBrowser.removeTab(tab);
            if (state.agentTab === tab) {
              state.agentTab = win.gBrowser?.selectedTab || null;
            }
            state.chromeDirty = true;
            this._syncCursorOverlays(win);
          }
          logs.push({ action: `browser.tabs.close(${JSON.stringify(target)})`, closed: label });
          return { closed: label };
        },
        pin: async (target, pinned = true) => {
          const tab = resolveTab(target);
          if (tab) {
            const coords = this._getChromeCoords(win, tab);
            await stepCursor({
              ...coords,
              cursor: "pointer",
              brief: `${pinned ? "Pinning" : "Unpinning"} tab "${tab.label}"…`,
              badge: "pin",
              clicking: true,
            });
            if (pinned) {
              win.gBrowser.pinTab(tab);
            } else {
              win.gBrowser.unpinTab(tab);
            }
            state.chromeDirty = true;
          }
          logs.push({ action: `browser.tabs.pin(${JSON.stringify(target)}, ${pinned})` });
          return { pinned, title: tab?.label };
        },
        duplicate: async target => {
          const tab = resolveTab(target);
          if (tab && win.gBrowser.duplicateTab) {
            const dup = win.gBrowser.duplicateTab(tab);
            win.gBrowser.selectedTab = dup;
            state.chromeDirty = true;
          }
          logs.push({ action: "browser.tabs.duplicate" });
          return { duplicated: tab?.label };
        },
        mute: async target => {
          const tab = resolveTab(target);
          tab?.toggleMuteAudio?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.tabs.mute" });
          return { muted: Boolean(tab?.linkedBrowser?.audioMuted) };
        },
      },
      sidebar: {
        open: async (panel = "viewBookmarksSidebar", brief) => {
          const map = {
            bookmarks: "viewBookmarksSidebar",
            history: "viewHistorySidebar",
            tabs: "viewTabsSidebar",
            synced: "viewTabsSidebar",
          };
          const id = map[String(panel).toLowerCase()] || panel || "viewBookmarksSidebar";
          const coords = this._getChromeCoords(win, "#sidebar-button, #sidebar-container");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: brief || `Opening sidebar (${id})…`,
            badge: "sidebar",
            clicking: true,
          });
          await win.SidebarController?.show?.(id);
          state.chromeDirty = true;
          logs.push({ action: `browser.sidebar.open(${JSON.stringify(id)})` });
          return { open: true, panel: id };
        },
        close: async brief => {
          const coords = this._getChromeCoords(win, "#sidebar-close, #sidebar-button");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: brief || "Closing sidebar…",
            badge: "sidebar",
            clicking: true,
          });
          win.SidebarController?.hide?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.sidebar.close()" });
          return { open: false };
        },
        toggle: async (panel, brief) => {
          const map = {
            bookmarks: "viewBookmarksSidebar",
            history: "viewHistorySidebar",
            tabs: "viewTabsSidebar",
          };
          const id = panel ? map[String(panel).toLowerCase()] || panel : undefined;
          const coords = this._getChromeCoords(win, "#sidebar-button, #sidebar-container");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: brief || `Toggling sidebar${id ? ` (${id})` : ""}…`,
            badge: "sidebar",
            clicking: true,
          });
          await win.SidebarController?.toggle?.(id);
          state.chromeDirty = true;
          logs.push({ action: `browser.sidebar.toggle(${JSON.stringify(id || "")})` });
          return { open: Boolean(win.SidebarController?.isOpen) };
        },
        verticalTabs: async enabled => {
          const cur = Services.prefs.getBoolPref("sidebar.verticalTabs", false);
          const next = typeof enabled === "boolean" ? enabled : !cur;
          const coords = this._getChromeCoords(win, "#sidebar-container, #TabsToolbar");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: `${next ? "Enabling" : "Disabling"} vertical tabs…`,
            badge: "ui",
            clicking: true,
          });
          Services.prefs.setBoolPref("sidebar.verticalTabs", next);
          state.chromeDirty = true;
          logs.push({ action: `browser.sidebar.verticalTabs(${next})` });
          return { verticalTabs: next };
        },
      },
      appbar: {
        open: async (urlOrApp, brief) => {
          const coords = this._getChromeCoords(win, "#appbar-container");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: brief || `Opening Appbar${urlOrApp ? `: ${urlOrApp}` : ""}…`,
            badge: "appbar",
            clicking: true,
          });
          const tm = win.AppbarController?.tabManager;
          if (urlOrApp && tm) {
            const fullUrl = /^https?:\/\/|^about:|^chrome:/i.test(String(urlOrApp))
              ? String(urlOrApp)
              : `https://${urlOrApp}`;
            let existing = tm.tabs?.find(
              t =>
                t.url?.toLowerCase().includes(String(urlOrApp).toLowerCase()) ||
                t.title?.toLowerCase().includes(String(urlOrApp).toLowerCase())
            );
            if (!existing && tm.addTab) {
              existing = tm.addTab(fullUrl, String(urlOrApp));
            }
            if (existing && tm.selectTab) {
              tm.selectTab(existing.id);
            }
          } else {
            win.AppbarController?.toggleTool?.("viewCustomizeAppbar");
          }
          state.chromeDirty = true;
          logs.push({ action: `browser.appbar.open(${JSON.stringify(urlOrApp || "")})` });
          return { appbarOpen: Boolean(win.AppbarController?.isOpen) };
        },
        close: async brief => {
          const coords = this._getChromeCoords(win, "#appbar-close, #appbar-container");
          await stepCursor({
            ...coords,
            cursor: "pointer",
            brief: brief || "Closing Appbar panel…",
            badge: "appbar",
            clicking: true,
          });
          win.AppbarController?.hidePanel?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.appbar.close()" });
          return { appbarOpen: false };
        },
        toggleMobile: async () => {
          win.document.getElementById("appbar-toggle-mobile-button")?.click();
          state.chromeDirty = true;
          logs.push({ action: "browser.appbar.toggleMobile()" });
          return { toggled: true };
        },
      },
      zoom: {
        in: async () => {
          win.FullZoom?.enlarge?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.zoom.in()" });
          return { zoom: win.ZoomManager?.zoom };
        },
        out: async () => {
          win.FullZoom?.reduce?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.zoom.out()" });
          return { zoom: win.ZoomManager?.zoom };
        },
        reset: async () => {
          win.FullZoom?.reset?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.zoom.reset()" });
          return { zoom: win.ZoomManager?.zoom };
        },
        set: async level => {
          if (win.ZoomManager && typeof level === "number") {
            win.ZoomManager.zoom = level;
            state.chromeDirty = true;
          }
          logs.push({ action: `browser.zoom.set(${level})` });
          return { zoom: win.ZoomManager?.zoom };
        },
      },
      find: async text => {
        const fb = await win.gFindBarPromise;
        if (fb) {
          fb.open();
          if (fb._findField && text !== undefined) {
            fb._findField.value = String(text);
            fb._find(String(text));
          }
          state.chromeDirty = true;
        }
        logs.push({ action: `browser.find(${JSON.stringify(text)})` });
        return { find: text };
      },
      theme: {
        set: async mode => {
          const m = String(mode).toLowerCase();
          const val = m === "dark" ? 0 : m === "light" ? 1 : 2;
          Services.prefs.setIntPref("layout.css.prefers-color-scheme.content-override", val);
          state.chromeDirty = true;
          logs.push({ action: `browser.theme.set(${JSON.stringify(m)})` });
          return { theme: m };
        },
      },
      prefs: {
        get: name => {
          const t = Services.prefs.getPrefType(name);
          if (t === Services.prefs.PREF_BOOL) {
            return Services.prefs.getBoolPref(name);
          }
          if (t === Services.prefs.PREF_INT) {
            return Services.prefs.getIntPref(name);
          }
          if (t === Services.prefs.PREF_STRING) {
            return Services.prefs.getStringPref(name);
          }
          return null;
        },
        set: (name, value) => {
          if (typeof value === "boolean") {
            Services.prefs.setBoolPref(name, value);
          } else if (typeof value === "number") {
            Services.prefs.setIntPref(name, Math.round(value));
          } else {
            Services.prefs.setStringPref(name, String(value));
          }
          state.chromeDirty = true;
          logs.push({ action: `browser.prefs.set(${JSON.stringify(name)}, ${JSON.stringify(value)})` });
          return { [name]: value };
        },
        reset: name => {
          Services.prefs.clearUserPref(name);
          state.chromeDirty = true;
          logs.push({ action: `browser.prefs.reset(${JSON.stringify(name)})` });
          return { reset: name };
        },
      },
      chrome: async (fn, brief) => {
        await stepCursor(
          {
            x: 48,
            y: 12,
            cursor: "pointer",
            brief: brief || "Controlling browser chrome…",
            badge: "chrome",
            clicking: true,
          },
          380
        );
        const res = await fn({
          window: win,
          document: win.document,
          gBrowser: win.gBrowser,
          SidebarController: win.SidebarController,
          AppbarController: win.AppbarController,
          Services,
        });
        state.chromeDirty = true;
        logs.push({ action: "browser.chrome()", result: res });
        return res;
      },
      clickChrome: async (target, brief) => {
        const doc = win.document;
        let el = null;
        try {
          el = doc.querySelector(target);
        } catch (e) {}
        if (!el) {
          const q = String(target).toLowerCase();
          el = Array.from(
            doc.querySelectorAll("toolbarbutton, button, tab, [role='button'], hbox[id], image[id]")
          ).find(node => {
            const hay = `${node.id || ""} ${node.getAttribute("label") || ""} ${
              node.getAttribute("tooltiptext") || ""
            } ${node.getAttribute("aria-label") || ""}`.toLowerCase();
            return hay.includes(q);
          });
        }
        const coords = this._getChromeCoords(win, el || target);
        const label =
          el?.getAttribute("label") ||
          el?.getAttribute("tooltiptext") ||
          el?.id ||
          String(target);
        await stepCursor({
          ...coords,
          cursor: "pointer",
          brief: brief || `Clicking browser control "${label}"…`,
          badge: "ui",
          clicking: true,
        });
        if (el) {
          if (typeof el.doCommand === "function") {
            el.doCommand();
          } else {
            el.click?.();
          }
        }
        state.chromeDirty = true;
        logs.push({ action: `browser.clickChrome(${JSON.stringify(target)})`, found: Boolean(el) });
        return { clicked: label, found: Boolean(el) };
      },
      window: {
        fullscreen: async enabled => {
          const next = typeof enabled === "boolean" ? enabled : !win.fullScreen;
          win.fullScreen = next;
          state.chromeDirty = true;
          logs.push({ action: `browser.window.fullscreen(${next})` });
          return { fullScreen: next };
        },
        minimize: async () => {
          win.minimize();
          return { minimized: true };
        },
        maximize: async () => {
          win.maximize();
          return { maximized: true };
        },
      },
    };

    const cursorAPI = {
      move: async (x, y, opts = {}) => {
        await stepCursor({
          x,
          y,
          cursor: opts.cursor || "default",
          brief: opts.brief || state.cursorState.brief,
          badge: opts.badge || "move",
          clicking: Boolean(opts.clicking),
        });
      },
      say: async (brief, badge = "live") => {
        await stepCursor(
          {
            x: state.cursorState.toX ?? 48,
            y: state.cursorState.toY ?? 26,
            cursor: state.cursorState.cursor || "default",
            brief,
            badge,
          },
          360
        );
      },
      wait: ms => this._wait(win, Math.min(4000, Math.max(50, Number(ms) || 400))),
    };

    try {
      const sandbox = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
        wantComponents: true,
        wantGlobalProperties: [
          "URL",
          "URLSearchParams",
          "TextEncoder",
          "TextDecoder",
          "crypto",
          "structuredClone",
          "fetch",
        ],
      });
      sandbox.browser = browserAPI;
      sandbox.page = pageAPI;
      sandbox.cursor = cursorAPI;
      sandbox.window = win;
      sandbox.document = win.document;
      sandbox.gBrowser = win.gBrowser;
      sandbox.Services = Services;

      const returnValue = await Cu.evalInSandbox(`(async () => {\n${code}\n})()`, sandbox);
      await this._wait(win, 550);
      const snapshot = await this._collectBrowserContext(win);
      let safeReturn = null;
      try {
        safeReturn = JSON.parse(JSON.stringify(returnValue ?? null));
      } catch (e) {
        safeReturn = String(returnValue);
      }
      return {
        ok: true,
        returnValue: safeReturn,
        actions: logs,
        activeTab: snapshot.activeTab,
        tabCount: snapshot.tabs.length,
      };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || String(err),
        actions: logs,
      };
    }
  }

  static isAgentRunning(win) {
    return Boolean(this._getState(win).chat?.running);
  }

  static stopAgent(win) {
    const state = this._getState(win);
    if (state.chat?.abortController) {
      state.chat.abortController.abort();
      state.chat.abortController = null;
    }
    state.chat.running = false;
    state.agentTab = null;
    state.mentionedTabs?.clear();
    this._hideCursor(win);
    this._syncRunningStateUI(win);
  }

  static resetChat(win) {
    this.stopAgent(win);
    const state = this._getState(win);
    state.chat.title = "New chat";
    state.chat.messages = [];
    state.chat.turns = [];
    const doc = win.document;
    const titleEl = doc.getElementById("desktop-chat-title");
    const histEl = doc.getElementById("desktop-active-chat-item");
    if (titleEl) {
      titleEl.textContent = "New chat";
    }
    if (histEl) {
      histEl.textContent = "New chat";
    }
    const stageHost = doc.getElementById("desktop-operator-stage-host");
    const stageFrame = doc.getElementById("desktop-operator-frame");
    if (stageHost && stageFrame && !stageHost.contains(stageFrame)) {
      stageHost.appendChild(stageFrame);
    }
    const thread = doc.getElementById("desktop-chat-thread");
    if (thread) {
      thread.replaceChildren();
    }
    win.OneAgentUI?.hideNotchResponse?.();
  }

  static _syncRunningStateUI(win) {
    const state = this._getState(win);
    const running = Boolean(state.chat?.running);
    const doc = win.document;
    doc.getElementById("tabbrowser-tabbox")?.toggleAttribute("agent-running", running);
    doc.getElementById("desktop-composer-send-btn")?.toggleAttribute("running", running);
  }

  static _makeConciseResponse(mdText) {
    const clean = String(mdText || "").trim();
    if (!clean) {
      return "";
    }
    const paragraphs = clean
      .split(/\n{2,}/)
      .map(p => p.trim())
      .filter(Boolean);
    if (paragraphs.length <= 2 && clean.length <= 360) {
      return clean;
    }
    const picked = [];
    let len = 0;
    for (const p of paragraphs) {
      if (p.startsWith("#") && picked.length === 0) {
        continue;
      }
      picked.push(p);
      len += p.length;
      if (len >= 280 || picked.length >= 2) {
        break;
      }
    }
    return picked.join("\n\n") || clean.slice(0, 320);
  }

  static _createTurnDOM(win, turn) {
    const doc = win.document;
    const thread = doc.getElementById("desktop-chat-thread");
    if (!thread) {
      return {};
    }

    const userRow = doc.createElement("div");
    userRow.className = "desktop-msg desktop-msg-user";
    const userBubble = doc.createElement("div");
    userBubble.className = "desktop-user-bubble";
    for (const c of turn.chips || []) {
      const chipEl = win.OneAgentUI?.createChipElement
        ? win.OneAgentUI.createChipElement(c.iconSrc, c.name, c.tooltip)
        : doc.createTextNode(`@${c.cleanName || c.name} `);
      userBubble.append(chipEl, " ");
    }
    const cleanUserText = turn.userText
      .replace(new RegExp((turn.chips || []).map(c => `@${c.cleanName}`).join("|") || "^$", "g"), "")
      .trim();
    userBubble.append(cleanUserText || turn.userText);
    userRow.append(userBubble);

    const asstRow = doc.createElement("div");
    asstRow.className = "desktop-msg desktop-msg-assistant chat-rich-text";

    const thinkDetails = doc.createElement("details");
    thinkDetails.className = "desktop-collapsible";
    thinkDetails.open = false;
    const thinkSummary = doc.createElement("summary");
    thinkSummary.className = "desktop-collapsible-summary";
    const thinkLabel = doc.createElement("span");
    thinkLabel.className = "notch-status-line";
    thinkLabel.textContent = "Thinking…";
    const thinkChevron = doc.createElement("img");
    thinkChevron.className = "desktop-collapsible-chevron";
    thinkChevron.src = "chrome://global/skin/icons/arrow-down-12.svg";
    thinkSummary.append(thinkLabel, thinkChevron);
    const thinkBody = doc.createElement("div");
    thinkBody.className = "desktop-collapsible-body";
    thinkDetails.append(thinkSummary, thinkBody);

    const browserDetails = doc.createElement("details");
    browserDetails.className = "desktop-collapsible desktop-browser-tool";
    browserDetails.open = true;
    browserDetails.hidden = true;
    const browserSummary = doc.createElement("summary");
    browserSummary.className = "desktop-collapsible-summary";
    const browserLabel = doc.createElement("span");
    browserLabel.className = "notch-status-line";
    browserLabel.textContent = "Browser";
    const browserChevron = doc.createElement("img");
    browserChevron.className = "desktop-collapsible-chevron";
    browserChevron.src = "chrome://global/skin/icons/arrow-down-12.svg";
    browserSummary.append(browserLabel, browserChevron);
    const browserSlot = doc.createElement("div");
    browserDetails.append(browserSummary, browserSlot);

    const finalWrap = doc.createElement("div");
    finalWrap.hidden = true;
    const finalContent = doc.createElement("div");
    const actionsRow = doc.createElement("div");
    actionsRow.className = "desktop-msg-actions";
    const copyBtn = doc.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "desktop-icon-btn";
    copyBtn.title = "Copy response";
    const copyImg = doc.createElement("img");
    copyImg.src = "chrome://global/skin/icons/edit-copy.svg";
    copyBtn.append(copyImg);
    copyBtn.addEventListener("click", () => {
      Cc["@mozilla.org/widget/clipboardhelper;1"]
        .getService(Ci.nsIClipboardHelper)
        .copyString(turn.finalText || "");
    });
    const regenBtn = doc.createElement("button");
    regenBtn.type = "button";
    regenBtn.className = "desktop-icon-btn";
    regenBtn.title = "Regenerate";
    const regenImg = doc.createElement("img");
    regenImg.src = "chrome://global/skin/icons/arrow-counterclockwise-16.svg";
    regenBtn.append(regenImg);
    regenBtn.addEventListener("click", () => {
      if (!this.isAgentRunning(win)) {
        this.sendUserMessage(win, {
          text: turn.userText,
          chips: turn.chips,
          chipMap: turn.chipMap,
        });
      }
    });
    actionsRow.append(copyBtn, regenBtn);
    finalWrap.append(finalContent, actionsRow);

    asstRow.append(thinkDetails, browserDetails, finalWrap);
    thread.append(userRow, asstRow);

    const scroller = doc.getElementById("desktop-chat-messages");
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }

    return {
      userRow,
      asstRow,
      thinkDetails,
      thinkLabel,
      thinkBody,
      browserDetails,
      browserLabel,
      browserSlot,
      finalWrap,
      finalContent,
    };
  }

  static _syncActiveTurnUI(win) {
    const state = this._getState(win);
    const turns = state.chat?.turns || [];
    const turn = turns[turns.length - 1];
    if (turn) {
      this._syncTurnUI(win, turn);
    }
  }

  static _syncTurnUI(win, turn) {
    const doc = win.document;
    const dom = turn.dom;
    if (dom) {
      if (dom.thinkDetails) {
        dom.thinkDetails.hidden = Boolean(turn.thinkingDone && !turn.thinkingText?.trim());
      }
      if (dom.thinkLabel) {
        if (turn.thinkingDone) {
          dom.thinkLabel.textContent = `Thought for ${Math.max(1, turn.thinkingSeconds)}s`;
          dom.thinkLabel.classList.remove("notch-status-line");
        } else {
          dom.thinkLabel.textContent = "Thinking…";
          dom.thinkLabel.classList.add("notch-status-line");
        }
      }
      if (dom.thinkBody) {
        dom.thinkBody.textContent = turn.thinkingText || "Reasoning about request…";
      }

      if (turn.browserUsed && dom.browserDetails) {
        dom.browserDetails.hidden = false;
        const stageFrame = doc.getElementById("desktop-operator-frame");
        if (stageFrame && dom.browserSlot && !dom.browserSlot.contains(stageFrame)) {
          dom.browserSlot.appendChild(stageFrame);
          this._renderStreamTick(win);
        }
        if (dom.browserLabel) {
          dom.browserLabel.textContent = "Browser";
          dom.browserLabel.classList.toggle("notch-status-line", Boolean(turn.browserRunning));
        }
        const fillEl = doc.getElementById("desktop-operator-fill");
        const knobEl = doc.getElementById("desktop-operator-knob");
        const liveBtn = doc.getElementById("desktop-operator-live-btn");
        const pct = `${turn.browserRunning ? Math.max(15, turn.browserProgress || 25) : 100}%`;
        if (fillEl) {
          fillEl.style.width = pct;
        }
        if (knobEl) {
          knobEl.style.left = pct;
        }
        if (liveBtn) {
          liveBtn.textContent = turn.browserRunning ? "● LIVE" : "DONE";
        }
      }

      // Gate rule: while Browser is running, nothing is appended to the final response
      if (dom.finalWrap && dom.finalContent) {
        if (turn.browserRunning || !turn.finalText) {
          dom.finalWrap.hidden = true;
        } else {
          dom.finalWrap.hidden = false;
          win.OneAgentUI?.renderRichContainer?.(dom.finalContent, turn.finalText, turn.chipMap, {
            withHeader: false,
          });
        }
      }

      const scroller = doc.getElementById("desktop-chat-messages");
      if (scroller) {
        const stageFrame = doc.getElementById("desktop-operator-frame");
        if (turn.browserRunning && stageFrame && dom.browserSlot?.contains(stageFrame)) {
          stageFrame.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } else {
          scroller.scrollTop = scroller.scrollHeight;
        }
      }
    }

    // Sync Browser Mode (#notch-response): no embedded browser, no expanded thinking/tool calls, concise response
    if (win.OneAgentUI?.renderNotchResponse) {
      if (turn.browserRunning || !turn.finalText) {
        win.OneAgentUI.renderNotchResponse(
          `[[status:${turn.statusText || "Thinking…"}]]`,
          turn.chipMap
        );
      } else if (!turn.done) {
        const conciseLive = this._makeConciseResponse(turn.finalText);
        win.OneAgentUI.renderNotchResponse(
          `[[status:${turn.statusText || "Responding…"}]]\n${conciseLive}`,
          turn.chipMap
        );
      } else {
        win.OneAgentUI.renderNotchResponse(
          turn.conciseText || this._makeConciseResponse(turn.finalText),
          turn.chipMap
        );
      }
    }
  }

  static _buildSystemPrompt(contextSnapshot) {
    return [
      `You are OneAgent (powered by ${OLLAMA_MODEL}), integrated directly inside the Firefox browser.`,
      `You can control ANY aspect of the browser and active webpage programmatically by writing a fenced \`\`\`browser JavaScript block (do NOT use JSON tool calls or MCP schemas).`,
      `When a user request involves opening/switching/closing/pinning tabs, navigating to a URL, clicking/typing/scrolling on a webpage, reading page content, toggling sidebars (bookmarks/history/vertical tabs), opening the Appbar, zooming, searching on page, changing theme/preferences, or any browser interaction:`,
      `1. First think briefly about the plan.`,
      `2. Output a single \`\`\`browser ... \`\`\` async JS block using the provided globals:`,
      `   - await browser.navigate(url, brief?)`,
      `   - await browser.back() / await browser.forward() / await browser.reload()`,
      `   - await browser.tabs.list() / await browser.tabs.target(indexOrTitle) / await browser.tabs.open(url, { active: false }) / await browser.tabs.switch(indexOrTitle) / await browser.tabs.close(indexOrTitle) / await browser.tabs.pin(indexOrTitle, true)`,
      `   - IMPORTANT: Check Current Browser Snapshot "tabs" FIRST. If a tab matching the request or @mentioned item already exists in "tabs", do NOT overwrite the user's active tab with browser.navigate(url)! Use await browser.tabs.target(indexOrTitle) to inspect/work on it in the background (leaving the user on their current tab) or await browser.tabs.switch(indexOrTitle) only if asked to switch tabs, then call page.read() / page.observe().`,
      `   - await browser.sidebar.open("bookmarks" | "history" | "tabs") / await browser.sidebar.close() / await browser.sidebar.toggle(panel?) / await browser.sidebar.verticalTabs(enabled?)`,
      `   - await browser.appbar.open(url?) / await browser.appbar.close() / await browser.appbar.toggleMobile()`,
      `   - await browser.zoom.in() / await browser.zoom.out() / await browser.zoom.reset() / await browser.zoom.set(1.25)`,
      `   - await browser.find(text) / await browser.theme.set("dark" | "light" | "system") / browser.prefs.get(name) / browser.prefs.set(name, value)`,
      `   - await browser.clickChrome(idOrLabel, brief?) / await browser.window.fullscreen(enabled?)`,
      `   - await browser.chrome(({ window, document, gBrowser, SidebarController, AppbarController, Services }) => { ... }, brief?)`,
      `   - await page.observe() / await page.read() / await page.click(refOrSelectorOrText, brief?) / await page.type(refOrSelectorOrText, text, { submit: true }) / await page.scroll("down" | "up" | "top" | "bottom") / await page.hover(target) / await page.eval(codeOrFn)`,
      `   - await cursor.move(xPct, yPct, { cursor, brief, badge }) / await cursor.say(brief)`,
      `3. Stop immediately after the closing \`\`\` of the \`\`\`browser block so the browser can execute it and return the live result.`,
      `4. Once the browser action result is returned (or if no browser action is needed), write a clear, helpful Markdown response (supports LaTeX $...$ / $$...$$ and inline [[chip:Name]] tokens). Start your final response with a concise 1-2 sentence summary paragraph before any deeper details.`,
      ``,
      `Current Browser Snapshot:`,
      JSON.stringify(contextSnapshot),
    ].join("\n");
  }

  static _extractBrowserBlock(text) {
    const str = String(text || "");
    const m =
      str.match(/```browser\s*\n([\s\S]*?)```/i) ||
      str.match(/```(?:js|javascript)\s*\n([\s\S]*?\b(?:browser|page|cursor)\.[a-zA-Z][\s\S]*?)```/i);
    if (!m) {
      return null;
    }
    return {
      fullMatch: m[0],
      code: m[1].trim(),
      index: m.index,
    };
  }

  static async _streamOllamaTurn(win, messages, signal, onDelta) {
    const res = await win.fetch(OLLAMA_CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        stream: true,
        think: true,
        messages,
      }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Ollama HTTP ${res.status}: ${await res.text()}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let thinking = "";
    let content = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        try {
          const parsed = JSON.parse(line);
          if (parsed.message?.thinking) {
            thinking += parsed.message.thinking;
          }
          if (parsed.message?.content) {
            content += parsed.message.content;
          }
          onDelta?.({ thinking, content, done: Boolean(parsed.done) });
          const stripped = content.replace(/<think>[\s\S]*?<\/think>/gi, "");
          if (this._extractBrowserBlock(stripped)) {
            try {
              await reader.cancel();
            } catch (e) {}
            return { thinking, content };
          }
        } catch (e) {}
      }
    }
    return { thinking, content };
  }

  static async sendUserMessage(win, { text = "", chips = [], chipMap = new Map() } = {}) {
    const state = this._getState(win);
    if (state.chat.running) {
      this.stopAgent(win);
    }

    const promptText = String(text || "").trim() || (chips.length ? `Inspect ${chips.map(c => c.name).join(", ")}` : "");
    if (!promptText) {
      return;
    }

    if (state.chat.turns.length === 0) {
      const shortTitle = promptText.replace(/^@\S+\s*/, "").slice(0, 38) || promptText.slice(0, 38);
      state.chat.title = shortTitle;
      const doc = win.document;
      const titleEl = doc.getElementById("desktop-chat-title");
      const histEl = doc.getElementById("desktop-active-chat-item");
      if (titleEl) {
        titleEl.textContent = shortTitle;
      }
      if (histEl) {
        histEl.textContent = shortTitle;
      }
    }

    const allTabs = Array.from(win.gBrowser?.tabs || []);
    const matchedTabs = new Set();
    const chipLines = [];
    for (const c of chips) {
      const clean = String(c.cleanName || c.name || "").replace(/^@/, "").toLowerCase();
      const tip = String(c.tooltip || "").toLowerCase();
      const match = allTabs.find(t => {
        const spec = (t.linkedBrowser?.currentURI?.spec || "").toLowerCase();
        const label = (t.label || "").toLowerCase();
        return (tip && spec === tip) || (clean && (label === clean || label.includes(clean)));
      });
      if (match) {
        matchedTabs.add(match);
        const idx = allTabs.indexOf(match);
        chipLines.push(
          `Existing Open Tab #${idx}: title="${match.label}", url="${match.linkedBrowser?.currentURI?.spec || c.tooltip}" (already open — inspect in background with browser.tabs.target(${idx}), do not overwrite current tab)`
        );
      } else {
        chipLines.push(`${c.name} (${c.tooltip})`);
      }
    }

    const abortController = new win.AbortController();
    state.mentionedTabs = matchedTabs;
    state.agentTab = matchedTabs.size
      ? matchedTabs.values().next().value
      : win.gBrowser?.selectedTab || null;
    state.chat.running = true;
    state.chat.abortController = abortController;
    this._syncRunningStateUI(win);

    const turn = {
      id: Date.now(),
      userText: promptText,
      chips,
      chipMap,
      thinkingText: "",
      thinkingDone: false,
      thinkingSeconds: 1,
      browserUsed: false,
      browserRunning: false,
      browserProgress: 0,
      browserSteps: [],
      statusText: "Thinking…",
      finalText: "",
      conciseText: "",
      done: false,
      dom: null,
    };
    turn.dom = this._createTurnDOM(win, turn);
    state.chat.turns.push(turn);
    this._syncTurnUI(win, turn);

    const thinkStart = Date.now();
    const chipContext = chipLines.length ? `\nAttached/Mentioned items:\n- ${chipLines.join("\n- ")}` : "";
    state.chat.messages.push({
      role: "user",
      content: `${promptText}${chipContext}`,
    });

    try {
      let maxLoops = 5;
      while (maxLoops-- > 0 && !abortController.signal.aborted) {
        const snapshot = await this._collectBrowserContext(win);
        const forceFinal = maxLoops === 0;
        const reqMessages = [
          { role: "system", content: this._buildSystemPrompt(snapshot) },
          ...state.chat.messages,
        ];
        if (forceFinal) {
          reqMessages.push({
            role: "user",
            content:
              "All browser actions are complete. Now write the final user-facing Markdown summary response (do NOT output a ```browser block).",
          });
        }

        let roundThinking = "";
        let roundContent = "";
        const prevThinking = turn.thinkingText;

        const streamRes = await this._streamOllamaTurn(
          win,
          reqMessages,
          abortController.signal,
          ({ thinking, content }) => {
            roundThinking = thinking;
            roundContent = content;

            let inlineThink = "";
            let cleaned = content;
            const thinkMatch = cleaned.match(/<think>([\s\S]*?)(?:<\/think>|$)/i);
            if (thinkMatch) {
              inlineThink = thinkMatch[1].trim();
              cleaned = cleaned.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
            }

            const combinedRoundThink = [thinking.trim(), inlineThink].filter(Boolean).join("\n");
            turn.thinkingText = [prevThinking, combinedRoundThink].filter(Boolean).join("\n\n");
            turn.thinkingSeconds = Math.max(1, Math.round((Date.now() - thinkStart) / 1000));

            const openFenceIdx = cleaned.search(/```(?:browser|js|javascript)/i);
            const partialFence = /`{1,3}[a-z]*$/i.test(cleaned);
            if (openFenceIdx !== -1) {
              const preCommentary = cleaned.slice(0, openFenceIdx).trim();
              if (preCommentary && !turn.thinkingText.includes(preCommentary)) {
                turn.thinkingText = [turn.thinkingText, preCommentary].filter(Boolean).join("\n\n");
              }
              turn.browserUsed = true;
              turn.browserRunning = true;
              turn.finalText = "";
              turn.statusText = "Browsing…";
              if (!state.cursorState.active) {
                this._setCursor(win, {
                  x: 48,
                  y: 36,
                  cursor: "default",
                  brief: `Working on "${this._getAgentTab(win)?.label || "tab"}"…`,
                  badge: "live",
                });
              }
              // Gate rule: do not append to finalText once browser is called
            } else if (!turn.browserRunning && !partialFence) {
              turn.finalText = cleaned;
              turn.statusText = cleaned ? "Responding…" : "Thinking…";
            }
            this._syncTurnUI(win, turn);
          }
        );

        roundThinking = streamRes.thinking;
        roundContent = streamRes.content;
        const cleanedContent = roundContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
        const browserBlock = forceFinal ? null : this._extractBrowserBlock(cleanedContent);

        if (!browserBlock) {
          const strippedFinal = cleanedContent
            .replace(/```(?:browser|js|javascript)\s*\n[\s\S]*?```/gi, "")
            .trim();
          turn.thinkingDone = true;
          turn.browserRunning = false;
          turn.finalText = strippedFinal || cleanedContent || roundContent || "Done.";
          turn.conciseText = this._makeConciseResponse(turn.finalText);
          state.chat.messages.push({
            role: "assistant",
            content: turn.finalText,
          });
          break;
        }

        // Execute the ```browser action block while keeping final response gated
        turn.browserUsed = true;
        turn.browserRunning = true;
        turn.finalText = "";
        const stepRecord = { input: browserBlock.code, output: "Executing in browser…" };
        turn.browserSteps.push(stepRecord);
        turn.statusText = "Browser: executing actions…";
        this._syncTurnUI(win, turn);

        const execResult = await this._executeBrowserScript(win, browserBlock.code, stepInfo => {
          turn.browserProgress = stepInfo.progress;
          if (stepInfo.brief) {
            turn.statusText = `Browser: ${stepInfo.brief}`;
            turn.thinkingText = [
              turn.thinkingText,
              `• [${stepInfo.badge || "action"}] ${stepInfo.brief}`,
            ]
              .filter(Boolean)
              .join("\n");
          }
          this._syncTurnUI(win, turn);
        });

        // Hide the digital cursor immediately once browser actions complete
        this._hideCursor(win);

        stepRecord.output = JSON.stringify(execResult, null, 2);
        turn.browserRunning = false;
        turn.browserProgress = 100;
        turn.statusText = "Synthesizing response…";
        this._syncTurnUI(win, turn);

        state.chat.messages.push({
          role: "assistant",
          content: `\`\`\`browser\n${browserBlock.code}\n\`\`\``,
        });
        state.chat.messages.push({
          role: "user",
          content: `[Browser Execution Result]: ${JSON.stringify(execResult)}\nNow provide the final response to the user (or another \`\`\`browser block only if more actions are required).`,
        });
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        turn.browserRunning = false;
        turn.thinkingDone = true;
        turn.finalText = `**Error communicating with Ollama (${OLLAMA_MODEL}):** ${err?.message || String(err)}`;
        turn.conciseText = turn.finalText;
      }
    } finally {
      this._hideCursor(win);
      state.agentTab = null;
      state.mentionedTabs?.clear();
      turn.thinkingDone = true;
      turn.browserRunning = false;
      turn.done = true;
      if (!turn.finalText && !abortController.signal.aborted) {
        turn.finalText = "Completed browser action.";
      }
      turn.conciseText = this._makeConciseResponse(turn.finalText);
      state.chat.running = false;
      state.chat.abortController = null;
      this._syncRunningStateUI(win);
      this._syncTurnUI(win, turn);
    }
  }

  static runBrowserDemo(win) {
    return this.sendUserMessage(win, {
      text: "Summarize the current tab",
      chips: [],
      chipMap: new Map(),
    });
  }
}
