/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout, setInterval, clearInterval } from "resource://gre/modules/Timer.sys.mjs";
import { PermissionGate } from "moz-src:///browser/components/oneagent/sdk/BrowserSDK.sys.mjs";
import { BackgroundTargetPool } from "moz-src:///browser/components/oneagent/runtime/BackgroundTargetPool.sys.mjs";
import { PageIndex } from "moz-src:///browser/components/oneagent/runtime/PageIndex.sys.mjs";
import { LLMTransport } from "moz-src:///browser/components/oneagent/core/LLMTransport.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
});

function oneAgentDir() {
  return PathUtils.join(PathUtils.profileDir, "oneagent");
}

function isSafePath(pathStr, attachedPaths = []) {
  const norm = PathUtils.normalize(pathStr);
  const safeRoot = PathUtils.normalize(oneAgentDir());
  if (norm === safeRoot || norm.startsWith(safeRoot + "\\") || norm.startsWith(safeRoot + "/")) {
    return true;
  }
  if (attachedPaths.some(p => PathUtils.normalize(p) === norm)) {
    return true;
  }
  try {
    const roots = JSON.parse(Services.prefs.getStringPref("browser.oneagent.fs.allowedRoots", "[]"));
    if (Array.isArray(roots) && roots.some(r => norm.startsWith(PathUtils.normalize(r)))) {
      return true;
    }
  } catch (e) {}
  return false;
}

const BLOCKED_FILENAMES = ["key4.db", "logins.json", "cert9.db", "cookies.sqlite"];

class CronStore {
  static _jobs = new Map();
  static _loaded = false;

  static async _file() {
    await IOUtils.makeDirectory(oneAgentDir(), { ignoreExisting: true });
    return PathUtils.join(oneAgentDir(), "cron.json");
  }

  static async _save() {
    const list = Array.from(this._jobs.values()).map(({ timerId, ...rest }) => rest);
    await IOUtils.writeUTF8(await this._file(), JSON.stringify(list, null, 2));
  }

