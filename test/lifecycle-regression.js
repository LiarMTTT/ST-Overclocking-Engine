import assert from 'node:assert/strict';
import { scanLifecycle } from '../src/telemetry/lifecycle.js';

function makeFrame({ source = '', srcdoc = '', inaccessible = false } = {}) {
  const doc = { querySelectorAll: () => source ? [{ textContent: source }] : [] };
  const records = [];
  let nextId = 1;
  let observer = null;
  class MockPerformanceObserver {
    constructor(callback) { this.callback = callback; observer = this; }
    observe() {}
    takeRecords() { return records.splice(0); }
    disconnect() { this.disconnected = true; }
  }
  const win = {
    document: doc,
    setInterval(callback, period) { return nextId++; },
    clearInterval(id) { return id; },
    setTimeout(callback, period) { return nextId++; },
    clearTimeout(id) { return id; },
    requestAnimationFrame(callback) { return nextId++; },
    cancelAnimationFrame(id) { return id; },
    PerformanceObserver: MockPerformanceObserver,
  };
  const frame = {
    isConnected: true,
    getAttribute: (name) => name === 'srcdoc' ? srcdoc : null,
    get contentWindow() { if (inaccessible) throw new Error('cross origin'); return win; },
    get contentDocument() { if (inaccessible) throw new Error('cross origin'); return doc; },
  };
  return { frame, win, emit(entry) { records.push(entry); }, getObserver: () => observer };
}

function chatWith(frame, frozen = false, topWin = null) {
  const mes = {
    isConnected: true,
    getAttribute: (name) => name === 'mesid' ? '42' : null,
    classList: { contains: (name) => name === 'mes' || (name === 'st-oce-frozen' && frozen) },
    querySelectorAll: (selector) => selector === 'iframe' ? [frame] : [],
  };
  return { children: [mes], contains: (node) => node === frame, ownerDocument: { defaultView: topWin } };
}

{
  const f = makeFrame();
  f.win.PerformanceObserver.supportedEntryTypes = ['longtask'];
  const scan = scanLifecycle({ chatEl: chatWith(f.frame), durationMs: 10 });
  const obs = f.getObserver();
  obs.callback({ getEntries: () => [{ name: 'same-origin-ancestor', duration: 900 }, { name: 'self', duration: 68 }] });
  const { rows: [row] } = await scan;
  assert.equal(row.maxTaskMs, 68);
  assert.equal(row.calls, 0, 'A long task alone cannot prove a callback ran');
  assert.ok(row.flags.includes('busy-callback'));
  assert.ok(obs.disconnected);
}

{
  const f = makeFrame({ source: 'setInterval(tick, 20); function tick(){ requestAnimationFrame(tick); }' });
  const chatEl = chatWith(f.frame, true, f.win);
  const originals = { interval: f.win.setInterval, raf: f.win.requestAnimationFrame };
  const scan = scanLifecycle({ chatEl, durationMs: 30 });
  assert.notEqual(f.win.setInterval, originals.interval, 'iframe API is temporarily observed');
  const id = f.win.setInterval(function tick() {}, 20);
  f.win.clearInterval(id);
  const redraw = () => {};
  f.win.requestAnimationFrame(redraw);
  f.win.requestAnimationFrame(redraw);
  f.emit({ scripts: [
    { invokerType: 'user-callback', invoker: 'Window.setInterval', window: f.win, duration: 62 },
    { invokerType: 'user-callback', invoker: 'Window.setInterval', window: {}, duration: 999 },
  ] });
  const result = await scan;
  assert.equal(f.win.setInterval, originals.interval, 'interval API restored');
  assert.equal(f.win.requestAnimationFrame, originals.raf, 'rAF API restored');
  assert.equal(f.getObserver().disconnected, true);
  assert.deepEqual(result.totals, { frames: 1, observed: 1, unavailable: 0, flagged: 1 });
  assert.equal(result.rows[0].floor, 42);
  assert.equal(result.rows[0].state, 'frozen');
  assert.equal(result.rows[0].intervals, 1);
  assert.equal(result.rows[0].rafLoops, 1);
  assert.equal(result.rows[0].calls, 1);
  assert.equal(result.rows[0].maxTaskMs, 62);
  assert.equal(result.rows[0].cleanup, 'observed');
  assert.deepEqual(result.rows[0].declared, { intervals: 1, rafLoops: 1, timeouts: 0, minPeriodMs: 20, hasCleanup: false });
  assert.deepEqual(result.rows[0].flags, ['limited', 'declared-short', 'short-period', 'busy-callback', 'offscreen-work', 'multiple-loops']);
  assert.deepEqual(Object.keys(result.rows[0]), [
    'floor', 'frame', 'access', 'state', 'declared', 'intervals', 'rafLoops', 'timeouts',
    'minPeriodMs', 'calls', 'maxTaskMs', 'cleanup', 'flags',
  ]);
  assert.ok(!JSON.stringify(result).includes('setInterval(tick'), 'no source text in result');
}

