// The shared snapshot: a scheduled GitHub Action (scripts/snapshot.mjs) fetches every cinema for
// all published booking dates, every 6 hours, and publishes one compact file, data/showtimes.json. Browsers
// load that single file instead of calling GSC and TGV, so the load on the chains is the same
// however many people use the site, and switching dates or regions needs no further requests.
//
// To keep the file small, cinemas, movies and labels are stored once and each show is a row of
// numbers:  [day, cinema, movie, minute, experience, hall, soldOut]
// where minute counts from midnight of the business day (>= 1440 means after midnight).

import { addDays, makeShowtime } from "./models.js?v=32";
import { tgvCinemaName } from "./places.js?v=32";

export const SNAPSHOT_URL = "data/showtimes.json";
/** Older than this, the snapshot is due a refresh: the page says how old it is, and a push re-fetches. */
export const SNAPSHOT_MAX_AGE_MS = 13 * 3600 * 1000;
/** Older than this, the page stops using it and fetches live instead (scheduled runs can be skipped for hours). */
export const SNAPSHOT_STALE_LIMIT_MS = 36 * 3600 * 1000;
/** A refresh listing fewer than this share of a chain's cinemas (with shows) than before isn't published. */
export const SNAPSHOT_MIN_CINEMA_SHARE = 0.6;
export const SNAPSHOT_VERSION = 3;

const MOVIE_FIELDS = [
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
  const cinemas = table();
  const movies = table();
  const labels = table();
  const dates = table();
  const cinemaIds = new Map(); // "CHAIN|id|name" -> row index
  const out = { version: SNAPSHOT_VERSION, generated_at: generatedAt, days: [], errors: {}, cinemas: [], movies: [], labels: [], shows: [] };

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

const hm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Unpack the snapshot into { days, errors, cinemas, showtimes } with the same shapes as live data. */
export function decodeSnapshot(snap) {
  if (snap?.version !== SNAPSHOT_VERSION) throw new Error("unknown snapshot version");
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
  const showtimes = snap.shows.map(([day, cinemaIndex, movieIndex, minute, experience, hall, soldOut]) => {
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
      ...movie,
      genres: movie.genres.slice(),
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
  return { days: snap.days, errors: snap.errors || {}, cinemas, showtimes, generatedAt: snap.generated_at };
}

/** Per chain, how many cinemas have at least one show in a packed snapshot. */
function cinemasWithShows(snap) {
  const seen = new Set((snap?.shows || []).map((row) => row[1]));
  const counts = {};
  for (const index of seen) {
    const chain = snap.cinemas[index]?.[0];
    if (chain) counts[chain] = (counts[chain] || 0) + 1;
  }
  return counts;
}

/**
 * Why a new packed snapshot shouldn't replace the published one: a chain that had cinemas with
 * shows now has far fewer (its API answered with a short list, as GSC's has done overnight).
 * Returns one message per chain, [] when the new one is fine.
 */
export function snapshotRegressions(previous, next, minShare = SNAPSHOT_MIN_CINEMA_SHARE) {
  const before = cinemasWithShows(previous);
  const after = cinemasWithShows(next);
  return Object.entries(before)
    .filter(([chain, count]) => count >= 5 && (after[chain] || 0) < count * minShare)
    .map(([chain, count]) => `${chain}: cinemas with shows ${after[chain] || 0}, down from ${count}`);
}

/**
 * Fetch and unpack the snapshot, or null when it's missing, broken or older than `maxAge`.
 * `stale` is true once it's past its refresh time: still shown, with its age.
 * With `keepExpired`, one older than `maxAge` comes back too, marked `expired`: the page shows it
 * at once (with its age) while it fetches live, instead of a blank page for the minutes that takes.
 */
export async function loadSnapshot({ url = SNAPSHOT_URL, fetch: fetchImpl = globalThis.fetch, now = Date.now(), maxAge = SNAPSHOT_STALE_LIMIT_MS, keepExpired = false } = {}) {
  try {
    const res = await fetchImpl(url, { cache: "no-cache" });
    if (!res?.ok) return null;
    const snap = await res.json();
    const age = now - Date.parse(snap.generated_at);
    if (!Number.isFinite(age)) return null;
    if (age > maxAge) return keepExpired ? { ...decodeSnapshot(snap), stale: true, expired: true } : null;
    return { ...decodeSnapshot(snap), stale: age > SNAPSHOT_MAX_AGE_MS, expired: false };
  } catch {
    return null; // No snapshot (local dev, first deploy, broken file): fetch live instead.
  }
}
