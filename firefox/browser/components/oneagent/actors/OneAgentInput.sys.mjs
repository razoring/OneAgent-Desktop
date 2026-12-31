/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Native trusted-input engine for OneAgent, running in the content process.
 *
 * Pointer/wheel events use Window.synthesizeMouseEvent with
 * isDOMEventSynthesized=false so widgets see them as real user input
 * (mReason=eReal, mIsSynthesizedForTests=false) while every DOM event is
 * still isTrusted=true. Pointer events are derived automatically by the
 * press shell because convertToPointer defaults to true.
 *
 * Keyboard input uses nsITextInputProcessor via beginInputTransactionForTests,
 * giving trusted keydown/keypress/keyup with real edit-command resolution in
 * the content process (where DOM KeyboardEvents have no widget attached).
 *
 * HTML5 DnD uses the EventUtils recipe: test-flagged mouse events trigger a
 * genuine trusted dragstart and a synthesized drag session (never entering
 * the native modal DoDragDrop loop), then dragenter/dragover/drop carry the
 * session's DataTransfer clones and endDragSession fires a trusted dragend.
 */

import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const NAMED_KEYCODES = {
  Shift: 16, Control: 17, Alt: 18, Meta: 91, AltGraph: 225,
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Insert: 45,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  CapsLock: 20, NumLock: 144, ScrollLock: 145, Pause: 19, PrintScreen: 44,
  ContextMenu: 93, Help: 47, Select: 41, Execute: 43,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119,
  F9: 120, F10: 121, F11: 122, F12: 123, F13: 124, F14: 125, F15: 126,
  F16: 127, F17: 128, F18: 129, F19: 130, F20: 131, F21: 132, F22: 133,
  F23: 134, F24: 135,
};

const MOD_NAMES = {
  ctrl: "Control", control: "Control", alt: "Alt", option: "Alt",
  shift: "Shift", meta: "Meta", cmd: "Meta", command: "Meta", win: "Meta",
};

