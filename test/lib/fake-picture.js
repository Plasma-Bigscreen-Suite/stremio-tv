// The shell and the external player of docs/dv-player-ui-interface.md, as far as pixels go: takes the
// page's picture (a screenshot with a transparent background), finds the report that belongs to it by
// the number drawn into it, copies only what that report names, and lays the layers over a film.
//
// The pixels are handled in a process of their own (this file again): in the test's process, where
// coverage is measured, they would take minutes.
const { fork } = require('child_process');
const fs = require('fs');
const { PNG } = require('playwright-core/lib/utilsBundle');

// The number in a picture, or null where there is none.
function readMark(png, { x, y, cell }) {
  let mark = 0;
  for (let i = 0; i < 16; i++) {
    const at = ((y + i * cell + (cell >> 1)) * png.width + x + (cell >> 1)) * 4;
    if (png.data[at + 3] !== 255) return null;
    mark = mark * 2 + (png.data[at] >= 128 ? 1 : 0);
  }
  return mark;
}

// ---- in the test's process ----

class FakePlayer {
  constructor(page, width, height) {
    this.page = page;
    this.size = { width, height };
    const env = { ...process.env };
    delete env.NODE_V8_COVERAGE;
    this.pixels = fork(__filename, { env, serialization: 'advanced' });
  }

  ask(what, ...args) {
    return new Promise((resolve, reject) => {
      const lost = () => reject(new Error('the pixels\' process is gone'));
      this.pixels.once('message', (answer) => { this.pixels.off('exit', lost); resolve(answer); });
      this.pixels.once('exit', lost);
      this.pixels.send([what, this.size, ...args]);
    });
  }

  picture() { return this.page.screenshot({ omitBackground: true, animations: 'allow', caret: 'initial' }); }

  // One picture: true when it brought something new. None is taken while nothing was reported: on a slow
  // machine one costs seconds. The wait is long enough for the page to ask for its comparison (300 ms).
  async frame() {
    if (!this.owed && !(await this.page.evaluate(() => window.__fakePicture.reports.length))) {
      await this.page.waitForTimeout(250);
      return false;
    }
    const png = await this.picture();
    const { mark, newest } = await this.ask('take', png, await this.page.evaluate(() => window.__fakePicture.reports.splice(0)));
    this.owed = mark !== newest;
    if (mark === null) return false;
    await this.page.evaluate((m) => window.__fakePicture.taken(m), mark);
    return true;
  }

  // Until the page has nothing more to say. Resolves to the kinds of layer that show, and to what a
  // `check` found to differ.
  async settle() {
    for (let quiet = 0, n = 0; quiet < 2 && n < 30; n++) quiet = (await this.frame()) ? 0 : quiet + 1;
    return this.ask('shown');
  }

  // The layers over a film against the page in its window over the same film (see compare below).
  async against(files) { return this.ask('compare', await this.picture(), files); }

  // A player that knows nothing yet.
  forget() { return this.ask('forget'); }
  close() { this.pixels.kill(); }
}

// ---- in the other one ----

const state = { layers: new Map(), reports: [], applied: null, wrong: [], film: null };

function take(png, reports) {
  state.reports.push(...reports);
  const last = state.reports.at(-1);
  const mark = last && readMark(png, last.markAt);
  const report = state.reports.findLast((r) => r.mark === mark);
  const newest = last?.mark ?? null;
  if (!report || report === state.applied) return { mark: null, newest };
  state.applied = report;
  const old = state.layers;
  state.layers = new Map(report.layers.map((layer) => {
    const [x, y, w, h] = layer.rect;
    const before = old.get(layer.id);
    const pixels = layer.color ? null : String(before?.rect) === String(layer.rect) ? before.pixels : Buffer.alloc(w * h * 4);
    const copy = ([rx, ry, rw, rh], check) => {
      let differ = 0;
      for (let row = ry; row < ry + rh; row++) {
        const to = ((row - y) * w + rx - x) * 4, from = (row * png.width + rx) * 4;
        const line = png.data.subarray(from, from + rw * 4);
        if (check) for (let i = 0; i < line.length; i++) if (Math.abs(line[i] - pixels[to + i]) > 2) differ++;
        line.copy(pixels, to);
      }
      // Some edge of a round shape is drawn anew now and then: that is not a change.
      if (differ > 1000) state.wrong.push([layer.id, rx, ry, rw, rh, differ]);
    };
    for (const rect of [...(layer.dirty || []), ...(layer.live || []).map((l) => l.rect)]) copy(rect);
    for (const rect of layer.check || []) copy(rect, true);
    return [layer.id, { ...layer, pixels }];
  }));
  return { mark, newest };
}

