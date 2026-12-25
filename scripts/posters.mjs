#!/usr/bin/env node
// Shrink the posters for the published site. GSC serves PNGs (up to ~1 MB at 500 px wide), far more
// than the rest of the page put together. This makes copies of each poster next to the snapshot, in two
// widths, and points the snapshot at the WebP ones. Each has an AVIF twin of the same name, about 40%
// smaller, which the page offers to browsers that read it (avifSrcset in site/js/aggregator.js). Run by .github/workflows/pages.yml after snapshot.mjs.
//
//   node scripts/posters.mjs --snapshot _site/data/showtimes.v4.json --out _site/posters \
//     [--reuse https://edwardywy.github.io/52frames/posters/]
//
// Needs sharp (`npm ci`; only the deploy uses it).
// --reuse takes copies already published, so each poster is fetched from the chains only once. Copies
// are named after the poster's address: if a chain swaps the picture but keeps the address, run the
// workflow by hand, which makes them all again.
// A poster that can't be fetched or read keeps the chain's own address. Only the version 4 snapshot
// is changed; version 3 (which --reuse in snapshot.mjs reads back) keeps the original addresses.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { mapLimit } from "../site/js/aggregator.js";
import { MOVIE_FIELDS, SNAPSHOT_VERSION } from "../site/js/snapshot.js";

const WIDTHS = { poster_url: 500, poster_small_url: 240 }; // movie view and sharp phones; small cards
const FORMATS = ["webp", "avif"];
// AVIF 50 looks the same as WebP 78 (within 0.5 dB on a sample of posters).
const ENCODE = { webp: { quality: 78, effort: 6 }, avif: { quality: 50, effort: 4 } };
const MAX_BYTES = 15e6; // the chains' largest posters are ~1 MB
const MAX_PIXELS = 40e6;
const USER_AGENT = "Mozilla/5.0 (compatible; 52frames-showtimes/1.0; +https://edwardywy.github.io/52frames/)";

/** A copy's file name. The width in it is what the page puts in srcset (posterCandidates). */
export const posterFile = (url, width, format = "webp") => `${createHash("sha256").update(url).digest("hex").slice(0, 16)}-${width}w.${format}`;

/** The address of a copy, with the contents of it and its AVIF twin in "?v=": a new picture gets a new address (site/sw.js). */
const posterAddress = (url, width, copies) =>
  `posters/${posterFile(url, width)}?v=${FORMATS.map((format) => createHash("sha256").update(copies.get(posterFile(url, width, format))).digest("hex").slice(0, 6)).join("-")}`;

async function get(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error(`too big (${bytes.length} bytes)`);
  return bytes;
}

/**
 * Point a version 4 snapshot's movies at small copies, passing each file to `save(name, bytes)`.
 * `resize(bytes, width, format)` makes one copy. Returns how many posters were reused, made and failed.
 */
export async function shrinkPosters(snap, { resize, save, reuse = "", fetch: fetchImpl = globalThis.fetch, log = console.log }) {
  if (snap?.version !== SNAPSHOT_VERSION) throw new Error("not a version 4 snapshot");
  const big = MOVIE_FIELDS.indexOf("poster_url");
  const small = MOVIE_FIELDS.indexOf("poster_small_url");
  const source = (row) => row[big] || row[small];
  const urls = [...new Set(snap.movies.map(source))].filter((url) => /^https:\/\//.test(url));
  const counts = { reused: 0, made: 0, failed: 0 };
  const done = new Map(); // poster -> its copies by name

  const wanted = Object.values(WIDTHS).flatMap((width) => FORMATS.map((format) => ({ width, format })));

  await mapLimit(urls, 4, async (url) => {
    const names = wanted.map(({ width, format }) => posterFile(url, width, format));
    if (reuse) {
      try {
        const copies = await Promise.all(names.map((name) => get(new URL(name, reuse).href, fetchImpl)));
        copies.forEach((bytes, i) => save(names[i], bytes));
        done.set(url, new Map(copies.map((bytes, i) => [names[i], bytes])));
        counts.reused++;
        return;
      } catch {
        // Not published yet: make it.
      }
    }
    try {
      const original = await get(url, fetchImpl);
      const copies = await Promise.all(wanted.map(({ width, format }) => resize(original, width, format)));
      copies.forEach((bytes, i) => save(names[i], bytes));
      done.set(url, new Map(copies.map((bytes, i) => [names[i], bytes])));
      counts.made++;
    } catch (err) {
      counts.failed++;
      log(`  ! poster ${url}: ${err.message}`);
    }
  });

  for (const row of snap.movies) {
    const url = source(row);
    if (!done.has(url)) continue;
    row[big] = posterAddress(url, WIDTHS.poster_url, done.get(url));
    row[small] = posterAddress(url, WIDTHS.poster_small_url, done.get(url));
  }
  return counts;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const args = Object.fromEntries(
    process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
  );
  const { default: sharp } = await import("sharp");
  mkdirSync(args.out, { recursive: true });
  const snap = JSON.parse(readFileSync(args.snapshot, "utf8"));
  let bytes = 0;
  const counts = await shrinkPosters(snap, {
    reuse: args.reuse,
    resize: (original, width, format) => sharp(original, { limitInputPixels: MAX_PIXELS }).resize({ width })[format](ENCODE[format]).toBuffer(),
    save: (name, data) => {
      bytes += data.length;
      writeFileSync(join(args.out, name), data);
    },
  });
  // Last, once every copy it names is on disk.
  writeFileSync(args.snapshot, JSON.stringify(snap));
  console.log(`posters: ${counts.reused} reused, ${counts.made} made, ${counts.failed} left as they were (${(bytes / 1024).toFixed(0)} KB)`);
}
