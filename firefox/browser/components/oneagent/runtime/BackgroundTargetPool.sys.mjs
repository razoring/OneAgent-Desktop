/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { OneAgentParent } from "moz-src:///browser/components/oneagent/actors/OneAgentParent.sys.mjs";

/**
 * Budgeted background page extractor:
 * - Tier 1: Fast AbortSignal-bounded HTTP fetch + boilerplate stripping (60s cache).
 * - Tier 2: 2-slot hidden remote <browser> pool with WebProgressListener + PageExtractor/OneAgent.
 */
export class BackgroundTargetPool {
  static _pool = [];
  static _maxSlots = 2;
  static _cache = new Map();

  static _acquire() {
    const idle = this._pool.find(s => !s.busy);
    if (idle) {
      idle.busy = true;
      return idle;
    }
    if (this._pool.length < this._maxSlots) {
      const hiddenDoc = Services.appShell.hiddenDOMWindow.document;
      const browser = hiddenDoc.createXULElement("browser");
      browser.setAttribute("type", "content");
      browser.setAttribute("remote", "true");
      browser.setAttribute("remoteType", "web");
      browser.setAttribute("maychangeremoteness", "true");
      browser.setAttribute("nodefaultsrc", "true");
      browser.setAttribute("style", "width:1280px;height:800px;visibility:collapse;");
      hiddenDoc.documentElement.appendChild(browser);
      const slot = { browser, busy: true };
      this._pool.push(slot);
      return slot;
    }
    return null;
  }

  static _cleanHtmlText(html, url) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const el of doc.querySelectorAll("script, style, noscript, svg, template, nav, header, footer, aside, [role='navigation'], [role='banner']")) {
      el.remove();
    }
    const root = doc.querySelector("main, article, [role='main']") || doc.body || doc.documentElement;
    const parts = [];
    if (root) {
      const walker = doc.createTreeWalker(root, 4);
      let n;
      while ((n = walker.nextNode())) {
        const s = n.nodeValue?.trim();
        if (s) {
          parts.push(s);
        }
      }
    }
    const text = parts.join(" ").replace(/\s+/g, " ").trim();
    if ((text.match(/\{\{[^}]+\}\}/g) || []).length >= 3) {
      return { title: (doc.title || url).trim(), text: "" };
    }
    return { title: (doc.title || url).trim(), text };
  }

  static async extractUrl(url, opts = {}) {
    const { timeoutMs = 1200, allowBrowser = false, signal } =
      typeof opts === "number" ? { timeoutMs: opts, allowBrowser: true } : opts;

    const cached = this._cache.get(url);
    if (cached && Date.now() - cached.ts < 60000) {
      return cached.data;
    }

    const start = Date.now();
    const ctl = new AbortController();
    const onParentAbort = () => ctl.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(), timeoutMs);

    // Tier 1: Fast HTTP fetch with boilerplate stripping
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:138.0) Gecko/20100101 Firefox/138.0",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        },
        signal: ctl.signal,
      });
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (res.ok && (!ct || ct.includes("html") || ct.includes("text"))) {
        const body = await res.text();
        const { title, text } = ct.includes("text/plain")
          ? { title: url, text: body.replace(/\s+/g, " ").trim() }
          : this._cleanHtmlText(body, url);
        if (text.length >= 250) {
          const data = { url, title, text: text.slice(0, 12000) };
          this._cacheSet(url, data);
          return data;
        }
      }
    } catch (e) {
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }

    const remaining = timeoutMs - (Date.now() - start);
    if (!allowBrowser || remaining < 900 || signal?.aborted) {
      return { url, title: url, text: "" };
    }

    // Tier 2: Hidden remote <browser> with WebProgressListener + PageExtractor/OneAgent
    const slot = this._acquire();
    if (!slot) {
      return { url, title: url, text: "" };
    }
    const { browser } = slot;
    try {
      await new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(waitTimer);
          try {
            browser.removeProgressListener(listener);
          } catch (e) {}
          resolve();
        };
        const listener = {
          QueryInterface: ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]),
          onStateChange(_wp, _req, flags) {
            if (
              (flags & Ci.nsIWebProgressListener.STATE_STOP) &&
              (flags & Ci.nsIWebProgressListener.STATE_IS_NETWORK)
            ) {
              finish();
            }
          },
        };
        const waitTimer = setTimeout(finish, Math.max(800, remaining - 300));
        try {
          browser.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_STATE_NETWORK);
        } catch (e) {}
        browser.fixupAndLoadURIString(url, {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      });

      try {
        const wgp = browser.browsingContext?.currentWindowGlobal;
        const pe = wgp?.getActor("PageExtractor");
        if (pe) {
          const res = await pe.getText({ removeBoilerplate: true, sufficientLength: 8000 });
          if (res?.text?.length > 100) {
            const data = { url, title: browser.contentTitle || url, text: res.text.slice(0, 12000) };
            this._cacheSet(url, data);
            return data;
          }
        }
      } catch (e) {}

      const obs = await OneAgentParent.sendToBrowser(browser, "observe", { includeFrames: false }, 1200);
      const data = {
        url,
        title: obs.result?.title || browser.contentTitle || url,
        text: (obs.result?.fullText || obs.result?.text || "").slice(0, 12000),
      };
      if (data.text) {
        this._cacheSet(url, data);
      }
      return data;
    } catch (e) {
      return { url, title: url, text: "" };
    } finally {
      try {
        browser.fixupAndLoadURIString("about:blank", {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      } catch (e) {}
      slot.busy = false;
    }
  }

  static _cacheSet(url, data) {
    this._cache.set(url, { ts: Date.now(), data });
    if (this._cache.size > 24) {
      this._cache.delete(this._cache.keys().next().value);
    }
  }
}
