import assert from 'node:assert/strict';
import test from 'node:test';
import { box } from '../drawing/geometry.js';
import { TileCache } from '../raster/cache.js';
import { coveringTiles, rasterLevel } from '../raster/grid.js';
import { RasterQueue } from '../raster/queue.js';
import { compareSamples, TrialBook } from '../observe/trial.js';

test('tile boundaries are exclusive at the viewport bottom and right', () => {
  const paper = box(0, 0, 512, 512);
  const task = coveringTiles(box(-40, -10, 296, 266), paper, 0.5, 4);
  assert.deepEqual(task.map(item => item.key), ['4/0.5/0/0']);
  assert.equal(task[0].bytes, 128 * 128 * 4);
  assert.equal(rasterLevel(0.45, 2), 1);
});

test('cache evicts the least recently used surfaces and frees them once', () => {
  const released = [];
  const cache = new TileCache(12);
  const task = key => ({ key, bytes: 6 });
  for (const key of ['a', 'b']) {
    cache.retain(task(key), { release: () => released.push(key) });
  }
  assert.equal(cache.lookup('a').key, 'a');
  cache.retain(task('c'), { release: () => released.push('c') });
  assert.deepEqual(released, ['b']);
  assert.equal(cache.report().peak, 12);
  cache.resizeBudget(6);
  assert.deepEqual(released, ['b', 'a']);
  cache.clear();
  assert.equal(cache.bytes, 0);
  assert.deepEqual(released, ['b', 'a', 'c']);
});

test('new viewport requests preserve distinct tile coordinates and mark origin', () => {
  const cache = new TileCache(8);
  const queue = new RasterQueue();
  queue.reconcile([{ key: 'old' }, { key: 'shared' }], cache);
  queue.reconcile([{ key: 'shared' }, { key: 'new' }], cache);
  const work = queue.take(20);
  assert.deepEqual(work.map(item => [item.task.key, item.current]).sort(), [
    ['new', true], ['old', false], ['shared', true]
  ]);
});

function sample(overrides = {}) {
  return {
    drawing: 'exchange',
    edition: 1,
    frame: 10,
    backend: 'offscreen',
    level: 1,
    needed: 4,
    displayed: 4,
    acquired: true,
    status: '成图',
    notes: [],
    camera: { center: { x: 3198, y: 2000 }, zoom: 1, width: 900, height: 600, ratio: 1 },
    cache: { bytes: 100 },
    trail: { summary: { totalMs: 20, workMedianMs: 4, newlyDrawn: 4 } },
    ...overrides
  };
}

test('waiting and matching samples compare cleanly', () => {
  assert.equal(compareSamples(null, null).status, 'waiting');
  const report = compareSamples(sample(), sample({
    frame: 22,
    camera: { center: { x: 3198, y: 2000 }, zoom: 1, width: 900, height: 600, ratio: 1 },
    cache: { bytes: 130 },
    trail: { summary: { totalMs: 6, workMedianMs: 1, newlyDrawn: 0 } }
  }));
  assert.equal(report.status, 'comparable');
  assert.equal(report.newTiles, -4);
});

test('trials reject distinct drawings and repeated frame references', () => {
  const report = compareSamples(sample(), sample({ drawing: 'gallery' }));
  assert.equal(report.status, 'incompatible');
  assert.ok(report.notes.includes('两条记录来自不同纸样'));
  assert.ok(compareSamples(sample(), sample()).notes.includes('两条记录引用了同一帧'));
});

test('trials reject level changes, edition changes and mismatched views', () => {
  const shifted = { center: { x: 848, y: 816 }, zoom: 1, width: 900, height: 600, ratio: 1 };
  assert.ok(compareSamples(sample(), sample({ level: 2 })).notes
    .some(note => note.startsWith('换档')));
  assert.ok(compareSamples(sample(), sample({ edition: 5 })).notes
    .some(note => note.startsWith('换版')));
  assert.ok(compareSamples(sample(), sample({ camera: shifted })).notes
    .includes('两次取样的工位或视野不同'));
  assert.ok(compareSamples(sample(), sample({ backend: 'dom' })).notes
    .includes('栅格后端不同（offscreen / dom）'));
});

