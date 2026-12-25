#!/usr/bin/env node
// Build the shared snapshot: GSC and TGV movies across all published booking dates,
// in one compact file. Run by .github/workflows/pages.yml about 4 times a day.
//
//   node scripts/snapshot.mjs --out _site/data/showtimes.v4.json --legacy-out _site/data/showtimes.json
//   node scripts/snapshot.mjs --out ... --reuse https://edwardywy.github.io/52frames/data/showtimes.json
//   node scripts/snapshot.mjs --out ... --reuse <url> --reuse-hours 2 --guard <url>
//
// --out gets the compact version 4 the page reads; --legacy-out the same shows as version 3, for
// pages loaded before version 4 (their JavaScript is cached for minutes after a deploy).
// --reuse and --guard read either version.
// --reuse copies the published snapshot instead of fetching (used when a push redeploys the site,
// so code changes don't add load on the chains); it fetches only if that copy is missing or older
// than --reuse-hours (13 by default).
// --guard compares the new snapshot with the published one and fails, publishing nothing, when a
// chain lists far fewer cinemas or shows than before. It also keeps the published shows of requests that
// failed. --force 1 does neither: it publishes what the chains answered.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import { mapLimit, uniqueShows } from "../site/js/aggregator.js";
import { todayMyt } from "../site/js/models.js";
import { GSC, findGscSlug, gscMovieSlugs, parseGscSubtitles } from "../site/js/providers.js";
import { SNAPSHOT_MAX_AGE_MS, compactSnapshot, decodeSnapshot, encodeSnapshot, legacySnapshot, snapshotRegressions } from "../site/js/snapshot.js";
import { parseXml } from "./xml.mjs";
import { collectCatalogue } from "../site/js/catalog.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
);
const out = args.out || "_site/data/showtimes.v4.json";
const legacyOut = args["legacy-out"];
const CONCURRENCY = 4; // gentler than the browser's 6; nobody is waiting on this
const MAX_REQUEST_ERRORS = 10; // more failed requests than this and the refresh isn't published

const USER_AGENT = "Mozilla/5.0 (compatible; 52frames-showtimes/1.0; +https://edwardywy.github.io/52frames/)";
const politeFetch = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, "user-agent": USER_AGENT } });

function writeFile(path, json) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, json);
  console.log(`wrote ${path} (${(json.length / 1024).toFixed(0)} KB)`);
}

/** Write a packed snapshot (either version): version 4 to --out, version 3 to --legacy-out. */
function write(snap) {
  writeFile(out, JSON.stringify(compactSnapshot(snap)));
  if (legacyOut) writeFile(legacyOut, JSON.stringify(legacySnapshot(snap)));
}

const reuseMaxAge = args["reuse-hours"] ? Number(args["reuse-hours"]) * 3600 * 1000 : SNAPSHOT_MAX_AGE_MS;

