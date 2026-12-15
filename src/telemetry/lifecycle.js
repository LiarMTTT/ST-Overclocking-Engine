// An on-demand, bounded scan of already-mounted chat iframes. No source text leaves this module.
const MAX_FRAMES = 32;
const MAX_SOURCE = 65536;
const MAX_DURATION_MS = 5000;
const SHORT_PERIOD_MS = 100;
const BUSY_TASK_MS = 50;

function visibleSource(frame, doc) {
  let source = '';
  try {
    const scripts = doc?.querySelectorAll?.('script') || [];
    for (const script of scripts) {
      if (source.length >= MAX_SOURCE) break;
      const type = String(script.getAttribute?.('type') || '').trim().toLowerCase();
      if (type && type !== 'module' && !/^(text|application)\/(java|ecma)script\b/.test(type)) continue;
      const body = String(script.textContent || '');
      if (body) source += '\n' + body.slice(0, MAX_SOURCE - source.length - 1);
    }
    if (!source && !doc) {
      const srcdoc = frame.getAttribute?.('srcdoc');
      if (typeof srcdoc === 'string') {
        for (const match of srcdoc.slice(0, MAX_SOURCE).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
          if (source.length >= MAX_SOURCE) break;
          source += `\n${match[1].slice(0, MAX_SOURCE - source.length)}`;
        }
      }
    }
  } catch {
    return '';
  }
  return source;
}

// Keep executable template substitutions, skip comments and quoted text. This
// deliberately recognizes call sites, not evaluated expressions or aliases.
function scriptTokens(source) {
  const chars = source.split('');
  const templates = [];
  let braces = 0;
  let quote = '';
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i], next = chars[i + 1];
    if (quote) {
      chars[i] = ' ';
      if (c === '\\') {
        if (next) chars[++i] = ' ';
      } else if (c === quote) quote = '';
      else if (quote === '`' && c === '$' && next === '{') {
        templates.push(braces);
        quote = '';
      }
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      chars[i] = ' ';
    } else if (c === '/' && (next === '/' || next === '*')) {
      const end = source.indexOf(next === '/' ? '\n' : '*/', i + 2);
      const limit = end < 0 ? chars.length : end + (next === '/' ? 1 : 2);
      chars.fill(' ', i, limit);
      i = limit - 1;
    } else if (c === '{') braces++;
    else if (c === '}' && --braces === templates.at(-1)) {
      templates.pop();
      quote = '`';
    }
  }
  return chars.join('').match(/[\w$]+(?:\.\d+)?|=>|\S/g) || [];
}

function staticSignals(source) {
  const tokens = scriptTokens(source);
  const stack = [];
  const functions = new Map();
  const loops = { setTimeout: new Set(), requestAnimationFrame: new Set() };
  let intervals = 0, minPeriodMs = null, hasCleanup = false;
  let parenStart = -1;
  const binding = index => tokens[index - 1] === '=' ? tokens[index - 2] : null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], prev = tokens[i - 1];
    if (t === '(' || t === '{' || t === '[') {
      const frame = { start: i };
      if (t === '{') {
        if (prev === '=>') frame.name = binding(tokens[i - 2] === ')' ? parenStart : i - 2);
        else if (prev === ')' && tokens[parenStart - 2] === 'function') frame.name = tokens[parenStart - 1];
        else if (prev === ')' && tokens[parenStart - 1] === 'function') frame.name = binding(parenStart - 1);
        if (frame.name) functions.set(frame.name, (functions.get(frame.name) || 0) + 1);
      }
      if (t === '(') {
        if (prev === 'setInterval') { intervals++; frame.periodic = true; }
        if (prev === 'setTimeout' || prev === 'requestAnimationFrame') {
          const name = tokens[i + 1];
          const inlineArrow = tokens[i - 2] === '=>' && binding(tokens[i - 3] === ')' ? parenStart : i - 3);
          if (functions.get(name) || (inlineArrow && inlineArrow === name)) {
            loops[prev].add(name);
            frame.periodic = prev === 'setTimeout';
          }
        }
        if (['clearInterval','clearTimeout','cancelAnimationFrame'].includes(prev)) hasCleanup = true;
      }
      stack.push(frame);
    } else if (t === ')' || t === '}' || t === ']') {
      const frame = stack.pop();
      if (frame?.name) functions.set(frame.name, functions.get(frame.name) - 1);
      if (t === ')') parenStart = frame?.start ?? -1;
    } else if (t === ',' && stack.at(-1)?.periodic) {
      stack.at(-1).periodic = false;
      const literal = tokens[i + 1];
      if (!/^\d{1,10}(?:\.\d+)?$/.test(literal) || ![')', ','].includes(tokens[i + 2])) continue;
      const period = Number(literal);
      minPeriodMs = minPeriodMs === null ? period : Math.min(minPeriodMs, period);
    }
  }
  return { intervals, rafLoops: loops.requestAnimationFrame.size, timeouts: loops.setTimeout.size, minPeriodMs, hasCleanup };
}

