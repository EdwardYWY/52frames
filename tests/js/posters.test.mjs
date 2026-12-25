import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { avifSrcset } from "../../site/js/aggregator.js";
import { posterFile, shrinkPosters } from "../../scripts/posters.mjs";
import { MOVIE_FIELDS, SNAPSHOT_VERSION } from "../../site/js/snapshot.js";

const movie = (big, small = "") => MOVIE_FIELDS.map((f) => (f === "poster_url" ? big : f === "poster_small_url" ? small : ""));
const posters = (row) => [row[MOVIE_FIELDS.indexOf("poster_url")], row[MOVIE_FIELDS.indexOf("poster_small_url")]];
const A = "https://poster.gsc.com.my/a_big.jpg";
const B = "https://poster.gsc.com.my/b_big.jpg";
const reply = (ok) => ({ ok, status: ok ? 200 : 404, arrayBuffer: async () => new ArrayBuffer(4) });

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 6);

async function run(movies, fetch, reuse, picture = "") {
  const snap = { version: SNAPSHOT_VERSION, movies };
  const saved = new Map();
  const counts = await shrinkPosters(snap, {
    fetch, reuse, log: () => {}, save: (name, data) => saved.set(name, data), resize: async (_, width, format) => Buffer.from(`${width}${picture}${format}`),
  });
  return { snap, saved, counts };
}

test("shrinkPosters: points movies at two copies; one that fails or is missing is left alone", async () => {
  const { snap, saved, counts } = await run([movie(A, "small"), movie(B, "b-small"), movie("")], async (url) => reply(url === A));
  assert.deepEqual(counts, { reused: 0, made: 1, failed: 1 });
  assert.deepEqual(posters(snap.movies[0]), [500, 240].map((w) => `posters/${posterFile(A, w)}?v=${hash(`${w}webp`)}-${hash(`${w}avif`)}`));
  const redrawn = await run([movie(A)], async () => reply(true), "", "new");
  assert.notEqual(posters(redrawn.snap.movies[0])[0], posters(snap.movies[0])[0], "a new picture gets a new address");
  assert.deepEqual(posters(snap.movies[1]), [B, "b-small"]);
  assert.deepEqual(posters(snap.movies[2]), ["", ""]);
  // Every WebP the snapshot names has an AVIF twin: the page takes that for granted (avifSrcset).
  assert.deepEqual([...saved.keys()], [500, 240].flatMap((w) => [posterFile(A, w), posterFile(A, w, "avif")]));
});

test("shrinkPosters: published copies are reused without asking the chain", async () => {
  const asked = [];
  const { counts } = await run([movie(A), movie(A)], async (url) => { asked.push(url); return reply(true); }, "https://site.test/posters/");
  assert.deepEqual(counts, { reused: 1, made: 0, failed: 0 });
  assert.deepEqual(asked, [500, 240].flatMap((w) => ["webp", "avif"].map((f) => `https://site.test/posters/${posterFile(A, w, f)}`)));
});

test("shrinkPosters: a poster far bigger than any real one is left alone", async () => {
  const { snap, counts } = await run([movie(A)], async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(16e6) }));
  assert.deepEqual(counts, { reused: 0, made: 0, failed: 1 });
  assert.deepEqual(posters(snap.movies[0]), [A, ""]);
});

test("avifSrcset: only for the deploy's own copies", () => {
  const own = [{ url: "posters/0a1b-500w.webp", width: 500 }, { url: "posters/0a1b-240w.webp", width: 240 }];
  assert.equal(avifSrcset(own), "posters/0a1b-500w.avif 500w, posters/0a1b-240w.avif 240w");
  assert.equal(avifSrcset([{ url: "posters/0a1b-500w.webp?v=12-34", width: 500 }]), "posters/0a1b-500w.avif?v=12-34 500w");
  assert.equal(avifSrcset([...own, { url: A, width: 500 }]), "");
  assert.equal(avifSrcset([]), "");
});
