/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

export class OneAgentParent extends JSWindowActorParent {
  static _withTimeout(promise, ms, label) {
    let id;
    const timer = new Promise((_, reject) => {
      id = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), ms);
    });
    return Promise.race([promise, timer]).finally(() => clearTimeout(id));
  }

  /**
   * Collect all active WindowGlobalParents for a <browser> (top + subframes).
   */
  static _collectFrames(browser) {
    const root = browser?.browsingContext;
    if (!root) {
      return [];
    }
    const frames = [];
    const visit = bc => {
      if (bc?.currentWindowGlobal) {
        frames.push(bc.currentWindowGlobal);
      }
      for (const child of bc?.children || []) {
        visit(child);
      }
    };
    visit(root);
    return frames;
  }

  /**
   * Route a command to a <browser>'s top WindowGlobal or a specific subframe
   * when target uses `@f<idx>:...` syntax. Aggregates subframes on `observe`.
   */
  static async sendToBrowser(browser, cmd, args = {}, timeoutMs = 8000) {
    const frames = this._collectFrames(browser);
    if (!frames.length) {
      return { ok: false, error: "No active WindowGlobal for browser" };
    }

    if ((cmd === "observe" || cmd === "grep") && args.includeFrames !== false && frames.length > 1) {
      const topActor = frames[0].getActor("OneAgent");
      const topRes = await this._withTimeout(
        topActor.sendQuery("OneAgent:Command", { cmd, args }),
        timeoutMs,
        cmd
      ).catch(e => ({ ok: false, error: e.message }));
      if (!topRes?.ok) {
        return topRes;
      }
      if (cmd === "grep") {
        const allHits = [...(topRes.result.hits || [])];
        for (let i = 1; i < frames.length && allHits.length < (args.max || 10); i++) {
          try {
            const subActor = frames[i].getActor("OneAgent");
            const subRes = await this._withTimeout(
              subActor.sendQuery("OneAgent:Command", { cmd: "grep", args }),
              2000,
              "subframe-grep"
            );
            if (subRes?.ok && subRes.result?.hits?.length) {
              for (const h of subRes.result.hits) {
                allHits.push({ ...h, ...(h.ref ? { ref: `@f${i}:${h.ref.slice(1)}` } : {}) });
                if (allHits.length >= (args.max || 10)) {
                  break;
                }
              }
            }
          } catch (e) {}
        }
        topRes.result.hits = allHits;
        topRes.result.count = allHits.length;
        return topRes;
      }
      const allEls = [...(topRes.result.elements || [])];
      for (let i = 1; i < frames.length && allEls.length < 120; i++) {
        try {
          const subActor = frames[i].getActor("OneAgent");
          const subRes = await this._withTimeout(
            subActor.sendQuery("OneAgent:Command", { cmd: "observe", args: { ...args, brief: true } }),
            2000,
            "subframe-observe"
          );
          if (subRes?.ok && subRes.result?.elements?.length) {
            for (const el of subRes.result.elements) {
              allEls.push({ ...el, ref: `@f${i}:${el.ref.slice(1)}` });
              if (allEls.length >= 120) {
                break;
              }
            }
          }
        } catch (e) {}
      }
      topRes.result.elements = allEls;
      return topRes;
    }

    let frameIdx = Number.isInteger(args?.frame) ? args.frame : 0;
    let forwardedArgs = args;
    const rawTarget = typeof args?.target === "string" ? args.target.trim() : "";
    const fm = rawTarget.match(/^@f(\d+):(.+)$/);
    if (fm) {
      frameIdx = Number(fm[1]);
      forwardedArgs = { ...args, target: `@${fm[2].replace(/^@/, "")}` };
    } else if (typeof args?.from === "string") {
      const ff = args.from.trim().match(/^@f(\d+):(.+)$/);
      if (ff) {
        frameIdx = Number(ff[1]);
        const cleanTo = typeof args.to === "string"
          ? args.to.trim().replace(new RegExp(`^@f${ff[1]}:`), "@").replace(/^@@/, "@")
          : args.to;
        forwardedArgs = { ...args, from: `@${ff[2].replace(/^@/, "")}`, to: cleanTo };
      }
    }

    const wgp = frames[frameIdx] || frames[0];
    try {
      const actor = wgp.getActor("OneAgent");
      return await this._withTimeout(
        actor.sendQuery("OneAgent:Command", { cmd, args: forwardedArgs }),
        timeoutMs,
        cmd
      );
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }
}