function stateOf(chatEl, mes, frame) {
  if (frame?.isConnected === false || mes?.isConnected === false || (chatEl?.contains && !chatEl.contains(frame))) {
    return 'detached';
  }
  return mes?.classList?.contains?.('st-oce-frozen') ? 'frozen' : 'active';
}

function observeFrame(win, row, getState) {
  const restorers = [];
  const intervalHandles = new Set();
  const rafHandles = new Set();
  const timeoutHandles = new Set();
  const rafCallbacks = new Map();
  let active = true;
  let dynamic = false;
  let offscreenWork = false;

  // Some browsers expose the long frame but omit its scripts. A child's own
  // longtask observer still distinguishes self from ancestor/sibling work.
  try {
    const PO = win.PerformanceObserver;
    if (PO?.supportedEntryTypes?.includes('longtask')) {
      const collect = entries => {
        for (const task of entries) {
          if (task.name !== 'self' || !Number.isFinite(task.duration)) continue;
          row.maxTaskMs = Math.max(row.maxTaskMs ?? 0, task.duration);
          if (getState() === 'frozen') offscreenWork = true;
        }
      };
      const observer = new PO(list => collect(list.getEntries()));
      observer.observe({ type: 'longtask' });
      restorers.push(() => {
        try { collect(observer.takeRecords()); } finally { observer.disconnect(); }
      });
      dynamic = true;
    }
  } catch { /* This browser may support only the registration counters. */ }

  const hooks = {
    setInterval(original) {
      return function (...args) {
        const id = Reflect.apply(original, this, args);
        if (active) {
          row.intervals += 1;
          const period = typeof args[1] === 'number' || typeof args[1] === 'string' ? Number(args[1]) : NaN;
          if (Number.isFinite(period) && period >= 0) {
            row.minPeriodMs = row.minPeriodMs === null ? period : Math.min(row.minPeriodMs, period);
          }
          intervalHandles.add(id);
          if (getState() === 'frozen') offscreenWork = true;
        }
        return id;
      };
    },
    setTimeout(original) {
      return function (...args) {
        const id = Reflect.apply(original, this, args);
        if (active) {
          row.timeouts += 1;
          timeoutHandles.add(id);
          if (getState() === 'frozen') offscreenWork = true;
        }
        return id;
      };
    },
    clearTimeout(original) {
      return function (...args) {
        const result = Reflect.apply(original, this, args);
        if (active && (timeoutHandles.delete(args[0]) || intervalHandles.delete(args[0]))) row.cleanup = 'observed';
        return result;
      };
    },
    requestAnimationFrame(original) {
      return function (...args) {
        const id = Reflect.apply(original, this, args);
        if (active) {
          if (typeof args[0] === 'function') {
            const prior = rafCallbacks.get(args[0]) || 0;
            rafCallbacks.set(args[0], prior + 1);
            if (prior === 1) row.rafLoops += 1;
          }
          rafHandles.add(id);
          if (getState() === 'frozen') offscreenWork = true;
        }
        return id;
      };
    },
    clearInterval(original) {
      return function (...args) {
        const result = Reflect.apply(original, this, args);
        if (active && (intervalHandles.delete(args[0]) || timeoutHandles.delete(args[0]))) {
          row.cleanup = 'observed';
        }
        return result;
      };
    },
    cancelAnimationFrame(original) {
      return function (...args) {
        const result = Reflect.apply(original, this, args);
        if (active && rafHandles.delete(args[0])) {
          row.cleanup = 'observed';
        }
        return result;
      };
    },
  };

  for (const [name, makeWrapper] of Object.entries(hooks)) {
    try {
      const original = win[name];
      const descriptor = Object.getOwnPropertyDescriptor(win, name);
      if (typeof original !== 'function' || (descriptor && !descriptor.configurable)) continue;
      const wrapper = makeWrapper(original);
      Object.defineProperty(win, name, {
        configurable: true,
        enumerable: descriptor?.enumerable ?? true,
        writable: true,
        value: wrapper,
      });
      restorers.push(() => {
        if (win[name] !== wrapper) return;
        if (descriptor) Object.defineProperty(win, name, descriptor);
        else delete win[name];
      });
      dynamic = true;
    } catch {
      // Cross-origin or locked Window APIs are simply unavailable.
    }
  }

  return {
    observed: dynamic,
    markOffscreen: () => { offscreenWork = true; },
    hasOffscreenWork: () => offscreenWork,
    stop() {
      active = false;
      for (let i = restorers.length - 1; i >= 0; i -= 1) {
        try { restorers[i](); } catch { /* leave inert only if host forbids restoration */ }
      }
      if (intervalHandles.size) row.cleanup = 'pending';
      intervalHandles.clear();
      rafHandles.clear();
      timeoutHandles.clear();
      rafCallbacks.clear();
    },
  };
}