{
  const f = makeFrame({
    inaccessible: true,
    srcdoc: '<script>// setInterval(noop, 1)\nconst text = "requestAnimationFrame(fake)"; function tick(){setTimeout(tick,10)} function stop(){clearTimeout(id)}</script>',
  });
  const result = await scanLifecycle({ chatEl: chatWith(f.frame), durationMs: 0 });
  assert.equal(result.rows[0].access, 'static');
  assert.equal(result.rows[0].declared.intervals, 0, 'comment is not code');
  assert.equal(result.rows[0].declared.rafLoops, 0, 'string is not code');
  assert.equal(result.rows[0].declared.timeouts, 1, 'recursive timeout is a static signal');
  assert.equal(result.rows[0].declared.hasCleanup, true, 'static cleanup clue is recorded separately');
  assert.equal(result.rows[0].timeouts, 0, 'static signal is not copied to dynamic counts');
  assert.equal(result.rows[0].cleanup, 'unknown', 'static cleanup is not claimed as observed');
  assert.deepEqual(result.rows[0].flags, ['limited','declared-short'], 'recursive timeout is a code-only hint');
  assert.equal(result.rows[0].declared.minPeriodMs, 10);
}

{
  const f = makeFrame();
  const original = f.win.setInterval;
  const controller = new AbortController();
  const scan = scanLifecycle({ chatEl: chatWith(f.frame, false, f.win), durationMs: 1000, signal: controller.signal });
  controller.abort();
  await assert.rejects(scan, { name: 'AbortError' });
  assert.equal(f.win.setInterval, original, 'cancel restores iframe methods');
  assert.equal(f.getObserver().disconnected, true);
}

{
  const f = makeFrame();
  f.win.setInterval = function () { return 7; };
  f.win.requestAnimationFrame = function () { return 7; };
  const chatEl = chatWith(f.frame, false, f.win);
  const scan = scanLifecycle({ chatEl, durationMs: 20 });
  f.win.setInterval(() => {}, 200);
  f.win.requestAnimationFrame(() => {});
  f.win.cancelAnimationFrame(7);
  const result = await scan;
  assert.equal(result.rows[0].intervals, 1);
  assert.equal(result.rows[0].cleanup, 'pending', 'matching interval ID remains pending after rAF cancellation');
  assert.ok(!result.rows[0].flags.includes('offscreen-work'));
}

{
  const f = makeFrame();
  const chatEl = chatWith(f.frame, false, f.win);
  const scan = scanLifecycle({ chatEl, durationMs: 20 });
  f.win.setTimeout(() => {}, 5);
  chatEl.children[0].classList.contains = (name) => name === 'mes' || name === 'st-oce-frozen';
  const result = await scan;
  assert.equal(result.rows[0].state, 'frozen');
  assert.equal(result.rows[0].cleanup, 'unknown', 'a one-shot timeout is not reported as an uncleaned loop');
  assert.ok(!result.rows[0].flags.includes('offscreen-work'), 'later freeze does not retroactively mark work offscreen');
}

{
  const f = makeFrame({ source: [
    'function setup() { function tick() { setTimeout(tick, 30) } tick(); }',
    'const step = () => { requestAnimationFrame(step) };',
    'const repeat = () => setTimeout(repeat, 18);',
    'setInterval(() => render(1, 2), 750);',
    'setInterval(tick, 1000 / 60);',
    'const html = `setInterval(noop, 2) ${(() => { setInterval(tick, 20) })()}`;',
    'setTimeout(step, 4);',
  ].join('\n') });
  const row = (await scanLifecycle({ chatEl: chatWith(f.frame), durationMs: 0 })).rows[0];
  assert.deepEqual(row.declared, { intervals: 3, rafLoops: 1, timeouts: 2, minPeriodMs: 18, hasCleanup: false });
  assert.equal(row.minPeriodMs, null);
  assert.equal(row.intervals, 0);
}
{
  const f = makeFrame({ source: 'setInterval(() => draw(1, 2), 400); setInterval(tick, 1000 / 60);' });
  const scan = scanLifecycle({ chatEl: chatWith(f.frame), durationMs: 10 });
  f.win.clearTimeout(f.win.setInterval(() => {}, 25));
  const row = (await scan).rows[0];
  assert.equal(row.declared.minPeriodMs, 400, 'ignores parameters inside a callback and non-literal expressions');
  assert.equal(row.cleanup, 'observed', 'timeouts and intervals share a native handle pool');
}
{
  const f = makeFrame({ inaccessible: true });
  const row = (await scanLifecycle({ chatEl: chatWith(f.frame), durationMs: 0 })).rows[0];
  assert.equal(row.declared, null, 'missing source is distinct from a script with zero loops');
  assert.equal(row.access, 'unavailable');
}
console.log('Lifecycle regression passed');
