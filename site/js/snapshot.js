// The shared snapshot: a scheduled GitHub Action (scripts/snapshot.mjs) fetches every cinema for
// all published booking dates, about 4 times a day, and publishes one compact file, data/showtimes.v4.json. Browsers
// load that single file instead of calling GSC and TGV, so the load on the chains is the same
// however many people use the site, and switching dates or regions needs no further requests.
//
// To keep the file small, cinemas, movies and labels are stored once and each show is a row of
// numbers:  [day, cinema, movie, minute, experience, hall, soldOut]
// where minute counts from midnight of the business day (>= 1440 means after midnight).
// That is version 3. Version 4 (the one published now) packs the same rows tighter, about a
// quarter of the gzipped size: shows sharing a day, cinema and movie form one group, and `shows` is
// one flat list of numbers, per group:
//   dDay, dCinema, dMovie, count, then per show: dMinute, slot
// dDay is the change from the previous group's day; dCinema from its cinema (from 0 on a new day);
// dMovie from its movie (from 0 on a new cinema); dMinute from the previous show in the group
// (from 0 for its first). `slot` indexes `slots`: [experience, hall, soldOut], the labels as in v3.

import { addDays, makeShowtime } from "./models.js";
import { tgvCinemaName } from "./places.js";

export const SNAPSHOT_URL = "data/showtimes.v4.json";
/** Where version 3 is still published, for pages loaded before version 4. */
export const LEGACY_SNAPSHOT_URL = "data/showtimes.json";
/** Older than this, the snapshot is due a refresh: the page says how old it is, and a push re-fetches. */
export const SNAPSHOT_MAX_AGE_MS = 13 * 3600 * 1000;
/** Older than this, the page stops using it and fetches live instead (scheduled runs can be skipped for hours). */
export const SNAPSHOT_STALE_LIMIT_MS = 36 * 3600 * 1000;
/** How long to wait before trying a failed download once more. */
export const SNAPSHOT_RETRY_MS = 1500;
/** A refresh listing fewer than this share of a chain's cinemas (with shows) than before isn't published. */
export const SNAPSHOT_MIN_CINEMA_SHARE = 0.6;
export const SNAPSHOT_VERSION = 4;
/** Version 3, still published at the old address for pages loaded before version 4. */
export const LEGACY_SNAPSHOT_VERSION = 3;

export const MOVIE_FIELDS = [
  "chain",
  "movie_title",
  "duration_mins",
  "rating",
  "language",
  "booking_url",
  "poster_url",
  "poster_small_url",
  "subtitles",
  "info_url",
  "genres",
  "tags",
];
const CINEMA_FIELDS = ["chain", "cinema_id", "name", "region", "state", "hall_group", "latitude", "longitude"];

function table() {
  const index = new Map();
  const rows = [];
  return {
    rows,
    id(row) {
      const key = JSON.stringify(row);
      if (!index.has(key)) {
        index.set(key, rows.length);
        rows.push(row);
      }
      return index.get(key);
    },
  };
}

const minutesBetween = (businessDate, start) => {
  const days = Math.round((Date.parse(`${start.slice(0, 10)}T00:00:00Z`) - Date.parse(`${businessDate}T00:00:00Z`)) / 86400000);
  return days * 1440 + Number(start.slice(11, 13)) * 60 + Number(start.slice(14, 16));
};

/**
 * Pack days of results into the snapshot.
 * `days` is [{ date, showtimes, cinemas, errors }] as returned by collectShowtimes().
 */
export function encodeSnapshot(days, generatedAt) {
  return compactSnapshot(encodeRows(days, generatedAt));
}

/** Version 3: one row of numbers per show. */
function encodeRows(days, generatedAt) {
  const cinemas = table();
  const movies = table();
  const labels = table();
  const dates = table();
  const cinemaIds = new Map(); // "CHAIN|id|name" -> row index
  const out = { version: LEGACY_SNAPSHOT_VERSION, generated_at: generatedAt, days: [], errors: {}, cinemas: [], movies: [], labels: [], shows: [] };

  const cinemaRow = (c, place = {}) => {
    // GSC reuses a cinema code for its premium halls (e.g. 1 Utama and HLB Prestige 1 Utama),
    // so the name is part of the key.
    const key = `${c.chain}|${c.cinema_id}|${c.name}`;
    if (!cinemaIds.has(key)) {
      const row = CINEMA_FIELDS.map((f) => c[f] ?? (f === "latitude" || f === "longitude" ? null : ""));
      cinemaIds.set(key, cinemas.id(row));
    }
    const row = cinemas.rows[cinemaIds.get(key)];
    // TGV cinemas learn their location from the shows (map link per cinema).
    if (row[6] == null && place.latitude != null) {
      row[6] = place.latitude;
      row[7] = place.longitude;
    }
    return cinemaIds.get(key);
  };

  for (const day of days) {
    dates.id(day.date);
    for (const c of day.cinemas) cinemaRow(c);
    if (day.errors?.length) out.errors[day.date] = day.errors;
    for (const s of day.showtimes) {
      const cinema = cinemaRow(
        { chain: s.chain, cinema_id: s.cinema_id, name: s.cinema_name, region: s.region },
        { latitude: s.latitude, longitude: s.longitude },
      );
      out.shows.push([
        dates.id(s.business_date),
        cinema,
        movies.id(MOVIE_FIELDS.map((f) => s[f] ?? null)),
        minutesBetween(s.business_date, s.start),
        labels.id(s.experience),
        labels.id(s.hall),
        s.sold_out ? 1 : 0,
      ]);
    }
  }
  return Object.assign(out, { days: dates.rows, cinemas: cinemas.rows, movies: movies.rows, labels: labels.rows });
}

