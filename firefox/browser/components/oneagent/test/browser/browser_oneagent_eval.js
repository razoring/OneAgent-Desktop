/* Any copyright is dedicated to the Public Domain.
 * http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const FIXTURE_BASE =
  "https://example.com/browser/browser/components/oneagent/test/fixtures/";

add_task(async function test_oneagent_fixtures_and_modules() {
  const { TraceLogger } = ChromeUtils.importESModule(
    "moz-src:///browser/components/oneagent/runtime/TraceLogger.sys.mjs"
  );
  ok(TraceLogger, "TraceLogger module loads");
  TraceLogger.registerSecret("super-secret-value");
  const scrubbed = TraceLogger.scrub("pw=super-secret-value handle=\u27e6secret:ab12\u27e7");
  ok(!scrubbed.includes("super-secret-value"), "Plaintext secret scrubbed");
  ok(!scrubbed.includes("\u27e6secret:ab12\u27e7"), "Secret handle scrubbed");

  await BrowserTestUtils.withNewTab(
    { gBrowser, url: FIXTURE_BASE + "long_article.html" },
    async browser => {
      ok(browser.currentURI.spec.includes("long_article.html"), "Fixture loaded");
    }
  );
});
