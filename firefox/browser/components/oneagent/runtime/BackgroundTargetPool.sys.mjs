/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { OneAgentParent } from "moz-src:///browser/components/oneagent/actors/OneAgentParent.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PageExtractorParent: "resource://gre/actors/PageExtractorParent.sys.mjs",
});

/**
 * 2-slot hidden offscreen <browser> pool for background search & page extraction
 * without opening visible tabs in the user's tab strip.
 */
export class BackgroundTargetPool {
  static _pool = [];
  static _maxSlots = 2;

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

  static async extractUrl(url, timeoutMs = 10000) {
    // Tier 1: Fast HTTP fetch for static pages
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const main = doc.querySelector("main, article") || doc.body;
      const text = (main?.innerText || main?.textContent || "").replace(/\s+/g, " ").trim();
      if (text.length >= 400) {
        return { url, title: doc.title || url, text: text.slice(0, 12000) };
      }
    } catch (e) {}

    // Tier 2: Hidden remote <browser> with PageExtractorParent / OneAgentParent
    const slot = this._acquire();
    if (!slot) {
      return { url, title: url, text: "" };
    }
    const { browser } = slot;
    try {
      await new Promise(resolve => {
        let timer;
        const done = () => {
          clearTimeout(timer);
          browser.removeEventListener("DOMContentLoaded", done);
          resolve();
        };
        timer = setTimeout(done, timeoutMs);
        browser.addEventListener("DOMContentLoaded", done, { once: true });
        browser.fixupAndLoadURIString(url, {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      });
      await new Promise(r => setTimeout(r, 350));

      try {
        const wgp = browser.browsingContext?.currentWindowGlobal;
        const pe = wgp?.getActor("PageExtractor");
        if (pe) {
          const res = await pe.getText({ removeBoilerplate: true, sufficientLength: 8000 });
          if (res?.text?.length > 100) {
            return { url, title: browser.contentTitle || url, text: res.text.slice(0, 12000) };
          }
        }
      } catch (e) {}

      const obs = await OneAgentParent.sendToBrowser(browser, "observe", { includeFrames: false }, 4000);
      return {
        url,
        title: obs.result?.title || browser.contentTitle || url,
        text: (obs.result?.fullText || obs.result?.text || "").slice(0, 12000),
      };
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
}
