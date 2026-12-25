// A refresh from the chains' answers to the shows it publishes: collectCatalogue, then showsToPublish.
import assert from "node:assert/strict";
import test from "node:test";

import { showsToPublish } from "../../scripts/snapshot.mjs";
import { parseXml } from "../../scripts/xml.mjs";
import { collectCatalogue } from "../../site/js/catalog.js";
import { makeShowtime } from "../../site/js/models.js";
import { encodeSnapshot } from "../../site/js/snapshot.js";

const IDS = ["PKL", "BU0", "KLC", "SW0", "MN0", "KP0"];
const TODAY = "2026-12-25";
const listing = (movie, date, start, ids = IDS) => ids.map((id) => ({ movie, date, start, id }));
const EVENING = [...listing("River", TODAY, `${TODAY}T10:00`), ...listing("River", TODAY, `${TODAY}T20:00`), ...listing("River", "2026-12-26", "2026-12-26T10:00")];
const LATE = [...listing("River", "2026-12-24", "2026-12-24T21:00"), ...listing("River", "2026-12-24", `${TODAY}T01:30`)];

/** What TGV answers when `rows` is all it lists. `broken(what, body)` makes a request fail. */
const tgv = (rows, broken = () => false, asked = []) => async (address, options = {}) => {
  const what = String(address).split("/").pop();
  const body = JSON.parse(options.body || "{}");
  asked.push(`${what} ${body.businessday || body.businessdate || ""}`.trim());
  if (broken(what, body)) return { ok: false, status: 500 };
  const unique = (values) => [...new Set(values)];
  const titles = unique(rows.map((r) => r.movie));
  const data = {
    getstatecinema: () => [{ value: "klangvalley", label: "Klang Valley", cinemas: IDS.map((cinemaid) => ({ cinemaid, name: cinemaid })) }],
    getmoviepagemovielist: () => ({ movielistinfo: [{ key: "nowselling" }, { key: "advance" }] }),
    nowselling: () => ({ movies: titles.filter((t) => t !== "Preview").map((t) => ({ recid: t, name: t })) }),
    advance: () => ({ movies: titles.filter((t) => t === "Preview").map((t) => ({ recid: t, name: t })) }),
    moviesession_getsessionbusinessdates: () => ({ businessdates: unique(rows.filter((r) => r.movie === body.movieid).map((r) => r.date)) }),
    moviesession_getmoviecinemas: () => ({ locations: [{ cinemaids: unique(rows.filter((r) => r.movie === body.movieid && r.date === body.businessday).map((r) => r.id)).map((cinemaid) => ({ cinemaid })) }] }),
    moviesession_get: () => ({
      movies: titles.map((t) => ({ recid: t, name: t })),
      businessday: { cinemas: [{ movies: titles.map((t) => ({ movieid: t, experiences: [{ sessions: rows
        .filter((r) => r.movie === t && r.id === body.cinemaid && r.date === body.businessdate)
        .map((r) => ({ showtimemy: r.start, businessdate: r.date, screenname: "Hall 1", experience: "2D" })) }] })) }] },
    }),
  }[what]();
  return { ok: true, json: async () => ({ success: true, results: data }) };
};

const collect = (fetch, time, chains = ["TGV"]) => collectCatalogue({ fetch, parseXml, chains, now: new Date(`${time}:00+08:00`) });
const pack = (shows) => encodeSnapshot([{ date: TODAY, cinemas: [], errors: [], showtimes: shows }], "x");
/** The published file, when the chain listed `rows` earlier that day. */
const published = async (rows, time = "2026-12-24T12:00") => pack((await collect(tgv(rows), time)).showtimes);

async function refresh(before, rows, { time = `${TODAY}T12:00`, broken, force } = {}) {
  const result = await collect(tgv(rows, broken), time);
  return showsToPublish(result, before, { now: time, force }).map((s) => `${s.movie_title} ${s.start} ${s.cinema_id}`).sort();
}
const names = (rows) => rows.map((r) => `${r.movie} ${r.start} ${r.id}`).sort();

