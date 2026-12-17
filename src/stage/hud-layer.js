/**
 * @file src/stage/hud-layer.js
 * ST-Overclocking Engine — collapsible controls below the native toolbar.
 * Users can hide the capsule and reach settings through the extension drawer.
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
  getPillPosition,
  onMovePill,
  onHidePill,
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
      domMes: makeMetric('已加载', '0/0'),
      frozenMes: makeMetric('缓冲', '0'),
      skippedReflows: makeMetric('延后渲染', '0'),
    };

    // 2. Expandable Advanced Controls Group
    const controlsBar = doc.createElement('div');
    controlsBar.className = 'st-hud-controls';

    layoutSelectEl = doc.createElement('select');
    layoutSelectEl.className = 'st-hud-select';
    layoutSelectEl.title = '切换酒馆布局';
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
    galBacklogBtnEl.textContent = '历史回看';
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
    perfBtnEl.textContent = '性能设置';
    perfBtnEl.addEventListener('click', () => {
      onOpenPerfSettings?.();
      syncUi();
    });

    themeBtnEl = doc.createElement('button');
    themeBtnEl.type = 'button';
    themeBtnEl.className = 'st-hud-btn st-hud-btn-theme';
    themeBtnEl.title = '酒馆主题与背景美化兼容';
    themeBtnEl.textContent = '原生主题';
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
    diagBtnEl.textContent = 'TW 互联';
    diagBtnEl.title = '配对电脑或导出本机诊断包';
    diagBtnEl.addEventListener('click', () => {
      onOpenDiagnostics?.();
    });

    drawerBtnEl = doc.createElement('button');
    drawerBtnEl.type = 'button';
    drawerBtnEl.className = 'st-hud-btn st-hud-btn-drawer';
    drawerBtnEl.textContent = '工具抽屉';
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
    quickGearBtnEl.setAttribute('aria-label', '打开超频设置');
    quickGearBtnEl.innerHTML = '<i class="fa-solid fa-sliders" aria-hidden="true"></i>';
    quickGearBtnEl.addEventListener('click', () => {
      onOpenPerfSettings?.();
    });

    collapseBtnEl = doc.createElement('button');
    collapseBtnEl.type = 'button';
    collapseBtnEl.className = 'st-hud-btn st-hud-btn-icon';
    collapseBtnEl.title = '展开/收起实时监控详情';
    collapseBtnEl.setAttribute('aria-label', '监控详情');
    collapseBtnEl.addEventListener('click', () => {
      collapsed = !collapsed;
      syncUi();
    });

    const grip = doc.createElement('button');
    grip.type = 'button';
    grip.className = 'st-hud-btn st-hud-grip';
    grip.title = '拖动快捷开关，也可用方向键移动';
    grip.setAttribute('aria-label', grip.title);
    grip.innerHTML = '<i class="fa-solid fa-grip-vertical" aria-hidden="true"></i>';
    const hide = doc.createElement('button');
    hide.type = 'button';
    hide.className = 'st-hud-btn st-hud-hide';
    hide.title = '隐藏快捷开关，可在扩展设置中恢复';
    hide.setAttribute('aria-label', hide.title);
    hide.textContent = '×';
    hide.addEventListener('click', () => onHidePill?.());
    rootEl.appendChild(grip);
    rootEl.appendChild(telemetryBar);
    rootEl.appendChild(controlsBar);
    rootEl.appendChild(toggleModeBtnEl);
    rootEl.appendChild(quickGearBtnEl);
    rootEl.appendChild(collapseBtnEl);
    rootEl.appendChild(hide);

    doc.body.appendChild(rootEl);

    bindHotkeysAndEvents();
    bindPosition(grip);
    startTelemetryTicker();
    syncUi();
    return rootEl;
  }

  function bindPosition(grip) {
    const win = bridge.getWindow();
    const bar = rootEl;
    let drag = null;
    let point = getPillPosition?.();
    let suppressClick = false;

    function fit() {
      if (!point || bar.hidden) return;
      const rect = bar.getBoundingClientRect();
      const vw = win.visualViewport?.width || win.innerWidth;
      const vh = win.visualViewport?.height || win.innerHeight;
      const left = (win.visualViewport?.offsetLeft || 0) + point.x * Math.max(0, vw - rect.width);
      const top = (win.visualViewport?.offsetTop || 0) + point.y * Math.max(0, vh - rect.height);
      bar.style.right = 'auto';
      bar.style.left = 'clamp(calc(4px + env(safe-area-inset-left, 0px)), ' + left + 'px, calc(100vw - ' + (rect.width + 4) + 'px - env(safe-area-inset-right, 0px)))';
      bar.style.top = 'clamp(calc(4px + env(safe-area-inset-top, 0px)), ' + top + 'px, calc(100dvh - ' + (rect.height + 4) + 'px - env(safe-area-inset-bottom, 0px)))';
    }
    function move(x, y) {
      const rect = bar.getBoundingClientRect();
      const view = win.visualViewport;
      const ratio = (a, b) => Math.min(1, Math.max(0, a / Math.max(1, b)));
      point = {
        x: ratio(x - (view?.offsetLeft || 0), (view?.width || win.innerWidth) - rect.width),
        y: ratio(y - (view?.offsetTop || 0), (view?.height || win.innerHeight) - rect.height),
      };
      fit();
    }
    bar.addEventListener('pointerdown', ev => {
      if (ev.isPrimary === false || ev.button !== 0 || ev.target.closest('select,input,.st-hud-controls')) return;
      suppressClick = false;
      const rect = bar.getBoundingClientRect();
      drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, left: rect.left, top: rect.top, start: point };
      // Keep an ordinary tap on its original button.
      ev.target.closest('button')?.setPointerCapture?.(ev.pointerId);
      if (!ev.target.closest('button')) bar.setPointerCapture?.(ev.pointerId);
    });
    bar.addEventListener('pointermove', ev => {
      if (drag?.id !== ev.pointerId) return;
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (!suppressClick && Math.hypot(dx, dy) < 5) return;
      suppressClick = true;
      bar.classList.add('is-dragging');
      move(drag.left + dx, drag.top + dy);
    });
    function finish(ev) {
      if (drag?.id !== ev.pointerId) return;
      if (suppressClick && ev.type === 'pointerup') onMovePill?.(point);
      else if (suppressClick) {
        point = drag.start;
        if (point) fit();
        else for (const k of ['top', 'right', 'left']) bar.style.removeProperty(k);
      }
      drag = null;
      bar.classList.remove('is-dragging');
    }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) bar.addEventListener(type, finish);
    bar.addEventListener('click', ev => {
      if (!suppressClick || !ev.detail) return;
      suppressClick = false;
      ev.stopImmediatePropagation();
      ev.preventDefault();
    }, true);
    grip.addEventListener('keydown', ev => {
      const step = { ArrowLeft:[-12,0], ArrowRight:[12,0], ArrowUp:[0,-12], ArrowDown:[0,12] }[ev.key];
      if (!step) return;
      ev.preventDefault();
      const rect = bar.getBoundingClientRect();
      move(rect.left + step[0], rect.top + step[1]);
      onMovePill?.(point);
    });
    const observer = win?.ResizeObserver && new win.ResizeObserver(fit);
    observer?.observe(bar);
    win?.addEventListener?.('resize', fit);
    win?.visualViewport?.addEventListener('resize', fit);
    busUnsubs.push(() => {
      observer?.disconnect();
      win?.removeEventListener?.('resize', fit);
      win?.visualViewport?.removeEventListener('resize', fit);
    });
    fit();
  }

  function setGalBacklogOpen(next) {
    galBacklogOpen = Boolean(next);
    const doc = bridge.getDocument();
    if (doc?.body) {
      (doc.documentElement?.classList ?? doc.body.classList).toggle('st-gal-backlog-open', galBacklogOpen);
    }
    if (galBacklogBtnEl) {
      galBacklogBtnEl.classList.toggle('is-active', galBacklogOpen);
      galBacklogBtnEl.textContent = galBacklogOpen ? '收起回看' : '历史回看';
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
    if (!telemetryEls || collapsed || rootEl?.hidden || !isStageEnabled() || typeof getTelemetrySnapshot !== 'function') return;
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
    const snap = pillVisible && !collapsed && typeof getTelemetrySnapshot === 'function' ? getTelemetrySnapshot() : {};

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
      perfBtnEl.textContent = badge?.replace(/^\S+\s/, '') || '性能设置';
    }

    if (themeBtnEl) {
      const themeOn = Boolean(isThemeCompat?.());
      themeBtnEl.classList.toggle('is-active', themeOn);
      themeBtnEl.textContent = themeOn ? '原生主题' : '舞台深色';
    }

    if (ambientBtnEl) {
      ambientBtnEl.hidden = layout === 'native';
      ambientBtnEl.textContent = ambient ? '动态画布' : '静态画布';
      ambientBtnEl.classList.toggle('is-active', ambient);
    }

    if (drawerBtnEl) {
      const keepTop = layout === 'native' || Boolean(isKeepNativeTopBar?.());
      drawerBtnEl.hidden = keepTop;
      drawerBtnEl.classList.toggle('is-active', Boolean(snap.drawerOpen));
    }

    if (collapseBtnEl) {
      collapseBtnEl.hidden = !active;
      collapseBtnEl.setAttribute('aria-expanded', String(!collapsed));
      collapseBtnEl.innerHTML = '<i class="fa-solid fa-chevron-' + (collapsed ? 'down' : 'up') + '" aria-hidden="true"></i>';
    }

    if (toggleModeBtnEl) {
      toggleModeBtnEl.classList.toggle('is-active', active);
      toggleModeBtnEl.setAttribute('aria-pressed', String(active));
      toggleModeBtnEl.setAttribute('aria-label', active ? '关闭超频' : '开启超频');
      toggleModeBtnEl.textContent = active ? 'OCE 开启' : 'OCE 关闭';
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
