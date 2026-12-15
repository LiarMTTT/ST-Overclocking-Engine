/**
 * ST-StageHost Frontend Telemetry Collector, Privacy Sanitizer & LAN Pairing Modal UI
 * Pure ES2022 Module — Zero external npm dependencies.
 */

import { createLifecyclePanel } from './lifecycle-panel.js';
import {
  sanitizePayload,
  extractTagSkeleton,
  scrubSecretsInString,
} from './sanitizer.js';
import {
  captureViewportScreenshot,
  captureViewportLayoutMap,
} from './screen-capture.js';
import {
  sampleThermalAndPowerState,
  computeThermalLoadScore,
  measureRuntimePhase,
  runAutomatedAbComparison,
} from './perf-ab-monitor.js';

export {
  sanitizePayload,
  extractTagSkeleton,
  scrubSecretsInString,
  captureViewportScreenshot,
  captureViewportLayoutMap,
  sampleThermalAndPowerState,
  computeThermalLoadScore,
  measureRuntimePhase,
  runAutomatedAbComparison,
};

const DEFAULT_PLUGIN_BASE = '/api/plugins/st-stage-host';
const DEFAULT_TW_HUB_PORT = 18920;
const TW_LAST_HOST_STORAGE_KEY = 'st_oce_tw_last_host';
const DEFAULT_MAX_EVENTS = 2000;
export const CLOUD_TAVERN_LAN_NOTICE =
  '⚠️ 联调范围说明：6 位 PIN 码远程配对仅支持「同一局域网 / 同一 Wi-Fi」（如手机 SillyDroid / Termux 与开发电脑连同一路由器，或同机本地酒馆）。云酒馆 / 公网远程部署暂不支持 PIN 码直连配对（无公网穿透中继）；云酒馆环境请直接使用面板右下角「📥 下载脱敏诊断包 (.json)」离线导出发给开发端排查。';

function nowMs(perf) {
  return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
}

function formatArgsToMessage(args, redactOptions) {
  const parts = [];
  let extractedStack = null;

  for (const arg of args) {
    if (arg instanceof Error || (arg && typeof arg === 'object' && typeof arg.message === 'string' && 'stack' in arg)) {
      const cleanErr = sanitizePayload(arg, redactOptions);
      parts.push(`${cleanErr.name || 'Error'}: ${cleanErr.message}`);
      if (!extractedStack && cleanErr.stack) {
        extractedStack = cleanErr.stack;
      }
      continue;
    }
    if (typeof arg === 'string') {
      parts.push(sanitizePayload(arg, redactOptions));
      continue;
    }
    try {
      const cleanObj = sanitizePayload(arg, redactOptions);
      parts.push(typeof cleanObj === 'string' ? cleanObj : JSON.stringify(cleanObj));
    } catch {
      parts.push('[Unserializable]');
    }
  }

  return {
    message: parts.join(' '),
    stack: extractedStack,
  };
}

/**
 * Computes client-side bottleneck hints so offline standalone mode produces the exact same
 * diagnostic intelligence even without the backend Server Plugin installed.
 */
export function computeClientBottleneckHints({ environment = {}, perfMetrics = {}, hookHealth = {}, logs = [] }) {
  const hints = [];

  const streamingThrash = logs.filter(
    (e) =>
      e.code === 'NESTED_IFRAME_STREAM_THRASH' ||
      (e.phase === 'streaming' && e.category === 'IFRAME' && /reload|remount|thrash|allow_streaming/i.test(String(e.message || '')))
  );
  if (environment.tavernHelperAllowStreaming || streamingThrash.length > 0) {
    hints.push({
      id: 'tavernhelper-streaming-iframe-thrash',
      severity: 'critical',
      category: 'IFRAME',
      title: 'TavernHelper allow_streaming causing nested iframe thrash',
      detail: environment.tavernHelperAllowStreaming
        ? '检测到 TavernHelper 开启了 allow_streaming 流式重绘，流式阶段每个 Token 均可能触发 iframe 重建。'
        : `流式输出期间捕获到 ${streamingThrash.length} 次嵌套 iframe 重建抖动。`,
      recommendation: '开启 ST-StageHost 流式 iframe 延迟挂载，或在角色卡脚本中关闭 allow_streaming。',
    });
  }

  const iframeByFloor = new Map();
  for (const e of logs) {
    if (e.category === 'IFRAME' && e.level === 'ERROR') {
      const key = e.mesid != null ? String(e.mesid) : 'unknown';
      if (!iframeByFloor.has(key)) iframeByFloor.set(key, { count: 0, msg: e.message || 'Error' });
      const item = iframeByFloor.get(key);
      item.count += 1;
      if (e.message) item.msg = e.message;
    }
  }
  for (const [floorKey, item] of iframeByFloor.entries()) {
    const label = floorKey === 'unknown' ? 'unknown floor' : `floor #${floorKey}`;
    hints.push({
      id: `iframe-error-floor-${floorKey}`,
      severity: 'critical',
      category: 'IFRAME',
      mesid: floorKey === 'unknown' ? null : floorKey,
      title: `Iframe error in ${label}`,
      detail: `${label} 捕获到 ${item.count} 次 iframe 内部报错: ${item.msg}`,
      recommendation: '定位该楼层 HTML/脚本块中的空引用、语法错误或未处理 Promise 拒绝。',
    });
  }

  const longTasks = logs.filter(
    (e) => e.code === 'LONGTASK' || (e.category === 'PERF' && Number(e.durationMs) >= 50)
  );
  const severeLongTasks = longTasks.filter((e) => Number(e.durationMs) >= 100);
  if (severeLongTasks.length > 0) {
    const worst = severeLongTasks.reduce((a, b) => (Number(b.durationMs) > Number(a.durationMs) ? b : a));
    const hookOrPhase = worst.hook || worst.phase || 'main-thread';
    const dur = Math.round(Number(worst.durationMs));
    hints.push({
      id: `longtask-critical-${hookOrPhase}`,
      severity: 'critical',
      category: 'PERF',
      hook: hookOrPhase,
      durationMs: dur,
      title: `Long task >100ms (${dur}ms) during ${hookOrPhase}`,
      detail: `在 ${hookOrPhase} 期间主线程阻塞达 ${dur}ms（累计 ${severeLongTasks.length} 次 >=100ms）。`,
      recommendation: '启用 ST-StageHost 异步分帧水合或检查重型扩展在 CHARACTER_MESSAGE_RENDERED 中的同步 DOM 操作。',
    });
  }

  const slowRegex = [
    ...(hookHealth.slowRegexes || []).filter((r) => Number(r.durationMs) > 25),
    ...logs.filter((e) => e.code === 'SLOW_REGEX' && Number(e.durationMs) > 25),
  ];
  if (slowRegex.length > 0) {
    const peak = Math.round(Math.max(...slowRegex.map((r) => Number(r.durationMs) || 0)));
    hints.push({
      id: 'slow-display-regex',
      severity: peak >= 80 ? 'critical' : 'warning',
      category: 'HOOK',
      durationMs: peak,
      title: `Slow Display Regex >25ms (peak ${peak}ms)`,
      detail: `检测到显示美化正则单次耗时 ${peak}ms，流式高频执行会导致明显掉帧。`,
      recommendation: '优化贪婪正则回溯，并在流式输出期间延迟非关键美化正则到 isFinal 执行。',
    });
  }

  return hints;
}

/**
 * Formats a concise Markdown troubleshooting digest ready to paste into AGY / Claude / Gemini.
 */
export function formatAiTroubleshootingSummary(bundle) {
  const env = bundle.environment || {};
  const perf = bundle.perfMetrics || {};
  const hints = bundle.bottleneckHints || [];
  const keyEvents = (bundle.logs || [])
    .filter((e) => e.level === 'ERROR' || e.category === 'IFRAME' || (e.category === 'PERF' && Number(e.durationMs) >= 65))
    .slice(-25);

  return [
    '## ST-StageHost Diagnostic Summary (Sanitized)',
    `- GeneratedAt: ${bundle.generatedAt}`,
    `- ST Version: ${env.stVersion || 'unknown'} | Platform: ${env.platform || env.userAgent || 'unknown'}`,
    `- Extensions: ${(env.activeExtensions || []).join(', ') || 'none'}`,
    `- KPIs: FPS=${perf.fps ?? 'n/a'}, .mes=${perf.domMesCount ?? 0}, activeIframes=${perf.activeIframes ?? 0}, skippedReflows=${perf.skippedStreamReflows ?? 0}, longTasks=${perf.longTaskCount ?? 0} (max=${perf.maxLongTaskMs ?? 0}ms), TTFT=${perf.lastTtftMs ?? 'n/a'}ms`,
    '',
    `### Bottleneck Hints (${hints.length})`,
    ...(hints.length
      ? hints.map((h) => `- [${String(h.severity).toUpperCase()}] ${h.title}: ${h.detail} -> Fix: ${h.recommendation}`)
      : ['- None detected']),
    '',
    `### Key Error & Jank Events (${keyEvents.length})`,
    ...keyEvents.map(
      (e) =>
        `- [${e.level}/${e.category}]${e.mesid != null ? `[mesid=${e.mesid}]` : ''}${e.durationMs != null ? `[${Math.round(e.durationMs)}ms]` : ''} ${e.message}`
    ),
  ].join('\n');
}