/** The published snapshot as packed JSON, or null when it can't be read. */
async function published(url) {
  try {
    const res = await fetch(url, { headers: { "cache-control": "no-cache" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = await res.json();
    decodeSnapshot(snap);
    return snap;
  } catch (err) {
    console.log(`can't read ${url}: ${err.message}; publishing without comparing`);
    return null;
  }
}

async function reuse(url) {
  try {
    const res = await fetch(url, { headers: { "cache-control": "no-cache" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = await res.json();
    decodeSnapshot(snap); // must be readable by this version of the site
    const age = Date.now() - Date.parse(snap.generated_at);
    if (age > reuseMaxAge) throw new Error(`too old (${Math.round(age / 3600000)} h)`);
    write(snap);
    console.log(`reused published snapshot from ${snap.generated_at}`);
    return true;
  } catch (err) {
    console.log(`can't reuse ${url}: ${err.message}; fetching instead`);
    return false;
  }
}

/**
 * GSC subtitles and movie page links: GSC's showtime data has neither, so read its public movie
 * pages, once per movie per run. A movie GSC doesn't link, or a page that fails, keeps
 * subtitles = null ("not known") rather than failing the snapshot.
 */
async function addGscMovieInfo(days) {
  const shows = days.flatMap((d) => d.showtimes).filter((s) => s.chain === "GSC");
  const titles = [...new Set(shows.map((s) => s.movie_title))];
  if (!titles.length) return;
  let slugs = [];
  try {
    const res = await politeFetch(`${GSC.siteUrl}/`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    slugs = gscMovieSlugs(await res.text());
  } catch (err) {
    console.log(`GSC homepage: ${err.message}; no GSC subtitles this run`);
    return;
  }
  const slugOf = new Map(titles.map((t) => [t, findGscSlug(t, slugs)]));
  const info = new Map(); // slug -> subtitles
  const wanted = [...new Set([...slugOf.values()].filter(Boolean))];
  await mapLimit(wanted, 2, async (slug) => {
    try {
      const res = await politeFetch(`${GSC.siteUrl}/movie/${slug}/`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      info.set(slug, parseGscSubtitles(await res.text()));
    } catch (err) {
      console.log(`  ! GSC movie page ${slug}: ${err.message}`);
    }
  });
  for (const s of shows) {
    const slug = slugOf.get(s.movie_title);
    if (!slug) continue;
    s.info_url = `${GSC.siteUrl}/movie/${slug}/`;
    if (info.has(slug)) s.subtitles = info.get(slug);
  }
  const unmatched = titles.filter((t) => !slugOf.get(t));
  console.log(`GSC movie pages: ${wanted.length} read for ${titles.length} titles` + (unmatched.length ? `; no page for: ${unmatched.join(", ")}` : ""));
}

/**
 * The shows a refresh publishes: what the chains answered, plus the published shows (packed, `before`) of
 * the requests that failed. Throws when that is far less than before. With `force`, only the answers.
 */
export function showsToPublish(result, before, { now, force = false }) {
  if (force || !before) return uniqueShows(result.showtimes);
  const kept = decodeSnapshot(before).showtimes.filter((s) => s.start >= now && result.unread(s));
  const shows = uniqueShows([...result.showtimes, ...kept]);
  const lost = snapshotRegressions(before, encodeSnapshot([{ date: now.slice(0, 10), cinemas: [], errors: [], showtimes: shows }], ""), now);
  if (lost.length) throw new Error(`not publishing, the new snapshot lost shows (run the workflow with "force" to publish anyway):\n${lost.join("\n")}`);
  return shows;
}

async function build() {
  const result = await collectCatalogue({ fetch: politeFetch, parseXml, concurrency: CONCURRENCY,
    onProgress: ({ done, total }) => { if (done % 50 === 0) console.log(`Catalogue: ${done}/${total}`); } });
  // A failed refresh must not publish an incomplete catalogue over the good one. A chain that
  // couldn't be read at all, or many failed requests, stops the refresh. A handful of failed
  // requests (out of ~1,200) doesn't: holding the whole refresh back for them lets the published
  // snapshot expire, and then every visitor's browser fetches every cinema itself (minutes).
  // showsToPublish keeps what those would have listed, and catches a chain answering with a short list.
  const fatal = result.errors.filter((e) => e.includes("could not load"));
  if (fatal.length || result.errors.length > MAX_REQUEST_ERRORS) throw new Error(result.errors.join('\n'));
  if (result.errors.length) console.log(`publishing despite ${result.errors.length} failed request(s):\n  ${result.errors.join("\n  ")}`);
  // Repeats are dropped here, once, and the file says so: each browser would otherwise spend
  // ~100 ms (on a phone) doing it on every visit.
  const before = args.guard ? await published(args.guard) : null;
  const now = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16); // in Malaysia
  result.showtimes = showsToPublish(result, before, { now, force: args.force === "1" || args.force === "true" });
  const dates = [...new Set([todayMyt(), ...result.showtimes.map(s => s.business_date)])].sort();
  const days = dates.map(date => ({ date, cinemas: result.cinemas, errors: [], showtimes: result.showtimes.filter(s => s.business_date === date) }));
  await addGscMovieInfo(days);
  const total = days.reduce((n, d) => n + d.showtimes.length, 0);
  // Every cinema failing (e.g. an API change) must not replace a good snapshot with an empty one.
  if (!total && days.every((d) => d.errors.length)) throw new Error("no showtimes at all, every day had errors");
  const snapshot = { ...encodeSnapshot(days, new Date().toISOString()), unique: true };
  write(snapshot);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href && !(args.reuse && (await reuse(args.reuse)))) await build();
