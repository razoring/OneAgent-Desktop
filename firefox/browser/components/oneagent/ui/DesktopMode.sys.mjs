/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const PIP_URI = "chrome://browser/content/oneagent/desktop-pip.xhtml";
import { LLMTransport } from "moz-src:///browser/components/oneagent/core/LLMTransport.sys.mjs";
import { Prompt, HELP_DOCS } from "moz-src:///browser/components/oneagent/core/Prompt.sys.mjs";
import { AgentLoop } from "moz-src:///browser/components/oneagent/runtime/AgentLoop.sys.mjs";
import { PageIndex } from "moz-src:///browser/components/oneagent/runtime/PageIndex.sys.mjs";
import { Input } from "moz-src:///browser/components/oneagent/runtime/Input.sys.mjs";
import {
  checkSyntax,
  normalizeCode,
  computeEffect,
  extractPrices,
  matchModel,
  compareRows,
} from "moz-src:///browser/components/oneagent/runtime/Sandbox.sys.mjs";
import { BrowserSDK } from "moz-src:///browser/components/oneagent/sdk/BrowserSDK.sys.mjs";
import { DomainsSystem } from "moz-src:///browser/components/oneagent/sdk/DomainsSystem.sys.mjs";
import { OneAgentParent } from "moz-src:///browser/components/oneagent/actors/OneAgentParent.sys.mjs";