export class StageTelemetryAgent {
  constructor(options = {}) {
    this.win = options.windowObj || (typeof window !== 'undefined' ? window : null);
    this.doc = options.documentObj || (typeof document !== 'undefined' ? document : this.win?.document || null);
    this.con = options.consoleObj || (typeof console !== 'undefined' ? console : null);
    this.fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.perf = options.performanceObj || (typeof performance !== 'undefined' ? performance : null);
    this.PerfObserver =
      options.PerformanceObserverClass !== undefined
        ? options.PerformanceObserverClass
        : typeof PerformanceObserver !== 'undefined'
          ? PerformanceObserver
          : null;
    this.raf =
      options.requestAnimationFrameFn ||
      (this.win && typeof this.win.requestAnimationFrame === 'function'
        ? this.win.requestAnimationFrame.bind(this.win)
        : null);
    this.caf =
      options.cancelAnimationFrameFn ||
      (this.win && typeof this.win.cancelAnimationFrame === 'function'
        ? this.win.cancelAnimationFrame.bind(this.win)
        : null);

    this.pluginBaseUrl = (options.pluginBaseUrl || DEFAULT_PLUGIN_BASE).replace(/\/+$/, '');
    this.maxEvents = options.maxEvents || DEFAULT_MAX_EVENTS;
    this.flushIntervalMs = options.flushIntervalMs ?? 800;

    // Privacy settings: redactChatText ON by default, includeRawSnippets OFF by default
    this.privacy = {
      redactChatText: options.redactChatText !== false,
      includeRawSnippets: Boolean(options.includeRawSnippets),
    };

    // Optional host callbacks for ST-Overclocking Engine integration
    this.onToggleStageMode = typeof options.onToggleStageMode === 'function' ? options.onToggleStageMode : null;
    this.onGcIframes = typeof options.onGcIframes === 'function' ? options.onGcIframes : null;
    this.getHost = typeof options.getHost === 'function' ? options.getHost : null;
    this.stContext = options.stContext || null;

    // TavernWeave (TW) PC Receiver Hub Direct Wi-Fi PIN Pairing State (works with ZERO backend plugin on SillyDroid!)
    this.twHub = {
      connected: false,
      hubUrl: '',
      pin: '',
      hostIp: '',
      port: DEFAULT_TW_HUB_PORT,
      lastSyncAt: null,
      lastError: '',
    };
    this.lastScreenshot = null;
    this.lastAbReport = null;

    // Ring buffer & pending upload queue
    this.logs = [];
    this.pendingUpload = [];
    this._seq = 0;
    this._inCapture = false;
    this._started = false;
    this._serverAvailable = null; // null=unprobed, true=online, false=offline fallback

    // Active ST lifecycle tracking
    this.activePhase = 'idle'; // 'idle' | 'streaming' | 'finalizing' | 'scrolling'
    this.activeHook = null;
    this._genStartMs = null;
    this._firstTokenReceived = false;
    this._streamTokenCount = 0;
    this._iframeRemountCounter = new Map();

    this.environment = {
      stVersion: options.stVersion || 'unknown',
      userAgent: this.win?.navigator?.userAgent || options.userAgent || '',
      platform: this.win?.navigator?.platform || options.platform || '',
      viewport: this.win ? `${this.win.innerWidth || 0}x${this.win.innerHeight || 0}` : '',
      activeExtensions: Array.isArray(options.activeExtensions) ? [...options.activeExtensions] : [],
      tavernHelperAllowStreaming: Boolean(options.tavernHelperAllowStreaming),
      stageModeEnabled: options.stageModeEnabled !== false,
      redactChatText: this.privacy.redactChatText,
      includeRawSnippets: this.privacy.includeRawSnippets,
    };

    this.hookHealth = {
      ttftMs: null,
      streamDurationMs: null,
      isFinalFormatMs: null,
      characterMessageRenderedMs: null,
      hooks: {},
      slowRegexes: [],
    };

    this.perfMetrics = {
      fps: null,
      maxFrameGapMs: 0,
      frameDropCount: 0,
      domMesCount: 0,
      totalDomNodes: 0,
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
    };

    this._cleanupFns = [];
    // Each live document has its own listeners. Navigation can reuse the WindowProxy.
    this._iframeBindings = new Map();
    this._flushTimer = null;
    this._listeners = new Set();

    if (options.autoStart !== false) {
      this.start();
    }
  }

  subscribe(fn) {
    if (typeof fn === 'function') {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }
    return () => {};
  }

  _notifyListeners(event) {
    for (const fn of this._listeners) {
      try {
        fn(event, this);
      } catch {}
    }
  }

  setPrivacyOptions({ redactChatText, includeRawSnippets } = {}) {
    if (typeof redactChatText === 'boolean') {
      this.privacy.redactChatText = redactChatText;
      this.environment.redactChatText = redactChatText;
    }
    if (typeof includeRawSnippets === 'boolean') {
      this.privacy.includeRawSnippets = includeRawSnippets;
      this.environment.includeRawSnippets = includeRawSnippets;
    }
  }

  _getRequestHeaders() {
    try {
      const ctx = this.stContext || this.win?.SillyTavern?.getContext?.();
      if (ctx && typeof ctx.getRequestHeaders === 'function') {
        return {
          ...ctx.getRequestHeaders(),
          'Content-Type': 'application/json',
        };
      }
    } catch {}
    const headers = { 'Content-Type': 'application/json' };
    if (this.win?.token && typeof this.win.token === 'string') {
      headers['X-CSRF-Token'] = this.win.token;
    }
    return headers;
  }

  /**
   * Appends a sanitized telemetry event into the local ring buffer and queues it for backend sync.
   */
  recordEvent(rawEvent) {
    if (this._inCapture) return null;
    this._inCapture = true;
    try {
      const sanitized = sanitizePayload(rawEvent, this.privacy);
      const entry = {
        id: `c_${Date.now()}_${++this._seq}`,
        ts: sanitized.ts || Date.now(),
        level: String(sanitized.level || 'INFO').toUpperCase(),
        category: String(sanitized.category || 'CONSOLE').toUpperCase(),
        message: String(sanitized.message || ''),
        phase: sanitized.phase || this.activePhase,
        ...(sanitized.hook || this.activeHook ? { hook: sanitized.hook || this.activeHook } : {}),
        ...(sanitized.code ? { code: sanitized.code } : {}),
        ...(sanitized.stack ? { stack: sanitized.stack } : {}),
        ...(sanitized.mesid !== undefined && sanitized.mesid !== null ? { mesid: sanitized.mesid } : {}),
        ...(sanitized.iframeIndex !== undefined && sanitized.iframeIndex !== null
          ? { iframeIndex: sanitized.iframeIndex }
          : {}),
        ...(sanitized.durationMs !== undefined && sanitized.durationMs !== null
          ? { durationMs: Math.round(Number(sanitized.durationMs) * 100) / 100 }
          : {}),
        ...(sanitized.meta ? { meta: sanitized.meta } : {}),
      };

      this.logs.push(entry);
      if (this.logs.length > this.maxEvents) {
        this.logs.splice(0, this.logs.length - this.maxEvents);
      }

      if (!this.twHub.statsOnly) {
        this.pendingUpload.push(entry);
        if (this.pendingUpload.length > this.maxEvents) {
          this.pendingUpload.splice(0, this.pendingUpload.length - this.maxEvents);
        }
      }

      this._notifyListeners(entry);

      // Coalesce bursts without dispatching queued logs to a newly paired receiver.
      if ((entry.level === 'ERROR' || entry.category === 'IFRAME') && !this._urgentFlush &&
          !this.twHub.statsOnly && (this.twHub.connected || this._serverAvailable === true)) {
        const hub = this.twHub;
        this._urgentFlush = true;
        queueMicrotask(async () => {
          try {
            if (this.twHub === hub && (hub.connected || this._serverAvailable === true) && this.pendingUpload.length) {
              await this.flush();
            }
          } catch {} finally { this._urgentFlush = false; }
        });
      }

      return entry;
    } finally {
      this._inCapture = false;
    }
  }

  /**
   * Starts all 5 capture sources.
   */
  start() {
    if (this._started) return this;
    this._started = true;

    this._detectEnvironment();
    this._installConsoleAndWindowTap();
    this._installChatIframeWatcher();
    this._installStLifecycleProfiler();
    this._installLongTaskAndFrameWatchdog();

    if (this.flushIntervalMs > 0) {
      this._flushTimer = setInterval(() => {
        if (this.twHub.connected && this.twHub.statsOnly) {
          if (!this._statsPending && Date.now() - (this._lastStatsAttempt || 0) >= 2000) {
            this.flush().catch(() => {});
          }
        } else if (this.pendingUpload.length > 0 && (this.twHub.connected || this._serverAvailable === true)) {
          this.flush().catch(() => {});
        }
      }, this.flushIntervalMs);

      if (typeof this._flushTimer?.unref === 'function') {
        this._flushTimer.unref();
      }
    }

    return this;
  }