  static async schedule(spec) {
    const id = `cron_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const intervalMs = Math.max(60000, (Number(spec.intervalMinutes) || 60) * 60000);
    const job = {
      id,
      name: String(spec.name || id),
      intervalMinutes: Math.round(intervalMs / 60000),
      prompt: String(spec.prompt || spec.actionPrompt || ""),
      enabled: true,
      lastRun: 0,
    };
    job.timerId = setInterval(() => {
      job.lastRun = Date.now();
      const win = lazy.BrowserWindowTracker.getTopWindow();
      win?.DesktopMode?.sendUserMessage?.(win, { text: `[Cron: ${job.name}] ${job.prompt}`, chips: [], chipMap: new Map() });
    }, intervalMs);
    this._jobs.set(id, job);
    await this._save();
    return { id: job.id, name: job.name, intervalMinutes: job.intervalMinutes };
  }

  static list() {
    return Array.from(this._jobs.values()).map(({ timerId, ...rest }) => rest);
  }

  static async remove(id) {
    const job = this._jobs.get(id);
    if (job?.timerId) {
      clearInterval(job.timerId);
    }
    const deleted = this._jobs.delete(id);
    if (deleted) {
      await this._save();
    }
    return { removed: deleted };
  }
}

const SERP_CACHE = new Map();
const STOP_NAV = /^(next|prev|previous|more|images|videos|news|maps|shopping|sign in|login|privacy|terms|settings|help|about|cached|feedback)$/i;

function isAdTracker(u) {
  return (
    /^\/y\.js$/i.test(u.pathname) ||
    u.searchParams.has("ad_domain") ||
    u.searchParams.has("ad_provider") ||
    /\/aclick\b/i.test(u.pathname)
  );
}

function tryDecodeBase64Url(val) {
  if (!val || val.length < 10) {
    return null;
  }
  const candidates = [val, val.replace(/^a1/, "")];
  for (const c of candidates) {
    try {
      const norm = c.replace(/-/g, "+").replace(/_/g, "/");
      const pad = norm.length % 4 ? norm + "=".repeat(4 - (norm.length % 4)) : norm;
      const decoded = atob(pad);
      if (/^https?:\/\//i.test(decoded)) {
        return new URL(decoded);
      }
    } catch (e) {}
  }
  return null;
}

function detectSearchBlock(html, url) {
  const sample = String(html || "").slice(0, 12000).toLowerCase();
  const u = String(url || "").toLowerCase();
  if (
    /\/sorry\/index|recaptcha|hcaptcha|cf-challenge|turnstile|verify you are human|unusual traffic from your computer|detected unusual traffic|anomaly\.js/i.test(
      `${u} ${sample}`
    )
  ) {
    return "Search engine presented a CAPTCHA or anti-bot verification check";
  }
  return "";
}

function unwrapRedirect(rawHref, baseUrl) {
  let abs;
  try {
    abs = new URL(rawHref, baseUrl);
  } catch (e) {
    return null;
  }
  if ((abs.protocol !== "http:" && abs.protocol !== "https:") || isAdTracker(abs)) {
    return null;
  }
  // Path-embedded redirect (e.g. Yahoo /RU=https%3A%2F%2F.../RK=2)
  const ruMatch = abs.pathname.match(/\/RU=([^/]+)/i);
  if (ruMatch) {
    try {
      const inner = new URL(decodeURIComponent(ruMatch[1]));
      return isAdTracker(inner) ? null : inner;
    } catch (e) {}
  }
  const baseHost = new URL(baseUrl).hostname.replace(/^www\./, "");
  const hrefHost = abs.hostname.replace(/^www\./, "");
  const sameFamily =
    hrefHost === baseHost ||
    hrefHost.endsWith("." + baseHost) ||
    baseHost.endsWith("." + hrefHost);
  if (sameFamily || /^\/(?:l|url|r|ck|redirect)\b/i.test(abs.pathname)) {
    for (const k of ["uddg", "u", "url", "q", "dest", "target", "r", "ru"]) {
      const v = abs.searchParams.get(k);
      if (!v) {
        continue;
      }
      if (/^https?:\/\//i.test(v)) {
        try {
          const inner = new URL(v);
          return isAdTracker(inner) ? null : inner;
        } catch (e) {}
      }
      const b64 = tryDecodeBase64Url(v);
      if (b64) {
        return isAdTracker(b64) ? null : b64;
      }
    }
    if (sameFamily) {
      return null;
    }
  }
  return abs;
}

/**
 * Engine-agnostic heuristic SERP extractor: identifies repeating result-card
 * containers, headings, and query overlap without any engine-specific CSS selectors.
 */
export function extractSerpHeuristic(doc, baseUrl, query, maxResults = 6) {
  for (const el of doc.querySelectorAll("script, style, noscript, svg, template, header, nav, footer")) {
    el.remove();
  }
  const qTokens = String(query || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length > 2);
  const candidates = [];
  const seenUrls = new Set();

  for (const a of doc.querySelectorAll("a[href]")) {
    const targetUrl = unwrapRedirect(a.getAttribute("href"), baseUrl);
    if (!targetUrl) {
      continue;
    }
    const title = (a.textContent || "").replace(/\s+/g, " ").trim();
    if (title.length < 4 || STOP_NAV.test(title)) {
      continue;
    }
    const normKey = `${targetUrl.origin}${targetUrl.pathname.replace(/\/+$/, "")}${targetUrl.search}`.toLowerCase();
    if (seenUrls.has(normKey)) {
      continue;
    }

    // Walk up 1..4 levels to locate the repeating result block
    let card = a.parentElement;
    let bestCard = null;
    let repeating = false;
    for (let depth = 0; depth < 4 && card && card !== doc.body; depth++) {
      const txtLen = (card.textContent || "").trim().length;
      const extHosts = new Set();
      for (const link of card.querySelectorAll("a[href]")) {
        const u = unwrapRedirect(link.getAttribute("href"), baseUrl);
        if (u) {
          extHosts.add(u.hostname);
        }
      }
      if (extHosts.size >= 1 && extHosts.size <= 3 && txtLen >= 25 && txtLen <= 950) {
        bestCard = card;
        const parent = card.parentElement;
        if (parent) {
          let sameTagSiblings = 0;
          for (const sib of parent.children) {
            if (sib.tagName === card.tagName && sib.querySelector("a[href]")) {
              sameTagSiblings++;
            }
          }
          if (sameTagSiblings >= 3) {
            repeating = true;
            break;
          }
        }
      }
      card = card.parentElement;
    }

    let score = 0;
    if (repeating) {
      score += 6;
    }
    if (a.closest("h1, h2, h3, h4, [role='heading']")) {
      score += 4;
    }
    if (title.split(/\s+/).length >= 3 && title.length <= 140) {
      score += 2;
    }
    const cardText = ((bestCard || a.parentElement)?.textContent || "").replace(/\s+/g, " ").trim();
    const hay = `${title} ${targetUrl.href} ${cardText}`.toLowerCase();
    for (const tok of qTokens) {
      if (hay.includes(tok)) {
        score += 1.5;
      }
    }
    if (score < 3) {
      continue;
    }

    seenUrls.add(normKey);
    const snippet = cardText
      .replace(title, "")
      .replace(targetUrl.hostname, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    candidates.push({
      title: title.slice(0, 140),
      url: targetUrl.href,
      snippet,
      score,
      order: candidates.length,
    });
  }

  candidates.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  // Diversify by root domain first so search explores multiple distinct websites
  const diversified = [];
  const overflow = [];
  const seenDomains = new Set();
  for (const c of candidates) {
    let dom = "";
    try {
      dom = new URL(c.url).hostname.replace(/^www\./, "").split(".").slice(-2).join(".");
    } catch (e) {}
    if (dom && !seenDomains.has(dom)) {
      seenDomains.add(dom);
      diversified.push(c);
    } else {
      overflow.push(c);
    }
  }
  return [...diversified, ...overflow]
    .slice(0, maxResults)
    .map(({ title, url, snippet }) => ({ title, url, snippet }));
}

export class DomainsSystem {
  static create(ctx) {
    const { win, state, log, step, attachedFiles = [] } = ctx;
    const ok = (action, extra = {}) => log({ action, ok: true, ...extra });
    const gate = what => PermissionGate.confirm(win, what, state);
    const attachedPaths = attachedFiles.map(f => f.path).filter(Boolean);

    const checkFs = async (op, pathStr) => {
      const base = PathUtils.filename(pathStr).toLowerCase();
      if (BLOCKED_FILENAMES.includes(base)) {
        throw new Error(`Security policy blocks access to Firefox credential/database file: ${base}`);
      }
      if (!isSafePath(pathStr, attachedPaths)) {
        await gate(`${op} host path "${pathStr}"`);
      }
    };

    const fs = {
      listAttached: () => attachedFiles.map(f => ({ name: f.name, path: f.path })),
      readAttached: async nameOrPath => {
        const match = attachedFiles.find(f => f.name === nameOrPath || f.path === nameOrPath);
        if (!match) {
          return { error: `Attached file not found: ${nameOrPath}` };
        }
        const text = await IOUtils.readUTF8(match.path);
        ok("fs.readAttached", { name: match.name });
        return { name: match.name, path: match.path, text: text.slice(0, 32000), truncated: text.length > 32000 };
      },
      readText: async pathStr => {
        await checkFs("read", pathStr);
        const text = await IOUtils.readUTF8(pathStr);
        ok("fs.readText");
        return text.slice(0, 32000);
      },
      writeText: async (pathStr, content) => {
        await checkFs("write", pathStr);
        await IOUtils.makeDirectory(PathUtils.parent(pathStr), { ignoreExisting: true });
        await IOUtils.writeUTF8(pathStr, String(content), { tmpPath: `${pathStr}.tmp` });
        ok("fs.writeText");
        return { written: pathStr };
      },
      list: async dirPath => {
        await checkFs("list", dirPath);
        const children = await IOUtils.getChildren(dirPath);
        const out = [];
        for (const c of children.slice(0, 100)) {
          const st = await IOUtils.stat(c);
          out.push({ name: PathUtils.filename(c), path: c, isDir: st.type === "directory", size: st.size });
        }
        ok("fs.list", { count: out.length });
        return out;
      },
    };

    const shell = {
      run: async (cmd, args = [], opts = {}) => {
        await gate(`run shell command: ${cmd} ${(args || []).join(" ")}`);
        step(`Running ${cmd}…`, "shell");
        const proc = await lazy.Subprocess.call({
          command: String(cmd),
          arguments: (args || []).map(String),
          workdir: opts.cwd || oneAgentDir(),
        });
        const timeoutMs = Math.min(30000, opts.timeoutMs || 15000);
        const timer = setTimeout(() => {
          try {
            proc.kill();
          } catch (e) {}
        }, timeoutMs);
        try {
          const stdout = (await proc.stdout.readString()) || "";
          const stderr = (await proc.stderr.readString()) || "";
          const { exitCode } = await proc.wait();
          ok("shell.run", { cmd, exitCode });
          return {
            exitCode,
            stdout: stdout.slice(0, 16384),
            stderr: stderr.slice(0, 16384),
            truncated: stdout.length > 16384 || stderr.length > 16384,
          };
        } finally {
          clearTimeout(timer);
        }
      },
    };

    const memory = {
      search: async query => {
        await IOUtils.makeDirectory(oneAgentDir(), { ignoreExisting: true });
        const f = PathUtils.join(oneAgentDir(), "MEMORY.md");
        if (!(await IOUtils.exists(f))) {
          return [];
        }
        const q = String(query || "").toLowerCase();
        return (await IOUtils.readUTF8(f))
          .split("\n")
          .filter(l => l.trim().startsWith("- ") && (!q || l.toLowerCase().includes(q)))
          .map((l, i) => ({ id: i, fact: l.replace(/^- /, "").trim() }));
      },
      remember: async (fact, tags = []) => {
        await IOUtils.makeDirectory(oneAgentDir(), { ignoreExisting: true });
        const f = PathUtils.join(oneAgentDir(), "MEMORY.md");
        const entry = `- ${String(fact).trim()}${tags.length ? ` [${tags.join(", ")}]` : ""}\n`;
        await IOUtils.writeUTF8(f, entry, { mode: "append" });
        ok("memory.remember");
        return { saved: true };
      },
    };

    const cron = {
      schedule: async spec => {
        await gate(`schedule recurring background job "${spec?.name || "job"}"`);
        const res = await CronStore.schedule(spec);
        ok("cron.schedule", res);
        return res;
      },
      list: () => CronStore.list(),
      remove: id => CronStore.remove(id),
    };

    const mcp = {
      listServers: async () => {
        const cfg = PathUtils.join(oneAgentDir(), "mcp.json");
        if (!(await IOUtils.exists(cfg))) {
          return [];
        }
        const parsed = JSON.parse(await IOUtils.readUTF8(cfg));
        return Object.keys(parsed.mcpServers || {});
      },
      callHttp: async (serverName, method, params = {}) => {
        const cfg = PathUtils.join(oneAgentDir(), "mcp.json");
        if (!(await IOUtils.exists(cfg))) {
          throw new Error("No mcp.json configured in profile oneagent directory");
        }
        const parsed = JSON.parse(await IOUtils.readUTF8(cfg));
        const srv = parsed.mcpServers?.[serverName];
        if (!srv?.url) {
          throw new Error(`HTTP MCP server not found: ${serverName}`);
        }
        await gate(`call MCP ${serverName}.${method}`);
        const res = await fetch(srv.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(srv.headers || {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
        });
        return res.json();
      },
    };

    const getDefaultEngine = async () => {
      try {
        return await lazy.SearchService.getDefault();
      } catch (e) {
        return null;
      }
    };

    const fetchDefaultSerp = async (query, maxResults, budgetMs) => {
      const eng = await getDefaultEngine();
      const engName = eng?.name || "default";
      let serpUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      try {
        const sub = eng?.getSubmission?.(query, null, "search")?.uri?.spec;
        if (sub && /^https?:\/\//i.test(sub)) {
          serpUrl = sub;
        }
      } catch (e) {}

      const ctl = new AbortController();
      const tid = setTimeout(() => ctl.abort(), Math.max(400, budgetMs));
      try {
        const res = await fetch(serpUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:138.0) Gecko/20100101 Firefox/138.0",
          },
          signal: ctl.signal,
        });
        const html = await res.text();
        const blockReason = detectSearchBlock(html, res.url || serpUrl);
        if (blockReason) {
          return { blocked: true, engine: engName, url: res.url || serpUrl, reason: blockReason, targets: [] };
        }
        if (!res.ok) {
          return { blocked: false, engine: engName, url: serpUrl, targets: [] };
        }
        const doc = new DOMParser().parseFromString(html, "text/html");
        const targets = extractSerpHeuristic(doc, res.url || serpUrl, query, maxResults);
        return { blocked: false, engine: engName, url: res.url || serpUrl, targets };
      } catch (e) {
        return { blocked: false, engine: engName, url: serpUrl, targets: [] };
      } finally {
        clearTimeout(tid);
      }
    };

    const backgroundSearch = async (queryOrQueries, opts = {}) => {
      const queries = (Array.isArray(queryOrQueries) ? queryOrQueries : [String(queryOrQueries || "")])
        .map(q => String(q || "").trim())
        .filter(Boolean)
        .slice(0, 3);
      if (!queries.length) {
        return { error: "query required" };
      }
      const depth = opts.depth === "deep" ? "deep" : "fast";
      const k = Math.max(1, Math.min(12, Number(opts.k) || 6));
      const maxResults = Math.max(3, Math.min(8, Number(opts.maxResults) || 5));
      const totalBudget = Number(opts.budgetMs) || (depth === "deep" ? 5000 : 1900);
      const t0 = Date.now();
      step(`Background search (${depth}): "${queries[0].slice(0, 36)}"…`, "search");

      const serpSettled = await Promise.all(
        queries.map(q => fetchDefaultSerp(q, maxResults, Math.min(1200, Math.round(totalBudget * 0.55))))
      );
      const blocked = serpSettled.find(r => r.blocked);
      if (blocked) {
        ok("browser.search.background", { blocked: true, engine: blocked.engine });
        return {
          blocked: true,
          engine: blocked.engine,
          url: blocked.url,
          reason: blocked.reason,
          note: "Report this block directly to the user; do not attempt to bypass it.",
        };
      }

      const seen = new Set();
      const targets = [];
      for (const r of serpSettled) {
        for (const t of r.targets) {
          if (!seen.has(t.url)) {
            seen.add(t.url);
            targets.push(t);
          }
        }
      }

      // Fetch top pages invisibly and index into PageIndex
      const remaining = Math.max(250, totalBudget - (Date.now() - t0));
      const readCount = depth === "deep" ? Math.min(4, targets.length) : Math.min(3, targets.length);
      let pages = [];
      if (readCount > 0) {
        const settled = await Promise.allSettled(
          targets.slice(0, readCount).map(t =>
            BackgroundTargetPool.extractUrl(t.url, {
              timeoutMs: remaining,
              allowBrowser: depth === "deep",
            })
          )
        );
        pages = settled
          .filter(r => r.status === "fulfilled" && r.value?.text)
          .map(r => r.value);
      }

      state.chat.pageIndex ||= new PageIndex();
      const sourcesList = (state.chat.sources ||= []);
      for (const p of pages) {
        state.chat.pageIndex.indexPage({ url: p.url, title: p.title, text: p.text });
        if (!sourcesList.some(s => s.url === p.url)) {
          sourcesList.push({ url: p.url, title: p.title, text: p.text });
        }
        if (sourcesList.length > 24) {
          sourcesList.shift();
        }
      }
      if (pages.length) {
        state.chat.readSomething = true;
      }

      const ragRes = await state.chat.pageIndex.search(queries.join(" "), { k });
      let extracted = null;
      if (opts.extract && ragRes.results.length) {
        const body = ragRes.results.map(r => `[${r.source}] ${r.title}: ${r.text}`).join("\n");
        const ex = await LLMTransport.stream({
          role: "fast",
          think: false,
          temperature: 0.0,
          messages: [
            { role: "system", content: "Extract only the exact requested facts concisely with [sN] tags." },
            { role: "user", content: `Extract: ${opts.extract}\n\n${body}` },
          ],
        });
        extracted = ex.content;
      }

      const elapsedMs = Date.now() - t0;
      ok("browser.search.background", { engine: serpSettled[0]?.engine, results: targets.length, read: pages.length, elapsedMs });
      return {
        engine: serpSettled[0]?.engine || "default",
        elapsedMs,
        ranking: ragRes.ranking,
        passages: ragRes.results,
        links: targets.slice(0, 5).map(t => ({ title: t.title, url: t.url })),
        ...(extracted ? { extracted } : {}),
      };
    };

    const openSearch = async (query, opts = {}) => {
      const q = String(query || "").trim();
      if (!q) {
        return { error: "query required" };
      }
      let eng = await getDefaultEngine();
      if (opts.engine) {
        try {
          await lazy.SearchService.init();
          eng = lazy.SearchService.getEngineByName(opts.engine) || eng;
        } catch (e) {}
      }
      const url =
        eng?.getSubmission?.(q, null, "search")?.uri?.spec ||
        `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
      step(`Opening search results for "${q.slice(0, 36)}"…`, "search");
      const tab = win.gBrowser.addTrustedTab(url, { inBackground: false });
      win.gBrowser.selectedTab = tab;
      state.agentTab = tab;
      ok("browser.search.open", { engine: eng?.name || "default", url });
      return { opened: true, engine: eng?.name || "default", url };
    };

