import assert from "node:assert/strict";
import test from "node:test";

import { posterFile, shrinkPosters } from "../../scripts/posters.mjs";
import { MOVIE_FIELDS, SNAPSHOT_VERSION } from "../../site/js/snapshot.js";

const movie = (big, small = "") => MOVIE_FIELDS.map((f) => (f === "poster_url" ? big : f === "poster_small_url" ? small : ""));
const posters = (row) => [row[MOVIE_FIELDS.indexOf("poster_url")], row[MOVIE_FIELDS.indexOf("poster_small_url")]];
const A = "https://poster.gsc.com.my/a_big.jpg";
const B = "https://poster.gsc.com.my/b_big.jpg";
const reply = (ok) => ({ ok, status: ok ? 200 : 404, arrayBuffer: async () => new ArrayBuffer(4) });

async function run(movies, fetch, reuse) {
  const snap = { version: SNAPSHOT_VERSION, movies };
  const saved = new Map();
  const counts = await shrinkPosters(snap, {
    fetch, reuse, log: () => {}, save: (name, data) => saved.set(name, data), resize: async (_, width) => Buffer.from(String(width)),
  });
  return { snap, saved, counts };
}

test("shrinkPosters: points movies at two copies; one that fails or is missing is left alone", async () => {
  const { snap, saved, counts } = await run([movie(A, "small"), movie(B, "b-small"), movie("")], async (url) => reply(url === A));
  assert.deepEqual(counts, { reused: 0, made: 1, failed: 1 });
  assert.deepEqual(posters(snap.movies[0]), [`posters/${posterFile(A, 500)}`, `posters/${posterFile(A, 240)}`]);
  assert.deepEqual(posters(snap.movies[1]), [B, "b-small"]);
  assert.deepEqual(posters(snap.movies[2]), ["", ""]);
  assert.deepEqual([...saved.keys()], [posterFile(A, 500), posterFile(A, 240)]);
});

test("shrinkPosters: published copies are reused without asking the chain", async () => {
  const asked = [];
  const { counts } = await run([movie(A), movie(A)], async (url) => { asked.push(url); return reply(true); }, "https://site.test/posters/");
  assert.deepEqual(counts, { reused: 1, made: 0, failed: 0 });
  assert.deepEqual(asked, [500, 240].map((w) => `https://site.test/posters/${posterFile(A, w)}`));
});
