/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const FIXTURE_BASE =
  "https://example.com/browser/browser/components/oneagent/test/fixtures/";

add_task(async function test_oneagent_core_modules() {
  const { TraceLogger } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/runtime/TraceLogger.sys.mjs"
  );
  const { Prompt } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/core/Prompt.sys.mjs"
  );
  const { extractPrices, matchModel, compareRows, capReturn, normalizeCode } =
    ChromeUtils.importESModule(
      "moz-src:///browser/components/oneagent/runtime/Sandbox.sys.mjs"
    );
  const { PageIndex } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/runtime/PageIndex.sys.mjs"
  );

  TraceLogger.registerSecret("super-secret-value");
  const scrubbed = TraceLogger.scrub("pw=super-secret-value handle=\u27e6secret:ab12\u27e7");
  ok(!scrubbed.includes("super-secret-value"), "Plaintext secret scrubbed");
  ok(!scrubbed.includes("\u27e6secret:ab12\u27e7"), "Secret handle scrubbed");

  const runBlock = Prompt.extractActionBlock("Step: test\n<run>\nreturn 42;\n</run>");
  is(runBlock?.code, "return 42;", "<run> block extracted");
  const legacyBlock = Prompt.extractActionBlock("```browser\nreturn await page.read();\n```");
  is(legacyBlock?.kind, "fence", "Legacy fence fallback works");

  ok(matchModel("RTX 5070 12GB Dual Fan", "RTX 5070"), "Exact model matches");
  ok(!matchModel("RTX 5070 Ti 16GB", "RTX 5070"), "Ti variant rejected");
  ok(!matchModel("RTX 5070 + PSU Bundle", "RTX 5070"), "Bundle rejected");

  const prices = extractPrices("Now CA$749.99 or $63.25 per month");
  is(prices.length, 1, "Monthly payment ignored");
  is(prices[0].currency, "CAD", "CAD detected");
  is(prices[0].amount, 749.99, "Amount parsed");

  const sorted = compareRows([{ price: 800 }, { price: 719.5 }, { price: 749.99 }], { by: "price" });
  is(sorted[0].price, 719.5, "Numeric sort puts lowest first");
  is(normalizeCode("1 + 1"), "return 1 + 1;", "Single bare expression wrapped in return");
  ok(capReturn("x".repeat(5000), 500).truncated, "Return value capped");

  const idx = new PageIndex();
  idx.indexPage({ url: "https://a.test", title: "Manual", text: "Intro text.\n\nThe hidden benchmark is QUANTUM-ZEBRA-42 at 17.5ms." });
  const ragRes = await idx.search("QUANTUM-ZEBRA-42", { k: 3 });
  ok(ragRes.results.length >= 1 && ragRes.results[0].text.includes("QUANTUM-ZEBRA-42"), "PageIndex BM25 retrieves exact passage");

  await BrowserTestUtils.withNewTab(
    { gBrowser, url: FIXTURE_BASE + "long_article.html" },
    async browser => {
      ok(browser.currentURI.spec.includes("long_article.html"), "Fixture loaded");
    }
  );
});

add_task(async function test_prompt_generic_guidance() {
  const { Prompt } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/core/Prompt.sys.mjs"
  );
  const sys = Prompt.buildSystem("TestModel", "go to example.org and find the cheapest listed item");
  ok(sys.includes("browser.navigate(url)"), "Destination task hints at navigation");
  ok(sys.includes("page.screenshot()"), "Blocked action instructs visual re-observation");
  ok(sys.includes("I'm not a robot") && sys.includes("I am human"), "Challenge cues are generic");
  ok(sys.includes("page.scroll(\"down\")"), "Finding tasks instruct scrolling");
  ok(sys.includes("page.products()"), "Ranking tasks mention structured extraction");
  ok(!/amazon|rtx|5060|1207/i.test(sys), "No site- or product-specific strings in system prompt");
  ok(Prompt.classifyTask("go to example.org and compare prices").wantsSite, "Explicit site detected");
});

add_task(async function test_som_shadow_overlay() {
  await BrowserTestUtils.withNewTab(
    { gBrowser, url: FIXTURE_BASE + "som_overlay.html" },
    async browser => {
      const { OneAgentParent } = ChromeUtils.importESModule(
        "moz-src:///browser/components/oneagent/actors/OneAgentParent.sys.mjs"
      );
      const send = (cmd, args = {}) => OneAgentParent.sendToBrowser(browser, cmd, args, 15000);

      const obs = await send("observe");
      ok(obs.ok, "observe ok");
      const labels = (obs.result.elements || []).map(e => e.label);
      ok(labels.some(l => l.includes("I am human")), "Shadow overlay checkbox in observe elements");
      ok(labels.some(l => l.includes("Continue shopping")), "Shadow overlay button in observe elements");
      ok(
        obs.result.elements.findIndex(e => e.label.includes("I am human")) < 5,
        "Overlay controls floated ahead of header clutter"
      );

      const som = await send("annotateSom");
      ok(som.ok, "annotateSom ok");
      ok(
        (som.result.marks || []).some(m => m.label.includes("I am human")),
        "Shadow overlay checkbox marked in SoM"
      );

    }
  );
});

add_task(async function test_universal_serp_parser() {
  const { extractSerpHeuristic } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/sdk/DomainsSystem.sys.mjs"
  );
  const res = await fetch(FIXTURE_BASE + "serp/universal_serp.html");
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  const results = extractSerpHeuristic(doc, "https://search.example/search?q=test", "result test", 6);
  const urls = results.map(r => r.url);
  ok(urls.some(u => u.includes("example.com/one")), "DDG redirect unwrapped");
  ok(urls.some(u => u.includes("yahoo-target.example.net")), "Yahoo /RU= redirect unwrapped");
  ok(urls.some(u => u.includes("bing-target.example/four")), "Bing base64 redirect unwrapped");
  ok(urls.some(u => u.includes("direct.example.io/five")), "Direct URL extracted");
  ok(!urls.some(u => u.includes("spam.test")), "Ad tracker excluded");
});
