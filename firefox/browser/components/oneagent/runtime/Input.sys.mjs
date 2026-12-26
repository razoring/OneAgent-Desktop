/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Input API wrapper exposed inside the OneAgent sandbox.
 *
 * Design decision: after reviewing `remote/shared/webdriver/Actions.sys.mjs`,
 * it is tightly coupled to Remote Agent `State` and WebDriver BiDi dispatch
 * plumbing. Using a lean `windowUtils` command bridge in `OneAgentChild` gives
 * us trusted pointer/keyboard/wheel events, eased drag gestures with HTML5 DnD
 * fallback, and hit-test actionability checks without Remote Agent coupling.
 */
export class Input {
  static createPageInput({ sendContent, log, reportStep, resolveSecret }) {
    const drag = async (from, to, opts = {}) => {
      reportStep(opts.brief || `Dragging ${String(from)} to ${String(to)}…`, "drag");
      const res = await sendContent("drag", {
        from,
        to,
        steps: Number(opts.steps) || 12,
        holdMs: Number(opts.holdMs) || 80,
      });
      log({ action: `page.drag(${JSON.stringify(from)}, ${JSON.stringify(to)})`, ok: Boolean(res.ok), error: res.error });
      return res.ok ? res.result : { error: res.error };
    };

    const mouse = {
      move: async (x, y) => {
        const res = await sendContent("mouse", { op: "move", x, y });
        return res.ok ? res.result : { error: res.error };
      },
      down: async (x, y, button = "left") => {
        const res = await sendContent("mouse", { op: "down", x, y, button });
        return res.ok ? res.result : { error: res.error };
      },
      up: async (x, y, button = "left") => {
        const res = await sendContent("mouse", { op: "up", x, y, button });
        return res.ok ? res.result : { error: res.error };
      },
      click: async (x, y, opts = {}) => {
        const res = await sendContent("mouse", { op: "click", x, y, button: opts.button || "left", double: Boolean(opts.double) });
        log({ action: `page.mouse.click(${x},${y})`, ok: Boolean(res.ok) });
        return res.ok ? res.result : { error: res.error };
      },
      wheel: async (deltaY = 300, opts = {}) => {
        const res = await sendContent("mouse", { op: "wheel", x: opts.x, y: opts.y, deltaY, deltaX: opts.deltaX || 0 });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const keyboard = {
      type: async (text, opts = {}) => {
        const resolved = resolveSecret ? await resolveSecret(String(text ?? "")) : String(text ?? "");
        const res = await sendContent("typeChars", {
          text: resolved,
          delayMs: Number(opts.delayMs) || 12,
          submit: Boolean(opts.submit),
        });
        log({ action: "page.keyboard.type", ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      press: async chord => {
        const res = await sendContent("pressChord", { chord: String(chord || "Enter") });
        log({ action: `page.keyboard.press(${JSON.stringify(chord)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const slider = async (target, value) => {
      const res = await sendContent("slider", { target, value });
      log({ action: `page.slider(${JSON.stringify(target)}, ${JSON.stringify(value)})`, ok: Boolean(res.ok), error: res.error });
      return res.ok ? res.result : { error: res.error };
    };

    return { drag, mouse, keyboard, slider };
  }
}