// A still of a film: nothing uniform, so that a hole or a second blending shows.
function film({ width, height }) {
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 3;
      out[at] = 90 + 80 * Math.sin(x / 90);
      out[at + 1] = 110 + 90 * Math.sin(y / 70);
      out[at + 2] = 130 + 60 * Math.sin((x + y) / 110);
    }
  }
  return out;
}

// Lays pixels over what is there.
function blend(out, width, { rect: [x, y, w, h], stride, pixels, color, opacity }) {
  const solid = color && [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const at = ((row + y) * width + col + x) * 3, from = (row * stride + col) * 4;
      const a = opacity * (solid ? 1 : pixels[from + 3] / 255);
      if (a) for (let c = 0; c < 3; c++) out[at + c] = (solid ? solid[c] : pixels[from + c]) * a + out[at + c] * (1 - a);
    }
  }
  return out;
}

// over: pixels that differ by more than `step` of 255. Chromium draws the edge of a rounded or scaled shape a
// little differently from one repaint to the next, so a few are normal. blocks: squares of 8 x 8 whose mean
// differs by more than 3, which is a part that is missing, misplaced or drawn twice.
function compare(a, b, { width, height }, step = 2) {
  let over = 0;
  const blocks = [];
  for (let y = 0; y < height; y += 8) {
    for (let x = 0; x < width; x += 8) {
      const sum = [0, 0, 0];
      for (let row = y; row < y + 8; row++) {
        for (let col = x; col < x + 8; col++) {
          let most = 0;
          for (let c = 0; c < 3; c++) {
            const d = a[(row * width + col) * 3 + c] - b[(row * width + col) * 3 + c];
            sum[c] += d;
            most = Math.max(most, Math.abs(d));
          }
          if (most > step) over++;
        }
      }
      if (sum.some((d) => Math.abs(d) > 3 * 64)) blocks.push([x, y]);
    }
  }
  return { over, blocks };
}

function save(file, pixels, { width, height }) {
  const png = new PNG({ width, height });
  for (let i = 0, j = 0; j < pixels.length; i += 4, j += 3) {
    for (let c = 0; c < 3; c++) png.data[i + c] = Math.round(pixels[j + c]);
    png.data[i + 3] = 255;
  }
  fs.writeFileSync(file, PNG.sync.write(png));
}

const answers = {
  take: (size, png, reports) => take(PNG.sync.read(Buffer.from(png)), reports),
  shown: () => ({ kinds: [...state.layers.values()].filter((l) => l.opacity > 0).map((l) => l.kind), wrong: state.wrong }),
  compare: (size, shot, files) => {
    state.film ??= film(size);
    const over = [...state.layers.values()].reduce((out, l) => blend(out, size.width, { ...l, stride: l.rect[2] }), Float32Array.from(state.film));
    const png = PNG.sync.read(Buffer.from(shot));
    const window_ = blend(Float32Array.from(state.film), size.width, { rect: [0, 0, size.width, size.height], stride: png.width, pixels: png.data, opacity: 1 });
    if (files) [over, window_].forEach((pixels, i) => save(files[i], pixels, size));
    return compare(over, window_, size);
  },
  // Two files: what the television shows, and the window. The first was rounded to whole steps after each
  // of its layers, and up to four lie over each other.
  files: (size, television, window_) => {
    const [a, b] = [television, window_].map((file) => {
      const png = PNG.sync.read(fs.readFileSync(file));
      return blend(new Float32Array(size.width * size.height * 3), size.width, { rect: [0, 0, size.width, size.height], stride: png.width, pixels: png.data, opacity: 1 });
    });
    return compare(a, b, size, 3);
  },
  forget: () => { Object.assign(state, { layers: new Map(), reports: [], applied: null, wrong: [] }); },
};
if (require.main === module) process.on('message', ([what, ...args]) => process.send(answers[what](...args) ?? null));

module.exports = { FakePlayer, readMark };
