/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout, setInterval, clearInterval } from "resource://gre/modules/Timer.sys.mjs";
import { PermissionGate } from "moz-src:///browser/components/oneagent/sdk/BrowserSDK.sys.mjs";
import { BackgroundTargetPool } from "moz-src:///browser/components/oneagent/runtime/BackgroundTargetPool.sys.mjs";
import { LLMTransport } from "moz-src:///browser/components/oneagent/core/LLMTransport.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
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

export class DomainsSystem {
  static create(ctx) {
    const { win, state, log, step, attachedFiles = [] } = ctx;
    const ok = (action, extra = {}) => log({ action, ok: true, ...extra });
    const gate = what => PermissionGate.confirm(win, what);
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

    const search = {
      web: async (query, { maxResults = 4, readTopPages = 3, summarize = false } = {}) => {
        step(`Searching web in background: "${String(query).slice(0, 40)}"…`, "search");
        const serpUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const serpRes = await fetch(serpUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
        const doc = new DOMParser().parseFromString(await serpRes.text(), "text/html");
        const targets = [];
        for (const a of doc.querySelectorAll("a.result__a, a.result__url")) {
          const href = a.getAttribute("href");
          if (href && /^https?:\/\//i.test(href) && !targets.some(t => t.url === href)) {
            targets.push({ title: a.textContent.trim() || href, url: href });
          }
          if (targets.length >= maxResults) {
            break;
          }
        }
        const pages = await Promise.all(
          targets.slice(0, readTopPages).map(t => BackgroundTargetPool.extractUrl(t.url))
        );
        for (const p of pages) {
          if (p.text) {
            const list = (state.chat.sources ||= []);
            list.push({ url: p.url, title: p.title, text: p.text });
            if (list.length > 8) {
              list.shift();
            }
          }
        }
        let digest = null;
        if (summarize && pages.some(p => p.text)) {
          const body = pages
            .filter(p => p.text)
            .map(p => `### ${p.title} (${p.url})\n${p.text.slice(0, 3000)}`)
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
        ok("browser.search.web", { results: targets.length, read: pages.filter(p => p.text).length });
        return {
          results: targets,
          pages: pages.map(p => ({ url: p.url, title: p.title, text: p.text.slice(0, 3500) })),
          ...(digest ? { digest } : {}),
        };
      },
    };

    return { fs, shell, memory, cron, mcp, search };
  }
}