test('trials reject samples that did not form or did not start from empty residency', () => {
  const report = compareSamples(
    sample({ status: '未成图', notes: ['驻留容量不足，画面未能补齐'] }),
    sample({ frame: 30, status: '未复用', notes: ['暖样仍在绘制新图块，未能只复用驻留'] })
  );
  assert.equal(report.status, 'incompatible');
  assert.ok(report.notes[0].startsWith('冷样未成图（驻留容量不足'));
  assert.ok(report.notes[1].startsWith('暖样未复用'));
});

test('trial book acquires a cold sample from empty residency and a warm sample from reuse', () => {
  const book = new TrialBook();
  const context = { drawing: 'exchange', edition: 1, station: 'joint' };
  book.beginCold(context);
  const first = {
    sequence: 1, drawing: 'exchange', edition: 1, workMs: 8, resident: { count: 0 },
    needed: 4, visible: 0, pending: 4, tiles: [{ key: 'a' }], backend: 'offscreen',
    level: 1, camera: sample().camera, stageBytes: 10, cache: { bytes: 100 }
  };
  assert.equal(book.observe(first), null);
  const done = {
    ...first, sequence: 2, resident: { count: 4 }, needed: 4, visible: 4,
    pending: 0, tiles: [], workMs: 3
  };
  const finished = book.observe(done);
  assert.equal(finished.sample.status, '成图');
  assert.equal(book.slots.cold.trail.summary.newlyDrawn, 1);

  book.beginWarm(context);
  const warmDone = book.observe({ ...done, sequence: 3, workMs: 2, resident: { count: 4 } });
  assert.equal(warmDone.sample.status, '成图');
  assert.equal(book.comparison().status, 'comparable');
});

test('trial book discards an acquisition whose conditions changed mid-way', () => {
  const book = new TrialBook();
  const context = { drawing: 'exchange', edition: 1, station: 'joint' };
  book.beginCold(context);
  const frame = {
    drawing: 'exchange', edition: 1, workMs: 8, resident: { count: 0 },
    needed: 4, visible: 2, pending: 2, tiles: [{ key: 'a' }], backend: 'offscreen',
    level: 1, camera: sample().camera, stageBytes: 10, cache: { bytes: 100 }
  };
  assert.equal(book.observe({ ...frame, sequence: 1 }), null);
  const shifted = { center: { x: 848, y: 816 }, zoom: 1, width: 900, height: 600, ratio: 1 };
  const outcome = book.observe({ ...frame, sequence: 2, camera: shifted });
  assert.equal(outcome.status, '未成图');
  assert.match(outcome.rejected, /视野移动/);
  assert.equal(book.slots.cold.status, '未成图');
});

test('trial book reports reasons instead of recording unusable samples', () => {
  const book = new TrialBook();
  const context = { drawing: 'exchange', edition: 1, station: 'joint' };
  book.beginCold(context);
  const busy = {
    sequence: 1, drawing: 'exchange', edition: 1, workMs: 8, resident: { count: 2 },
    needed: 4, visible: 0, pending: 4, tiles: [{ key: 'a' }], backend: 'offscreen',
    level: 1, camera: sample().camera, stageBytes: 10, cache: { bytes: 100 }
  };
  const rejected = book.observe(busy);
  assert.equal(rejected.rejected, '冷样未从空驻留开始');
  assert.equal(book.slots.cold.status, '未成图');

  book.beginWarm(context);
  const drawn = book.observe({ ...busy, sequence: 2, resident: { count: 2 } });
  assert.match(drawn.rejected, /未驻留|绘制新图块/);
  assert.equal(book.slots.warm.status, '未复用');
  assert.equal(book.comparison().status, 'incompatible');
});

