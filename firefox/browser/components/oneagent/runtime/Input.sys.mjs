/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Input API wrapper exposed inside the OneAgent sandbox.
 *
 * Design decision: after reviewing `remote/shared/webdriver/Actions.sys.mjs`,
 * it is tightly coupled to Remote Agent `State` and WebDriver BiDi dispatch
 * plumbing. The native trusted-input engine in `OneAgentInput.sys.mjs`
 * (Window.synthesizeMouseEvent + nsITextInputProcessor, running in
 * `OneAgentChild`) gives us trusted pointer/keyboard/wheel events, eased drag
 * gestures with a synthesized HTML5 DnD session, and hit-test actionability
 * checks without Remote Agent coupling.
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
        html5: opts.html5,
        ...(Number.isInteger(opts.frame) ? { frame: opts.frame } : {}),
      });
      log({ action: `page.drag(${JSON.stringify(from)}, ${JSON.stringify(to)})`, ok: Boolean(res.ok), error: res.error });
      return res.ok ? res.result : { error: res.error };
    };

    const resolvePtrArgs = (targetOrX, yOrOpts, opts = {}) => {
      if (typeof targetOrX === "string") {
        const o = typeof yOrOpts === "object" && yOrOpts !== null ? yOrOpts : opts;
        return { x: targetOrX, y: 0, opts: o || {} };
      }
      return { x: targetOrX, y: yOrOpts, opts: opts || {} };
    };

    const mouse = {
      move: async (targetOrX, yOrOpts) => {
        const { x, y } = resolvePtrArgs(targetOrX, yOrOpts);
        const res = await sendContent("mouse", { op: "move", x, y });
        return res.ok ? res.result : { error: res.error };
      },
      down: async (targetOrX, yOrOpts, button = "left") => {
        const { x, y, opts } = resolvePtrArgs(targetOrX, yOrOpts, typeof button === "string" ? { button } : button);
        const res = await sendContent("mouse", { op: "down", x, y, button: opts.button || "left" });
        return res.ok ? res.result : { error: res.error };
      },
      up: async (targetOrX, yOrOpts, button = "left") => {
        const { x, y, opts } = resolvePtrArgs(targetOrX, yOrOpts, typeof button === "string" ? { button } : button);
        const res = await sendContent("mouse", { op: "up", x, y, button: opts.button || "left" });
        return res.ok ? res.result : { error: res.error };
      },
      click: async (targetOrX, yOrOpts, opts = {}) => {
        const a = resolvePtrArgs(targetOrX, yOrOpts, opts);
        const res = await sendContent("mouse", { op: "click", x: a.x, y: a.y, button: a.opts.button || "left", double: Boolean(a.opts.double) });
        log({ action: `page.mouse.click(${a.x},${a.y})`, ok: Boolean(res.ok) });
        return res.ok ? res.result : { error: res.error };
      },
      wheel: async (deltaY = 300, opts = {}) => {
        const res = await sendContent("mouse", { op: "wheel", x: opts.x, y: opts.y, deltaY, deltaX: opts.deltaX || 0 });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const pointer = {
      down: async (targetOrX, yOrOpts, opts = {}) => {
        const a = resolvePtrArgs(targetOrX, yOrOpts, opts);
        const res = await sendContent("pointer", { op: "down", x: a.x, y: a.y, button: a.opts.button || "left", pressure: a.opts.pressure });
        return res.ok ? res.result : { error: res.error };
      },
      move: async (targetOrX, yOrOpts, opts = {}) => {
        const a = resolvePtrArgs(targetOrX, yOrOpts, opts);
        const res = await sendContent("pointer", { op: "move", x: a.x, y: a.y, steps: a.opts.steps, pressure: a.opts.pressure });
        return res.ok ? res.result : { error: res.error };
      },
      up: async (targetOrX, yOrOpts, opts = {}) => {
        const a = resolvePtrArgs(targetOrX, yOrOpts, opts);
        const res = await sendContent("pointer", { op: "up", x: a.x, y: a.y, button: a.opts.button || "left" });
        return res.ok ? res.result : { error: res.error };
      },
      click: async (targetOrX, yOrOpts, opts = {}) => {
        const a = resolvePtrArgs(targetOrX, yOrOpts, opts);
        const res = await sendContent("pointer", { op: "click", x: a.x, y: a.y, button: a.opts.button || "left", double: Boolean(a.opts.double), pressure: a.opts.pressure });
        return res.ok ? res.result : { error: res.error };
      },
      wheel: async (deltaY = 300, opts = {}) => {
        const res = await sendContent("pointer", { op: "wheel", x: opts.x, y: opts.y, deltaY, deltaX: opts.deltaX || 0 });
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
      press: async (chord, opts = {}) => {
        const res = await sendContent("pressChord", {
          chord: String(chord || "Enter"),
          holdMs: Number(opts?.holdMs) || 0,
          ...(Number.isInteger(opts?.frame) ? { frame: opts.frame } : {}),
        });
        log({ action: `page.keyboard.press(${JSON.stringify(chord)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      down: async (key, opts = {}) => {
        const res = await sendContent("keyState", {
          key: String(key),
          down: true,
          ...(Number.isInteger(opts?.frame) ? { frame: opts.frame } : {}),
        });
        log({ action: `page.keyboard.down(${JSON.stringify(key)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
      up: async (key, opts = {}) => {
        const res = await sendContent("keyState", {
          key: String(key),
          down: false,
          ...(Number.isInteger(opts?.frame) ? { frame: opts.frame } : {}),
        });
        log({ action: `page.keyboard.up(${JSON.stringify(key)})`, ok: Boolean(res.ok), error: res.error });
        return res.ok ? res.result : { error: res.error };
      },
    };

    const slider = async (target, value) => {
      const res = await sendContent("slider", { target, value });
      log({ action: `page.slider(${JSON.stringify(target)}, ${JSON.stringify(value)})`, ok: Boolean(res.ok), error: res.error });
      return res.ok ? res.result : { error: res.error };
    };

    return { drag, mouse, pointer, keyboard, slider };
  }
}
