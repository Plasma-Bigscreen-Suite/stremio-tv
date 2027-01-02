// The rectangles of ui/js/picture.js: what is cut, what is left, and device pixels.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../ui/js/picture.js');
const area = (rects) => rects.reduce((sum, [, , w, h]) => sum + w * h, 0);

test('intersect gives the common part, or null', async () => {
  const { intersect } = await load();
  assert.deepEqual(intersect([0, 0, 10, 10], [5, 6, 10, 10]), [5, 6, 5, 4]);
  assert.equal(intersect([0, 0, 10, 10], [10, 0, 5, 5]), null);
  assert.equal(intersect([0, 0, 10, 10], [0, 20, 5, 5]), null);
});

test('subtract leaves everything around the holes, once', async () => {
  const { subtract, intersect } = await load();
  assert.deepEqual(subtract([0, 0, 10, 10], []), [[0, 0, 10, 10]]);
  assert.deepEqual(subtract([0, 0, 10, 10], [[20, 20, 5, 5]]), [[0, 0, 10, 10]]);
  assert.deepEqual(subtract([0, 0, 10, 10], [[-1, -1, 20, 20]]), []);
  const holes = [[2, 2, 3, 3], [4, 4, 10, 3]];
  const left = subtract([0, 0, 10, 10], holes);
  assert.equal(area(left), 100 - 9 - 18 + 1);
  assert.ok(left.every((r) => holes.every((h) => !intersect(r, h))));
});

test('disjoint covers the same area without overlaps', async () => {
  const { disjoint, intersect } = await load();
  const out = disjoint([[0, 0, 10, 10], [5, 5, 10, 10], [1, 1, 2, 2]]);
  assert.equal(area(out), 175);
  out.forEach((a, i) => out.slice(i + 1).forEach((b) => assert.equal(intersect(a, b), null)));
});

test('toDevice rounds outwards and stays within the picture', async () => {
  const { toDevice } = await load();
  const tv = { scale: 2.25, width: 3840, height: 2160 };
  assert.deepEqual(toDevice({ left: 0, top: 703.1, width: 1707, height: 256.9 }, [0, 0, 0, 0], tv), [0, 1581, 3840, 579]);
  assert.deepEqual(toDevice({ left: 100, top: 100, width: 10, height: 10 }, [1, 2, 3, 4], tv), [216, 222, 36, 33]);
  assert.equal(toDevice({ left: 2000, top: 0, width: 10, height: 10 }, [0, 0, 0, 0], tv), null);
});

test('without the shell\'s part there is nothing to do, and nothing is reduced', async () => {
  const { initPicture, pictureActive, isCalm } = await load();
  initPicture(null);
  assert.equal(pictureActive(), false);
  assert.equal(isCalm('menu'), false);
});
