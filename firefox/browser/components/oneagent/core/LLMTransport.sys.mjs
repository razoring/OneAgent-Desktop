/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  setTimeout,
  clearTimeout,
} from "resource://gre/modules/Timer.sys.mjs";

const P = "browser.oneagent.llm.";
const pref = {
  s: (k, d) => Services.prefs.getStringPref(P + k, d),
  i: (k, d) => Services.prefs.getIntPref(P + k, d),
  b: (k, d) => Services.prefs.getBoolPref(P + k, d),
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

function isRetryable(err) {
  if (err?.retryable) {
    return true;
  }
  const t = `${err?.name ?? ""} ${err?.message ?? ""}`;
  return /NS_ERROR_(NET|CONNECTION|PROXY)|NetworkError|Failed to fetch|connection (refused|reset)|stalled|premature/i.test(
    t
  );
}

export class LLMTransport {
  /** Resolve model for a role ("planner" | "actor" | "fast"). */
  static resolveModel(role = "planner") {
    const planner = pref.s("plannerModel", "gemma4:e4b") || "gemma4:e4b";
    if (role === "fast") {
      return pref.s("fastModel", "").trim() || planner;
    }
    if (role === "actor") {
      return pref.s("actorModel", "").trim() || planner;
    }
    return planner;
  }

  static get plannerModel() {
    return this.resolveModel("planner");
  }

  static _url(provider, endpoint) {
    const base = endpoint.replace(/\/+$/, "");
    if (provider === "openai") {
      if (/\/chat\/completions$/.test(base)) {
        return base;
      }
      return /\/v1$/.test(base)
        ? `${base}/chat/completions`
        : `${base}/v1/chat/completions`;
    }
    return /\/api\/chat$/.test(base) ? base : `${base}/api/chat`;
  }

  /** Fire-and-forget model preload (Ollama only). */
  static async warmup() {
    if (pref.s("provider", "ollama") !== "ollama") {
      return;
    }
    const base = pref.s("endpoint", "http://127.0.0.1:11434").replace(/\/+$/, "").replace(/\/api\/chat$/, "");
    try {
      await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.plannerModel,
          prompt: "",
          stream: false,
          keep_alive: pref.s("keepAlive", "30m"),
        }),
      });
    } catch (e) {}
  }

  /**
   * Stream one completion with retry/backoff.
   * @returns {{thinking:string, content:string, doneReason:string, status:string}}
   *  status: "OK" | "THINK_BUDGET_EXCEEDED"
   */
  static async stream({
    messages,
    signal,
    role = "planner",
    think,
    thinkBudgetChars,
    temperature,
    onDelta,
    onStatus,
    stop,
  }) {
    const maxRetries = pref.i("maxRetries", 3);
    const delays = [600, 1800, 4500];
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      try {
        return await this._once({ messages, signal, role, think, thinkBudgetChars, temperature, onDelta, stop });
      } catch (err) {
        lastErr = err;
        if (signal?.aborted || err?.name === "AbortError" && !err.retryable) {
          throw err;
        }
        if (attempt >= maxRetries || !isRetryable(err)) {
          throw err;
        }
        onStatus?.(`Reconnecting to LLM (attempt ${attempt + 1}/${maxRetries})…`);
        await sleep((delays[attempt] ?? 4500) * (0.85 + Math.random() * 0.3));
      }
    }
    throw lastErr;
  }

  static async _once({ messages, signal, role, think, thinkBudgetChars, temperature, onDelta, stop }) {
    const provider = pref.s("provider", "ollama");
    const url = this._url(provider, pref.s("endpoint", "http://127.0.0.1:11434"));
    const model = this.resolveModel(role);
    const useThink =
      think ?? (role === "planner" && pref.b("thinkEnabled", true));
    const budget =
      typeof thinkBudgetChars === "number"
        ? thinkBudgetChars
        : pref.i("thinkBudgetChars", 3500);
    const temp = typeof temperature === "number" ? temperature : 0.2;
    const maxPredict = pref.i("maxPredict", 2048);

    if (provider === "openai") {
      messages = messages.map(m =>
        m.images?.length
          ? {
              role: m.role,
              content: [
                { type: "text", text: m.content },
                ...m.images.map(b => ({
                  type: "image_url",
                  image_url: { url: `data:image/jpeg;base64,${b}` },
                })),
              ],
            }
          : m
      );
    }
    const headers = { "Content-Type": "application/json" };
    const apiKey = pref.s("apiKey", "");
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const body =
      provider === "openai"
        ? { model, messages, stream: true, max_tokens: maxPredict, temperature: temp, ...(stop ? { stop } : {}) }
        : {
            model,
            messages,
            stream: true,
            think: useThink,
            keep_alive: pref.s("keepAlive", "30m"),
            options: {
              num_ctx: pref.i("numCtx", 16384),
              num_predict: maxPredict,
              temperature: temp,
              ...(stop ? { stop } : {}),
            },
          };

    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let timeoutReason = "";
    let timer = null;
    const arm = (ms, reason) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timeoutReason = reason;
        ctl.abort();
      }, ms);
    };
    // Phase 1: connect + model load + prefill, until first token.
    arm(pref.i("prefillTimeoutMs", 120000), `Timed out waiting for first token (${model})`);

    const wrapErr = err => {
      if (timeoutReason) {
        const e = new Error(timeoutReason);
        e.retryable = true;
        return e;
      }
      return err;
    };

    try {
      let res;
      try {
        res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: ctl.signal,
        });
      } catch (err) {
        throw wrapErr(err);
      }
      if (!res.ok) {
        const e = new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        e.retryable = [408, 409, 429, 500, 502, 503, 504].includes(res.status);
        throw e;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let thinking = "";
      let content = "";
      let doneReason = "";
      let sawDone = false;
      let gotToken = false;

      const handle = line => {
        line = line.trim();
        if (!line) {
          return;
        }
        let j;
        if (provider === "openai") {
          if (!line.startsWith("data:")) {
            return;
          }
          const d = line.slice(5).trim();
          if (d === "[DONE]") {
            sawDone = true;
            return;
          }
          try {
            j = JSON.parse(d);
          } catch (e) {
            return;
          }
          const ch = j.choices?.[0];
          thinking += ch?.delta?.reasoning_content || ch?.delta?.reasoning || "";
          content += ch?.delta?.content || "";
          if (ch?.finish_reason) {
            sawDone = true;
            doneReason = ch.finish_reason === "length" ? "length" : "stop";
          }
        } else {
          try {
            j = JSON.parse(line);
          } catch (e) {
            return;
          }
          if (j.error) {
            throw new Error(j.error);
          }
          thinking += j.message?.thinking || "";
          content += j.message?.content || "";
          if (j.done) {
            sawDone = true;
            doneReason = j.done_reason || "stop";
          }
        }
        if (!gotToken && (thinking || content)) {
          gotToken = true;
        }
      };

      try {
        while (true) {
          if (gotToken) {
            arm(pref.i("idleChunkTimeoutMs", 30000), `LLM stream stalled (${model})`);
          }
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() || "";
          for (const l of lines) {
            handle(l);
          }
          onDelta?.({ thinking, content });
          if (budget && thinking.length > budget && !content.trim()) {
            try {
              await reader.cancel();
            } catch (e) {}
            return { thinking, content, doneReason: "think_budget", status: "THINK_BUDGET_EXCEEDED" };
          }
        }
        if (buf.trim()) {
          handle(buf);
        }
      } catch (err) {
        throw wrapErr(err);
      }
      if (!sawDone && !signal?.aborted) {
        const e = new Error("LLM stream ended prematurely");
        e.retryable = true;
        throw e;
      }
      onDelta?.({ thinking, content });
      return { thinking, content, doneReason, status: "OK" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
