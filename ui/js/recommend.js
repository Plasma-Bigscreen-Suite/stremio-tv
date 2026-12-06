// Recommendations, worked out on the box from what the active profile has
// watched and rated. No account, no service: a taste profile per genre, and
// catalog titles ranked against it.
//
// Pure functions here (tested with node --test); the For You screen does the
// fetching.

const LIKE_WEIGHT = 3;       // a like or a dislike says the most
const FINISHED_WEIGHT = 1.5; // watched to the end
const WATCHING_WEIGHT = 0.6; // a good part of it
const SERIES_WEIGHT = 1.2;   // came back for more than a first look
const SAMPLED_WEIGHT = 0.2;  // started, not much more

// How much one library entry says about liking its genres.
export function watchWeight(entry) {
  const progress = entry.duration ? entry.time / entry.duration : 0;
  if (entry.type === 'series') return entry.nextVideoId || progress >= 0.5 ? SERIES_WEIGHT : WATCHING_WEIGHT;
  if (progress >= 0.9) return FINISHED_WEIGHT;
  if (progress >= 0.3) return WATCHING_WEIGHT;
  return SAMPLED_WEIGHT;
}

// { genres: { Drama: 0.8, Horror: -1, ... }, titles } — each genre between -1
// (disliked) and 1 (the favourite). A rating replaces what watching the same
// title said. `genresOf(key)` supplies genres for entries saved without them.
export function tasteProfile(library, ratings, genresOf = () => null) {
  const sums = {};
  let titles = 0;
  const add = (key, item, weight) => {
    const genres = (item.genres && item.genres.length ? item.genres : genresOf(key)) || [];
    if (!genres.length) return;
    titles++;
    for (const g of genres) sums[g] = (sums[g] || 0) + weight;
  };
  for (const [key, rating] of Object.entries(ratings || {})) add(key, rating, rating.value * LIKE_WEIGHT);
  for (const [key, entry] of Object.entries(library || {})) {
    if (ratings && ratings[key]) continue;
    add(key, entry, watchWeight(entry));
  }
  const max = Math.max(0, ...Object.values(sums).map(Math.abs));
  const genres = {};
  if (max > 0) for (const [g, v] of Object.entries(sums)) genres[g] = v / max;
  return { genres, titles };
}

// Genres worth recommending from, best first.
export function likedGenres(taste) {
  return Object.entries(taste.genres).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([g]) => g);
}

// How well a title fits: its genres against the taste (one disliked genre
// counts against it as much as a liked one for it), nudged by its IMDb
// rating so that, of two equal fits, the better-regarded one comes first.
export function scoreTitle(meta, taste) {
  const genres = Array.isArray(meta.genres) ? meta.genres : [];
  let fit = 0;
  for (const g of genres) fit += taste.genres[g] || 0;
  if (genres.length) fit /= Math.sqrt(genres.length);
  const rating = parseFloat(meta.imdbRating);
  return fit + (isFinite(rating) ? (rating - 6) * 0.08 : 0);
}

// Candidates ranked for the profile: nothing already watched or rated, no
// duplicates, best fit first. `genre` gives titles fetched for that genre a
// floor, since catalog entries often list no genres of their own.
export function rank(candidates, taste, { seen = new Set(), genre = null, limit = 60 } = {}) {
  const byKey = new Map();
  for (const meta of candidates) {
    const key = `${meta.type}:${meta.id}`;
    if (seen.has(key) || byKey.has(key)) continue;
    const withGenre = genre && !(meta.genres || []).length ? { ...meta, genres: [genre] } : meta;
    byKey.set(key, { meta, score: scoreTitle(withGenre, taste) });
  }
  return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.meta);
}