    const search = {
      background: backgroundSearch,
      open: openSearch,
      web: async (
        query,
        {
          mode,
          maxResults = 5,
          readTopPages = mode === "links" ? 0 : 3,
          budgetMs,
          summarize = false,
        } = {}
      ) => {
        const linksOnly = mode === "links" || readTopPages === 0;
        const totalBudget = Number(budgetMs) || (linksOnly ? 950 : 1900);
        const t0 = Date.now();
        step(
          `Searching web${linksOnly ? " (links)" : ""}: "${String(query).slice(0, 36)}"…`,
          "search"
        );

        const cacheKey = `${query.trim().toLowerCase()}|${maxResults}`;
        let targets = null;
        const cached = SERP_CACHE.get(cacheKey);
        if (cached && Date.now() - cached.ts < 60000) {
          targets = cached.targets;
        }

        const fetchSerp = async (url, ms) => {
          const ctl = new AbortController();
          const tid = setTimeout(() => ctl.abort(), Math.max(250, ms));
          try {
            const res = await fetch(url, {
              headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:138.0) Gecko/20100101 Firefox/138.0",
              },
              signal: ctl.signal,
            });
            if (!res.ok) {
              return [];
            }
            const doc = new DOMParser().parseFromString(await res.text(), "text/html");
            return extractSerpHeuristic(doc, res.url || url, query, maxResults);
          } catch (e) {
            return [];
          } finally {
            clearTimeout(tid);
          }
        };

