#!/usr/bin/env node
// Build the published copy of site/. The source runs as is; this only makes it smaller and quicker to load.
// Run by .github/workflows/pages.yml, before the snapshot and posters are added.
//
//   node scripts/build.mjs [--site site] [--out _site]        (needs `npm ci`, for esbuild)
//
// - js/app.js and everything it imports become one file, so the browser makes one request, not a chain.
// - What it imports on demand (seat maps, the chains' APIs, the live fallback, analytics) become one
//   complete file each.
// - JavaScript and CSS are minified, and comments leave index.html. The stylesheet stays a file of its own: written into the
//   page, it gives an earlier first paint but starts the fonts sooner, and on a slow phone they then hold
//   up the script and the showtimes, so the movies come ~150 ms later.
// - Each address gets "?v=<hash of the file>": it changes when, and only when, the file does. File names stay
//   the same, so a page left open across a deploy still finds the parts it loads later.
// - The security policy in index.html is updated to allow the minified inline script.

import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const digest = (data) => createHash("sha256").update(data).digest();
/** The cache key in an address: "?v=" and this. */
const version = (data) => digest(data).toString("hex").slice(0, 10);
/** How a security policy names an inline script. */
export const cspHash = (text) => `'sha256-${digest(text).toString("base64")}'`;

export const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/;
export const POLICY = /(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(">)/;

/** Replace the one match of `pattern`; anything else means index.html changed and this script should too. */
function replaceOnce(text, pattern, value) {
  const found = text.match(new RegExp(pattern.source, "g"))?.length || 0;
  if (found !== 1) throw new Error(`index.html: expected one match of ${pattern}, found ${found}`);
  return text.replace(pattern, () => value);
}

/** index.html with the minified inline script, the policy to match, and the versions of the app and stylesheet. */
export function buildPage(html, { script, app, css }) {
  const [, before] = INLINE_SCRIPT.exec(html);
  const [, open, policy, close] = POLICY.exec(html);
  if (!policy.includes(cspHash(before))) throw new Error("index.html: the policy doesn't have the inline script's hash");
  let page = html.replace(/<!--[\s\S]*?-->\n?/g, "");
  page = replaceOnce(page, POLICY, open + policy.replace(cspHash(before), () => cspHash(script)) + close);
  page = replaceOnce(page, INLINE_SCRIPT, `<script>${script}</script>`);
  page = replaceOnce(page, /href="css\/style\.css"/, `href="css/style.css?v=${css}"`);
  return replaceOnce(page, /src="js\/app\.js"/, `src="js/app.js?v=${app}"`);
}

/** The build empties `out` first, so it can't be the source or a folder that holds it. */
export function checkOut(site, out) {
  if (relative(out, site).split(sep)[0] !== "..") throw new Error(`--out ${out} holds the site's source`);
}

export async function build(site, out) {
  checkOut(site, out);
  const esbuild = await import("esbuild");
  const versions = new Map(); // on-demand module -> its version

  // Modules imported on demand stay separate files, named with their version; the rest are bundled in.
  const onDemand = {
    name: "on-demand",
    setup(b) {
      b.onResolve({ filter: /^\.\// }, ({ kind, path }) => {
        if (kind !== "dynamic-import") return null;
        if (!versions.has(path)) throw new Error(`${path} is imported on demand but isn't built before app.js`);
        return { path: `${path}?v=${versions.get(path)}`, external: true };
      });
    },
  };
  const bundle = async (name) => {
    const { outputFiles } = await esbuild.build({
      entryPoints: [join(site, "js", name)], bundle: true, minify: true, format: "esm", target: "esnext",
      charset: "utf8", write: false, plugins: [onDemand], logLevel: "warning",
    });
    return outputFiles[0].text;
  };

  rmSync(out, { recursive: true, force: true });
  for (const dir of ["js", "css"]) mkdirSync(join(out, dir), { recursive: true });
  for (const dir of ["assets", "fonts"]) {
    cpSync(join(site, dir), join(out, dir), { recursive: true, filter: (file) => basename(file) !== "README.md" });
  }

  /** Write a file and return its version. */
  const save = (path, code) => {
    writeFileSync(join(out, path), code);
    return version(code);
  };
  const app = readFileSync(join(site, "js/app.js"), "utf8");
  for (const [, path] of app.matchAll(/\bimport\("(\.\/[\w-]+\.js)"\)/g)) {
    versions.set(path, save(join("js", path), await bundle(path)));
  }
  const appVersion = save("js/app.js", await bundle("app.js"));

  const styles = readFileSync(join(site, "css/style.css"), "utf8")
    .replace(/url\("\.\.\/([^"]+)"\)/g, (_, file) => `url("../${file}?v=${version(readFileSync(join(site, file)))}")`);
  const cssVersion = save("css/style.css", (await esbuild.transform(styles, { loader: "css", minify: true })).code);
  save("sw.js", (await esbuild.transform(readFileSync(join(site, "sw.js"), "utf8"), { minify: true })).code);
  const html = readFileSync(join(site, "index.html"), "utf8");
  const script = (await esbuild.transform(INLINE_SCRIPT.exec(html)[1], { minify: true })).code.trim();
  writeFileSync(join(out, "index.html"), buildPage(html, { script, app: appVersion, css: cssVersion }));
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
  await build(resolve(arg("--site", "site")), resolve(arg("--out", "_site")));
}