  /**
   * Cleanly detaches all wrappers, observers, and timers.
   */
  stop() {
    for (const detach of this._iframeBindings.values()) detach();
    if (!this._started) return;
    this._started = false;
    this._statsPending?.abort();
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
    while (this._cleanupFns.length > 0) {
      const fn = this._cleanupFns.pop();
      try {
        fn();
      } catch {}
    }
  }

  destroy() {
    this.closeDiagnostics?.();
    this.disconnectTwHub();
    this.stop();
    this._listeners.clear();
  }

  _detectEnvironment() {
    try {
      const ctx = this.stContext || this.win?.SillyTavern?.getContext?.();
      if (ctx) {
        if (ctx.version) this.environment.stVersion = String(ctx.version);
        const extNames = Object.keys(ctx.extensionSettings || {});
        if (extNames.length > 0) {
          this.environment.activeExtensions = extNames.slice(0, 40);
        }
      }
      if (this.win?.TavernHelper?.getSettings) {
        const thSettings = this.win.TavernHelper.getSettings();
        if (thSettings && typeof thSettings.allow_streaming === 'boolean') {
          this.environment.tavernHelperAllowStreaming = thSettings.allow_streaming;
        }
      }
      this.captureDomStats(false);
    } catch {}
  }

  // ============================================================================
  // SOURCE 1: Console & Global Window Error / UnhandledRejection Tap
  // ============================================================================
  _installConsoleAndWindowTap() {
    const con = this.con;
    for (const key of ['error', 'warn']) {
      const original = con?.[key];
      if (typeof original !== 'function') continue;
      let owner = this;
      function capture(...args) {
        if (owner) {
          try {
            const { message, stack } = formatArgsToMessage(args, owner.privacy);
            owner.recordEvent({ level: key.toUpperCase(), category: 'CONSOLE', message, stack });
          } catch {}
        }
        return original.apply(con, args);
      }
      try { con[key] = capture; } catch { continue; }
      this._cleanupFns.push(() => {
        owner = null;
        if (con[key] === capture) con[key] = original;
      });
    }

    if (this.win && typeof this.win.addEventListener === 'function') {
      const onWinError = (ev) => {
        const errObj = ev?.error;
        const loc = ev?.filename ? ` (${ev.filename}:${ev.lineno || 0}:${ev.colno || 0})` : '';
        this.recordEvent({
          level: 'ERROR',
          category: 'CONSOLE',
          code: 'WINDOW_ERROR',
          message: `${ev?.message || errObj?.message || 'Uncaught Error'}${loc}`,
          stack: errObj?.stack || null,
        });
      };

      const onUnhandledRejection = (ev) => {
        const reason = ev?.reason;
        const msg =
          reason instanceof Error
            ? `${reason.name}: ${reason.message}`
            : typeof reason === 'string'
              ? reason
              : JSON.stringify(sanitizePayload(reason, this.privacy));
        this.recordEvent({
          level: 'ERROR',
          category: 'CONSOLE',
          code: 'UNHANDLED_REJECTION',
          message: `Unhandled Rejection: ${msg}`,
          stack: reason?.stack || null,
        });
      };

      this.win.addEventListener('error', onWinError);
      this.win.addEventListener('unhandledrejection', onUnhandledRejection);
      this._cleanupFns.push(() => {
        this.win.removeEventListener('error', onWinError);
        this.win.removeEventListener('unhandledrejection', onUnhandledRejection);
      });
    }
  }

  // ============================================================================
  // SOURCE 2: Child #chat iframe Crash Watcher
  // ============================================================================
  _resolveIframeFloorInfo(iframeEl) {
    let cur = iframeEl;
    let mesEl = null;
    if (typeof iframeEl?.closest === 'function') {
      mesEl = iframeEl.closest('.mes');
    }
    while (!mesEl && cur && cur.parentElement) {
      cur = cur.parentElement;
      const cls = String(cur.className || '');
      if (
        cls.split(/\s+/).includes('mes') ||
        (typeof cur.getAttribute === 'function' && cur.getAttribute('mesid') != null)
      ) {
        mesEl = cur;
        break;
      }
    }

    let mesid = null;
    let iframeIndex = 0;
    if (mesEl) {
      const rawId =
        typeof mesEl.getAttribute === 'function'
          ? mesEl.getAttribute('mesid')
          : mesEl.dataset?.mesid ?? mesEl.mesid;
      if (rawId !== undefined && rawId !== null && rawId !== '') {
        const parsed = Number(rawId);
        mesid = Number.isInteger(parsed) ? parsed : String(rawId);
      }
      if (typeof mesEl.querySelectorAll === 'function') {
        const siblings = Array.from(mesEl.querySelectorAll('iframe'));
        const idx = siblings.indexOf(iframeEl);
        if (idx >= 0) iframeIndex = idx;
      }
    } else if (typeof iframeEl?.getAttribute === 'function' && iframeEl.getAttribute('data-mesid') != null) {
      const rawId = iframeEl.getAttribute('data-mesid');
      const parsed = Number(rawId);
      mesid = Number.isInteger(parsed) ? parsed : String(rawId);
    }

    return { mesid, iframeIndex };
  }

  attachIframe(iframeEl) {
    if (!iframeEl || typeof iframeEl !== 'object' || this._iframeBindings.has(iframeEl)) return;
    const { mesid, iframeIndex } = this._resolveIframeFloorInfo(iframeEl);

    // Track nested iframe remount thrashing during active streaming
    if (this.activePhase === 'streaming' && mesid !== null) {
      const count = (this._iframeRemountCounter.get(mesid) || 0) + 1;
      this._iframeRemountCounter.set(mesid, count);
      if (count >= 3) {
        this.recordEvent({
          level: 'WARN',
          category: 'IFRAME',
          code: 'NESTED_IFRAME_STREAM_THRASH',
          mesid,
          iframeIndex,
          phase: 'streaming',
          message: `Floor #${mesid} remounted iframe ${count} times during streaming (allow_streaming thrash)`,
        });
      }
    }

    let unbind;
    const bindContentWindow = () => {
      unbind?.();
      unbind = null;
      let cw = null;
      try {
        cw = iframeEl.contentWindow;
        // Touching cw.addEventListener throws SecurityError if cross-origin
        if (!cw || typeof cw.addEventListener !== 'function') return;
      } catch {
        return;
      }


      try {
        const onIframeError = (ev) => {
          const info = this._resolveIframeFloorInfo(iframeEl);
          const floorId = info.mesid ?? mesid;
          const idx = info.iframeIndex ?? iframeIndex;
          const errObj = ev?.error;
          const loc = ev?.lineno ? ` (line ${ev.lineno}:${ev.colno || 0})` : '';
          this.perfMetrics.iframeErrorCount += 1;
          this.recordEvent({
            level: 'ERROR',
            category: 'IFRAME',
            code: 'IFRAME_RUNTIME_ERROR',
            mesid: floorId,
            iframeIndex: idx,
            message: `${ev?.message || errObj?.message || 'Iframe Script Error'}${loc}`,
            stack: errObj?.stack || null,
          });
        };

        const onIframeRejection = (ev) => {
          const info = this._resolveIframeFloorInfo(iframeEl);
          const floorId = info.mesid ?? mesid;
          const idx = info.iframeIndex ?? iframeIndex;
          const reason = ev?.reason;
          const msg =
            reason instanceof Error
              ? `${reason.name}: ${reason.message}`
              : typeof reason === 'string'
                ? reason
                : JSON.stringify(sanitizePayload(reason, this.privacy));
          this.perfMetrics.iframeErrorCount += 1;
          this.recordEvent({
            level: 'ERROR',
            category: 'IFRAME',
            code: 'IFRAME_UNHANDLED_REJECTION',
            mesid: floorId,
            iframeIndex: idx,
            message: `Iframe Unhandled Rejection: ${msg}`,
            stack: reason?.stack || null,
          });
        };

        cw.addEventListener('error', onIframeError);
        cw.addEventListener('unhandledrejection', onIframeRejection);
        unbind = () => {
          try {
            cw.removeEventListener('error', onIframeError);
            cw.removeEventListener('unhandledrejection', onIframeRejection);
          } catch { /* The frame may have navigated to another origin. */ }
        };
      } catch {
        // Cross-origin frame blocked listener attachment — ignore safely
      }
    };

    iframeEl.addEventListener?.('load', bindContentWindow);
    this._iframeBindings.set(iframeEl, () => {
      iframeEl.removeEventListener?.('load', bindContentWindow);
      unbind?.();
      this._iframeBindings.delete(iframeEl);
    });
    bindContentWindow();
  }

  scanChatIframes() {
    if (!this.doc || typeof this.doc.querySelectorAll !== 'function') return 0;
    const chatRoot =
      typeof this.doc.getElementById === 'function' ? this.doc.getElementById('chat') || this.doc : this.doc;
    const iframes = typeof chatRoot.querySelectorAll === 'function' ? Array.from(chatRoot.querySelectorAll('iframe')) : [];
    for (const frame of iframes) {
      this.attachIframe(frame);
    }
    this.perfMetrics.activeIframes = iframes.length;
    return iframes.length;
  }

