/**
 * @file src/stage/hud-layer.js
 * Layer-2 Persistent Stage HUD (`#st-stage-hud`):
 * - Real-time performance telemetry pill (`DOM .mes`, `Virtual Pool`, `Skipped Reflows`, `FPS`)
 * - Layout mode switch (`标准宽屏` / `沉浸剧场` / `GAL 底部对话框` + GAL backlog toggle)
 * - Active Tail Window `K` (`1..6`) selector & Ambient Stage FX toggle
 * - `[⚙️ 原生配置抽屉]` toggle button
 * - 1-click `切回原版 / 舞台模式` toggle + global `Alt+S` hotkey
 */

export const LAYOUT_MODES = Object.freeze([
  { id: 'standard', label: '标准宽屏' },
  { id: 'theater', label: '沉浸剧场' },
  { id: 'gal', label: 'GAL 底部对话框' },
]);

/**
 * Creates the Layer-2 `#st-stage-hud` controller.
 *
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} options.stageBus
 * @param {() => boolean} options.isStageEnabled
 * @param {(next?: boolean) => boolean} options.onToggleStageMode
 * @param {() => string} options.getLayoutMode
 * @param {(mode: string) => void} options.onSelectLayoutMode
 * @param {() => boolean} options.onToggleDrawer
 * @param {() => number} options.getTailSize
 * @param {(k: number) => void} options.onChangeTailSize
 * @param {() => boolean} options.isAmbientAnimated
 * @param {(active: boolean) => void} options.onToggleAmbient
 * @param {() => { domMesCount: number, virtualPoolSize: number, virtualTotalCount: number, skippedReflows: number, coalescedChunks: number, fps: number, ambient: boolean, drawerOpen: boolean }} options.getTelemetrySnapshot
 */