/** The shows of a packed snapshot (version 3 or 4) as version 3 rows: [day, cinema, movie, minute, experience, hall, soldOut]. */
export function snapshotRows(snap) {
  if (snap?.version === LEGACY_SNAPSHOT_VERSION) return snap.shows;
  if (snap?.version !== SNAPSHOT_VERSION) throw new Error("unknown snapshot version");
  const { shows, slots } = snap;
  const rows = [];
  let day = 0;
  let cinema = 0;
  let movie = 0;
  for (let i = 0; i < shows.length; ) {
    const dDay = shows[i++];
    const dCinema = shows[i++];
    const dMovie = shows[i++];
    const count = shows[i++];
    if (dDay) cinema = movie = 0;
    else if (dCinema) movie = 0;
    day += dDay;
    cinema += dCinema;
    movie += dMovie;
    let minute = 0;
    for (let n = 0; n < count; n++) {
      minute += shows[i++];
      const slot = slots[shows[i++]];
      if (slot === undefined) throw new Error("broken snapshot");
      rows.push([day, cinema, movie, minute, slot[0], slot[1], slot[2]]);
    }
  }
  return rows;
}

/** A packed snapshot (version 3 or 4) as version 4. */
export function compactSnapshot(snap) {
  if (snap?.version === SNAPSHOT_VERSION) return snap;
  const rows = snapshotRows(snap)
    .slice()
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
  const slotIds = new Map();
  const slots = [];
  const shows = [];
  let prev = [0, 0, 0];
  let countAt = -1;
  let minute = 0;
  for (const [day, cinema, movie, start, experience, hall, soldOut] of rows) {
    if (countAt < 0 || day !== prev[0] || cinema !== prev[1] || movie !== prev[2]) {
      const dDay = day - prev[0];
      const dCinema = cinema - (dDay ? 0 : prev[1]);
      const dMovie = movie - (dDay || dCinema ? 0 : prev[2]);
      shows.push(dDay, dCinema, dMovie, 0);
      countAt = shows.length - 1;
      prev = [day, cinema, movie];
      minute = 0;
    }
    const key = `${experience},${hall},${soldOut}`;
    if (!slotIds.has(key)) {
      slotIds.set(key, slots.length);
      slots.push([experience, hall, soldOut]);
    }
    shows.push(start - minute, slotIds.get(key));
    minute = start;
    shows[countAt]++;
  }
  return { ...snap, version: SNAPSHOT_VERSION, slots, shows };
}

/** A packed snapshot (version 3 or 4) as version 3, for pages loaded before version 4. */
export function legacySnapshot(snap) {
  if (snap?.version === LEGACY_SNAPSHOT_VERSION) return snap;
  const { slots, ...rest } = snap;
  return { ...rest, version: LEGACY_SNAPSHOT_VERSION, shows: snapshotRows(snap) };
}

