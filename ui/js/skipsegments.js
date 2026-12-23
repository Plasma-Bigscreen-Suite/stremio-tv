// Skip segments: the stretches of a video that the Skip button jumps past.
// A segment is { kind: 'intro' | 'recap' | 'credits', start, end } in seconds.
// Pure: no network, no storage, no DOM. A segment that looks wrong is
// dropped here, so the button never jumps somewhere surprising.

const MIN_LENGTH = 5;   // seconds; shorter than this is not worth a button
const END_MARGIN = 1;   // the button goes this long before a segment ends
const TICKS_PER_SECOND = 1e7; // Jellyfin counts in 100 ns ticks

// What a chapter is called when it is one of ours. The whole title has to
// match: "Ending" is the credits, "The Ending of an Era" is part of the film.
const CHAPTER_TITLES = [
  ['recap', /^(recap|previously(\s+on\b.*)?)$/],
  ['intro', /^(intro(duction)?|opening(\s+(credits|theme|titles))?|op(\s*\d+)?|title\s+sequence|(main\s+)?titles|theme(\s+song)?)$/],
  ['credits', /^((end(ing)?|closing)\s+credits|credits|ending(\s+theme)?|ed(\s*\d+)?|outro)$/],
];

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const usable = (duration) => finite(duration) && duration > 0;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// Which episode a timestamp service is asked about: only a series episode
// with an IMDb id ("tt0944947:1:2") can be looked up.
export function episodeRef(meta, videoId) {
  if (meta?.type !== 'series' || typeof videoId !== 'string') return null;
  const m = /^(tt\d+):(\d+):(\d+)$/.exec(videoId);
  return m ? { imdb: m[1], season: Number(m[2]), episode: Number(m[3]) } : null;
}

// The segment if it can be trusted, else null. With a known duration the
// end is held inside the video.
export function validSegment(seg, duration) {
  if (!isObject(seg) || !finite(seg.start) || !finite(seg.end) || seg.start < 0) return null;
  let { end } = seg;
  if (usable(duration)) {
    if (seg.start >= duration) return null;
    end = Math.min(end, duration);
  }
  if (end - seg.start < MIN_LENGTH) return null;
  return { kind: seg.kind, start: seg.start, end };
}

const keep = (list, duration) => list.map((seg) => validSegment(seg, duration)).filter(Boolean);

function chapterKind(title) {
  if (typeof title !== 'string') return null;
  const name = title.trim().toLowerCase().replace(/\s+/g, ' ');
  return CHAPTER_TITLES.find(([, pattern]) => pattern.test(name))?.[0] || null;
}

// mpv's chapter-list: [{ title, time }]. A chapter runs to the next one, the
// last to the end of the file.
export function segmentsFromChapters(chapters, duration) {
  if (!Array.isArray(chapters)) return [];
  const list = chapters.filter((c) => isObject(c) && finite(c.time)).sort((a, b) => a.time - b.time);
  const out = [];
  list.forEach((chapter, i) => {
    const kind = chapterKind(chapter.title);
    const end = i + 1 < list.length ? list[i + 1].time : duration;
    if (kind && !out.some((s) => s.kind === kind)) out.push({ kind, start: chapter.time, end });
  });
  return keep(out, duration);
}

// IntroDB: { intro, recap, outro }, each { start_ms, end_ms } or null.
export function segmentsFromIntroDb(json, duration) {
  if (!isObject(json)) return [];
  const out = [];
  for (const [field, kind] of [['intro', 'intro'], ['recap', 'recap'], ['outro', 'credits']]) {
    const part = json[field];
    if (isObject(part) && finite(part.start_ms) && finite(part.end_ms)) {
      out.push({ kind, start: part.start_ms / 1000, end: part.end_ms / 1000 });
    }
  }
  return keep(out, duration);
}

// Jellyfin media segments: { Items: [{ Type, StartTicks, EndTicks }] }.
const JELLYFIN_KINDS = { Intro: 'intro', Recap: 'recap', Outro: 'credits' };
export function segmentsFromJellyfin(json, duration) {
  if (!isObject(json) || !Array.isArray(json.Items)) return [];
  const out = [];
  for (const item of json.Items) {
    const kind = isObject(item) ? JELLYFIN_KINDS[item.Type] : null;
    if (kind && finite(item.StartTicks) && finite(item.EndTicks) && !out.some((s) => s.kind === kind)) {
      out.push({ kind, start: item.StartTicks / TICKS_PER_SECOND, end: item.EndTicks / TICKS_PER_SECOND });
    }
  }
  return keep(out, duration);
}

// Several sources, best first: each kind comes from the first source that has it.
export function mergeSegments(...lists) {
  const out = [];
  for (const list of lists) {
    for (const seg of Array.isArray(list) ? list : []) {
      if (!out.some((s) => s.kind === seg.kind)) out.push(seg);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// The segment playing at `time`, while there is still something left to skip.
export function activeSegment(segments, time) {
  if (!finite(time)) return null;
  return segments.find((seg) => seg.start <= time && time < seg.end - END_MARGIN) || null;
}

export function skipLabel(seg, hasNext) {
  if (seg.kind === 'credits') return hasNext ? 'Next episode' : 'Skip credits';
  return seg.kind === 'recap' ? 'Skip recap' : 'Skip intro';
}
