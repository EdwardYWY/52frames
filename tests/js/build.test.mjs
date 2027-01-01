// The page's security policy, and the published page made by scripts/build.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { INLINE_SCRIPT, POLICY, buildPage, checkOut, cspHash } from "../../scripts/build.mjs";
import { GSC, TGV } from "../../site/js/providers.js";

const site = new URL("../../site/", import.meta.url);
const html = readFileSync(new URL("index.html", site), "utf8");
const directives = (page) => Object.fromEntries(POLICY.exec(page)[2].split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));

test("index.html: the policy allows the inline script it has, and no other inline code", () => {
  const script = INLINE_SCRIPT.exec(html)[1];
  assert.ok(directives(html)["script-src"].includes(cspHash(script)), `the inline script changed: put ${cspHash(script)} in script-src`);
  assert.deepEqual(directives(html)["default-src"], ["'none'"]);
  assert.ok(!/unsafe-|\*(?=[ ;])/.test(POLICY.exec(html)[2]), "no unsafe-inline, unsafe-eval or bare *");
  assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf("<script"), "the policy only covers what comes after it");
  // Blocked by the policy, so they would silently do nothing.
  assert.ok(!/<[^>]+\s(on\w+|style)=/.test(html.replace(/<!--[\s\S]*?-->/g, "")), "no inline handlers or style attributes");
});

test("index.html: the policy lets the page reach both chains", () => {
  const allowed = directives(html)["connect-src"];
  for (const chain of [GSC, TGV]) {
    // The other addresses are links, or read only by the snapshot job.
    for (const name of ["locationsUrl", "showtimesUrl", "statesUrl", "sessionsUrl", "pricesUrl", "seatsUrl", "seatPlanUrl"]) {
      if (chain[name]) assert.ok(allowed.includes(new URL(chain[name]).origin), `${chain.chain} ${name}`);
    }
  }
});

test("index.html: the share preview and home screen icons exist, at the sizes given", () => {
  const size = (path) => { const png = readFileSync(new URL(path, site)); return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`; };
  const meta = (name) => new RegExp(`<meta property="${name}" content="([^"]*)">`).exec(html)[1];
  assert.equal(size(meta("og:image").replace(meta("og:url"), "")), `${meta("og:image:width")}x${meta("og:image:height")}`);
  assert.equal(size(/rel="apple-touch-icon" href="([^"]+)"/.exec(html)[1]), "180x180");
  const manifest = JSON.parse(readFileSync(new URL(/rel="manifest" href="([^"]+)"/.exec(html)[1], site), "utf8"));
  for (const icon of manifest.icons) assert.equal(size(`assets/${icon.src}`), icon.sizes);
  assert.deepEqual(directives(html)["manifest-src"], ["'self'"]);
});

test("the page never turns text into markup or code", () => {
  for (const file of readdirSync(new URL("js/", site))) {
    const code = readFileSync(new URL(`js/${file}`, site), "utf8");
    assert.doesNotMatch(code, /\.(inner|outer)HTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function|\bstyle: [`"']/, file);
  }
});

test("buildPage: minified inline script, a policy that allows exactly it, and versioned addresses", () => {
  const page = buildPage(html, { script: "let a=1", app: "abc", css: "def" });
  assert.match(page, /<script>let a=1<\/script>/);
  assert.match(page, /src="js\/app\.js\?v=abc"/);
  assert.match(page, /href="css\/style\.css\?v=def"/);
  assert.doesNotMatch(page, /<!--/);
  assert.deepEqual(directives(page), { ...directives(html), "script-src": ["'self'", cspHash("let a=1"), "https://www.googletagmanager.com"] });
  assert.throws(() => buildPage(html.replace("window.showtimesRequest", "window.other"), { script: "", app: "", css: "" }), /inline script's hash/);
});

test("checkOut: refuses an output folder that holds the source, which the build would delete", () => {
  for (const out of ["/repo", "/repo/site", "/"]) assert.throws(() => checkOut("/repo/site", out), /holds the site's source/, out);
  for (const out of ["/repo/_site", "/repo/site2", "/tmp/x"]) assert.doesNotThrow(() => checkOut("/repo/site", out), out);
});
