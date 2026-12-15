import { movieGroupKey, normalizeLanguage, normalizeTitle } from './models.js?v=38';
import { summarizeMovies } from './aggregator.js?v=38';

// Asked once per show (~40k) on every grid build, over a few dozen distinct labels: remember each.
const concertLabels = new Map();
const concertLabel = label => {
  let yes = concertLabels.get(label);
  if (yes === undefined) concertLabels.set(label, (yes = /\bconcerts?\b/i.test(label)));
  return yes;
};
export const isConcert = show => (show.genres || []).some(concertLabel) || (show.tags || []).some(concertLabel);
export const overnightLabel = show => `${show.start.slice(11, 16)}${show.start.slice(0, 10) > show.business_date ? ' +1' : ''}`;
const screeningDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export function screeningLabel(date, today) {
  if (date === today) return 'Showing now';
  return `Next screening: ${screeningDate.format(new Date(`${date}T00:00:00Z`))}`;
}
export function browseMovies(shows, { today, sort = 'shows' }) {
  const movies = summarizeMovies(shows.filter(s => s.business_date >= today));
  for (const movie of movies) {
    movie.nextDate = movie.shows.reduce((day, s) => s.business_date < day ? s.business_date : day, movie.shows[0].business_date);
  }
  return sortMovies(movies, sort);
}

function sortMovies(movies, sort) {
  return movies.sort((a, b) => {
    if (sort === 'shows' && a.showCount !== b.showCount) return b.showCount - a.showCount;
    if (sort !== 'shows' && sort !== 'title' && a.nextDate !== b.nextDate) return a.nextDate.localeCompare(b.nextDate);
    return a.title.localeCompare(b.title);
  });
}

// Only the earliest screening of each distinct set of card details can supply
// the poster, runtime, rating or chain information. Keep all sessions for counts.
function sameDetails(a, b) {
  return a.chain === b.chain && a.movie_title === b.movie_title && a.language === b.language &&
    a.duration_mins === b.duration_mins && a.rating === b.rating && a.info_url === b.info_url &&
    a.poster_url === b.poster_url && a.poster_small_url === b.poster_small_url && a.subtitles === b.subtitles;
}

// "chain|cinema" per show, without building the string ~40k times.
const venueNames = new Map();
function venueOf(show) {
  let byName = venueNames.get(show.chain);
  if (!byName) venueNames.set(show.chain, (byName = new Map()));
  let venue = byName.get(show.cinema_name);
  if (venue === undefined) byName.set(show.cinema_name, (venue = `${show.chain}|${show.cinema_name}`));
  return venue;
}

export function createMovieSearch(shows, today, titles) {
  const groups = new Map();
  for (const show of shows) {
    if (show.business_date < today) continue;
    const key = movieGroupKey(show);
    let group = groups.get(key);
    if (!group) {
      group = { shows: [], examples: [], last: 0, venues: new Set(), variants: new Map(), nextDate: show.business_date };
      groups.set(key, group);
    }
    group.shows.push(show);
    group.venues.add(venueOf(show));
    if (show.business_date < group.nextDate) group.nextDate = show.business_date;
    const { examples, variants } = group;
    if (!variants.has(show.movie_title)) variants.set(show.movie_title, show.movie_title.toLowerCase());
    // Bound comparisons for live results with individually allocated subtitle arrays. Shows of one
    // movie mostly match the example the previous one matched: try that first.
    let index = -1;
    if (examples.length < 8) {
      index = sameDetails(examples[group.last] || {}, show) ? group.last : examples.findIndex(s => sameDetails(s, show));
    }
    if (index === -1) {
      group.last = examples.push(show) - 1;
    } else {
      group.last = index;
      if (show.start < examples[index].start) examples[index] = show;
    }
  }
  // Preserve input order for ties between chains screening at the same time.
  const selected = new Set([...groups.values()].flatMap(group => group.examples));
  const examples = shows.filter(show => selected.has(show));
  const entries = summarizeMovies(examples).map(movie => {
    const { shows, variants, venues, nextDate } = groups.get(movie.key);
    movie.shows = shows;
    movie.showCount = shows.length;
    movie.cinemaCount = venues.size;
    movie.nextDate = nextDate;
    const language = movie.language.toLowerCase();
    movie.title = titles?.get(movie.key) || movie.title;
    return { movie, variants, venues, language, words: language.split(/[\s/]+/) };
  });

  return (query, sort = 'shows') => {
    const raw = query.trim().toLowerCase();
    const key = normalizeTitle(query);
    const lang = normalizeLanguage(raw).toLowerCase();
    const movies = [];
    const cinemas = new Set();
    for (const { movie, variants, venues, language, words } of entries) {
      const byLanguage = raw.length >= 2 && language && (lang === language || language.startsWith(raw) || words.some(w => w.startsWith(raw)));
      if (raw && !byLanguage && !(key && movie.shows[0].movie_key.includes(key))) {
        let matches = 0;
        for (const title of variants.values()) if (title.includes(raw)) matches++;
        if (!matches) continue;
        if (matches < variants.size) {
          const subset = movie.shows.filter(s => variants.get(s.movie_title).includes(raw));
          const [partial] = browseMovies(subset, { today });
          partial.title = movie.title;
          movies.push(partial);
          for (const s of subset) cinemas.add(`${s.chain}|${s.cinema_name}`);
          continue;
        }
      }
      movies.push(movie);
      for (const venue of venues) cinemas.add(venue);
    }
    return { movies: sortMovies(movies, sort), cinemaCount: cinemas.size };
  };
}