  _installChatIframeWatcher() {
    this.scanChatIframes();

    const MutationObs = this.win?.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (!MutationObs || !this.doc) return;

    const targetNode =
      (typeof this.doc.getElementById === 'function' && this.doc.getElementById('chat')) ||
      this.doc.body ||
      this.doc.documentElement;
    if (!targetNode) return;

    const observer = new MutationObs((mutations) => {
      let changed = false;
      let removed = false;
      for (const m of mutations) {
        if (m.removedNodes?.length) removed = true;
        if (!m.addedNodes?.length) continue;
        changed = true;
        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1 || !targetNode.contains(node)) continue;
          if (String(node.tagName || '').toUpperCase() === 'IFRAME') {
            this.attachIframe(node);
          } else if (typeof node.querySelectorAll === 'function') {
            const nested = node.querySelectorAll('iframe');
            for (const f of nested) this.attachIframe(f);
          }
        }
      }
      if (removed) {
        for (const [frame, detach] of this._iframeBindings) {
          if (!targetNode.contains(frame)) detach();
        }
      }
      if (changed || removed) this.captureDomStats(false);
    });

    observer.observe(targetNode, { childList: true, subtree: true });
    this._cleanupFns.push(() => observer.disconnect());
  }

  // ============================================================================
  // SOURCE 3: ST Lifecycle & Extension Timing Profiler
  // ============================================================================
  _setPhase(phase) {
    this.activePhase = phase;
    this.perfMetrics.activePhase = phase;
  }

  beginHook(hookName) {
    this.activeHook = hookName;
    return nowMs(this.perf);
  }

  endHook(hookName, startStamp, meta = {}) {
    const dur = Math.max(0, nowMs(this.perf) - startStamp);
    if (this.activeHook === hookName) {
      this.activeHook = null;
    }
    this.recordHookTiming(hookName, dur, meta);
    return dur;
  }

  profileHook(hookName, fn, meta = {}) {
    const start = this.beginHook(hookName);
    try {
      const res = fn();
      if (res && typeof res.then === 'function') {
        return res.finally(() => this.endHook(hookName, start, meta));
      }
      this.endHook(hookName, start, meta);
      return res;
    } catch (err) {
      this.endHook(hookName, start, { ...meta, failed: true });
      throw err;
    }
  }

  recordHookTiming(hookName, durationMs, meta = {}) {
    const dur = Math.round(Number(durationMs) * 100) / 100;
    const prev = this.hookHealth.hooks[hookName] || { count: 0, lastMs: 0, maxMs: 0, totalMs: 0 };
    prev.count += 1;
    prev.lastMs = dur;
    prev.totalMs = Math.round((prev.totalMs + dur) * 100) / 100;
    if (dur > prev.maxMs) prev.maxMs = dur;
    this.hookHealth.hooks[hookName] = prev;

    if (hookName === 'CHARACTER_MESSAGE_RENDERED') {
      this.hookHealth.characterMessageRenderedMs = dur;
      this.perfMetrics.lastRenderHookDurationMs = dur;
    } else if (hookName === 'IS_FINAL_FORMAT') {
      this.hookHealth.isFinalFormatMs = dur;
      this.perfMetrics.lastFormatDurationMs = dur;
    }

    if (dur >= 15 || meta.alwaysLog) {
      this.recordEvent({
        level: dur >= 100 ? 'WARN' : 'INFO',
        category: 'HOOK',
        hook: hookName,
        durationMs: dur,
        message: `Hook ${hookName} completed in ${dur}ms`,
        meta,
      });
    }
  }

  recordRegexTiming(regexName, durationMs, sampleText = '') {
    const dur = Math.round(Number(durationMs) * 100) / 100;
    if (dur > 25) {
      const entry = {
        name: String(regexName || 'DisplayRegex'),
        durationMs: dur,
        inputLength: typeof sampleText === 'string' ? sampleText.length : 0,
        ts: Date.now(),
      };
      this.hookHealth.slowRegexes.push(entry);
      if (this.hookHealth.slowRegexes.length > 40) {
        this.hookHealth.slowRegexes.shift();
      }
      this.recordEvent({
        level: dur >= 80 ? 'ERROR' : 'WARN',
        category: 'HOOK',
        code: 'SLOW_REGEX',
        hook: 'DISPLAY_REGEX',
        durationMs: dur,
        message: `Slow Display Regex '${entry.name}' took ${dur}ms (len=${entry.inputLength})`,
        meta: {
          regexName: entry.name,
          inputLength: entry.inputLength,
          ...(sampleText ? { chatText: sampleText } : {}),
        },
      });
    }
  }

  recordSkippedStreamReflow(count = 1) {
    this.perfMetrics.skippedStreamReflows += Number(count) || 1;
  }

  onGenerationStarted() {
    this._genStartMs = nowMs(this.perf);
    this._firstTokenReceived = false;
    this._streamTokenCount = 0;
    this._iframeRemountCounter.clear();
    this._setPhase('streaming');
    this.recordEvent({
      level: 'INFO',
      category: 'HOOK',
      hook: 'GENERATION_STARTED',
      phase: 'streaming',
      message: 'Generation started',
    });
  }

  onStreamTokenReceived() {
    this._streamTokenCount += 1;
    if (!this._firstTokenReceived && this._genStartMs !== null) {
      this._firstTokenReceived = true;
      const ttft = Math.round((nowMs(this.perf) - this._genStartMs) * 100) / 100;
      this.hookHealth.ttftMs = ttft;
      this.perfMetrics.lastTtftMs = ttft;
      this.recordEvent({
        level: 'INFO',
        category: 'HOOK',
        hook: 'STREAM_TOKEN_RECEIVED',
        phase: 'streaming',
        durationMs: ttft,
        message: `First stream token received (TTFT=${ttft}ms)`,
      });
    }
  }

  onGenerationEnded(isFinalFormatMs = null) {
    this._setPhase('finalizing');
    if (this._genStartMs !== null) {
      const totalStreamMs = Math.round((nowMs(this.perf) - this._genStartMs) * 100) / 100;
      this.hookHealth.streamDurationMs = totalStreamMs;
      this.perfMetrics.lastStreamDurationMs = totalStreamMs;
      this.recordEvent({
        level: 'INFO',
        category: 'HOOK',
        hook: 'GENERATION_ENDED',
        phase: 'finalizing',
        durationMs: totalStreamMs,
        message: `Stream finished in ${totalStreamMs}ms (tokens=${this._streamTokenCount})`,
      });
      this._genStartMs = null;
    }
    if (isFinalFormatMs !== null) {
      this.recordHookTiming('IS_FINAL_FORMAT', isFinalFormatMs, { alwaysLog: true });
    }
  }

  _installStLifecycleProfiler() {
    const ctx = this.stContext || this.win?.SillyTavern?.getContext?.();
    const es = ctx?.eventSource;
    const et = ctx?.event_types;

    if (es && typeof es.on === 'function' && et) {
      const bindEs = (evName, handler) => {
        if (!evName) return;
        es.on(evName, handler);
        if (typeof es.removeListener === 'function') {
          this._cleanupFns.push(() => es.removeListener(evName, handler));
        }
      };

      bindEs(et.GENERATION_STARTED, () => this.onGenerationStarted());
      bindEs(et.STREAM_TOKEN_RECEIVED, () => this.onStreamTokenReceived());
      bindEs(et.GENERATION_ENDED, () => this.onGenerationEnded());
      bindEs(et.CHARACTER_MESSAGE_RENDERED, (mesid) => {
        const start = this.beginHook('CHARACTER_MESSAGE_RENDERED');
        this._setPhase('finalizing');
        queueMicrotask(() => {
          this.endHook('CHARACTER_MESSAGE_RENDERED', start, { mesid, alwaysLog: true });
          this.captureDomStats(false);
          this._setPhase('idle');
        });
      });
    }

    // Scroll phase tracking on #chat
    const chatEl = typeof this.doc?.getElementById === 'function' ? this.doc.getElementById('chat') : null;
    if (chatEl && typeof chatEl.addEventListener === 'function') {
      let scrollTimer = null;
      const onScroll = () => {
        if (this.activePhase === 'idle') {
          this._setPhase('scrolling');
        }
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          if (this.activePhase === 'scrolling') {
            this._setPhase('idle');
          }
        }, 180);
      };
      chatEl.addEventListener('scroll', onScroll, { passive: true });
      this._cleanupFns.push(() => {
        clearTimeout(scrollTimer);
        chatEl.removeEventListener('scroll', onScroll);
      });
    }
  }

  // ============================================================================
  // SOURCE 4: Long-Task & rAF Frame-Drop Watchdog
  // ============================================================================
  recordLongTask(durationMs, context = {}) {
    const dur = Math.round(Number(durationMs) * 100) / 100;
    if (dur < 50) return null;

    const hook = context.hook || this.activeHook || null;
    const phase = context.phase || this.activePhase || 'idle';

    this.perfMetrics.longTaskCount += 1;
    if (dur > this.perfMetrics.maxLongTaskMs) {
      this.perfMetrics.maxLongTaskMs = dur;
    }

    return this.recordEvent({
      level: dur >= 100 ? 'WARN' : 'INFO',
      category: 'PERF',
      code: 'LONGTASK',
      phase,
      ...(hook ? { hook } : {}),
      durationMs: dur,
      message: `Long task ${dur}ms during ${hook || phase}`,
      ...(context.meta ? { meta: context.meta } : {}),
    });
  }

  _installLongTaskAndFrameWatchdog() {
    // 1. PerformanceObserver('longtask')
    if (this.PerfObserver) {
      try {
        const supported =
          !Array.isArray(this.PerfObserver.supportedEntryTypes) ||
          this.PerfObserver.supportedEntryTypes.includes('longtask');
        if (supported) {
          const po = new this.PerfObserver((list) => {
            const entries = list.getEntries ? list.getEntries() : [];
            for (const entry of entries) {
              if (entry.duration >= 50) {
                this.recordLongTask(entry.duration, {
                  hook: this.activeHook,
                  phase: this.activePhase,
                });
              }
            }
          });
          po.observe({ entryTypes: ['longtask'] });
          this._cleanupFns.push(() => po.disconnect());
        }
      } catch {}
    }

    // 2. rAF Frame-Gap Detector (delta > 65ms) + rolling FPS meter
    if (this.raf && this.caf) {
      let rafId = null;
      let lastFrameTs = null;
      let framesInWindow = 0;
      let windowStartTs = null;
      const resetMeter = () => {
        this.perfMetrics.fps = null;
        lastFrameTs = windowStartTs = null;
        framesInWindow = 0;
      };
      this.doc?.addEventListener?.('visibilitychange', resetMeter);
      const tick = (stamp) => {
        const ts = typeof stamp === 'number' ? stamp : nowMs(this.perf);
        if (lastFrameTs === null) lastFrameTs = windowStartTs = ts;
        const delta = ts - lastFrameTs;
        lastFrameTs = ts;
        if (delta > 0) framesInWindow++;
        const isHidden = this.doc?.visibilityState === 'hidden';
        if (!isHidden && delta > 65 && delta < 10000) {
          this.perfMetrics.frameDropCount += 1;
          if (delta > this.perfMetrics.maxFrameGapMs) {
            this.perfMetrics.maxFrameGapMs = Math.round(delta * 10) / 10;
          }
          this.recordEvent({
            level: delta >= 140 ? 'WARN' : 'INFO',
            category: 'PERF',
            code: 'FRAME_DROP',
            phase: this.activePhase,
            ...(this.activeHook ? { hook: this.activeHook } : {}),
            durationMs: Math.round(delta * 10) / 10,
            message: `Frame gap ${Math.round(delta)}ms during ${this.activeHook || this.activePhase}`,
          });
        }

        const elapsedWindow = ts - windowStartTs;
        if (elapsedWindow >= 1000) {
          this.perfMetrics.fps = isHidden ? null : Math.round((framesInWindow * 1000) / elapsedWindow);
          framesInWindow = 0;
          windowStartTs = ts;
        }

        if (this._started) {
          rafId = this.raf(tick);
        }
      };

      rafId = this.raf(tick);
      this._cleanupFns.push(() => {
        this.doc?.removeEventListener?.('visibilitychange', resetMeter);
        resetMeter();
        if (rafId !== null) this.caf(rafId);
      });
    }
  }

  // ============================================================================
  // SOURCE 5: DOM Stats, Dual-Channel Transport, PC Command Executor & Offline Export
  // ============================================================================
  captureDomStats(emitLog = true, countAllNodes = emitLog) {
    const chat = this.getHost?.()?.bridge?.getChatElement?.() || this.doc?.getElementById?.('chat');
    const domMesCount = Array.from(chat?.children || []).filter(node =>
      node.classList?.contains('mes') ?? String(node.className || '').split(/\s+/).includes('mes')
    ).length;
    const activeIframes = chat?.querySelectorAll?.('iframe').length || 0;
    // Counting the entire application on every streaming mutation is expensive.
    if (countAllNodes) this.perfMetrics.totalDomNodes = this.doc?.querySelectorAll?.('*').length || 0;
    const totalDomNodes = this.perfMetrics.totalDomNodes;
    this.perfMetrics.domMesCount = domMesCount;
    this.perfMetrics.activeIframes = activeIframes;
    if (emitLog) {
      this.recordEvent({
        level: 'INFO', category: 'PERF', code: 'DOM_STATS_SNAPSHOT',
        message: `DOM Snapshot: .mes=${domMesCount}, activeIframes=${activeIframes}, totalNodes=${totalDomNodes}`,
      });
    }
    return { domMesCount, activeIframes, totalDomNodes };
  }

  /**
   * Builds a complete standalone diagnostic JSON bundle directly in the browser (works offline!).
   */
  exportDiagnosticBundle() {
    this.captureDomStats(false, true);
    const rawBundle = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      mode: this._serverAvailable ? 'dual-channel-plugin' : 'frontend-standalone',
      environment: {
        ...this.environment,
        redactChatText: this.privacy.redactChatText,
        includeRawSnippets: this.privacy.includeRawSnippets,
      },
      hookHealth: { ...this.hookHealth },
      perfMetrics: {
        ...this.perfMetrics,
        bufferedEventCount: this.logs.length,
      },
      bottleneckHints: computeClientBottleneckHints({
        environment: this.environment,
        perfMetrics: this.perfMetrics,
        hookHealth: this.hookHealth,
        logs: this.logs,
      }),
      logs: this.logs.slice(-this.maxEvents),
    };
    return sanitizePayload(rawBundle, this.privacy);
  }

  downloadDiagnosticBundle() {
    const bundle = this.exportDiagnosticBundle();
    if (!this.doc || typeof Blob === 'undefined' || typeof URL === 'undefined') {
      return bundle;
    }
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = this.doc.createElement('a');
    a.href = url;
    a.download = `st-stage-diag-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return bundle;
  }

  disconnectServerPlugin() {
    this._serverAvailable = false;
    this.localServerState = null;
  }

  async probeServerPlugin() {
    if (!this.fetchFn) {
      this._serverAvailable = false;
      return { available: false };
    }
    try {
      const res = await this.fetchFn(`${this.pluginBaseUrl}/lan-status`, {
        method: 'GET',
        headers: this._getRequestHeaders(),
      });
      if (!res.ok) {
        this._serverAvailable = false;
        return { available: false, status: res.status };
      }
      const data = await res.json();
      this._serverAvailable = true;
      this.localServerState = { available: true, ...data };
      return this.localServerState;
    } catch (err) {
      this._serverAvailable = false;
      return { available: false, error: err.message };
    }
  }

  async toggleLanServer({ enabled, port, rotateToken } = {}) {
    if (!this.fetchFn) {
      throw new Error('fetch API unavailable');
    }
    const res = await this.fetchFn(`${this.pluginBaseUrl}/lan-toggle`, {
      method: 'POST',
      headers: this._getRequestHeaders(),
      body: JSON.stringify({ enabled, port, rotateToken }),
    });
    if (!res.ok) {
      throw new Error(`LAN toggle HTTP ${res.status}`);
    }
    const data = await res.json();
    this._serverAvailable = true;
    this.localServerState = { available: true, ...data };
    return data;
  }

  async uploadDiagnosticArtifact(kind, payload, cmdId = null) {
    if (this.twHub.statsOnly) return [];
    const body = { kind, cmdId, payload };
    const results = [];

    // 1. Upload to paired TavernWeave PC Hub over Wi-Fi if connected
    if (this.twHub.connected && !this.twHub.statsOnly && this.twHub.hubUrl && this.fetchFn) {
      try {
        const url = `${this.twHub.hubUrl}/oce-hub/artifact`;
        const res = await this.fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-OCE-Pin': this.twHub.pin },
          body: JSON.stringify(body),
        });
        results.push({ channel: 'tw-hub', ok: res.ok, status: res.status });
      } catch (err) {
        results.push({ channel: 'tw-hub', ok: false, error: err.message });
      }
    }

    // 2. Upload to local Server Plugin if installed
    if (this._serverAvailable === true && !this.twHub.statsOnly && this.fetchFn) {
      try {
        const res = await this.fetchFn(`${this.pluginBaseUrl}/artifact`, {
          method: 'POST',
          headers: this._getRequestHeaders(),
          body: JSON.stringify(body),
        });
        if (res.ok) this._serverAvailable = true;
        results.push({ channel: 'server-plugin', ok: res.ok, status: res.status });
      } catch (err) {
        results.push({ channel: 'server-plugin', ok: false, error: err.message });
      }
    }

    return results;
  }

  async captureAndSendScreenshot({ cmdId = null } = {}) {
    const shot = await captureViewportScreenshot({
      windowObj: this.win,
      documentObj: this.doc,
      redactChatText: this.privacy.redactChatText,
    });
    this.lastScreenshot = shot;
    this.recordEvent({
      level: shot.ok ? 'INFO' : 'WARN',
      category: 'PERF',
      code: 'SCREENSHOT_CAPTURED',
      message: shot.ok
        ? `Real-device viewport screenshot captured (${shot.width}x${shot.height}, visibleFloors=${shot.layoutMap?.checks?.visibleMesCount ?? 0})`
        : `Screenshot capture failed: ${shot.error || 'unknown'}`,
    });
    if (shot.ok) {
      await this.uploadDiagnosticArtifact('screenshot', shot, cmdId);
    }
    return shot;
  }

  async runAndSendAbComparison({ cmdId = null, phaseDurationMs = 1500 } = {}) {
    const hostInstance = this.getHost?.() || this.win?.STOverclockingEngine || this.win?.STStageHost || null;
    if (hostInstance?.tailWindow?.getOutsideEditor?.() != null) {
      throw new Error('请先保存或取消历史楼层的编辑，再进行性能对比。');
    }
    const report = await runAutomatedAbComparison({
      win: this.win,
      doc: this.doc,
      host: hostInstance,
      captureScreenshotFn: captureViewportScreenshot,
      phaseDurationMs,
      redactChatText: this.privacy.redactChatText,
    });
    this.lastAbReport = report;
    this.recordEvent({
      level: 'INFO',
      category: 'PERF',
      code: 'AB_BENCHMARK_COMPLETED',
      message: `OCE A/B Thermal & Perf Compare done: DOM ${report.deltas.domNodesDeltaPct ?? 0}%, ThermalLoad ${report.deltas.thermalLoadDeltaPct ?? 0}%, FPS ${report.nativeOff.avgFps} -> ${report.oceOn.avgFps}`,
    });
    await this.uploadDiagnosticArtifact('ab-report', report, cmdId);
    return report;
  }

  // The desktop app shows the address to use. Pair only with that destination.
  async pairWithTwHub({ pin, hostHint = '', port = DEFAULT_TW_HUB_PORT, requireStatsOnly = false, signal } = {}) {
    const cleanPin = String(pin || '').trim();
    if (!/^\d{6}$/.test(cleanPin)) throw new Error('请输入电脑上显示的 6 位配对码。');
    if (!this.fetchFn) throw new Error('当前浏览器不支持网络请求。');
    const host = String(hostHint || '127.0.0.1').trim().replace(/^http:\/\//i, '').replace(/\/$/, '');
    const match = /^(localhost|(?:\d{1,3}\.){3}\d{1,3})(?::(\d{1,5}))?$/i.exec(host);
    const targetPort = Number(match?.[2] || port);
    if (!match || targetPort < 1 || targetPort > 65535 || !Number.isInteger(targetPort)) {
      throw new Error('请按电脑诊断台显示的地址填写，例如 127.0.0.1。');
    }
    const ip = match[1].toLowerCase();
    if (ip !== 'localhost') {
      const bytes = ip.split('.').map(Number);
      const [a, b] = bytes;
      if (bytes.some(n => n > 255) || bytes.join('.') !== ip ||
          !(a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31))) {
        throw new Error('请填写本机或同一局域网内的电脑地址。');
      }
    }
    const base = 'http://' + ip + ':' + targetPort;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const timer = setTimeout(cancel, 6000);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (signal?.aborted) throw new Error('已取消配对。');
      const response = await this.fetchFn(base + '/oce-hub/hello', {
        method: 'GET', headers: { 'X-OCE-Pin': cleanPin }, signal: abort.signal,
        cache: 'no-store', redirect: 'error',
      }).catch(() => null);
      if (response?.status === 401) throw new Error('PIN 配对码不匹配，请核对电脑上的 6 位数字。');
      const data = response?.ok ? await response.json().catch(() => null) : null;
      if (signal?.aborted) throw new Error('已取消配对。');
      if (!data?.ok || data.service !== 'tw-oce-hub') {
        throw new Error('没有连上电脑。请检查是否已开启接收、地址正确，且两端在同一台电脑或同一网络。');
      }
      if (requireStatsOnly && data.statsOnly !== true) {
        throw new Error('对方是旧版调试服务。请改用 TW 电脑诊断台，或在高级工具中明确选择旧版连接。');
      }
      return await this._finalizeTwHubConnection(ip, targetPort, base, cleanPin, data.statsOnly === true, signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async _finalizeTwHubConnection(ip, port, hubUrl, pin, statsOnly = false, signal) {
    this.disconnectTwHub();
    const hub = this.twHub = {
      statsOnly,
      connected: true,
      hubUrl,
      pin,
      hostIp: ip,
      port,
      lastSyncAt: new Date().toISOString(),
      lastError: '',
    };
    try {
      this.win?.localStorage?.setItem?.(TW_LAST_HOST_STORAGE_KEY, ip);
    } catch {}
    this.recordEvent({
      level: 'INFO',
      category: 'HOOK',
      code: 'TW_HUB_PAIRED',
      message: `Paired with TavernWeave PC Receiver at ${hubUrl} via 6-digit PIN`,
    });
    const cancel = () => { if (this.twHub === hub) this.disconnectTwHub(); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const receipt = await this.flush();
      if (this.twHub !== hub || signal?.aborted) {
        throw new Error(hub.lastError || '已取消配对。');
      }
      if (!hub.connected || (statsOnly && !receipt?.ok)) {
        this.disconnectTwHub();
        throw new Error('电脑端未确认连接，请检查接收状态。');
      }
      return { ok: true, ...hub };
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  disconnectTwHub() {
    this._statsPending?.abort();
    this._statsPending = null;
    this.twHub = { ...this.twHub, statsOnly: false, connected: false, hubUrl: '', pin: '' };
    return { ...this.twHub };
  }

  getTwHubStatus() {
    return { ...this.twHub };
  }

  async executeRemoteCommand(cmdObj) {
    if (!cmdObj || !cmdObj.command) return null;
    const { cmdId, command } = cmdObj;

    if (command === 'ping') {
      this.recordEvent({
        level: 'INFO',
        category: 'HOOK',
        code: 'REMOTE_CMD_ACK',
        message: `Remote PC ping acknowledged (cmdId=${cmdId || 'n/a'})`,
      });
      return { ok: true, pong: Date.now() };
    }

    if (command === 'capture_dom_stats') {
      const stats = this.captureDomStats(true);
      return { ok: true, stats };
    }

    if (command === 'toggle_stage_mode') {
      this.environment.stageModeEnabled = !this.environment.stageModeEnabled;
      if (this.onToggleStageMode) {
        await this.onToggleStageMode(this.environment.stageModeEnabled);
      }
      this.recordEvent({
        level: 'INFO',
        category: 'HOOK',
        code: 'REMOTE_CMD_ACK',
        message: `Remote PC toggled stageModeEnabled -> ${this.environment.stageModeEnabled}`,
      });
      return { ok: true, stageModeEnabled: this.environment.stageModeEnabled };
    }

    if (command === 'dump_hook_timings') {
      this.recordEvent({
        level: 'INFO',
        category: 'HOOK',
        code: 'HOOK_TIMINGS_DUMP',
        message: `Hook Timings Snapshot: ${JSON.stringify(this.hookHealth.hooks)}`,
      });
      return { ok: true, hookHealth: this.hookHealth };
    }

    if (command === 'gc_iframes') {
      let reclaimed = 0;
      if (this.onGcIframes) {
        reclaimed = (await this.onGcIframes()) || 0;
      }
      this.captureDomStats(false);
      this.recordEvent({
        level: 'INFO',
        category: 'IFRAME',
        code: 'REMOTE_CMD_ACK',
        message: `Remote PC triggered offscreen iframe GC (reclaimed=${reclaimed})`,
      });
      return { ok: true, reclaimed };
    }

    if (command === 'capture_screenshot') {
      const shot = await this.captureAndSendScreenshot({ cmdId });
      return { ok: shot.ok, width: shot.width, height: shot.height };
    }

    if (command === 'run_ab_compare') {
      const durationMs = Number(cmdObj.args?.phaseDurationMs) || 1500;
      const report = await this.runAndSendAbComparison({ cmdId, phaseDurationMs: durationMs });
      return { ok: true, deltas: report.deltas };
    }

    return { ok: false, error: `Unknown command: ${command}` };
  }

  /**
   * Flushes pending events + latest environment/perfMetrics to POST /api/plugins/st-stage-host/ingest
   * and executes any piggybacked diagnostic commands sent from the PC LAN console.
   */
  async flush() {
    if (!this.fetchFn) return { ok: false, offline: true };
    // The desktop console negotiates a numeric-only channel. Never fall through
    // to log/artifact upload or process remote commands on this channel.
    const hub = this.twHub;
    if (hub.connected && hub.statsOnly) {
      if (this._statsPending) return { ok: false, busy: true };
      const abort = this._statsPending = new AbortController();
      this._lastStatsAttempt = Date.now();
      const timer = setTimeout(() => abort.abort(), 5500);
      try {
        this.captureDomStats(false);
        const perfMetrics = {};
        for (const key of ['fps', 'domMesCount', 'activeIframes', 'skippedStreamReflows', 'longTaskCount', 'maxLongTaskMs', 'lastTtftMs']) {
          const value = this.perfMetrics[key];
          if (Number.isFinite(value)) perfMetrics[key] = value;
        }
        const response = await this.fetchFn(hub.hubUrl + '/oce-hub/ingest', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OCE-Pin': hub.pin },
          body: JSON.stringify({ perfMetrics }), signal: abort.signal, redirect: 'error',
        });
        if (!response.ok || !(await response.json()).ok) throw new Error();
        if (this.twHub !== hub || abort.signal.aborted) return { ok: false, cancelled: true };
        hub.lastSyncAt = new Date().toISOString();
        return { ok: true };
      } catch {
        if (this.twHub === hub && this._statsPending === abort) {
          hub.lastError = '电脑已停止接收或连接中断，请重新配对。';
          this.disconnectTwHub();
          this.onTwDisconnect?.(hub.lastError);
        }
        return { ok: false, offline: true };
      } finally {
        clearTimeout(timer);
        if (this._statsPending === abort) this._statsPending = null;
      }
    }

    if (!hub.connected && this._serverAvailable === false) return { ok: false, offline: true };
    const thermalSnap = await sampleThermalAndPowerState(this.win, this.doc);
    // A different pairing may have completed during the async power sample.
    if (this.twHub !== hub || hub.statsOnly) return { ok: false, cancelled: true };
    const hostTele = (this.getHost?.() || this.win?.STOverclockingEngine)?.getTelemetry?.() || {};
    const enrichedPerf = {
      ...this.perfMetrics,
      ...(hostTele.maxAnchorDriftPx !== undefined ? { maxAnchorDriftPx: hostTele.maxAnchorDriftPx } : {}),
      ...(hostTele.frozenMesCount !== undefined ? { frozenMesCount: hostTele.frozenMesCount } : {}),
      ...(hostTele.unloadedMesCount !== undefined ? { unloadedMesCount: hostTele.unloadedMesCount } : {}),
      thermalStatus: thermalSnap.thermalStatus,
      batteryPercent: thermalSnap.batteryPercent,
      powerSaveMode: thermalSnap.powerSaveMode,
      usedJsHeapMb: thermalSnap.usedJsHeapMb,
    };

    const batch = this.pendingUpload.splice(0, this.pendingUpload.length);
    const payload = sanitizePayload(
      {
        environment: {
          ...this.environment,
          sillyDroidDetected: thermalSnap.sillyDroidDetected,
          browserEngine: thermalSnap.browserEngine,
          redactChatText: this.privacy.redactChatText,
          includeRawSnippets: this.privacy.includeRawSnippets,
        },
        hookHealth: this.hookHealth,
        perfMetrics: enrichedPerf,
        events: batch,
      },
      this.privacy
    );

    // Channel A: Direct push to paired TavernWeave PC Receiver Hub over Wi-Fi (works with 0 server plugin on phone!)
    if (hub.connected && hub.hubUrl) {
      try {
        const hubRes = await this.fetchFn(`${hub.hubUrl}/oce-hub/ingest`, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'X-OCE-Pin': hub.pin },
          body: JSON.stringify(payload),
        });
        if (this.twHub !== hub) return { ok: false, cancelled: true };
        if (hubRes.ok) {
          hub.lastSyncAt = new Date().toISOString();
          const hubJson = await hubRes.json();
          if (Array.isArray(hubJson.commands) && hubJson.commands.length > 0) {
            for (const cmd of hubJson.commands) {
              if (this.twHub !== hub) return { ok: false, cancelled: true };
              await this.executeRemoteCommand(cmd);
            }
          }
          if (this._serverAvailable !== true) {
            return hubJson;
          }
        } else if (hubRes.status === 401) {
          hub.lastError = '配对码已失效或电脑端已重启，请重新配对。';
          this.disconnectTwHub();
          this.onTwDisconnect?.(hub.lastError);
        }
      } catch (err) {
        hub.lastError = err.message;
      }
    }

    if (this.twHub !== hub || this._serverAvailable === false || (hub.connected && this._serverAvailable !== true)) {
      return { ok: false, offline: true };
    }
    try {
      const res = await this.fetchFn(`${this.pluginBaseUrl}/ingest`, {
        method: 'POST',
        headers: this._getRequestHeaders(),
        body: JSON.stringify(payload),
      });

      if (res.status === 404) {
        this._serverAvailable = false;
        return { ok: false, offline: true, status: 404 };
      }
      if (!res.ok) {
        return { ok: false, status: res.status };
      }

      this._serverAvailable = true;
      const result = await res.json();

      if (Array.isArray(result.commands) && result.commands.length > 0) {
        for (const cmd of result.commands) {
          if (this.twHub !== hub) return { ok: false, cancelled: true };
          await this.executeRemoteCommand(cmd);
        }
        // Immediately sync command results back to the server so PC SSE sees them right away
        if (this.twHub === hub && this.pendingUpload.length > 0) {
          const followBatch = this.pendingUpload.splice(0, this.pendingUpload.length);
          await this.fetchFn(`${this.pluginBaseUrl}/ingest`, {
            method: 'POST',
            headers: this._getRequestHeaders(),
            body: JSON.stringify(
              sanitizePayload(
                {
                  environment: this.environment,
                  hookHealth: this.hookHealth,
                  perfMetrics: this.perfMetrics,
                  events: followBatch,
                },
                this.privacy
              )
            ),
          });
        }
      }

      return result;
    } catch (err) {
      this._serverAvailable = false;
      return { ok: false, offline: true, error: err.message };
    }
  }
}

export function createTelemetryAgent(options = {}) {
  return new StageTelemetryAgent(options);
}

// Shared content for the settings tabs and callers of the standalone diagnostics API.
export function createDiagnosticViews(agent, { container, show, close, initialLan, minimize } = {}) {
  const doc = container.ownerDocument || agent.doc;
  const lifecycle = createLifecyclePanel(agent, doc, { show, minimize });
  const card = doc.createElement('section');
  card.className = 'oce-pair';
  container.appendChild(card);
  container.appendChild(lifecycle.root);
  const icon = name => '<i aria-hidden="true" class="fa-solid fa-' + name + '"></i>';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  let lan = initialLan || agent.localServerState;
  let busy = false;
  let legacy = false;
  let disposed = false;
  let pairing;
  let address = '';
  let message = '';
  let problem = false;
  try { address = agent.win?.localStorage?.getItem?.(TW_LAST_HOST_STORAGE_KEY) || ''; } catch {}
  const action = (key, label, cls = '') =>
    '<button type="button" data-act="' + key + '" class="' + cls + '">' + label + '</button>';
  const notice = (text, error = false) => {
    message = text; problem = error;
    const el = card.querySelector?.('[data-pair-result]');
    if (el) { el.textContent = message; el.classList.toggle('oce-error', problem); }
  };

  let refreshTimer;
  const metrics = [['帧率', 'fps'], ['已加载楼层', 'domMesCount'], ['内嵌页面', 'activeIframes'], ['长任务', 'longTaskCount']];
  function refreshNumbers() {
    if (disposed || card.hidden || container.hidden) return;
    const nodes = card.querySelectorAll('.oce-mini-metrics b');
    metrics.forEach(([,key], i) => {
      const text = String(agent.perfMetrics[key] ?? '—');
      if (nodes[i] && nodes[i].textContent !== text) nodes[i].textContent = text;
    });
  }
  function render() {
    if (disposed) return;
    const tw = agent.getTwHubStatus();
    const bundle = agent.exportDiagnosticBundle();
    const perf = bundle.perfMetrics;
    const ab = agent.lastAbReport;
    const open = Array.from(card.querySelectorAll?.('details[open]') || [], el => el.dataset.section);
    const checked = value => value ? ' checked' : '';
    const report = ab ? `<div class="oce-sub">原生 → 超频 · 页面节点 ${ab.nativeOff.totalDomNodes} → ${ab.oceOn.totalDomNodes} · 内嵌页面 ${ab.nativeOff.liveIframes} → ${ab.oceOn.liveIframes} · 平均帧率 ${ab.nativeOff.avgFps} → ${ab.oceOn.avgFps} fps · 负载估算 ${ab.nativeOff.thermalLoadScore} → ${ab.oceOn.thermalLoadScore} · 热状态 ${escape(ab.oceOn.thermalStatusEnd)}</div>` : '';
    const legacyTools = tw.connected && tw.statsOnly ? '' : `
      <div class="oce-actions">
        ${action('capture-screen', '抓取当前画面')}${action('run-ab', '对比开关前后性能')}
      </div>
      <p class="oce-sub">对比期间会临时开关超频并采集截图。已连接的旧版接收器或本地后端可能收到这些文件。</p>${report}`;
    const server = !lan ? action('probe-server', '连接可选后端并同步诊断日志')
      : !lan.available ? '<p class="oce-sub">纯前端离线诊断模式 · TW 电脑诊断台可独立使用。</p>'
      : `<p class="oce-sub">酒馆后端已就绪 · 同网调试${lan.lanEnabled ? '已开启' : '未开启'}</p>
        <div class="oce-actions">${action('toggle-lan', lan.lanEnabled ? '关闭同网调试' : '开启同网调试')}${action('rotate-token', '更换配对码')}${action('stop-server-sync', '停止同步日志')}</div>
        ${lan.lanEnabled ? '<p>调试端口 ' + escape(lan.port) + ' · 配对码 ' + escape(lan.token) + '</p>' +
          (lan.lanUrls || []).filter(u => /^https?:\/\//.test(u)).map(u => '<a href="' + escape(u) + '" target="_blank" rel="noreferrer">' + escape(u) + '</a>').join('<br>') : ''}`;
    card.innerHTML = `
      <div class="oce-feature">
        <div class="oce-feature-title">${icon(tw.connected ? 'link' : 'desktop')}
          <div><h3>${tw.connected ? '已连接电脑' : '连接电脑诊断台'}</h3>
          <p>${tw.connected ? escape(tw.hostIp) + ' · 端口 ' + tw.port :
            '在电脑打开 TW 诊断台，开启接收后输入配对码。'}</p></div>
        </div>
        ${tw.connected ? `
          <div class="oce-actions">${action('check-life', icon('wave-square') + '前端体检', 'oce-primary')}${action('tw-disconnect', '断开连接')}</div>
          <p class="oce-sub">${tw.statsOnly ? '仅同步性能数字。体检报告由你手动发送，不含聊天、脚本和截图。' : '旧版调试连接已开启，可传送日志、截图和调试指令。'}</p>
        ` : `
          <form class="oce-pair-form">
            <label>电脑地址<input id="st-oce-host-hint" aria-label="电脑地址" type="text" value="${escape(address)}" placeholder="同机可留空" inputmode="decimal" autocomplete="off"></label>
            <label>六位配对码<input id="st-oce-pin-input" type="password" aria-label="电脑端配对码" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="6 位数字"></label>
            <button type="submit" class="oce-primary" data-act="tw-pair">${icon('link')}配对电脑</button>
          </form>
          <p class="oce-sub">${legacy ? '旧版连接可发送日志、截图和调试指令。仅连接自己开启的调试服务。' :
            '同机只填配对码。手机请连接同一 Wi-Fi，并填写电脑显示的地址。'}</p>
        `}
        <p role="status" class="oce-pair-result${problem ? ' oce-error' : ''}" data-pair-result>${escape(message)}</p>
      </div>
      <div class="oce-mini-metrics">${metrics
        .map(([label,key]) => '<div><span>' + label + '</span><b>' + escape(perf[key] ?? '—') + '</b></div>').join('')}</div>
      <details class="oce-disclosure" data-section="local">
        <summary>本机诊断与日志 <small>${bundle.logs.length} 条</small></summary>
        <p class="oce-sub">云酒馆或无法直连时，可导出本机诊断包。分享前请检查文件内容。</p>
        <label class="oce-check"><input type="checkbox" data-act="toggle-redact"${checked(agent.privacy.redactChatText)}>隐藏聊天正文，只留长度和标签结构</label>
        <label class="oce-check"><input type="checkbox" data-act="toggle-raw"${checked(agent.privacy.includeRawSnippets)}>附带截断的原始片段，可能含私人内容</label>
        ${(bundle.bottleneckHints || []).map(h => '<p class="oce-warning">' + escape(h.title) + ' · ' + escape(h.detail) + '</p>').join('')}
        <div class="oce-log">${bundle.logs.slice(-60).map(l =>
          '<div>[' + escape(l.level) + '/' + escape(l.category) + '] ' + (l.mesid != null ? '#' + escape(l.mesid) + ' ' : '') + escape(l.message) + '</div>').join('') || '暂无记录'}</div>
        <div class="oce-actions">${action('copy-ai', '复制排障摘要')}${action('download-json', '导出本机诊断包')}</div>
      </details>
      <details class="oce-disclosure" data-section="advanced"${tw.connected && tw.statsOnly ? ' hidden' : ''}>
        <summary>高级调试工具</summary>
        ${tw.connected ? '' : `<label class="oce-check"><input type="checkbox" data-act="legacy"${checked(legacy)}>允许配对旧版日志接收器（支持截图和指令）</label>`}
        ${legacyTools}${server}
      </details>`;
    for (const el of card.querySelectorAll?.('details') || []) el.open = open.includes(el.dataset.section);
  }

  async function pair() {
    if (busy || disposed) return;
    const input = card.querySelector('#st-oce-pin-input');
    const pin = input?.value?.trim() || '';
    address = card.querySelector('#st-oce-host-hint')?.value?.trim() || '';
    const button = card.querySelector('[data-act="tw-pair"]');
    if (!/^\d{6}$/.test(pin)) {
      notice('请输入电脑显示的 6 位数字。', true);
      input?.focus();
      return;
    }
    pairing = new AbortController();
    button.disabled = true;
    busy = true;
    notice('正在连接电脑…');
    try {
      await agent.pairWithTwHub({ pin, hostHint: address, requireStatsOnly: !legacy, signal: pairing.signal });
      message = '';
      if (!disposed) {
        render();
        card.querySelector('[data-act="check-life"]')?.focus({ preventScroll: true });
        lifecycle.update();
      }
    } catch (err) {
      if (!disposed) { notice(err.message, true); input?.select?.(); }
    } finally {
      pairing = null;
      busy = false;
      button.disabled = false;
    }
  }
  card.addEventListener('submit', ev => { ev.preventDefault(); void pair(); });
  card.addEventListener('click', async ev => {
    const button = ev.target.closest('button[data-act]');
    const act = button?.dataset.act;
    if (!act || busy || act === 'tw-pair') return;
    if (act === 'check-life') { show('lifecycle'); return; }
    if (act === 'tw-disconnect') {
      agent.disconnectTwHub();
      notice('已断开连接。');
      render();
      lifecycle.update();
      return;
    }
    busy = true;
    button.disabled = true;
    try {
      if (act === 'copy-ai') {
        if (!agent.win?.navigator?.clipboard?.writeText) throw new Error('无法使用剪贴板，请改用导出。');
        await agent.win.navigator.clipboard.writeText(formatAiTroubleshootingSummary(agent.exportDiagnosticBundle()));
        notice('排障摘要已复制。');
      } else if (act === 'download-json') {
        agent.downloadDiagnosticBundle();
      } else if (act === 'capture-screen') {
        const shot = await agent.captureAndSendScreenshot();
        notice(shot.ok ? '已采集画面。' : '未能采集画面。', !shot.ok);
      } else if (act === 'run-ab') {
        notice('正在对比性能…');
        await agent.runAndSendAbComparison({ phaseDurationMs: 1400 });
        notice('已完成性能对比。');
        render();
      } else if (act === 'stop-server-sync') {
        agent.disconnectServerPlugin();
        lan = null;
        notice('已停止向可选后端同步日志。');
        render();
      } else if (act === 'probe-server') {
        lan = await agent.probeServerPlugin();
        render();
      } else if (act === 'toggle-lan' || act === 'rotate-token') {
        const state = await agent.toggleLanServer({ enabled: act === 'toggle-lan' ? !lan.lanEnabled : !!lan.lanEnabled, rotateToken: act === 'rotate-token' });
        lan = { available: true, ...state };
        render();
      }
    } catch (err) { notice(err.message || '操作失败，请重试。', true); }
    finally { busy = false; button.disabled = false; }
  });
  card.addEventListener('change', ev => {
    const act = ev.target.dataset.act;
    if (act === 'toggle-redact') agent.setPrivacyOptions({ redactChatText: ev.target.checked });
    if (act === 'toggle-raw') agent.setPrivacyOptions({ includeRawSnippets: ev.target.checked });
    if (act === 'legacy') {
      legacy = ev.target.checked;
      notice(legacy ? '已允许旧版日志与指令连接。' : '仅配对统计窗口。', legacy);
    }
  });
  agent.resetLifecycle = lifecycle.reset;
  agent.onTwDisconnect = msg => {
    if (!disposed) { notice(msg, true); render(); lifecycle.update(); }
  };
  const dispose = () => {
    disposed = true;
    clearInterval(refreshTimer);
    pairing?.abort();
    lifecycle.cancel();
    if (agent.resetLifecycle === lifecycle.reset) {
      agent.resetLifecycle = null;
      agent.onTwDisconnect = null;
      agent.closeDiagnostics = null;
    }
  };
  agent.closeDiagnostics = close;
  return {
    dispose,
    show(tab) {
      card.hidden = tab !== 'tw';
      lifecycle.root.hidden = tab !== 'lifecycle';
      lifecycle.update();
      clearInterval(refreshTimer);
      if (!card.hidden) {
        if (!card.innerHTML) render();
        refreshNumbers();
        refreshTimer = setInterval(refreshNumbers, 1500);
        refreshTimer.unref?.();
      }
    },
  };
}

export async function renderDiagnosticsModal(agent, options = {}) {
  const host = agent.getHost?.();
  const tab = options.initialTab === 'lifecycle' ? 'lifecycle' : 'tw';
  if (host?.openSettings && !options.container) return host.openSettings(tab);
  const doc = options.documentObj || agent.doc;
  agent.closeDiagnostics?.();
  const overlay = doc.createElement('div');
  overlay.id = 'st-stage-telemetry-modal';
  overlay.className = 'st-sp-modal-overlay';
  const dialog = doc.createElement('div');
  dialog.className = 'st-sp-modal-dialog st-sp-modal-body';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-label', 'OCE 诊断');
  const initialLan = await agent.probeServerPlugin();
  const close = () => { views.dispose(); overlay.remove(); };
  const views = createDiagnosticViews(agent, { container: dialog, show: key => views.show(key), close, initialLan });
  for (const [key, label] of [['tw', 'TW 互联'], ['lifecycle', '前端体检'], ['close', '关闭']]) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => key === 'close' ? close() : views.show(key));
    dialog.appendChild(button);
  }
  views.show(tab);
  overlay.appendChild(dialog);
  (options.container || doc.body).appendChild(overlay);
  return overlay;
}