function observeLoaf(topWin, frameRows) {
  let observer;
  const collect = (entries) => {
    for (const entry of Array.from(entries).slice(0, 100)) {
      for (const script of Array.from(entry.scripts || []).slice(0, 50)) {
        let item;
        try { item = frameRows.get(script.window); } catch { continue; }
        if (!item || !/^Window\.(?:setInterval|setTimeout|requestAnimationFrame)$/.test(String(script.invoker || ''))) continue;
        const ms = Number(script.duration);
        if (!Number.isFinite(ms) || ms < 0) continue;
        item.row.calls += 1;
        item.row.maxTaskMs = item.row.maxTaskMs === null ? ms : Math.max(item.row.maxTaskMs, ms);
        if (item.getState() === 'frozen') item.monitor.markOffscreen();
      }
    }
  };
  try {
    const PO = topWin?.PerformanceObserver;
    if (typeof PO !== 'function' || !frameRows.size) return null;
    observer = new PO((list) => collect(list.getEntries()));
    observer.observe({ type: 'long-animation-frame', buffered: false });
    return () => {
      try { collect(observer.takeRecords?.() || []); } catch { /* ignore */ }
      try { observer.disconnect(); } catch { /* ignore */ }
    };
  } catch {
    try { observer?.disconnect(); } catch { /* ignore */ }
    return null;
  }
}

function abortError() {
  const error = new Error('Lifecycle scan cancelled');
  error.name = 'AbortError';
  return error;
}

export async function scanLifecycle({ chatEl, durationMs = 3000, signal } = {}) {
  if (signal?.aborted) throw abortError();
  const duration = Math.min(MAX_DURATION_MS, Math.max(0, Math.floor(Number(durationMs) || 0)));
  const sampledAt = new Date().toISOString();
  const rows = [];
  const observed = [];
  const frameRows = new Map();
  const monitorByRow = new Map();
  const floors = Array.from(chatEl?.children || []).filter((el) => el?.classList?.contains?.('mes'));
  for (let floorIndex = 0; floorIndex < floors.length && rows.length < MAX_FRAMES; floorIndex += 1) {
    const mes = floors[floorIndex];
    const rawFloor = Number(mes.getAttribute?.('mesid'));
    const floor = Number.isSafeInteger(rawFloor) && rawFloor >= 0 ? rawFloor : floorIndex;
    const frames = Array.from(mes.querySelectorAll?.('iframe') || []);
    for (let frameIndex = 0; frameIndex < frames.length && rows.length < MAX_FRAMES; frameIndex += 1) {
      const frame = frames[frameIndex];
      let win = null;
      let doc = null;
      try {
        win = frame.contentWindow;
        doc = frame.contentDocument;
        if (win && doc && win.document !== doc) doc = null;
      } catch { /* cross origin */ }
      const source = visibleSource(frame, doc);
      const staticInfo = source.trim() ? staticSignals(source) : null;
      const row = {
        floor, frame: frameIndex, access: source ? 'static' : 'unavailable',
        state: stateOf(chatEl, mes, frame),
        declared: staticInfo,
        intervals: 0, rafLoops: 0, timeouts: 0, minPeriodMs: null,
        calls: 0, maxTaskMs: null, cleanup: 'unknown', flags: ['limited'],
      };
      rows.push(row);
      if (win && doc && row.state !== 'detached') {
        const getState = () => stateOf(chatEl, mes, frame);
        const monitor = observeFrame(win, row, getState);
        if (monitor.observed) row.access = 'observed';
        observed.push({ monitor, row, mes, frame });
        frameRows.set(win, { row, monitor, getState });
        monitorByRow.set(row, monitor);
      }
    }
  }

  const stopLoaf = observeLoaf(chatEl?.ownerDocument?.defaultView, frameRows);
  if (stopLoaf) for (const item of observed) item.row.access = 'observed';

  let timer;
  let onAbort;
  try {
    if (duration > 0 && observed.length) {
      await new Promise((resolve, reject) => {
        timer = setTimeout(resolve, duration);
        onAbort = () => { clearTimeout(timer); reject(abortError()); };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener?.('abort', onAbort);
    stopLoaf?.();
    for (const item of observed) {
      item.monitor.stop();
      item.row.state = stateOf(chatEl, item.mes, item.frame);
    }
  }

  for (const row of rows) {
    if (row.declared?.minPeriodMs != null && row.declared.minPeriodMs <= SHORT_PERIOD_MS) row.flags.push('declared-short');
    if (row.declared && (row.declared.intervals || row.declared.rafLoops || row.declared.timeouts)
      && !row.declared.hasCleanup && row.cleanup !== 'observed') {
      row.flags.push('no-cleanup-seen');
    }
    if (row.access === 'observed') {
      if (row.minPeriodMs !== null && row.minPeriodMs <= SHORT_PERIOD_MS) row.flags.push('short-period');
      if (row.maxTaskMs !== null && row.maxTaskMs >= BUSY_TASK_MS) row.flags.push('busy-callback');
      if (monitorByRow.get(row)?.hasOffscreenWork()) row.flags.push('offscreen-work');
      if (row.intervals + row.rafLoops >= 2) row.flags.push('multiple-loops');
    }
  }
  return {
    schemaVersion: 1, sampledAt, durationMs: duration,
    totals: {
      frames: rows.length,
      observed: rows.filter((row) => row.access === 'observed').length,
      unavailable: rows.filter((row) => row.access === 'unavailable').length,
      flagged: rows.filter((row) => row.flags.some((flag) => flag !== 'limited')).length,
    },
    rows,
  };
}
