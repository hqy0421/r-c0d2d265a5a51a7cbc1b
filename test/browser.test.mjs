import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { startServer } from '../tools/static.mjs';
import { click, choose, loadInputFile, openChromium, stageReady, until } from './chromium.mjs';

test('Chromium draws real paper, changes backend, and downloads verifiable artifacts', { timeout: 40000 }, async t => {
  const requests = [];
  const server = await startServer(0, pathname => requests.push(pathname));
  t.after(() => server.close());
  const browser = await openChromium();
  t.after(() => browser.close());
  await browser.navigate(server.url + '/');
  assert.ok(await stageReady(browser));
  const info = await browser.evaluate(`({
    pixels: document.querySelector('#sheet-stage').width,
    backend: document.querySelector('#frame-marker').textContent,
    marks: performance.getEntriesByName('raster-tile-press:frame').length
  })`);
  assert.ok(info.pixels > 600 && info.marks > 0);
  assert.match(info.backend, /OffscreenCanvas/);

  await choose(browser, 'backend', 'dom');
  await until(() => browser.evaluate("document.querySelector('#frame-marker').textContent.includes('HTML Canvas')"));
  await click(browser, 'select-active');
  await until(() => browser.evaluate("document.querySelector('#frame-marker').textContent.includes('定位活动线')"));
  await stageReady(browser);
  assert.match(await browser.evaluate("document.querySelector('#selection').textContent"), /J-04/);
  await click(browser, 'nudge');
  await until(() => browser.evaluate("document.querySelector('#frame-marker').textContent.includes('移动')"));
  await stageReady(browser);
  assert.match(await browser.evaluate("document.querySelector('#view-state').textContent"), /R2/);

  await click(browser, 'sample-frame');
  await click(browser, 'trace');
  const samplePath = await browser.getDownload(name => name === 'raster-frames.json');
  const sample = await until(async () => {
    try {
      return JSON.parse(await readFile(samplePath, 'utf8'));
    } catch {
      return null;
    }
  });
  assert.equal(sample.savedFrame.edition, 2);
  assert.ok(sample.savedFrame.trail.frames.some(value => value.tiles.length > 0));

  await choose(browser, 'scope', 'drawing');
  await click(browser, 'print');
  const pngPath = await browser.getDownload(name => name === 'press-exchange-r2-field.png');
  const png = await readFile(pngPath);
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 800);
  await click(browser, 'receipt');
  const receiptPath = await browser.getDownload(name => name.endsWith('-proof.json'));
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.equal(receipt.sheet.edition, 2);
  assert.equal(receipt.image.bytes, png.length);

  await browser.navigate(server.url + '/?station=inspection');
  await until(() => browser.evaluate("Boolean(document.querySelector('#proof-file'))"));
  await loadInputFile(browser, '#proof-file', pngPath);
  const inspected = await until(() => browser.evaluate("document.querySelector('#inspection-result').textContent"));
  assert.match(inspected, /press-exchange-r2-field\.png/);
  assert.match(inspected, /1200 × 800 px/);
  assert.equal(await browser.evaluate("document.querySelector('#inspection-status').textContent"), '尺寸相符');
  assert.ok(requests.includes('/raster/engine.js'));
  assert.deepEqual(browser.exceptions, []);
  t.diagnostic(browser.revision.product + ', ' + info.pixels + ' px stage, proof PNG ' + png.length + ' bytes');
});

test('cold and warm samples at one station compare; changed conditions are reported', { timeout: 60000 }, async t => {
  const server = await startServer(0);
  t.after(() => server.close());
  const browser = await openChromium();
  t.after(() => browser.close());
  const status = () => browser.evaluate("document.querySelector('#trace-status').textContent");
  const result = () => browser.evaluate("document.querySelector('#trial-result').textContent");
  const slots = () => browser.evaluate("document.querySelector('#trial-slots').textContent");
  const applied = async pattern => until(async () => {
    const value = await status();
    return pattern.test(value) ? value : null;
  }, 20000);

  await browser.navigate(server.url + '/');
  assert.ok(await stageReady(browser));
  await browser.evaluate("document.querySelector('[data-station=\"joint\"]').click()");
  assert.ok(await stageReady(browser));

  await click(browser, 'sample-cold');
  const coldMessage = await applied(/已记录冷样|冷样未/);
  assert.match(coldMessage, /已记录冷样/);
  assert.doesNotMatch(await slots(), /冷样空/);
  await click(browser, 'sample-warm');
  assert.match(await applied(/已记录暖样|暖样未/), /已记录暖样/);
  const report = await result();
  assert.match(report, /^状态可对照/);
  assert.match(await slots(), /冷样.*成图/);
  assert.match(await slots(), /暖样.*成图/);

  await click(browser, 'trace');
  const path = await browser.getDownload(name => name === 'raster-frames.json');
  const packet = await until(async () => {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return null;
    }
  });
  assert.equal(packet.format, 'raster-tile-press/frames-2');
  assert.equal(packet.trials.cold.acquired, true);
  assert.equal(packet.trials.warm.acquired, true);
  assert.ok(packet.trials.cold.trail.summary.newlyDrawn > 0);
  assert.equal(packet.trials.warm.trail.summary.newlyDrawn, 0);
  assert.equal(packet.comparison.status, 'comparable');

  // Changing the resolution level between samples must be called out, not compared.
  await click(browser, 'sample-cold');
  await applied(/已记录冷样|冷样未/);
  await click(browser, 'zoom-in');
  assert.ok(await stageReady(browser));
  await click(browser, 'sample-warm');
  await applied(/已记录暖样|暖样未/);
  assert.match(await result(), /换档/);
  assert.doesNotMatch(await result(), /^状态可对照/);
  assert.deepEqual(browser.exceptions, []);
});
