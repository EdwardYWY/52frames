// site/sw.js: what it keeps, what it never keeps, and the switch that turns it off.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../site/sw.js", import.meta.url), "utf8");
const SCOPE = "https://site.test/52frames/";
const hash = (body) => createHash("sha256").update(body).digest("hex").slice(0, 10);

/** The worker with a fake browser around it. `files` is what the server sends, by address without "?v=". */
function worker(code = source, stores = new Map()) {
  const listeners = {};
  const files = new Map();
  const asked = [];
  const did = [];
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        match: async (url) => store.get(url)?.clone(),
        put: async (url, response) => void store.set(url, response),
        keys: async () => [...store.keys()],
        delete: async (url) => store.delete(url),
      };
    },
  };
  const self = {
    registration: { scope: SCOPE, unregister: async () => did.push("unregister") },
    clients: { claim: async () => did.push("claim") },
    skipWaiting: () => did.push("skipWaiting"),
    addEventListener: (type, listener) => { listeners[type] = listener; },
  };
  const fetch = async (request) => {
    const url = request.url ?? request;
    asked.push(url);
    return new Response(files.get(url.split("?")[0]) ?? "missing", { status: files.has(url.split("?")[0]) ? 200 : 404 });
  };
  vm.runInNewContext(code, { self, caches, fetch, crypto: webcrypto, URL, Uint8Array });
  const send = async (type, event = {}) => {
    const waits = [];
    let answer;
    listeners[type]?.({ waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; }, ...event });
    const response = await answer;
    for (let i = 0; i < waits.length; i++) await waits[i];
    return response;
  };
  const get = (path, method = "GET") => send("fetch", { request: { method, url: new URL(path, SCOPE).href } });
  const put = (path, body) => files.set(new URL(path, SCOPE).href, body);
  return { send, get, put, asked, did, stores, kept: () => [...(stores.get("52frames-files-1")?.keys() ?? [])].map((url) => url.slice(SCOPE.length)) };
}

test("a file is fetched once per content, and a new version is fetched again", async () => {
  const w = worker();
  w.put("js/app.js", "one");
  const one = `js/app.js?v=${hash("one")}`;
  assert.equal(await (await w.get(one)).text(), "one");
  assert.equal(await (await w.get(one)).text(), "one");
  assert.equal(w.asked.length, 1);
  w.put("js/app.js", "two");
  assert.equal(await (await w.get(`js/app.js?v=${hash("two")}`)).text(), "two");
  assert.equal(w.asked.length, 2);
});

test("pages, showtimes, this file and other sites always go to the network", async () => {
  const w = worker();
  for (const path of ["", "index.html", "index.html?v=0123456789", "data/showtimes.v4.json", "data/showtimes.v4.json?v=0123456789",
    "sw.js", "js/app.js", "posters/a-240w.webp", "/other/app.js?v=0123456789", "https://poster.gsc.com.my/a.webp?v=0123456789"]) {
    assert.equal(await w.get(path), undefined, `${path}: left to the browser`);
  }
  assert.equal(await w.get(`js/app.js?v=${hash("one")}`, "HEAD"), undefined);
  assert.deepEqual(w.kept(), []);
});

test("an old file sent for a new address, an error and a huge file are passed on but not kept", async () => {
  const w = worker();
  w.put("js/app.js", "old");
  assert.equal(await (await w.get(`js/app.js?v=${hash("new")}`)).text(), "old");
  assert.equal((await w.get("js/gone.js?v=0123456789")).status, 404);
  const huge = "x".repeat(300_001);
  w.put("posters/huge-500w.webp", huge);
  await w.get(`posters/huge-500w.webp?v=${hash(huge)}`);
  assert.deepEqual(w.kept(), []);
});

test("both formats of a poster are recognised by their shared address", async () => {
  const w = worker();
  w.put("posters/a-240w.webp", "webp");
  w.put("posters/a-240w.avif", "avif");
  const v = `?v=${hash("webp").slice(0, 6)}-${hash("avif").slice(0, 6)}`;
  for (const format of ["webp", "avif"]) await w.get(`posters/a-240w.${format}${v}`);
  assert.deepEqual(w.kept(), [`posters/a-240w.webp${v}`, `posters/a-240w.avif${v}`]);
});

test("at most 150 files are kept; the oldest go first", async () => {
  const w = worker();
  for (let i = 0; i < 155; i++) {
    w.put(`posters/${i}-240w.webp`, `${i}`);
    await w.get(`posters/${i}-240w.webp?v=${hash(`${i}`)}`);
  }
  assert.equal(w.kept().length, 150);
  assert.match(w.kept()[0], /^posters\/5-/);
});

test("files the page loaded before the worker was there are kept too", async () => {
  const w = worker();
  w.put("css/style.css", "css");
  const css = `${SCOPE}css/style.css?v=${hash("css")}`;
  await w.send("message", { data: [css, `${SCOPE}data/showtimes.v4.json`] });
  await w.send("message", { data: [css] });
  assert.deepEqual(w.asked, [css]);
  assert.equal(w.kept().length, 1);
});

test("switched off: deletes what it kept, leaves other sites' storage, and removes itself", async () => {
  const off = source.replace("const ON = true;", "const ON = false;");
  assert.notEqual(off, source);
  const stores = new Map([["52frames-files-1", new Map()], ["other-site", new Map()]]);
  const w = worker(off, stores);
  await w.send("install");
  await w.send("activate");
  assert.deepEqual([...stores.keys()], ["other-site"]);
  assert.deepEqual(w.did, ["skipWaiting", "unregister"]);
  w.put("js/app.js", "one");
  assert.equal(await w.get(`js/app.js?v=${hash("one")}`), undefined);
});