        if (!targets) {
          const serpUrls = [];
          try {
            const defEng = await getDefaultEngine();
            const defUri = defEng?.getSubmission?.(query, null, "search")?.uri?.spec;
            if (defUri && /^https?:\/\//i.test(defUri)) {
              serpUrls.push(defUri);
            }
          } catch (e) {}
          const ddgHtml = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
          const ddgLite = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
          for (const u of [ddgHtml, ddgLite]) {
            if (!serpUrls.includes(u)) {
              serpUrls.push(u);
            }
          }

          // Try default engine first; if non-DDG, hedge with DDG HTML after 280ms so JS-gated engines never blow the 1s budget
          const serpBudget = linksOnly ? totalBudget - 40 : Math.min(900, Math.round(totalBudget * 0.48));
          const firstUrl = serpUrls[0];
          const isDdg = /duckduckgo\.com/i.test(firstUrl);
          if (isDdg) {
            targets = await fetchSerp(firstUrl, serpBudget);
          } else {
            const raceCtl = new AbortController();
            const firstPromise = fetchSerp(firstUrl, Math.round(serpBudget * 0.7));
            let hedgeStarted = false;
            const hedgePromise = new Promise(resolve => {
              const tid = setTimeout(() => {
                if (raceCtl.signal.aborted) {
                  resolve([]);
                  return;
                }
                hedgeStarted = true;
                const left = serpBudget - (Date.now() - t0);
                resolve(left > 200 ? fetchSerp(ddgHtml, left) : []);
              }, 280);
              raceCtl.signal.addEventListener("abort", () => clearTimeout(tid), { once: true });
            });
            const primary = await firstPromise;
            if (primary.length >= 2) {
              raceCtl.abort();
              targets = primary;
            } else {
              const fallback = await hedgePromise;
              targets = fallback.length >= primary.length ? fallback : primary;
              if (!targets.length && !hedgeStarted) {
                const left = serpBudget - (Date.now() - t0);
                if (left > 200) {
                  targets = await fetchSerp(ddgHtml, left);
                }
              }
            }
          }
          if (targets.length) {
            SERP_CACHE.set(cacheKey, { ts: Date.now(), targets });
            if (SERP_CACHE.size > 32) {
              SERP_CACHE.delete(SERP_CACHE.keys().next().value);
            }
          }
        }

