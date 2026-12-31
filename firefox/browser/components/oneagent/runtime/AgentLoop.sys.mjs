/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { LLMTransport } from "moz-src:///browser/components/oneagent/core/LLMTransport.sys.mjs";
import { Prompt } from "moz-src:///browser/components/oneagent/core/Prompt.sys.mjs";
import { TraceLogger } from "moz-src:///browser/components/oneagent/runtime/TraceLogger.sys.mjs";
import { capReturn } from "moz-src:///browser/components/oneagent/runtime/Sandbox.sys.mjs";

function formatWorkingMemory(userText, state, lastSummary) {
  const plan = state.chat.plan || [];
  const planLine = plan.length
    ? plan.map((x, i) => `${x.done ? "[x]" : "[ ]"}${i} ${x.text}`).join(" | ")
    : "(none)";
  const stObj = state.chat.$state || {};
  const keys = Object.keys(stObj);
  let statePreview = "(empty)";
  if (keys.length) {
    try {
      const describeVal = v => {
        if (Array.isArray(v)) {
          const sample = v[0] && typeof v[0] === "object" ? `{${Object.keys(v[0]).slice(0, 6).join(",")}}` : typeof v[0];
          return `Array(${v.length})[${sample}]`;
        }
        if (v && typeof v === "object") {
          return `{${Object.keys(v).slice(0, 6).join(",")}}`;
        }
        return JSON.stringify(v);
      };
      const raw = JSON.stringify(stObj);
      statePreview = raw.length <= 420
        ? `${raw} | types: ${keys.map(k => `${k}=${describeVal(stObj[k])}`).join(", ")}`
        : keys.map(k => `${k}=${describeVal(stObj[k])}`).join(", ");
    } catch (e) {
      statePreview = keys.join(", ");
    }
  }
  return [
    `TASK: ${userText}`,
    `PLAN: ${planLine}`,
    `STATE: ${statePreview}`,
    lastSummary ? `LAST: ${lastSummary}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function extractDigestFromValue(val) {
  if (!val || typeof val !== "object") {
    return typeof val === "string" ? val.replace(/\s+/g, " ").slice(0, 120) : "";
  }
  if (Array.isArray(val.rows) && val.rows.length) {
    return val.rows
      .slice(0, 3)
      .map(r => `${(r.title || r.text || "").slice(0, 38)}${r.rawPrice ? `=${r.rawPrice}` : r.price ? `=${r.price}` : ""}`)
      .join(" ; ");
  }
  if (Array.isArray(val.hits) && val.hits.length) {
    return val.hits
      .slice(0, 2)
      .map(h => `${h.price ? `[${h.price}] ` : ""}${(h.text || "").slice(0, 55)}`)
      .join(" ; ");
  }
  if (Array.isArray(val.results) && val.results.length) {
    return val.results
      .slice(0, 2)
      .map(r => `${(r.title || "").slice(0, 24)}: ${(r.text || "").slice(0, 50)}`)
      .join(" ; ");
  }
  const textBody = val.view || val.lead || val.viewportText || val.text || "";
  if (typeof textBody === "string" && textBody) {
    const prices = Array.from(textBody.matchAll(/(?:CA\$|C\$|US\$|CAD|USD|€|£|\$)\s*\d{1,3}(?:,\d{3})*(?:\.\d{2})?/g))
      .slice(0, 3)
      .map(m => m[0].trim());
    const head = textBody.replace(/\s+/g, " ").slice(0, 90);
    return prices.length ? `${head} [prices: ${prices.join(", ")}]` : head;
  }
  return "";
}

function summarizeRound(round, code, execResult) {
  const firstAction = execResult.actions?.[0]?.action || code.replace(/\s+/g, " ").slice(0, 50);
  const status = execResult.ok ? "ok" : `err:${(execResult.error || "").slice(0, 60)}`;
  const url = execResult.returnValue?.url || execResult.activeTab?.url || execResult.effect?.urlChanged || "";
  let hostTag = "";
  try {
    hostTag = url ? ` [${new URL(url).hostname.replace(/^www\./, "")}]` : "";
  } catch (e) {}
  const digest = execResult.ok ? extractDigestFromValue(execResult.returnValue) : "";
  const digestPart = digest ? ` :: ${digest.slice(0, 170)}` : "";
  return `R${round}${hostTag}: ${firstAction} -> ${status}${digestPart}`;
}

/** Collapse old <obs> blocks into one-line summaries with preserved findings, keeping last 3 verbatim. */
function compactObservations(msgs, startIdx, summaries) {
  const obsIndices = [];
  for (let i = startIdx ?? 0; i < msgs.length; i++) {
    if (msgs[i].role === "user" && /^<(?:obs|untrusted_observation)>/.test(msgs[i].content)) {
      obsIndices.push(i);
    }
  }
  for (const i of obsIndices.slice(0, -1)) {
    delete msgs[i].images;
  }
  const older = obsIndices.slice(0, -3);
  older.forEach((msgIdx, k) => {
    const sum = summaries[k] || "previous step completed";
    msgs[msgIdx].content = `<obs summary="true">${sum}</obs>`;
  });
}

/**
 * Orchestrates the OneAgent round loop with:
 * - concise `<run>...</run>` protocol + stop sequence `</run>`
 * - short thinking only on round 1 and replans after failure
 * - host-owned working memory & 1-line collapsed history
 * - generic finish gate (no site/product-specific hardcoding)
 * - JSONL trace logging
 */
export class AgentLoop {
  static async run({ win, state, turn, promptText, chipContext, host, abortController }) {
    const thinkStart = Date.now();
    const maxRounds = Services.prefs.getIntPref("browser.oneagent.runtime.maxRounds", 25);
    const planThinkBudget = Services.prefs.getIntPref("browser.oneagent.llm.planThinkBudgetChars", 600);
    const maxReturnChars = Services.prefs.getIntPref("browser.oneagent.runtime.maxReturnChars", 2000);
    const roundSummaries = [];
    let lastSummary = "";
    let forceReplan = false;
    let lastFailSig = "";
    let failCount = 0;
    let consecutiveErrors = 0;
    const recentSigs = [];
    let finishNudged = false;
    let speculativePromise = null;

    const taskInfo = Prompt.classifyTask(promptText);
    const speculativeOn = Services.prefs.getBoolPref("browser.oneagent.search.speculative", true);
    if (speculativeOn && taskInfo.isFactual && host.startSpeculativeSearch) {
      speculativePromise = host.startSpeculativeSearch(win, promptText).catch(() => null);
    }

    const initialSnapshot = await host.collectContext(win);
    state.chat.turnStartIdx = state.chat.messages.length;
    state.chat.messages.push({
      role: "user",
      content: `${promptText}${chipContext}\n<obs>\n${JSON.stringify({
        activeTab: {
          url: initialSnapshot.activeTab?.url,
          title: initialSnapshot.activeTab?.title,
          ...(initialSnapshot.activeTab?.scrollMax > 0
            ? { scrollY: initialSnapshot.activeTab.scrollY || 0, scrollMax: initialSnapshot.activeTab.scrollMax }
            : {}),
          ...(initialSnapshot.activeTab?.textExcerpt
            ? { text: initialSnapshot.activeTab.textExcerpt.slice(0, 320) }
            : {}),
          ...(initialSnapshot.activeTab?.elements?.length
            ? { elements: initialSnapshot.activeTab.elements.slice(0, 12) }
            : {}),
        },
        ...(initialSnapshot.lastAgentTab ? { lastAgentTab: initialSnapshot.lastAgentTab } : {}),
        tabCount: initialSnapshot.tabs?.length || 0,
      })}\n</obs>`,
    });
    state.chat.lastObsKey = host.obsKey(initialSnapshot);
    const staticSystem = Prompt.buildSystem(LLMTransport.plannerModel, promptText);
    const traceRounds = [];
    let nudgedDraft = "";
    let unchangedMutations = 0;

    for (let round = 1; round <= maxRounds && !abortController.signal.aborted; round++) {
      const forceFinal = round === maxRounds;
      const shouldThink = (round === 1 || forceReplan) && !forceFinal;
      forceReplan = false;

      const hasPriorState = Object.keys(state.chat.$state || {}).length > 0 || (state.chat.plan || []).length > 0;
      const wmHeader = round > 1 || hasPriorState ? `\n[WORKING MEMORY]\n${formatWorkingMemory(promptText, state, lastSummary)}\n` : "";
      const reqMessages = [
        { role: "system", content: staticSystem + wmHeader },
        ...state.chat.messages,
      ];
      if (forceFinal) {
        reqMessages.push({
          role: "user",
          content: "Round limit reached. Write the final concise Markdown answer now (no <run> block).",
        });
      }

      const prevThinking = turn.thinkingText;
      const onDelta = ({ thinking, content }) => {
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

        const openRun = cleaned.search(/<run\b|```(?:browser|js|javascript)/i);
        const partial = /<[a-z]{0,3}$|`{1,3}[a-z]*$/i.test(cleaned);
        if (openRun !== -1) {
          const pre = cleaned.slice(0, openRun).trim();
          if (pre && !turn.thinkingText.includes(pre)) {
            turn.thinkingText = [turn.thinkingText, pre].filter(Boolean).join("\n\n");
          }
          turn.browserUsed = true;
          turn.browserRunning = true;
          turn.finalText = "";
          turn.statusText = Prompt.extractStepLine(pre) || "Browsing…";
        } else if (!turn.browserRunning && !partial) {
          const liveDisplay = cleaned
            .replace(/```citations[\s\S]*$/i, "")
            .replace(/`{1,3}cit[a-z]*$/i, "")
            .replace(/\[\[\/?c\d+\]\]/g, "")
            .replace(/\[{1,2}\/?c?\d*$/g, "")
            .replace(/\\\$/g, "$")
            .trim();
          turn.finalText = liveDisplay;
          turn.statusText = liveDisplay ? "Responding…" : "Thinking…";
        }
        host.syncTurnUI(win, turn);
      };
      const onStatus = t => {
        turn.statusText = t;
        host.syncTurnUI(win, turn);
      };

      const roundT0 = Date.now();
      let streamRes;
      try {
        streamRes = await LLMTransport.stream({
          messages: reqMessages,
          signal: abortController.signal,
          role: shouldThink ? "planner" : "actor",
          think: shouldThink,
          thinkBudgetChars: shouldThink ? planThinkBudget : 0,
          temperature: forceFinal ? 0.2 : 0.1,
          stop: forceFinal ? undefined : ["</run>"],
          onDelta,
          onStatus,
        });
      } catch (err) {
        if (!/expected 'call:' prefix|tool.?call/i.test(err?.message || "")) {
          throw err;
        }
        onStatus("Retrying in <run> format…");
        streamRes = await LLMTransport.stream({
          messages: [
            ...reqMessages,
            { role: "user", content: "Output plain JS inside <run>...</run> (not a JSON/function call)." },
          ],
          signal: abortController.signal,
          role: "actor",
          think: false,
          temperature: 0.1,
          stop: ["</run>"],
          onDelta,
          onStatus,
        });
      }

      let rawContent = streamRes.content || "";
      if (rawContent.includes("<run") && !rawContent.includes("</run>")) {
        rawContent += "\n</run>";
      }
      let cleanedContent = rawContent.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();

      if (!cleanedContent) {
        const excerpt = (streamRes.thinking || "").slice(-800);
        onStatus("Recovering from empty response…");
        streamRes = await LLMTransport.stream({
          messages: [
            ...reqMessages,
            {
              role: "user",
              content: `No output emitted.${excerpt ? ` Note: ${excerpt}` : ""}\nEmit <run>...</run> or final Markdown answer now.`,
            },
          ],
          signal: abortController.signal,
          role: "actor",
          think: false,
          temperature: 0.1,
          stop: forceFinal ? undefined : ["</run>"],
          onDelta,
          onStatus,
        });
        rawContent = streamRes.content || "";
        if (rawContent.includes("<run") && !rawContent.includes("</run>")) {
          rawContent += "\n</run>";
        }
        cleanedContent = rawContent.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
      }

      const actionBlock = forceFinal ? null : Prompt.extractActionBlock(cleanedContent, true);
      turn.rawRounds.push({
        round,
        forceFinal,
        content: rawContent,
        doneReason: streamRes.doneReason,
        browserBlock: actionBlock?.code || null,
      });

      if (!actionBlock) {
        if (!cleanedContent) {
          throw new Error("Model returned an empty response after reasoning.");
        }
        // Single generic finish gate: pending plan steps OR factual question with zero sources read.
        const pending = (state.chat.plan || []).filter(st => !st.done);
        const noSource = taskInfo.isFactual && !(state.chat.sources || []).length && !state.chat.readSomething;
        if (!finishNudged && !forceFinal && ((pending.length >= 2 || (pending.length && cleanedContent.length < 100)) || noSource)) {
          finishNudged = true;
          nudgedDraft = cleanedContent;
          const reason = pending.length
            ? `Pending plan steps remain: ${JSON.stringify(pending.map(st => st.text))}. Execute them or explain the blocker. If you already finished, include the complete standalone answer in your reply.`
            : "Verify claims by reading a source or running browser.search.background(query) before answering.";
          state.chat.messages.push({ role: "assistant", content: cleanedContent });
          state.chat.messages.push({ role: "user", content: reason });
          turn.browserRunning = false;
          continue;
        }
        const effectiveContent =
          finishNudged &&
          nudgedDraft &&
          nudgedDraft.length > cleanedContent.length &&
          (cleanedContent.length < 120 ||
            (cleanedContent.length < 220 &&
              /\b(previous turn|plan execution complete|already (executed|presented|completed))\b/i.test(cleanedContent)))
            ? nudgedDraft
            : cleanedContent;
        const stripRe = /<run[^>]*>[\s\S]*?(?:<\/run>|$)|```(?:browser|js|javascript)[^\n]*\n[\s\S]*?(?:```|$)/gi;
        turn.thinkingDone = true;
        turn.browserRunning = false;
        turn.finalText = host.resolveCitations(
          effectiveContent.replace(stripRe, "").trim() || effectiveContent,
          state.chat.sources,
          turn.userText
        );
        turn.conciseText = host.makeConcise(turn.finalText);
        await host.syncHighlights(win, turn);
        traceRounds.push({ round, final: true, ms: Date.now() - roundT0 });
        break;
      }

      // Loop detector: repeated identical OR alternating (A<->B) blocks in last 6 rounds
      const sig = actionBlock.code.replace(/\s+/g, " ");
      recentSigs.push(sig);
      if (recentSigs.length > 6) {
        recentSigs.shift();
      }
      state.chat.sigs = [...(state.chat.sigs || []).slice(-2), sig];
      const exactStuck = state.chat.sigs.length === 3 && state.chat.sigs.every(x => x === sig);
      const repeatsInWindow = recentSigs.filter(x => x === sig).length;
      const stuck = exactStuck || repeatsInWindow >= 3;

      turn.browserUsed = true;
      turn.browserRunning = true;
      turn.finalText = "";
      const stepRecord = { input: actionBlock.code, output: "Executing in browser…" };
      turn.browserSteps.push(stepRecord);
      const stepLabel = Prompt.extractStepLine(cleanedContent);
      turn.statusText = stepLabel ? `Browser: ${stepLabel}` : "Browser: executing actions…";
      host.syncTurnUI(win, turn);

      // Ensure speculative prefetch settled if code calls search
      if (speculativePromise && /search\.(?:background|web)/.test(actionBlock.code)) {
        await Promise.race([speculativePromise, new Promise(r => win.setTimeout(r, 400))]);
      }

      const execResult = await host.executeScript(
        win,
        actionBlock.code,
        stepInfo => {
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
          host.syncTurnUI(win, turn);
        },
        abortController.signal
      );

      // Surface swallowed sub-action failures (e.g. page.click/type returning {error})
      const actionErrors = (execResult.actions || []).filter(a => a && a.ok === false);
      const roundFailed = !execResult.ok || actionErrors.length > 0;
      if (execResult.unchanged && /\b(click|type|drag|mouse|pointer|scroll|pressKey)\b/.test(actionBlock.code)) {
        unchangedMutations++;
      } else {
        unchangedMutations = 0;
      }

      // Detect repeated or alternating failures -> trigger replan with think next round
      if (roundFailed) {
        consecutiveErrors++;
        if (lastFailSig === sig) {
          failCount++;
        } else {
          lastFailSig = sig;
          failCount = 1;
        }
        if (failCount >= 2 || consecutiveErrors >= 2 || repeatsInWindow >= 2) {
          forceReplan = true;
        }
      } else {
        consecutiveErrors = 0;
        lastFailSig = "";
        failCount = 0;
      }

      const cappedReturn = capReturn(execResult.returnValue, maxReturnChars);
      const obsPayload = {
        ok: execResult.ok,
        ...(execResult.error ? { error: execResult.error } : {}),
        ...(actionErrors.length ? { actionErrors } : {}),
        ...(execResult.ok ? { value: cappedReturn } : {}),
        ...(execResult.effect ? { effect: execResult.effect } : {}),
        ...(execResult.plan ? { plan: execResult.plan } : {}),
        ...(execResult.unchanged
          ? { unchanged: true }
          : execResult.activeTab
            ? {
                activeTab: {
                  url: execResult.activeTab.url,
                  title: execResult.activeTab.title,
                  ...(execResult.activeTab.elements?.length
                    ? { elements: execResult.activeTab.elements.slice(0, 12) }
                    : {}),
                },
              }
            : {}),
      };

      const summary = summarizeRound(round, actionBlock.code, execResult);
      roundSummaries.push(summary);
      lastSummary = summary;
      traceRounds.push({ round, code: actionBlock.code, ok: execResult.ok, effect: execResult.effect, actionErrors: actionErrors.length || undefined, ms: Date.now() - roundT0 });

      stepRecord.output = JSON.stringify(obsPayload, null, 2);
      turn.browserRunning = false;
      turn.browserProgress = 100;
      turn.statusText = "Synthesizing response…";
      host.syncTurnUI(win, turn);

      state.chat.messages.push({
        role: "assistant",
        content: `<run>\n${actionBlock.code}\n</run>`,
      });
      const imgs = (state.chat.pendingImages || []).splice(0);
      const imgNote = imgs.length
        ? "\nVisual screenshot attached: inspect the actual image carefully to verify visual requirements (do not rely on text alone or guess appearance)."
        : "";
      const warn = stuck
        ? "\nWARNING: Repeated or oscillating code detected; stop retrying it, use page.snapshot()/page.screenshot(), or report the blocker."
        : unchangedMutations >= 2
          ? "\nWARNING: Consecutive DOM/input actions produced no observable state change; inspect the page with page.snapshot() or page.screenshot(), or try a different approach."
          : consecutiveErrors >= 4
            ? "\nWARNING: 4 consecutive failing rounds. Check valid API methods (page.snapshot, page.grep, page.products, page.query, page.text, page.click, page.type, page.screenshot) or explain the blocker."
            : failCount >= 2 || consecutiveErrors >= 2
              ? "\nWARNING: Recent actions failed; rethink strategy using the exact error message."
              : "";
      state.chat.messages.push({
        role: "user",
        ...(imgs.length ? { images: imgs } : {}),
        content: `<obs>\n${JSON.stringify(obsPayload)}\n</obs>\nContinue with <run>...</run> or write the final Markdown reply.${imgNote}${warn}`,
      });
      compactObservations(state.chat.messages, state.chat.turnStartIdx, roundSummaries);
      if (stuck) {
        state.chat.sigs = [];
        forceReplan = true;
      }
    }

    await TraceLogger.writeTrace({
      prompt: promptText,
      model: LLMTransport.plannerModel,
      rounds: traceRounds,
      finalLen: (turn.finalText || "").length,
      totalMs: Date.now() - thinkStart,
    });
  }
}
