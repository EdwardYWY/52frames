import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeShowtime, normalizeGenres } from '../../site/js/models.js';
import { createMovieSearch, browseMovies, isConcert, listedDates, screeningLabel, overnightLabel } from '../../site/js/browse.js';

const show = (title, day, time = '20:00', extra = {}) => makeShowtime({ movie_title: title, business_date: day, start: `${day}T${time}`, ...extra });
test('earliest sort uses booking day, today A–Z then advance dates A–Z', () => {
  const shows = [show('Zebra', '2026-10-14', '09:00'), show('Alpha', '2026-10-14', '23:00'), show('Later', '2026-12-16'), show('Beta', '2026-10-15'), show('Old', '2026-10-13')];
  assert.deepEqual(browseMovies(shows, { now: '2026-10-14', sort: 'time' }).map(m => m.title), ['Alpha', 'Zebra', 'Beta', 'Later']);
  assert.equal(screeningLabel('2026-10-14', '2026-10-14'), 'Showing now');
  assert.equal(screeningLabel('2026-12-16', '2026-10-14'), 'Next screening: 16 Dec 2026');
});
test('concert classification keeps musicals and ordinary live/fan events', () => {
  assert.equal(isConcert({ genres: ['Concert'] }), true);
  assert.equal(isConcert({ genres: ['Live Event'], tags: ['Concert / Live'] }), true);
  assert.equal(isConcert({ genres: ['Musical'] }), false);
  assert.equal(isConcert({ genres: ['Live Event', 'Action'], tags: ['Fans Party'] }), false);
});
test('compound and repeated genres from both chains collapse into unique labels', () => {
  assert.deepEqual(normalizeGenres(['Action Adventure', 'Action', 'Adventure', 'Sci-Fi']), ['Action', 'Adventure', 'Sci-Fi']);
  assert.deepEqual(normalizeGenres(['Musical', 'Drama and Romance', 'Drama']), ['Musical', 'Drama', 'Romance']);
});
test('midnight retains previous booking date and adds +1 in previews', () => {
  const late = show('Doomsday', '2026-12-16', '00:05', { start: '2026-12-17T00:05' });
  assert.equal(overnightLabel(late), '00:05 +1');
  assert.equal(browseMovies([late], { now: '2026-10-14' })[0].nextDate, '2026-12-16');
  assert.equal(overnightLabel(show('Day', '2026-12-16')), '20:00');
});

test('search keeps chain-specific title matches, language aliases and distinct cinema counts', () => {
  const today = '2026-10-14';
  const regular = show('River', today, '21:00', { language: 'CAN', chain: 'GSC', cinema_name: 'North' });
  const tagged = show('River (IMAX)', '2026-10-15', '00:15', {
    movie_key: regular.movie_key, language: 'Cantonese', chain: 'TGV', cinema_name: 'North', start: '2026-10-16T00:15',
  });
  const search = createMovieSearch([regular, tagged, { ...regular, start: '2026-10-14T23:00' },
    show('Past', '2026-10-13'), show('Garden', today, '16:00', { language: 'Hindi' })], today);
  for (const query of ['can', 'Cantonese', 'river']) {
    const result = search(query);
    assert.equal(result.cinemaCount, 2);
    assert.equal(result.movies.length, 1);
    assert.equal(result.movies[0].showCount, 3);
  }
  assert.equal(search('ind').movies.length, 0);
  assert.equal(search('past').movies.length, 0);
  const special = search('imax');
  assert.equal(special.cinemaCount, 1);
  assert.equal(special.movies[0].nextDate, '2026-10-15');
  assert.deepEqual(special.movies[0].shows, [tagged]);
  assert.deepEqual(search('', 'title').movies.map(m => m.title), ['Garden', 'River']);
  assert.equal(search('').movies[0].showCount, 3);
});

test('indexed cards keep the earliest metadata, including ties and later subtitle information', () => {
  const today = '2026-10-14';
  const one = show('River', today, '22:00', { chain: 'GSC', rating: 'P12', poster_url: 'first' });
  const two = { ...one, start: '2026-10-14T12:00', rating: 'U', poster_url: 'second' };
  const shows = [one, two, { ...one, start: two.start }, { ...one, subtitles: ['BM'] }];
  const [expected] = browseMovies(shows, { now: today });
  const [actual] = createMovieSearch(shows, today)('').movies;
  assert.deepEqual({ ...actual, shows: expected.shows }, expected);
});

test('after midnight, the night before\'s late shows stay listed until they start', () => {
  const night = '2026-12-24';
  const evening = show('Evening', night, '21:00');
  const late = show('Late', night, '00:15', { start: '2026-12-25T00:15' });
  const later = show('Later', night, '01:30', { start: '2026-12-25T01:30' });
  const morning = show('Morning', '2026-12-25', '10:00');
  const titlesAt = now => createMovieSearch([evening, late, later, morning], now)('', 'time').movies.map(m => m.title);
  assert.deepEqual(titlesAt('2026-12-24T23:59'), ['Evening', 'Late', 'Later', 'Morning']);
  assert.deepEqual(titlesAt('2026-12-25T00:00'), ['Late', 'Later', 'Morning'], 'the evening is over, the late shows are not');
  assert.deepEqual(titlesAt('2026-12-25T00:15'), ['Late', 'Later', 'Morning'], 'starting this minute');
  assert.deepEqual(titlesAt('2026-12-25T00:16'), ['Later', 'Morning']);
  assert.deepEqual(titlesAt('2026-12-25T01:31'), ['Morning']);
  assert.equal(screeningLabel(night, '2026-12-25'), 'Showing now', 'a late show still to come is not a past "next screening"');
});

test("listedDates: last night's date goes once its last late show has started", () => {
  const byDate = new Map([
    ['2026-12-25', [show('River', '2026-12-25', '10:00')]],
    ['2026-12-24', [show('River', '2026-12-24', '21:00'), show('River', '2026-12-24', '01:30', { start: '2026-12-25T01:30' })]],
  ]);
  assert.deepEqual(listedDates(byDate, '2026-12-25T01:30'), ['2026-12-24', '2026-12-25']);
  assert.deepEqual(listedDates(byDate, '2026-12-25T01:31'), ['2026-12-25']);
  assert.deepEqual(listedDates(byDate, '2026-12-25T01:00', s => s.start.endsWith('21:00')), [], 'the filter and the clock apply to the same show');
});