test("a show the chain has withdrawn goes, however often the refresh runs", async () => {
  const before = await published([...EVENING, ...listing("Garden", TODAY, `${TODAY}T21:00`, ["PKL", "BU0"])]);
  assert.deepEqual(await refresh(before, EVENING), names(EVENING));
  // Also when an unrelated request fails.
  const broken = (what, body) => what === "moviesession_get" && body.cinemaid === "PKL" && body.businessdate === "2026-12-26";
  assert.deepEqual(await refresh(before, EVENING, { broken }), names(EVENING));
});

test("a failed date keeps that movie's published shows; other answers replace theirs", async () => {
  const garden = listing("Garden", TODAY, `${TODAY}T21:00`, ["PKL"]);
  const withdrawn = listing("Garden", TODAY, `${TODAY}T22:00`, ["PKL"]);
  const before = await published([...EVENING, ...garden, ...withdrawn]);
  const broken = (what, body) => what === "moviesession_getmoviecinemas" && body.movieid === "River" && body.businessday === TODAY;
  // Kept shows are those still to start. PKL's own list for today was read (for Garden), so it counts as it is.
  const ahead = EVENING.filter((r) => r.start >= `${TODAY}T12:00` || r.id === "PKL");
  assert.deepEqual(await refresh(before, [...EVENING, ...garden], { broken }), names([...ahead, ...garden]));
});

test("a movie whose dates, or a list whose movies, can't be read keeps its published shows", async () => {
  const preview = listing("Preview", "2026-12-26", "2026-12-26T22:00", ["PKL"]);
  const gone = listing("Garden", "2026-12-27", "2026-12-27T22:00", ["PKL"]);
  const before = await published([...EVENING, ...preview]);
  const noDates = (what, body) => what === "moviesession_getsessionbusinessdates" && body.movieid === "River";
  assert.deepEqual(await refresh(before, EVENING, { broken: noDates }), names(EVENING.filter((r) => r.start >= `${TODAY}T12:00`)));
  const noList = (what) => what === "advance";
  const alone = listing("Preview", "2026-12-28", "2026-12-28T22:00", ["PKL"]);
  assert.deepEqual(await refresh(await published([...EVENING, ...gone, ...alone]), [...EVENING, ...listing("Garden", "2026-12-26", "2026-12-26T12:00")], { broken: noList }),
    names([...EVENING, ...listing("Garden", "2026-12-26", "2026-12-26T12:00"), ...alone, ...gone].filter((r) => r.movie !== "Garden" || r.date === "2026-12-26")));
});

test("a cinema that doesn't answer at all keeps its published shows", async () => {
  const before = await published(EVENING);
  const broken = (what, body) => what === "moviesession_get" && body.cinemaid === "PKL";
  assert.deepEqual(await refresh(before, EVENING, { broken }), names(EVENING.filter((r) => r.id !== "PKL" || r.start >= `${TODAY}T12:00`)));
});

test("missing evening shows refuse the refresh, whatever the morning and tomorrow hold", async () => {
  const before = await published(EVENING);
  const short = EVENING.filter((r) => r.start !== `${TODAY}T20:00`);
  await assert.rejects(refresh(before, short), /TGV 2026-12-25: cinemas with shows 0, down from 6/);
  await assert.rejects(refresh(before, short, { time: `${TODAY}T09:00` }), /TGV 2026-12-25: shows 6, down from 12/);
  await assert.rejects(refresh(before, EVENING.filter((r) => r.id === "PKL")), /TGV: cinemas with shows 1, down from 6/);
  assert.deepEqual(await refresh(before, EVENING.slice(1)), names(EVENING.slice(1)), "one show fewer is fine");
  // Half a day's shows gone looks the same whether withdrawn or missing: refused, until force says it's right.
  const half = await published([...EVENING, ...listing("Garden", TODAY, `${TODAY}T21:00`)]);
  await assert.rejects(refresh(half, EVENING), /TGV 2026-12-25: shows 6, down from 12/);
  assert.deepEqual(await refresh(half, EVENING, { force: true }), names(EVENING));
});

