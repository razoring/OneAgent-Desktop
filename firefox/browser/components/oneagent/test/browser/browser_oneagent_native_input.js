/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const FIXTURE_BASE =
  "https://example.com/browser/browser/components/oneagent/test/fixtures/";

async function sendCmd(browser, cmd, args) {
  const { OneAgentParent } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/actors/OneAgentParent.sys.mjs"
  );
  const res = await OneAgentParent.sendToBrowser(browser, cmd, args, 30000);
  ok(res.ok, `${cmd} ok${res.error ? ": " + res.error : ""}`);
  return res;
}

async function evalIn(browser, expr) {
  const res = await sendCmd(browser, "eval", { code: `return (${expr});` });
  return res.result;
}

add_task(async function test_native_trusted_input() {
  await BrowserTestUtils.withNewTab(
    { gBrowser, url: FIXTURE_BASE + "native_input.html" },
    async browser => {
      const send = (cmd, args) => sendCmd(browser, cmd, args);

      await send("click", { target: "#b1" });
      is(await evalIn(browser, "window.state.clicks"), 1, "trusted click counted");
      is(await evalIn(browser, "window.state.untrustedSeen"), 0, "no untrusted events so far");
      is(
        await evalIn(browser, "navigator.userActivation.isActive"),
        true,
        "native click grants user activation"
      );

      await send("click", { target: "#dbl", double: true });
      is(await evalIn(browser, "window.state.dblclicks"), 1, "dblclick fired");

      await send("click", { target: "#ctx", button: "right" });
      is(await evalIn(browser, "window.state.contexts"), 1, "contextmenu fired");

      await send("type", { target: "#i1", text: "Hello World 42!" });
      is(
        await evalIn(browser, "document.getElementById('i1').value"),
        "Hello World 42!",
        "typed exact text without double typing"
      );
      is(await evalIn(browser, "window.state.keydowns"), 18, "keydown per char plus auto-Shift");
      is(await evalIn(browser, "window.state.inputs"), 15, "one input event per char");
      ok(
        await evalIn(
          browser,
          "window.events.some(e => e.type === 'keydown' && e.key === 'H' && e.shiftKey)"
        ),
        "uppercase typing held a real Shift key"
      );
      ok(
        await evalIn(
          browser,
          "window.events.some(e => e.type === 'keydown' && e.key === ' ' && e.code === 'Space')"
        ),
        "space typed with proper key/code"
      );

      await send("type", { target: "#i1", text: " & More", clear: false });
      is(
        await evalIn(browser, "document.getElementById('i1').value"),
        "Hello World 42! & More",
        "append typing keeps existing text"
      );

      await send("type", { target: "#i2", text: "replaced" });
      is(
        await evalIn(browser, "document.getElementById('i2').value"),
        "replaced",
        "clear + type replaces existing value"
      );

      await send("pressChord", { chord: "Control+A" });
      await send("typeChars", { text: "XY", clear: false });
      is(
        await evalIn(browser, "document.getElementById('i2').value"),
        "XY",
        "Control+A selected all before typing"
      );
      ok(
        await evalIn(
          browser,
          "window.events.some(e => e.type === 'keydown' && e.key === 'Control' && e.ctrlKey)"
        ),
        "Control chord dispatched real modifier events"
      );

      await send("type", { target: "#q", text: "query", submit: true });
      is(await evalIn(browser, "window.state.submitted"), 1, "trusted Enter submitted the form");

      const beforeWheels = await evalIn(browser, "window.state.wheels");
      await send("scroll", { container: "#scroller", dir: 500 });
      ok(
        (await evalIn(browser, "document.getElementById('scroller').scrollTop")) > 0,
        "wheel scrolled the container"
      );
      is(
        await evalIn(browser, "window.state.wheels"),
        beforeWheels + 1,
        "trusted wheel event dispatched"
      );

      const drag = await send("drag", { from: "#card", to: "#col2" });
      ok(drag.ok, "pointer drag ok");
      ok(!drag.result.html5, "JS-drag card used the pointer path");
      is(drag.result.moved, true, "card detected as moved");
      is(
        await evalIn(browser, "document.getElementById('card').parentElement.id"),
        "col2",
        "card moved to the second column"
      );

      const h5 = await send("drag", { from: "#drag-src", to: "#drop-target" });
      ok(h5.ok, "html5 drag ok");
      is(h5.result.html5, true, "draggable source selected the HTML5 path");
      is(h5.result.dragStarted, true, "dragstart fired");
      is(await evalIn(browser, "window.state.dragStarts"), 1, "dragstart counted once");
      ok(
        await evalIn(
          browser,
          "window.events.some(e => e.type === 'dragstart' && e.trusted)"
        ),
        "dragstart is trusted"
      );
      is(await evalIn(browser, "window.state.drops"), 1, "drop dispatched");
      is(
        await evalIn(browser, "window.state.dropData"),
        "hello-drag",
        "DataTransfer data reached the drop handler"
      );
      is(await evalIn(browser, "window.state.dragEnds"), 1, "dragend fired");

      const slider = await send("slider", { target: "#rng", value: 70 });
      is(await evalIn(browser, "document.getElementById('rng').value"), "70", "slider value");
      ok(slider.result.trusted, "slider set by native thumb drag");
      ok(
        (await evalIn(browser, "window.state.inputEvents")) > 0,
        "slider fired trusted input events"
      );

      const rect = await evalIn(
        browser,
        "(() => { const r = document.getElementById('paint').getBoundingClientRect();" +
          " return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()"
      );
      await send("mouse", { op: "down", x: rect.x - 20, y: rect.y });
      for (let i = 1; i <= 8; i++) {
        await send("mouse", { op: "move", x: rect.x - 20 + i * 5, y: rect.y });
      }
      await send("mouse", { op: "up", x: rect.x + 20, y: rect.y });
      is(await evalIn(browser, "window.state.paintedStrokes"), 1, "single paint stroke");
      ok(
        (await evalIn(browser, "window.state.paintPixels || 0")) > 3,
        "held mouse move painted while button down"
      );

      await send("pointer", { op: "down", x: rect.x, y: rect.y, pressure: 0.8 });
      await send("pointer", { op: "up", x: rect.x, y: rect.y });

      is(
        await evalIn(
          browser,
          "window.events.filter(e => ['pointerdown','pointerup','pointermove'," +
            "'mousedown','mouseup','mousemove','click','dblclick','contextmenu'," +
            "'keydown','keypress','keyup','wheel','dragstart','dragend']" +
            ".includes(e.type) && !e.trusted).length"
        ),
        0,
        "all pointer, mouse, keyboard, wheel, dragstart and dragend events are trusted"
      );
    }
  );
});
