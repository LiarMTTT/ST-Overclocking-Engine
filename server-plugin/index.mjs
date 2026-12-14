/**
 * ST-StageHost Companion SillyTavern Server Plugin
 * Dual-Channel Telemetry Collector & Zero-Dependency LAN/Wi-Fi Remote Diagnostic Server
 *
 * Pure Node 22 built-ins ONLY: node:http, node:os, node:crypto, node:url
 */

import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import { renderLanConsoleHtml } from './lan-console-ui.mjs';

export const info = {
  id: 'st-stage-host',
  name: 'ST-Overclocking Engine (酒馆超频引擎) Telemetry & LAN PIN Diagnostics',
  description: 'Same-Wi-Fi 6-digit PIN pairing, real-device screenshot & thermal A/B comparison relay for ST-Overclocking Engine & TavernWeave (LAN only; Cloud ST uses offline JSON export).',
};

const DEFAULT_LAN_PORT = 18910;
const DEFAULT_UDP_DISCOVERY_PORT = 18911;
const MAX_RING_EVENTS = 2000;
const MAX_COMMAND_QUEUE = 50;
const MAX_ARTIFACTS = 10;
const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MB for PNG screenshots & A/B bundles

const SAFE_COMMANDS = new Set([
  'ping',
  'capture_dom_stats',
  'toggle_stage_mode',
  'dump_hook_timings',
  'gc_iframes',
  'capture_screenshot',
  'run_ab_compare',
]);

// Secret scrubbing patterns (server-side defense-in-depth safeguard)
const SECRET_PATTERNS = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bAIza[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bghp_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { re: /((?:api[_-]?key|access[_-]?token|csrf[_-]?token|x-csrf-token|password|secret)\s*[:=]\s*["']?)([^"'\s,&;]{8,})/gi, replacement: '$1[REDACTED_SECRET]' },
  { re: /((?:cookie|set-cookie)\s*[:=]\s*)([^\r\n]+)/gi, replacement: '$1[REDACTED_COOKIE]' },
];

const SENSITIVE_OBJECT_KEYS = /^(authorization|cookie|set-cookie|x-csrf-token|csrf-token|csrftoken|api_key|apikey|secret|password|access_token)$/i;

/**
 * Recursively scrubs leaked API keys, Bearer tokens, CSRF tokens, and cookies on the server.
 */
export function redactSecretsServer(value, seen = new WeakSet(), depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') {
    let out = value;
    for (const { re, replacement } of SECRET_PATTERNS) {
      out = out.replace(re, replacement);
    }
    return out;
  }
  if (typeof value !== 'object') return value;
  if (depth > 12) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsServer(item, seen, depth + 1));
  }

  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_OBJECT_KEYS.test(k)) {
      clean[k] = '[REDACTED_SECRET]';
    } else {
      clean[k] = redactSecretsServer(v, seen, depth + 1);
    }
  }
  return clean;
}

function generatePairingToken(length = 6) {
  // Pure 6-digit numeric PIN for fast mobile keypad pairing on the same Wi-Fi network
  const alphabet = '0123456789';
  const bytes = crypto.randomBytes(length);
  let token = '';
  for (let i = 0; i < length; i++) {
    token += alphabet[bytes[i] % alphabet.length];
  }
  return token;
}

function createInitialState() {
  return {
    maxEvents: MAX_RING_EVENTS,
    logs: [],
    totalIngested: 0,
    sessionMeta: {
      stVersion: 'unknown',
      userAgent: '',
      platform: '',
      viewport: '',
      activeExtensions: [],
      tavernHelperAllowStreaming: false,
      stageModeEnabled: true,
      redactChatText: true,
      includeRawSnippets: false,
      lastUpdatedAt: null,
    },
    hookHealth: {
      ttftSamplesMs: [],
      streamDurationSamplesMs: [],
      isFinalFormatSamplesMs: [],
      characterMessageRenderedSamplesMs: [],
      slowRegexes: [],
      hooks: {},
    },
    perfSummary: {
      fps: null,
      maxFrameGapMs: 0,
      frameDropCount: 0,
      domMesCount: 0,
      totalDomNodes: null,
      activeIframes: 0,
      iframeErrorCount: 0,
      skippedStreamReflows: 0,
      longTaskCount: 0,
      maxLongTaskMs: 0,
      lastTtftMs: null,
      lastStreamDurationMs: null,
      lastFormatDurationMs: null,
      lastRenderHookDurationMs: null,
      activePhase: 'idle',
      errorCount: 0,
      warnCount: 0,
    },
    commandQueue: [],
    artifacts: [],
    lan: {
      enabled: false,
      requestedPort: DEFAULT_LAN_PORT,
      boundPort: null,
      token: generatePairingToken(6),
      server: null,
      udpSocket: null,
      sockets: new Set(),
      sseClients: new Set(),
      heartbeatTimer: null,
    },
  };
}

