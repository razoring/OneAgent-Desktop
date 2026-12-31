/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { HELP_DOCS } from "moz-src:///browser/components/oneagent/core/Prompt.sys.mjs";
import { TraceLogger } from "moz-src:///browser/components/oneagent/runtime/TraceLogger.sys.mjs";
import { DevtoolsSDK } from "moz-src:///browser/components/oneagent/sdk/DevtoolsSDK.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
  AddonManager: "resource://gre/modules/AddonManager.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  SessionStore: "resource:///modules/sessionstore/SessionStore.sys.mjs",
  Sanitizer: "resource:///modules/Sanitizer.sys.mjs",
  PREFERENCES_NAV_MAP:
    "moz-src:///browser/components/aiwindow/models/PreferencesNavMap.sys.mjs",
  SitePermissions: "resource:///modules/SitePermissions.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
});

const PROTECTED_PREF_PREFIXES = [
  "security.",
  "network.proxy.",
  "network.dns.",
  "privacy.",
  "xpinstall.",
  "browser.oneagent.",
  "signon.",
  "extensions.",
];
const HARD_BLOCKED_PREFS = ["xpinstall.signatures.required", "browser.oneagent.fs."];

/** Tiered permission gate: SAFE runs, SENSITIVE needs a user click, BLOCKED throws. */
export class PermissionGate {
  static isProtectedPref(name) {
    return PROTECTED_PREF_PREFIXES.some(p => name.startsWith(p));
  }

  static async confirm(win, what, state = null) {
    const trustLevel = Services.prefs.getStringPref("browser.oneagent.trust.level", "ask");
    const taintRule = Services.prefs.getBoolPref("browser.oneagent.runtime.taintRule", true);
    const tainted = taintRule && Boolean(state?.chat?.readSomething);
    const needPrompt =
      trustLevel === "strict" ||
      (trustLevel === "ask" && (tainted || !state?.chat?.taskApproved));

    if (!needPrompt) {
      TraceLogger.writeAudit({ action: what, allowed: true, via: trustLevel });
      return;
    }

    const flags =
      Services.prompt.BUTTON_TITLE_IS_STRING * Services.prompt.BUTTON_POS_0 +
      Services.prompt.BUTTON_TITLE_CANCEL * Services.prompt.BUTTON_POS_1;
    const prefix = tainted ? "[After reading untrusted page content] " : "";
    const pressed = Services.prompt.confirmEx(
      win,
      "OneAgent permission request",
      `${prefix}The agent wants to: ${what}`,
      flags,
      trustLevel === "ask" && !tainted ? "Allow for this task" : "Allow once",
      null,
      null,
      null,
      {}
    );
    TraceLogger.writeAudit({ action: what, allowed: pressed === 0, tainted, trustLevel });
    if (pressed !== 0) {
      throw new Error(`Permission denied by user: ${what}`);
    }
    if (trustLevel === "ask" && !tainted && state?.chat) {
      state.chat.taskApproved = true;
    }
  }
}

const HELP = HELP_DOCS;

/**
 * Builds extra `browser.*` namespaces for the Code Mode sandbox.
 * ctx: { win, state, log(entry), step(brief,badge), sendContent(cmd,args) }
 */
