// The shell and the external player of docs/dv-player-ui-interface.md, as far as pixels go: takes the
// page's picture (a screenshot with a transparent background), finds the report that belongs to it by
// the number drawn into it, copies only what that report names, and lays the layers over a film.
const { PNG } = require('playwright-core/lib/utilsBundle');

async function picture(page) {
  return PNG.sync.read(await page.screenshot({ omitBackground: true, animations: 'allow', caret: 'initial' }));
}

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

class FakePlayer {
  constructor(page) {
    this.page = page;
    this.layers = new Map(); // id -> { ...report's layer, pixels }
    this.wrong = [];         // what a `check` found to differ
  }

  // One picture: true when it brought something new.
  async frame() {
    const png = await picture(this.page);
    const reports = await this.page.evaluate(() => window.__fakePicture.reports.splice(0));
    this.reports = [...(this.reports || []), ...reports];
    const last = this.reports.at(-1);
    const mark = last && readMark(png, last.markAt);
    const report = this.reports.findLast((r) => r.mark === mark);
    if (!report || report === this.applied) return false;
    this.applied = report;
    for (const id of [...this.layers.keys()]) if (!report.layers.some((l) => l.id === id)) this.layers.delete(id);
    for (const layer of report.layers) {
      const [x, y, w, h] = layer.rect;
      const old = this.layers.get(layer.id);
      const keep = old && String(old.rect) === String(layer.rect);
      const pixels = layer.color ? null : keep ? old.pixels : Buffer.alloc(w * h * 4);
      const copy = ([rx, ry, rw, rh], compare) => {
        let differ = 0;
        for (let row = ry; row < ry + rh; row++) {
          const to = ((row - y) * w + rx - x) * 4, from = (row * png.width + rx) * 4;
          const line = png.data.subarray(from, from + rw * 4);
          if (compare) for (let i = 0; i < line.length; i++) if (Math.abs(line[i] - pixels[to + i]) > 2) differ++;
          line.copy(pixels, to);
        }
        // Some edge of a round shape is drawn anew now and then: that is not a change.
        if (differ > 1000) this.wrong.push([layer.id, rx, ry, rw, rh, differ]);
      };
      for (const rect of [...(layer.dirty || []), ...(layer.live || []).map((l) => l.rect)]) copy(rect);
      for (const rect of layer.check || []) copy(rect, true);
      this.layers.set(layer.id, { ...layer, pixels });
    }
    await this.page.evaluate((m) => window.__fakePicture.taken(m), mark);
    return true;
  }

  // Until the page has nothing more to say.
  async settle() {
    for (let quiet = 0, n = 0; quiet < 2 && n < 30; n++) quiet = (await this.frame()) ? 0 : quiet + 1;
  }

  // The film with the layers over it, as they are once their fades are over.
  over(film, width) {
    const out = Float32Array.from(film);
    for (const { rect: [x, y, w, h], color, opacity, pixels } of this.layers.values()) {
      if (!opacity) continue;
      const solid = color && [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const at = ((row + y) * width + col + x) * 3, from = (row * w + col) * 4;
          const a = opacity * (solid ? 1 : pixels[from + 3] / 255);
          if (a) for (let c = 0; c < 3; c++) out[at + c] = (solid ? solid[c] : pixels[from + c]) * a + out[at + c] * (1 - a);
        }
      }
    }
    return out;
  }
}

// A still of a film: nothing uniform, so that a hole or a second blending shows.
function film(width, height) {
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

// The page in its window over the same film.
async function inWindow(page, under, width, height) {
  const png = await picture(page);
  const out = Float32Array.from(under);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 3, from = (y * png.width + x) * 4, a = png.data[from + 3] / 255;
      if (a) for (let c = 0; c < 3; c++) out[at + c] = png.data[from + c] * a + out[at + c] * (1 - a);
    }
  }
  return out;
}

// over: pixels that differ by more than 2 of 255. Chromium draws the edge of a rounded or scaled shape a
// little differently from one repaint to the next, so a few are normal. blocks: squares of 8 x 8 whose mean
// differs by more than 3, which is a part that is missing, misplaced or drawn twice.
function compare(a, b, width) {
  const height = a.length / 3 / width;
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
          if (most > 2) over++;
        }
      }
      if (sum.some((d) => Math.abs(d) > 3 * 64)) blocks.push([x, y]);
    }
  }
  return { over, blocks };
}

function save(file, pixels, width, height) {
  const png = new PNG({ width, height });
  for (let i = 0, j = 0; j < pixels.length; i += 4, j += 3) {
    for (let c = 0; c < 3; c++) png.data[i + c] = Math.round(pixels[j + c]);
    png.data[i + 3] = 255;
  }
  require('fs').writeFileSync(file, PNG.sync.write(png));
}

module.exports = { FakePlayer, readMark, picture, film, inWindow, compare, save };