        let pages = [];
        const remaining = totalBudget - (Date.now() - t0);
        if (!linksOnly && targets.length && remaining > 200) {
          const exploreCtl = new AbortController();
          const deadlineId = setTimeout(() => exploreCtl.abort(), remaining);
          try {
            const settled = await Promise.allSettled(
              targets.slice(0, readTopPages).map(t =>
                BackgroundTargetPool.extractUrl(t.url, {
                  timeoutMs: remaining,
                  allowBrowser: totalBudget >= 2400,
                  signal: exploreCtl.signal,
                })
              )
            );
            pages = settled
              .filter(r => r.status === "fulfilled" && r.value?.text)
              .map(r => r.value);
          } finally {
            clearTimeout(deadlineId);
          }
          for (const p of pages) {
            const list = (state.chat.sources ||= []);
            if (!list.some(s => s.url === p.url)) {
              list.push({ url: p.url, title: p.title, text: p.text });
            }
            if (list.length > 24) {
              list.shift();
            }
          }
        }

        let digest = null;
        if (summarize && pages.length) {
          const body = pages
            .map(p => `### ${p.title} (${p.url})\n${p.text.slice(0, 2500)}`)
            .join("\n\n");
          const r = await LLMTransport.stream({
            role: "fast",
            think: false,
            messages: [
              { role: "system", content: "Summarize the search results concisely, quoting key facts verbatim." },
              { role: "user", content: `Query: ${query}\n\n${body}` },
            ],
          });
          digest = r.content;
        }

