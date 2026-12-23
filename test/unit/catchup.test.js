// Can the connection keep up with the stream? (ui/js/catchup.js)
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../ui/js/catchup.js');
const MBIT = 1e6;

test('a connection faster than the stream keeps up without waiting', async () => {
  const { estimateCatchUp, describeCatchUp, hopeless } = await load();
  const e = estimateCatchUp({ rateBps: 20 * MBIT, bitrateBps: 8 * MBIT, remainingS: 3600, durationS: 3600 });
  assert.deepEqual({ keepsUp: e.keepsUp, neededS: e.neededS, waitS: e.waitS, fits: e.fits }, { keepsUp: true, neededS: 0, waitS: 0, fits: true });
  assert.equal(e.ratio, 2.5);
  // the largest file of this length that plays through: 90% of the rate
  assert.equal(e.maxBytes, (20 * MBIT * 0.9 / 8) * 3600);
  assert.equal(describeCatchUp(e), 'keeps up (connection 2.5× the bitrate)');
  assert.equal(hopeless(e), false);
});

test('a slower connection needs the shortfall buffered first', async () => {
  const { estimateCatchUp, describeCatchUp, hopeless } = await load();
  // half the bitrate, 100 s left, 10 s buffered: 50 s short, minus the 10
  const e = estimateCatchUp({ rateBps: 4 * MBIT, bitrateBps: 8 * MBIT, remainingS: 100, bufferedS: 10 });
  assert.equal(e.keepsUp, false);
  assert.equal(e.neededS, 40);
  assert.equal(e.waitS, 80); // banking half a second per second
  assert.equal(e.fits, true); // cache size unknown: assume it fits
  assert.equal(e.maxBytes, 0); // no duration, no size advice
  assert.equal(describeCatchUp(e), 'after 80 s more buffering');
  assert.equal(hopeless(e), false);
});

test('a long wait is called out and is worth interrupting for', async () => {
  const { estimateCatchUp, describeCatchUp, hopeless, WAIT_LIMIT_S } = await load();
  const e = estimateCatchUp({ rateBps: 4 * MBIT, bitrateBps: 8 * MBIT, remainingS: 3600 });
  assert.ok(e.waitS > WAIT_LIMIT_S);
  assert.equal(describeCatchUp(e), 'only after waiting 60 min; try a smaller stream');
  assert.equal(hopeless(e), true);
});

test('what the cache cannot hold never catches up', async () => {
  const { estimateCatchUp, describeCatchUp, hopeless } = await load();
  // 8 Mbit/s stream, 10 MB cache: 10 s of video at most
  const e = estimateCatchUp({ rateBps: 7 * MBIT, bitrateBps: 8 * MBIT, remainingS: 800, cacheBytes: 10e6 });
  assert.equal(e.neededS, 100);
  assert.equal(e.fits, false);
  assert.equal(describeCatchUp(e), 'never — it would need 2 min buffered, more than the cache holds; try a smaller stream');
  assert.equal(hopeless(e), true);
});

test('no data arriving never catches up', async () => {
  const { estimateCatchUp, describeCatchUp, hopeless } = await load();
  const e = estimateCatchUp({ rateBps: 0, bitrateBps: 8 * MBIT, remainingS: 100 });
  assert.equal(e.waitS, Infinity);
  assert.equal(describeCatchUp(e), 'never — no data is arriving');
  assert.equal(hopeless(e), true);
});

test('unknown bitrate, position or rate gives no estimate', async () => {
  const { estimateCatchUp, describeCatchUp, hopeless } = await load();
  assert.equal(estimateCatchUp({ rateBps: 1, bitrateBps: 0, remainingS: 10 }), null);
  assert.equal(estimateCatchUp({ rateBps: 1, bitrateBps: 5, remainingS: 0 }), null);
  assert.equal(estimateCatchUp({ rateBps: null, bitrateBps: 5, remainingS: 10 }), null);
  assert.equal(describeCatchUp(null), '');
  assert.equal(hopeless(null), false);
});

test('durations read as seconds, minutes, hours', async () => {
  const { fmt } = await load();
  assert.equal(fmt(Infinity), '∞');
  assert.equal(fmt(89.4), '89 s');
  assert.equal(fmt(90), '2 min');
  assert.equal(fmt(5399), '90 min');
  assert.equal(fmt(5400), '1.5 h');
});

test('the rate meter averages the last samples taken while downloading', async () => {
  const { RateMeter } = await load();
  const meter = new RateMeter(3);
  assert.equal(meter.bps, null);
  meter.add(undefined);
  meter.add({ 'raw-input-rate': 'fast' });
  meter.add({ 'raw-input-rate': 1000, idle: true }); // a full cache reads nothing
  assert.equal(meter.count, 0);
  [100, 200, 300, 400].forEach((rate) => meter.add({ 'raw-input-rate': rate }));
  assert.equal(meter.count, 3);
  assert.equal(meter.bps, ((200 + 300 + 400) / 3) * 8);
});

test('the stream bitrate is the file average when its size is known', async () => {
  const { streamBitrate } = await load();
  assert.equal(streamBitrate({ 'file-size': 1e9, duration: 1000, 'video-bitrate': 1 }), 8e6);
  assert.equal(streamBitrate({ 'video-bitrate': 5e6, 'audio-bitrate': 5e5 }), 5.5e6);
  assert.equal(streamBitrate({ 'file-size': 0, duration: 100 }), null);
});

test('a stream far slower than the connection has been is slow at its source', async () => {
  const { slowSource } = await load();
  // the connection has carried 100 Mbit; this 40 Mbit stream arrives at 20
  assert.equal(slowSource({ rateBps: 20 * MBIT, bitrateBps: 40 * MBIT, bestBps: 100 * MBIT }), true);
  // nothing arriving at all
  assert.equal(slowSource({ rateBps: 0, bitrateBps: 40 * MBIT, bestBps: 100 * MBIT }), true);
  // the connection has never been fast enough for this stream: it is too big
  assert.equal(slowSource({ rateBps: 20 * MBIT, bitrateBps: 40 * MBIT, bestBps: 30 * MBIT }), false);
  // close to the connection's best: that is the connection's speed today
  assert.equal(slowSource({ rateBps: 30 * MBIT, bitrateBps: 40 * MBIT, bestBps: 50 * MBIT }), false);
  // nothing known about the connection, the stream or the rate
  assert.equal(slowSource({ rateBps: 20 * MBIT, bitrateBps: 40 * MBIT, bestBps: 0 }), false);
  assert.equal(slowSource({ rateBps: 20 * MBIT, bitrateBps: null, bestBps: 100 * MBIT }), false);
  assert.equal(slowSource({ rateBps: null, bitrateBps: 40 * MBIT, bestBps: 100 * MBIT }), false);
});
