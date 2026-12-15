/**
 * @file src/stage/settings-panel.js
 * Dual-entry Plugin Settings Panel for ST-Overclocking Engine (酒馆超频引擎):
 * 1. Native SillyTavern Extensions Panel (`#extensions_settings` `.inline-drawer`)
 * 2. On-demand Floating Modal (`openModal()` from Stage HUD `⚡ 性能/美化` button)
 */

import { CHIP_CATALOG, PERFORMANCE_TIERS } from '../core/hardware-profiler.js';

const TIER_ORDER = ['ultra', 'high', 'mobile', 'eco', 'potato'];
const TIER_NAMES = { ultra: '高刷', high: '均衡', mobile: '移动', eco: '省电', potato: '轻量', custom: '自定义' };

export function createSettingsPanel({
  bridge,
  stageBus,
  getState,
  onToggleStageMode,
  onToggleHudPill,
  onOpenDiagnostics,
  onSelectChipModel,
  onRedetectHardware,
  onSelectTier,
  onUpdatePerfConfig,
  onUpdateThemeCompat,
}) {
  let inlineRootEl = null;
  let modalOverlayEl = null;
  let inlineBindings = null;
  let modalBindings = null;
  let retryTimer = null;
  let dialogViews;
  let previousFocus;
  const busUnsubs = [];

  function buildFormInstance(doc, isModal = false) {
    const wrap = doc.createElement('div');
    wrap.className = isModal ? 'st-sp-form is-modal' : 'st-sp-form is-inline';

    // --- Section 0: Master Overclocking Engine <-> Native SillyTavern Switch ---
    const masterSec = doc.createElement('section');
    masterSec.className = 'st-sp-section st-sp-master-card';

    const masterRow = doc.createElement('div');
    masterRow.className = 'st-sp-sec-header';

    const masterInfo = doc.createElement('div');
    masterInfo.className = 'st-sp-master-info';
    const masterTitle = doc.createElement('strong');
    masterTitle.className = 'st-sp-sec-title';
    masterTitle.textContent = '视口加速';
    const masterStats = doc.createElement('div');
    masterStats.className = 'st-sp-hw-line-sub';
    masterInfo.appendChild(masterTitle);
    masterInfo.appendChild(masterStats);

    const masterToggleBtn = doc.createElement('button');
    masterToggleBtn.type = 'button';
    masterToggleBtn.className = 'st-sp-btn st-sp-master-btn';
    masterToggleBtn.setAttribute('role', 'switch');
    masterToggleBtn.setAttribute('aria-label', '视口加速');
    masterToggleBtn.addEventListener('click', () => {
      onToggleStageMode?.();
      syncAll();
    });

    masterRow.appendChild(masterInfo);
    masterRow.appendChild(masterToggleBtn);
    masterSec.appendChild(masterRow);

    const hudPillCbLabel = doc.createElement('label');
    hudPillCbLabel.className = 'st-sp-check-row';
    const hudPillCb = doc.createElement('input');
    hudPillCb.type = 'checkbox';
    hudPillCb.className = 'st-sp-checkbox';
    hudPillCb.addEventListener('change', () => {
      onToggleHudPill?.(Boolean(hudPillCb.checked));
      syncAll();
    });
    const hudPillTxt = doc.createElement('div');
    hudPillTxt.className = 'st-sp-check-text';
    const hudPillMain = doc.createElement('span');
    hudPillMain.className = 'st-sp-check-title';
    hudPillMain.textContent = '显示聊天快捷开关';
    const hudPillSub = doc.createElement('span');
    hudPillSub.className = 'st-sp-check-hint';
    hudPillSub.textContent = '隐藏后可从酒馆扩展设置重新打开。';
    hudPillTxt.appendChild(hudPillMain);
    hudPillTxt.appendChild(hudPillSub);
    hudPillCbLabel.appendChild(hudPillCb);
    hudPillCbLabel.appendChild(hudPillTxt);
    if (!isModal) {
      const shortcuts = doc.createElement('div');
      shortcuts.className = 'oce-actions';
      for (const [tab, label] of [['lifecycle', '前端体检'], ['tw', 'TW 互联']]) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'st-sp-btn';
        button.textContent = label;
        button.addEventListener('click', () => openModal(tab, button));
        shortcuts.appendChild(button);
      }
      masterSec.appendChild(shortcuts);
    }

    // --- Section 1: Hardware Chip Auto-Profiler ---
    const hwCard = doc.createElement('section');
    hwCard.className = 'st-sp-section st-sp-hw-card';

    const hwHeader = doc.createElement('div');
    hwHeader.className = 'st-sp-sec-header';

    const hwTitle = doc.createElement('strong');
    hwTitle.className = 'st-sp-sec-title';
    hwTitle.textContent = '当前设备';

    const redetectBtn = doc.createElement('button');
    redetectBtn.type = 'button';
    redetectBtn.className = 'st-sp-btn st-sp-btn-sm';
    redetectBtn.textContent = '重新识别';
    redetectBtn.addEventListener('click', () => {
      onRedetectHardware?.();
      syncAll();
    });

    hwHeader.appendChild(hwTitle);
    hwHeader.appendChild(redetectBtn);

    const hwSummary = doc.createElement('div');
    hwSummary.className = 'st-sp-hw-summary';

    const hwChipLine = doc.createElement('div');
    hwChipLine.className = 'st-sp-hw-line-main';

    const hwReasonLine = doc.createElement('div');
    hwReasonLine.className = 'st-sp-hw-line-sub';

    hwSummary.appendChild(hwChipLine);
    hwSummary.appendChild(hwReasonLine);

    const chipRow = doc.createElement('label');
    chipRow.className = 'st-sp-field-row';
    const chipLabel = doc.createElement('span');
    chipLabel.className = 'st-sp-field-label';
    chipLabel.textContent = '芯片选择';

    const chipSelect = doc.createElement('select');
    chipSelect.className = 'st-sp-select';
    let currentGroup = '';
    let optGroupEl = null;
    for (const item of CHIP_CATALOG) {
      if (item.id === 'auto') {
        const opt = doc.createElement('option');
        opt.value = item.id;
        opt.textContent = '自动识别';
        chipSelect.appendChild(opt);
        continue;
      }
      if (item.group !== currentGroup) {
        currentGroup = item.group;
        optGroupEl = doc.createElement('optgroup');
        optGroupEl.setAttribute('label', currentGroup);
        chipSelect.appendChild(optGroupEl);
      }
      const opt = doc.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      (optGroupEl || chipSelect).appendChild(opt);
    }
    chipSelect.addEventListener('change', () => {
      onSelectChipModel?.(chipSelect.value);
      syncAll();
    });

    chipRow.appendChild(chipLabel);
    chipRow.appendChild(chipSelect);

    hwCard.appendChild(hwHeader);
    hwCard.appendChild(hwSummary);
    hwCard.appendChild(chipRow);

    // --- Section 2: 5 Performance Budget Tiers ---
    const tierSec = doc.createElement('section');
    tierSec.className = 'st-sp-section';

    const tierHeader = doc.createElement('div');
    tierHeader.className = 'st-sp-sec-header';
    const tierTitle = doc.createElement('strong');
    tierTitle.className = 'st-sp-sec-title';
    tierTitle.textContent = '性能档位';
    const activeTierBadge = doc.createElement('span');
    activeTierBadge.className = 'st-sp-badge';
    tierHeader.appendChild(tierTitle);
    tierHeader.appendChild(activeTierBadge);

    const tierGrid = doc.createElement('div');
    tierGrid.className = 'st-sp-tier-grid';
    const tierButtons = new Map();

    for (const tid of TIER_ORDER) {
      const def = PERFORMANCE_TIERS[tid];
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'st-sp-tier-btn';
      btn.setAttribute('data-tier-id', tid);

      const tName = doc.createElement('span');
      tName.className = 'st-sp-tier-name';
      tName.textContent = TIER_NAMES[tid];

      const tMeta = doc.createElement('span');
      tMeta.className = 'st-sp-tier-meta';
      tMeta.textContent = `${def.fpsCap} fps`;

      btn.appendChild(tName);
      btn.appendChild(tMeta);
      btn.addEventListener('click', () => {
        onSelectTier?.(tid);
        syncAll();
      });
      tierButtons.set(tid, btn);
      tierGrid.appendChild(btn);
    }

    const tierDesc = doc.createElement('div');
    tierDesc.className = 'st-sp-tier-desc';

    tierSec.appendChild(tierHeader);
    tierSec.appendChild(tierGrid);
    tierSec.appendChild(tierDesc);

    // --- Section 3: SillyTavern Theme & Beautification Compatibility ---
    const themeSec = doc.createElement('details');
    themeSec.className = 'st-sp-section oce-disclosure';

    const themeTitle = doc.createElement('summary');
    themeTitle.textContent = '外观与快捷开关';
    themeSec.appendChild(themeTitle);
    themeSec.appendChild(hudPillCbLabel);

    const makeCheckboxRow = (labelText, hintText, onChange) => {
      const row = doc.createElement('label');
      row.className = 'st-sp-check-row';

      const cb = doc.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'st-sp-checkbox';
      cb.addEventListener('change', () => {
        onChange(Boolean(cb.checked));
        syncAll();
      });

      const txtWrap = doc.createElement('div');
      txtWrap.className = 'st-sp-check-text';
      const main = doc.createElement('span');
      main.className = 'st-sp-check-title';
      main.textContent = labelText;
      const sub = doc.createElement('span');
      sub.className = 'st-sp-check-hint';
      sub.textContent = hintText;
      txtWrap.appendChild(main);
      txtWrap.appendChild(sub);

      row.appendChild(cb);
      row.appendChild(txtWrap);
      return { row, cb };
    };

    const themeCompatRow = makeCheckboxRow(
      '沿用酒馆主题', '保留原有背景、字体和聊天配色。',
      (checked) => onUpdateThemeCompat?.({ themeCompat: checked }),
    );

    const keepTopBarRow = makeCheckboxRow(
      '保留原生顶栏', '关闭后可从侧边抽屉访问酒馆工具。',
      (checked) => onUpdateThemeCompat?.({ keepNativeTopBar: checked }),
    );

    const backdropRow = doc.createElement('label');
    backdropRow.className = 'st-sp-field-row';
    const backdropLabel = doc.createElement('span');
    backdropLabel.className = 'st-sp-field-label';
    backdropLabel.textContent = '顶栏与输入框';
    const backdropSelect = doc.createElement('select');
    backdropSelect.className = 'st-sp-select';
    for (const optDef of [
      { v: 'keep', t: '保留毛玻璃效果' },
      { v: 'strip', t: '使用实色背景' },
    ]) {
      const o = doc.createElement('option');
      o.value = optDef.v;
      o.textContent = optDef.t;
      backdropSelect.appendChild(o);
    }
    backdropSelect.addEventListener('change', () => {
      onUpdatePerfConfig?.({ backdropPolicy: backdropSelect.value });
      syncAll();
    });
    backdropRow.appendChild(backdropLabel);
    backdropRow.appendChild(backdropSelect);

    themeSec.appendChild(themeCompatRow.row);
    themeSec.appendChild(keepTopBarRow.row);
    themeSec.appendChild(backdropRow);

    // --- Section 4: Manual Fine-Grained Performance Controls ---
    const customSec = doc.createElement('details');
    customSec.className = 'st-sp-section oce-disclosure';
    const customTitle = doc.createElement('summary');
    customTitle.textContent = '精细调校';
    customSec.appendChild(customTitle);

    const makeSliderRow = ({ label, min, max, step, unit, key }) => {
      const row = doc.createElement('div');
      row.className = 'st-sp-slider-row';

      const top = doc.createElement('div');
      top.className = 'st-sp-slider-top';
      const lbl = doc.createElement('span');
      lbl.className = 'st-sp-field-label';
      lbl.textContent = label;
      const valSpan = doc.createElement('strong');
      valSpan.className = 'st-sp-slider-val';
      top.appendChild(lbl);
      top.appendChild(valSpan);

      const input = doc.createElement('input');
      input.type = 'range';
      input.className = 'st-sp-range';
      input.setAttribute('aria-label', label);
      input.setAttribute('min', String(min));
      input.setAttribute('max', String(max));
      input.setAttribute('step', String(step));
      input.addEventListener('input', () => {
        const num = Number(input.value);
        valSpan.textContent = `${num}${unit}`;
        onUpdatePerfConfig?.({ [key]: num });
        syncAll();
      });

      row.appendChild(top);
      row.appendChild(input);
      customSec.appendChild(row);
      return { input, valSpan, unit };
    };

    const fpsSlider = makeSliderRow({
      label: '画布帧率上限',
      min: 15, max: 144, step: 1, unit: ' fps', key: 'fpsCap',
    });
    const streamSlider = makeSliderRow({
      label: '流式回复刷新率',
      min: 10, max: 60, step: 1, unit: ' Hz', key: 'streamHz',
    });
    const tailSlider = makeSliderRow({
      label: '视口目标楼层数',
      min: 2, max: 20, step: 1, unit: ' 层', key: 'tailSize',
    });
    const overscanSlider = makeSliderRow({
      label: '上下缓冲楼层数',
      min: 1, max: 10, step: 1, unit: ' 层', key: 'overscan',
    });
    const dprSlider = makeSliderRow({
      label: '画布像素倍率上限',
      min: 1.0, max: 2.0, step: 0.25, unit: 'x', key: 'dprCap',
    });

    const canvasRow = makeCheckboxRow(
      '启用舞台画布', '用于宽屏和剧场布局。',
      (checked) => onUpdatePerfConfig?.({ canvasEnabled: checked }),
    );
    const ambientRow = makeCheckboxRow(
      '动态粒子', '启用舞台画布后生效。',
      (checked) => onUpdatePerfConfig?.({ ambientAnimated: checked }),
    );
    const motionRow = makeCheckboxRow(
      '减少动态效果', '精简抽屉和流式提示的动画。',
      (checked) => onUpdatePerfConfig?.({ reduceMotion: checked }),
    );

    customSec.appendChild(canvasRow.row);
    customSec.appendChild(ambientRow.row);
    customSec.appendChild(motionRow.row);

    wrap.appendChild(masterSec);
    wrap.appendChild(tierSec);
    wrap.appendChild(hwCard);
    wrap.appendChild(customSec);
    wrap.appendChild(themeSec);

    return {
      root: wrap,
      masterTitle, masterToggleBtn,
      masterStats,
      hudPillCb,
      hwChipLine,
      hwReasonLine,
      chipSelect,
      activeTierBadge,
      tierButtons,
      tierDesc,
      themeCompatCb: themeCompatRow.cb,
      keepTopBarCb: keepTopBarRow.cb,
      backdropSelect,
      fpsSlider,
      streamSlider,
      tailSlider,
      overscanSlider,
      dprSlider,
      canvasCb: canvasRow.cb,
      ambientCb: ambientRow.cb,
      motionCb: motionRow.cb,
    };
  }

  function syncInstance(b, state) {
    if (!b || !state) return;
    const hw = state.hardware || {};
    const cfg = state.perfConfig || {};
    const tierId = state.perfTier || 'high';
    const tierDef = PERFORMANCE_TIERS[tierId] || PERFORMANCE_TIERS.custom;

    const isEnabled = state.stageEnabled !== false;
    b.masterTitle.textContent = isEnabled ? '视口加速已开启' : '正在使用原生渲染';
    b.masterToggleBtn.setAttribute('aria-checked', String(isEnabled));
    b.masterToggleBtn.classList.toggle('is-active', isEnabled);
    const vp = state.viewport || {};
    b.masterStats.textContent = isEnabled
      ? `活动 ${vp.activeCount ?? 0} 楼 · 缓冲 ${vp.frozenCount ?? 0} 楼 · 已卸载 ${vp.unloadedCount ?? 0} 楼`
      : '开启后，远处楼层将按需加载。';
    b.hudPillCb.checked = state.showHudPill !== false;

    const memPart = hw.memoryGb > 0 ? ` · 浏览器估算内存 ${hw.memoryGb} GB` : '';
    const sd = hw.sillyDroid;
    const sdBattPart = (sd?.detected && sd.batteryPercent !== null)
      ? ` · 电量 ${sd.batteryPercent}%${sd.isCharging ? ' 充电中' : ''}`
      : '';
    const sdThemePart = (sd?.detected && sd.activeTheme)
      ? ` · 宿主主题 ${sd.activeTheme}`
      : '';
    b.hwChipLine.textContent = state.effectiveChipLabel || hw.chipModel || '设备型号未知';
    b.hwReasonLine.textContent = `${hw.cores ? hw.cores + ' 线程' : '硬件信息有限'}${memPart}${sdBattPart}${sdThemePart}`;
    b.hwReasonLine.title = state.chipReason || hw.reason || '';

    if (b.chipSelect.value !== (state.chipSelectionId || 'auto')) {
      b.chipSelect.value = state.chipSelectionId || 'auto';
    }

    b.activeTierBadge.textContent = (state.autoHardwareTier ? '自动 · ' : '') + TIER_NAMES[tierDef.id];
    for (const [tid, btn] of b.tierButtons.entries()) {
      btn.classList.toggle('is-selected', tid === tierId);
      btn.setAttribute('aria-pressed', String(tid === tierId));
    }
    b.tierDesc.textContent = `流式 ${cfg.streamHz} Hz · 目标 ${cfg.tailSize} 楼 · 上下各缓冲 ${cfg.overscan} 楼 · 画布 ${cfg.dprCap}×`;

    b.themeCompatCb.checked = Boolean(state.themeCompat);
    b.keepTopBarCb.checked = Boolean(state.keepNativeTopBar);
    b.backdropSelect.value = cfg.backdropPolicy || 'keep';

    const syncSlider = (sl, val) => {
      const str = String(val);
      if (sl.input.value !== str) sl.input.value = str;
      sl.valSpan.textContent = `${val}${sl.unit}`;
    };
    syncSlider(b.fpsSlider, cfg.fpsCap ?? 60);
    syncSlider(b.streamSlider, cfg.streamHz ?? 60);
    syncSlider(b.tailSlider, cfg.tailSize ?? 6);
    syncSlider(b.overscanSlider, cfg.overscan ?? 2);
    syncSlider(b.dprSlider, cfg.dprCap ?? 1.75);

    b.canvasCb.checked = Boolean(cfg.canvasEnabled);
    b.ambientCb.checked = Boolean(cfg.ambientAnimated);
    b.motionCb.checked = Boolean(cfg.reduceMotion);
  }

  function syncAll() {
    const state = typeof getState === 'function' ? getState() : null;
    if (!state) return;
    if (inlineBindings) syncInstance(inlineBindings, state);
    if (modalBindings) syncInstance(modalBindings, state);
  }

  function mountInlineExtensionSettings() {
    const doc = bridge.getDocument();
    if (!doc) return null;
    const hostContainer = typeof doc.getElementById === 'function'
      ? (doc.getElementById('extensions_settings2') || doc.getElementById('extensions_settings'))
      : null;
    if (!hostContainer) return null;

    if (inlineRootEl && inlineRootEl.isConnected) {
      syncAll();
      return inlineRootEl;
    }

    const existing = doc.getElementById('st-stage-host-ext-settings');
    if (existing) existing.remove();

    const drawer = doc.createElement('div');
    drawer.id = 'st-stage-host-ext-settings';
    drawer.setAttribute('data-extension', 'st-overclocking-engine');
    drawer.className = 'st-stage-ext-drawer inline-drawer';

    const header = doc.createElement('div');
    header.className = 'inline-drawer-toggle inline-drawer-header st-sp-drawer-header';

    const titleBold = doc.createElement('b');
    titleBold.textContent = 'OCE · 酒馆超频引擎';

    const icon = doc.createElement('div');
    icon.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';

    header.appendChild(titleBold);
    header.appendChild(icon);

    const content = doc.createElement('div');
    content.className = 'inline-drawer-content st-sp-drawer-content';

    inlineBindings = buildFormInstance(doc, false);
    content.appendChild(inlineBindings.root);

    // If SillyTavern's global inline-drawer delegation isn't bound in synthetic DOMs, toggle cleanly on fallback
    header.addEventListener('click', (ev) => {
      if (!doc.body?.classList) return;
      // Only handle manually if jQuery inline-drawer handler didn't already toggle display
      if (!bridge.getWindow()?.jQuery) {
        ev.preventDefault();
        content.hidden = !content.hidden;
      }
    });

    drawer.appendChild(header);
    drawer.appendChild(content);
    hostContainer.appendChild(drawer);
    inlineRootEl = drawer;
    syncAll();
    return drawer;
  }

  function openModal(initialTab = 'settings', drawerButton = null) {
    const doc = bridge.getDocument();
    if (!doc?.body) return null;
    if (modalOverlayEl?.isConnected && !modalOverlayEl.hidden) {
      dialogViews.show(initialTab);
      return modalOverlayEl;
    }
    previousFocus = drawerButton || doc.activeElement;
    const overlay = doc.createElement('div');
    overlay.id = 'st-stage-settings-modal';
    overlay.className = 'st-sp-modal-overlay';
    if (drawerButton) {
      // ST closes unpinned drawers on outside touchstart/mousedown. A dialog
      // opened from this drawer should return to it after a normal close.
      for (const type of ['touchstart', 'mousedown']) {
        overlay.addEventListener(type, ev => ev.stopPropagation(), { passive: true });
      }
    }
    const dialog = doc.createElement('div');
    dialog.className = 'st-sp-modal-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.tabIndex = -1;
    dialog.setAttribute('aria-label', '酒馆超频引擎');
    const topBar = doc.createElement('header');
    topBar.className = 'st-sp-modal-topbar';
    const brand = doc.createElement('div');
    brand.className = 'oce-brand';
    brand.innerHTML = '<i class="fa-solid fa-bolt" aria-hidden="true"></i><strong>酒馆超频引擎</strong><span>OCE</span>';
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'st-sp-modal-close';
    closeBtn.setAttribute('data-act', 'close');
    closeBtn.setAttribute('aria-label', '关闭面板');
    closeBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
    closeBtn.addEventListener('click', closeModal);
    topBar.appendChild(brand);
    topBar.appendChild(closeBtn);
    const nav = doc.createElement('nav');
    nav.className = 'oce-nav';
    nav.setAttribute('aria-label', '管理面板');
    const buttons = new Map();
    const body = doc.createElement('div');
    body.className = 'st-sp-modal-body';
    modalBindings = buildFormInstance(doc, true);
    body.appendChild(modalBindings.root);
    const diagnostic = doc.createElement('div');
    diagnostic.id = 'st-stage-telemetry-modal';
    body.appendChild(diagnostic);
    const returnButton = doc.createElement('button');
    returnButton.type = 'button';
    returnButton.className = 'oce-return-life';
    returnButton.hidden = true;
    returnButton.setAttribute('aria-live', 'polite');
    returnButton.addEventListener('click', () => show('lifecycle'));
    overlay.appendChild(returnButton);
    function minimize() {
      // Interactive sampling is the one action that needs the chat uncovered.
      const drawer = drawerButton?.closest?.('.drawer-content.openDrawer:not(.pinnedOpen)');
      drawer?.closest('.drawer')?.querySelector('.drawer-toggle .drawer-icon')?.click();
      dialog.hidden = true;
      overlay.classList.add('is-sampling');
      returnButton.hidden = false;
      returnButton.textContent = '5 秒采样中 · 返回体检';
      returnButton.focus?.({ preventScroll: true });
      return text => {
        if (returnButton.hidden) return;
        returnButton.textContent = text;
        returnButton.classList.add('is-done');
      };
    }
    let views;
    function show(tab) {
      returnButton.hidden = true;
      returnButton.classList.remove('is-done');
      dialog.hidden = false;
      overlay.classList.remove('is-sampling');
      if (!buttons.has(tab)) tab = 'settings';
      modalBindings.root.hidden = tab !== 'settings';
      diagnostic.hidden = tab === 'settings';
      if (!diagnostic.hidden) {
        views ??= onOpenDiagnostics?.({ container: diagnostic, show, close: closeModal, minimize });
        views?.show(tab);
      }
      for (const [key, button] of buttons) {
        button.setAttribute('aria-pressed', String(tab === key));
      }
      body.scrollTop = 0;
      // Enter the dialog without drawing a keyboard focus ring on pointer open.
      if (!dialog.contains?.(doc.activeElement)) dialog.focus?.({ preventScroll: true });
    }
    for (const [key, title, icon] of [
      ['settings', '性能设置', 'sliders'], ['lifecycle', '前端体检', 'wave-square'], ['tw', 'TW 互联', 'link'],
    ]) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.setAttribute('data-act', key);
      button.innerHTML = '<i class="fa-solid fa-' + icon + '" aria-hidden="true"></i>' + title;
      button.addEventListener('click', () => show(key));
      buttons.set(key, button);
      nav.appendChild(button);
    }
    dialogViews = { show, dispose: () => views?.dispose() };
    dialog.appendChild(topBar);
    dialog.appendChild(nav);
    dialog.appendChild(body);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', ev => { if (ev.target === overlay) closeModal(); });
    overlay.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeModal();
      } else if (ev.key === 'Tab' && !dialog.hidden) {
        const focusable = Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, a[href]'))
          .filter(el => el.getClientRects().length);
        const first = focusable[0], last = focusable.at(-1);
        if (ev.shiftKey && doc.activeElement === first) { ev.preventDefault(); last?.focus(); }
        else if (!ev.shiftKey && doc.activeElement === last) { ev.preventDefault(); first?.focus(); }
      }
    });
    doc.body.appendChild(overlay);
    modalOverlayEl = overlay;
    syncAll();
    show(initialTab);
    return overlay;
  }

  function closeModal() {
    if (!modalOverlayEl) return false;
    dialogViews?.dispose();
    dialogViews = null;
    modalOverlayEl.hidden = true;
    modalOverlayEl.remove();
    modalOverlayEl = null;
    modalBindings = null;
    previousFocus?.focus?.({ preventScroll: true });
    previousFocus = null;
    return false;
  }

  function toggleModal() {
    if (modalOverlayEl && !modalOverlayEl.hidden) {
      if (modalOverlayEl.classList.contains('is-sampling')) {
        dialogViews.show('lifecycle');
        return true;
      }
      return closeModal();
    }
    openModal();
    return true;
  }

  function mount() {
    mountInlineExtensionSettings();
    if (!inlineRootEl && retryTimer === null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        mountInlineExtensionSettings();
      }, 1200);
      if (typeof retryTimer?.unref === 'function') retryTimer.unref();
    }
    if (stageBus?.on && busUnsubs.length === 0) {
      busUnsubs.push(
        stageBus.on('perf:updated', () => syncAll()),
        stageBus.on('stage:enabled', () => syncAll()),
        stageBus.on('virtual:rendered', () => syncAll()),
        stageBus.on('stage:ambient', () => syncAll()),
      );
    }
  }

  function destroy() {
    closeModal();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    while (busUnsubs.length > 0) {
      const off = busUnsubs.pop();
      try { off(); } catch {}
    }
    if (inlineRootEl?.parentNode) inlineRootEl.parentNode.removeChild(inlineRootEl);
    if (modalOverlayEl?.parentNode) modalOverlayEl.parentNode.removeChild(modalOverlayEl);
    inlineRootEl = null;
    modalOverlayEl = null;
    inlineBindings = null;
    modalBindings = null;
  }

  return {
    mount,
    mountInlineExtensionSettings,
    openModal,
    closeModal,
    toggleModal,
    isModalOpen: () => Boolean(modalOverlayEl && !modalOverlayEl.hidden),
    syncAll,
    destroy,
    getInlineElement: () => inlineRootEl,
    getModalElement: () => modalOverlayEl,
  };
}