const state = createInitialState();

export function getTelemetryState() {
  return state;
}

export function resetTelemetryState() {
  const prevLan = state.lan;
  const fresh = createInitialState();
  Object.assign(state, fresh);
  state.lan = prevLan;
}

/**
 * Enumerates real IPv4 LAN addresses from os.networkInterfaces().
 */
export function enumerateLanIpv4Addresses() {
  const nets = os.networkInterfaces() || {};
  const lanIps = [];
  for (const entries of Object.values(nets)) {
    if (!Array.isArray(entries)) continue;
    for (const net of entries) {
      const family = typeof net.family === 'string' ? net.family : (net.family === 4 ? 'IPv4' : String(net.family));
      if (family === 'IPv4' && !net.internal && net.address) {
        lanIps.push(net.address);
      }
    }
  }
  // Sort common private Wi-Fi subnets (192.168.x.x, 10.x.x.x, 172.16-31.x.x) first
  lanIps.sort((a, b) => {
    const score = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
    return score(a) - score(b);
  });
  if (lanIps.length === 0) {
    lanIps.push('127.0.0.1');
  }
  return [...new Set(lanIps)];
}

/**
 * Analyzes telemetry logs, hook timings, and environment flags to produce actionable optimization hints.
 */
export function computeBottleneckHints(currentState = state) {
  const hints = [];
  const env = currentState.sessionMeta || {};
  const perf = currentState.perfSummary || {};
  const hooks = currentState.hookHealth || {};
  const logs = currentState.logs || [];

  // 1. TavernHelper allow_streaming nested iframe thrash detection
  const streamingIframeThrashLogs = logs.filter(
    (e) =>
      (e.code === 'NESTED_IFRAME_STREAM_THRASH') ||
      (e.phase === 'streaming' && e.category === 'IFRAME' && /reload|remount|thrash|allow_streaming/i.test(String(e.message || '')))
  );
  if (env.tavernHelperAllowStreaming || streamingIframeThrashLogs.length > 0) {
    hints.push({
      id: 'tavernhelper-streaming-iframe-thrash',
      severity: 'critical',
      category: 'IFRAME',
      title: 'TavernHelper allow_streaming causing nested iframe thrash',
      detail: env.tavernHelperAllowStreaming
        ? '检测到 TavernHelper 开启了 allow_streaming 流式重绘，流式每个 Token 都会触发楼层内嵌 iframe 销毁重建。'
        : `流式生成阶段检测到 ${streamingIframeThrashLogs.length} 次内嵌 iframe 抖动重建。`,
      recommendation: '在 ST-StageHost 中开启流式重排拦截 (Defer Iframe Mount until isFinal)，或在前端卡设置中关闭 allow_streaming。',
    });
  }

  // 2. Iframe crashes / errors grouped by floor (mesid)
  const iframeErrorsByFloor = new Map();
  for (const entry of logs) {
    const isIframeErr =
      String(entry.category || '').toUpperCase() === 'IFRAME' &&
      String(entry.level || 'ERROR').toUpperCase() === 'ERROR';
    if (isIframeErr) {
      const floorKey = entry.mesid != null ? String(entry.mesid) : 'unknown';
      if (!iframeErrorsByFloor.has(floorKey)) {
        iframeErrorsByFloor.set(floorKey, { count: 0, lastMessage: entry.message || 'Runtime Error' });
      }
      const item = iframeErrorsByFloor.get(floorKey);
      item.count += 1;
      if (entry.message) item.lastMessage = entry.message;
    }
  }
  for (const [floorKey, infoObj] of iframeErrorsByFloor.entries()) {
    const floorLabel = floorKey === 'unknown' ? 'unknown floor' : `floor #${floorKey}`;
    hints.push({
      id: `iframe-error-floor-${floorKey}`,
      severity: 'critical',
      category: 'IFRAME',
      mesid: floorKey === 'unknown' ? null : floorKey,
      title: `Iframe error in ${floorLabel}`,
      detail: `在 ${floorLabel} (mesid=${floorKey}) 捕获到 ${infoObj.count} 次沙盒脚本异常: ${infoObj.lastMessage}`,
      recommendation: '检查该楼层角色卡前端 HTML/JS 脚本中的未定义变量、DOM 选择器空指针或未捕获 Promise 拒绝。',
    });
  }

  // 3. Long Tasks (>100ms critical, >50ms warning), highlighting CHARACTER_MESSAGE_RENDERED / hooks
  const longTaskLogs = logs.filter(
    (e) =>
      e.code === 'LONGTASK' ||
      (String(e.category || '').toUpperCase() === 'PERF' &&
        (Number(e.durationMs) >= 50 || /long\s*task/i.test(String(e.message || ''))))
  );
  const criticalHookLongTasks = longTaskLogs.filter((e) => Number(e.durationMs) >= 100);
  if (criticalHookLongTasks.length > 0) {
    const worst = criticalHookLongTasks.reduce((a, b) => (Number(b.durationMs) > Number(a.durationMs) ? b : a));
    const hookOrPhase = worst.hook || worst.activeHook || worst.phase || 'main-thread';
    const durRounded = Math.round(Number(worst.durationMs));
    hints.push({
      id: `longtask-critical-${hookOrPhase}`,
      severity: 'critical',
      category: 'PERF',
      hook: hookOrPhase,
      durationMs: durRounded,
      title: `Long task >100ms (${durRounded}ms) during ${hookOrPhase}`,
      detail: `在 ${hookOrPhase} 阶段捕获到 ${criticalHookLongTasks.length} 次主线程严重阻塞，峰值耗时 ${durRounded}ms。`,
      recommendation:
        hookOrPhase === 'CHARACTER_MESSAGE_RENDERED'
          ? 'CHARACTER_MESSAGE_RENDERED 同步 DOM/脚本解析耗时过重，建议启用 ST-StageHost 延迟水合 (Lazy Hydration) 或拆分重型渲染回调。'
          : '将同步重排或大段正则/DOM 解析迁移至 requestIdleCallback 或仅在流式结束 (isFinal) 时执行一次。',
    });
  } else if ((perf.longTaskCount || 0) > 0 || longTaskLogs.length > 0) {
    const maxDur = Math.round(
      Math.max(perf.maxLongTaskMs || 0, ...longTaskLogs.map((e) => Number(e.durationMs) || 0))
    );
    hints.push({
      id: 'longtask-moderate',
      severity: 'warning',
      category: 'PERF',
      durationMs: maxDur,
      title: `Detected main-thread long tasks >50ms (max ${maxDur}ms)`,
      detail: `累计捕获 ${Math.max(perf.longTaskCount || 0, longTaskLogs.length)} 次 >50ms 长任务阻塞。`,
      recommendation: '观察滚动或流式输出期间的扩展事件监听器，减少高频全量 querySelectorAll 调用。',
    });
  }

  // 4. Slow Display Regex (>25ms)
  const slowRegexEvents = logs.filter(
    (e) =>
      (e.code === 'SLOW_REGEX') ||
      (/regex/i.test(String(e.message || '') + ' ' + String(e.hook || '')) && Number(e.durationMs) > 25)
  );
  const slowRegexList = Array.isArray(hooks.slowRegexes) ? hooks.slowRegexes.filter((r) => Number(r.durationMs) > 25) : [];
  if (slowRegexEvents.length > 0 || slowRegexList.length > 0) {
    const maxRegexMs = Math.round(
      Math.max(
        ...slowRegexEvents.map((e) => Number(e.durationMs) || 0),
        ...slowRegexList.map((r) => Number(r.durationMs) || 0)
      )
    );
    hints.push({
      id: 'slow-display-regex',
      severity: maxRegexMs >= 80 ? 'critical' : 'warning',
      category: 'HOOK',
      durationMs: maxRegexMs,
      title: `Slow Display Regex >25ms (peak ${maxRegexMs}ms)`,
      detail: `检测到显示/格式化正则单次耗时高达 ${maxRegexMs}ms，易在流式阶段引发灾难性回溯卡顿。`,
      recommendation: '将含贪婪量词 (.* / [\\s\\S]*) 的 Display Regex 改为惰性匹配或原子分组，并开启流式期间跳过重型美化正则。',
    });
  }

  // 5. Heavy DOM .mes floor count or excessive active iframes
  if ((perf.domMesCount || 0) > 80 || (perf.activeIframes || 0) > 8) {
    hints.push({
      id: 'heavy-dom-or-iframe-budget',
      severity: 'warning',
      category: 'PERF',
      title: `High DOM / Iframe Footprint (.mes=${perf.domMesCount || 0}, iframes=${perf.activeIframes || 0})`,
      detail: `当前视口挂载了 ${perf.domMesCount || 0} 个楼层节点与 ${perf.activeIframes || 0} 个活跃 iframe，移动端 WebView 显存与合成层压力较高。`,
      recommendation: '开启 ST-StageHost 历史楼层虚拟化卸载 (Offscreen Iframe Hibernation) 或调低单屏显示消息数。',
    });
  }

  return hints;
}