test("force publishes exactly what the chains answered", async () => {
  const before = await published(EVENING);
  const short = EVENING.filter((r) => r.date !== TODAY);
  await assert.rejects(refresh(before, short), /down from/);
  assert.deepEqual(await refresh(before, short, { force: true }), names(short));
  const broken = (what, body) => what === "moviesession_get" && body.cinemaid === "PKL";
  assert.deepEqual(await refresh(before, short, { force: true, broken }), names(short.filter((r) => r.id !== "PKL")));
});

test("shortly before and after midnight: last night's late shows are asked for, not remembered", async () => {
  const rows = [...LATE, ...EVENING];
  const before = await published(rows);
  assert.deepEqual(await refresh(before, rows, { time: "2026-12-24T23:55" }), names(rows));
  assert.deepEqual(await refresh(before, rows, { time: `${TODAY}T00:20` }), names(rows));
  // One late show withdrawn, one cinema not answering.
  const fewer = rows.filter((r) => r.start !== `${TODAY}T01:30` || r.id !== "BU0");
  const broken = (what, body) => what === "moviesession_get" && body.cinemaid === "PKL" && body.businessdate === "2026-12-24";
  assert.deepEqual(await refresh(before, fewer, { time: `${TODAY}T00:20`, broken }), names(fewer.filter((r) => r.id !== "PKL" || r.start !== "2026-12-24T21:00")));
  // A chain that no longer answers for last night doesn't take its late shows off the page.
  await assert.rejects(refresh(before, EVENING, { time: `${TODAY}T00:20` }), /TGV 2026-12-24: cinemas with shows 0, down from 6/);
  assert.deepEqual(await refresh(before, EVENING, { time: `${TODAY}T01:31` }), names(EVENING), "all started");
});

test("the live fallback after midnight finds last night's late shows, until 6 am", async () => {
  const rows = [...LATE, ...EVENING];
  const datesAt = async (time) => [...new Set((await collect(tgv(rows), time)).showtimes.map((s) => s.business_date))].sort();
  assert.deepEqual(await datesAt(`${TODAY}T00:20`), ["2026-12-24", TODAY, "2026-12-26"]);
  assert.deepEqual(await datesAt(`${TODAY}T06:00`), [TODAY, "2026-12-26"]);
});

test("GSC: only the movie and date that failed keeps its published shows", async () => {
  const gsc = (times, broken) => async (address) => {
    const url = new URL(address);
    const [id, date] = [url.searchParams.get("parentid"), url.searchParams.get("oprndate")];
    if (id && broken?.(id, date)) return { ok: false, status: 500 };
    const titles = { 1: "River", 2: "(IMAX) River" };
    return {
      ok: true,
      json: async () => ({ Response: { Body: { Locations: [{ CinemaCode: "120", EpaymentName: "Mall", Region: "Klang Valley" }] } } }),
      text: async () => id
        ? `<locations parent_code="${id}" parent_title="${titles[id]}"><location id="120" hallgroup=""><child>${times.map((time) => `<show date="${date}" time="${time}" hname="${id}"/>`).join("")}</child></location></locations>`
        : `<films>${[1, 2].map((n) => `<parent code="${n}" title="${titles[n]}"><child><show opsdate="${TODAY}"/><show opsdate="2026-12-26"/></child></parent>`).join("")}</films>`,
    };
  };
  const time = `${TODAY}T12:00`;
  const before = pack((await collect(gsc(["2000", "2200"]), time, ["GSC"])).showtimes);
  const result = await collect(gsc(["2000"], (id, date) => id === "1" && date === TODAY), time, ["GSC"]);
  assert.equal(makeShowtime({ movie_title: "(IMAX) River" }).movie_key, "river", "the two share a card, not a request");
  assert.deepEqual(showsToPublish(result, before, { now: time }).map((s) => `${s.movie_title} ${s.start}`).sort(), [
    "(IMAX) River 2026-12-25T20:00", "(IMAX) River 2026-12-26T20:00", "River 2026-12-25T20:00", "River 2026-12-25T22:00", "River 2026-12-26T20:00"]);
});