const CURSOR_PATHS = {
  default: "M5 3l14 9.5-6.2 1.6 3.1 6-2.3 1.2-3.1-6L6 18.5z",
  pointer:
    "M9.5 2.5a1.5 1.5 0 0 1 1.5 1.5v6.2a1.4 1.4 0 0 1 2.2-.2c.4.3.6.7.7 1.1a1.4 1.4 0 0 1 2.3-.2c.4.3.6.8.7 1.2a1.4 1.4 0 0 1 2.1 1.2v4.3c0 2.7-2.2 4.9-4.9 4.9h-2.2c-1.6 0-3-.8-3.9-2.1L5.1 16a1.4 1.4 0 0 1 2-1.8L8 15V4a1.5 1.5 0 0 1 1.5-1.5z",
  text: "M8.5 4h7v1.8h-2.6v12.4h2.6V20h-7v-1.8h2.6V5.8H8.5z",
  grab: "M8.5 11.5V5.3a1.1 1.1 0 0 1 2.2 0v5h.8V4.2a1.1 1.1 0 0 1 2.2 0v6.1h.8V5.1a1.1 1.1 0 0 1 2.2 0v5.7h.8V7.6a1.1 1.1 0 0 1 2.2 0v7.1c0 3-2.3 5.3-5.3 5.3h-2.1c-1.7 0-3.3-.9-4.2-2.4l-2.3-3.8a1.2 1.2 0 0 1 1.9-1.4l.8.8z",
  grabbing:
    "M7.5 11.5V8.3a1.2 1.2 0 0 1 2.4 0v1.5h.6V7.6a1.2 1.2 0 0 1 2.4 0v2.2h.6V8a1.2 1.2 0 0 1 2.4 0v2h.6V9.2a1.2 1.2 0 0 1 2.4 0v5.5c0 2.9-2.3 5.3-5.2 5.3h-2.2c-1.7 0-3.2-.8-4.1-2.2l-1.9-3a1.3 1.3 0 0 1 2-1.6z",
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
      win.document.getElementById("desktop-chat-export-btn")?.addEventListener("click", () => {
        this.exportChatDebug(win);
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
            win.OneAgentUI.sendPromptFromInput(input, { allowStop: true });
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
    this._stopStreamLoopIfIdle(win);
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

    this._syncCursorOverlays(win);
    this._ensureStreamLoop(win);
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
    if (state.pipWindow && !state.pipWindow.closed) {
      try {
        state.pipWindow.close();
      } catch (e) {}
    }
    state.pipWindow = null;
    this._stopStreamLoopIfIdle(win);
  }

  static _ensureStreamLoop(win) {
    const state = this._getState(win);
    if (state.streamTimer) {
      return;
    }
    this._renderStreamTick(win);
    state.streamTimer = win.setInterval(() => this._renderStreamTick(win), 50);
  }

  static _stopStreamLoopIfIdle(win) {
    const state = this._getState(win);
    const hasPip = Boolean(state.pipWindow && !state.pipWindow.closed);
    if (!state.active && !hasPip && state.streamTimer) {
      win.clearInterval(state.streamTimer);
      state.streamTimer = null;
    }
  }

  static _startEmbedStream(win) {
    this._ensureStreamLoop(win);
  }

  static _stopEmbedStream(win) {
    this._stopStreamLoopIfIdle(win);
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

  static _isDisposableTab(tab) {
    if (!tab || tab.closing || tab.pinned) {
      return false;
    }
    const spec = (tab.linkedBrowser?.currentURI?.spec || "").toLowerCase();
    return !spec || spec === "about:blank" || spec === "about:newtab" || spec === "about:home";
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
    const state = this._getState(win);
    if (state.appbarBrowser && state.appbarBrowser.isConnected) {
      return state.appbarBrowser;
    }
    return this._getAgentTab(win)?.linkedBrowser || null;
  }

  static _syncCursorOverlays(win) {
    const state = this._getState(win);
    const cs = state.cursorState;
    const pipDoc =
      state.pipWindow && !state.pipWindow.closed ? state.pipWindow.document : null;
    const showInDesktop = Boolean(cs.active && state.active);
    const showInPip = Boolean(cs.active && pipDoc && !state.paused);
    for (const [targetDoc, id, visible] of [
      [win.document, "desktop-operator-cursor", showInDesktop],
      [pipDoc, "pip-agent-cursor", showInPip],
    ]) {
      const el = targetDoc?.getElementById(id);
      if (!el) {
        continue;
      }
      el.hidden = !visible;
      if (visible) {
        el.style.left = cs.x;
        el.style.top = cs.y;
        el.setAttribute("data-cursor", cs.cursor || "default");
        el.classList.toggle("clicking", Boolean(cs.clicking));
        const bt = el.querySelector(".desktop-cursor-brief-text");
        const bs = el.querySelector(".desktop-cursor-brief-state");
        if (bt) {
          bt.textContent = cs.brief || "";
        }
        if (bs) {
          bs.textContent = cs.badge || "live";
        }
      }
    }
  }

  static _setCursor(win, { x, y, cursor = "default", brief = "", badge = "live", clicking = false } = {}) {
    const state = this._getState(win);
    const cs = state.cursorState;
    cs.active = true;
    if (x !== undefined) {
      cs.x = typeof x === "number" ? `${x}%` : x;
    }
    if (y !== undefined) {
      cs.y = typeof y === "number" ? `${y}%` : y;
    }
    cs.cursor = cursor;
    cs.brief = brief;
    cs.badge = badge;
    cs.clicking = clicking;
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

  // Keep a non-selected agent tab fully live (timers, layout, rAF) while it is driven.
  static _leaseBackground(win, browser) {
    const state = this._getState(win);
    if (!browser || browser === win.gBrowser?.selectedBrowser) {
      return;
    }
    state.bgLeases ||= new Set();
    const tab = win.gBrowser?.getTabForBrowser?.(browser);
    if (tab) {
      tab.setAttribute("oneagent-bg-active", "true");
    }
    if (state.bgLeases.has(browser)) {
      return;
    }
    state.bgLeases.add(browser);
    try {
      browser.preserveLayers?.(true);
      browser.docShellIsActive = true;
    } catch (e) {}
  }

  static _releaseBackground(win) {
    const state = this._getState(win);
    for (const b of state.bgLeases || []) {
      try {
        const tab = win.gBrowser?.getTabForBrowser?.(b);
        tab?.removeAttribute("oneagent-bg-active");
        b.preserveLayers?.(false);
        if (b !== win.gBrowser?.selectedBrowser) {
          b.docShellIsActive = false;
        }
      } catch (e) {}
    }
    state.bgLeases?.clear();
    state.appbarBrowser = null;
  }

  static async _sendContentCommand(win, cmd, args = {}, timeoutMs = 6000) {
    const browser = this._getAgentBrowser(win);
    if (!browser) {
      return { ok: false, error: "No active browser tab" };
    }
    this._leaseBackground(win, browser);
    const res = await OneAgentParent.sendToBrowser(browser, cmd, args, timeoutMs);
    this._recordSource(win, res);
    if (res?.ok && res.result?.viewW) {
      const coords = this._mapContentToWindowCoords(win, res.result);
      this._setCursor(win, {
        x: coords.x,
        y: coords.y,
        cursor: res.result.cursor || "default",
        brief: res.result.label || cmd,
        badge: cmd,
        clicking: cmd === "click",
      });
    }
    return res;
  }

  static _recordSource(win, res) {
    const r = res?.result;
    if (!r) {
      return;
    }
    const state = this._getState(win);
    const list = (state.chat.sources ||= []);
    state.chat.pageIndex ||= new PageIndex();
    const upsert = (url, title, text) => {
      if (!url || !text) {
        return;
      }
      const cleanUrl = String(url).split("#")[0];
      const i = list.findIndex(x => x.url === cleanUrl);
      if (i >= 0) {
        if (text.length >= list[i].text.length) {
          list[i] = { url: cleanUrl, title: title || list[i].title, text };
          state.chat.pageIndex.indexPage({ url: cleanUrl, title: title || list[i].title, text });
        }
      } else {
        list.push({ url: cleanUrl, title: title || "", text });
        state.chat.pageIndex.indexPage({ url: cleanUrl, title: title || "", text });
      }
      if (list.length > 24) {
        list.shift();
      }
    };
    if (r.fullText) {
      upsert(r.url, r.title, r.fullText);
      return;
    }
    // Also record structured perception outputs so inline citations & RAG verify against them
    if (Array.isArray(r.rows) && r.rows.length) {
      const joined = r.rows
        .map(row => [row.title, row.rawPrice || row.price, row.currency, row.url, row.text].filter(Boolean).join(" "))
        .filter(Boolean)
        .join("\n");
      if (joined) {
        upsert(r.url || this._getAgentBrowser(win)?.currentURI?.spec, r.title, joined);
      }
    } else if (Array.isArray(r.hits) && r.hits.length) {
      upsert(r.url || this._getAgentBrowser(win)?.currentURI?.spec, r.title, r.hits.map(h => h.text).join("\n"));
    } else if (typeof r.snapshot === "string" && r.snapshot.length > 20) {
      upsert(r.url, r.title, r.snapshot);
    } else if (typeof r.text === "string" && r.text.length > 20 && r.url) {
      upsert(r.url, r.title, r.text);
    }
  }

  /**
   * Deterministic citations: link the highest-information verbatim phrase shared
   * between each answer sentence and the pages read, downweighting stopwords and
   * question-topic words so factual answers (dates, numbers, names) win over topics.
   */
  /**
   * Resolve structured citations (`[[c1]]phrase[[/c1]]` + ```citations JSON```),
   * verifying quotes against read `sources` before building `#:~:text=` links.
   * Falls back cleanly to `_autoCite` if structured tags were omitted.
   */
  static _encodeTextFrag(str) {
    return encodeURIComponent(String(str || "").trim()).replace(
      /[()'-]/g,
      c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
  }

  static _trimQuoteForSpan(quote, span, maxChars = 90) {
    const cleanEnds = s =>
      String(s || "")
        .replace(/\s*\([^)]*$/, "")
        .replace(/^[^\p{L}\p{N}$]+|[^\p{L}\p{N}%]+$/gu, "")
        .trim();
    const q = String(quote || "").replace(/\s+/g, " ").trim();
    if (q.length <= maxChars) {
      return cleanEnds(q) || q;
    }
    const needle = String(span || "").replace(/^\\?\$/, "$").trim().toLowerCase();
    const idx = needle ? q.toLowerCase().indexOf(needle) : -1;
    if (idx === -1) {
      const sliced = q.slice(0, maxChars).replace(/\s+\S*$/, "");
      return cleanEnds(sliced) || sliced.trim();
    }
    const half = Math.max(10, Math.floor((maxChars - needle.length) / 2));
    let start = Math.max(0, idx - half);
    let end = Math.min(q.length, start + maxChars);
    if (start > 0) {
      const sp = q.indexOf(" ", start);
      if (sp !== -1 && sp < idx) {
        start = sp + 1;
      }
    }
    if (end < q.length) {
      const sp = q.lastIndexOf(" ", end);
      if (sp > idx + needle.length) {
        end = sp;
      }
    }
    const sliced = q.slice(start, end);
    return cleanEnds(sliced) || sliced.trim();
  }

  static _resolveStructuredCitations(text, sources, userQuery = "") {
    let body = String(text || "").replace(/\\\$/g, "$");
    const citeMap = new Map();
    const citeBlockRe = /```citations\b([\s\S]*?)(?:```|$)/gi;
    body = body.replace(citeBlockRe, (_, rest) => {
      try {
        const jsonMatch = rest.match(/([\[{][\s\S]*[\]}])/);
        if (!jsonMatch) {
          return "";
        }
        const parsed = JSON.parse(jsonMatch[1].trim());
        const entries = Array.isArray(parsed)
          ? parsed.map(x => [x.id, x])
          : Object.entries(parsed || {});
        for (const [id, info] of entries) {
          const rawUrl = String(info?.url || "").split("#")[0].trim();
          if (id && /^https?:\/\//i.test(rawUrl) && !/\[.*\]|XXXXX|\(Inferred|example\.com/i.test(rawUrl)) {
            citeMap.set(String(id).trim(), {
              url: rawUrl,
              quote: String(info.quote || "").replace(/\s+/g, " ").trim(),
            });
          }
        }
      } catch (e) {}
      return "";
    }).trim();

    const extractVerbatimFromSource = (srcText, candidate) => {
      const raw = String(srcText || "");
      const cand = String(candidate || "").trim();
      if (!raw || !cand) {
        return null;
      }
      // Fast exact/boundary match for short numeric/currency/code values (e.g. "$89.59", "42%", "2026")
      if (/\d/.test(cand) && cand.length >= 3 && cand.length <= 32) {
        const escaped = cand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
        const numRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
        const nm = raw.match(numRe);
        if (nm) {
          return nm[0].replace(/\s+/g, " ").trim();
        }
      }
      let sAlnum = "";
      const pos = [];
      for (let i = 0; i < raw.length; i++) {
        if (/[\p{L}\p{N}]/u.test(raw[i])) {
          sAlnum += raw[i].toLowerCase();
          pos.push(i);
        }
      }
      const tryNeedle = str => {
        const n = String(str || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
        if (n.length < (/\d/.test(n) ? 3 : 6)) {
          return null;
        }
        const idx = sAlnum.indexOf(n);
        if (idx === -1) {
          return null;
        }
        return raw.slice(pos[idx], pos[idx + n.length - 1] + 1).replace(/\s+/g, " ").trim();
      };
      const direct = tryNeedle(candidate);
      if (direct) {
        return direct;
      }
      // Handle model quotes that stitch title + price skipping rating text in between
      const stripped = String(candidate || "").replace(/:\s*\$?[\d,.]+\s*$/, "").trim();
      if (stripped && stripped !== candidate) {
        const sMatch = tryNeedle(stripped);
        if (sMatch) {
          return sMatch;
        }
      }
      const words = String(stripped || candidate || "").split(/\s+/).filter(Boolean);
      for (let len = Math.min(words.length - 1, 10); len >= 3; len--) {
        const prefix = words.slice(0, len).join(" ");
        const pMatch = tryNeedle(prefix);
        if (pMatch && pMatch.length >= 12) {
          return pMatch;
        }
      }
      return null;
    };

    const findBestSourceQuote = (quote, phrase, hintUrl) => {
      if (!sources?.length) {
        return { url: hintUrl, quote: quote || phrase };
      }
      const normUrl = u => String(u || "").split("#")[0].replace(/\/+$/, "").toLowerCase();
      const hintNorm = normUrl(hintUrl);
      const hintHost = (() => {
        try {
          return new URL(hintUrl).hostname.toLowerCase().replace(/^www\./, "");
        } catch (e) {
          return "";
        }
      })();
      const ordered = [...sources].sort((a, b) => {
        const score = s => {
          const u = normUrl(s.url);
          if (hintNorm && u === hintNorm) {
            return 3;
          }
          if (hintHost) {
            try {
              const h = new URL(s.url).hostname.toLowerCase().replace(/^www\./, "");
              if (h === hintHost) {
                return 2;
              }
              if (h.split(".")[0] === hintHost.split(".")[0]) {
                return 1;
              }
            } catch (e) {}
          }
          return 0;
        };
        return score(b) - score(a);
      });
      for (const s of ordered) {
        const verbatim =
          extractVerbatimFromSource(s.text, quote) || extractVerbatimFromSource(s.text, phrase);
        if (verbatim) {
          return { url: s.url.split("#")[0], quote: verbatim };
        }
      }
      return null;
    };

    const inferHintUrl = ctxText => {
      const low = String(ctxText || "").toLowerCase();
      for (const s of sources || []) {
        try {
          const host = new URL(s.url).hostname.toLowerCase().replace(/^www\./, "");
          const stem = host.split(".")[0];
          if (host && (low.includes(host) || (stem.length >= 4 && low.includes(stem)))) {
            return s.url.split("#")[0];
          }
        } catch (e) {}
      }
      return "";
    };

    const buildLink = (id, rawSpan, linePrefix = "") => {
      const cleanSpan = String(rawSpan || "").replace(/[\[\]]/g, "").trim();
      if (!cleanSpan) {
        return cleanSpan;
      }
      const entry = citeMap.get(id);
      const hintUrl = entry?.url || inferHintUrl(`${linePrefix} ${cleanSpan}`);
      const candidateQuote = entry?.quote || cleanSpan;
      const resolved = findBestSourceQuote(candidateQuote, cleanSpan, hintUrl);
      if (!resolved?.url || !resolved?.quote) {
        return cleanSpan;
      }
      const shortQuote = this._trimQuoteForSpan(resolved.quote, cleanSpan, 90);
      const enc = this._encodeTextFrag(shortQuote);
      return `[${cleanSpan}](${resolved.url}#:~:text=${enc})`;
    };

    const normDup = s => String(s || "").replace(/\*\*|__|[*_~`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

    let hadStructured = false;
    // 1. Paired tags: [[c1]]phrase[[/c1]] (collapse immediate duplicate e.g. "**CAD 1,207.74** [[c1]]CAD 1,207.74[[/c1]]")
    if (/\[\[(c\d+)\]\][\s\S]*?\[\[\/\1\]\]/.test(body)) {
      hadStructured = true;
      body = body.replace(/(?:(\*\*[^*\n]+\*\*|__[^_\n]+__)\s+)?\[\[(c\d+)\]\]([\s\S]*?)\[\[\/\2\]\]/g, (full, boldPrev, id, span) => {
        const linked = buildLink(id, span);
        if (boldPrev) {
          if (normDup(boldPrev) && normDup(boldPrev) === normDup(span)) {
            return `**${linked}**`;
          }
          return `${boldPrev} ${linked}`;
        }
        return linked;
      });
    }
    // Collapse plain repeated phrase immediately before a generated link: "CAD 1,207.74 [CAD 1,207.74](url)"
    body = body.replace(/([^\n[\]()]+?)\s+\[([^\]]+)\]\(([^)\s]+)\)/g, (full, before, anchor, href) => {
      const aNorm = normDup(anchor);
      if (aNorm.length >= 3 && normDup(before).endsWith(aNorm)) {
        const cutIdx = before.length - anchor.length;
        const prevChar = cutIdx > 0 ? before[cutIdx - 1] : "";
        if (cutIdx >= 0 && (!prevChar || /[\s([,:;*_-]/.test(prevChar))) {
          const trimmed = before.slice(0, cutIdx).replace(/\s+$/, "");
          return `${trimmed ? `${trimmed} ` : ""}[${anchor}](${href})`;
        }
      }
      return full;
    });
    // 2. Point-marker tags: "... clause or value [[c1]]" (prefer linking the exact quoted span inside clause)
    if (/\[\[(c\d+)\]\]/.test(body)) {
      hadStructured = true;
      body = body.replace(/([^\n]+?)\s*\[\[(c\d+)\]\]/g, (full, before, id) => {
        const lastBoundary = Math.max(before.lastIndexOf(". "), before.lastIndexOf("! "), before.lastIndexOf("? "));
        const head = lastBoundary >= 0 ? before.slice(0, lastBoundary + 2) : "";
        const clause = lastBoundary >= 0 ? before.slice(lastBoundary + 2) : before;
        // Skip wrapping if clause contains unbalanced or markdown brackets/code
        if (/[\[\]]/.test(clause)) {
          return `${head}${clause}`;
        }
        const entryQuote = citeMap.get(id)?.quote || "";
        if (entryQuote && entryQuote.length >= 2) {
          const qIdx = clause.toLowerCase().indexOf(entryQuote.toLowerCase());
          if (qIdx !== -1) {
            const matchedSpan = clause.slice(qIdx, qIdx + entryQuote.length);
            const linked = buildLink(id, matchedSpan, clause);
            if (linked !== matchedSpan) {
              return `${head}${clause.slice(0, qIdx)}${linked}${clause.slice(qIdx + entryQuote.length)}`;
            }
          }
        }
        const prefixMatch = clause.match(/^(\s*(?:[-*]|\d+\.)?\s*(?:\*\*[^*]+\*\*:?\s*)?)(.+)$/);
        if (prefixMatch && prefixMatch[2].trim().length >= 3) {
          const rest = prefixMatch[2].trim();
          // Avoid wrapping an entire long bullet clause as one giant link block
          if (rest.length > 60) {
            const valMatch = rest.match(/(?:CA\$|C\$|US\$|CAD|USD|€|£|\$)\s*\d[\d,]*(?:\.\d{2})?/i);
            if (valMatch) {
              const vIdx = rest.indexOf(valMatch[0]);
              const linked = buildLink(id, valMatch[0], clause);
              return `${head}${prefixMatch[1]}${rest.slice(0, vIdx)}${linked}${rest.slice(vIdx + valMatch[0].length)}`;
            }
            return `${head}${prefixMatch[1]}${rest}`;
          }
          return `${head}${prefixMatch[1]}${buildLink(id, rest, prefixMatch[1])}`;
        }
        return `${head}${buildLink(id, clause)}`;
      });
    }
    body = body
      .replace(/\[\[\/?c\d+\]\]/g, "")
      .replace(/\[{1,2}\/?c\d*\]{0,2}/g, "")
      .replace(/\s*\([Rr]ef:\s*@f?\d*:?e\d+\)/g, "");
    const hasHttpLink = citeMap.size > 0 && /\]\(https?:\/\//i.test(body);
    if (hasHttpLink) {
      return body;
    }
    return this._autoCite(body, sources, userQuery);
  }

  static _autoCite(text, sources, userQuery = "") {
    if (!sources?.length) {
      return text;
    }
    if (/^\s*(?:I\s+)?(?:cannot|can't|am unable|could not|failed to)\b/i.test(text) && text.length < 350) {
      return text;
    }
    const STOP = new Set([
      "the", "a", "an", "of", "in", "on", "at", "to", "for", "by", "and", "or",
      "is", "was", "were", "are", "be", "been", "that", "this", "it", "with",
      "from", "as", "into", "over", "after", "before", "during", "when", "where",
      "what", "which", "who", "how", "did", "does", "do", "has", "have", "had",
      "can", "could", "would", "should", "may", "might", "will", "also", "many",
      "most", "some", "more", "several", "various", "different", "specific",
      "around", "world", "found", "used", "made", "known", "called", "noted",
      "featured", "states", "stated", "according", "including", "include", "such",
      "like", "here", "there", "sources", "source", "results", "locations", "location",
      "comprehensive", "archive", "city", "works", "work", "art", "installations",
      "between", "under", "priced", "price", "prices", "range", "options", "option",
    ]);
    const strip = w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const clean = w => strip(w).toLowerCase();
    const qWords = new Set(String(userQuery).split(/\s+/).map(clean).filter(w => w.length > 1));
    const titleWords = new Set(
      sources.flatMap(x => String(x.title || "").split(/\s+/).map(clean)).filter(w => w.length > 1)
    );
    const tokWeight = (w, raw = "") => {
      if (!w || STOP.has(w)) {
        return 0.1;
      }
      let score = /\d/.test(w) ? 5.0 : /^[A-Z]/.test(raw) ? 2.6 : w.length >= 4 ? 2.0 : 1.0;
      if (qWords.has(w) || titleWords.has(w)) {
        score *= 0.25;
      }
      return score;
    };
    const src = sources.map(x => {
      const words = x.text.split(/\s+/).filter(Boolean);
      return { url: x.url, words, norm: words.map(clean) };
    });
    let links = 0;
    let inCode = false;
    // Strip model-hallucinated bare [[url]] / [[domain/...]] and fake [[chip:Name]] tags
    let cleanedText = String(text)
      .replace(/\s*\[\[(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}\/[^\]]*\]\]/gi, "")
      .replace(/\[\[chip:([^\]]+)\]\]/gi, "$1");
    const lines = cleanedText.split("\n").map(line => {
      if (line.trim().startsWith("```")) {
        inCode = !inCode;
        return line;
      }
      if (inCode || links >= 12) {
        return line;
      }
      if (/#:~:text=/.test(line)) {
        return line;
      }
      return line
        .split(/(?<=[.!?])\s+/)
        .map(sent => {
          if (links >= 12 || sent.length < 20 || /#:~:text=/.test(sent)) {
            return sent;
          }
          let outSent = sent;
          const sentLow = sent.toLowerCase();
          const urlHostInfo = url => {
            try {
              const h = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
              return { host: h, stem: h.split(".")[0] };
            } catch (e) {
              return { host: "", stem: "" };
            }
          };
          const mentionedAnyHost = sources.some(s => {
            const { host, stem } = urlHostInfo(s.url);
            return (host && sentLow.includes(host)) || (stem.length >= 4 && sentLow.includes(stem));
          });
          const domainScore = url => {
            if (!mentionedAnyHost) {
              return 0;
            }
            const { host, stem } = urlHostInfo(url);
            if (host && sentLow.includes(host)) {
              return 14;
            }
            if (stem.length >= 4 && sentLow.includes(stem)) {
              return 10;
            }
            return -6;
          };
          for (let pass = 0; pass < 2 && links < 8; pass++) {
            // Tokenize preserving exact character offsets in outSent so replacements never hit inside existing links
            const toks = [];
            for (const m of outSent.matchAll(/\S+/g)) {
              toks.push({ raw: m[0], start: m.index, end: m.index + m[0].length });
            }
            const protectedIdx = new Set();
            for (const m of outSent.matchAll(/\[[^\]]+\]\([^)]+\)/g)) {
              const s = m.index;
              const e = s + m[0].length;
              toks.forEach((t, idx) => {
                if (t.end > s && t.start < e) {
                  protectedIdx.add(idx);
                }
              });
            }
            const sw = toks.map((t, idx) => (protectedIdx.has(idx) ? "\x00" : t.raw));
            const origSw = toks.map(t => t.raw);
            const sn = sw.map(clean);
            const hasQuoteBoundary = w => /["“”]/.test(w);
            let best = { score: 0, len: 0 };
            for (const srcItem of src) {
              const dBonus = domainScore(srcItem.url);
              let prev = new Array(srcItem.norm.length + 1).fill(0);
              for (let i = 1; i <= sn.length; i++) {
                const cur = new Array(srcItem.norm.length + 1).fill(0);
                for (let j = 1; j <= srcItem.norm.length; j++) {
                  if (sn[i - 1] && sn[i - 1] === srcItem.norm[j - 1]) {
                    const prevRaw = i >= 2 ? origSw[i - 2] : "";
                    const curRaw = origSw[i - 1];
                    const crossedQuote =
                      i >= 2 &&
                      (/["”][,.]?$/.test(prevRaw) || /^["“]/.test(curRaw)) &&
                      !( /^["“]/.test(prevRaw) && /["”][,.]?$/.test(curRaw) );
                    const run = crossedQuote ? 1 : prev[j - 1] + 1;
                    cur[j] = run;
                    if (run >= 2) {
                      const spanLen = Math.min(run, 7);
                      let sStart = i - spanLen;
                      let sEnd = i;
                      let jStart = j - spanLen;
                      while (sStart < sEnd - 1 && STOP.has(sn[sStart])) {
                        sStart++;
                        jStart++;
                      }
                      while (sEnd > sStart + 1 && STOP.has(sn[sEnd - 1])) {
                        sEnd--;
                      }
                      const trimmedLen = sEnd - sStart;
                      if (trimmedLen >= 2) {
                        let sc = 0;
                        let contentToks = 0;
                        let nonQueryToks = 0;
                        for (let k = sStart; k < sEnd; k++) {
                          sc += tokWeight(sn[k], origSw[k]);
                          if (!STOP.has(sn[k])) {
                            contentToks++;
                            if (!qWords.has(sn[k])) {
                              nonQueryToks++;
                            }
                          }
                        }
                        const totalSc = sc + dBonus;
                        // Avoid citing echoed question phrases (require mostly novel factual tokens)
                        if (contentToks >= 2 && nonQueryToks > contentToks / 2 && sc >= 4.0 && totalSc > best.score) {
                          best = { score: totalSc, len: trimmedLen, si: sStart, sj: jStart, jLen: trimmedLen, s: srcItem };
                        }
                      }
                    }
                  }
                }
                prev = cur;
              }
            }
            // Fallback: unordered window match for reordered dates/numbers
            for (let sStart = 0; sStart < sn.length; sStart++) {
              const winToks = [];
              for (let k = sStart; k < Math.min(sn.length, sStart + 4); k++) {
                if (sn[k] && !STOP.has(sn[k])) {
                  winToks.push(sn[k]);
                }
              }
              if (winToks.length < 2 || !winToks.some(w => /\d/.test(w))) {
                continue;
              }
              const nonNumWords = winToks.filter(w => !/\d/.test(w) && w.length >= 3 && !qWords.has(w));
              if (!nonNumWords.length) {
                continue;
              }
              const candScore = winToks.reduce((a, w) => a + tokWeight(w), 0);
              if (candScore < 5.5) {
                continue;
              }
              const need = new Set(winToks);
              for (const srcItem of src) {
                const totalCand = candScore + domainScore(srcItem.url);
                if (totalCand <= best.score) {
                  continue;
                }
                for (let j = 0; j < srcItem.norm.length; j++) {
                  if (!need.has(srcItem.norm[j])) {
                    continue;
                  }
                  const found = new Set([srcItem.norm[j]]);
                  let jEnd = j + 1;
                  while (jEnd < Math.min(srcItem.norm.length, j + 5) && found.size < need.size) {
                    if (need.has(srcItem.norm[jEnd])) {
                      found.add(srcItem.norm[jEnd]);
                    }
                    jEnd++;
                  }
                  if (found.size === need.size) {
                    best = {
                      score: totalCand,
                      len: Math.min(4, sn.length - sStart),
                      si: sStart,
                      sj: j,
                      jLen: jEnd - j,
                      s: srcItem,
                    };
                    break;
                  }
                }
              }
            }
            if (best.score <= 0) {
              break;
            }
            const firstTok = toks[best.si];
            const lastTok = toks[best.si + best.len - 1];
            const rawSlice = outSent.slice(firstTok.start, lastTok.end);
            const leadTrim = rawSlice.match(/^[^\p{L}\p{N}$]+/u)?.[0]?.length || 0;
            const trailTrim = rawSlice.match(/[^\p{L}\p{N}]+$/u)?.[0]?.length || 0;
            const cStart = firstTok.start + leadTrim;
            const cEnd = lastTok.end - trailTrim;
            const phrase = cEnd > cStart ? outSent.slice(cStart, cEnd) : "";
            const quote = strip(best.s.words.slice(best.sj, best.sj + (best.jLen || best.len)).join(" "));
            if (
              !phrase ||
              !quote ||
              /[\[\]*`_\x00"“”]/.test(phrase) ||
              hasQuoteBoundary(phrase)
            ) {
              break;
            }
            links++;
            const enc = this._encodeTextFrag(quote);
            const linkMd = `[${phrase}](${best.s.url.split("#")[0]}#:~:text=${enc})`;
            outSent = outSent.slice(0, cStart) + linkMd + outSent.slice(cEnd);
          }
          return outSent;
        })
        .join(" ");
    });
    return lines.join("\n");
  }

  /** Capture the agent tab (with Set-of-Mark annotations by default) as downscaled JPEG base64. */
  static async _captureScreenshot(win, { chrome = false, som = true, maxWidth = 1024, grid = false } = {}) {
    const doc = win.document;
    let src;
    let w;
    let h;
    let marks = [];
    if (chrome) {
      src = await this._captureCompositeFrame(win);
      w = src.width;
      h = src.height;
    } else {
      const browser = this._getAgentBrowser(win);
      this._leaseBackground(win, browser);
      const wgp = browser?.browsingContext?.currentWindowGlobal;
      if (!wgp) {
        throw new Error("No capturable tab");
      }
      if (som) {
        try {
          const somRes = await OneAgentParent.sendToBrowser(browser, "annotateSom", {}, 2000);
          marks = somRes?.result?.marks || [];
        } catch (e) {}
      }
      try {
        src = await wgp.drawSnapshot(null, 1, "rgb(255,255,255)");
        w = src.width;
        h = src.height;
      } finally {
        if (som) {
          OneAgentParent.sendToBrowser(browser, "clearSom", {}, 1500).catch(() => {});
        }
      }
    }
    const scale = Math.min(1, maxWidth / w);
    const c = doc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const ctx2d = c.getContext("2d");
    ctx2d.drawImage(src, 0, 0, c.width, c.height);
    if (grid && w > 0 && h > 0) {
      ctx2d.save();
      ctx2d.strokeStyle = "rgba(239, 68, 68, 0.35)";
      ctx2d.fillStyle = "rgba(239, 68, 68, 0.85)";
      ctx2d.font = "10px monospace";
      ctx2d.lineWidth = 1;
      for (let gx = 100; gx < w; gx += 100) {
        const px = Math.round(gx * scale) + 0.5;
        ctx2d.beginPath();
        ctx2d.moveTo(px, 0);
        ctx2d.lineTo(px, c.height);
        ctx2d.stroke();
        ctx2d.fillText(String(gx), px + 2, 11);
      }
      for (let gy = 100; gy < h; gy += 100) {
        const py = Math.round(gy * scale) + 0.5;
        ctx2d.beginPath();
        ctx2d.moveTo(0, py);
        ctx2d.lineTo(c.width, py);
        ctx2d.stroke();
        ctx2d.fillText(String(gy), 2, py - 2);
      }
      ctx2d.restore();
    }
    src.close?.();
    return {
      b64: c.toDataURL("image/jpeg", 0.72).split(",")[1],
      width: c.width,
      height: c.height,
      viewportWidth: w,
      viewportHeight: h,
      marks,
    };
  }

  static async _waitForTabReady(win, browser, maxWaitMs = 4500, expectLoad = false) {
    if (!browser) {
      return;
    }
    const start = Date.now();
    if (expectLoad) {
      while (Date.now() - start < 500 && !browser.webProgress?.isLoadingDocument) {
        await this._wait(win, 50);
      }
      while (Date.now() - start < maxWaitMs && browser.webProgress?.isLoadingDocument) {
        await this._wait(win, 80);
      }
    }
    await OneAgentParent.sendToBrowser(browser, "waitForSettled", { maxWaitMs: 900, quietMs: 70 }, 1200);
    this._getState(win).chromeDirty = true;
  }

  static _compactElement(e) {
    const parts = [e.ref, e.tag + (e.type ? `[${e.type}]` : "")];
    if (e.label) {
      parts.push(JSON.stringify(e.label));
    }
    if (e.value) {
      parts.push(`val=${JSON.stringify(e.value)}`);
    }
    if (e.href) {
      parts.push(`href=${e.href}`);
    }
    return parts.join(" ");
  }

  static async _collectBrowserContext(win) {
    const gBrowser = win.gBrowser;
    const agentTab = this._getAgentTab(win);
    const tabs = Array.from(gBrowser?.tabs || []).map((t, index) => {
      const entry = {
        i: index,
        title: (t.label || "").slice(0, 70),
        url: (t.linkedBrowser?.currentURI?.spec || "").slice(0, 140),
      };
      if (t === gBrowser.selectedTab) {
        entry.active = true;
      }
      if (t === agentTab) {
        entry.target = true;
      }
      if (t.pinned) {
        entry.pinned = true;
      }
      return entry;
    });
    const obsRes = await this._sendContentCommand(win, "observe", {}, 2000);
    const page = obsRes?.ok
      ? obsRes.result
      : {
          url: agentTab?.linkedBrowser?.currentURI?.spec || "",
          title: agentTab?.label || "",
          text: "",
          elements: [],
        };
    return {
      activeTab: {
        url: page.url,
        title: page.title,
        scrollY: page.scrollY || 0,
        scrollMax: page.scrollMax || 0,
        textExcerpt: (page.text || "").slice(0, 1200),
        elements: (page.elements || []).slice(0, 30).map(e => this._compactElement(e)),
      },
      ...(this._getState(win).lastAgentTab &&
        !this._getState(win).lastAgentTab.closing &&
        this._getState(win).lastAgentTab.parentNode &&
        this._getState(win).lastAgentTab !== agentTab
        ? {
            lastAgentTab: {
              i: Array.from(gBrowser?.tabs || []).indexOf(this._getState(win).lastAgentTab),
              url: (this._getState(win).lastAgentTab.linkedBrowser?.currentURI?.spec || "").slice(0, 140),
              title: (this._getState(win).lastAgentTab.label || "").slice(0, 70),
            },
          }
        : {}),
      tabs,
      ui: {
        sidebarOpen: Boolean(win.SidebarController?.isOpen),
        sidebarId: win.SidebarController?.currentID || "",
        verticalTabs: Services.prefs.getBoolPref("sidebar.verticalTabs", false),
        appbarOpen: Boolean(win.AppbarController?.isOpen),
      },
    };
  }

  static _exposeToSandbox(obj, sandbox) {
    const safeData = v => {
      if (v === undefined || v === null || typeof v !== "object") {
        return v;
      }
      try {
        return JSON.parse(JSON.stringify(v));
      } catch (e) {
        return String(v);
      }
    };
    const wrap = val => {
      if (typeof val === "function") {
        return (...args) => {
          const cleanArgs = args.map(a => {
            if (typeof a === "function") {
              return Function.prototype.toString.call(a);
            }
            return a && typeof a === "object" ? safeData(a) : a;
          });
          let res;
          try {
            res = val(...cleanArgs);
          } catch (err) {
            throw new sandbox.Error(err?.message || String(err));
          }
          if (res && typeof res.then === "function") {
            return new sandbox.Promise((resolve, reject) => {
              res.then(
                v => resolve(Cu.cloneInto(safeData(v), sandbox)),
                err => reject(new sandbox.Error(err?.message || String(err)))
              );
            });
          }
          return Cu.cloneInto(safeData(res), sandbox);
        };
      }
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
          out[k] = wrap(v);
        }
        return out;
      }
      return val;
    };
    return Cu.cloneInto(wrap(obj), sandbox, { cloneFunctions: true });
  }

  static async _executeBrowserScript(win, code, onStep, abortSignal) {
    const state = this._getState(win);
    const logs = [];
    let stepIdx = 0;

    const reportStep = (brief, badge = "action") => {
      stepIdx++;
      const pct = Math.min(92, 18 + stepIdx * 16);
      onStep?.({ brief, badge, progress: pct });
    };

    const resolveTab = target => {
      const tabs = Array.from(win.gBrowser?.tabs || []);
      if (target === undefined || target === null || target === "") {
        return win.gBrowser?.selectedTab || null;
      }
      if (typeof target === "number" || /^\d+$/.test(String(target).trim())) {
        const idx = Number(target);
        return idx >= 0 && idx < tabs.length ? tabs[idx] : null;
      }
      const q = String(target).toLowerCase();
      return (
        tabs.find(t => (t.label || "").toLowerCase() === q) ||
        tabs.find(
          t =>
            (t.label || "").toLowerCase().includes(q) ||
            (t.linkedBrowser?.currentURI?.spec || "").toLowerCase().includes(q)
        ) ||
        null
      );
    };

    const resolveSidebarId = panel => {
      const hasOpenTabs = win.SidebarController?.sidebars?.has?.("viewOpenTabsSidebar");
      const map = {
        bookmarks: "viewBookmarksSidebar",
        history: "viewHistorySidebar",
        tabs: hasOpenTabs ? "viewOpenTabsSidebar" : "viewTabsSidebar",
        synced: "viewTabsSidebar",
      };
      return map[String(panel || "").toLowerCase()] || panel || "viewBookmarksSidebar";
    };

    const pageAPI = {
      observe: async () => {
        reportStep("Scanning active page elements…", "scan");
        const res = await this._sendContentCommand(win, "observe");
        let out;
        if (res.ok) {
          const { fullText: _omitted, ...clean } = res.result;
          out = clean;
        } else {
          out = { error: res.error };
        }
        logs.push({
          action: "page.observe",
          ok: Boolean(res.ok),
          url: out.url,
          count: out.elements?.length || 0,
        });
        return out;
      },
      read: async optsOrBrief => {
        state.chat.readSomething = true;
        const brief = typeof optsOrBrief === "string" ? optsOrBrief : optsOrBrief?.brief;
        reportStep(brief || `Reading "${this._getAgentTab(win)?.label || "active tab"}"…`, "read");
        const res = await this._sendContentCommand(win, "observe");
        let out;
        if (res.ok) {
          const full = res.result.fullText || res.result.text || "";
          const view = res.result.text || full.slice(0, 1600);
          state.chat.pageIndex ||= new PageIndex();
          const source = state.chat.pageIndex.indexPage({
            url: res.result.url,
            title: res.result.title,
            text: full,
          });
          out = {
            url: res.result.url,
            title: res.result.title,
            source,
            ...(res.result.totalPages ? { totalPages: res.result.totalPages } : {}),
            scrollY: res.result.scrollY,
            scrollMax: res.result.scrollMax,
            view: view.slice(0, 1600),
            totalLen: full.length,
            ...(full.length > 1600
              ? { hint: "Whole page indexed in RAG. Use page.grep('keyword') for text, page.products() for product cards, rag.search('query') across visited pages, or page.screenshot({som:false}) for visual attributes (color, images, charts)." }
              : {}),
          };
        } else {
          out = { error: res.error };
        }
        logs.push({ action: "page.read", ok: Boolean(res.ok), url: out.url, title: out.title });
        return out;
      },
      snapshot: async (opts = {}) => {
        const res = await this._sendContentCommand(win, "snapshot", opts);
        logs.push({ action: "page.snapshot", ok: Boolean(res.ok) });
        return res.ok ? res.result : { error: res.error };
      },
      grep: async (pattern, opts = {}) => {
        state.chat.readSomething = true;
        const res = await this._sendContentCommand(win, "grep", { pattern, ...opts });
        logs.push({ action: `page.grep(${JSON.stringify(pattern)})`, ok: Boolean(res.ok), count: res.result?.count || 0 });
        return res.ok ? res.result : { error: res.error };
      },
      outline: async (target, opts = {}) => {
        const res = await this._sendContentCommand(win, "outline", { target, ...opts });
        logs.push({ action: "page.outline", ok: Boolean(res.ok) });
        return res.ok ? res.result : { error: res.error, suggestions: res.suggestions };
      },
      query: async (selector, opts = {}) => {
        const res = await this._sendContentCommand(win, "query", { selector, ...opts });
        logs.push({ action: "page.query", ok: Boolean(res.ok), count: res.result?.count || 0 });
        return res.ok ? res.result : { error: res.error };
      },
      products: async (opts = {}) => {
        state.chat.readSomething = true;
        const res = await this._sendContentCommand(win, "products", opts);
        logs.push({ action: "page.products", ok: Boolean(res.ok), count: res.result?.count || 0 });
        return res.ok ? res.result : { error: res.error };
      },
      text: async (opts = {}) => {
        const res = await this._sendContentCommand(win, "text", opts);
        logs.push({ action: "page.text", ok: Boolean(res.ok) });
        return res.ok ? res.result : { error: res.error };
      },
      screenshot: async (opts = {}) => {
        const useSom = opts.som !== false && !opts.chrome;
        reportStep(useSom ? "Taking SoM screenshot…" : "Taking clean screenshot…", "screenshot");
        if (!Services.prefs.getBoolPref("browser.oneagent.llm.vision", true)) {
          return { error: "Vision is disabled (browser.oneagent.llm.vision)" };
        }
        try {
          const shot = await this._captureScreenshot(win, { chrome: Boolean(opts.chrome), som: useSom, grid: Boolean(opts.grid) });
          (state.chat.pendingImages ||= []).push(shot.b64);
          logs.push({ action: "page.screenshot", ok: true, som: useSom, marks: shot.marks?.length || 0 });
          const coordHint = ` CSS coordinate space for page.mouse/page.drag: 0..${shot.viewportWidth} x 0..${shot.viewportHeight}.`;
          return {
            captured: true,
            som: useSom,
            grid: Boolean(opts.grid),
            marks: shot.marks,
            viewportWidth: shot.viewportWidth,
            viewportHeight: shot.viewportHeight,
            imageWidth: shot.width,
            imageHeight: shot.height,
            width: shot.width,
            height: shot.height,
            note: (useSom
              ? "Annotated Set-of-Mark screenshot attached to next message; reference @eN tags directly in page.click/type."
              : "Clean screenshot attached to next message; inspect visual appearance directly.") + coordHint,
          };
        } catch (e) {
          logs.push({ action: "page.screenshot", ok: false, error: e.message });
          return { error: e.message };
        }
      },
      cite: async (phrase, quote) => {
        const q = String(quote || phrase || "").replace(/\s+/g, " ").trim();
        const hl = await this._sendContentCommand(win, "highlight", { quotes: [q], scroll: false });
        const obs = await this._sendContentCommand(win, "observe");
        const url = String(obs.result?.url || "").split("#")[0];
        const enc = encodeURIComponent(q).replace(/-/g, "%2D");
        logs.push({ action: "page.cite", ok: Boolean(hl.ok), matched: hl.result?.matched || 0 });
        return {
          matched: hl.result?.matched || 0,
          link: `[${String(phrase || q).replace(/[\[\]]/g, "")}](${url}#:~:text=${enc})`,
        };
      },
      highlight: async (quotes, scroll = true) => {
        const list = Array.isArray(quotes) ? quotes : [quotes];
        reportStep(`Highlighting ${list.length} source snippet(s)…`, "cite");
        const res = await this._sendContentCommand(win, "highlight", { quotes: list, scroll });
        const out = res.ok ? res.result : { error: res.error };
        logs.push({ action: "page.highlight", ok: Boolean(res.ok), matched: out.matched || 0 });
        return out;
      },
      click: async (target, optsOrBrief) => {
        const opts = optsOrBrief && typeof optsOrBrief === "object" ? optsOrBrief : {};
        const brief = typeof optsOrBrief === "string" ? optsOrBrief : opts.brief;
        reportStep(brief || `Clicking "${String(target)}"…`, "click");
        const tabsBefore = new Set(win.gBrowser?.tabs || []);
        const res = await this._sendContentCommand(win, "click", {
          target,
          button: opts.button,
          double: opts.double,
          ctrl: opts.ctrl,
          alt: opts.alt,
          shift: opts.shift,
          meta: opts.meta,
          force: opts.force,
        });
        let openedTab = null;
        if (res.ok) {
          const opened = Array.from(win.gBrowser?.tabs || []).filter(t => !tabsBefore.has(t));
          if (opened.length > 0) {
            const newTab = opened[opened.length - 1];
            state.agentTab = newTab;
            win.gBrowser.selectedTab = newTab;
            await this._waitForTabReady(win, newTab.linkedBrowser, 3500, true);
            openedTab = {
              index: Array.from(win.gBrowser.tabs).indexOf(newTab),
              url: newTab.linkedBrowser?.currentURI?.spec || "",
              title: newTab.label || "",
            };
          } else {
            await this._waitForTabReady(win, this._getAgentBrowser(win), 1600, false);
          }
        }
        logs.push({
          action: `page.click(${JSON.stringify(target)})`,
          ok: Boolean(res.ok),
          error: res.error,
        });
        if (!res.ok) {
          return { error: res.error };
        }
        return openedTab ? { ...res.result, openedTab } : res.result;
      },
      type: async (target, text, opts = {}) => {
        let actualText = text;
        let actualOpts = opts && typeof opts === "object" ? opts : {};
        if (typeof text === "object" && text !== null) {
          actualOpts = text;
          actualText = text.text ?? "";
        }
        if (typeof opts === "boolean") {
          actualOpts = { submit: opts };
        }
        if (/\{(?:ctrl|control|cmd|meta|alt|shift)\+[a-z0-9]+\}|\{(?:del|delete|backspace|enter|tab|esc)\}/i.test(String(actualText ?? ""))) {
          const errMsg = 'Do not put keyboard macros like {ctrl+a} or {del} inside page.type() text. page.type() clears the field automatically by default; for manual shortcuts use await page.keyboard.press("Control+a").';
          logs.push({ action: `page.type(${JSON.stringify(target)})`, ok: false, error: errMsg });
          return { error: errMsg };
        }
        const resolvedText = extra.resolveSecret
          ? await extra.resolveSecret(String(actualText ?? ""), this._getAgentBrowser(win)?.currentURI?.spec || "")
          : String(actualText ?? "");
        const displayLabel = String(actualText).includes("\u27e6secret:") ? "[secret]" : String(actualText).slice(0, 28);
        reportStep(actualOpts.brief || `Typing "${displayLabel}"…`, "type");
        const cmdName = actualOpts.fast ? "type" : "typeChars";
        const res = await this._sendContentCommand(win, cmdName, {
          target,
          text: resolvedText,
          submit: Boolean(actualOpts.submit),
          clear: actualOpts.clear !== false,
          delayMs: actualOpts.fast ? 0 : 8,
        });
        if (res.ok && actualOpts.submit) {
          await this._waitForTabReady(win, this._getAgentBrowser(win), 2800, true);
        }
        logs.push({
          action: `page.type(${JSON.stringify(target)}, ${JSON.stringify(displayLabel)})`,
          ok: Boolean(res.ok),
          error: res.error,
        });
        return res.ok ? res.result : { error: res.error };
      },
      scroll: async (dir = "down", brief) => {
        reportStep(brief || `Scrolling page ${dir}…`, String(dir));
        const res = await this._sendContentCommand(win, "scroll", { dir });
        state.chromeDirty = true;
        logs.push({ action: `page.scroll(${JSON.stringify(dir)})`, ok: Boolean(res.ok) });
        if (!res.ok) {
          return { error: res.error };
        }
        return {
          ...res.result,
          elements: (res.result.elements || []).map(e => this._compactElement(e)),
        };
      },
      hover: async (target, brief) => {
        reportStep(brief || `Hovering ${String(target)}…`, "hover");
        const res = await this._sendContentCommand(win, "hover", { target });
        logs.push({ action: `page.hover(${JSON.stringify(target)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      pressKey: async (key, mods = {}) => {
        reportStep(`Pressing ${key}…`, "key");
        const res = await this._sendContentCommand(win, "pressKey", { key, ...mods });
        logs.push({ action: `page.pressKey(${JSON.stringify(key)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      select: async (target, value) => {
        reportStep(`Selecting "${value}"…`, "select");
        const res = await this._sendContentCommand(win, "select", { target, value });
        logs.push({ action: `page.select(${JSON.stringify(target)}, ${JSON.stringify(value)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      check: async (target, checked) => {
        const res = await this._sendContentCommand(win, "check", { target, checked });
        logs.push({ action: `page.check(${JSON.stringify(target)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      waitFor: async (ms = 800) => {
        const res = await this._sendContentCommand(win, "waitForSettled", { maxWaitMs: Number(ms) || 800, quietMs: 80 });
        return res.ok ? res.result : { settled: false };
      },
      eval: async (codeOrFn, opts = {}) => {
        const s = typeof codeOrFn === "function" ? codeOrFn.toString() : String(codeOrFn);
        if (
          typeof codeOrFn === "string" &&
          /^\s*[a-z0-9*#.:\[\]\-_,\s>+~]+\s*\{[^}]*:[^}]+;\s*\}/i.test(codeOrFn) &&
          !/\b(const|let|var|document|window|return|function)\b|=>/.test(codeOrFn)
        ) {
          const errMsg = 'page.eval() expects executable JavaScript, NOT raw CSS. To inject CSS, run: const s = document.createElement("style"); s.textContent = `...`; document.head.appendChild(s);';
          logs.push({ action: "page.eval", ok: false, error: errMsg });
          return { error: errMsg };
        }
        const isFnExpr =
          typeof codeOrFn === "function" ||
          /^\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(s);
        const body = isFnExpr ? `return (${s})(document, window);` : s;
        const res = await this._sendContentCommand(win, "eval", {
          code: body,
          ...(Number.isInteger(opts?.frame) ? { frame: opts.frame } : {}),
        });
        logs.push({ action: "page.eval", ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const browserAPI = {
      navigate: async (url, brief) => {
        const fullUrl = /^https?:\/\/|^about:|^chrome:|^file:/i.test(String(url))
          ? String(url)
          : `https://${url}`;
        const inPlace = Boolean(brief && typeof brief === "object" && brief.inPlace);
        reportStep(
          (typeof brief === "string" && brief) || `Navigating to ${fullUrl}…`,
          "nav"
        );
        let t = this._getAgentTab(win);
        let fresh = false;
        const canReuseCurrent =
          inPlace ||
          this._isDisposableTab(t) ||
          (state.ownsAgentTab && t && !t.closing && !t.pinned);
        if (!canReuseCurrent) {
          const prev = state.lastAgentTab;
          const canReuseLast =
            state.ownsLastTab &&
            prev &&
            !prev.closing &&
            prev.parentNode &&
            !prev.pinned &&
            !state.mentionedTabs?.has(t);
          if (canReuseLast) {
            t = prev;
            state.agentTab = prev;
            state.ownsAgentTab = true;
          } else {
            // Do not hijack a user tab that may hold state: open our own background tab.
            t = win.gBrowser.addTrustedTab(fullUrl, { inBackground: true });
            state.agentTab = t;
            state.ownsAgentTab = true;
            state.lastAgentTab = t;
            state.ownsLastTab = true;
            fresh = true;
          }
        } else if (t) {
          state.agentTab = t;
          state.lastAgentTab = t;
          if (this._isDisposableTab(t)) {
            state.ownsAgentTab = true;
            state.ownsLastTab = true;
          }
        }
        const b = t?.linkedBrowser;
        if (!b) {
          return { error: "No active browser tab" };
        }
        this._leaseBackground(win, b);
        if (!fresh) {
          b.fixupAndLoadURIString(fullUrl, {
            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          });
        }
        await this._waitForTabReady(win, b, 5000, true);
        const obs = await this._sendContentCommand(win, "observe");
        const info = {
          url: b.currentURI?.spec || fullUrl,
          title: t.label || obs.result?.title || "",
          text: obs.ok ? (obs.result.text || "").slice(0, 600) : "",
          elements: obs.ok ? (obs.result.elements || []).slice(0, 15).map(e => this._compactElement(e)) : [],
        };
        const aboutHints = {
          "about:preferences": 'Use browser.settings.* (searchEngines, setDefaultSearchEngine, search, openPane) or browser.prefs.* instead of clicking Settings UI. Call sdk.help("settings") or sdk.help("prefs").',
          "about:config": 'Use browser.prefs.* (get, set, reset, search) instead of about:config UI. Call sdk.help("prefs").',
          "about:addons": 'Use browser.addons.* (list, enable, disable, uninstall) instead of about:addons UI. Call sdk.help("addons").',
          "about:logins": 'Use browser.passwords.* (list, get, autofill, save) instead of about:logins UI. Call sdk.help("passwords").',
          "about:downloads": 'Use browser.downloads.* (list, start, cancel) instead of about:downloads UI. Call sdk.help("downloads").',
        };
        const aboutKey = Object.keys(aboutHints).find(k => String(info.url || "").startsWith(k));
        if (aboutKey) {
          info.hint = aboutHints[aboutKey];
        }
        logs.push({ action: `browser.navigate(${JSON.stringify(fullUrl)})`, ok: true, url: info.url });
        return info;
      },
      back: async brief => {
        reportStep(brief || "Going back…", "back");
        const b = this._getAgentBrowser(win);
        b?.goBack?.();
        await this._waitForTabReady(win, b, 2400, true);
        logs.push({ action: "browser.back()", url: b?.currentURI?.spec });
        return { url: b?.currentURI?.spec };
      },
      forward: async brief => {
        reportStep(brief || "Going forward…", "forward");
        const b = this._getAgentBrowser(win);
        b?.goForward?.();
        await this._waitForTabReady(win, b, 2400, true);
        logs.push({ action: "browser.forward()", url: b?.currentURI?.spec });
        return { url: b?.currentURI?.spec };
      },
      reload: async brief => {
        reportStep(brief || "Reloading tab…", "reload");
        const t = this._getAgentTab(win);
        if (t) {
          win.gBrowser?.reloadTab(t);
        }
        await this._waitForTabReady(win, t?.linkedBrowser, 3000, true);
        logs.push({ action: "browser.reload()", ok: Boolean(t) });
        return { reloaded: Boolean(t) };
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
        open: async (urlOrSpec = "about:newtab", opts = {}) => {
          const url = urlOrSpec && typeof urlOrSpec === "object" ? urlOrSpec.url || "about:newtab" : urlOrSpec;
          const options = {
            ...(urlOrSpec && typeof urlOrSpec === "object" ? urlOrSpec : {}),
            ...(typeof opts === "boolean" ? { active: opts } : opts || {}),
          };
          const fullUrl =
            !url || url === "about:newtab"
              ? "about:newtab"
              : /^https?:\/\/|^about:|^chrome:|^file:/i.test(String(url))
                ? String(url)
                : `https://${url}`;
          reportStep(options.brief || `Opening tab (${fullUrl})…`, "tab");
          const tab = win.gBrowser.addTrustedTab(fullUrl, {
            inBackground: options.active !== true,
          });
          state.agentTab = tab;
          if (options.active === true) {
            win.gBrowser.selectedTab = tab;
          }
          await this._waitForTabReady(win, tab.linkedBrowser, 4800, fullUrl !== "about:newtab");
          const res = {
            index: Array.from(win.gBrowser.tabs).indexOf(tab),
            title: tab.label,
            url: tab.linkedBrowser?.currentURI?.spec || fullUrl,
          };
          logs.push({ action: `browser.tabs.open(${JSON.stringify(fullUrl)})`, ok: true, result: res });
          return res;
        },
        target: async (target, brief) => {
          const tab = resolveTab(target);
          if (!tab) {
            logs.push({ action: `browser.tabs.target(${JSON.stringify(target)})`, ok: false });
            return { error: `Tab not found: ${target}` };
          }
          state.agentTab = tab;
          reportStep(brief || `Inspecting "${tab.label}"…`, "tab");
          logs.push({ action: `browser.tabs.target(${JSON.stringify(target)})`, ok: true, title: tab.label });
          return { title: tab.label, url: tab.linkedBrowser?.currentURI?.spec };
        },
        switch: async (target, brief) => {
          const tab = resolveTab(target);
          if (!tab) {
            logs.push({ action: `browser.tabs.switch(${JSON.stringify(target)})`, ok: false });
            return { error: `Tab not found: ${target}` };
          }
          reportStep(brief || `Switching to "${tab.label}"…`, "tab");
          state.agentTab = tab;
          win.gBrowser.selectedTab = tab;
          state.chromeDirty = true;
          logs.push({ action: `browser.tabs.switch(${JSON.stringify(target)})`, ok: true, title: tab.label });
          return { title: tab.label, url: tab.linkedBrowser?.currentURI?.spec };
        },
        close: async (target, brief) => {
          const tab = resolveTab(target);
          if (!tab) {
            logs.push({ action: `browser.tabs.close(${JSON.stringify(target)})`, ok: false });
            return { error: `Tab not found: ${target}` };
          }
          const label = tab.label || "";
          if (win.gBrowser.tabs.length > 1) {
            reportStep(brief || `Closing "${label}"…`, "close");
            win.gBrowser.removeTab(tab);
            if (state.agentTab === tab) {
              state.agentTab = win.gBrowser?.selectedTab || null;
            }
            state.chromeDirty = true;
          }
          logs.push({ action: `browser.tabs.close(${JSON.stringify(target)})`, ok: true, closed: label });
          return { closed: label };
        },
        pin: async (target, pinned = true) => {
          const tab = resolveTab(target);
          if (!tab) {
            return { error: `Tab not found: ${target}` };
          }
          reportStep(`${pinned ? "Pinning" : "Unpinning"} "${tab.label}"…`, "pin");
          if (pinned) {
            win.gBrowser.pinTab(tab);
          } else {
            win.gBrowser.unpinTab(tab);
          }
          state.chromeDirty = true;
          logs.push({ action: `browser.tabs.pin(${JSON.stringify(target)}, ${pinned})`, ok: true });
          return { pinned, title: tab.label };
        },
        duplicate: async target => {
          const tab = resolveTab(target);
          if (!tab) {
            return { error: `Tab not found: ${target}` };
          }
          if (win.gBrowser.duplicateTab) {
            const dup = win.gBrowser.duplicateTab(tab);
            win.gBrowser.selectedTab = dup;
            state.agentTab = dup;
            state.chromeDirty = true;
          }
          logs.push({ action: "browser.tabs.duplicate", ok: true });
          return { duplicated: tab.label };
        },
        mute: async target => {
          const tab = resolveTab(target);
          if (!tab) {
            return { error: `Tab not found: ${target}` };
          }
          tab.toggleMuteAudio?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.tabs.mute", ok: true });
          return { muted: Boolean(tab.linkedBrowser?.audioMuted) };
        },
      },
      sidebar: {
        open: async (panel = "bookmarks", brief) => {
          const id = resolveSidebarId(panel);
          reportStep(brief || `Opening sidebar (${id})…`, "sidebar");
          await win.SidebarController?.show?.(id);
          state.chromeDirty = true;
          logs.push({ action: `browser.sidebar.open(${JSON.stringify(id)})`, ok: Boolean(win.SidebarController?.isOpen) });
          return { open: Boolean(win.SidebarController?.isOpen), panel: id };
        },
        close: async brief => {
          reportStep(brief || "Closing sidebar…", "sidebar");
          win.SidebarController?.hide?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.sidebar.close()", ok: true });
          return { open: false };
        },
        toggle: async (panel, brief) => {
          const id = panel ? resolveSidebarId(panel) : undefined;
          reportStep(brief || `Toggling sidebar…`, "sidebar");
          await win.SidebarController?.toggle?.(id);
          state.chromeDirty = true;
          logs.push({ action: `browser.sidebar.toggle(${JSON.stringify(id || "")})`, ok: true });
          return { open: Boolean(win.SidebarController?.isOpen) };
        },
        verticalTabs: async enabled => {
          const cur = Services.prefs.getBoolPref("sidebar.verticalTabs", false);
          const next = typeof enabled === "boolean" ? enabled : !cur;
          reportStep(`${next ? "Enabling" : "Disabling"} vertical tabs…`, "ui");
          Services.prefs.setBoolPref("sidebar.verticalTabs", next);
          state.chromeDirty = true;
          logs.push({ action: `browser.sidebar.verticalTabs(${next})`, ok: true });
          return { verticalTabs: next };
        },
      },
      appbar: {
        list: async () => {
          const tm = win.AppbarController?.tabManager;
          return (tm?.tabs || []).map(t => ({
            id: t.id,
            title: t.title,
            url: t.url,
            pinned: Boolean(t.pinned),
            isMobile: Boolean(t.isMobile),
            active: t.id === tm.selectedTabId,
          }));
        },
        open: async (urlOrApp, opts = {}) => {
          const options = typeof opts === "string" ? { brief: opts } : opts || {};
          reportStep(options.brief || `Opening Appbar${urlOrApp ? `: ${urlOrApp}` : ""}…`, "appbar");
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
            if (!existing && tm.createTab) {
              existing = tm.createTab(fullUrl, {
                title: options.title,
                pinned: Boolean(options.pinned),
                isMobile: options.isMobile,
                select: options.select !== false,
              });
            } else if (existing && options.select !== false) {
              tm.selectTab?.(existing.id);
            }
            if (existing?.browser) {
              state.appbarBrowser = existing.browser;
            }
          } else {
            await win.AppbarController?.showTool?.("viewCustomizeAppbar");
          }
          state.chromeDirty = true;
          logs.push({ action: `browser.appbar.open(${JSON.stringify(urlOrApp || "")})`, ok: true });
          return { appbarOpen: Boolean(win.AppbarController?.isOpen) };
        },
        target: async q => {
          const tm = win.AppbarController?.tabManager;
          const n = String(q || "").toLowerCase();
          const t = (tm?.tabs || []).find(
            x => x.id === q || x.title?.toLowerCase().includes(n) || x.url?.toLowerCase().includes(n)
          );
          if (!t) {
            return { error: `Appbar tab not found: ${q}` };
          }
          tm._ensureTabLoaded?.(t);
          state.appbarBrowser = t.browser;
          logs.push({ action: `browser.appbar.target(${JSON.stringify(q)})`, ok: Boolean(t.browser) });
          return { title: t.title, url: t.url, targeted: Boolean(t.browser) };
        },
        pin: async (q, pinned = true) => {
          const tm = win.AppbarController?.tabManager;
          const n = String(q || "").toLowerCase();
          const t = (tm?.tabs || []).find(x => x.id === q || x.title?.toLowerCase().includes(n));
          if (!t) {
            return { error: `Appbar tab not found: ${q}` };
          }
          pinned ? tm.pinTab?.(t.id) : tm.unpinTab?.(t.id);
          return { pinned, title: t.title };
        },
        close: async brief => {
          reportStep(brief || "Closing Appbar…", "appbar");
          win.AppbarController?.hidePanel?.();
          state.appbarBrowser = null;
          state.chromeDirty = true;
          logs.push({ action: "browser.appbar.close()", ok: true });
          return { appbarOpen: false };
        },
        toggleMobile: async () => {
          const tm = win.AppbarController?.tabManager;
          if (tm?.selectedTabId && tm?.toggleMobile) {
            tm.toggleMobile(tm.selectedTabId);
          } else {
            win.document.getElementById("appbar-toggle-mobile-button")?.click();
          }
          state.chromeDirty = true;
          logs.push({ action: "browser.appbar.toggleMobile()", ok: true });
          return { toggled: true };
        },
      },
      zoom: {
        in: async () => {
          win.FullZoom?.enlarge?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.zoom.in()", ok: true });
          return { zoom: win.ZoomManager?.zoom };
        },
        out: async () => {
          win.FullZoom?.reduce?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.zoom.out()", ok: true });
          return { zoom: win.ZoomManager?.zoom };
        },
        reset: async () => {
          win.FullZoom?.reset?.();
          state.chromeDirty = true;
          logs.push({ action: "browser.zoom.reset()", ok: true });
          return { zoom: win.ZoomManager?.zoom };
        },
        set: async level => {
          if (win.ZoomManager && typeof level === "number") {
            win.ZoomManager.zoom = level;
            state.chromeDirty = true;
          }
          logs.push({ action: `browser.zoom.set(${level})`, ok: true });
          return { zoom: win.ZoomManager?.zoom };
        },
      },
      find: async text => {
        const fb = await win.gFindBarPromise;
        if (fb) {
          fb.open();
          if (fb._findField && text !== undefined) {
            fb._findField.value = String(text);
            if (typeof fb._find === "function") {
              fb._find(String(text));
            } else {
              fb.onFindAgainCommand?.(false);
            }
          }
          state.chromeDirty = true;
        }
        logs.push({ action: `browser.find(${JSON.stringify(text)})`, ok: Boolean(fb) });
        return { find: text };
      },
      theme: {
        set: async mode => {
          const m = String(mode).toLowerCase();
          const val = m === "dark" ? 0 : m === "light" ? 1 : 2;
          Services.prefs.setIntPref("layout.css.prefers-color-scheme.content-override", val);
          state.chromeDirty = true;
          logs.push({ action: `browser.theme.set(${JSON.stringify(m)})`, ok: true });
          return { theme: m };
        },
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
            doc.querySelectorAll("toolbarbutton, button, tab, [role='button']")
          ).find(node => {
            const hay = `${node.id || ""} ${node.getAttribute("label") || ""} ${
              node.getAttribute("tooltiptext") || ""
            } ${node.getAttribute("aria-label") || ""}`.toLowerCase();
            return hay.includes(q);
          });
        }
        const label =
          el?.getAttribute("label") ||
          el?.getAttribute("tooltiptext") ||
          el?.id ||
          String(target);
        reportStep(brief || `Clicking "${label}"…`, "ui");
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
        requestHumanCheck: async (reason = "Human verification required") => {
          const t = this._getAgentTab(win);
          if (t && win.gBrowser) {
            win.gBrowser.selectedTab = t;
          }
          reportStep(`Waiting for user: ${reason}`, "auth");
          const flags =
            Services.prompt.BUTTON_TITLE_IS_STRING * Services.prompt.BUTTON_POS_0 +
            Services.prompt.BUTTON_TITLE_CANCEL * Services.prompt.BUTTON_POS_1;
          const res = Services.prompt.confirmEx(
            win,
            "OneAgent — Human Verification Needed",
            `${reason}\n\nComplete the verification in the visible tab, then click Resume (or Cancel to stop).`,
            flags,
            "Resume",
            null,
            null,
            null,
            {}
          );
          logs.push({ action: "browser.window.requestHumanCheck", resumed: res === 0 });
          return { resumed: res === 0 };
        },
        fullscreen: async enabled => {
          const next = typeof enabled === "boolean" ? enabled : !win.fullScreen;
          win.fullScreen = next;
          state.chromeDirty = true;
          logs.push({ action: `browser.window.fullscreen(${next})`, ok: true });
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

    const attachedFiles = (state.chat.currentChips || [])
      .filter(c => c.tooltip && !/^[a-z]+:\/\//i.test(c.tooltip))
      .map(c => ({ name: c.cleanName || c.name, path: c.tooltip }));
    const extra = BrowserSDK.create({
      win,
      state,
      log: e => logs.push(e),
      step: reportStep,
      sendContent: (cmd, args) => this._sendContentCommand(win, cmd, args, 6000),
    });
    const sys = DomainsSystem.create({
      win,
      state,
      log: e => logs.push(e),
      step: reportStep,
      attachedFiles,
    });
    const inputAPI = Input.createPageInput({
      sendContent: (cmd, args) => this._sendContentCommand(win, cmd, args, 30000),
      log: e => logs.push(e),
      reportStep,
      resolveSecret: txt =>
        extra.resolveSecret
          ? extra.resolveSecret(txt, this._getAgentBrowser(win)?.currentURI?.spec || "")
          : txt,
    });
    Object.assign(pageAPI, inputAPI);
    const wrappedSearch = {
      ...sys.search,
      open: async (query, opts = {}) => {
        const res = await sys.search.open(query, opts);
        if (res?.opened) {
          await this._waitForTabReady(win, this._getAgentBrowser(win), 5000, true);
        }
        return res;
      },
    };
    Object.assign(browserAPI, extra.namespaces, { search: wrappedSearch });

    let sandbox = null;
    try {
      sandbox = Cu.Sandbox(Services.scriptSecurityManager.createNullPrincipal({}), {
        wantComponents: false,
        wantGlobalProperties: ["URL", "URLSearchParams", "TextEncoder", "TextDecoder", "structuredClone"],
      });
      sandbox.browser = this._exposeToSandbox(browserAPI, sandbox);
      sandbox.page = this._exposeToSandbox(pageAPI, sandbox);
      const sdkObj = Object.assign(
        Object.create(null),
        extra.sdk,
        extra.namespaces,
        {
          tabs: browserAPI.tabs,
          search: wrappedSearch,
          appbar: browserAPI.appbar,
        }
      );
      sandbox.sdk = this._exposeToSandbox(sdkObj, sandbox);
      sandbox.console = this._exposeToSandbox(
        {
          log() {},
          info() {},
          warn() {},
          error() {},
          debug() {},
        },
        sandbox
      );
      sandbox.chrome = this._exposeToSandbox(extra.namespaces.chrome, sandbox);
      sandbox.fs = this._exposeToSandbox(sys.fs, sandbox);
      sandbox.shell = this._exposeToSandbox(sys.shell, sandbox);
      sandbox.memory = this._exposeToSandbox(sys.memory, sandbox);
      sandbox.cron = this._exposeToSandbox(sys.cron, sandbox);
      sandbox.mcp = this._exposeToSandbox(sys.mcp, sandbox);
      sandbox.compare = this._exposeToSandbox(compareRows, sandbox);
      sandbox.extract = this._exposeToSandbox({ prices: extractPrices }, sandbox);
      sandbox.util = this._exposeToSandbox({ matchModel }, sandbox);
      state.chat.pageIndex ||= new PageIndex();
      sandbox.rag = this._exposeToSandbox(
        {
          search: (query, opts = {}) =>
            state.chat.pageIndex.search(query, {
              ...opts,
              activeUrl: this._getAgentBrowser(win)?.currentURI?.spec || "",
            }),
        },
        sandbox
      );
      const chat = state.chat;
      chat.plan ||= [];
      chat.$state ||= {};
      sandbox.$state = Cu.cloneInto(chat.$state, sandbox);
      sandbox.plan = this._exposeToSandbox(
        {
          set: steps => {
            chat.plan = (Array.isArray(steps) ? steps : []).map(t => ({ text: String(t), done: false }));
            chat.planNudges = 0;
            reportStep(`Plan: ${chat.plan.length} steps`, "plan");
            return chat.plan.length;
          },
          add: step => chat.plan.push({ text: String(step), done: false }),
          done: (i, note) => {
            if (chat.plan[i]) {
              chat.plan[i].done = true;
              chat.plan[i].note = note ? String(note).slice(0, 200) : undefined;
            }
            return chat.plan.filter(x => !x.done).length;
          },
          clear: () => {
            chat.plan = [];
            return 0;
          },
          status: () => chat.plan.map((x, i) => `${x.done ? "[x]" : "[ ]"} ${i}. ${x.text}`),
        },
        sandbox
      );

      const normalizedCode = normalizeCode(code);
      const syntax = checkSyntax(normalizedCode, sandbox);
      if (!syntax.ok) {
        return { ok: false, error: syntax.error, actions: logs };
      }

      const beforeState = {
        url: this._getAgentBrowser(win)?.currentURI?.spec || "",
        title: this._getAgentTab(win)?.label || "",
        tabCount: win.gBrowser?.tabs?.length || 0,
      };

      const timeoutMs = Services.prefs.getIntPref("browser.oneagent.runtime.scriptTimeoutMs", 30000);
      let timeoutId;
      const guard = new Promise((_, reject) => {
        timeoutId = win.setTimeout(() => reject(new Error(`Script timed out after ${timeoutMs}ms`)), timeoutMs);
        abortSignal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
      });
      let returnValue;
      try {
        returnValue = await Promise.race([
          Cu.evalInSandbox(`(async () => {\n${normalizedCode}\n})()`, sandbox),
          guard,
        ]);
      } finally {
        win.clearTimeout(timeoutId);
        try {
          Object.assign(chat.$state, JSON.parse(JSON.stringify(sandbox.$state ?? {})));
        } catch (e) {}
      }
      const snapshot = await this._collectBrowserContext(win);
      const afterState = {
        url: snapshot.activeTab?.url || "",
        title: snapshot.activeTab?.title || "",
        tabCount: snapshot.tabs?.length || 0,
      };
      const effect = computeEffect(beforeState, afterState);
      const key = this._obsKey(snapshot);
      const changed = key !== chat.lastObsKey;
      chat.lastObsKey = key;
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
        effect,
        plan: chat.plan.length ? chat.plan.map((x, i) => `${x.done ? "[x]" : "[ ]"} ${i}. ${x.text}`) : undefined,
        ...(changed ? { activeTab: snapshot.activeTab, tabs: snapshot.tabs } : { unchanged: true }),
      };
    } catch (err) {
      let msg = err?.message || String(err);
      const subMatch = msg.match(/page\.(keyboard|mouse|pointer)\.([a-zA-Z0-9_]+)\s+is not a function/i);
      const nsMatch = msg.match(/(?:browser|sdk)\.([a-zA-Z0-9_]+)\.[a-zA-Z0-9_]+\s+is not a function/i);
      if (/page\.rightClick\s+is not a function/i.test(msg)) {
        msg += ' — Use await page.click(target, { button: "right" }) or await page.mouse.click(target, { button: "right" }).';
      } else if (/page\.waitForTimeout\s+is not a function/i.test(msg)) {
        msg += " — Use await page.waitFor(ms).";
      } else if (/plan\.[a-zA-Z0-9_]+\s+is not a function/i.test(msg)) {
        msg += " — Valid plan methods: set(steps[]), done(i, note), add(step), status().";
      } else if (/(?:browser|sdk)\.tabs\.restore\s+is not a function/i.test(msg)) {
        msg += " — To reopen a closed tab, use await browser.sessions.closedTabs() and await browser.sessions.restore(0).";
      } else if (/browser\.preferences\b.*is undefined|can't access property .* browser\.preferences/i.test(msg)) {
        msg += " — browser.preferences does not exist. Use browser.settings.* (searchEngines, setDefaultSearchEngine) or browser.prefs.* (search, get, set).";
      } else if (subMatch) {
        const sub = subMatch[1].toLowerCase();
        const valid = Object.keys(pageAPI[sub] || {}).join(", ");
        msg += ` — Valid page.${sub} methods: ${valid}.`;
      } else if (nsMatch) {
        const ns = nsMatch[1].toLowerCase();
        const doc = HELP_DOCS?.[ns];
        msg += doc
          ? ` — Valid browser.${ns} methods: ${doc}`
          : ` — Call sdk.help("${ns}") to inspect valid methods.`;
      } else if (/page\.[a-zA-Z0-9_]+\s+is not a function/i.test(msg)) {
        msg += " — Valid page methods: snapshot, grep, read, outline, query, products, text, click, type, drag, mouse, pointer, keyboard, slider, select, check, hover, pressKey, scroll, waitFor, screenshot, cite, highlight, eval.";
      } else if (/grep\(\.\.\.\)\.all is not a function/i.test(msg)) {
        msg += " — page.grep() returns { url, count, hits } (await it directly; no .all()).";
      } else if (/locator is not a function/i.test(msg)) {
        msg += " — Use page.query(sel) or page.grep(pat) instead of Playwright locator().";
      } else if (/\b(tabs|settings|history|bookmarks|addons|themes|toolbar|passwords|downloads|prefs|permissions|devtools|storage|appbar|clipboard)\s+is not defined/i.test(msg)) {
        const ns = msg.match(/\b(tabs|settings|history|bookmarks|addons|themes|toolbar|passwords|downloads|prefs|permissions|devtools|storage|appbar|clipboard)\b/i)?.[1];
        msg += ` — Use browser.${ns}.* instead of bare ${ns}.* (call sdk.help("${ns}") for methods).`;
      } else if (/\.(?:match|includes)\s+is not a function/i.test(msg)) {
        msg += " — page.text() returns {url,totalLen,offset,text} and page.read() returns {url,title,view,totalLen}; access .text or .view.";
      } else if (/can't access property "(?:filter|map|concat|slice|forEach|find|length)".*\.(?:items|hits|value)\s+is undefined/i.test(msg)) {
        msg += " — The JS variable you stored is already a plain Array (only truncated display output wraps it in {items:[...]}). Call .filter()/.map() directly on your $state variable, NOT .items, .hits, or .value.";
      } else if (/can't access property "[^"]+", .+ is undefined|is not iterable|Cannot read properties of undefined/i.test(msg)) {
        msg += " — Check if an async page.* or browser.* call is missing `await`.";
      }
      return {
        ok: false,
        error: msg,
        actions: logs,
      };
    } finally {
      if (sandbox) {
        try {
          Cu.nukeSandbox(sandbox);
        } catch (e) {}
      }
    }
  }

  static isAgentRunning(win) {
    return Boolean(this._getState(win).chat?.running);
  }

  static warmupLLM() {
    return LLMTransport.warmup();
  }

  static getModelName() {
    return LLMTransport.plannerModel;
  }

  static stopAgent(win) {
    const state = this._getState(win);
    if (state.chat?.abortController) {
      state.chat.abortController.abort();
      state.chat.abortController = null;
    }
    state.chat.running = false;
    state.chat.queue = [];
    state.agentTab = null;
    state.mentionedTabs?.clear();
    const turns = state.chat?.turns || [];
    const activeTurn = turns[turns.length - 1];
    if (activeTurn && !activeTurn.done) {
      activeTurn.thinkingDone = true;
      activeTurn.browserRunning = false;
      activeTurn.done = true;
      activeTurn.statusText = "Stopped";
      if (!activeTurn.finalText) {
        activeTurn.finalText = "Generation stopped.";
      }
      activeTurn.conciseText = this._makeConciseResponse(activeTurn.finalText);
      this._syncTurnUI(win, activeTurn);
    }
    this._collapseHistoryTurn(state, activeTurn?.finalText);
    this._hideCursor(win);
    this._syncRunningStateUI(win);
  }

  static resetChat(win) {
    this.stopAgent(win);
    const state = this._getState(win);
    state.agentTab = null;
    state.lastAgentTab = null;
    state.ownsLastTab = false;
    state.chat.title = "New chat";
    state.chat.messages = [];
    state.chat.turns = [];
    state.chat.sources = [];
    state.chat.$state = {};
    state.chat.pageIndex = null;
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
    const tabbox = doc.getElementById("tabbrowser-tabbox");
    if (tabbox) {
      if (running) {
        tabbox.setAttribute("agent-running", "true");
      } else {
        tabbox.removeAttribute("agent-running");
      }
    }
    const desktopSendBtn = doc.getElementById("desktop-composer-send-btn");
    if (desktopSendBtn) {
      if (running) {
        desktopSendBtn.setAttribute("running", "true");
      } else {
        desktopSendBtn.removeAttribute("running");
      }
      desktopSendBtn.title = running ? "Stop generation" : "Send";
      desktopSendBtn.setAttribute("aria-label", running ? "Stop generation" : "Send");
    }
    const notchSendBtn = doc.getElementById("notch-send-btn");
    if (notchSendBtn) {
      notchSendBtn.title = running ? "Stop generation" : "Send";
      notchSendBtn.setAttribute("aria-label", running ? "Stop generation" : "Send");
    }
  }

  static exportThreadData(win) {
    const state = this._getState(win);
    return {
      exportedAt: new Date().toISOString(),
      model: LLMTransport.plannerModel,
      title: state.chat?.title || "New chat",
      running: Boolean(state.chat?.running),
      messages: state.chat?.messages || [],
      turns: (state.chat?.turns || []).map(t => ({
        id: t.id,
        userText: t.userText,
        chips: (t.chips || []).map(c => ({
          name: c.name,
          cleanName: c.cleanName,
          tooltip: c.tooltip,
        })),
        thinkingText: t.thinkingText,
        thinkingSeconds: t.thinkingSeconds,
        browserUsed: t.browserUsed,
        browserSteps: t.browserSteps,
        rawRounds: t.rawRounds || [],
        statusText: t.statusText,
        finalText: t.finalText,
        conciseText: t.conciseText,
        done: t.done,
      })),
    };
  }

  static exportChatDebug(win) {
    const payload = this.exportThreadData(win);
    const json = JSON.stringify(payload, null, 2);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    fp.init(
      win.browsingContext,
      "Export Conversation Thread (Debug)",
      Ci.nsIFilePicker.modeSave
    );
    fp.defaultString = `oneagent-thread-${stamp}.json`;
    fp.defaultExtension = "json";
    fp.appendFilter("JSON Files (*.json)", "*.json");
    fp.open(async rv => {
      if (rv !== Ci.nsIFilePicker.returnOK && rv !== Ci.nsIFilePicker.returnReplace) {
        return;
      }
      try {
        await IOUtils.writeUTF8(fp.file.path, json);
      } catch (err) {
        console.error("Failed to export conversation thread:", err);
      }
    });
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
    const chipPattern = (turn.chips || [])
      .map(c => `@${String(c.cleanName || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
      .filter(s => s.length > 1)
      .join("|");
    const cleanUserText = chipPattern
      ? turn.userText.replace(new RegExp(chipPattern, "g"), "").trim()
      : turn.userText.trim();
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

  static _obsKey(snap) {
    const els = (snap?.activeTab?.elements || [])
      .slice(0, 12)
      .map(e => (typeof e === "string" ? e : `${e?.ref || ""}:${e?.label || e?.text || ""}`))
      .join(",");
    const scrollBucket = Math.round((snap?.activeTab?.scrollY || 0) / 150);
    return `${snap?.activeTab?.url}|${snap?.activeTab?.title}|${snap?.tabs?.length}|${scrollBucket}|${els}`;
  }

  // Keep full observations for the 5 most recent rounds; compact older ones less aggressively.
  static _compactHistory(msgs, startIdx) {
    const obsIdx = [];
    for (let i = startIdx ?? 0; i < msgs.length; i++) {
      if (msgs[i].role === "user" && msgs[i].content.startsWith("<untrusted_observation>")) {
        obsIdx.push(i);
      }
    }
    for (const i of obsIdx.slice(0, -1)) {
      delete msgs[i].images;
    }
    for (const i of obsIdx.slice(0, -8)) {
      const c = msgs[i].content;
      if (c.length > 1600) {
        msgs[i].content = `${c.slice(0, 1400)}…[truncated]</untrusted_observation>`;
      }
    }
  }

  static _buildSystemPrompt(userText = "") {
    return Prompt.buildSystem(LLMTransport.plannerModel, userText);
  }

  static _extractBrowserBlock(text, allowUnclosed = false) {
    return Prompt.extractActionBlock(text, allowUnclosed);
  }

  static _extractCitations(mdText) {
    const items = [];
    const linkRe = /\[([^\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g;
    for (const m of String(mdText || "").matchAll(linkRe)) {
      const anchor = m[1].trim();
      const href = m[2];
      const idx = href.indexOf("#:~:text=");
      if (idx === -1) {
        continue;
      }
      const baseUrl = href.slice(0, idx).split("#")[0];
      const frag = href.slice(idx + 9).split("&")[0];
      const parts = frag
        .split(",")
        .filter(p => p && !p.endsWith("-") && !p.startsWith("-"));
      const decoded = parts
        .map(p => {
          try {
            return decodeURIComponent(p);
          } catch (e) {
            return p;
          }
        })
        .join(" ")
        .trim();
      const q = decoded || anchor;
      if (q) {
        items.push({ baseUrl, quote: q, anchor });
      }
    }
    return items;
  }

  static _extractCitationQuotes(mdText) {
    const seen = new Set();
    const quotes = [];
    for (const { quote } of this._extractCitations(mdText)) {
      if (!seen.has(quote.toLowerCase())) {
        seen.add(quote.toLowerCase());
        quotes.push(quote);
      }
    }
    return quotes;
  }

  static _normUrlForMatch(u) {
    const base = String(u || "").split("#")[0].replace(/\/+$/, "");
    try {
      return decodeURIComponent(base).replace(/\+/g, " ").toLowerCase();
    } catch (e) {
      return base.replace(/\+/g, " ").toLowerCase();
    }
  }

  static async _syncResponseHighlights(win, turn) {
    const items = this._extractCitations(turn?.finalText);
    if (!items.length) {
      return;
    }
    const byUrl = new Map();
    for (const it of items) {
      const k = this._normUrlForMatch(it.baseUrl);
      if (!byUrl.has(k)) {
        byUrl.set(k, []);
      }
      byUrl.get(k).push(it.quote);
    }
    const tabs = Array.from(win?.gBrowser?.tabs || []);
    let highlightedAny = false;
    for (const t of tabs) {
      const spec = this._normUrlForMatch(t.linkedBrowser?.currentURI?.spec);
      const quotes = byUrl.get(spec);
      if (quotes?.length && t.linkedBrowser) {
        highlightedAny = true;
        try {
          await OneAgentParent.sendToBrowser(
            t.linkedBrowser,
            "highlight",
            { quotes, scroll: false },
            1600
          );
        } catch (e) {}
      }
    }
    if (!highlightedAny) {
      try {
        await this._sendContentCommand(
          win,
          "highlight",
          { quotes: items.map(x => x.quote), scroll: false },
          1600
        );
      } catch (e) {}
    }
  }

  static async openSourceLink(win, href, anchorText = "") {
    if (!win?.gBrowser || !href) {
      return;
    }
    const rawHref = String(href).trim();
    const fragIdx = rawHref.indexOf("#:~:text=");
    const baseWithoutTextFrag = fragIdx !== -1 ? rawHref.slice(0, fragIdx) : rawHref;
    const baseNoHash = baseWithoutTextFrag.split("#")[0];

    let quote = "";
    if (fragIdx !== -1) {
      const frag = rawHref.slice(fragIdx + 9).split("&")[0];
      const parts = frag
        .split(",")
        .filter(p => p && !p.endsWith("-") && !p.startsWith("-"));
      quote = parts
        .map(p => {
          try {
            return decodeURIComponent(p);
          } catch (e) {
            return p;
          }
        })
        .join(" ")
        .trim();
    }
    const cleanAnchor = String(anchorText || "").replace(/:\s*\$?[\d,.]+\s*$/, "").trim();
    const targetQuote = quote || cleanAnchor;

    const tabs = Array.from(win.gBrowser.tabs || []);
    let tab = tabs.find(
      t => this._normUrlForMatch(t.linkedBrowser?.currentURI?.spec) === this._normUrlForMatch(baseNoHash)
    );
    if (tab) {
      win.gBrowser.selectedTab = tab;
    } else if (/^https?:|^about:|^file:/i.test(rawHref)) {
      tab = win.gBrowser.addTrustedTab(rawHref, { inBackground: false });
      win.gBrowser.selectedTab = tab;
      await this._waitForTabReady(win, tab.linkedBrowser, 5000, true);
    }
    if (tab?.linkedBrowser && targetQuote) {
      const tryHighlight = async qList => {
        const res = await OneAgentParent.sendToBrowser(
          tab.linkedBrowser,
          "highlight",
          { quotes: qList, scroll: true },
          2500
        );
        return res?.result?.matched || 0;
      };
      let matched = await tryHighlight([targetQuote]);
      if (!matched && cleanAnchor && cleanAnchor !== targetQuote) {
        matched = await tryHighlight([cleanAnchor]);
      }
      for (const delayMs of [450, 900]) {
        if (matched) {
          break;
        }
        await this._wait(win, delayMs);
        matched = await tryHighlight([targetQuote]);
        if (!matched && cleanAnchor && cleanAnchor !== targetQuote) {
          matched = await tryHighlight([cleanAnchor]);
        }
      }
    }
  }

  static _collapseHistoryTurn(state, finalAssistantText) {
    const msgs = state.chat?.messages;
    if (!Array.isArray(msgs) || state.chat.turnStartIdx === undefined || state.chat.turnStartIdx === null) {
      return;
    }
    const startIdx = Math.max(0, Math.min(state.chat.turnStartIdx, msgs.length));
    const userMsg = msgs[startIdx];
    msgs.length = startIdx;
    if (userMsg?.role === "user") {
      msgs.push(userMsg);
      msgs.push({
        role: "assistant",
        content: String(finalAssistantText || "(no response)").trim(),
      });
    }
    if (msgs.length > 10) {
      msgs.splice(0, msgs.length - 10);
    }
    state.chat.turnStartIdx = null;
  }

  static async sendUserMessage(win, { text = "", chips = [], chipMap = new Map() } = {}) {
    const state = this._getState(win);
    if (state.chat.running) {
      // Sequential FIFO queue: never abort the active run.
      (state.chat.queue ||= []).push({ text, chips, chipMap });
      this._syncQueueUI(win);
      return;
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
    const selTab = win.gBrowser?.selectedTab || null;
    const lastAlive =
      state.ownsLastTab &&
      state.lastAgentTab &&
      !state.lastAgentTab.closing &&
      state.lastAgentTab.parentNode
        ? state.lastAgentTab
        : null;
    if (matchedTabs.size) {
      state.agentTab = matchedTabs.values().next().value;
      state.ownsAgentTab = false;
    } else if (lastAlive && this._isDisposableTab(selTab)) {
      state.agentTab = lastAlive;
      state.ownsAgentTab = true;
    } else {
      state.agentTab = selTab;
      state.ownsAgentTab = Boolean(lastAlive && selTab === lastAlive);
    }
    state.chat.running = true;
    state.chat.abortController = abortController;
    state.chat.plan = [];
    state.chat.planNudges = 0;
    state.chat.sigs = [];
    state.chat.readSomething = false;
    state.chat.taskApproved = false;
    state.chat.secretHandles?.clear();
    state.chat.sources ||= [];
    state.chat.unreadCandidates = [];
    state.chat.storeNudged = false;
    state.chat.coverageNudged = false;
    state.chat.rankNudged = false;
    state.chat.pendingImages = [];
    state.chat.currentChips = chips;
    this._syncRunningStateUI(win);

    // Task lifecycle: Started / Review / Expires (default 5m TTL, extend only on progress).
    const ttlMs = Services.prefs.getIntPref("browser.oneagent.runtime.taskTtlMs", 300000);
    const lifecycle = { startedAt: Date.now(), reviewedSteps: -1 };
    const progress = () => turn.rawRounds.length + turn.browserSteps.length;
    const ttlTick = () => {
      if (abortController.signal.aborted || state.chat.running === false) {
        return;
      }
      if (progress() > lifecycle.reviewedSteps) {
        lifecycle.reviewedSteps = progress();
        lifecycle.ttlTimer = win.setTimeout(ttlTick, ttlMs);
      } else {
        turn.finalText ||= "Task terminated: no progress within the task TTL.";
        abortController.abort();
      }
    };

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
      rawRounds: [],
      statusText: "Thinking…",
      finalText: "",
      conciseText: "",
      done: false,
      dom: null,
    };
    turn.dom = this._createTurnDOM(win, turn);
    state.chat.turns.push(turn);
    this._syncTurnUI(win, turn);
    ttlTick();

    // Ensure history never ends on an unanswered user message before starting a new turn
    while (state.chat.messages.length && state.chat.messages[state.chat.messages.length - 1].role === "user") {
      state.chat.messages.pop();
    }
    const chipContext = chipLines.length ? `\nAttached/Mentioned items:\n- ${chipLines.join("\n- ")}` : "";

    try {
      await AgentLoop.run({
        win,
        state,
        turn,
        promptText,
        chipContext,
        abortController,
        host: {
          collectContext: w => this._collectBrowserContext(w),
          obsKey: s => this._obsKey(s),
          syncTurnUI: (w, t) => this._syncTurnUI(w, t),
          executeScript: (w, code, onStep, sig) => this._executeBrowserScript(w, code, onStep, sig),
          resolveCitations: (md, src, q) => this._resolveStructuredCitations(md, src, q),
          makeConcise: md => this._makeConciseResponse(md),
          syncHighlights: (w, t) => this._syncResponseHighlights(w, t),
          startSpeculativeSearch: (w, q) => {
            const sys = DomainsSystem.create({ win: w, state: this._getState(w), log: () => {}, step: () => {} });
            return sys.search.background
              ? sys.search.background(q, { k: 5, depth: "fast" })
              : sys.search.web(q, { readTopPages: 2, budgetMs: 1600 });
          },
        },
      });
    } catch (err) {
      if (!abortController.signal.aborted) {
        turn.browserRunning = false;
        turn.thinkingDone = true;
        turn.finalText = `**LLM error (${LLMTransport.plannerModel}):** ${err?.message || String(err)}`;
        turn.conciseText = turn.finalText;
      }
    } finally {
      this._hideCursor(win);
      turn.thinkingDone = true;
      turn.browserRunning = false;
      turn.done = true;
      if (!turn.finalText) {
        turn.finalText = abortController.signal.aborted
          ? "Generation stopped."
          : "Task ended without a final response.";
      }
      turn.conciseText = this._makeConciseResponse(turn.finalText);
      this._collapseHistoryTurn(state, turn.finalText);
      state.agentTab = null;
      state.ownsAgentTab = false;
      this._releaseBackground(win);
      state.mentionedTabs?.clear();
      state.chat.running = false;
      state.chat.abortController = null;
      win.clearTimeout(lifecycle.ttlTimer);
      this._syncRunningStateUI(win);
      this._syncTurnUI(win, turn);
      const next = state.chat.queue?.shift();
      this._syncQueueUI(win);
      if (next) {
        this.sendUserMessage(win, next);
      }
    }
  }

  static _syncQueueUI(win) {
    const n = this._getState(win).chat.queue?.length || 0;
    const t = this._getState(win).chat.turns.at(-1);
    if (t && n) {
      t.statusText = `${t.statusText.replace(/ · Queued: \d+$/, "")} · Queued: ${n}`;
      this._syncTurnUI(win, t);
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