export function createHudLayer({
  bridge,
  stageBus,
  isStageEnabled,
  onToggleStageMode,
  getLayoutMode,
  onSelectLayoutMode,
  onToggleDrawer,
  getTailSize,
  onChangeTailSize,
  isAmbientAnimated,
  onToggleAmbient,
  isThemeCompat,
  onToggleThemeCompat,
  getPerfBadgeLabel,
  onOpenPerfSettings,
  isKeepNativeTopBar,
  onOpenDiagnostics,
  getTelemetrySnapshot,
}) {
  let rootEl = null;
  let telemetryEls = null;
  let layoutSelectEl = null;
  let tailSelectEl = null;
  let perfBtnEl = null;
  let themeBtnEl = null;
  let drawerBtnEl = null;
  let diagBtnEl = null;
  let ambientBtnEl = null;
  let galBacklogBtnEl = null;
  let toggleModeBtnEl = null;
  let collapseBtnEl = null;

  let collapsed = false;
  let galBacklogOpen = false;
  let pollTimer = null;
  let keydownBound = false;
  const busUnsubs = [];

  function mount() {
    const doc = bridge.getDocument();
    if (!doc || !doc.body) return null;
    if (rootEl && rootEl.isConnected) return rootEl;

    const existing = doc.getElementById('st-stage-hud');
    if (existing) existing.remove();

    rootEl = doc.createElement('aside');
    rootEl.id = 'st-stage-hud';
    rootEl.className = 'st-stage-hud';
    rootEl.setAttribute('aria-label', 'ST-Overclocking Engine 酒馆超频引擎控制台');

    // 1. Telemetry Pill Group
    const telemetryBar = doc.createElement('div');
    telemetryBar.className = 'st-hud-telemetry';

    const makeMetric = (label, initialValue) => {
      const item = doc.createElement('span');
      item.className = 'st-hud-metric';
      const k = doc.createElement('span');
      k.className = 'st-hud-metric-k';
      k.textContent = label;
      const v = doc.createElement('strong');
      v.className = 'st-hud-metric-v';
      v.textContent = initialValue;
      item.appendChild(k);
      item.appendChild(v);
      telemetryBar.appendChild(item);
      return v;
    };

    telemetryEls = {
      bar: telemetryBar,
      domMes: makeMetric('DOM .mes', '0'),
      virtualPool: makeMetric('Virtual Pool', '0/0'),
      skippedReflows: makeMetric('Skipped Reflows', '0'),
      fps: makeMetric('FPS', 'IDLE'),
    };

    // 2. Controls Group
    const controlsBar = doc.createElement('div');
    controlsBar.className = 'st-hud-controls';

    // Layout mode selector (`标准宽屏` / `沉浸剧场` / `GAL 底部对话框`)
    layoutSelectEl = doc.createElement('select');
    layoutSelectEl.className = 'st-hud-select';
    layoutSelectEl.title = '切换舞台视口布局';
    for (const mode of LAYOUT_MODES) {
      const opt = doc.createElement('option');
      opt.value = mode.id;
      opt.textContent = mode.label;
      layoutSelectEl.appendChild(opt);
    }
    layoutSelectEl.addEventListener('change', () => {
      const nextMode = layoutSelectEl.value;
      if (nextMode !== 'gal' && galBacklogOpen) {
        setGalBacklogOpen(false);
      }
      onSelectLayoutMode?.(nextMode);
      syncUi();
    });

    // GAL backlog quick toggle (visible in GAL mode)
    galBacklogBtnEl = doc.createElement('button');
    galBacklogBtnEl.type = 'button';
    galBacklogBtnEl.className = 'st-hud-btn st-hud-btn-backlog';
    galBacklogBtnEl.textContent = '📜 历史回看';
    galBacklogBtnEl.hidden = true;
    galBacklogBtnEl.addEventListener('click', () => {
      setGalBacklogOpen(!galBacklogOpen);
    });

    // Tail window size K = 1..6 selector
    tailSelectEl = doc.createElement('select');
    tailSelectEl.className = 'st-hud-select st-hud-select-compact';
    tailSelectEl.title = '活跃交互尾窗楼层数 K (保留在原生 #chat 中的最新楼层数)';
    for (let k = 1; k <= 6; k += 1) {
      const opt = doc.createElement('option');
      opt.value = String(k);
      opt.textContent = `尾窗 K=${k}`;
      tailSelectEl.appendChild(opt);
    }
    tailSelectEl.addEventListener('change', () => {
      onChangeTailSize?.(Number(tailSelectEl.value));
      syncUi();
    });

    // Ambient Canvas 60fps / 0% Idle GPU toggle
    ambientBtnEl = doc.createElement('button');
    ambientBtnEl.type = 'button';
    ambientBtnEl.className = 'st-hud-btn';
    ambientBtnEl.title = '切换底层 Canvas 动态粒子/零功耗静态合成';
    ambientBtnEl.addEventListener('click', () => {
      onToggleAmbient?.(!isAmbientAnimated());
      syncUi();
    });

    // Hardware Chip & Performance Tier Settings Modal trigger
    perfBtnEl = doc.createElement('button');
    perfBtnEl.type = 'button';
    perfBtnEl.className = 'st-hud-btn st-hud-btn-perf';
    perfBtnEl.title = '打开设备芯片自动定档与帧率/开销细调面板';
    perfBtnEl.textContent = '⚡ 均衡60Hz';
    perfBtnEl.addEventListener('click', () => {
      onOpenPerfSettings?.();
      syncUi();
    });

    // 1-Click SillyTavern Theme & Beautification Compatibility toggle
    themeBtnEl = doc.createElement('button');
    themeBtnEl.type = 'button';
    themeBtnEl.className = 'st-hud-btn st-hud-btn-theme';
    themeBtnEl.title = '兼容酒馆主题美化（保留 #bg 背景图、第三方 CSS 皮肤与 --SmartTheme 配色）';
    themeBtnEl.textContent = '🎨 美化兼容';
    themeBtnEl.addEventListener('click', () => {
      onToggleThemeCompat?.();
      syncUi();
    });

    // LAN Wi-Fi Diagnostics & Sanitized Bug Bundle Modal button
    diagBtnEl = doc.createElement('button');
    diagBtnEl.type = 'button';
    diagBtnEl.className = 'st-hud-btn st-hud-btn-diag';
    diagBtnEl.textContent = '📡 远程日志';
    diagBtnEl.title = '开启同一 Wi-Fi 局域网 PC 实时排障台 / 一键导出脱敏诊断包';
    diagBtnEl.addEventListener('click', () => {
      onOpenDiagnostics?.();
    });

    // Native ST Settings Drawer toggle
    drawerBtnEl = doc.createElement('button');
    drawerBtnEl.type = 'button';
    drawerBtnEl.className = 'st-hud-btn st-hud-btn-drawer';
    drawerBtnEl.textContent = '⚙️ 原生配置抽屉';
    drawerBtnEl.addEventListener('click', () => {
      onToggleDrawer?.();
      syncUi();
    });

    // Collapse / Expand HUD pill button
    collapseBtnEl = doc.createElement('button');
    collapseBtnEl.type = 'button';
    collapseBtnEl.className = 'st-hud-btn st-hud-btn-icon';
    collapseBtnEl.title = '折叠/展开遥测面板';
    collapseBtnEl.textContent = '▾';
    collapseBtnEl.addEventListener('click', () => {
      collapsed = !collapsed;
      syncUi();
    });

    // 1-Click Stage Mode / Native Mode switch (`Alt+S`)
    toggleModeBtnEl = doc.createElement('button');
    toggleModeBtnEl.type = 'button';
    toggleModeBtnEl.className = 'st-hud-btn st-hud-btn-primary';
    toggleModeBtnEl.title = '快捷键: Alt+S';
    toggleModeBtnEl.addEventListener('click', () => {
      onToggleStageMode?.();
      syncUi();
    });

    controlsBar.appendChild(layoutSelectEl);
    controlsBar.appendChild(galBacklogBtnEl);
    controlsBar.appendChild(tailSelectEl);
    controlsBar.appendChild(perfBtnEl);
    controlsBar.appendChild(themeBtnEl);
    controlsBar.appendChild(ambientBtnEl);
    controlsBar.appendChild(diagBtnEl);
    controlsBar.appendChild(drawerBtnEl);

    rootEl.appendChild(telemetryBar);
    rootEl.appendChild(controlsBar);
    rootEl.appendChild(toggleModeBtnEl);
    rootEl.appendChild(collapseBtnEl);

    doc.body.appendChild(rootEl);

    bindHotkeysAndEvents();
    startTelemetryTicker();
    syncUi();
    return rootEl;
  }

  function setGalBacklogOpen(next) {
    galBacklogOpen = Boolean(next);
    const doc = bridge.getDocument();
    if (doc?.body) {
      doc.body.classList.toggle('st-gal-backlog-open', galBacklogOpen);
    }
    if (galBacklogBtnEl) {
      galBacklogBtnEl.classList.toggle('is-active', galBacklogOpen);
      galBacklogBtnEl.textContent = galBacklogOpen ? '📜 收起回看' : '📜 历史回看';
    }
  }

  function onGlobalKeyDown(ev) {
    // `Alt+S` toggles Stage Mode <-> Native SillyTavern Mode
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.code === 'KeyS' || ev.key?.toLowerCase() === 's')) {
      ev.preventDefault();
      onToggleStageMode?.();
      syncUi();
    }
  }

  function bindHotkeysAndEvents() {
    const win = bridge.getWindow();
    if (!keydownBound && win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', onGlobalKeyDown);
      keydownBound = true;
    }

    if (stageBus?.on && busUnsubs.length === 0) {
      const refresh = () => syncTelemetryOnly();
      busUnsubs.push(
        stageBus.on('stream:delta', refresh),
        stageBus.on('stream:final', refresh),
        stageBus.on('tail:boundary', refresh),
        stageBus.on('virtual:rendered', refresh),
        stageBus.on('drawer:change', () => syncUi()),
        stageBus.on('stage:ambient', () => syncUi()),
        stageBus.on('perf:updated', () => syncUi()),
      );
    }
  }

  function startTelemetryTicker() {
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => {
      if (isStageEnabled()) {
        syncTelemetryOnly();
      }
    }, 1000);
    // Prevent Node test runner event loop from hanging on telemetry timer
    if (typeof pollTimer?.unref === 'function') {
      pollTimer.unref();
    }
  }

  function stopTelemetryTicker() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function syncTelemetryOnly() {
    if (!telemetryEls || typeof getTelemetrySnapshot !== 'function') return;
    const snap = getTelemetrySnapshot();
    const setIfChanged = (node, val) => { if (node && node.textContent !== val) node.textContent = val; };
    setIfChanged(telemetryEls.domMes, String(snap.domMesCount ?? 0));
    setIfChanged(telemetryEls.virtualPool, `${snap.virtualPoolSize ?? 0}/${snap.virtualTotalCount ?? 0}`);
    setIfChanged(telemetryEls.skippedReflows, String(snap.skippedReflows ?? 0));
    setIfChanged(telemetryEls.fps, snap.ambient ? `${snap.fps || 60}` : 'IDLE·0%');
  }

  function syncUi() {
    if (!rootEl) return;
    const active = Boolean(isStageEnabled());
    const layout = getLayoutMode?.() || 'standard';
    const tailK = getTailSize?.() || 2;
    const ambient = Boolean(isAmbientAnimated?.());
    const snap = typeof getTelemetrySnapshot === 'function' ? getTelemetrySnapshot() : {};

    rootEl.classList.toggle('is-stage-off', !active);
    rootEl.classList.toggle('is-collapsed', collapsed);

    if (layoutSelectEl) layoutSelectEl.value = layout;
    if (tailSelectEl) tailSelectEl.value = String(tailK);

    if (galBacklogBtnEl) {
      galBacklogBtnEl.hidden = !(active && layout === 'gal');
    }

    if (perfBtnEl) {
      const badge = typeof getPerfBadgeLabel === 'function' ? getPerfBadgeLabel() : '';
      perfBtnEl.textContent = badge || '⚡ 性能挡位';
    }

    if (themeBtnEl) {
      const themeOn = Boolean(isThemeCompat?.());
      themeBtnEl.classList.toggle('is-active', themeOn);
      themeBtnEl.textContent = themeOn ? '🎨 美化已兼容' : '🎨 美化兼容';
    }

    if (ambientBtnEl) {
      ambientBtnEl.textContent = ambient ? '✨ 动态舞台' : '🌙 静态0功耗';
      ambientBtnEl.classList.toggle('is-active', ambient);
    }

    if (drawerBtnEl) {
      const keepTop = Boolean(isKeepNativeTopBar?.());
      drawerBtnEl.hidden = keepTop;
      drawerBtnEl.classList.toggle('is-active', Boolean(snap.drawerOpen));
    }

    if (collapseBtnEl) {
      collapseBtnEl.hidden = !active;
      collapseBtnEl.textContent = collapsed ? '▸' : '▾';
    }

    if (toggleModeBtnEl) {
      toggleModeBtnEl.textContent = active ? '切回原版 (Alt+S)' : '🎭 开启舞台模式 (Alt+S)';
    }

    syncTelemetryOnly();
  }

  function destroy() {
    stopTelemetryTicker();
    while (busUnsubs.length > 0) {
      const off = busUnsubs.pop();
      try {
        off();
      } catch {
        // Ignore
      }
    }
    const win = bridge.getWindow();
    if (keydownBound && win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('keydown', onGlobalKeyDown);
      keydownBound = false;
    }
    setGalBacklogOpen(false);
    if (rootEl?.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    telemetryEls = null;
  }

  return {
    mount,
    syncUi,
    syncTelemetryOnly,
    setGalBacklogOpen,
    destroy,
    getElement: () => rootEl,
  };
}
