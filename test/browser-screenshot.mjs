import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { BrowserLane } from '../mcp/browser.mjs';

// 8×8, два IDAT, фильтры 0–4. В области 6×6 две цветные полосы,
// зелёные пиксели справа и снизу изображают полосы прокрутки.
const rgb = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGUlEQVR4nGP4EKABQRoVHyCI4T8Dw38Gxg8BGgxg9oVDMwAAADJJREFUYKFxAsK40S7AwMDABOFgAuYKDREIa45ICoTxxqWDgYGBBZcOBpyWgyhsAKflAP+hHlj6Cu4rAAAAAElFTkSuQmCC';
const rgba = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAGUlEQVR4nGP4EKDxH4Y1Kj7AMQMUMoIkGKDAQuME4H8wLQAAAC5JREFUjMlwo10ATDPBRXAA5goNkQYYZ45IClzijUsHmGYhZAIDQUeCKTyAoCMBegswxv/y/kIAAAAASUVORK5CYII=';
const lane = new BrowserLane();
const tab = { browser: { source: 'agent', headless: false } };
const view = { pageX: 152, pageY: 360, clientWidth: 4, clientHeight: 4, scale: 1 };
const events = [], requests = [];
let data = rgb, ratio = 1.5, release;
lane.updateIndicator = async (target, point, status) => events.push(status);
// Первый запрос застревает до следующего, как при захвате фоновой вкладки.
lane.send = async (target, method, params) => {
  assert.equal(target, tab);
  if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: view };
  if (method === 'Runtime.evaluate') return { result: { value: ratio } };
  assert.equal(method, 'Page.captureScreenshot');
  requests.push(params);
  if (requests.length === 1) await new Promise(resolve => { release = resolve; });
  else release();
  return { data };
};

// Проверяем фактические пиксели выходного PNG, а не только объявленные размеры.
function checkImage(shot, size, scale) {
  assert.deepEqual([shot.width, shot.height, shot.cssScale], [size, size, scale]);
  const png = Buffer.from(shot.base64, 'base64');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
  const alpha = png[25] === 6 ? [255] : [];
  const raw = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const row = [0];
  for (let x = 0; x < size; x++) row.push(...(x < size / 2 ? [240, 80, 40] : [40, 120, 240]), ...alpha);
  assert.deepEqual(raw, Buffer.from(Array(size).fill(row).flat()));
}

try {
  const first = await lane.screenshot(tab, 0);
  assert.deepEqual(requests, [{ format: 'png' }, { format: 'png' }], 'Перекрывающиеся запросы CDP не должны менять поверхность через clip');
  assert.deepEqual(events, ["globalThis.__dshStatus('capture');", "globalThis.__dshStatus('captured');"]);
  checkImage(first, 4, 1);
  for (data of [rgb, rgba]) {
    for (ratio of [1, 1.5, 2]) {
      view.clientWidth = view.clientHeight = 6 / ratio;
      checkImage(await lane.screenshot(tab, 2), 2, 2 / view.clientWidth);
    }
  }
  ratio = 1;
  view.clientWidth = view.clientHeight = 8;
  assert.equal((await lane.screenshot(tab)).base64, rgba, 'При 1:1 PNG не перекодируется');
  view.clientWidth = 8 / 1.5;
  view.clientHeight = 6 / 1.5;
  ratio = 1.5;
  const fractional = await lane.screenshot(tab, 3);
  assert.deepEqual([fractional.width, fractional.height, fractional.cssScale], [3, 2, 0.5625]);
  // Моделируем широкую CSS-область и проверяем фактический предел по умолчанию.
  view.clientWidth = 1920;
  view.clientHeight = 1080;
  for (const limit of [undefined, 0, 890, 1600]) {
    const shot = await lane.screenshot(tab, limit);
    const w = limit === 0 ? 1920 : limit ?? 1600;
    assert.deepEqual([shot.width, shot.height, shot.cssScale], [w, Math.round(w * 9 / 16), w / 1920]);
  }
  data = 'AA==';
  await assert.rejects(lane.screenshot(tab));
  assert.equal(events.at(-1), "globalThis.__dshStatus('captured');");
  assert.ok(requests.every(params => !('clip' in params)));
  console.log('PASS снимки Chromium без clip: повтор, DPR, прокрутка, RGB/RGBA, округление и индикатор');
} finally { await lane.shutdown(); }
