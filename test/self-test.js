/**
 * @file test/self-test.js
 * Deterministic zero-browser Node unit & DOM-model integration self-test suite for `st-stage-host`.
 * Verifies every architectural invariant across Streaming Hijack, In-Place Tail Window,
 * Fenwick O(log N) Virtual History, Sandbox Stripping, Canvas Stage, Native Drawer, and HUD.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createStageHost,
  createFastStreamDomView,
  createBridge,
  buildScriptJsCandidates,
  buildPowerUserCandidates,
  patchStreamingPrototype,
  FenwickHeightIndex,
  stripHeavySandboxContent,
  sanitizeFormattedVirtualHtml,
  StageEventBus,
  StreamTagExtractor,
  detectSillyDroidHost,
  classifyHardware,
  PERFORMANCE_TIERS,
  CHIP_CATALOG,
  EXTENSION_VERSION,
} from '../index.js';

// ---------------------------------------------------------------------------
// Minimal standards-compliant DOM mock for pure Node execution (no browser!)
// Tracks iframe re-parenting count to prove 0 live iframe reloads!
// ---------------------------------------------------------------------------
class MockElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.id = '';
    this._className = '';
    this.hidden = false;
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this._textContent = '';
    this._innerHTML = '';
    this.listeners = new Map();
    this.scrollTop = 0;
    this.scrollHeight = 2400;
    this.clientHeight = 800;
    this.offsetTop = 0;
    this.offsetHeight = 140;
    this.width = 0;
    this.height = 0;
    this.reparentMoves = 0;

    const self = this;
    this.classList = {
      _set() {
        return new Set(self._className.split(/\s+/).filter(Boolean));
      },
      _sync(s) {
        self._className = [...s].join(' ');
      },
      add(...tokens) {
        const s = this._set();
        for (const t of tokens) if (t) s.add(t);
        this._sync(s);
      },
      remove(...tokens) {
        const s = this._set();
        for (const t of tokens) s.delete(t);
        this._sync(s);
      },
      toggle(token, force) {
        const s = this._set();
        const next = force !== undefined ? Boolean(force) : !s.has(token);
        if (next) s.add(token);
        else s.delete(token);
        this._sync(s);
        return next;
      },
      contains(token) {
        return this._set().has(token);
      },
    };
  }

  get className() {
    return this._className;
  }

  set className(v) {
    this._className = String(v || '');
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length
      ? this.parentNode.children[idx + 1]
      : null;
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument?.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._innerHTML = '';
    this._textContent = String(val ?? '');
  }

  get innerHTML() {
    return this._innerHTML || this._textContent;
  }

  set innerHTML(val) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = '';
    this._innerHTML = String(val ?? '');
  }

  setAttribute(k, v) {
    const str = String(v);
    if (k === 'id') this.id = str;
    else if (k === 'class') this.className = str;
    this.attributes.set(k, str);
  }

  getAttribute(k) {
    if (k === 'id') return this.id || null;
    if (k === 'class') return this.className || null;
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }

  removeAttribute(k) {
    if (k === 'id') this.id = '';
    this.attributes.delete(k);
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  insertBefore(newNode, refNode) {
    if (!newNode) return newNode;
    if (newNode === refNode) return newNode;
    if (newNode.nodeType === 11) {
      const fragChildren = [...newNode.children];
      newNode.children.length = 0;
      for (const fc of fragChildren) {
        fc.parentNode = null;
        this.insertBefore(fc, refNode);
      }
      return newNode;
    }
    if (newNode.parentNode) {
      // Moving an ALREADY-CONNECTED node counts as a DOM re-parent move!
      newNode.reparentMoves += 1;
      const oldIdx = newNode.parentNode.children.indexOf(newNode);
      if (oldIdx >= 0) newNode.parentNode.children.splice(oldIdx, 1);
    }
    newNode.parentNode = this;
    if (refNode === null || refNode === undefined) {
      this.children.push(newNode);
    } else {
      const refIdx = this.children.indexOf(refNode);
      if (refIdx < 0) {
        throw new Error('insertBefore reference node is not a child of this element');
      }
      this.children.splice(refIdx, 0, newNode);
    }
    return newNode;
  }

  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx < 0) throw new Error('replaceChild target not found');
    if (newChild.parentNode) {
      newChild.reparentMoves += 1;
      const pIdx = newChild.parentNode.children.indexOf(newChild);
      if (pIdx >= 0) newChild.parentNode.children.splice(pIdx, 1);
    }
    oldChild.parentNode = null;
    newChild.parentNode = this;
    this.children[idx] = newChild;
    return oldChild;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  addEventListener(type, fn) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev) {
    const set = this.listeners.get(ev.type);
    if (set) {
      for (const fn of [...set]) fn(ev);
    }
  }

  matchesSelector(sel) {
    const clean = sel.replace(/^:scope\s*>\s*/, '').trim();
    const mesIdMatch = /^\.mes\[mesid="([^"]+)"\]$/.exec(clean);
    if (mesIdMatch) {
      return this.classList.contains('mes') && this.getAttribute('mesid') === mesIdMatch[1];
    }
    if (clean.startsWith('#')) {
      return this.id === clean.slice(1);
    }
    if (clean.startsWith('.')) {
      return this.classList.contains(clean.slice(1));
    }
    return this.tagName.toLowerCase() === clean.toLowerCase();
  }

  querySelector(sel) {
    const isDirect = sel.startsWith(':scope >');
    const targetSel = sel.replace(/^:scope\s*>\s*/, '').trim();
    for (const child of this.children) {
      if (child.matchesSelector(targetSel)) return child;
      if (!isDirect) {
        const deep = child.querySelector(targetSel);
        if (deep) return deep;
      }
    }
    return null;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matchesSelector(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class MockDocument {
  constructor() {
    this.baseURI = 'http://127.0.0.1:8000/';
    this.documentElement = new MockElement('html', this);
    this.body = new MockElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag) {
    const el = new MockElement(tag, this);
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({
        save() {},
        restore() {},
        setTransform() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        createRadialGradient: () => ({ addColorStop() {} }),
        fillRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        arc() {},
        fill() {},
        drawImage() {},
      });
    }
    return el;
  }

  createDocumentFragment() {
    const frag = new MockElement('#document-fragment', this);
    frag.nodeType = 11;
    return frag;
  }

  getElementById(id) {
    if (this.body.id === id) return this.body;
    const walk = (node) => {
      for (const child of node.children) {
        if (child.id === id) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this.body);
  }
}

function createMockStHarness(initialFloorCount = 2000) {
  const doc = new MockDocument();
  const topSettings = doc.createElement('div');
  topSettings.id = 'top-settings-holder';
  doc.body.appendChild(topSettings);

  const sheld = doc.createElement('div');
  sheld.id = 'sheld';
  sheld.clientHeight = 800;
  doc.body.appendChild(sheld);

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  sheld.appendChild(chatEl);

  const formSheld = doc.createElement('div');
  formSheld.id = 'form_sheld';
  sheld.appendChild(formSheld);

  const eventBus = new StageEventBus();
  const eventSource = {
    on: (ev, fn) => eventBus.on(ev, fn),
    off: (ev, fn) => eventBus.off(ev, fn),
    removeListener: (ev, fn) => eventBus.off(ev, fn),
    emit: async (ev, payload) => eventBus.emit(ev, payload),
  };

  let formattingCalls = 0;
  const messageFormatting = (mes) => {
    formattingCalls += 1;
    return `<p>${String(mes)}</p>`;
  };

  const chat = Array.from({ length: initialFloorCount }, (_, i) => ({
    name: i % 2 === 0 ? 'Player' : 'Sunako',
    is_user: i % 2 === 0,
    is_system: false,
    send_date: '2026-12-13 13:00',
    mes: i % 5 === 0
      ? `第 ${i} 楼剧情文本。\n\`\`\`html\n<!DOCTYPE html><html><head><title>外场舆图 #${i}</title></head><body><script>window.heavy=${i};</script></body></html>\n\`\`\``
      : `第 ${i} 楼常规叙事对话内容，无重型前端代码块。`,
    swipe_id: 0,
    swipes: [`Initial swipe ${i}`],
    swipe_info: [{}],
  }));

  // Simulate initial last 15 floors mounted in `#chat` before StageHost activates
  for (let i = Math.max(0, initialFloorCount - 15); i < initialFloorCount; i += 1) {
    const mesDiv = doc.createElement('div');
    mesDiv.className = 'mes';
    mesDiv.setAttribute('mesid', String(i));
    const textDiv = doc.createElement('div');
    textDiv.className = 'mes_text';
    textDiv.innerHTML = `<p>Floor ${i}</p><div class="TH-render"><iframe src="about:blank"></iframe></div>`;
    mesDiv.appendChild(textDiv);
    chatEl.appendChild(mesDiv);
  }

  //Deterministic manual rAF queue
  let rafSeq = 1;
  const rafQueue = new Map();
  const requestFrame = (cb) => {
    const id = rafSeq++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelFrame = (id) => {
    rafQueue.delete(id);
  };
  const flushRaf = (ts = 16) => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(ts);
  };

  const win = {
    document: doc,
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 2,
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
    listeners: new Map(),
    addEventListener(type, fn) {
      let s = this.listeners.get(type);
      if (!s) {
        s = new Set();
        this.listeners.set(type, s);
      }
      s.add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    },
    dispatchKey(ev) {
      for (const fn of [...(this.listeners.get('keydown') || [])]) fn(ev);
    },
  };

  class UpstreamStreamingProcessor {
    constructor(messageId) {
      this.messageId = messageId;
      this.type = 'normal';
      this.timeStarted = new Date('2026-12-13T04:00:00.000Z');
    }

    async onProgressStreaming(messageId, text, isFinal) {
      chat[messageId].mes = text;
      const html = messageFormatting(text, chat[messageId].name, false, false, messageId);
      const mesNode = chatEl.querySelector(`.mes[mesid="${messageId}"]`);
      if (mesNode) {
        const textNode = mesNode.querySelector('.mes_text');
        if (textNode) textNode.innerHTML = html;
      }
      return isFinal;
    }
  }

  const power_user = { chat_truncation: 100, theme: 'dark' };
  const extension_settings = {};

  const deps = {
    window: win,
    document: doc,
    chat,
    chatElement: chatEl,
    sheldElement: sheld,
    streamingProcessor: null,
    eventSource,
    power_user,
    extension_settings,
    messageFormatting,
  };

  return {
    doc,
    win,
    sheld,
    chatEl,
    chat,
    power_user,
    eventSource,
    UpstreamStreamingProcessor,
    deps,
    requestFrame,
    cancelFrame,
    flushRaf,
    getFormattingCalls: () => formattingCalls,
    resetFormattingCalls: () => { formattingCalls = 0; },
  };
}

async function runAllTests() {
  console.log('▶ [1/10] Testing ST Bridge dynamic URL resolution & live getters...');
  {
    const fakeModUrl = 'http://127.0.0.1:8000/scripts/extensions/third-party/st-stage-host/src/core/st-bridge.js';
    const scriptUrls = buildScriptJsCandidates(fakeModUrl, { baseURI: 'http://127.0.0.1:8000/' });
    assert.equal(scriptUrls[0], 'http://127.0.0.1:8000/script.js', 'Global third-party ../../../../script.js resolves to ST root');

    const userScopedUrl = 'http://127.0.0.1:8000/scripts/extensions/st-stage-host/src/core/st-bridge.js';
    const userUrls = buildScriptJsCandidates(userScopedUrl, null);
    assert.ok(userUrls.includes('http://127.0.0.1:8000/script.js'), 'User-scoped ../../../script.js resolves to ST root');

    const puUrls = buildPowerUserCandidates('http://127.0.0.1:8000/script.js', fakeModUrl, null);
    assert.equal(puUrls[0], 'http://127.0.0.1:8000/scripts/power-user.js');

    const dynamicState = { chat: [{ mes: 'a' }], streamingProcessor: null };
    const bridge = createBridge(dynamicState);
    await bridge.init();
    assert.equal(bridge.getStreamingProcessor(), null);
    const liveProc = { id: 1 };
    dynamicState.streamingProcessor = liveProc;
    assert.equal(bridge.getStreamingProcessor(), liveProc, 'Bridge reads live reassigned streamingProcessor');
  }

  console.log('▶ [2/10] Testing FenwickHeightIndex O(log N) prefix sums & binary search across 2,500 floors...');
  {
    const bit = new FenwickHeightIndex(2500, 100);
    assert.equal(bit.getTotalHeight(), 250000);
    assert.equal(bit.findStartIndex(0), 0);
    assert.equal(bit.findStartIndex(99.5), 0);
    assert.equal(bit.findStartIndex(100), 1);
    assert.equal(bit.findStartIndex(15430), 154);

    // Variable height updates
    bit.setHeight(0, 300); // +200 delta
    bit.setHeight(1, 250); // +150 delta
    assert.equal(bit.getOffsetTop(0), 0);
    assert.equal(bit.getOffsetTop(1), 300);
    assert.equal(bit.getOffsetTop(2), 550);
    assert.equal(bit.findStartIndex(299), 0);
    assert.equal(bit.findStartIndex(300), 1);
    assert.equal(bit.findStartIndex(549), 1);
    assert.equal(bit.findStartIndex(550), 2);
  }

  console.log('▶ [3/10] Testing Heavy Sandbox / Iframe / Script Stripper...');
  {
    const raw = [
      '夜雾笼罩着外场村。',
      '```html',
      '<!DOCTYPE html><html><head><title>外场村战术舆图</title></head><body><script>alert(1)</script><iframe src="x"></iframe></body></html>',
      '```',
      '<script>window.zombie = true;</script>',
      '<iframe src="https://evil.test"></iframe>',
    ].join('\n');

    const res = stripHeavySandboxContent(raw);
    assert.equal(res.sandboxCount, 3);
    assert.deepEqual(res.titles, ['外场村战术舆图']);
    assert.ok(!res.cleanedText.includes('<script'), 'No <script> survives');
    assert.ok(!res.cleanedText.includes('<iframe'), 'No <iframe> survives');

    const post = sanitizeFormattedVirtualHtml(
      '<p onclick="evil()">正文</p><div class="TH-render"><iframe src="blob:123"></iframe></div><style>body{display:none}</style>',
    );
    assert.equal(post.extraSandboxes, 1);
    assert.ok(!post.safeHtml.includes('<iframe'));
    assert.ok(!post.safeHtml.includes('onclick='));
    assert.ok(!post.safeHtml.includes('<style>'));
  }

  console.log('▶ [4/10] Testing Full StageHost Integration: 2,000-Floor Pruning, Retained Iframes & Floor Hydration...');
  const harness = createMockStHarness(2000);
  const tailFloor1998 = harness.chatEl.querySelector('.mes[mesid="1998"]');
  const tailFloor1999 = harness.chatEl.querySelector('.mes[mesid="1999"]');
  assert.equal(tailFloor1998.reparentMoves, 0);
  assert.equal(tailFloor1999.reparentMoves, 0);

  const host = createStageHost({
    injectedDeps: harness.deps,
    initialTailSize: 2,
    requestFrame: harness.requestFrame,
    cancelFrame: harness.cancelFrame,
  });
  await host.init();

  assert.equal(harness.win.STStageHost, host, 'Exposes window.STStageHost');
  assert.ok(harness.doc.documentElement.classList.contains('st-stage-mode'));
  assert.ok(!harness.doc.body.classList.contains('st-stage-mode'), 'leave ST keyboard observer scope untouched');
  assert.ok(harness.doc.documentElement.classList.contains('st-oce-native-ui'), 'Defaults to 100% Native SillyTavern UI mode');
  assert.equal(harness.chatEl.parentElement, harness.sheld, '#chat parent #sheld is 100% preserved');
  assert.equal(harness.chatEl.reparentMoves, 0, '#chat was NEVER moved via appendChild/insertBefore');
  assert.equal(harness.sheld.children[0].id, 'chat', '#sheld direct child #chat untouched in native flow');
  assert.equal(harness.chatEl.children[0].id, 'st-oce-top-spacer', 'In-place #st-oce-top-spacer mounted inside #chat');

  // Verify K = 2 active tail pruning at bottom
  assert.equal(host.getTelemetry().domMesCount, 2, 'Pruned #chat down to K=2 active floors at bottom');
  assert.equal(tailFloor1998.reparentMoves, 0, 'Active floor 1998 never re-parented (0 iframe reloads)');
  assert.equal(tailFloor1999.reparentMoves, 0, 'Active floor 1999 never re-parented (0 iframe reloads)');

  // Verify non-destructive `power_user.chat_truncation` override + `toJSON` settings.json protection
  assert.equal(harness.power_user.chat_truncation, 2, 'In-memory chat_truncation matches tailSize=2');
  const serializedSettings = JSON.parse(JSON.stringify({ power_user: harness.power_user }));
  assert.equal(
    serializedSettings.power_user.chat_truncation,
    100,
    'JSON.stringify preserves user original chat_truncation=100 so settings.json is NEVER dirtied!',
  );

  // Verify in-place viewport window stats across 2,000 floors
  const vhStats = host.virtualHistory.getStats();
  assert.equal(vhStats.cutoffIndex, 1998);
  assert.equal(vhStats.renderedPoolSize, 2);
  assert.equal(vhStats.unloadedCount, 1998);
  assert.ok(vhStats.totalVirtualHeight > 100000);

  // Verify Hydrating Historical Floor #42 inserts in exact sorted `mesid` order without moving 1998 or 1999!
  const hydrated42 = host.hydrateFloor(42);
  assert.ok(hydrated42, 'Floor #42 hydrated into #chat');
  const mountedIdsAfterHydrate = harness.chatEl.children
    .filter((c) => c.classList.contains('mes'))
    .map((c) => Number(c.getAttribute('mesid')));
  assert.deepEqual(
    mountedIdsAfterHydrate,
    [42, 1998, 1999],
    '#chat > .mes stays strictly sorted [42, 1998, 1999] for TavernHelper calcToRender!',
  );
  assert.equal(tailFloor1998.reparentMoves, 0, 'Hydrating #42 did NOT move or reload #1998');
  assert.equal(tailFloor1999.reparentMoves, 0, 'Hydrating #42 did NOT move or reload #1999');

  // Dehydrate #42
  host.dehydrateFloor(42);
  const mountedIdsAfterDehydrate = harness.chatEl.children
    .filter((c) => c.classList.contains('mes'))
    .map((c) => Number(c.getAttribute('mesid')));
  assert.deepEqual(mountedIdsAfterDehydrate, [1998, 1999], 'Dehydrating #42 cleanly restores [1998, 1999]');

  console.log('▶ [5/10] Testing Deferred SSE Stream Interceptor, RAF Coalescing & Live Stage Tag Reactivity...');
  {
    harness.resetFormattingCalls();

    // Add new streaming floor #2000
    const newMesId = 2000;
    harness.chat.push({
      name: 'Sunako',
      is_user: false,
      is_system: false,
      mes: '...',
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [{}],
    });
    const streamMesEl = harness.doc.createElement('div');
    streamMesEl.className = 'mes';
    streamMesEl.setAttribute('mesid', String(newMesId));
    const streamMesTextEl = harness.doc.createElement('div');
    streamMesTextEl.className = 'mes_text';
    streamMesTextEl.innerHTML = '<span class="initial-placeholder">...</span>';
    streamMesEl.appendChild(streamMesTextEl);
    harness.chatEl.appendChild(streamMesEl);

    const capturedTags = [];
    host.onStreamTag('stage', (tagEvt) => capturedTags.push(tagEvt));

    // Simulate ST creating `streamingProcessor` and emitting `STREAM_TOKEN_RECEIVED`
    const proc = new harness.UpstreamStreamingProcessor(newMesId);
    harness.deps.streamingProcessor = proc;

    // 5 rapid SSE token chunks arriving inside a single 16.6ms animation frame!
    const chunks = [
      '绯红的月光',
      '绯红的月光洒在桐敷馆的屋檐上。<stage mood="crimson" location="kirishiki" />',
      '绯红的月光洒在桐敷馆的屋檐上。<stage mood="crimson" location="kirishiki" />\n沙子缓缓转身',
      '绯红的月光洒在桐敷馆的屋檐上。<stage mood="crimson" location="kirishiki" />\n沙子缓缓转身，微笑着看向你',
      '绯红的月光洒在桐敷馆的屋檐上。<stage mood="crimson" location="kirishiki" />\n沙子缓缓转身，微笑着看向你。[stage:weather=fog]',
    ];

    for (const accumulated of chunks) {
      await harness.eventSource.emit('stream_token_received', accumulated);
      await proc.onProgressStreaming(newMesId, accumulated, false);
    }

    assert.ok(host.streamInterceptor.isPatched(), 'Captured StreamingProcessor prototype on first STREAM_TOKEN_RECEIVED');
    assert.equal(harness.getFormattingCalls(), 0, 'ZERO messageFormatting() calls during intermediate SSE streaming!');
    assert.equal(
      streamMesTextEl.innerHTML,
      '<span class="initial-placeholder">...</span>',
      '.mes_text.innerHTML untouched during intermediate SSE chunks!',
    );
    assert.equal(harness.chat[newMesId].mes, '...', 'The preview cannot overwrite ST message state');
    assert.equal(harness.chat[newMesId].swipes[0], '...', 'Native swipe stays intact until ST finalizes');
    assert.equal(harness.chat[newMesId].gen_finished, undefined, 'No fabricated finish time');

    const midStats = host.getTelemetry();
    assert.equal(midStats.totalChunks, 5);
    assert.equal(midStats.skippedReflows, 5);
    assert.equal(midStats.coalescedChunks, 4, '4 of 5 chunks within same 16.6ms frame coalesced into 1 rAF!');

    // Flush the single coalesced animation frame
    harness.flushRaf(16);
    const fastStreamEl = host.streamInterceptor.getFastStreamElement();
    assert.equal(fastStreamEl.hidden, false, '#st-fast-stream visible during stream');
    assert.ok(fastStreamEl.textContent.includes('沙子缓缓转身'), '#st-fast-stream displays coalesced stream text');
    assert.equal(capturedTags.length, 2, 'Extracted both <stage .../> and [stage:...] directives in real time');
    assert.equal(host.canvasStage.getMood(), 'crimson', 'Canvas Stage automatically shifted mood to crimson');

    // Now simulate stream completion (`isFinal === true`)
    const finalFullText = `${chunks[4]}\n「欢迎来到外场村。」`;
    await proc.onProgressStreaming(newMesId, finalFullText, true);

    assert.equal(harness.chat[newMesId].mes, finalFullText, 'Original processor commits the final message');
    assert.equal(fastStreamEl.hidden, true, '#st-fast-stream hidden immediately on isFinal === true');
    assert.equal(harness.getFormattingCalls(), 1, 'messageFormatting() called EXACTLY ONCE on isFinal === true!');
    assert.ok(
      streamMesTextEl.innerHTML.includes('欢迎来到外场村'),
      'Native .mes_text receives full formatted HTML right before CHARACTER_MESSAGE_RENDERED',
    );
  }

  {
    const h = createMockStHarness(1);
    const view = createFastStreamDomView({ bridge: createBridge(h.deps) });
    const c = h.chatEl;
    c.scrollHeight = 2200;
    c.clientHeight = 600;
    for (const [auto, waifu, distance, follow] of [
      [true, false, 0, true], [true, false, 4, true], [true, false, 5, false],
      [true, false, 80, false], [false, false, 0, false], [true, true, 1, false],
    ]) {
      h.power_user.auto_scroll_chat_to_bottom = auto;
      h.power_user.waifuMode = waifu;
      const before = c.scrollTop = 1600 - distance;
      view.render({ messageId: 0, text: 'next chunk' });
      assert.equal(c.scrollTop, follow ? 2200 : before, 'stream only follows an enabled, bottom-aligned chat');
    }
    let onResize;
    let released = 0;
    h.win.ResizeObserver = class {
      constructor(fn) { onResize = fn; }
      observe() {}
      disconnect() { released++; }
    };
    h.power_user.waifuMode = false;
    c.scrollTop = 1600;
    view.render({ messageId: 0, text: 'one line' });
    assert.equal(c.scrollTop, 1600, 'no forced layout after a text update');
    c.scrollHeight = 2300;
    onResize();
    assert.equal(c.scrollTop, 2300);
    c.scrollTop = 1700;
    view.render({ messageId: 0, text: 'two lines' });
    c.scrollTop -= 80;
    onResize();
    assert.equal(c.scrollTop, 1620, 'user movement wins over deferred follow');
    view.hide();
    assert.equal(released, 1);
    view.destroy();
  }

  console.log('▶ [6/10] Testing HUD Modes, Native Drawer, Alt+S Mode Switch & Clean Prototype Restoration...');
  {
    host.setLayoutMode('gal');
    assert.equal(harness.doc.body.getAttribute('data-stage-layout'), 'gal');

    host.openDrawer();
    assert.equal(host.nativeDrawer.isOpen(), true);
    assert.ok(harness.doc.documentElement.classList.contains('st-native-drawer-open'));

    // `Alt+S` hotkey toggles back to stock SillyTavern mode
    harness.win.dispatchKey({
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      code: 'KeyS',
      key: 's',
      preventDefault() {},
    });
    assert.equal(host.isStageModeEnabled(), false);
    assert.equal(harness.power_user.chat_truncation, 100, 'Original power_user.chat_truncation restored on disable');
    assert.ok(!Object.prototype.hasOwnProperty.call(harness.power_user, 'toJSON'), 'Temporary toJSON cleaned up');

    // Clean destroy restores exact original `StreamingProcessor.prototype.onProgressStreaming`
    const origProtoFn = harness.UpstreamStreamingProcessor.prototype.onProgressStreaming;
    assert.notEqual(origProtoFn.name, 'onProgressStreaming'); // currently wrapped
    host.destroy();
    assert.equal(
      harness.UpstreamStreamingProcessor.prototype.onProgressStreaming.name,
      'onProgressStreaming',
      'destroy()/uninstall() restores exact original StreamingProcessor.prototype.onProgressStreaming',
    );
    assert.equal(harness.win.STStageHost, undefined);
  }

  // Standalone `patchStreamingPrototype` deterministic export check
  {
    let origCalled = 0;
    const MockProto = {
      onProgressStreaming() {
        origCalled += 1;
      },
    };
    const originalRef = MockProto.onProgressStreaming;
    const mockChat = [{ mes: '...' }];
    const handle = patchStreamingPrototype(MockProto, {
      getChat: () => mockChat,
      isEnabled: () => true,
      requestFrame: () => 1,
      cancelFrame: () => {},
    });
    assert.notEqual(MockProto.onProgressStreaming, originalRef);
    await MockProto.onProgressStreaming(0, 'chunk', false);
    assert.equal(origCalled, 0);
    await MockProto.onProgressStreaming(0, 'done', true);
    assert.equal(origCalled, 1);
    handle.uninstall();
    assert.equal(MockProto.onProgressStreaming, originalRef);
  }

  console.log('▶ [7/10] Testing ST v1.18+ Duplicate #sheld Theme-Preview Isolation & DocumentFragment Hydration...');
  {
    const h118 = createMockStHarness(300);
    // Inject ST v1.18+ miniature Theme Preview `<div id="sheld"><div id="chat">` inside `#top-settings-holder` (BEFORE `body > #sheld`!)
    const topHolder = h118.doc.getElementById('top-settings-holder');
    const previewTab = h118.doc.createElement('div');
    previewTab.id = 'ui-id-4';
    const previewSheld = h118.doc.createElement('div');
    previewSheld.id = 'sheld';
    const previewChat = h118.doc.createElement('div');
    previewChat.id = 'chat';
    previewSheld.appendChild(previewChat);
    previewTab.appendChild(previewSheld);
    topHolder.appendChild(previewTab);

    // Note: `doc.getElementById('sheld')` now returns `previewSheld`, NOT `body > #sheld`!
    assert.equal(h118.doc.getElementById('sheld'), previewSheld);

    // Simulate ST v1.18+ jQuery 3.7 `domManip` passing a `DocumentFragment` (`nodeType === 11`) to `chatEl.appendChild`
    const addOneViaFragment = (mes, opts = {}) => {
      const id = opts.forceId ?? h118.chat.indexOf(mes);
      const mesDiv = h118.doc.createElement('div');
      mesDiv.className = 'mes';
      mesDiv.setAttribute('mesid', String(id));
      const frag = h118.doc.createDocumentFragment();
      frag.appendChild(mesDiv);
      h118.chatEl.appendChild(frag);
      return mesDiv;
    };

    const bridge118 = createBridge({
      window: h118.win,
      document: h118.doc,
      chat: h118.chat,
      power_user: h118.power_user,
      extension_settings: h118.extension_settings,
      eventSource: h118.eventSource,
      addOneMessage: addOneViaFragment,
      messageFormatting: h118.messageFormatting,
    });

    assert.equal(bridge118.getSheldElement(), h118.sheld, 'Bridge must resolve main body > #sheld, ignoring #top-settings-holder preview');
    assert.equal(bridge118.getChatElement(), h118.chatEl, 'Bridge must resolve main body > #sheld > #chat');

    const host118 = createStageHost({ bridge: bridge118, initialTailSize: 2, enableTelemetry: false });
    await host118.init();

    // Hydrate floor 120 via DocumentFragment insertion -> must land sorted `[120, 298, 299]`
    host118.hydrateFloor(120);
    const activeIds = h118.chatEl.children
      .filter((c) => c.classList.contains('mes'))
      .map((c) => Number(c.getAttribute('mesid')));
    assert.deepEqual(activeIds, [120, 298, 299], 'DocumentFragment hydration must insert in sorted ascending mesid order');
    host118.destroy();
  }

  console.log('▶ [8/10] Testing PC & Mobile Chip Auto-Profiler, 5 Budget Tiers, Custom Tuning & Theme Compatibility...');
  {
    // Verify deterministic chip classification across Desktop RTX, Mobile Snapdragon/Dimensity/iOS, Intel UHD & Software VM
    const rtx = classifyHardware({
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti (0x00002805) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0',
      cores: 32,
      memoryGb: 64,
    });
    assert.equal(rtx.deviceCategory, 'pc');
    assert.equal(rtx.recommendedTier, 'ultra');
    assert.equal(rtx.cleanRenderer, 'NVIDIA GeForce RTX 4060 Ti');

    const sd8g3 = classifyHardware({
      renderer: 'Adreno (TM) 750',
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel) Mobile Chrome/131.0',
      cores: 8,
      memoryGb: 12,
      screenWidth: 412,
      screenHeight: 915,
    });
    assert.equal(sd8g3.deviceCategory, 'mobile');
    assert.equal(sd8g3.recommendedTier, 'high');

    const sdMid = classifyHardware({
      renderer: 'Adreno (TM) 740',
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile Chrome/131.0',
      cores: 8,
      memoryGb: 12,
      screenWidth: 393,
      screenHeight: 851,
    });
    assert.equal(sdMid.recommendedTier, 'mobile');

    const dimensity = classifyHardware({
      renderer: 'Mali-G610 MC6',
      userAgent: 'Mozilla/5.0 (Linux; Android 13) Mobile Chrome/130.0',
      cores: 8,
      memoryGb: 8,
      screenWidth: 390,
      screenHeight: 844,
    });
    assert.equal(dimensity.recommendedTier, 'mobile');

    const iphoneMasked = classifyHardware({
      renderer: 'Apple GPU',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      cores: 6,
      screenWidth: 393,
      screenHeight: 852,
      dpr: 3,
      maxTouchPoints: 5,
    });
    assert.equal(iphoneMasked.deviceCategory, 'mobile');
    assert.equal(iphoneMasked.isMaskedAppleGpu, true);
    assert.equal(iphoneMasked.recommendedTier, 'mobile');

    const intelUhd = classifyHardware({
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11)',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      cores: 8,
      memoryGb: 8,
    });
    assert.equal(intelUhd.recommendedTier, 'eco');

    const swiftShader = classifyHardware({
      renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      cores: 4,
    });
    assert.equal(swiftShader.recommendedTier, 'potato');

    // Verify runtime tier switching, manual chip override, custom fine-tuning, inline settings mount & Theme Compatibility
    const hPerf = createMockStHarness(100);
    const extPanel = hPerf.doc.createElement('div');
    extPanel.id = 'extensions_settings';
    hPerf.doc.body.appendChild(extPanel);

    const hostPerf = createStageHost({
      injectedDeps: hPerf.deps,
      hardwareProfile: rtx,
      enableTelemetry: false,
    });
    await hostPerf.init();

    // Auto-selected `ultra` from RTX 4060 Ti profile!
    assert.equal(hostPerf.getPerformanceState().perfTier, 'ultra');
    assert.equal(hostPerf.getTelemetry().fpsCap, PERFORMANCE_TIERS.ultra.fpsCap);
    assert.equal(hostPerf.getTailSize(), 8);
    assert.ok(hPerf.doc.getElementById('st-stage-host-ext-settings'), 'Inline settings panel mounted into #extensions_settings');

    // Switch chip model manually to `mob-sd-6xx` -> auto-applies `eco` (30 FPS, stream 20Hz, K=4, canvas OFF, reduceMotion ON)
    hostPerf.setChipModel('mob-sd-6xx');
    assert.equal(hostPerf.getPerformanceState().perfTier, 'eco');
    assert.equal(hostPerf.getTelemetry().fpsCap, 30);
    assert.equal(hostPerf.getTelemetry().streamHz, 20);
    assert.equal(hostPerf.getTailSize(), 4);
    assert.equal(hostPerf.getTelemetry().canvasEnabled, false);
    assert.ok(hPerf.doc.documentElement.classList.contains('st-reduce-motion'));

    // Fine-grained manual override -> automatically flips tier to `custom`
    hostPerf.updatePerformanceConfig({ fpsCap: 75, streamHz: 36, overscan: 7, dprCap: 1.5, backdropPolicy: 'keep' });
    assert.equal(hostPerf.getPerformanceState().perfTier, 'custom');
    assert.equal(hostPerf.getTelemetry().fpsCap, 75);
    assert.equal(hostPerf.getTelemetry().streamHz, 36);
    assert.equal(hostPerf.getOverscan(), 7);
    assert.equal(hostPerf.getTelemetry().dprCap, 1.5);
    assert.ok(hPerf.doc.documentElement.classList.contains('st-allow-backdrop-blur'));

    // Theme Beautification Compatibility toggle (`st-theme-compat` + `st-keep-topbar`)
    hostPerf.setThemeCompat(true, { keepNativeTopBar: true });
    assert.equal(hostPerf.isThemeCompatEnabled(), true);
    assert.ok(hPerf.doc.documentElement.classList.contains('st-theme-compat'));
    assert.ok(hPerf.doc.documentElement.classList.contains('st-keep-topbar'));

    // Floating settings modal opens & closes cleanly
    const modalEl = hostPerf.openSettings();
    assert.ok(modalEl && !modalEl.hidden);
    hostPerf.closeSettings();
    assert.equal(modalEl.hidden, true);
    assert.ok(CHIP_CATALOG.length >= 20);

    hostPerf.destroy();
  }

  console.log('▶ [9/10] Testing SillyDroid Android Host Bridge (WebView + GeckoView), Thermal/Power-Save Step-Down, Glass Theme Auto-Link & Global Alias...');
  {
    for (const name of ['manifest.json', 'package.json']) {
      const meta = JSON.parse(readFileSync(new URL('../' + name, import.meta.url), 'utf8'));
      assert.equal(EXTENSION_VERSION, meta.version, 'runtime version matches ' + name);
    }

    const hDroid = createMockStHarness(60);
    hDroid.doc.documentElement.setAttribute('data-sillydroid-theme', 'glass');
    hDroid.win.SillyDroidAndroidHostBridge = {
      getHostVersionInfo() {
        return JSON.stringify({
          versionName: '1.4.2',
          browserEngine: 'GECKOVIEW',
          webViewPullRefreshEnabled: true,
          floatingLogBubbleEnabled: true,
        });
      },
      getSystemInfo() {
        return JSON.stringify({
          apiLevel: 35,
          battery: { levelPercent: 78, charging: false },
          power: { powerSaveMode: false, thermalStatus: 'NONE' },
        });
      },
    };

    const sdDetected = detectSillyDroidHost(hDroid.win, hDroid.doc);
    assert.equal(sdDetected.detected, true);
    assert.equal(sdDetected.browserEngine, 'GECKOVIEW');
    assert.equal(sdDetected.activeTheme, 'glass');
    assert.equal(sdDetected.floatingLogBubbleEnabled, true);
    assert.equal(sdDetected.batteryPercent, 78);

    // Snapdragon 8 Gen 3 (Adreno 750) inside SillyDroid co-located host -> steps down from `high` (60Hz) to `mobile` (45Hz / stream 30Hz) to share CPU with local Node.js!
    const sd8g3Droid = classifyHardware({
      renderer: 'Adreno (TM) 750',
      userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
      cores: 8,
      memoryGb: 12,
      screenWidth: 412,
      screenHeight: 915,
      sillyDroid: sdDetected,
    });
    assert.equal(sd8g3Droid.recommendedTier, 'mobile');
    assert.ok(sd8g3Droid.deviceCategoryLabel.includes('SillyDroid'));
    assert.ok(sd8g3Droid.deviceCategoryLabel.includes('GeckoView'));

    // When Android Power-Save mode or Thermal Throttling is active on SillyDroid -> steps down further to `eco` (30Hz / stream 20Hz)
    const sdPowerSave = classifyHardware({
      renderer: 'Adreno (TM) 750',
      userAgent: 'Mozilla/5.0 (Android 15; Mobile) AppleWebKit/537.36 Chrome/131.0',
      cores: 8,
      screenWidth: 412,
      screenHeight: 915,
      sillyDroid: {
        ...sdDetected,
        browserEngine: 'WEBVIEW',
        powerSaveMode: true,
      },
    });
    assert.equal(sdPowerSave.recommendedTier, 'eco');

    const sdThermal = classifyHardware({
      renderer: 'Adreno (TM) 740',
      userAgent: 'Mozilla/5.0 (Android 15; Mobile)',
      cores: 8,
      screenWidth: 412,
      screenHeight: 915,
      sillyDroid: {
        ...sdDetected,
        thermalStatus: 'MODERATE',
        thermalThrottling: true,
      },
    });
    assert.equal(sdThermal.recommendedTier, 'eco');

    // Verify auto-enabling `themeCompat` when SillyDroid `data-sillydroid-theme="glass"` is present,
    // Root classes (`st-sillydroid-host`, `st-sillydroid-bubble`, `st-theme-compat`), and dual global aliases!
    const hostDroid = createStageHost({
      injectedDeps: hDroid.deps,
      hardwareProfile: sd8g3Droid,
      enableTelemetry: false,
    });
    await hostDroid.init();

    assert.equal(hDroid.win.STOverclockingEngine, hostDroid, 'Exposes primary window.STOverclockingEngine global');
    assert.equal(hDroid.win.STStageHost, hostDroid, 'Maintains backward-compatible window.STStageHost alias');
    assert.equal(hostDroid.getPerformanceState().perfTier, 'mobile');
    assert.equal(hostDroid.isThemeCompatEnabled(), true, 'Auto-enables Theme Compatibility when SillyDroid glass theme is active');
    assert.ok(hDroid.doc.documentElement.classList.contains('st-theme-compat'));
    assert.ok(hDroid.doc.documentElement.classList.contains('st-sillydroid-host'));
    assert.ok(hDroid.doc.documentElement.classList.contains('st-sillydroid-bubble'));
    assert.equal(hostDroid.getSillyDroidStatus().browserEngine, 'GECKOVIEW');

    // Legacy `extension_settings['st-stage-host']` seamless migration check
    hostDroid.destroy();
    assert.equal(hDroid.win.STOverclockingEngine, undefined);
    assert.equal(hDroid.win.STStageHost, undefined);
  }

  console.log('▶ [10/10] Testing Bidirectional Viewport Window (Dynamic Mount / Freeze / Unload), Exact 1:1 Spacer Height Conservation & HUD Pill Toggle...');
  {
    const hScroll = createMockStHarness(300);
    hScroll.chatEl.clientHeight = 600;
    hScroll.chatEl.scrollHeight = 300 * 140;

    // Keep the real tail alive for native delete/swipe. An ordinary neighbor should still unload.
    const tail299 = hScroll.chatEl.querySelector('.mes[mesid="299"]');
    const tailIframe = hScroll.doc.createElement('iframe');
    tailIframe.setAttribute('src', 'blob:https://st/wave-299');
    tail299.appendChild(tailIframe);
    const oldIframe = hScroll.doc.createElement('iframe');
    oldIframe.setAttribute('src', 'blob:https://st/wave-298');
    hScroll.chatEl.querySelector('.mes[mesid="298"]').appendChild(oldIframe);

    let swipeRefreshes = 0;
    hScroll.deps.refreshSwipeButtons = () => { swipeRefreshes++; };
    const hostScroll = createStageHost({
      injectedDeps: hScroll.deps,
      initialTailSize: 5,
      enableTelemetry: false,
    });
    await hostScroll.init();

    // At bottom: floors 295..299 mounted
    let mountedIds = hScroll.chatEl.children
      .filter((c) => c.classList.contains('mes'))
      .map((c) => Number(c.getAttribute('mesid')));
    assert.deepEqual(mountedIds, [295, 296, 297, 298, 299]);

    const beforeJump = swipeRefreshes;
    assert.equal(hostScroll.scrollToFloor(120), true);
    assert.equal(swipeRefreshes, beforeJump, 'No native contiguous indexing across a gap');
    mountedIds = hScroll.chatEl.children
      .filter((c) => c.classList.contains('mes'))
      .map((c) => Number(c.getAttribute('mesid')));
    assert.ok(mountedIds.includes(120), 'Target floor #120 dynamically mounted as genuine native .mes');
    assert.equal(mountedIds.at(-1), 299);
    assert.equal(hScroll.chatEl.querySelector('.mes[mesid="299"]'), tail299);
    assert.equal(tailIframe.getAttribute('src'), 'blob:https://st/wave-299');
    assert.equal(oldIframe.getAttribute('src'), 'about:blank', 'Ordinary offscreen floor still unloaded');
    assert.equal(tail299.classList.contains('last_mes'), true);
    assert.equal(hostScroll.virtualHistory.getSpacers().bottom.nextSibling, tail299);
    assert.equal(
      mountedIds.every((v, i, a) => i === 0 || a[i - 1] < v),
      true,
      'Mounted .mes window strictly sorted ascending',
    );

    const frozenNodes = hScroll.chatEl.children.filter((c) => c.classList?.contains('st-oce-frozen'));
    assert.ok(frozenNodes.length >= 2, 'Outer buffer floors marked .st-oce-frozen (content-visibility: auto)');

    // Verify 1:1 spacer + mounted height conservation (zero scroll bar shrinkage / jump!)
    const { top: topSp, bottom: botSp } = hostScroll.virtualHistory.getSpacers();
    const topH = parseFloat(topSp.style.height) || 0;
    const botH = parseFloat(botSp.style.height) || 0;
    const mountedSum = mountedIds.reduce((acc, id) => acc + hostScroll.virtualHistory.getHeightIndex().getHeight(id), 0);
    const totalExpected = hostScroll.virtualHistory.getHeightIndex().getTotalHeight();
    assert.ok(
      Math.abs((topH + mountedSum + botH) - totalExpected) < 1,
      `Exact 1:1 scroll height conservation: ${topH} + ${mountedSum} + ${botH} === ${totalExpected}`,
    );

    // Verify HUD mini-pill visibility toggle
    assert.equal(hostScroll.isHudPillVisible(), true);
    hostScroll.setHudPillVisible(false);
    assert.equal(hostScroll.isHudPillVisible(), false);
    assert.ok(hScroll.doc.documentElement.classList.contains('st-hide-hud-pill'));
    assert.equal(hostScroll.hudLayer.getElement().hidden, true);

    const editor = hScroll.doc.createElement('textarea');
    editor.id = 'curEditTextarea';
    editor.value = 'draft';
    const edited = hScroll.chatEl.querySelector('.mes[mesid="120"]');
    edited.appendChild(editor);
    hostScroll.scrollToFloor(246);
    assert.equal(edited.parentNode, hScroll.chatEl);
    assert.equal(editor.value, 'draft');
    const liveRows = hScroll.chatEl.children.filter(n => n.classList.contains('mes'));
    assert.ok(liveRows.length > 5);
    const helperLimit = hScroll.power_user.chat_truncation;
    assert.equal(helperLimit, liveRows.length, 'expose all mounted rows to render-limit extensions');
    for (const row of liveRows.slice(0, Math.max(0, liveRows.length - helperLimit))) row.remove();
    assert.equal(edited.parentNode, hScroll.chatEl, 'end-of-generation trimming cannot evict a draft');
    hostScroll.dehydrateFloor(120);
    assert.equal(edited.parentNode, hScroll.chatEl, 'Unpin does not destroy an editor');
    hScroll.power_user.chat_truncation = 37;
    assert.equal(hostScroll.disableStageMode(), true, 'Keep the stage until the distant draft is resolved');
    assert.equal(hostScroll.isStageModeEnabled(), true);
    assert.equal(editor.value, 'draft');
    assert.ok(hostScroll.tailWindow.getActiveDomMesCount() < 50);
    editor.remove();
    assert.equal(JSON.parse(JSON.stringify(hScroll.power_user)).chat_truncation, 37);
    for (let i = 0; i < 20; i++) {
      hostScroll.disableStageMode();
      const items = hScroll.chatEl.children.filter(n => n.classList.contains('mes'));
      assert.deepEqual(items.map(n => +n.getAttribute('mesid')), Array.from({ length: 37 }, (_, j) => j + 263));
      assert.equal(items.at(-1), tail299, 'No reparent or reload of native tail');
      assert.equal(hScroll.chatEl.children.filter(n => n.id === 'show_more_messages').length, 1);
      assert.equal(hScroll.power_user.chat_truncation, 37);
      assert.equal(hostScroll.scrollToFloor(12), false);
      hostScroll.enableStageMode();
    }
    assert.equal(hostScroll.scrollToFloor(300), false);
    assert.equal(hostScroll.scrollToFloor(null), false);
    assert.equal(hostScroll.scrollToFloor(''), false);
    hostScroll.destroy();
    assert.ok(!hScroll.doc.documentElement.classList.contains('st-hide-hud-pill'));
    assert.ok(!hScroll.doc.documentElement.classList.contains('st-stage-mode'));
    assert.equal(hScroll.chatEl.children.filter(n => n.classList.contains('mes')).length, 37);
  }

  // Native ST pushes the row and awaits SENT/RECEIVED before painting it.
  // A scroll or hydration in that gap must not race addOneMessage.
  for (const layout of ['native', 'standard', 'theater', 'gal']) {
    const h = createMockStHarness(20);
    const host = createStageHost({ injectedDeps: h.deps, initialLayout: layout, initialTailSize: 5, enableTelemetry: false });
    await host.init();
    const ev = host.bridge.getEventTypes();
    for (const user of [true, true, false]) {
      const id = h.chat.length;
      const row = { name: user ? 'Player' : 'NPC', is_user: user, mes: 'same text' };
      const count = () => h.chatEl.children.filter(n => n.classList.contains('mes') && Number(n.getAttribute('mesid')) === id).length;
      h.chat.push(row);
      await h.eventSource.emit(user ? ev.MESSAGE_SENT : ev.MESSAGE_RECEIVED, id);
      h.chatEl.dispatchEvent({ type: 'scroll' });
      h.flushRaf();
      assert.equal(count(), 0, layout + ': leave new floor to native renderer');
      assert.equal(host.tailWindow.hydrateFloor(id), null);
      host.bridge.addOneMessage(row, { forceId: id });
      await h.eventSource.emit(user ? ev.USER_MESSAGE_RENDERED : ev.CHARACTER_MESSAGE_RENDERED, id);
      h.flushRaf();
      assert.equal(count(), 1, layout + ': exactly one DOM row');
      assert.equal(h.chat.length, id + 1);
    }
    const id = h.chat.length;
    h.chat.push({ is_user: true, mes: 'switch-off before render' });
    await h.eventSource.emit(ev.MESSAGE_SENT, id);
    host.disableStageMode({ reprintNativeChat: true });
    assert.equal(h.chatEl.querySelector('.mes[mesid="' + id + '"]'), null);
    host.destroy();
  }

  // clearChat removes the viewport before ST has finished loading its data.
  {
    const h = createMockStHarness(60);
    const host = createStageHost({ injectedDeps: h.deps, initialTailSize: 5, enableTelemetry: false });
    await host.init();
    h.chatEl.dispatchEvent({ type: 'scroll' });
    for (const row of [...h.chatEl.children]) row.remove();
    h.flushRaf();
    assert.equal(h.chatEl.children.length, 0, 'old scroll cannot recreate the previous chat');
    host.disableStageMode({ persist: false });
    assert.equal(h.chatEl.children.length, 0, 'off during save leaves the old chat cleared');
    h.chat.splice(0, 10);
    host.enableStageMode({ persist: false });
    assert.equal(h.chatEl.children.length, 0, 'on during loading waits for native print');
    h.flushRaf();
    assert.equal(h.chatEl.children.length, 0, 'queued scroll leaves the native loading gap empty');
    h.chatEl.dispatchEvent({ type: 'scroll' });
    h.flushRaf();
    assert.equal(h.chatEl.children.length, 0, 'scroll from clearing the chat cannot mount a second tail');
    for (let id = 45; id < 50; id++) host.bridge.addOneMessage(h.chat[id], { forceId: id });
    await h.eventSource.emit(host.bridge.getEventTypes().CHAT_CHANGED);
    assert.deepEqual(h.chatEl.children.filter(n => n.classList.contains('mes')).map(n => +n.getAttribute('mesid')),
      [45, 46, 47, 48, 49], 'resume with exactly one native tail');
    assert.equal(host.scrollToFloor(15), true);
    host.destroy();
  }

  // A steady scroll must not synchronously measure every live row again.
  for (const observed of [true, false]) {
    const h = createMockStHarness(60);
    let notify, reads = 0, gap = 0;
    h.chatEl.clientHeight = 520;
    h.chatEl.scrollHeight = 8400;
    h.win.getComputedStyle = node => {
      if (node.classList?.contains('mes')) reads++;
      return { rowGap: String(gap), marginTop: '0', marginBottom: '0' };
    };
    if (observed) h.win.ResizeObserver = class {
      constructor(fn) { notify = fn; }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const host = createStageHost({ injectedDeps: h.deps, initialTailSize: 5, enableTelemetry: false });
    await host.init();
    const scroll = () => {
      h.chatEl.scrollTop = 7880;
      h.chatEl.dispatchEvent({ type: 'scroll' });
      h.flushRaf();
    };
    scroll();
    reads = 0;
    const tail = h.chatEl.querySelector('.mes[mesid="59"]');
    tail.offsetHeight = 233;
    if (observed) {
      scroll();
      assert.equal(reads, 0, 'stable observed rows skip margin reads');
      notify([{ target: tail }]);
    } else {
      scroll();
      assert.ok(reads >= 5, 'without ResizeObserver, keep the synchronous fallback');
    }
    const index = host.virtualHistory.getHeightIndex();
    assert.equal(index.getHeight(59), 233);
    gap = 7;
    scroll();
    assert.equal(index.getHeight(59), 240, 'chat gap invalidates cached outer heights');
    host.destroy();
  }

  console.log('\n✅ ALL ST-OVERCLOCKING ENGINE (酒馆超频引擎) v' + EXTENSION_VERSION + ' ARCHITECTURAL SELF-TESTS PASSED (10/10 suites, 0 errors)!');
}

runAllTests().catch((err) => {
  console.error('❌ Self-test failed:', err);
  process.exitCode = 1;
});
