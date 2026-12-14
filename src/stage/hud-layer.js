/**
 * @file src/stage/hud-layer.js
 * ST-Overclocking Engine v0.5.0 — Non-Intrusive Quick Overclock Switch Capsule (`#st-stage-hud`):
 * - Positioned BELOW SillyTavern's native `#top-settings-holder` (`top: calc(var(--topBarBlockSize, 48px) + 6px)`),
 *   with `z-index: 9500`, so it is NEVER covered by the top bar and NEVER blocks the 9 core ST tabs.
 * - Defaults to ultra-compact mini-pill mode (`[⚡ 超频 ON] [⚙] [▸]`) so chat bubbles keep 100% full screen ratio.
 * - Can also be completely hidden from Settings if the user prefers toggling strictly inside `📦 扩展`.
 */

export const LAYOUT_MODES = Object.freeze([
  { id: 'native', label: '🏠 原生酒馆 UI (默认满屏)' },
  { id: 'standard', label: '🖥️ 宽屏舞台视口' },
  { id: 'theater', label: '🎬 沉浸剧场' },
  { id: 'gal', label: '🎮 GAL 底部对话框' },
]);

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
  isHudPillVisible,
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
  let quickGearBtnEl = null;
  let toggleModeBtnEl = null;
  let collapseBtnEl = null;

  // Default to compact mini-pill so chat bubbles & screen-to-body ratio are 100% unobstructed!
  let collapsed = true;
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
    rootEl.className = 'st-stage-hud is-collapsed';
    rootEl.setAttribute('aria-label', 'ST-Overclocking Engine 酒馆超频引擎快捷开关');

    // 1. Expandable Telemetry Pill Group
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
      domMes: makeMetric('视口挂载', '0/0'),
      frozenMes: makeMetric('冻结缓冲', '0'),
      skippedReflows: makeMetric('省重排', '0'),
    };

    // 2. Expandable Advanced Controls Group
    const controlsBar = doc.createElement('div');
    controlsBar.className = 'st-hud-controls';

    layoutSelectEl = doc.createElement('select');
    layoutSelectEl.className = 'st-hud-select';
    layoutSelectEl.title = '切换界面布局（默认 100% 保持原版酒馆 UI）';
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

    galBacklogBtnEl = doc.createElement('button');
    galBacklogBtnEl.type = 'button';
    galBacklogBtnEl.className = 'st-hud-btn st-hud-btn-backlog';
    galBacklogBtnEl.textContent = '📜 历史回看';
    galBacklogBtnEl.hidden = true;
    galBacklogBtnEl.addEventListener('click', () => {
      setGalBacklogOpen(!galBacklogOpen);
    });

    tailSelectEl = doc.createElement('select');
    tailSelectEl.className = 'st-hud-select st-hud-select-compact';
    tailSelectEl.title = '屏幕视口活跃渲染楼层数';
    for (const k of [2, 3, 4, 5, 6, 8, 10, 12, 16, 20]) {
      const opt = doc.createElement('option');
      opt.value = String(k);
      opt.textContent = `视口 ${k} 层`;
      tailSelectEl.appendChild(opt);
    }
    tailSelectEl.addEventListener('change', () => {
      onChangeTailSize?.(Number(tailSelectEl.value));
      syncUi();
    });

    perfBtnEl = doc.createElement('button');
    perfBtnEl.type = 'button';
    perfBtnEl.className = 'st-hud-btn st-hud-btn-perf';
    perfBtnEl.title = '打开芯片自动定档与帧率/窗口细调面板';
    perfBtnEl.textContent = '⚡ 性能挡位';
    perfBtnEl.addEventListener('click', () => {
      onOpenPerfSettings?.();
      syncUi();
    });

    themeBtnEl = doc.createElement('button');
    themeBtnEl.type = 'button';
    themeBtnEl.className = 'st-hud-btn st-hud-btn-theme';
    themeBtnEl.title = '酒馆主题与背景美化兼容';
    themeBtnEl.textContent = '🎨 原生美化';
    themeBtnEl.addEventListener('click', () => {
      onToggleThemeCompat?.();
      syncUi();
    });

    ambientBtnEl = doc.createElement('button');
    ambientBtnEl.type = 'button';
    ambientBtnEl.className = 'st-hud-btn';
    ambientBtnEl.title = '底层动态粒子开关（仅宽屏/剧场模式使用）';
    ambientBtnEl.hidden = true;
    ambientBtnEl.addEventListener('click', () => {
      onToggleAmbient?.(!isAmbientAnimated());
      syncUi();
    });

    diagBtnEl = doc.createElement('button');
    diagBtnEl.type = 'button';
    diagBtnEl.className = 'st-hud-btn st-hud-btn-diag';
    diagBtnEl.textContent = '📡 日志';
    diagBtnEl.title = '开启同 Wi-Fi 局域网实时排障台 / 导出脱敏诊断包';
    diagBtnEl.addEventListener('click', () => {
      onOpenDiagnostics?.();
    });

    drawerBtnEl = doc.createElement('button');
    drawerBtnEl.type = 'button';
    drawerBtnEl.className = 'st-hud-btn st-hud-btn-drawer';
    drawerBtnEl.textContent = '⚙️ 抽屉';
    drawerBtnEl.hidden = true;
    drawerBtnEl.addEventListener('click', () => {
      onToggleDrawer?.();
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

    // 3. Always-Visible Mini Capsule Core: `[⚡ 超频 ON / ⚪ 原版]` + `[⚙]` + `[▸]`
    toggleModeBtnEl = doc.createElement('button');
    toggleModeBtnEl.type = 'button';
    toggleModeBtnEl.className = 'st-hud-btn st-hud-btn-primary';
    toggleModeBtnEl.title = '一键切换：超频引擎 <-> 原版酒馆 (快捷键 Alt+S)';
    toggleModeBtnEl.addEventListener('click', () => {
      onToggleStageMode?.();
      syncUi();
    });

    quickGearBtnEl = doc.createElement('button');
    quickGearBtnEl.type = 'button';
    quickGearBtnEl.className = 'st-hud-btn st-hud-btn-icon st-hud-btn-gear';
    quickGearBtnEl.title = '打开酒馆超频引擎设置面板';
    quickGearBtnEl.textContent = '⚙';
    quickGearBtnEl.addEventListener('click', () => {
      onOpenPerfSettings?.();
    });

    collapseBtnEl = doc.createElement('button');
    collapseBtnEl.type = 'button';
    collapseBtnEl.className = 'st-hud-btn st-hud-btn-icon';
    collapseBtnEl.title = '展开/收起实时监控详情';
    collapseBtnEl.textContent = '▸';
    collapseBtnEl.addEventListener('click', () => {
      collapsed = !collapsed;
      syncUi();
    });

    rootEl.appendChild(telemetryBar);
    rootEl.appendChild(controlsBar);
    rootEl.appendChild(toggleModeBtnEl);
    rootEl.appendChild(quickGearBtnEl);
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
    setIfChanged(telemetryEls.domMes, `${snap.domMesCount ?? 0}/${snap.virtualTotalCount ?? 0}`);
    setIfChanged(telemetryEls.frozenMes, String(snap.frozenMesCount ?? 0));
    setIfChanged(telemetryEls.skippedReflows, String(snap.skippedReflows ?? 0));
  }

  function syncUi() {
    if (!rootEl) return;
    const active = Boolean(isStageEnabled());
    const layout = getLayoutMode?.() || 'native';
    const tailK = getTailSize?.() || 6;
    const ambient = Boolean(isAmbientAnimated?.());
    const pillVisible = typeof isHudPillVisible === 'function' ? Boolean(isHudPillVisible()) : true;
    const snap = typeof getTelemetrySnapshot === 'function' ? getTelemetrySnapshot() : {};

    rootEl.hidden = !pillVisible;
    rootEl.classList.toggle('is-stage-off', !active);
    rootEl.classList.toggle('is-collapsed', collapsed);

    if (layoutSelectEl) layoutSelectEl.value = layout;
    if (tailSelectEl) {
      const kStr = String(tailK);
      const optList = Array.from(tailSelectEl.options || tailSelectEl.children || []);
      if (!optList.some((o) => o.value === kStr)) {
        const dynOpt = bridge.getDocument().createElement('option');
        dynOpt.value = kStr;
        dynOpt.textContent = `视口 ${kStr} 层`;
        tailSelectEl.appendChild(dynOpt);
      }
      tailSelectEl.value = kStr;
    }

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
      themeBtnEl.textContent = themeOn ? '🎨 原生美化' : '🎨 舞台深色';
    }

    if (ambientBtnEl) {
      ambientBtnEl.hidden = layout === 'native';
      ambientBtnEl.textContent = ambient ? '✨ 动态画布' : '🌙 静态画布';
      ambientBtnEl.classList.toggle('is-active', ambient);
    }

    if (drawerBtnEl) {
      const keepTop = layout === 'native' || Boolean(isKeepNativeTopBar?.());
      drawerBtnEl.hidden = keepTop;
      drawerBtnEl.classList.toggle('is-active', Boolean(snap.drawerOpen));
    }

    if (collapseBtnEl) {
      collapseBtnEl.hidden = !active;
      collapseBtnEl.textContent = collapsed ? '▸' : '▾';
    }

    if (toggleModeBtnEl) {
      toggleModeBtnEl.classList.toggle('is-active', active);
      if (collapsed) {
        toggleModeBtnEl.textContent = active ? '⚡ 超频 ON' : '⚪ 原版酒馆';
      } else {
        toggleModeBtnEl.textContent = active ? '🟢 超频运行中 (点此切回原版)' : '⚪ 已关 · 点此启动超频';
      }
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
    setCollapsed: (next) => { collapsed = Boolean(next); syncUi(); },
    destroy,
    getElement: () => rootEl,
  };
}