const hm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Unpack the snapshot (version 3 or 4) into { days, errors, cinemas, showtimes } with the same shapes as live data. */
export function decodeSnapshot(snap) {
  const rows = snapshotRows(snap);
  const cinemas = snap.cinemas.map((row) => {
    const c = Object.fromEntries(CINEMA_FIELDS.map((f, i) => [f, row[i]]));
    // Snapshots made before TGV names were converted say "TGV 1 Utama": convert on the way in.
    if (c.chain === "TGV") c.name = tgvCinemaName(c.cinema_id, c.name, c.state);
    return c;
  });
  // Normalize titles and genres once per movie, then reuse the defaults for every screening.
  const movies = snap.movies.map((row) =>
    makeShowtime(Object.fromEntries(MOVIE_FIELDS.map((f, i) => [f, row[i]]))),
  );
  const starts = snap.days.map(() => new Map());
  const showtimes = rows.map(([day, cinemaIndex, movieIndex, minute, experience, hall, soldOut]) => {
    const businessDate = snap.days[day];
    const cinema = cinemas[cinemaIndex];
    const movie = movies[movieIndex];
    let start = starts[day].get(minute);
    if (start === undefined) {
      const date = minute >= 0 && minute < 1440 ? businessDate : addDays(businessDate, Math.floor(minute / 1440));
      start = `${date}T${hm(minute % 1440)}`;
      starts[day].set(minute, start);
    }
    return {
      ...movie, // genres and tags are shared with the movie's other shows: nothing changes them
      chain: cinema.chain,
      cinema_id: cinema.cinema_id,
      cinema_name: cinema.name,
      region: cinema.region,
      start,
      business_date: businessDate,
      experience: snap.labels[experience],
      hall: snap.labels[hall],
      sold_out: soldOut === 1,
      latitude: cinema.latitude,
      longitude: cinema.longitude,
    };
  });
  // `unique`: the builder already dropped repeated sessions (uniqueShows), so the page needn't.
  return { days: snap.days, errors: snap.errors || {}, cinemas, showtimes, generatedAt: snap.generated_at, unique: snap.unique === true };
}

/**
 * What a packed snapshot still has to come at `now`: how many cinemas and shows per chain ("TGV") and,
 * up to tomorrow, per chain and booking day ("TGV 2026-12-25").
 */
function showsAhead(snap, now) {
  const ahead = new Map();
  const tomorrow = now && addDays(now.slice(0, 10), 1);
  for (const [day, cinema, , minute] of snap ? snapshotRows(snap) : []) {
    const date = snap.days[day];
    if (now && `${addDays(date, Math.floor(minute / 1440))}T${hm(((minute % 1440) + 1440) % 1440)}` < now) continue;
    const chain = snap.cinemas[cinema][0];
    for (const key of date <= tomorrow ? [chain, `${chain} ${date}`] : [chain]) {
      if (!ahead.has(key)) ahead.set(key, { cinemas: new Set(), shows: 0 });
      ahead.get(key).cinemas.add(cinema);
      ahead.get(key).shows++;
    }
  }
  return ahead;
}

/**
 * Why a new packed snapshot shouldn't replace the published one: a chain has far fewer cinemas or
 * shows than before, in all or on a day up to tomorrow (its API answered with a short list, as GSC's has
 * done overnight). Only shows still to start at `now` ("2026-12-25T00:20", Malaysian time) count, in both.
 * Later days aren't checked one by one: a withdrawn preview there would block every refresh for weeks.
 * Returns the reasons, [] when the new one is fine.
 */
export function snapshotRegressions(previous, next, now = "", minShare = SNAPSHOT_MIN_CINEMA_SHARE) {
  const after = showsAhead(next, now);
  return [...showsAhead(previous, now)].flatMap(([key, before]) => {
    if (before.cinemas.size < 5) return [];
    const { cinemas, shows } = after.get(key) || { cinemas: new Set(), shows: 0 };
    if (cinemas.size < before.cinemas.size * minShare) return [`${key}: cinemas with shows ${cinemas.size}, down from ${before.cinemas.size}`];
    return shows < before.shows * minShare ? [`${key}: shows ${shows}, down from ${before.shows}`] : [];
  });
}

/**
 * Fetch and unpack the snapshot, or null when it's missing, broken or older than `maxAge`.
 * `stale` is true once it's past its refresh time: still shown, with its age.
 * With `keepExpired`, one older than `maxAge` comes back too, marked `expired`: the page shows it
 * at once (with its age) while it fetches live, instead of a blank page for the minutes that takes.
 * A failed download is tried once more after `retryMs`. `started` is a request already under way for
 * the first try (null when it failed).
 */
export async function loadSnapshot({ url = SNAPSHOT_URL, fetch: fetchImpl = globalThis.fetch, started = null, retryMs = SNAPSHOT_RETRY_MS, now = Date.now(), maxAge = SNAPSHOT_STALE_LIMIT_MS, keepExpired = false } = {}) {
  const read = async (request) => {
    const res = await request;
    if (!res?.ok) throw new Error("no snapshot");
    const snap = await res.json();
    const age = now - Date.parse(snap.generated_at);
    if (!Number.isFinite(age)) throw new Error("no snapshot date");
    if (age > maxAge) return keepExpired ? { ...decodeSnapshot(snap), stale: true, expired: true } : null;
    return { ...decodeSnapshot(snap), stale: age > SNAPSHOT_MAX_AGE_MS, expired: false };
  };
  const request = () => fetchImpl(url, { cache: "no-cache" });
  try {
    return await read(started ?? request());
  } catch {
    // Fetching live takes hundreds of requests to the chains: try the one file again first.
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
  try {
    return await read(request());
  } catch {
    return null; // No snapshot (local dev, first deploy, broken file): fetch live instead.
  }
}