const SHIFTED_CHARS = /[A-Z~!@#$%^&*()_+{}|:"<>?]/;

const BUTTON_INDEX = { left: 0, middle: 1, right: 2 };
const BUTTON_FLAG = [1, 4, 2];

const TIP_CACHE = new WeakMap();

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function ease(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

export class NativeInput {
  constructor(win) {
    this.win = win;
    this._x = Math.round((win.innerWidth || 400) / 2);
    this._y = Math.round((win.innerHeight || 300) / 2);
    this._buttons = 0;
    this._humanize = Services.prefs.getBoolPref(
      "browser.oneagent.input.humanize",
      true
    );
    this._arcSign = Math.random() < 0.5 ? 1 : -1;
  }

  _sleep(ms) {
    if (!ms) {
      return Promise.resolve();
    }
    return new Promise(r => setTimeout(r, ms));
  }

  _mods(o = {}) {
    let mask = 0;
    if (o.ctrl) {
      mask |= Ci.nsIDOMWindowUtils.MODIFIER_CONTROL;
    }
    if (o.alt) {
      mask |= Ci.nsIDOMWindowUtils.MODIFIER_ALT;
    }
    if (o.shift) {
      mask |= Ci.nsIDOMWindowUtils.MODIFIER_SHIFT;
    }
    if (o.meta) {
      mask |= Ci.nsIDOMWindowUtils.MODIFIER_META;
    }
    return mask;
  }

  _clamp(x, y) {
    const w = this.win.innerWidth || 1280;
    const h = this.win.innerHeight || 800;
    return [
      Math.round(Math.max(1, Math.min(w - 1, x))),
      Math.round(Math.max(1, Math.min(h - 1, y))),
    ];
  }

  _event(type, x, y, o = {}) {
    [x, y] = this._clamp(x, y);
    const button = BUTTON_INDEX[o.button] ?? (Number.isInteger(o.button) ? o.button : 0);
    const data = {
      identifier: 0,
      button,
      modifiers: this._mods(o),
      inputSource: o.inputSource ?? 1,
    };
    if (o.buttons !== undefined) {
      data.buttons = o.buttons;
    }
    if (o.clickCount !== undefined) {
      data.clickCount = o.clickCount;
    }
    if (o.pressure !== undefined) {
      data.pressure = o.pressure;
    }
    if (o.movementX !== undefined) {
      data.movementX = o.movementX;
      data.movementY = o.movementY || 0;
    }
    const opts = {
      isAsyncEnabled: false,
      toWindow: false,
      isDOMEventSynthesized: o.forTests !== undefined ? Boolean(o.forTests) : true,
      isWidgetEventSynthesized: false,
    };
    const consumed = this.win.synthesizeMouseEvent(type, x, y, data, opts);
    this._x = x;
    this._y = y;
    return consumed;
  }

  async moveTo(x, y, o = {}) {
    if (o.steps === 0) {
      this._event("mousemove", x, y, { buttons: this._buttons, ...o });
      return;
    }
    const fx = this._x, fy = this._y;
    const dist = Math.hypot(x - fx, y - fy);
    const steps = o.steps ?? Math.max(1, Math.min(12, Math.round(dist / 90)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      let px = fx + (x - fx) * ease(t);
      let py = fy + (y - fy) * ease(t);
      if (this._humanize && steps > 1 && i < steps) {
        const bulge = Math.sin(t * Math.PI) * Math.min(16, dist * 0.08) * this._arcSign;
        const nx = -(y - fy) / (dist || 1), ny = (x - fx) / (dist || 1);
        px += nx * bulge + rand(-1.5, 1.5);
        py += ny * bulge + rand(-1.5, 1.5);
      }
      this._event("mousemove", px, py, { buttons: this._buttons, ...o });
      if (i < steps) {
        await this._sleep(rand(8, 16));
      }
    }
    this._event("mousemove", x, y, { buttons: this._buttons, ...o });
  }

  async down(x, y, o = {}) {
    const button = BUTTON_INDEX[o.button] ?? 0;
    this._buttons |= BUTTON_FLAG[button];
    this._event("mousedown", x, y, {
      button,
      buttons: this._buttons,
      clickCount: o.clickCount ?? 1,
      ...o,
    });
  }

  async up(x, y, o = {}) {
    const button = BUTTON_INDEX[o.button] ?? 0;
    this._buttons &= ~BUTTON_FLAG[button];
    this._event("mouseup", x, y, {
      button,
      buttons: this._buttons,
      clickCount: o.clickCount ?? 1,
      ...o,
    });
  }

  async click(x, y, o = {}) {
    const button = BUTTON_INDEX[o.button] ?? 0;
    const clicks = o.double ? 2 : 1;
    await this.moveTo(x, y);
    let prevented = false;
    for (let c = 1; c <= clicks; c++) {
      prevented = this._event("mousedown", x, y, {
        button,
        buttons: BUTTON_FLAG[button],
        clickCount: c,
        ...o,
      }) || prevented;
      await this._sleep(o.holdMs ?? rand(45, 110));
      prevented = this._event("mouseup", x, y, {
        button,
        buttons: 0,
        clickCount: c,
        ...o,
      }) || prevented;
      if (c < clicks) {
        await this._sleep(rand(35, 80));
      }
    }
    if (button === 2) {
      this._event("contextmenu", x, y, { button: 2, buttons: 0, ...o });
    }
    return { x, y, prevented };
  }

  async wheel(x, y, dx, dy, o = {}) {
    if (o.moveTo !== false) {
      await this.moveTo(x, y);
    }
    this.win.windowUtils.sendWheelEvent(
      x, y, dx, dy, 0,
      0, // DOM_DELTA_PIXEL
      this._mods(o),
      0, 0,
      0, // no WHEEL_EVENT_ASYNC_ENABLED: sync dispatch
      null
    );
    await this._sleep(60);
    return {
      scrollX: Math.round(this.win.scrollX || 0),
      scrollY: Math.round(this.win.scrollY || 0),
    };
  }

  _tipEntry() {
    let entry = TIP_CACHE.get(this.win);
    if (!entry) {
      const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(
        Ci.nsITextInputProcessor
      );
      entry = { tip, chain: Promise.resolve(), begun: false, held: new Set() };
      TIP_CACHE.set(this.win, entry);
    }
    return entry;
  }

  _withTIP(fn) {
    const entry = this._tipEntry();
    const run = async () => {
      if (!entry.begun) {
        const cb = {
          onNotify(tip, notif) {
            try {
              if (notif.type === "request-to-commit") {
                tip.commitComposition();
              } else if (notif.type === "request-to-cancel") {
                tip.cancelComposition();
              }
            } catch (e) {}
            return true;
          },
        };
        for (let i = 0; i < 20; i++) {
          try {
            entry.begun = entry.tip.beginInputTransactionForTests(this.win, cb);
          } catch (e) {
            entry.begun = false;
          }
          if (entry.begun) {
            break;
          }
          await this._sleep(40);
        }
        if (!entry.begun) {
          throw new Error("Unable to begin TIP input transaction");
        }
      }
      return fn(entry.tip, entry);
    };
    const p = entry.chain.then(run, run);
    entry.chain = p.then(() => {}, () => {});
    return p;
  }

  _keySpec(tip, key) {
    if (key.length === 1) {
      if (key === " ") {
        return {
          dict: { key: " ", code: "Space", location: 0, repeat: false, keyCode: 32 },
          flags: tip.KEY_FORCE_PRINTABLE_KEY,
          needsShift: false,
          typable: true,
        };
      }
      const code =
        tip.guessCodeValueOfPrintableKeyInUSEnglishKeyboardLayout(key, 0);
      const keyCode = code
        ? tip.guessKeyCodeValueOfPrintableKeyInUSEnglishKeyboardLayout(key, 0)
        : 0;
      return {
        dict: { key, code: code || "", location: 0, repeat: false, keyCode },
        flags:
          tip.KEY_FORCE_PRINTABLE_KEY |
          (keyCode ? 0 : tip.KEY_KEEP_KEYCODE_ZERO),
        needsShift: SHIFTED_CHARS.test(key),
        typable: Boolean(code),
      };
    }
    const keyCode = NAMED_KEYCODES[key];
    if (keyCode === undefined) {
      return null;
    }
    return {
      dict: {
        key,
        code: tip.computeCodeValueOfNonPrintableKey(key, 0),
        location: 0,
        repeat: false,
        keyCode,
      },
      flags: tip.KEY_NON_PRINTABLE_KEY,
      needsShift: false,
      typable: true,
    };
  }

  _rawKey(tip, entry, name, isDown) {
    const spec = this._keySpec(tip, name);
    const ev = new this.win.KeyboardEvent("", spec.dict);
    if (isDown) {
      entry.held.add(name);
      tip.keydown(ev, spec.flags);
    } else {
      entry.held.delete(name);
      tip.keyup(ev, spec.flags);
    }
  }

  async _pressInner(tip, entry, keyArg, o = {}) {
    const key = keyArg === "Space" ? " " : keyArg === "Esc" ? "Escape" : keyArg;
    const spec = this._keySpec(tip, key);
    if (!spec) {
      throw new Error(`Unknown key: ${key}`);
    }
    const chordMod =
      entry.held.has("Control") ||
      entry.held.has("Alt") ||
      entry.held.has("Meta") ||
      entry.held.has("AltGraph");
    if (chordMod && /^[A-Z]$/.test(key)) {
      spec.dict.key = key.toLowerCase();
      spec.needsShift = false;
    }
    let shiftAuto = false;
    if (spec.needsShift && !entry.held.has("Shift")) {
      this._rawKey(tip, entry, "Shift", true);
      shiftAuto = true;
    }
    const ev = new this.win.KeyboardEvent("", spec.dict);
    const out = { key, consumed: 0 };
    try {
      out.consumed = tip.keydown(ev, spec.flags);
      if (o.holdMs) {
        await this._sleep(o.holdMs);
      }
    } finally {
      if (o.release !== false) {
        tip.keyup(ev, spec.flags);
      }
    }
    if (shiftAuto) {
      this._rawKey(tip, entry, "Shift", false);
    }
    return out;
  }

  async pressKey(key, o = {}) {
    return this._withTIP((tip, entry) => this._pressInner(tip, entry, key, o));
  }

  async keyState(keyArg, isDown) {
    return this._withTIP((tip, entry) => {
      const key = keyArg === "Space" ? " " : keyArg === "Esc" ? "Escape" : keyArg;
      const spec = this._keySpec(tip, key);
      if (!spec) {
        throw new Error(`Unknown key: ${key}`);
      }
      this._rawKey(tip, entry, key, Boolean(isDown));
      return { key, down: Boolean(isDown) };
    });
  }

  async pressChord(chord, o = {}) {
    const parts = String(chord || "Enter")
      .split("+")
      .map(s => s.trim())
      .filter(Boolean);
    const main = parts.pop() || "Enter";
    const mods = parts.map(p => MOD_NAMES[p.toLowerCase()]).filter(Boolean);
    return this._withTIP(async (tip, entry) => {
      const pressed = [];
      try {
        for (const m of mods) {
          if (!entry.held.has(m)) {
            this._rawKey(tip, entry, m, true);
            pressed.push(m);
          }
        }
        const res = await this._pressInner(tip, entry, main, o);
        return { ...res, mods };
      } finally {
        for (const m of pressed.reverse()) {
          this._rawKey(tip, entry, m, false);
        }
      }
    });
  }

  async clearFocused() {
    return this._withTIP(async (tip, entry) => {
      const autoCtrl = !entry.held.has("Control");
      if (autoCtrl) {
        this._rawKey(tip, entry, "Control", true);
      }
      try {
        const spec = this._keySpec(tip, "a");
        const ev = new this.win.KeyboardEvent("", spec.dict);
        tip.keydown(ev, spec.flags);
        tip.keyup(ev, spec.flags);
      } finally {
        if (autoCtrl) {
          this._rawKey(tip, entry, "Control", false);
        }
      }
      const bs = this._keySpec(tip, "Backspace");
      const bev = new this.win.KeyboardEvent("", bs.dict);
      tip.keydown(bev, bs.flags);
      tip.keyup(bev, bs.flags);
    });
  }

  async typeText(text, o = {}) {
    return this._withTIP((tip, entry) =>
      this._typeInner(tip, entry, String(text ?? ""), o)
    );
  }

  async _typeInner(tip, entry, text, o = {}) {
    const baseDelay = o.delayMs ?? (this._humanize ? 18 : 6);
    let composed = "";
    const flush = async () => {
      if (!composed) {
        return;
      }
      tip.commitCompositionWith(composed, null, 0);
      composed = "";
      await this._sleep(20);
    };
    for (const ch of text) {
      if (ch === "\n") {
        await flush();
        await this._pressInner(tip, entry, "Enter");
        continue;
      }
      const spec = this._keySpec(tip, ch);
      if (spec && spec.typable) {
        await flush();
        let shiftAuto = false;
        if (spec.needsShift && !entry.held.has("Shift")) {
          this._rawKey(tip, entry, "Shift", true);
          shiftAuto = true;
        }
        const ev = new this.win.KeyboardEvent("", spec.dict);
        tip.keydown(ev, spec.flags);
        tip.keyup(ev, spec.flags);
        if (shiftAuto) {
          this._rawKey(tip, entry, "Shift", false);
        }
      } else {
        composed += ch;
      }
      if (baseDelay) {
        await this._sleep(rand(baseDelay * 0.7, baseDelay * 1.7));
      }
    }
    await flush();
  }

  async pointerDrag(a, b, o = {}) {
    await this.moveTo(a.x, a.y);
    this._event("mousedown", a.x, a.y, {
      button: 0,
      buttons: 1,
      clickCount: 1,
      pressure: o.pressure,
    });
    this._buttons = 1;
    if (o.holdMs) {
      await this._sleep(o.holdMs);
    }
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(
      4,
      Math.min(40, o.steps || Math.max(6, Math.round(dist / 60)))
    );
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const eased = ease(t);
      let px = a.x + (b.x - a.x) * eased;
      let py = a.y + (b.y - a.y) * eased;
      if (this._humanize && i < steps) {
        px += rand(-1, 1);
        py += rand(-1, 1);
      }
      this._event("mousemove", px, py, {
        buttons: 1,
        pressure: o.pressure,
      });
      await this._sleep(rand(8, 15));
    }
    this._event("mouseup", b.x, b.y, {
      button: 0,
      buttons: 0,
      clickCount: 1,
      pressure: o.pressure,
    });
    this._buttons = 0;
    return { html5: false };
  }

  _dispatchDrag(type, el, pt, dataTransfer) {
    const win = this.win;
    const ev = new win.DragEvent(type, {
      bubbles: true,
      cancelable: true,
      view: win,
      clientX: pt.x,
      clientY: pt.y,
      screenX: Math.round((win.mozInnerScreenX || 0) + pt.x),
      screenY: Math.round((win.mozInnerScreenY || 0) + pt.y),
      dataTransfer: dataTransfer || null,
    });
    (el || win.document.elementFromPoint(pt.x, pt.y) || win.document).dispatchEvent(ev);
    return ev;
  }

  async html5Drag(a, b, o = {}) {
    const win = this.win;
    const ds = Cc["@mozilla.org/widget/dragservice;1"].getService(
      Ci.nsIDragService
    );
    const result = { html5: true, dragStarted: false, dropped: false, fallback: false };
    let dt = null;
    const trap = (subject, topic) => {
      if (topic === "on-datatransfer-available") {
        dt = subject;
      }
    };
    const onDragStart = () => {
      result.dragStarted = true;
    };
    Services.obs.addObserver(trap, "on-datatransfer-available");
    win.addEventListener("dragstart", onDragStart);
    let session = null;
    try {
      try {
        ds.startDragSessionForTests(win, ds.DRAGDROP_ACTION_MOVE);
      } catch (e) {}
      const testEv = { forTests: true };
      this._event("mousemove", a.x, a.y, { buttons: 0, ...testEv });
      this._event("mousedown", a.x, a.y, {
        button: 0,
        buttons: 1,
        clickCount: 1,
        ...testEv,
      });
      await this._sleep(20);
      this._event("mousemove", a.x + 6, a.y + 6, { buttons: 1, ...testEv });
      await this._sleep(20);
      this._event("mousemove", a.x + 13, a.y + 13, { buttons: 1, ...testEv });
      for (let i = 0; i < 15 && !result.dragStarted; i++) {
        await this._sleep(40);
      }
      session = win.windowUtils?.dragSession;
      if (!result.dragStarted && !session) {
        this._event("mouseup", a.x + 13, a.y + 13, {
          button: 0,
          buttons: 0,
          clickCount: 1,
          ...testEv,
        });
        result.fallback = true;
        return result;
      }
      dt = dt || session?.dataTransfer;
      const bEl =
        b.el || win.document.elementFromPoint(b.x, b.y) || win.document;
      this._dispatchDrag(
        "dragenter",
        bEl,
        b,
        dt && dt.mozCloneForEvent("dragenter")
      );
      const overEv = this._dispatchDrag(
        "dragover",
        bEl,
        b,
        dt && dt.mozCloneForEvent("dragover")
      );
      const dragAction = session?.dragAction;
      result.dropAccepted =
        overEv.defaultPrevented ||
        (dragAction !== undefined && dragAction !== ds.DRAGDROP_ACTION_NONE);
      if (result.dropAccepted) {
        const dropEv = this._dispatchDrag(
          "drop",
          bEl,
          b,
          dt && dt.mozCloneForEvent("drop")
        );
        result.dropped = true;
        result.dropPrevented = dropEv.defaultPrevented;
      } else {
        this._dispatchDrag(
          "dragleave",
          bEl,
          b,
          dt && dt.mozCloneForEvent("dragleave")
        );
      }
      this._event("mouseup", b.x, b.y, {
        button: 0,
        buttons: 0,
        clickCount: 1,
        ...testEv,
      });
      try {
        session?.setDragEndPointForTests(
          Math.round((win.mozInnerScreenX || 0) + b.x),
          Math.round((win.mozInnerScreenY || 0) + b.y)
        );
      } catch (e) {}
      try {
        session?.endDragSession(true, 0);
      } catch (e) {}
      try {
        result.types = dt ? Array.from(dt.types || []) : [];
      } catch (e) {}
    } finally {
      win.removeEventListener("dragstart", onDragStart);
      Services.obs.removeObserver(trap, "on-datatransfer-available");
    }
    return result;
  }

  static isHtml5Draggable(el) {
    if (!el?.closest) {
      return false;
    }
    try {
      const root = el.closest(
        "[draggable], a[href], img, [contenteditable='true'], [contenteditable='']"
      );
      if (!root) {
        return false;
      }
      const d = root.getAttribute?.("draggable");
      if (d === "false") {
        return false;
      }
      if (d === "true") {
        return true;
      }
      const tag = root.tagName;
      return (tag === "A" && root.href) || tag === "IMG" || root.isContentEditable === true;
    } catch (e) {
      return false;
    }
  }
}
