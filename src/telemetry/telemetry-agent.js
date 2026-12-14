/**
 * ST-StageHost Frontend Telemetry Collector, Privacy Sanitizer & LAN Pairing Modal UI
 * Pure ES2022 Module — Zero external npm dependencies.
 */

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
      fps: 60,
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
    this._hookedIframeWindows = new WeakSet();
    this._hookedIframeElements = new WeakSet();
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

      this.pendingUpload.push(entry);
      if (this.pendingUpload.length > this.maxEvents) {
        this.pendingUpload.splice(0, this.pendingUpload.length - this.maxEvents);
      }

      this._notifyListeners(entry);

      // Flush high-priority errors immediately if server plugin isn't explicitly known offline
      if ((entry.level === 'ERROR' || entry.category === 'IFRAME') && this._serverAvailable !== false) {
        queueMicrotask(() => {
          this.flush().catch(() => {});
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
        if (this.pendingUpload.length > 0 && this._serverAvailable !== false) {
          this.flush().catch(() => {});
        }
      }, this.flushIntervalMs);
      if (typeof this._flushTimer?.unref === "function") this._flushTimer.unref();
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
    if (!this._started) return;
    this._started = false;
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
    if (this.con) {
      const origError = this.con.error;
      const origWarn = this.con.warn;

      if (typeof origError === 'function') {
        this.con.error = (...args) => {
          try {
            const { message, stack } = formatArgsToMessage(args, this.privacy);
            this.recordEvent({
              level: 'ERROR',
              category: 'CONSOLE',
              message,
              stack,
            });
          } catch {}
          return origError.apply(this.con, args);
        };
        this._cleanupFns.push(() => {
          this.con.error = origError;
        });
      }

      if (typeof origWarn === 'function') {
        this.con.warn = (...args) => {
          try {
            const { message, stack } = formatArgsToMessage(args, this.privacy);
            this.recordEvent({
              level: 'WARN',
              category: 'CONSOLE',
              message,
              stack,
            });
          } catch {}
          return origWarn.apply(this.con, args);
        };
        this._cleanupFns.push(() => {
          this.con.warn = origWarn;
        });
      }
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
    if (!iframeEl || typeof iframeEl !== 'object') return;
    const { mesid, iframeIndex } = this._resolveIframeFloorInfo(iframeEl);

    // Track nested iframe remount thrashing during active streaming
    if (this.activePhase === 'streaming' && mesid !== null && !this._hookedIframeElements.has(iframeEl)) {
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

    const bindContentWindow = () => {
      let cw = null;
      try {
        cw = iframeEl.contentWindow;
        // Touching cw.addEventListener throws SecurityError if cross-origin
        if (!cw || typeof cw.addEventListener !== 'function') return;
      } catch {
        return;
      }

      if (this._hookedIframeWindows.has(cw)) return;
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
        this._hookedIframeWindows.add(cw);
      } catch {
        // Cross-origin frame blocked listener attachment — ignore safely
      }
    };

    if (!this._hookedIframeElements.has(iframeEl)) {
      this._hookedIframeElements.add(iframeEl);
      if (typeof iframeEl.addEventListener === 'function') {
        iframeEl.addEventListener('load', bindContentWindow);
        this._cleanupFns.push(() => {
          try {
            iframeEl.removeEventListener('load', bindContentWindow);
          } catch {}
        });
      }
    }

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
      let sawAddedNodes = false;
      for (const m of mutations) {
        if (!m.addedNodes || m.addedNodes.length === 0) continue;
        sawAddedNodes = true;
        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          if (String(node.tagName || '').toUpperCase() === 'IFRAME') {
            this.attachIframe(node);
          } else if (typeof node.querySelectorAll === 'function') {
            const nested = node.querySelectorAll('iframe');
            for (const f of nested) this.attachIframe(f);
          }
        }
      }
      if (sawAddedNodes) {
        this.captureDomStats(false);
      }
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
      let lastFrameTs = nowMs(this.perf);
      let framesInWindow = 0;
      let windowStartTs = lastFrameTs;

      const tick = (stamp) => {
        const ts = typeof stamp === 'number' ? stamp : nowMs(this.perf);
        const delta = ts - lastFrameTs;
        lastFrameTs = ts;
        framesInWindow += 1;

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
          this.perfMetrics.fps = Math.min(120, Math.round((framesInWindow * 1000) / elapsedWindow));
          framesInWindow = 0;
          windowStartTs = ts;
        }

        if (this._started) {
          rafId = this.raf(tick);
        }
      };

      rafId = this.raf(tick);
      this._cleanupFns.push(() => {
        if (rafId !== null) this.caf(rafId);
      });
    }
  }

  // ============================================================================
  // SOURCE 5: DOM Stats, Dual-Channel Transport, PC Command Executor & Offline Export
  // ============================================================================
  captureDomStats(emitLog = true) {
    if (!this.doc || typeof this.doc.querySelectorAll !== 'function') {
      return { ...this.perfMetrics };
    }
    const mesNodes = this.doc.querySelectorAll('#chat .mes, .mes');
    const iframes = this.doc.querySelectorAll('#chat iframe, iframe');
    const allNodes = this.doc.querySelectorAll('*');

    this.perfMetrics.domMesCount = mesNodes.length;
    this.perfMetrics.activeIframes = iframes.length;
    this.perfMetrics.totalDomNodes = allNodes.length;

    if (emitLog) {
      this.recordEvent({
        level: 'INFO',
        category: 'PERF',
        code: 'DOM_STATS_SNAPSHOT',
        message: `DOM Snapshot: .mes=${mesNodes.length}, activeIframes=${iframes.length}, totalNodes=${allNodes.length}`,
      });
    }

    return {
      domMesCount: mesNodes.length,
      activeIframes: iframes.length,
      totalDomNodes: allNodes.length,
    };
  }

  /**
   * Builds a complete standalone diagnostic JSON bundle directly in the browser (works offline!).
   */
  exportDiagnosticBundle() {
    this.captureDomStats(false);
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
      return { available: true, ...data };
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
    this._serverAvailable = true;
    return await res.json();
  }

  async uploadDiagnosticArtifact(kind, payload, cmdId = null) {
    const body = { kind, cmdId, payload };
    const results = [];

    // 1. Upload to paired TavernWeave PC Hub over Wi-Fi if connected
    if (this.twHub.connected && this.twHub.hubUrl && this.fetchFn) {
      try {
        const url = `${this.twHub.hubUrl}/oce-hub/artifact?pin=${encodeURIComponent(this.twHub.pin)}`;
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
    if (this._serverAvailable !== false && this.fetchFn) {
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

  /**
   * Pairs pure-frontend OCE (e.g. SillyDroid / Mobile Browser) directly with a TavernWeave PC Receiver Hub
   * on the same Wi-Fi using ONLY a 6-digit numeric PIN (plus optional IP hint fallback).
   */
  async pairWithTwHub({ pin, hostHint = '', port = DEFAULT_TW_HUB_PORT } = {}) {
    const cleanPin = String(pin || '').trim();
    if (!/^\d{6}$/.test(cleanPin)) {
      throw new Error('请输入有效的 6 位纯数字 PIN 码');
    }
    if (!this.fetchFn) {
      throw new Error('当前环境不支持 fetch 网络请求');
    }

    const targetPort = Number(port) || DEFAULT_TW_HUB_PORT;
    const candidates = [];
    const addCandidate = (ip) => {
      const s = String(ip || '').trim().replace(/^https?:\/\//i, '').replace(/:\d+.*$/, '');
      if (s && !candidates.includes(s)) candidates.push(s);
    };

    if (hostHint) addCandidate(hostHint);
    try {
      const remembered = this.win?.localStorage?.getItem?.(TW_LAST_HOST_STORAGE_KEY);
      if (remembered) addCandidate(remembered);
    } catch {}

    const locHost = String(this.win?.location?.hostname || '').trim();
    if (locHost && locHost !== 'localhost' && locHost !== '127.0.0.1') {
      addCandidate(locHost);
      const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(locHost);
      if (m) {
        for (let i = 2; i <= 254; i += 1) addCandidate(`${m[1]}.${i}`);
      }
    }
    addCandidate('127.0.0.1');
    addCandidate('localhost');

    // Common home/router Wi-Fi /24 priority addresses (gateway neighbors where Windows/Mac dev PCs typically lease DHCP)
    for (const prefix of ['192.168.31', '192.168.1', '192.168.0', '192.168.3', '192.168.2', '192.168.50', '10.0.0']) {
      for (const hostNum of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 15, 20, 50, 88, 100, 101, 102, 103, 104, 105, 106, 108, 110, 120, 128, 150, 168, 200]) {
        addCandidate(`${prefix}.${hostNum}`);
      }
    }

    let sawPinMismatch = false;
    const probeOne = async (ip, timeoutMs = 420) => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const base = `http://${ip}:${targetPort}`;
        const res = await this.fetchFn(`${base}/oce-hub/hello?pin=${encodeURIComponent(cleanPin)}`, {
          method: 'GET',
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
        if (res.status === 401) {
          sawPinMismatch = true;
          return null;
        }
        if (!res.ok) return null;
        const data = await res.json();
        if (data?.ok && data?.service === 'tw-oce-hub') {
          return { ip, base, data };
        }
      } catch {
        // Unreachable host
      } finally {
        if (timer) clearTimeout(timer);
      }
      return null;
    };

    const explicitHintIp = hostHint
      ? String(hostHint).trim().replace(/^https?:\/\//i, '').replace(/:\d+.*$/, '')
      : '';

    // Fast priority pass on top 6 candidates first (instant <50ms if localhost, explicit hint, or cached PC IP!)
    const fastBatch = candidates.slice(0, 6);
    for (const fastIp of fastBatch) {
      const hit = await probeOne(fastIp, 650);
      if (hit) {
        return this._finalizeTwHubConnection(hit.ip, targetPort, hit.base, cleanPin);
      }
      if (explicitHintIp && fastIp === explicitHintIp && sawPinMismatch) {
        this.twHub.connected = false;
        this.twHub.lastError = '6 位 PIN 码不匹配，请核对电脑终端显示的 6 位数字。';
        throw new Error(this.twHub.lastError);
      }
    }

    // Parallel wave scan across remaining LAN candidates (batch size 28)
    const rest = candidates.slice(6);
    const BATCH = 28;
    for (let offset = 0; offset < rest.length; offset += BATCH) {
      const slice = rest.slice(offset, offset + BATCH);
      const results = await Promise.all(slice.map((ip) => probeOne(ip, 380)));
      const hit = results.find(Boolean);
      if (hit) {
        return this._finalizeTwHubConnection(hit.ip, targetPort, hit.base, cleanPin);
      }
    }

    this.twHub.connected = false;
    this.twHub.lastError = '未在当前局域网扫到匹配该 6 位 PIN 码的电脑接收台（请确认手机与电脑连同一 Wi-Fi，或展开下方填入电脑局域网 IP）。';
    throw new Error(this.twHub.lastError);
  }

  async _finalizeTwHubConnection(ip, port, hubUrl, pin) {
    this.twHub = {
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
    await this.flush();
    return { ok: true, ...this.twHub };
  }

  disconnectTwHub() {
    this.twHub.connected = false;
    this.twHub.hubUrl = '';
    this.twHub.pin = '';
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

    const thermalSnap = await sampleThermalAndPowerState(this.win, this.doc);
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
    if (this.twHub.connected && this.twHub.hubUrl) {
      try {
        const hubRes = await this.fetchFn(`${this.twHub.hubUrl}/oce-hub/ingest?pin=${encodeURIComponent(this.twHub.pin)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-OCE-Pin': this.twHub.pin },
          body: JSON.stringify(payload),
        });
        if (hubRes.ok) {
          this.twHub.lastSyncAt = new Date().toISOString();
          const hubJson = await hubRes.json();
          if (Array.isArray(hubJson.commands) && hubJson.commands.length > 0) {
            for (const cmd of hubJson.commands) {
              await this.executeRemoteCommand(cmd);
            }
          }
          if (this._serverAvailable === false) {
            return hubJson;
          }
        } else if (hubRes.status === 401) {
          this.twHub.connected = false;
          this.twHub.lastError = 'PIN 码已失效或电脑端已重启，请重新输入新 PIN 码配对。';
        }
      } catch (err) {
        this.twHub.lastError = err.message;
      }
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
          await this.executeRemoteCommand(cmd);
        }
        // Immediately sync command results back to the server so PC SSE sees them right away
        if (this.pendingUpload.length > 0) {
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

/**
 * Renders the HUD [📡 远程日志 / 导出诊断] Offline Fallback & LAN Pairing Modal UI.
 */
export async function renderDiagnosticsModal(agent, options = {}) {
  const doc = options.documentObj || agent?.doc || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('DOM document is required to render diagnostics modal');
  }

  const existing = typeof doc.getElementById === 'function' ? doc.getElementById('st-stage-telemetry-modal') : null;
  if (existing && typeof existing.remove === 'function') {
    existing.remove();
  }

  const overlay = doc.createElement('div');
  overlay.id = 'st-stage-telemetry-modal';
  overlay.style.cssText =
    'position:fixed;top:0;left:0;width:100vw;height:100vh;width:100dvw;height:100dvh;z-index:99999;background:rgba(5,8,14,0.78);display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:12px 10px;box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#e6edf3;';

  const card = doc.createElement('div');
  card.style.cssText =
    'width:min(760px,100%);margin:auto 0;box-sizing:border-box;background:#131822;border:1px solid #28354a;border-radius:12px;padding:14px 16px;box-shadow:0 20px 50px rgba(0,0,0,0.65);display:flex;flex-direction:column;gap:12px;font-size:13px;';

  const pluginStatus = await agent.probeServerPlugin();
  let lanState = pluginStatus;
  let pairStatusMsg = '';
  let abRunning = false;

  let rememberedHost = '';
  try {
    rememberedHost = agent?.win?.localStorage?.getItem?.(TW_LAST_HOST_STORAGE_KEY) || '';
  } catch {}

  function renderModalContent() {
    const bundle = agent.exportDiagnosticBundle();
    const hints = bundle.bottleneckHints || [];
    const recentLogs = (bundle.logs || []).slice(-60);
    const tw = agent.getTwHubStatus ? agent.getTwHubStatus() : { connected: false };
    const ab = agent.lastAbReport;

    const cloudNoticeHtml = `
      <div style="padding:9px 12px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.42);border-radius:8px;color:#fde68a;font-size:12px;line-height:1.5;">
        <strong>${CLOUD_TAVERN_LAN_NOTICE}</strong>
      </div>
    `;

    const twPinCardHtml = `
      <div style="padding:12px;background:#152234;border:1px solid #2e4b73;border-radius:8px;display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">
          <div>
            <strong style="color:#7dd3fc;">🔢 同 Wi-Fi 6 位 PIN 码直连电脑 TavernWeave (推荐 · 手机免装后端插件)</strong>
            <div style="color:#94a3b8;font-size:12px;margin-top:2px;">在电脑运行 TW 的 <code>oce-lan-bridge.mjs serve</code> 获取 6 位数字 PIN 码，填入下方即可把实机截图、日志与性能发热对比直传电脑。</div>
          </div>
          <span style="padding:2px 9px;border-radius:999px;font-size:11.5px;background:${tw.connected ? 'rgba(34,197,94,0.18)' : 'rgba(148,163,184,0.15)'};color:${tw.connected ? '#86efac' : '#cbd5e1'};border:1px solid ${tw.connected ? 'rgba(34,197,94,0.45)' : 'rgba(148,163,184,0.3)'};">
            ${tw.connected ? `🟢 已配对 PC (${tw.hostIp}:${tw.port})` : '⚪ 未连接 PC 接收台'}
          </span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
          <input id="st-oce-pin-input" type="text" inputmode="numeric" maxlength="6" placeholder="输入 6 位数字 PIN 码" value="${tw.pin || ''}"
            style="width:165px;padding:6px 10px;border-radius:6px;border:1px solid #3b5578;background:#0b1220;color:#f8fafc;font-family:monospace;font-size:14px;letter-spacing:2px;" />
          <input id="st-oce-host-hint" type="text" placeholder="可选: 电脑 IP (同网自动扫不到时填)" value="${tw.hostIp || rememberedHost}"
            style="flex:1 1 190px;padding:6px 10px;border-radius:6px;border:1px solid #2b3c54;background:#0b1220;color:#cbd5e1;font-size:12px;" />
          ${
            tw.connected
              ? `<button data-act="tw-disconnect" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #ef4444;background:rgba(239,68,68,0.16);color:#fca5a5;font-weight:600;">⏹ 断开配对</button>`
              : `<button data-act="tw-pair" style="cursor:pointer;padding:6px 14px;border-radius:6px;border:1px solid #38bdf8;background:rgba(56,189,248,0.20);color:#bae6fd;font-weight:700;">🔗 PIN 码配对</button>`
          }
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding-top:2px;">
          <button data-act="capture-screen" style="cursor:pointer;padding:6px 11px;border-radius:6px;border:1px solid #60a5fa;background:rgba(59,130,246,0.16);color:#bfdbfe;font-weight:600;">📸 抓拍当前实机画面${tw.connected ? '并回传 PC' : ''}</button>
          <button data-act="run-ab" ${abRunning ? 'disabled' : ''} style="cursor:pointer;padding:6px 11px;border-radius:6px;border:1px solid #34d399;background:rgba(16,185,129,0.16);color:#a7f3d0;font-weight:600;">
            ${abRunning ? '⏳ 正在自动采样对比中 (~4秒)...' : `🔥 一键对比 OCE 开启前后性能与发热${tw.connected ? ' (直传 PC)' : ''}`}
          </button>
        </div>
        ${pairStatusMsg ? `<div style="font-size:12px;color:#93c5fd;">${pairStatusMsg}</div>` : ''}
        ${
          ab
            ? `<div style="padding:8px 10px;background:#0a101b;border:1px solid #263850;border-radius:6px;font-size:12px;color:#cbd5e1;">
                <strong style="color:#6ee7b7;">✅ 最新实机 A/B 对比结果：</strong>
                总 DOM <code>${ab.nativeOff.totalDomNodes} → ${ab.oceOn.totalDomNodes} (${ab.deltas.domNodesDeltaPct ?? 0}%)</code> ｜
                存活 Iframe <code>${ab.nativeOff.liveIframes} → ${ab.oceOn.liveIframes}</code> ｜
                平均帧率 <code>${ab.nativeOff.avgFps} → ${ab.oceOn.avgFps} FPS</code> ｜
                发热负载指数 <code>${ab.nativeOff.thermalLoadScore} → ${ab.oceOn.thermalLoadScore} (${ab.deltas.thermalLoadDeltaPct ?? 0}%)</code> ｜
                机身热状态 <code>${ab.oceOn.thermalStatusEnd}</code>
              </div>`
            : ''
        }
      </div>
    `;

    const lanSectionHtml = lanState.available
      ? `
        <div style="padding:12px;background:#182130;border:1px solid #2d3f59;border-radius:8px;">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;">
            <div>
              <strong style="color:#38bdf8;">📶 局域网 Wi-Fi 远程调试服务 (Server Plugin 已就绪)</strong>
              <div style="color:#8b9bb4;font-size:12px;margin-top:2px;">无需修改 ST listen/whitelist 配置，同一 Wi-Fi 下的电脑浏览器或 AGY 终端可直连读取实时日志。</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <button data-act="toggle-lan" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid ${lanState.lanEnabled ? '#ef4444' : '#22c55e'};background:${lanState.lanEnabled ? 'rgba(239,68,68,0.16)' : 'rgba(34,197,94,0.16)'};color:${lanState.lanEnabled ? '#fca5a5' : '#86efac'};font-weight:700;">
                ${lanState.lanEnabled ? '⏹️ 关闭局域网远程调试' : '🚀 开启局域网 Wi-Fi 远程调试'}
              </button>
              <button data-act="rotate-token" style="cursor:pointer;padding:6px 10px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#cbd5e1;font-size:12px;">🔄 换配对码</button>
            </div>
          </div>
          ${
            lanState.lanEnabled
              ? `<div style="margin-top:10px;padding:10px;background:#0b0f17;border:1px solid #253347;border-radius:6px;font-family:monospace;font-size:12px;">
                  <div style="color:#86efac;margin-bottom:4px;">✅ 已在 0.0.0.0:${lanState.port} 开启 (6 位数字 PIN 配对码: <strong style="font-size:14px;letter-spacing:1.5px;">${lanState.token}</strong>) · 电脑运行 <code>node oce-lan-bridge.mjs connect --pin ${lanState.token}</code> 或打开：</div>
                  ${(lanState.lanUrls || []).map((u) => `<div style="margin:3px 0;"><a href="${u}" target="_blank" rel="noreferrer" style="color:#38bdf8;text-decoration:underline;">${u}</a></div>`).join('')}
                  <div style="margin-top:6px;color:#94a3b8;">终端/AGY 直连拉取 JSON: <code>curl "${(lanState.apiBundleUrls && lanState.apiBundleUrls[0]) || ''}"</code></div>
                </div>`
              : ''
          }
        </div>
      `
      : `
        <div style="padding:10px 12px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.35);border-radius:8px;color:#fcd34d;font-size:12px;">
          <strong>📦 当前为纯前端离线诊断模式</strong>（未检测到后端 <code>plugins/st-stage-host</code> 或 <code>enableServerPlugins: false</code>）。
          本地环形日志缓冲、自动瓶颈分析与一键导出脱敏 JSON 诊断包均<strong>完全可用</strong>！
        </div>
      `;

    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #253044;padding-bottom:10px;">
        <div style="font-weight:700;font-size:15px;">📡 酒馆超频引擎 (OCE) × TavernWeave 同网联调 &amp; 性能发热诊断</div>
        <button data-act="close" style="cursor:pointer;background:transparent;border:1px solid #334155;color:#cbd5e1;border-radius:6px;padding:4px 10px;">✕ 关闭</button>
      </div>

      ${cloudNoticeHtml}
      ${twPinCardHtml}
      ${lanSectionHtml}

      <div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;padding:8px 12px;background:#181f2c;border-radius:8px;font-size:12px;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" data-act="toggle-redact" ${agent.privacy.redactChatText ? 'checked' : ''} />
          <span>默认脱敏 RP 聊天正文 (仅保留长度与标签骨架 <code>&lt;tag&gt;...&lt;/tag&gt;</code>)</span>
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;color:#fbbf24;">
          <input type="checkbox" data-act="toggle-raw" ${agent.privacy.includeRawSnippets ? 'checked' : ''} />
          <span>深度正则排障: 附带截断原始片段 (API Key 仍强制擦除)</span>
        </label>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px;font-family:monospace;font-size:12px;">
        <div style="background:#0e131c;padding:8px 10px;border-radius:6px;border:1px solid #222d3f;">FPS: <strong>${bundle.perfMetrics.fps ?? '--'}</strong></div>
        <div style="background:#0e131c;padding:8px 10px;border-radius:6px;border:1px solid #222d3f;">.mes 楼层: <strong>${bundle.perfMetrics.domMesCount}</strong></div>
        <div style="background:#0e131c;padding:8px 10px;border-radius:6px;border:1px solid #222d3f;">活跃 Iframe: <strong>${bundle.perfMetrics.activeIframes}</strong></div>
        <div style="background:#0e131c;padding:8px 10px;border-radius:6px;border:1px solid #222d3f;">LongTasks: <strong>${bundle.perfMetrics.longTaskCount}</strong></div>
        <div style="background:#0e131c;padding:8px 10px;border-radius:6px;border:1px solid #222d3f;">缓冲日志: <strong>${bundle.logs.length}</strong></div>
      </div>

      ${
        hints.length > 0
          ? `<div style="display:flex;flex-direction:column;gap:6px;">
              ${hints
                .map(
                  (h) => `<div style="padding:7px 10px;background:#1a2130;border-left:3px solid ${h.severity === 'critical' ? '#ef4444' : '#f59e0b'};border-radius:5px;font-size:12px;">
                    <strong>[${h.severity.toUpperCase()}] ${h.title}</strong> — ${h.detail}
                  </div>`
                )
                .join('')}
            </div>`
          : ''
      }

      <div style="max-height:210px;overflow-y:auto;background:#080b10;border:1px solid #222d3f;border-radius:6px;padding:8px;font-family:monospace;font-size:11px;">
        ${
          recentLogs.length
            ? recentLogs
                .map(
                  (l) =>
                    `<div style="padding:2px 0;border-bottom:1px solid rgba(255,255,255,0.04);color:${l.level === 'ERROR' ? '#f87171' : l.level === 'WARN' ? '#fbbf24' : '#cbd5e1'};">[${l.level}/${l.category}]${l.mesid != null ? `[#${l.mesid}]` : ''} ${String(l.message).replace(/</g, '&lt;')}</div>`
                )
                .join('')
            : '<div style="color:#64748b;">暂无异常或性能告警记录。</div>'
        }
      </div>

      <div style="display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;padding-top:4px;">
        <button data-act="copy-ai" style="cursor:pointer;padding:7px 13px;border-radius:6px;border:1px solid #38bdf8;background:rgba(56,189,248,0.15);color:#7dd3fc;font-weight:600;">📋 复制 AI 排障摘要</button>
        <button data-act="download-json" style="cursor:pointer;padding:7px 13px;border-radius:6px;border:1px solid #22c55e;background:rgba(34,197,94,0.16);color:#86efac;font-weight:700;">📥 下载脱敏诊断包 (.json)</button>
      </div>
    `;
  }

  renderModalContent();

  card.addEventListener('click', async (ev) => {
    const target = ev.target?.closest ? ev.target.closest('[data-act]') : ev.target;
    const act = target?.getAttribute?.('data-act') || target?.dataset?.act;
    if (!act) return;

    if (act === 'close') {
      overlay.remove();
      return;
    }
    if (act === 'tw-pair') {
      const pinEl = card.querySelector('#st-oce-pin-input');
      const hostEl = card.querySelector('#st-oce-host-hint');
      const pinVal = pinEl?.value?.trim() || '';
      const hostVal = hostEl?.value?.trim() || '';
      pairStatusMsg = '🔍 正在同一 Wi-Fi 网段探测匹配 PIN 码的电脑接收台...';
      renderModalContent();
      try {
        const paired = await agent.pairWithTwHub({ pin: pinVal, hostHint: hostVal });
        pairStatusMsg = `✅ 配对成功！已连接电脑接收台 ${paired.hubUrl}`;
      } catch (err) {
        pairStatusMsg = `❌ ${err.message}`;
      }
      renderModalContent();
      return;
    }
    if (act === 'tw-disconnect') {
      agent.disconnectTwHub();
      pairStatusMsg = '已断开与电脑接收台的配对。';
      renderModalContent();
      return;
    }
    if (act === 'capture-screen') {
      pairStatusMsg = '📸 正在抓拍当前实机视口画面...';
      renderModalContent();
      const shot = await agent.captureAndSendScreenshot();
      pairStatusMsg = shot.ok
        ? `✅ 已抓拍实机画面 (${shot.width}×${shot.height})${agent.twHub?.connected ? ' 并已实时传回电脑！' : '（配对电脑后可自动回传 PNG）'}`
        : `❌ 截图失败: ${shot.error || '未知原因'}`;
      renderModalContent();
      return;
    }
    if (act === 'run-ab') {
      abRunning = true;
      pairStatusMsg = '🔥 正在自动执行「OCE 开启 vs 原版酒馆」滑动采样与发热负载对比...';
      renderModalContent();
      try {
        await agent.runAndSendAbComparison({ phaseDurationMs: 1400 });
        pairStatusMsg = `✅ 开启前后性能与发热 A/B 对比完成${agent.twHub?.connected ? '（完整报告与前后对比截图已传回电脑！）' : '！'}`;
      } catch (err) {
        pairStatusMsg = `❌ A/B 测速失败: ${err.message}`;
      } finally {
        abRunning = false;
      }
      renderModalContent();
      return;
    }
    if (act === 'download-json') {
      agent.downloadDiagnosticBundle();
      return;
    }
    if (act === 'copy-ai') {
      const summary = formatAiTroubleshootingSummary(agent.exportDiagnosticBundle());
      if (agent.win?.navigator?.clipboard?.writeText) {
        await agent.win.navigator.clipboard.writeText(summary);
      }
      return;
    }
    if (act === 'toggle-lan') {
      await agent.flush();
      const updated = await agent.toggleLanServer({ enabled: !lanState.lanEnabled });
      lanState = { available: true, ...updated };
      renderModalContent();
      return;
    }
    if (act === 'rotate-token') {
      const updated = await agent.toggleLanServer({ enabled: Boolean(lanState.lanEnabled), rotateToken: true });
      lanState = { available: true, ...updated };
      renderModalContent();
    }
  });

  card.addEventListener('change', (ev) => {
    const act = ev.target?.getAttribute?.('data-act') || ev.target?.dataset?.act;
    if (act === 'toggle-redact') {
      agent.setPrivacyOptions({ redactChatText: Boolean(ev.target.checked) });
      renderModalContent();
    } else if (act === 'toggle-raw') {
      agent.setPrivacyOptions({ includeRawSnippets: Boolean(ev.target.checked) });
      renderModalContent();
    }
  });

  overlay.appendChild(card);
  const mountTarget = options.container || doc.body || doc.documentElement;
  if (mountTarget && typeof mountTarget.appendChild === 'function') {
    mountTarget.appendChild(overlay);
  }
  return overlay;
}