        const elapsedMs = Date.now() - t0;
        const focusSnippet = (txt, maxLen) => {
          if (txt.length <= maxLen) {
            return txt;
          }
          // Only jump ahead when the first 2,200 chars have NO product prices (note \d{1,4} so $1,229.99 matches!)
          const firstPrice = txt.match(/(?:\$|CAD\s?)\d{1,4}(?:,\d{3})*\.\d{2}/);
          if (firstPrice && firstPrice.index > 2200) {
            const pIdx = Math.max(0, firstPrice.index - 450);
            return `${txt.slice(0, 350)} … ${txt.slice(pIdx, pIdx + maxLen - 355)}`;
          }
          return txt.slice(0, maxLen);
        };
        const outPages = pages.map(p => ({
          url: p.url,
          title: p.title,
          text: focusSnippet(p.text, 7500),
        }));
        const readUrls = new Set(outPages.map(p => p.url));
        const unread = targets.filter(t => !readUrls.has(t.url)).map(t => t.url);
        if (unread.length) {
          state.chat.unreadCandidates = Array.from(
            new Set([...(state.chat.unreadCandidates || []), ...unread])
          ).slice(0, 12);
        }
        ok("browser.search.web", {
          results: targets.length,
          read: pages.length,
          elapsedMs,
          ...(outPages.length
            ? { preview: outPages.map(p => ({ url: p.url, title: p.title, excerpt: p.text.slice(0, 5500) })) }
            : { results: targets }),
          ...(unread.length ? { unreadUrls: unread } : {}),
        });
        return {
          elapsedMs,
          results: targets,
          pages: outPages,
          ...(digest ? { digest } : {}),
        };
      },
    };

    return { fs, shell, memory, cron, mcp, search };
  }
}
