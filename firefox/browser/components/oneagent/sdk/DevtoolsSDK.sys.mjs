/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  DevToolsShim: "chrome://devtools-startup/content/DevToolsShim.sys.mjs",
});

const NETWORK_LOG = [];
const MAX_NET_ENTRIES = 120;
let observerRegistered = false;

function ensureNetworkObserver() {
  if (observerRegistered) {
    return;
  }
  observerRegistered = true;
  try {
    Services.obs.addObserver(
      {
        observe(subject) {
          try {
            const ch = subject.QueryInterface(Ci.nsIHttpChannel);
            const url = ch.URI?.spec || "";
            if (!url || /^chrome:|^resource:|^moz-src:/i.test(url)) {
              return;
            }
            NETWORK_LOG.push({
              ts: Date.now(),
              method: ch.requestMethod || "GET",
              url: url.slice(0, 180),
              status: ch.responseStatus || 0,
              type: (ch.contentType || "").split(";")[0],
            });
            if (NETWORK_LOG.length > MAX_NET_ENTRIES) {
              NETWORK_LOG.shift();
            }
          } catch (e) {}
        },
      },
      "http-on-examine-response"
    );
  } catch (e) {}
}

export class DevtoolsSDK {
  static create({ win, state, gate, ok, sendContent }) {
    ensureNetworkObserver();

    const devtools = {
      console: async (_tab, { level, since = 0, max = 30 } = {}) => {
        try {
          const storage = Cc["@mozilla.org/consoleAPI-storage;1"]
            ?.getService(Ci.nsIConsoleAPIStorage);
          const parentMsgs = (storage?.getEvents?.() || [])
            .filter(m => (!level || m.level === level) && (m.timeStamp || 0) >= since)
            .map(m => ({
              level: m.level,
              ts: m.timeStamp,
              text: Array.from(m.arguments || []).map(a => String(a)).join(" ").slice(0, 240),
            }));
          let contentMsgs = [];
          try {
            const cRes = await sendContent?.("console", { level, since, max });
            if (cRes?.ok && Array.isArray(cRes.result)) {
              contentMsgs = cRes.result;
            }
          } catch {}
          const filtered = [...parentMsgs, ...contentMsgs]
            .sort((a, b) => (a.ts || 0) - (b.ts || 0))
            .slice(-max);
          ok("devtools.console", { count: filtered.length });
          return filtered;
        } catch (e) {
          return { error: e.message };
        }
      },
      network: async (_tab, { filter = "", max = 30 } = {}) => {
        const f = String(filter || "").toLowerCase();
        const items = NETWORK_LOG
          .filter(e => !f || e.url.toLowerCase().includes(f) || e.type.toLowerCase().includes(f))
          .slice(-max);
        ok("devtools.network", { count: items.length });
        return items;
      },
      open: async (tool = "webconsole") => {
        try {
          const targetTab = state?.agentTab && !state.agentTab.closing ? state.agentTab : win.gBrowser.selectedTab;
          if (targetTab && targetTab !== win.gBrowser.selectedTab) {
            win.gBrowser.selectedTab = targetTab;
          }
          await Promise.race([
            lazy.DevToolsShim.showToolboxForTab(targetTab, { toolId: tool }),
            new Promise(r => win.setTimeout(r, 4000)),
          ]);
          ok("devtools.open", { tool });
          return { opened: tool };
        } catch (e) {
          return { error: e.message };
        }
      },
      perf: async () => {
        const res = await sendContent("eval", {
          code: `const n = performance.getEntriesByType('navigation')[0]; return n ? { domContentLoaded: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), ttfb: Math.round(n.responseStart), transferSize: n.transferSize } : null;`,
        });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const storage = {
      cookies: async origin => {
        const host = origin ? (() => { try { return new URL(origin).hostname; } catch (e) { return String(origin); } })() : "";
        const list = host
          ? Services.cookies.getCookiesFromHost(host, {})
          : Services.cookies.cookies;
        const out = [];
        for (const c of list) {
          out.push({ host: c.host, name: c.name, path: c.path, secure: c.isSecure, httpOnly: c.isHttpOnly, expiry: c.expiry });
          if (out.length >= 60) {
            break;
          }
        }
        ok("storage.cookies", { count: out.length });
        return out;
      },
      setCookie: async spec => {
        await gate(`set cookie "${spec.name}" on ${spec.host}`);
        Services.cookies.add(
          spec.host,
          spec.path || "/",
          spec.name,
          spec.value || "",
          Boolean(spec.secure),
          Boolean(spec.httpOnly),
          Boolean(spec.isSession),
          spec.expiry || Math.floor(Date.now() / 1000) + 86400,
          {},
          Ci.nsICookie.SAMESITE_LAX,
          Ci.nsICookie.SCHEME_HTTPS
        );
        ok("storage.setCookie", { name: spec.name });
        return { set: true };
      },
      clearCookies: async origin => {
        await gate(`clear cookies for ${origin || "ALL sites"}`);
        if (origin) {
          const host = (() => { try { return new URL(origin).hostname; } catch (e) { return String(origin); } })();
          Services.cookies.removeCookiesWithOriginAttributes("{}", host);
        } else {
          Services.cookies.removeAll();
        }
        ok("storage.clearCookies", { origin: origin || "all" });
        return { cleared: origin || "all" };
      },
      local: async () => {
        const res = await sendContent("eval", {
          code: `const o = {}; for (let i = 0; i < Math.min(localStorage.length, 40); i++) { const k = localStorage.key(i); o[k] = String(localStorage.getItem(k)).slice(0, 120); } return o;`,
        });
        return res.ok ? res.result : { error: res.error };
      },
      session: async () => {
        const res = await sendContent("eval", {
          code: `const o = {}; for (let i = 0; i < Math.min(sessionStorage.length, 40); i++) { const k = sessionStorage.key(i); o[k] = String(sessionStorage.getItem(k)).slice(0, 120); } return o;`,
        });
        return res.ok ? res.result : { error: res.error };
      },
    };

    return { devtools, storage };
  }
}
