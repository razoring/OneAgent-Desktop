/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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

  static async confirm(win, what) {
    const flags =
      Services.prompt.BUTTON_TITLE_IS_STRING * Services.prompt.BUTTON_POS_0 +
      Services.prompt.BUTTON_TITLE_CANCEL * Services.prompt.BUTTON_POS_1;
    const pressed = Services.prompt.confirmEx(
      win,
      "OneAgent permission request",
      `The agent wants to: ${what}`,
      flags,
      "Allow once",
      null,
      null,
      null,
      {}
    );
    if (pressed !== 0) {
      throw new Error(`Permission denied by user: ${what}`);
    }
  }
}

const HELP = {
  bookmarks: "search(q) add({title,url}) remove(url)",
  history: "search(q,{max}) deleteUrl(url)*",
  sessions: "closedTabs() restore(index) clearData(['history','cookies','cache','downloads','formdata'])*",
  themes: "list() enable(nameOrId) setColorScheme('dark'|'light'|'system')",
  toolbar: "areas() widgets(area) available() add(widgetId,area,pos?) remove(widgetId) reset() customize()",
  addons: "list(type?) enable(nameOrId) disable(nameOrId) uninstall(nameOrId)* openManager()",
  settings: "search(q) openPane(pane) searchEngines() setDefaultSearchEngine(name)",
  passwords: "list({origin?}) autofill({guid?,submit?}) [fills the target tab, never returns the secret] reveal(guid)* openManager()",
  downloads: "list() openManager()",
  clipboard: "writeText(str)",
  prefs: "get(k) set(k,v) reset(k) search(prefix)  (* protected prefixes need approval)",
  permissions: "list(url) set(url, perm, 'allow'|'block'|'default')  (e.g. camera, microphone, geo, desktop-notification, popup)",
  appbar: "list() open(url,{title,pinned,isMobile,select}) select(q) close(q) remove(q) pin(q,bool) reorder(from,to) toggleMobile(q) target(q) showCustomize() setVisible(bool)",
  search: "web(query,{mode:'explore'|'links',maxResults,readTopPages,budgetMs,summarize})  [instant: <1s links, <2s explore; pass higher budgetMs for deep reads]",
  fs: "listAttached() readAttached(name) readText(path)* writeText(path,str)* list(dir)*",
  shell: "run(cmd,args[],{cwd,timeoutMs})*",
  memory: "search(q) remember(fact,tags[])",
  cron: "schedule({name,intervalMinutes,prompt})* list() remove(id)",
  mcp: "listServers() callHttp(server,method,params)*",
};

/**
 * Builds extra `browser.*` namespaces for the Code Mode sandbox.
 * ctx: { win, state, log(entry), step(brief,badge), sendContent(cmd,args) }
 */
export class BrowserSDK {
  static create(ctx) {
    const { win, log, step } = ctx;
    const ok = (action, extra = {}) => log({ action, ok: true, ...extra });
    const gate = what => PermissionGate.confirm(win, what);
    const norm = s => String(s ?? "").toLowerCase();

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
        await lazy.PlacesUtils.bookmarks.fetch(
          { query: String(q) },
          b => out.push({ guid: b.guid, title: b.title, url: b.url?.href })
        ).catch(() => {});
        if (!out.length) {
          for (const b of await lazy.PlacesUtils.bookmarks.search({ query: String(q) })) {
            out.push({ guid: b.guid, title: b.title, url: b.url?.href });
          }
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
      searchEngines: async () => (await Services.search.getVisibleEngines()).map(e => e.name),
      setDefaultSearchEngine: async name => {
        const e = Services.search.getEngineByName(name);
        if (!e) {
          return { error: `Engine not found: ${name}` };
        }
        await Services.search.setDefault(e, Ci.nsISearchService.CHANGE_REASON_USER);
        ok("settings.setDefaultSearchEngine");
        return { default: name };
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
        const all = await Services.logins.getAllLogins();
        const l = all.find(x => x.guid === guid);
        if (!l) {
          return { error: "Login not found" };
        }
        await gate(`reveal the saved password for ${l.username}@${l.origin}`);
        ok("passwords.reveal");
        return { password: l.password };
      },
      openManager: async () => {
        win.openTrustedLinkIn("about:logins", "tab");
        return { opened: true };
      },
    };

    const downloads = {
      list: async () => {
        const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
        return (await list.getAll()).slice(-30).map(d => ({
          url: d.source.url,
          path: d.target.path,
          done: d.succeeded,
        }));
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
      search: async prefix =>
        Services.prefs.getChildList(String(prefix)).slice(0, 40),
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
      set: async (url, perm, stateVal = "allow") => {
        const uri = Services.io.newURI(url);
        const principal = Services.scriptSecurityManager.createContentPrincipal(uri, {});
        const map = {
          allow: lazy.SitePermissions.ALLOW,
          block: lazy.SitePermissions.BLOCK,
          default: lazy.SitePermissions.UNKNOWN,
        };
        const st = map[norm(stateVal)] ?? lazy.SitePermissions.UNKNOWN;
        if (st === lazy.SitePermissions.UNKNOWN) {
          lazy.SitePermissions.removeFromPrincipal(principal, perm);
        } else {
          lazy.SitePermissions.setForPrincipal(principal, perm, st);
        }
        ok("permissions.set", { perm, state: stateVal });
        return { url, perm, state: stateVal };
      },
    };

    return {
      sdk,
      namespaces: { bookmarks, history, sessions, themes, toolbar, addons, settings, passwords, downloads, clipboard, prefs, permissions },
    };
  }
}