/**
 * Builds the complete self-contained JSON diagnostic & optimization report (schemaVersion: 1).
 */
export function buildDiagnosticBundle(currentState = state) {
  const rawBundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: { ...currentState.sessionMeta },
    hookHealth: { ...currentState.hookHealth },
    perfMetrics: {
      ...currentState.perfSummary,
      bufferedEventCount: currentState.logs.length,
      totalIngestedEvents: currentState.totalIngested,
    },
    bottleneckHints: computeBottleneckHints(currentState),
    logs: currentState.logs.slice(-currentState.maxEvents),
  };
  return redactSecretsServer(rawBundle);
}

/**
 * Reads JSON body safely whether Express body-parser already ran (req.body) or raw node:http stream is used.
 */
async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.length > 0) {
    return JSON.parse(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  if (typeof res.status === 'function' && typeof res.set === 'function' && typeof res.send === 'function') {
    res.status(statusCode);
    res.set({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.send(body);
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function verifyPairingToken(providedToken, expectedToken) {
  if (typeof providedToken !== 'string' || typeof expectedToken !== 'string') return false;
  const a = Buffer.from(providedToken.trim());
  const b = Buffer.from(expectedToken);
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractTokenFromReq(req, parsedUrl) {
  const queryToken = parsedUrl.searchParams.get('token') || parsedUrl.searchParams.get('pin');
  if (queryToken) return queryToken;
  const headerVal = req.headers?.['x-stage-token'] || req.headers?.['x-oce-pin'];
  if (Array.isArray(headerVal)) return headerVal[0] || '';
  return headerVal || '';
}

function storeDiagnosticArtifact(rawArtifact = {}) {
  const kind = String(rawArtifact.kind || 'generic');
  const entry = {
    id: rawArtifact.id || `art_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    kind,
    createdAt: new Date().toISOString(),
    cmdId: rawArtifact.cmdId || null,
    payload: rawArtifact.payload || {},
  };
  state.artifacts.push(entry);
  if (state.artifacts.length > MAX_ARTIFACTS) {
    state.artifacts.splice(0, state.artifacts.length - MAX_ARTIFACTS);
  }
  broadcastSse('artifact', {
    id: entry.id,
    kind: entry.kind,
    createdAt: entry.createdAt,
    cmdId: entry.cmdId,
  });
  return entry;
}

function pushSamples(arr, val, maxLen = 40) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return;
  arr.push(Math.round(num * 100) / 100);
  if (arr.length > maxLen) arr.splice(0, arr.length - maxLen);
}

function broadcastSse(eventName, payload) {
  if (state.lan.sseClients.size === 0) return;
  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(redactSecretsServer(payload))}\n\n`;
  for (const clientRes of state.lan.sseClients) {
    try {
      clientRes.write(serialized);
    } catch {
      state.lan.sseClients.delete(clientRes);
    }
  }
}

/**
 * Processes an incoming batch from POST /ingest.
 */
function ingestTelemetryBatch(rawPayload) {
  const payload = redactSecretsServer(rawPayload || {});
  const nowIso = new Date().toISOString();

  if (payload.environment && typeof payload.environment === 'object') {
    Object.assign(state.sessionMeta, payload.environment, { lastUpdatedAt: nowIso });
  }
  if (payload.sessionMeta && typeof payload.sessionMeta === 'object') {
    Object.assign(state.sessionMeta, payload.sessionMeta, { lastUpdatedAt: nowIso });
  }

  if (payload.perfMetrics && typeof payload.perfMetrics === 'object') {
    for (const [k, v] of Object.entries(payload.perfMetrics)) {
      if (v !== undefined && v !== null) {
        state.perfSummary[k] = v;
      }
    }
  }

  if (payload.hookHealth && typeof payload.hookHealth === 'object') {
    const hh = payload.hookHealth;
    if (hh.hooks && typeof hh.hooks === 'object') {
      Object.assign(state.hookHealth.hooks, hh.hooks);
    }
    if (Array.isArray(hh.slowRegexes)) {
      for (const r of hh.slowRegexes) {
        state.hookHealth.slowRegexes.push(r);
      }
      if (state.hookHealth.slowRegexes.length > 50) {
        state.hookHealth.slowRegexes.splice(0, state.hookHealth.slowRegexes.length - 50);
      }
    }
    if (hh.ttftMs != null) {
      pushSamples(state.hookHealth.ttftSamplesMs, hh.ttftMs);
      state.perfSummary.lastTtftMs = Number(hh.ttftMs);
    }
    if (hh.streamDurationMs != null) {
      pushSamples(state.hookHealth.streamDurationSamplesMs, hh.streamDurationMs);
      state.perfSummary.lastStreamDurationMs = Number(hh.streamDurationMs);
    }
    if (hh.isFinalFormatMs != null) {
      pushSamples(state.hookHealth.isFinalFormatSamplesMs, hh.isFinalFormatMs);
      state.perfSummary.lastFormatDurationMs = Number(hh.isFinalFormatMs);
    }
    if (hh.characterMessageRenderedMs != null) {
      pushSamples(state.hookHealth.characterMessageRenderedSamplesMs, hh.characterMessageRenderedMs);
      state.perfSummary.lastRenderHookDurationMs = Number(hh.characterMessageRenderedMs);
    }
  }

  const incomingEvents = Array.isArray(payload.events) ? payload.events : [];
  const acceptedEvents = [];

  for (const rawEv of incomingEvents) {
    if (!rawEv || typeof rawEv !== 'object') continue;
    const entry = {
      id: rawEv.id || `evt_${++state.totalIngested}`,
      ts: rawEv.ts || Date.now(),
      level: String(rawEv.level || 'INFO').toUpperCase(),
      category: String(rawEv.category || 'CONSOLE').toUpperCase(),
      message: typeof rawEv.message === 'string' ? rawEv.message : JSON.stringify(rawEv.message ?? ''),
      ...(rawEv.code ? { code: String(rawEv.code) } : {}),
      ...(rawEv.stack ? { stack: String(rawEv.stack) } : {}),
      ...(rawEv.mesid !== undefined && rawEv.mesid !== null ? { mesid: rawEv.mesid } : {}),
      ...(rawEv.iframeIndex !== undefined && rawEv.iframeIndex !== null ? { iframeIndex: rawEv.iframeIndex } : {}),
      ...(rawEv.phase ? { phase: String(rawEv.phase) } : {}),
      ...(rawEv.hook ? { hook: String(rawEv.hook) } : {}),
      ...(rawEv.durationMs !== undefined && rawEv.durationMs !== null ? { durationMs: Number(rawEv.durationMs) } : {}),
      ...(rawEv.meta && typeof rawEv.meta === 'object' ? { meta: rawEv.meta } : {}),
    };
    if (!rawEv.id) {
      // already incremented above
    } else {
      state.totalIngested += 1;
    }

    // Auto-accumulate key KPI counters from streamed events
    if (entry.level === 'ERROR') state.perfSummary.errorCount += 1;
    if (entry.level === 'WARN') state.perfSummary.warnCount += 1;
    if (entry.category === 'IFRAME' && entry.level === 'ERROR') {
      state.perfSummary.iframeErrorCount += 1;
    }
    if (
      entry.code === 'LONGTASK' ||
      (entry.category === 'PERF' && Number(entry.durationMs) >= 50 && /long\s*task/i.test(entry.message + ' ' + (entry.code || '')))
    ) {
      state.perfSummary.longTaskCount += 1;
      if (Number(entry.durationMs) > (state.perfSummary.maxLongTaskMs || 0)) {
        state.perfSummary.maxLongTaskMs = Number(entry.durationMs);
      }
    }
    if (entry.code === 'FRAME_DROP' && Number(entry.durationMs) > (state.perfSummary.maxFrameGapMs || 0)) {
      state.perfSummary.frameDropCount += 1;
      state.perfSummary.maxFrameGapMs = Number(entry.durationMs);
    }
    if (entry.hook === 'CHARACTER_MESSAGE_RENDERED' && entry.durationMs != null) {
      pushSamples(state.hookHealth.characterMessageRenderedSamplesMs, entry.durationMs);
      state.perfSummary.lastRenderHookDurationMs = Number(entry.durationMs);
    }
    if (entry.code === 'SLOW_REGEX' && entry.durationMs != null) {
      state.hookHealth.slowRegexes.push({
        name: entry.meta?.regexName || entry.message,
        durationMs: Number(entry.durationMs),
        ts: entry.ts,
      });
    }

    state.logs.push(entry);
    acceptedEvents.push(entry);
  }

  if (state.logs.length > state.maxEvents) {
    state.logs.splice(0, state.logs.length - state.maxEvents);
  }

  // Push real-time SSE batch to any connected PC on Wi-Fi LAN
  if (state.lan.sseClients.size > 0) {
    broadcastSse('batch', {
      events: acceptedEvents,
      summary: {
        generatedAt: nowIso,
        environment: state.sessionMeta,
        hookHealth: state.hookHealth,
        perfMetrics: state.perfSummary,
        bottleneckHints: computeBottleneckHints(state),
      },
    });
  }

  return acceptedEvents.length;
}

function getLanStatusPayload() {
  const lanIps = enumerateLanIpv4Addresses();
  const activePort = state.lan.boundPort ?? state.lan.requestedPort ?? DEFAULT_LAN_PORT;
  const token = state.lan.token;
  const lanUrls = state.lan.enabled
    ? lanIps.map((ip) => `http://${ip}:${activePort}/?token=${encodeURIComponent(token)}`)
    : [];
  const apiBundleUrls = state.lan.enabled
    ? lanIps.map((ip) => `http://${ip}:${activePort}/api/bundle?token=${encodeURIComponent(token)}`)
    : [];

  return {
    lanEnabled: state.lan.enabled,
    lanOnlyNotice: '6 位 PIN 码远程配对仅支持同一局域网/同一 Wi-Fi；云酒馆/公网部署暂不支持远程配对，请使用离线 JSON 诊断包导出。',
    host: '0.0.0.0',
    port: activePort,
    pin: token,
    token,
    lanIps,
    lanUrls,
    apiBundleUrls,
    eventCount: state.logs.length,
    artifactCount: state.artifacts.length,
    connectedClients: state.lan.sseClients.size,
  };
}

/**
 * Handles HTTP requests arriving at the dedicated 0.0.0.0:<port> LAN Diagnostic Server.
 */
async function handleLanHttpRequest(req, res) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Stage-Token, X-OCE-Pin',
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(res, 400, { ok: false, error: 'Malformed URL' }, corsHeaders);
    return;
  }

  const providedToken = extractTokenFromReq(req, parsedUrl);
  if (!verifyPairingToken(providedToken, state.lan.token)) {
    sendJson(
      res,
      401,
      { ok: false, error: 'Unauthorized: invalid or missing pairing token (?token= or X-Stage-Token)' },
      corsHeaders
    );
    return;
  }

  const pathname = parsedUrl.pathname;

  // 0. GET /api/hello -> Fast PIN discovery handshake for TavernWeave (`oce-lan-bridge.mjs`)
  if (req.method === 'GET' && pathname === '/api/hello') {
    sendJson(res, 200, {
      ok: true,
      mode: 'oce-server-plugin',
      service: 'st-overclocking-engine',
      port: state.lan.boundPort || DEFAULT_LAN_PORT,
      environment: state.sessionMeta,
      artifactCount: state.artifacts.length,
    }, corsHeaders);
    return;
  }

  // 0b. GET /api/artifacts & POST /api/artifact -> Real-device screenshots & A/B thermal comparison bundles
  if (req.method === 'GET' && pathname === '/api/artifacts') {
    const kindFilter = parsedUrl.searchParams.get('kind');
    const items = kindFilter ? state.artifacts.filter((a) => a.kind === kindFilter) : state.artifacts;
    sendJson(res, 200, { ok: true, count: items.length, artifacts: items }, corsHeaders);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/artifact') {
    try {
      const body = await readJsonBody(req);
      const saved = storeDiagnosticArtifact(body);
      sendJson(res, 200, { ok: true, id: saved.id, kind: saved.kind, createdAt: saved.createdAt }, corsHeaders);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message }, corsHeaders);
    }
    return;
  }

  // 1. GET / -> PC Remote Diagnostic Console HTML UI
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const html = renderLanConsoleHtml({
      token: state.lan.token,
      port: state.lan.boundPort || DEFAULT_LAN_PORT,
      lanIps: enumerateLanIpv4Addresses(),
    });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(html),
      ...corsHeaders,
    });
    res.end(html);
    return;
  }

  // 2. GET /api/stream -> Real-time SSE telemetry stream
  if (req.method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders,
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    state.lan.sseClients.add(res);
    const initialSnapshot = buildDiagnosticBundle(state);
    res.write(`event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`);

    const cleanup = () => {
      state.lan.sseClients.delete(res);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    return;
  }

  // 3. GET /api/bundle -> Machine-readable JSON diagnostic report
  if (req.method === 'GET' && pathname === '/api/bundle') {
    const bundle = buildDiagnosticBundle(state);
    sendJson(res, 200, bundle, corsHeaders);
    return;
  }

  // 4. POST /api/command -> Enqueue safe diagnostic command for ST frontend
  if (req.method === 'POST' && pathname === '/api/command') {
    try {
      const body = await readJsonBody(req);
      const commandName = String(body?.command || '').trim();
      if (!SAFE_COMMANDS.has(commandName)) {
        sendJson(
          res,
          400,
          {
            ok: false,
            error: `Unsupported command '${commandName}'. Allowed: ${[...SAFE_COMMANDS].join(', ')}`,
          },
          corsHeaders
        );
        return;
      }

      const cmdEntry = {
        cmdId: `cmd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        command: commandName,
        args: redactSecretsServer(body?.args && typeof body.args === 'object' ? body.args : {}),
        queuedAt: new Date().toISOString(),
      };

      state.commandQueue.push(cmdEntry);
      if (state.commandQueue.length > MAX_COMMAND_QUEUE) {
        state.commandQueue.splice(0, state.commandQueue.length - MAX_COMMAND_QUEUE);
      }

      broadcastSse('command_queued', cmdEntry);
      sendJson(res, 200, { ok: true, command: cmdEntry, queueDepth: state.commandQueue.length }, corsHeaders);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: `Invalid JSON body: ${err.message}` }, corsHeaders);
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: `Not Found: ${req.method} ${pathname}` }, corsHeaders);
}

function bindHttpServerWithFallback(server, startPort, maxAttempts = 15) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = (candidatePort) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err && err.code === 'EADDRINUSE' && candidatePort !== 0 && attempt < maxAttempts) {
          attempt += 1;
          const nextPort = attempt < maxAttempts ? candidatePort + 1 : 0;
          tryListen(nextPort);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : candidatePort;
        resolve(actualPort);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidatePort, '0.0.0.0');
    };
    tryListen(startPort);
  });
}

async function stopLanServer() {
  if (state.lan.heartbeatTimer) {
    clearInterval(state.lan.heartbeatTimer);
    state.lan.heartbeatTimer = null;
  }

  for (const sseRes of state.lan.sseClients) {
    try {
      sseRes.end();
    } catch {}
  }
  state.lan.sseClients.clear();

  if (state.lan.udpSocket) {
    try {
      state.lan.udpSocket.close();
    } catch {}
    state.lan.udpSocket = null;
  }

  const srv = state.lan.server;
  state.lan.server = null;
  state.lan.enabled = false;
  state.lan.boundPort = null;

  if (srv) {
    for (const sock of state.lan.sockets) {
      try {
        sock.destroy();
      } catch {}
    }
    state.lan.sockets.clear();
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

async function startLanServer(requestedPort = DEFAULT_LAN_PORT) {
  if (state.lan.enabled && state.lan.server) {
    if (requestedPort === undefined || requestedPort === null || requestedPort === state.lan.boundPort) {
      return getLanStatusPayload();
    }
    await stopLanServer();
  }

  const targetPort =
    typeof requestedPort === 'number' && Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
      ? requestedPort
      : DEFAULT_LAN_PORT;

  const server = http.createServer((req, res) => {
    handleLanHttpRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
    });
  });

  server.on('connection', (socket) => {
    state.lan.sockets.add(socket);
    socket.on('close', () => state.lan.sockets.delete(socket));
  });

  const boundPort = await bindHttpServerWithFallback(server, targetPort);

  state.lan.server = server;
  state.lan.enabled = true;
  state.lan.requestedPort = targetPort;
  state.lan.boundPort = boundPort;

  // Best-effort UDP LAN PIN auto-discovery responder (`0.0.0.0:18911`) so TW PC CLI pairs by 6-digit PIN in <15ms
  try {
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('error', () => {
      try { udp.close(); } catch {}
    });
    udp.on('message', (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString('utf8'));
        if (data?.magic === 'OCE_TW_DISCOVER_V1' && verifyPairingToken(String(data.pin || ''), state.lan.token)) {
          const reply = Buffer.from(JSON.stringify({
            magic: 'OCE_TW_HERE_V1',
            mode: 'oce-server-plugin',
            port: boundPort,
            lanIps: enumerateLanIpv4Addresses(),
          }));
          udp.send(reply, rinfo.port, rinfo.address);
        }
      } catch {
        // Ignore malformed UDP packets on LAN
      }
    });
    udp.bind(DEFAULT_UDP_DISCOVERY_PORT, '0.0.0.0');
    if (typeof udp.unref === 'function') udp.unref();
    state.lan.udpSocket = udp;
  } catch {
    state.lan.udpSocket = null;
  }

  state.lan.heartbeatTimer = setInterval(() => {
    for (const clientRes of state.lan.sseClients) {
      try {
        clientRes.write(`: keepalive ${Date.now()}\n\n`);
      } catch {
        state.lan.sseClients.delete(clientRes);
      }
    }
  }, 15000);
  if (typeof state.lan.heartbeatTimer.unref === 'function') {
    state.lan.heartbeatTimer.unref();
  }

  return getLanStatusPayload();
}

/**
 * SillyTavern Server Plugin Entry: Mounts internal same-origin routes under /api/plugins/st-stage-host
 */
export async function init(router) {
  // POST /api/plugins/st-stage-host/ingest
  router.post('/ingest', async (req, res) => {
    try {
      const payload = await readJsonBody(req);
      const accepted = ingestTelemetryBatch(payload);
      // Drain pending PC commands and piggyback them back to the ST frontend
      const commands = state.commandQueue.splice(0, state.commandQueue.length);
      sendJson(res, 200, {
        ok: true,
        accepted,
        eventCount: state.logs.length,
        commands,
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: `Ingest failed: ${err.message}` });
    }
  });

  // GET /api/plugins/st-stage-host/lan-status
  router.get('/lan-status', (_req, res) => {
    sendJson(res, 200, getLanStatusPayload());
  });

  // POST /api/plugins/st-stage-host/lan-toggle
  router.post('/lan-toggle', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      if (body?.rotateToken) {
        state.lan.token = generatePairingToken(6);
      }
      const wantEnabled = Boolean(body?.enabled);
      if (wantEnabled) {
        const portArg = body?.port !== undefined ? Number(body.port) : state.lan.requestedPort;
        const status = await startLanServer(portArg);
        sendJson(res, 200, { ok: true, ...status });
      } else {
        await stopLanServer();
        sendJson(res, 200, { ok: true, ...getLanStatusPayload() });
      }
    } catch (err) {
      sendJson(res, 500, { ok: false, error: `LAN toggle failed: ${err.message}` });
    }
  });

  // GET /api/plugins/st-stage-host/bundle
  router.get('/bundle', (_req, res) => {
    const bundle = buildDiagnosticBundle(state);
    sendJson(res, 200, bundle);
  });

  // POST /api/plugins/st-stage-host/artifact (Frontend uploads screenshot / A/B thermal report)
  router.post('/artifact', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const saved = storeDiagnosticArtifact(body);
      sendJson(res, 200, { ok: true, id: saved.id, kind: saved.kind, createdAt: saved.createdAt });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: `Artifact upload failed: ${err.message}` });
    }
  });

  // GET /api/plugins/st-stage-host/artifacts
  router.get('/artifacts', (_req, res) => {
    sendJson(res, 200, { ok: true, count: state.artifacts.length, artifacts: state.artifacts });
  });
}

/**
 * SillyTavern Server Plugin Shutdown Hook
 */
export async function exit() {
  await stopLanServer();
}

export default {
  info,
  init,
  exit,
};