export class BrowserSDK {
  static create(ctx) {
    const { win, state, log, step, sendContent } = ctx;
    const ok = (action, extra = {}) => log({ action, ok: true, ...extra });
    const gate = what => PermissionGate.confirm(win, what, state);
    const norm = s => String(s ?? "").toLowerCase();
    const secretMap = (state.chat.secretHandles ||= new Map());

    const resolveSecret = async (text, currentUrl = "") => {
      const str = String(text ?? "");
      const m = str.match(/\u27e6secret:([^\u27e7]+)\u27e7/);
      if (!m) {
        return str;
      }
      const entry = secretMap.get(m[1]);
      if (!entry) {
        throw new Error(`Unknown secret handle: ${m[0]}`);
      }
      let curOrigin = "";
      try {
        curOrigin = new URL(currentUrl).origin;
      } catch (e) {}
      if (!curOrigin || curOrigin !== entry.origin) {
        throw new Error(`Secret handle origin mismatch: expected ${entry.origin}, got ${curOrigin || "unknown"}`);
      }
      return str.replace(m[0], entry.password);
    };

    const sdk = {
      help: ns => {
        if (!ns) {
          return Object.keys(HELP);
        }
        return HELP[ns] ?? `unknown namespace; try: ${Object.keys(HELP).join(", ")}`;
      },
    };

    const bookmarks = {
      search: async q => {
        const out = [];
        for (const b of await lazy.PlacesUtils.bookmarks.search({ query: String(q) })) {
          out.push({ guid: b.guid, title: b.title, url: b.url?.href });
        }
        ok("bookmarks.search", { count: out.length });
        return out.slice(0, 40);
      },
      add: async ({ title, url }) => {
        step(`Bookmarking ${title || url}…`, "bookmark");
        const b = await lazy.PlacesUtils.bookmarks.insert({
          parentGuid: lazy.PlacesUtils.bookmarks.unfiledGuid,
          title: title || url,
          url,
        });
        ok("bookmarks.add");
        return { guid: b.guid };
      },
      remove: async url => {
        const found = await lazy.PlacesUtils.bookmarks.fetch({ url });
        if (found) {
          await lazy.PlacesUtils.bookmarks.remove(found.guid);
        }
        ok("bookmarks.remove", { found: Boolean(found) });
        return { removed: Boolean(found) };
      },
    };

    const history = {
      search: async (q, { max = 20 } = {}) => {
        const hist = lazy.PlacesUtils.history;
        const query = hist.getNewQuery();
        query.searchTerms = String(q);
        const opts = hist.getNewQueryOptions();
        opts.maxResults = Math.min(max, 50);
        opts.sortingMode = opts.SORT_BY_DATE_DESCENDING;
        const root = hist.executeQuery(query, opts).root;
        root.containerOpen = true;
        const out = [];
        for (let i = 0; i < root.childCount; i++) {
          const n = root.getChild(i);
          out.push({ title: n.title, url: n.uri, time: Math.round(n.time / 1000) });
        }
        root.containerOpen = false;
        ok("history.search", { count: out.length });
        return out;
      },
      deleteUrl: async url => {
        await gate(`delete "${url}" from browsing history`);
        await lazy.PlacesUtils.history.remove(url);
        ok("history.deleteUrl");
        return { deleted: url };
      },
      query: async ({ text = "", domain = "", from = 0, to = 0, limit = 25 } = {}) => {
        const db = await lazy.PlacesUtils.promiseDBConnection();
        const clauses = ["hidden = 0"];
        const params = { limit: Math.min(100, Number(limit) || 25) };
        if (text) {
          clauses.push("(LOWER(title) LIKE :q OR LOWER(url) LIKE :q)");
          params.q = `%${String(text).toLowerCase()}%`;
        }
        if (domain) {
          clauses.push("LOWER(url) LIKE :dom");
          params.dom = `%${String(domain).toLowerCase()}%`;
        }
        if (from) {
          clauses.push("last_visit_date >= :from");
          params.from = Number(from) * 1000;
        }
        if (to) {
          clauses.push("last_visit_date <= :to");
          params.to = Number(to) * 1000;
        }
        const rows = await db.executeCached(
          `SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE ${clauses.join(" AND ")} ORDER BY last_visit_date DESC LIMIT :limit`,
          params
        );
        const out = rows.map(r => ({
          url: r.getResultByName("url"),
          title: r.getResultByName("title"),
          visits: r.getResultByName("visit_count"),
          lastVisit: Math.round((r.getResultByName("last_visit_date") || 0) / 1000),
        }));
        ok("history.query", { count: out.length });
        return out;
      },
      visits: async url => {
        const db = await lazy.PlacesUtils.promiseDBConnection();
        const rows = await db.executeCached(
          `SELECT h.visit_date, h.visit_type FROM moz_historyvisits h JOIN moz_places p ON p.id = h.place_id WHERE p.url = :url ORDER BY h.visit_date DESC LIMIT 20`,
          { url: String(url) }
        );
        return rows.map(r => ({
          time: Math.round((r.getResultByName("visit_date") || 0) / 1000),
          type: r.getResultByName("visit_type"),
        }));
      },
      topSites: async (limit = 12) => {
        const db = await lazy.PlacesUtils.promiseDBConnection();
        const rows = await db.executeCached(
          `SELECT url, title, visit_count, frecency FROM moz_places WHERE hidden = 0 AND visit_count > 0 ORDER BY frecency DESC LIMIT :limit`,
          { limit: Math.min(30, Number(limit) || 12) }
        );
        return rows.map(r => ({
          url: r.getResultByName("url"),
          title: r.getResultByName("title"),
          visits: r.getResultByName("visit_count"),
        }));
      },
    };

    const sessions = {
      closedTabs: async () => {
        const list = lazy.SessionStore.getClosedTabDataForWindow(win).map((t, i) => ({
          index: i,
          title: t.state?.entries?.at(-1)?.title,
          url: t.state?.entries?.at(-1)?.url,
        }));
        ok("sessions.closedTabs", { count: list.length });
        return list;
      },
      restore: async (i = 0) => {
        const tab = lazy.SessionStore.undoCloseTab(win, i);
        ok("sessions.restore");
        return { restored: tab?.label };
      },
      clearData: async (items = ["history"]) => {
        await gate(`clear browsing data: ${items.join(", ")}`);
        await lazy.Sanitizer.sanitize(items);
        ok("sessions.clearData", { items });
        return { cleared: items };
      },
    };

    const findAddon = async (type, q) => {
      const all = await lazy.AddonManager.getAddonsByTypes(type ? [type] : ["extension", "theme"]);
      const n = norm(q);
      return all.find(a => a.id === q || norm(a.name) === n) || all.find(a => norm(a.name).includes(n));
    };
    const themes = {
      list: async () => {
        const all = await lazy.AddonManager.getAddonsByTypes(["theme"]);
        return all.map(a => ({ id: a.id, name: a.name, active: a.isActive }));
      },
      enable: async q => {
        step(`Enabling theme ${q}…`, "theme");
        const a = await findAddon("theme", q);
        if (!a) {
          return { error: `Theme not found: ${q}` };
        }
        await a.enable();
        ok("themes.enable", { name: a.name });
        return { enabled: a.name };
      },
      setColorScheme: async mode => {
        const m = norm(mode);
        Services.prefs.setIntPref(
          "layout.css.prefers-color-scheme.content-override",
          m === "dark" ? 0 : m === "light" ? 1 : 2
        );
        ok("themes.setColorScheme", { mode: m });
        return { colorScheme: m };
      },
    };

    const CUI = () => win.CustomizableUI;
    const toolbar = {
      areas: async () => CUI().areas,
      widgets: async area => CUI().getWidgetIdsInArea(area),
      available: async () => CUI().getUnusedWidgets?.(win.document.getElementById("customization-palette"))?.map(w => w.id) ?? [],
      add: async (id, area = "nav-bar", pos) => {
        step(`Adding ${id} to ${area}…`, "toolbar");
        CUI().addWidgetToArea(id, area, pos);
        ok("toolbar.add");
        return { added: id, area };
      },
      remove: async id => {
        CUI().removeWidgetFromArea(id);
        ok("toolbar.remove");
        return { removed: id };
      },
      reset: async () => {
        await gate("reset toolbar layout to defaults");
        CUI().reset();
        ok("toolbar.reset");
        return { reset: true };
      },
      customize: async () => {
        win.gCustomizeMode?.enter();
        ok("toolbar.customize");
        return { customizing: true };
      },
    };

    const addons = {
      list: async type => {
        const all = await lazy.AddonManager.getAddonsByTypes(type ? [type] : ["extension", "theme"]);
        return all.map(a => ({ id: a.id, name: a.name, type: a.type, enabled: a.isActive }));
      },
      enable: async q => {
        const a = await findAddon(null, q);
        await a?.enable();
        ok("addons.enable", { found: Boolean(a) });
        return { enabled: a?.name ?? null };
      },
      disable: async q => {
        const a = await findAddon(null, q);
        await a?.disable();
        ok("addons.disable", { found: Boolean(a) });
        return { disabled: a?.name ?? null };
      },
      uninstall: async q => {
        const a = await findAddon(null, q);
        if (!a) {
          return { error: `Add-on not found: ${q}` };
        }
        await gate(`uninstall add-on "${a.name}"`);
        await a.uninstall();
        ok("addons.uninstall");
        return { uninstalled: a.name };
      },
      openManager: async () => {
        win.BrowserAddonUI?.openAddonsMgr?.();
        return { opened: true };
      },
    };

    const settings = {
      search: async q => {
        const n = norm(q);
        const hits = Object.entries(lazy.PREFERENCES_NAV_MAP)
          .filter(([k, v]) => norm(`${k} ${v.label} ${v.description}`).includes(n))
          .map(([k, v]) => ({ pane: k, label: v.label, path: v.breadcrumb }));
        const prefs = Services.prefs.getChildList("").filter(p => norm(p).includes(n)).slice(0, 15);
        return { panes: hits, prefs };
      },
      openPane: async pane => {
        step(`Opening settings ${pane}…`, "settings");
        win.openTrustedLinkIn(String(pane).startsWith("about:") ? pane : `about:preferences#${pane}`, "tab");
        ok("settings.openPane");
        return { opened: pane };
      },
      searchEngines: async () => (await lazy.SearchService.getVisibleEngines()).map(e => e.name),
      setDefaultSearchEngine: async name => {
        await lazy.SearchService.init();
        const want = String(name || "").trim();
        let e = lazy.SearchService.getEngineByName(want);
        if (!e) {
          const all = await lazy.SearchService.getVisibleEngines();
          e = all.find(x => x.name.toLowerCase() === want.toLowerCase()) ||
            all.find(x => x.name.toLowerCase().includes(want.toLowerCase()));
          if (!e) {
            return { error: `Engine not found: ${want}`, available: all.map(x => x.name) };
          }
        }
        await lazy.SearchService.setDefault(e, lazy.SearchService.CHANGE_REASON.USER);
        ok("settings.setDefaultSearchEngine");
        return { default: e.name };
      },
    };

    const passwords = {
      list: async ({ origin } = {}) => {
        const logins = origin
          ? await Services.logins.searchLoginsAsync({ origin })
          : await Services.logins.getAllLogins();
        return logins.slice(0, 50).map(l => ({
          guid: l.guid,
          origin: l.origin,
          username: l.username,
        }));
      },
      autofill: async ({ guid, submit = false } = {}) => {
        const tab = ctx.state.agentTab || win.gBrowser.selectedTab;
        const spec = tab.linkedBrowser.currentURI;
        const origin = `${spec.scheme}://${spec.hostPort}`;
        const matches = await Services.logins.searchLoginsAsync({ origin });
        const login = guid ? matches.find(l => l.guid === guid) : matches[0];
        if (!login) {
          return { filled: false, reason: `No saved login for ${origin}` };
        }
        step(`Filling saved login for ${origin}…`, "auth");
        const res = await ctx.sendContent("blindFill", {
          username: login.username,
          password: login.password,
          submit,
        });
        ok("passwords.autofill", { origin });
        return { filled: Boolean(res.ok), username: login.username };
      },
      reveal: async guid => {
        const all = await (Services.logins.getAllLoginsAsync ? Services.logins.getAllLoginsAsync() : Services.logins.getAllLogins());
        const l = all.find(x => x.guid === guid);
        if (!l) {
          return { error: "Login not found" };
        }
        await gate(`display the saved password for ${l.username}@${l.origin} to the user`);
        Services.prompt.alert(
          win,
          `Saved password (${l.origin})`,
          `Username: ${l.username}\nPassword: ${l.password}`
        );
        ok("passwords.reveal", { shownToUser: true });
        return { shownToUser: true, note: "Displayed directly to user; model never sees plaintext." };
      },
      get: async origin => {
        const matches = origin
          ? await Services.logins.searchLoginsAsync({ origin })
          : await (Services.logins.getAllLoginsAsync ? Services.logins.getAllLoginsAsync() : Services.logins.getAllLogins());
        const l = matches[0];
        if (!l) {
          return { error: `No saved login for ${origin}` };
        }
        const id = Math.random().toString(36).slice(2, 8);
        const handle = `\u27e6secret:${id}\u27e7`;
        secretMap.set(id, { origin: new URL(l.origin).origin, password: l.password });
        TraceLogger.registerSecret(l.password);
        ok("passwords.get", { origin: l.origin });
        return { guid: l.guid, origin: l.origin, username: l.username, password: handle };
      },
      save: async ({ origin, username, password }) => {
        await gate(`save login for ${username}@${origin}`);
        const info = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
        info.init(origin, origin, null, username, password, "", "");
        await Services.logins.addLoginAsync(info);
        TraceLogger.registerSecret(password);
        ok("passwords.save", { origin });
        return { saved: true, origin, username };
      },
      remove: async guid => {
        const all = await (Services.logins.getAllLoginsAsync ? Services.logins.getAllLoginsAsync() : Services.logins.getAllLogins());
        const l = all.find(x => x.guid === guid);
        if (!l) {
          return { error: "Login not found" };
        }
        await gate(`remove saved login for ${l.username}@${l.origin}`);
        await Services.logins.removeLoginAsync(l);
        ok("passwords.remove", { origin: l.origin });
        return { removed: true };
      },
      generate: async (length = 20) => {
        const chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%^&*-_";
        const buf = new Uint8Array(Math.max(12, Math.min(48, Number(length) || 20)));
        win.crypto.getRandomValues(buf);
        const pw = Array.from(buf, b => chars[b % chars.length]).join("");
        const id = Math.random().toString(36).slice(2, 8);
        TraceLogger.registerSecret(pw);
        secretMap.set(id, { origin: win.gBrowser?.selectedTab?.linkedBrowser?.currentURI?.prePath || "", password: pw });
        return { handle: `\u27e6secret:${id}\u27e7`, length: pw.length };
      },
      openManager: async () => {
        win.openTrustedLinkIn("about:logins", "tab");
        return { opened: true };
      },
    };

    const downloads = {
      list: async () => {
        const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
        return (await list.getAll()).slice(-30).map((d, id) => ({
          id,
          url: d.source.url,
          path: d.target.path,
          done: d.succeeded,
          canceled: d.canceled,
          inProgress: !d.stopped,
        }));
      },
      start: async url => {
        await gate(`download file from ${url}`);
        const dir = await lazy.Downloads.getPreferredDownloadsDirectory();
        const u = new URL(String(url));
        const base = (u.pathname.split("/").pop() || "download.bin").replace(/[^a-zA-Z0-9._-]/g, "_") || "download.bin";
        const target = PathUtils.join(dir, `${Date.now()}_${base}`);
        const dl = await lazy.Downloads.createDownload({ source: String(url), target });
        const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
        await list.add(dl);
        dl.start().catch(() => {});
        const all = await list.getAll();
        const id = all.indexOf(dl);
        ok("downloads.start", { url: String(url) });
        return { id, url: String(url), path: target };
      },
      cancel: async id => {
        const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
        const all = await list.getAll();
        const dl = all[Number(id)];
        if (!dl) {
          return { error: `Download not found: ${id}` };
        }
        await dl.cancel();
        ok("downloads.cancel", { id: Number(id) });
        return { canceled: true, id: Number(id) };
      },
      openManager: async () => {
        win.BrowserCommands?.downloadsUI?.();
        return { opened: true };
      },
    };

    const clipboard = {
      writeText: async str => {
        Cc["@mozilla.org/widget/clipboardhelper;1"]
          .getService(Ci.nsIClipboardHelper)
          .copyString(String(str));
        ok("clipboard.writeText");
        return { copied: true };
      },
    };

    // Guarded pref access (replaces the unguarded version).
    const prefs = {
      get: name => {
        const t = Services.prefs.getPrefType(name);
        if (t === Services.prefs.PREF_BOOL) {
          return Services.prefs.getBoolPref(name);
        }
        if (t === Services.prefs.PREF_INT) {
          return Services.prefs.getIntPref(name);
        }
        if (t === Services.prefs.PREF_STRING) {
          return PermissionGate.isProtectedPref(name) ? "[protected]" : Services.prefs.getStringPref(name);
        }
        return null;
      },
      set: async (name, value) => {
        if (HARD_BLOCKED_PREFS.some(p => name.startsWith(p))) {
          throw new Error(`Pref ${name} is blocked by policy`);
        }
        if (PermissionGate.isProtectedPref(name)) {
          await gate(`set protected preference ${name} = ${JSON.stringify(value)}`);
        }
        if (typeof value === "boolean") {
          Services.prefs.setBoolPref(name, value);
        } else if (typeof value === "number") {
          Services.prefs.setIntPref(name, Math.round(value));
        } else {
          Services.prefs.setStringPref(name, String(value));
        }
        ok("prefs.set", { name });
        return { [name]: value };
      },
      reset: async name => {
        if (HARD_BLOCKED_PREFS.some(p => name.startsWith(p))) {
          throw new Error(`Pref ${name} is blocked by policy`);
        }
        if (PermissionGate.isProtectedPref(name)) {
          await gate(`reset protected preference ${name}`);
        }
        Services.prefs.clearUserPref(name);
        ok("prefs.reset", { name });
        return { reset: name };
      },
      search: async query => {
        const q = String(query || "").trim();
        let keys = q && !/\s/.test(q) ? Services.prefs.getChildList(q) : [];
        if (!keys.length && q) {
          const tokens = q
            .toLowerCase()
            .split(/[\s._-]+/)
            .filter(t => t.length >= 2)
            .map(t => t.replace(/ing$|s$/, ""));
          const all = Services.prefs.getChildList("");
          const scored = [];
          for (const k of all) {
            const kl = k.toLowerCase();
            let hits = 0;
            for (const tok of tokens) {
              if (kl.includes(tok)) {
                hits++;
              }
            }
            if (hits === tokens.length && tokens.length > 0) {
              scored.push({ k, score: hits * 10 - k.length * 0.01 });
            }
          }
          scored.sort((a, b) => b.score - a.score);
          keys = scored.slice(0, 40).map(x => x.k);
        }
        return keys.slice(0, 40).map(k => ({ key: k, value: prefs.get(k) }));
      },
    };

    const permissions = {
      list: async url => {
        const uri = Services.io.newURI(url);
        const principal = Services.scriptSecurityManager.createContentPrincipal(uri, {});
        return lazy.SitePermissions.getAllByPrincipal(principal).map(p => ({
          id: p.id,
          state: p.state,
        }));
      },
      set: async (url, perm, stateVal) => {
        if (!perm || /^(allow|block|default)$/i.test(String(perm)) || !stateVal || !/^(allow|block|default)$/i.test(String(stateVal))) {
          throw new Error(
            'Invalid arguments: browser.permissions.set(url, perm, state) requires 3 args, e.g. browser.permissions.set("https://example.com", "desktop-notification", "block"). Valid states: "allow", "block", "default".'
          );
        }
        const aliases = {
          notification: "desktop-notification",
          notifications: "desktop-notification",
          geolocation: "geo",
          location: "geo",
          mic: "microphone",
          cam: "camera",
          popups: "popup",
        };
        const normPerm = aliases[norm(perm)] || String(perm).trim();
        const uri = Services.io.newURI(url);
        const principal = Services.scriptSecurityManager.createContentPrincipal(uri, {});
        const map = {
          allow: lazy.SitePermissions.ALLOW,
          block: lazy.SitePermissions.BLOCK,
          default: lazy.SitePermissions.UNKNOWN,
        };
        const st = map[norm(stateVal)] ?? lazy.SitePermissions.UNKNOWN;
        if (st === lazy.SitePermissions.UNKNOWN) {
          lazy.SitePermissions.removeFromPrincipal(principal, normPerm);
        } else {
          lazy.SitePermissions.setForPrincipal(principal, normPerm, st);
        }
        ok("permissions.set", { perm: normPerm, state: stateVal });
        return { url, perm: normPerm, state: stateVal };
      },
    };

    const chrome = {
      eval: async code => {
        await gate(`run privileged chrome JS: ${String(code).slice(0, 120)}`);
        const sb = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
          sandboxPrototype: win,
          wantComponents: true,
        });
        try {
          const val = await Cu.evalInSandbox(`(async () => {\n${code}\n})()`, sb);
          ok("chrome.eval");
          return TraceLogger.scrub(val);
        } finally {
          Cu.nukeSandbox(sb);
        }
      },
      snapshot: async () => {
        const els = Array.from(
          win.document.querySelectorAll("toolbarbutton[id], button[id], tab, [role='button'][id]")
        )
          .slice(0, 60)
          .map(el => ({
            id: el.id || undefined,
            tag: el.tagName.toLowerCase(),
            label: el.getAttribute("label") || el.getAttribute("tooltiptext") || el.getAttribute("aria-label") || el.textContent?.trim()?.slice(0, 40) || "",
          }))
          .filter(x => x.id || x.label);
        ok("chrome.snapshot", { count: els.length });
        return els;
      },
      click: async selector => {
        const el = win.document.querySelector(selector);
        if (!el) {
          return { error: `Chrome element not found: ${selector}` };
        }
        typeof el.doCommand === "function" ? el.doCommand() : el.click?.();
        ok("chrome.click", { selector });
        return { clicked: selector };
      },
    };

    const { devtools, storage } = DevtoolsSDK.create({ win, state, gate, ok, sendContent });

    return {
      sdk,
      resolveSecret,
      namespaces: { bookmarks, history, sessions, themes, toolbar, addons, settings, passwords, downloads, clipboard, prefs, permissions, chrome, devtools, storage },
    };
  }
}
