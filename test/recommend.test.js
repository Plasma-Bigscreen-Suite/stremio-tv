// node --test test/recommend.test.js
const test = require('node:test');
const assert = require('node:assert');

const fs = require('node:fs');
const path = require('node:path');

// The UI's modules are ES modules in a package without "type": load by content.
const source = fs.readFileSync(path.join(__dirname, '../ui/js/recommend.js'));
const load = () => import('data:text/javascript;base64,' + source.toString('base64'));

test('likes, dislikes and watching shape the taste', async () => {
  const { tasteProfile, likedGenres } = await load();
  const taste = tasteProfile(
    {
      'movie:a': { type: 'movie', time: 95, duration: 100, genres: ['Drama'] },
      'movie:b': { type: 'movie', time: 5, duration: 100, genres: ['Horror'] },
      'movie:c': { type: 'movie', time: 99, duration: 100, genres: ['Comedy'] },
    },
    {
      'movie:c': { value: -1, genres: ['Comedy'] },
      'movie:d': { value: 1, genres: ['Sci-Fi', 'Drama'] },
    });
  assert.strictEqual(taste.genres.Drama, 1);
  assert.strictEqual(taste.genres.Comedy, -3 / 4.5, 'a dislike overrides having finished it');
  assert.deepStrictEqual(likedGenres(taste), ['Drama', 'Sci-Fi', 'Horror']);
  assert.strictEqual(taste.titles, 4);
});

test('entries without genres use the lookup, or are left out', async () => {
  const { tasteProfile } = await load();
  const library = { 'movie:a': { type: 'movie', time: 95, duration: 100 }, 'movie:b': { type: 'movie', time: 95, duration: 100 } };
  const taste = tasteProfile(library, {}, (key) => (key === 'movie:a' ? ['Western'] : null));
  assert.deepStrictEqual(taste, { genres: { Western: 1 }, titles: 1 });
});

test('nothing watched or rated gives no taste', async () => {
  const { tasteProfile, likedGenres } = await load();
  assert.deepStrictEqual(likedGenres(tasteProfile({}, {})), []);
});

test('ranking prefers the fit, then the rating, and skips what was seen', async () => {
  const { rank } = await load();
  const taste = { genres: { Drama: 1, Horror: -1, Action: 0.4 } };
  const ranked = rank([
    { type: 'movie', id: 'horror', genres: ['Horror'], imdbRating: '9.0' },
    { type: 'movie', id: 'drama-ok', genres: ['Drama'], imdbRating: '6.5' },
    { type: 'movie', id: 'drama-great', genres: ['Drama'], imdbRating: '8.5' },
    { type: 'movie', id: 'seen', genres: ['Drama'], imdbRating: '9.9' },
    { type: 'movie', id: 'drama-great', genres: ['Drama'], imdbRating: '8.5' },
    { type: 'movie', id: 'mixed', genres: ['Drama', 'Horror'], imdbRating: '8.0' },
    { type: 'movie', id: 'bare' },
  ], taste, { seen: new Set(['movie:seen']), genre: 'Action' });
  assert.deepStrictEqual(ranked.map((m) => m.id), ['drama-great', 'drama-ok', 'bare', 'mixed', 'horror']);
});
