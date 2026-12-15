/**
 * Self-Contained Automated Verification Suite for st-stage-telemetry
 * Runs on pure Node 22 built-ins (zero npm dependencies, zero headless browser).
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import serverPlugin, {
  info as pluginInfo,
  init as pluginInit,
  exit as pluginExit,
  resetTelemetryState,
} from '../server-plugin/index.mjs';

import {
  createTelemetryAgent,
  sanitizePayload,
  extractTagSkeleton,
  renderDiagnosticsModal,
  formatAiTroubleshootingSummary,
  CLOUD_TAVERN_LAN_NOTICE,
  captureViewportLayoutMap,
  captureViewportScreenshot,
  sampleThermalAndPowerState,
  computeThermalLoadScore,
  runAutomatedAbComparison,
} from '../src/telemetry/telemetry-agent.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Minimal zero-dependency Express-compatible Router mock matching SillyTavern's src/plugin-loader.js
 */
function createMockExpressApp(mountPrefix = '/api/plugins/st-stage-host') {
  const stack = [];
  const router = {
    stack,
    get(path, handler) {
      stack.push({ method: 'GET', path, handler });
    },
    post(path, handler) {
      stack.push({ method: 'POST', path, handler });
    },
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    if (!urlObj.pathname.startsWith(mountPrefix)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not mounted' }));
      return;
    }
    const subPath = urlObj.pathname.slice(mountPrefix.length) || '/';
    const route = stack.find((r) => r.method === req.method && r.path === subPath);
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Route not found: ${req.method} ${subPath}` }));
      return;
    }
    await route.handler(req, res);
  });

  return { router, server };
}

/**
 * Minimal simulated browser DOM environment for exercising StageTelemetryAgent in pure Node 22.
 */
function createSimulatedBrowserEnv() {
  class MiniElement extends EventEmitter {
    constructor(tagName, ownerDoc) {
      super();
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.nodeName = this.tagName;
      this.ownerDocument = ownerDoc;
      this.id = '';
      this.className = '';
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this._innerHTML = '';
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
      if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v);
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...children) {
      for (const child of [...this.children]) child.remove();
      for (const child of children) this.appendChild(child);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    addEventListener(type, fn) {
      this.on(type, fn);
    }
    removeEventListener(type, fn) {
      this.off(type, fn);
    }
    set innerHTML(val) {
      this._innerHTML = String(val);
    }
    get innerHTML() {
      return this._innerHTML;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const selectors = selector.split(',').map((s) => s.trim());
      function walk(node) {
        for (const ch of node.children) {
          if (selectors.some((sel) => matchesCompoundSelector(ch, sel))) {
            results.push(ch);
          }
          walk(ch);
        }
      }
      walk(this);
      return results;
    }
  }

  function matchesSimpleSelector(el, sel) {
    if (sel === '*') return true;
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) return String(el.className || '').split(/\s+/).includes(sel.slice(1));
    return el.tagName === sel.toUpperCase();
  }

  function matchesCompoundSelector(el, compound) {
    const parts = compound.split(/\s+/);
    const last = parts[parts.length - 1];
    if (!matchesSimpleSelector(el, last)) return false;
    if (parts.length === 1) return true;
    let anc = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (anc && !matchesSimpleSelector(anc, parts[i])) {
        anc = anc.parentElement;
      }
      if (!anc) return false;
      anc = anc.parentElement;
    }
    return true;
  }

  const doc = new MiniElement('document', null);
  const body = new MiniElement('body', doc);
  doc.body = body;
  doc.documentElement = body;
  doc.visibilityState = 'visible';
  doc.appendChild(body);
  doc.createElement = (tag) => new MiniElement(tag, doc);
  doc.getElementById = (id) => {
    const all = doc.querySelectorAll('*');
    return all.find((n) => n.id === id) || null;
  };

  // Build #chat -> .mes[mesid="42"] -> <iframe>
  const chatEl = doc.createElement('div');
  chatEl.setAttribute('id', 'chat');
  body.appendChild(chatEl);

  const floor42 = doc.createElement('div');
  floor42.setAttribute('class', 'mes');
  floor42.setAttribute('mesid', '42');
  chatEl.appendChild(floor42);

  const iframe42 = doc.createElement('iframe');
  const iframeWin42 = new EventEmitter();
  iframeWin42.addEventListener = (t, fn) => iframeWin42.on(t, fn);
  iframeWin42.removeEventListener = (t, fn) => iframeWin42.off(t, fn);
  iframe42.contentWindow = iframeWin42;
  floor42.appendChild(iframe42);

  const win = new EventEmitter();
  win.document = doc;
  win.innerWidth = 1080;
  win.innerHeight = 2400;
  win.token = 'st-csrf-super-secret-token-998877';
  win.navigator = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36',
    platform: 'Linux armv8l (Termux)',
    clipboard: {
      lastCopied: '',
      async writeText(t) {
        this.lastCopied = t;
      },
    },
  };
  win.addEventListener = (t, fn) => win.on(t, fn);
  win.removeEventListener = (t, fn) => win.off(t, fn);

  const consoleLogs = [];
  const mockConsole = {
    error(...args) {
      consoleLogs.push({ type: 'error', args });
    },
    warn(...args) {
      consoleLogs.push({ type: 'warn', args });
    },
  };

  // Controllable PerformanceObserver mock for longtask injection
  const perfObservers = [];
  class MockPerformanceObserver {
    static supportedEntryTypes = ['longtask'];
    constructor(cb) {
      this.cb = cb;
    }
    observe() {
      perfObservers.push(this);
    }
    disconnect() {
      const idx = perfObservers.indexOf(this);
      if (idx >= 0) perfObservers.splice(idx, 1);
    }
  }

  function triggerLongTask(durationMs) {
    for (const obs of perfObservers) {
      obs.cb({
        getEntries: () => [{ entryType: 'longtask', name: 'self', duration: durationMs }],
      });
    }
  }

  const stEvents = new EventEmitter();
  const stContext = {
    version: '1.19.1',
    extensionSettings: {
      'st-stage-host': { enabled: true },
      TavernHelper: { allow_streaming: false },
    },
    event_types: {
      GENERATION_STARTED: 'generation_started',
      STREAM_TOKEN_RECEIVED: 'stream_token_received',
      GENERATION_ENDED: 'generation_ended',
      CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    },
    eventSource: stEvents,
    getRequestHeaders() {
      return {
        'Content-Type': 'application/json',
        'X-CSRF-Token': win.token,
      };
    },
  };
  win.SillyTavern = { getContext: () => stContext };

  return {
    win,
    doc,
    chatEl,
    floor42,
    iframe42,
    iframeWin42,
    mockConsole,
    consoleLogs,
    MockPerformanceObserver,
    triggerLongTask,
    stEvents,
    stContext,
  };
}

/**
 * Helper to open an SSE client connection and collect parsed SSE events.
 */
function openSseClient(url) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buffer = '';
    const waiters = [];

    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        let errBody = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (errBody += c));
        res.on('end', () => reject(new Error(`SSE HTTP ${res.statusCode}: ${errBody}`)));
        return;
      }

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const rawFrame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (rawFrame.startsWith(':')) continue; // heartbeat comment
          let eventType = 'message';
          const dataLines = [];
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event:')) eventType = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const parsed = { event: eventType, data: JSON.parse(dataLines.join('\n')) };
            events.push(parsed);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].predicate(parsed)) {
                const w = waiters.splice(i, 1)[0];
                clearTimeout(w.timer);
                w.resolve(parsed);
              }
            }
          }
        }
      });

      resolve({
        res,
        events,
        waitForEvent(predicate, timeoutMs = 4000) {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => rejWait(new Error('SSE event wait timeout')), timeoutMs);
            waiters.push({ predicate, resolve: resWait, timer });
          });
        },
        close() {
          req.destroy();
        },
      });
    });

    req.on('error', reject);
  });
}

async function testConsoleChannel() {
  const b = createSimulatedBrowserEnv();
  const extra = b.doc.createElement('div');
  extra.className = 'mes';
  b.doc.body.appendChild(extra);
  extra.appendChild(b.doc.createElement('iframe'));
  const requests = [];
  let commands = 0;
  let nextFrame;
  const agent = createTelemetryAgent({
    windowObj: b.win, documentObj: b.doc, consoleObj: b.mockConsole, flushIntervalMs: 0,
    requestAnimationFrameFn: handler => { nextFrame = handler; return 1; },
    cancelAnimationFrameFn() {},
    fetchFn: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({
        ok: true, service: 'tw-oce-hub', statsOnly: true, commands: [{ type: 'ignored' }],
      }) };
    },
  });
  agent.executeRemoteCommand = () => { commands++; };
  try {
    assert.equal(agent.perfMetrics.fps, null);
    for (let i = 0; i <= 144; i++) nextFrame(i * 1000 / 144);
    assert.equal(agent.perfMetrics.fps, 144);
    b.doc.emit('visibilitychange');
    assert.equal(agent.perfMetrics.fps, null);
    nextFrame(5000);
    assert.equal(agent.perfMetrics.frameDropCount, 0);
    assert.equal(b.iframeWin42.listenerCount('error'), 1);
    b.iframe42.emit('load');
    assert.equal(b.iframeWin42.listenerCount('error'), 1);
    const capturedWarn = b.mockConsole.warn;
    const companionWarn = b.mockConsole.warn = (...args) => capturedWarn(...args);
    agent.stop();
    assert.equal(b.mockConsole.warn, companionWarn, 'Leave other extensions in place on stop');
    const size = agent.logs.length;
    b.mockConsole.warn('after-stop');
    assert.equal(agent.logs.length, size);
    assert.equal(b.iframeWin42.listenerCount('error'), 0);
    assert.equal(b.iframe42.listenerCount('load'), 0);
    agent.start();
    b.mockConsole.warn('after-restart');
    assert.equal(agent.logs.filter(entry => entry.message === 'after-restart').length, 1);
    assert.equal(b.iframeWin42.listenerCount('error'), 1);
    agent.recordEvent({ level: 'INFO', category: 'PERF', message: 'private-fixture' });
    agent.recordEvent({ level: 'ERROR', category: 'IFRAME', message: 'check-local-only' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 0);
    const pending = agent.flush();
    const pairing = agent._finalizeTwHubConnection('127.0.0.1', 18920, 'http://127.0.0.1:18920', '123456', true);
    assert.equal((await pending).cancelled, true);
    assert.equal((await pairing).ok, true);
    assert.equal(requests.length, 1);
    agent.disconnectTwHub();
    assert.equal((await agent.pairWithTwHub({ pin: '123456', requireStatsOnly: true })).ok, true);
    agent.recordEvent({ level: 'ERROR', category: 'IFRAME', message: 'private-fixture' });
    assert.deepEqual(await agent.uploadDiagnosticArtifact('test', {}), []);
    await agent.flush();
    assert.equal(commands, 0);
    assert.equal(requests.length, 4);
    for (const { url, options } of requests) {
      assert.equal(options.redirect, 'error');
      if (!options.body) continue;
      const data = JSON.parse(options.body);
      assert.deepEqual(Object.keys(data), ['perfMetrics']);
      assert.ok(Object.values(data.perfMetrics).every(Number.isFinite));
      assert.equal(data.perfMetrics.domMesCount, 1);
      assert.equal(data.perfMetrics.activeIframes, 1);
      assert.equal(options.body.includes('private-fixture'), false);
    }
    agent.disconnectTwHub();
    const cancel = new AbortController();
    agent.fetchFn = async (url, options) => {
      if (options.method === 'GET') return { ok: true, json: async () => ({ ok: true, service: 'tw-oce-hub', statsOnly: true }) };
      cancel.abort();
      return { ok: true, json: async () => ({ ok: true }) };
    };
    await assert.rejects(agent.pairWithTwHub({ pin: '123456', signal: cancel.signal }), /取消配对/);
    assert.equal(agent.twHub.connected, false);
  } finally {
    agent.destroy();
    assert.equal(b.iframeWin42.listenerCount('unhandledrejection'), 0);
  }
}

async function runTests() {
  await testConsoleChannel();
  console.log('▶ Numeric-only TW window, live floor count, refresh rate, cleanup and cancelled pairing passed.');
  console.log('=== [1/7] Verifying Server Plugin Contract & Privacy Sanitizer ===');
  assert.equal(pluginInfo.id, 'st-stage-host');
  assert.equal(typeof pluginInfo.name, 'string');
  assert.equal(typeof pluginInfo.description, 'string');
  assert.equal(typeof serverPlugin.init, 'function');
  assert.equal(typeof serverPlugin.exit, 'function');

  resetTelemetryState();

  // Privacy sanitizer checks: keys, tokens, cookies, and RP chat prose redaction + tag skeleton preservation
  const dirtySample = {
    message: 'API call failed with key sk-secret1234567890abcdef and Google AIzaSyFakeKeyForTesting1234567890',
    headers: {
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload',
      'X-CSRF-Token': 'csrf_9988776655',
      Cookie: 'connect.sid=s%3Atopsecretcookievalue',
    },
    mes: '「不要过来！」少女低声说道。\n<status_bar>好感度: 95 | 秘密地点: 星辉圣殿</status_bar>\n<div class="card"><script>init()</script></div>',
  };
  const sanitized = sanitizePayload(dirtySample);
  const serializedSanitized = JSON.stringify(sanitized);
  assert.ok(!serializedSanitized.includes('sk-secret1234567890abcdef'), 'OpenAI key must be scrubbed');
  assert.ok(!serializedSanitized.includes('AIzaSyFakeKeyForTesting'), 'Google key must be scrubbed');
  assert.ok(!serializedSanitized.includes('topsecretcookievalue'), 'Cookie must be scrubbed');
  assert.ok(!serializedSanitized.includes('不要过来'), 'RP chat prose must be redacted by default');
  assert.ok(!serializedSanitized.includes('星辉圣殿'), 'RP tag inner prose must be redacted by default');
  assert.ok(sanitized.mes.includes('<status_bar>...</status_bar>'), 'Tag skeleton must be preserved');
  assert.ok(sanitized.message.includes('[REDACTED_KEY]'), 'Replaced with [REDACTED_KEY]');

  const skel = extractTagSkeleton('<thinking>Private plan</thinking>Hello!<status_bar>HP:100</status_bar>');
  assert.ok(skel.includes('<thinking>...</thinking><status_bar>...</status_bar>'));
  assert.ok(!skel.includes('Private plan'));

  console.log('=== [2/7] Mounting Server Plugin Express Routes & Verifying Default-OFF LAN State ===');
  const { router, server: stMainServer } = createMockExpressApp('/api/plugins/st-stage-host');
  await pluginInit(router);
  assert.ok(router.stack.length >= 4, 'Plugin must register /ingest, /lan-status, /lan-toggle, /bundle routes');

  await new Promise((resolve) => stMainServer.listen(0, '127.0.0.1', resolve));
  const stPort = stMainServer.address().port;
  const stPluginBase = `http://127.0.0.1:${stPort}/api/plugins/st-stage-host`;

  const initialLanRes = await fetch(`${stPluginBase}/lan-status`);
  assert.equal(initialLanRes.status, 200);
  const initialLanStatus = await initialLanRes.json();
  assert.equal(initialLanStatus.lanEnabled, false, 'LAN Diagnostic Server MUST be OFF by default');
  assert.match(initialLanStatus.token, /^\d{6}$/, '6-digit numeric PIN token generated');
  assert.ok(String(initialLanStatus.lanOnlyNotice || '').includes('云酒馆'), 'Explicit Cloud-Tavern LAN-only notice present');

  console.log('=== [3/7] Simulating Frontend 5-Source Telemetry Capture & Offline Fallback ===');
  const browser = createSimulatedBrowserEnv();

  // Verify offline fallback modal & local bundle export when pointing to an unreachable plugin path
  const offlineAgent = createTelemetryAgent({
    windowObj: browser.win,
    documentObj: browser.doc,
    consoleObj: { error() {}, warn() {} },
    pluginBaseUrl: `http://127.0.0.1:${stPort}/api/plugins/non-existent`,
    flushIntervalMs: 0,
  });
  offlineAgent.recordEvent({ level: 'WARN', category: 'PERF', message: 'Offline test event sk-offlinekey1234567890abcd' });
  const offlineModal = await renderDiagnosticsModal(offlineAgent, { documentObj: browser.doc });
  assert.ok(offlineModal.children[0].children[0].innerHTML.includes('纯前端离线诊断模式'), 'Offline fallback banner rendered');
  const offlineBundle = offlineAgent.exportDiagnosticBundle();
  assert.equal(offlineBundle.schemaVersion, 1);
  assert.ok(!JSON.stringify(offlineBundle).includes('sk-offlinekey1234567890abcd'));
  offlineModal.remove();
  offlineAgent.destroy();

  // Now instantiate main live agent connected to our mounted Server Plugin
  let stageModeState = true;
  const agent = createTelemetryAgent({
    windowObj: browser.win,
    documentObj: browser.doc,
    consoleObj: browser.mockConsole,
    PerformanceObserverClass: browser.MockPerformanceObserver,
    stContext: browser.stContext,
    pluginBaseUrl: stPluginBase,
    flushIntervalMs: 0,
    onToggleStageMode: (enabled) => {
      stageModeState = enabled;
    },
  });

  // 1) Console error with leaked fake key sk-secret1234567890abcdef + embedded RP tag prose
  browser.mockConsole.error(
    'LLM Proxy request failed with key sk-secret1234567890abcdef while parsing <status_bar>秘密剧情文本</status_bar>',
    new Error('HTTP 502 Bad Gateway (Authorization: Bearer superSecretBearerToken987654321)')
  );

  // 2) Child #chat iframe crash on floor #42 (mesid=42)
  const iframeErr = new ReferenceError('updateCharacterStatusCard is not defined');
  browser.iframeWin42.emit('error', {
    message: 'Uncaught ReferenceError: updateCharacterStatusCard is not defined',
    lineno: 87,
    colno: 14,
    error: iframeErr,
  });

  // 3) ST Lifecycle (GENERATION_STARTED -> TTFT -> Slow Display Regex -> GENERATION_ENDED)
  browser.stEvents.emit('generation_started');
  browser.stEvents.emit('stream_token_received');
  agent.recordSkippedStreamReflow(28);
  agent.recordRegexTiming(' ornate-border-markdown-regex ', 46.5, '「绝密角色台词」<status_bar>HP:80</status_bar>');
  browser.stEvents.emit('generation_ended');

  // 4) 140ms Long-Task during CHARACTER_MESSAGE_RENDERED
  const hookStart = agent.beginHook('CHARACTER_MESSAGE_RENDERED');
  browser.triggerLongTask(140);
  agent.endHook('CHARACTER_MESSAGE_RENDERED', hookStart - 142, { mesid: 42, alwaysLog: true });

  // Flush captured telemetry to Server Plugin
  const flushResult = await agent.flush();
  assert.equal(flushResult.ok, true);
  assert.ok(flushResult.eventCount >= 5, 'Events stored in Server Plugin ring buffer');

  console.log('=== [4/7] Enabling Dedicated 0.0.0.0 LAN Server (including Port-Busy Fallback Check) ===');
  // Occupy an ephemeral blocker port first to verify automatic EADDRINUSE fallback works!
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, '0.0.0.0', resolve));
  const blockedPort = blocker.address().port;

  const toggleOnRes = await agent.toggleLanServer({ enabled: true, port: blockedPort });
  assert.equal(toggleOnRes.ok, true);
  assert.equal(toggleOnRes.lanEnabled, true);
  assert.notEqual(toggleOnRes.port, blockedPort, 'LAN server automatically fell back when requested port was busy');
  assert.ok(toggleOnRes.port > 0);
  assert.ok(Array.isArray(toggleOnRes.lanUrls) && toggleOnRes.lanUrls.length >= 1);

  await new Promise((resolve) => blocker.close(resolve));

  const lanPort = toggleOnRes.port;
  const pairingToken = toggleOnRes.token;
  const lanBase = `http://127.0.0.1:${lanPort}`;

  // Also verify HUD modal displays active LAN pairing URLs when Server Plugin LAN is ON
  const onlineModal = await renderDiagnosticsModal(agent, { documentObj: browser.doc });
  assert.ok(onlineModal.children[0].children[0].innerHTML.includes(pairingToken), 'HUD modal displays active 6-char pairing token');
  onlineModal.remove();

  console.log('=== [5/7] Verifying Token Security (401 Rejection) & PC Remote Console UI ===');
  const unauthRoot = await fetch(`${lanBase}/`);
  assert.equal(unauthRoot.status, 401, 'Missing token on GET / must return 401');

  const wrongTokenBundle = await fetch(`${lanBase}/api/bundle?token=ZZZZZZ`);
  assert.equal(wrongTokenBundle.status, 401, 'Wrong token on GET /api/bundle must return 401');

  const wrongHeaderCmd = await fetch(`${lanBase}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Stage-Token': 'BADTOK' },
    body: JSON.stringify({ command: 'ping' }),
  });
  assert.equal(wrongHeaderCmd.status, 401, 'Wrong X-Stage-Token header must return 401');

  // Authorized PC Console HTML UI check
  const consoleUiRes = await fetch(`${lanBase}/?token=${encodeURIComponent(pairingToken)}`);
  assert.equal(consoleUiRes.status, 200);
  assert.ok((consoleUiRes.headers.get('content-type') || '').includes('text/html'));
  const consoleHtml = await consoleUiRes.text();
  assert.ok(consoleHtml.includes('ST-StageHost 局域网远程诊断台'));
  assert.ok(consoleHtml.includes('下载脱敏诊断包 (.json)'));
  assert.ok(consoleHtml.includes('复制 AI 排障摘要'));

  console.log('=== [6/7] Verifying SSE Real-Time Stream, Redaction & Bottleneck Hints ===');
  const sseClient = await openSseClient(`${lanBase}/api/stream?token=${encodeURIComponent(pairingToken)}`);
  const snapEvent = await sseClient.waitForEvent((e) => e.event === 'snapshot');
  assert.equal(snapEvent.data.schemaVersion, 1);

  // Emit a live frontend event and verify SSE pushes `batch` within milliseconds!
  browser.mockConsole.warn('Live streaming warning with key sk-anotherSecretKey998877665544');
  await agent.flush();
  const liveBatchEvent = await sseClient.waitForEvent((e) => e.event === 'batch');
  assert.ok(Array.isArray(liveBatchEvent.data.events) && liveBatchEvent.data.events.length >= 1);
  assert.ok(!JSON.stringify(liveBatchEvent.data).includes('sk-anotherSecretKey998877665544'));

  // Fetch machine-readable /api/bundle via X-Stage-Token header + check CORS header
  const bundleRes = await fetch(`${lanBase}/api/bundle`, {
    headers: { 'X-Stage-Token': pairingToken },
  });
  assert.equal(bundleRes.status, 200);
  assert.equal(bundleRes.headers.get('access-control-allow-origin'), '*', 'CORS header present for PC tools/AGY');
  const bundle = await bundleRes.json();
  const bundleRawStr = JSON.stringify(bundle);

  assert.equal(bundle.schemaVersion, 1);
  assert.ok(!bundleRawStr.includes('sk-secret1234567890abcdef'), 'Leaked OpenAI key completely scrubbed from bundle');
  assert.ok(!bundleRawStr.includes('superSecretBearerToken987654321'), 'Leaked Bearer token completely scrubbed');
  assert.ok(!bundleRawStr.includes('秘密剧情文本'), 'Embedded RP tag text scrubbed');
  assert.ok(!bundleRawStr.includes('绝密角色台词'), 'Regex sample RP chat prose scrubbed');
  assert.ok(bundleRawStr.includes('[REDACTED_KEY]'), '[REDACTED_KEY] marker present');

  // Verify bottleneckHints accurately flags BOTH the 140ms long-task during CHARACTER_MESSAGE_RENDERED & floor #42 iframe error!
  const hintTitles = bundle.bottleneckHints.map((h) => h.title);
  console.log('  Detected Bottleneck Hints:', hintTitles);

  const hasFloor42Hint = bundle.bottleneckHints.some(
    (h) => h.category === 'IFRAME' && String(h.mesid) === '42' && /floor #42/i.test(h.title)
  );
  assert.ok(hasFloor42Hint, 'bottleneckHints must flag Iframe error in floor #42');

  const has140msHookHint = bundle.bottleneckHints.some(
    (h) =>
      h.category === 'PERF' &&
      h.hook === 'CHARACTER_MESSAGE_RENDERED' &&
      Number(h.durationMs) === 140 &&
      /CHARACTER_MESSAGE_RENDERED/.test(h.title)
  );
  assert.ok(has140msHookHint, 'bottleneckHints must flag 140ms long-task during CHARACTER_MESSAGE_RENDERED');

  const hasSlowRegexHint = bundle.bottleneckHints.some((h) => h.id === 'slow-display-regex');
  assert.ok(hasSlowRegexHint, 'bottleneckHints must flag Slow Display Regex >25ms');

  const aiSummary = formatAiTroubleshootingSummary(bundle);
  assert.ok(aiSummary.includes('floor #42'));
  assert.ok(aiSummary.includes('CHARACTER_MESSAGE_RENDERED'));

  console.log('=== [7/7] Verifying PC -> ST Bidirectional Command Queue & Clean Shutdown ===');
  const badCmdRes = await fetch(`${lanBase}/api/command?token=${encodeURIComponent(pairingToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'eval_arbitrary_js' }),
  });
  assert.equal(badCmdRes.status, 400, 'Unsafe commands must be rejected');

  const cmdRes1 = await fetch(`${lanBase}/api/command?token=${encodeURIComponent(pairingToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'capture_dom_stats' }),
  });
  assert.equal(cmdRes1.status, 200);

  const cmdRes2 = await fetch(`${lanBase}/api/command?token=${encodeURIComponent(pairingToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'toggle_stage_mode' }),
  });
  assert.equal(cmdRes2.status, 200);

  // Frontend flush drains and executes both piggybacked commands
  await agent.flush();
  assert.equal(stageModeState, false, 'toggle_stage_mode command executed on frontend');

  const afterCmdBundleRes = await fetch(`${lanBase}/api/bundle?token=${encodeURIComponent(pairingToken)}`);
  const afterCmdBundle = await afterCmdBundleRes.json();
  assert.equal(afterCmdBundle.perfMetrics.domMesCount, 1);
  assert.equal(afterCmdBundle.perfMetrics.activeIframes, 1);
  assert.ok(
    afterCmdBundle.logs.some((l) => l.code === 'DOM_STATS_SNAPSHOT'),
    'Frontend DOM snapshot response arrived in server logs'
  );

  // Clean shutdown
  sseClient.close();
  agent.destroy();
  await pluginExit();
  await new Promise((resolve) => stMainServer.close(resolve));

  const postExitStatus = await (async () => {
    try {
      await fetch(`${lanBase}/api/bundle?token=${encodeURIComponent(pairingToken)}`);
      return 'STILL_OPEN';
    } catch {
      return 'CLOSED';
    }
  })();
  assert.equal(postExitStatus, 'CLOSED', 'LAN HTTP server cleanly closed after exit()');

  console.log('=== [8/8] Verifying 6-Digit PIN Pure-Frontend TW Hub Pairing, Screenshot & Thermal A/B Comparison ===');
  assert.ok(CLOUD_TAVERN_LAN_NOTICE.includes('云酒馆'), 'CLOUD_TAVERN_LAN_NOTICE explicitly documents Cloud ST boundary');

  // Enhance simulated browser with 2D canvas mock + SillyDroid thermal bridge + bounding rects
  const browser2 = createSimulatedBrowserEnv();
  const TINY_PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const origCreateEl = browser2.doc.createElement.bind(browser2.doc);
  browser2.doc.createElement = (tag) => {
    const el = origCreateEl(tag);
    el.getBoundingClientRect = () => ({ left: 6, top: 60, right: 406, bottom: 320, width: 400, height: 260 });
    if (String(tag).toLowerCase() === 'canvas') {
      el.width = 412;
      el.height = 915;
      el.getContext = () => ({
        scale() {},
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        moveTo() {},
        lineTo() {},
        arcTo() {},
        quadraticCurveTo() {},
        closePath() {},
        clip() {},
        fill() {},
        stroke() {},
        fillRect() {},
        strokeRect() {},
        fillText() {},
        drawImage() {},
        measureText: (txt) => ({ width: String(txt || '').length * 7 }),
        createLinearGradient: () => ({ addColorStop() {} }),
      });
      el.toDataURL = () => TINY_PNG_DATA_URL;
    }
    return el;
  };
  browser2.doc.querySelector = (sel) => browser2.doc.querySelectorAll(sel)[0] || null;
  for (const existingEl of [browser2.doc.body, browser2.chatEl, browser2.floor42, browser2.iframe42]) {
    existingEl.getBoundingClientRect = () => ({ left: 6, top: 80, right: 406, bottom: 380, width: 400, height: 300 });
    existingEl.querySelector = (sel) => existingEl.querySelectorAll(sel)[0] || null;
  }
  browser2.win.innerWidth = 412;
  browser2.win.innerHeight = 915;
  browser2.win.devicePixelRatio = 2;
  browser2.win.getComputedStyle = () => ({
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    backgroundColor: 'rgb(22, 27, 38)',
    backgroundImage: 'none',
    borderColor: 'rgba(255,255,255,0.1)',
    borderTopColor: 'rgba(255,255,255,0.1)',
    borderTopWidth: '1px',
    borderTopLeftRadius: '12px',
    color: '#e2e8f0',
    fontSize: '14px',
    fontWeight: '400',
    fontFamily: 'sans-serif',
    lineHeight: '20px',
    paddingLeft: '12px',
    paddingRight: '12px',
    paddingTop: '10px',
    overflow: 'visible',
    overflowX: 'visible',
    overflowY: 'visible',
  });

  // Simulate real SillyDroid Android getSystemInfo() schema: { power: { thermalStatus, powerSaveMode }, battery: { levelPercent, charging } }
  let oceEnabledSim = true;
  browser2.win.SillyDroidAndroidHostBridge = {
    getSystemInfo: () => JSON.stringify({
      power: {
        thermalStatus: oceEnabledSim ? 'NONE' : 'MODERATE',
        powerSaveMode: false,
      },
      battery: {
        levelPercent: 84,
        charging: false,
      },
    }),
  };

  const thermalOn = await sampleThermalAndPowerState(browser2.win);
  assert.equal(thermalOn.thermalStatus, 'NONE');
  assert.equal(thermalOn.batteryPercent, 84);
  const highScore = computeThermalLoadScore({
    domNodes: 32000,
    liveIframes: 95,
    tbtMsPerSec: 320,
    p95FrameGapMs: 85,
  });
  const lowScore = computeThermalLoadScore({
    domNodes: 190,
    liveIframes: 2,
    tbtMsPerSec: 0,
    p95FrameGapMs: 16.7,
  });
  assert.ok(highScore > lowScore + 45, `Expected high thermal score (${highScore}) >> low score (${lowScore})`);

  const shotCheck = await captureViewportScreenshot({ windowObj: browser2.win, documentObj: browser2.doc });
  assert.equal(shotCheck.ok, true);
  assert.ok(shotCheck.dataUrl.startsWith('data:image/png;base64,'));
  const layoutCheck = captureViewportLayoutMap({ windowObj: browser2.win, documentObj: browser2.doc });
  assert.equal(layoutCheck.viewport.width, 412);

  // Test live pairing with TavernWeave oce-lan-bridge.mjs Receiver Hub if available in sibling workspace,
  // or self-contained /oce-hub/* mock server when running standalone
  const twBridgeCandidate = process.env.OCE_TW_BRIDGE || fileURLToPath(new URL(
    '../../TavernWeave/skills/sillytavern-runtime-debug/scripts/oce-lan-bridge.mjs', import.meta.url
  ));

  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oce-tw-pin-test-'));
  let closeTwHub = null;
  let twHubPort = 0;
  const testPin = '482915';

  if (fs.existsSync(twBridgeCandidate)) {
    const twMod = await import(pathToFileURL(twBridgeCandidate).href);
    console.log('▶ Using sibling TavernWeave receiver');
    const hub = await twMod.startTwOceReceiverHub({
      host: '127.0.0.1', pin: testPin,
      port: 0,
      outDir: tmpOutDir,
      quiet: true,
    });
    twHubPort = hub.port;
    closeTwHub = () => hub.close();
  } else {
    // Standalone fallback mini-hub implementing the exact same /oce-hub/* 6-digit PIN contract
    const fallbackHub = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const parsed = body ? JSON.parse(body) : {};
        const pin = u.searchParams.get('pin') || req.headers['x-oce-pin'] || parsed.pin;
        if (pin !== testPin) {
          res.statusCode = 401;
          res.end(JSON.stringify({ ok: false, error: 'Invalid 6-digit PIN' }));
          return;
        }
        if (u.pathname === '/oce-hub/hello') {
          res.end(JSON.stringify({ ok: true, service: 'tw-oce-hub' }));
        } else if (u.pathname === '/oce-hub/ingest') {
          res.end(JSON.stringify({ ok: true, commands: [] }));
        } else if (u.pathname === '/oce-hub/artifact') {
          if (parsed.kind === 'screenshot') {
            fs.writeFileSync(path.join(tmpOutDir, 'latest-screenshot.png'), Buffer.from('PNG'));
          } else if (parsed.kind === 'ab-report') {
            fs.writeFileSync(path.join(tmpOutDir, 'latest-ab-report.md'), String(parsed.payload?.markdownSummary || '# AB'));
          }
          res.end(JSON.stringify({ ok: true, kind: parsed.kind }));
        }
      });
    });
    await new Promise((r) => fallbackHub.listen(0, '127.0.0.1', r));
    twHubPort = fallbackHub.address().port;
    closeTwHub = () => new Promise((r) => fallbackHub.close(r));
  }

  const mobileAgent = createTelemetryAgent({
    windowObj: browser2.win,
    documentObj: browser2.doc,
    consoleObj: { error() {}, warn() {} },
    pluginBaseUrl: 'http://127.0.0.1:9/unreachable',
    flushIntervalMs: 0,
    getHost: () => ({
      isStageModeEnabled: () => oceEnabledSim,
      enableStageMode(options) {
        assert.equal(options.persist, false);
        oceEnabledSim = true;
      },
      disableStageMode(options) {
        assert.equal(options.persist, false);
        oceEnabledSim = false;
      },
      getHardwareProfile: () => ({
        deviceCategoryLabel: '安卓手机 (SillyDroid)',
        chipModel: 'Snapdragon 8 Gen 3',
        sillyDroid: { detected: true },
      }),
      getDiagnostics: () => ({
        enabled: oceEnabledSim,
        tierLabel: '旗舰档',
        activeRange: '0..0',
        frozenCount: 0,
        unloadedCount: 0,
      }),
    }),
  });

  try {
    // Verify wrong PIN fails immediately (<50ms) with clear PIN mismatch error
    await assert.rejects(
      () => mobileAgent.pairWithTwHub({ pin: '999999', hostHint: '127.0.0.1', port: twHubPort }),
      /PIN/
    );

    // Verify valid 6-digit PIN pairs pure-frontend OCE with PC TW Receiver Hub
    const goodPair = await mobileAgent.pairWithTwHub({ pin: testPin, hostHint: '127.0.0.1', port: twHubPort });
    assert.equal(goodPair.ok, true, 'Pure-frontend 6-digit PIN pairing succeeded');

    const shotUpload = await mobileAgent.captureAndSendScreenshot({ reason: 'unit-test' });
    assert.equal(shotUpload.ok, true, 'Screenshot captured and uploaded to TW Hub');

    const abReport = await mobileAgent.runAndSendAbComparison({ phaseDurationMs: 120 });
    assert.equal(abReport.schemaVersion, 1, 'A/B Performance & Thermal comparison completed and uploaded to TW Hub');
    assert.equal(abReport.oceOn.thermalStatusEnd, 'NONE');
    assert.equal(abReport.nativeOff.thermalStatusEnd, 'MODERATE');
    assert.equal(oceEnabledSim, true);
    assert.equal(abReport.oceOn.chatMountBlockingMs, null, 'already active has no measured switch');
    let active = false;
    const comparisonHost = {
      isStageModeEnabled: () => active,
      enableStageMode({ persist }) { assert.equal(persist, false); active = true; },
      disableStageMode({ persist }) { assert.equal(persist, false); active = false; },
    };
    await assert.rejects(runAutomatedAbComparison({
      win: browser2.win, doc: browser2.doc, host: comparisonHost, phaseDurationMs: 40,
      captureScreenshotFn() { throw new Error('capture cancelled'); },
    }), /capture cancelled/);
    assert.equal(active, false, 'failed comparison restores the original preference');
    for (const reason of ['layout', 'chat']) {
      let disconnects = 0;
      let tick = 0;
      const chat = [{}];
      const scroller = {
        scrollTop: 83,
        clientHeight: 400,
        get scrollHeight() {
          if (reason === 'layout' && tick === 2) throw new Error('height unavailable');
          return 4000;
        },
      };
      const win = {
        performance: { now: () => tick * 16 },
        requestAnimationFrame(cb) {
          queueMicrotask(() => {
            if (++tick === 2 && reason === 'chat') {
              chat[0] = {};
              scroller.scrollTop = 65;
            }
            cb(tick * 16);
          });
        },
        PerformanceObserver: class {
          observe() {}
          disconnect() { disconnects++; }
        },
      };
      await assert.rejects(runAutomatedAbComparison({
        win, doc: null, phaseDurationMs: 50,
        host: { ...comparisonHost, bridge: { getChat: () => chat, getChatElement: () => scroller } },
      }), reason === 'layout' ? /height unavailable/ : /聊天已变化/);
      assert.equal(disconnects, 1, 'release phase observer on interruption');
      assert.equal(active, false, 'restore the previous acceleration state');
      assert.equal(scroller.scrollTop, reason === 'layout' ? 83 : 65, 'never move the new chat');
    }

    assert.ok(fs.existsSync(path.join(tmpOutDir, 'latest-screenshot.png')), 'latest-screenshot.png saved on PC');
    assert.ok(fs.existsSync(path.join(tmpOutDir, 'latest-ab-report.md')), 'latest-ab-report.md saved on PC');
  } finally {
    mobileAgent.destroy();
    if (closeTwHub) await closeTwHub();
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  }

  console.log('\n✅ ALL TELEMETRY, 6-DIGIT PIN PAIRING, SCREENSHOT & THERMAL A/B TESTS PASSED (8/8 suites)!');
}

runTests().catch((err) => {
  console.error('❌ TEST SUITE FAILED:', err);
  // The assertion may have interrupted an HTTP fixture before its teardown.
  process.exit(1);
});
