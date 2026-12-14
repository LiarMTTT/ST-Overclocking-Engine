/**
 * @file src/stage/settings-panel.js
 * Dual-entry Plugin Settings Panel for ST-Overclocking Engine (酒馆超频引擎):
 * 1. Native SillyTavern Extensions Panel (`#extensions_settings` `.inline-drawer`)
 * 2. On-demand Floating Modal (`openModal()` from Stage HUD `⚡ 性能/美化` button)
 */

import { CHIP_CATALOG, PERFORMANCE_TIERS } from '../core/hardware-profiler.js';

const TIER_ORDER = ['ultra', 'high', 'mobile', 'eco', 'potato'];

export function createSettingsPanel({
  bridge,
  stageBus,
  getState,
  onToggleStageMode,
  onToggleHudPill,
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
    masterTitle.textContent = '0. 超频引擎总开关（随时无损切回原版酒馆）';
    const masterStats = doc.createElement('div');
    masterStats.className = 'st-sp-hw-line-sub';
    masterInfo.appendChild(masterTitle);
    masterInfo.appendChild(masterStats);

    const masterToggleBtn = doc.createElement('button');
    masterToggleBtn.type = 'button';
    masterToggleBtn.className = 'st-sp-btn st-sp-master-btn';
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
    hudPillMain.textContent = '🎈 在顶栏下方显示迷你快捷开关胶囊 ([⚡ 超频 ON | ⚙])';
    const hudPillSub = doc.createElement('span');
    hudPillSub.className = 'st-sp-check-hint';
    hudPillSub.textContent = '若希望聊天界面 100% 零悬浮物，可取消勾选，后续直接在顶栏「📦 扩展」此处开关即可。';
    hudPillTxt.appendChild(hudPillMain);
    hudPillTxt.appendChild(hudPillSub);
    hudPillCbLabel.appendChild(hudPillCb);
    hudPillCbLabel.appendChild(hudPillTxt);
    masterSec.appendChild(hudPillCbLabel);

    // --- Section 1: Hardware Chip Auto-Profiler ---
    const hwCard = doc.createElement('section');
    hwCard.className = 'st-sp-section st-sp-hw-card';

    const hwHeader = doc.createElement('div');
    hwHeader.className = 'st-sp-sec-header';

    const hwTitle = doc.createElement('strong');
    hwTitle.className = 'st-sp-sec-title';
    hwTitle.textContent = '1. 设备与芯片型号自动定档';

    const redetectBtn = doc.createElement('button');
    redetectBtn.type = 'button';
    redetectBtn.className = 'st-sp-btn st-sp-btn-sm';
    redetectBtn.textContent = '🔄 重新自动识别';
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
    chipLabel.textContent = '设备芯片型号（自动 / 手动校准）：';

    const chipSelect = doc.createElement('select');
    chipSelect.className = 'st-sp-select';
    let currentGroup = '';
    let optGroupEl = null;
    for (const item of CHIP_CATALOG) {
      if (item.id === 'auto') {
        const opt = doc.createElement('option');
        opt.value = item.id;
        opt.textContent = item.label;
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
    tierTitle.textContent = '2. 性能花销与帧率挡位';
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
      tName.textContent = def.label;

      const tMeta = doc.createElement('span');
      tMeta.className = 'st-sp-tier-meta';
      tMeta.textContent = `上限 ${def.fpsCap}FPS · 流式 ${def.streamHz}Hz · K=${def.tailSize} · DPR ${def.dprCap}`;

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
    const themeSec = doc.createElement('section');
    themeSec.className = 'st-sp-section';

    const themeTitle = doc.createElement('strong');
    themeTitle.className = 'st-sp-sec-title';
    themeTitle.textContent = '3. 酒馆美化与第三方主题兼容';
    themeSec.appendChild(themeTitle);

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
      '🎨 开启酒馆主题 / 背景图 / 自定义 CSS 美化兼容模式',
      '保留 #bg1/#bg_custom 背景图，不强刷深蓝底色，消息框与虚拟历史卡自动继承当前酒馆主题配色与字体（--SmartTheme*）。',
      (checked) => onUpdateThemeCompat?.({ themeCompat: checked }),
    );

    const keepTopBarRow = makeCheckboxRow(
      '📌 保留酒馆原版顶部设置栏位置（兼容 MovingUI 与顶栏美化皮肤）',
      '开启后顶栏停留在原位，不再收纳进右侧滑出抽屉。',
      (checked) => onUpdateThemeCompat?.({ keepNativeTopBar: checked }),
    );

    const backdropRow = doc.createElement('label');
    backdropRow.className = 'st-sp-field-row';
    const backdropLabel = doc.createElement('span');
    backdropLabel.className = 'st-sp-field-label';
    backdropLabel.textContent = '毛玻璃模糊效果（backdrop-filter）：';
    const backdropSelect = doc.createElement('select');
    backdropSelect.className = 'st-sp-select';
    for (const optDef of [
      { v: 'keep', t: '✨ 保留酒馆原版输入框与顶栏毛玻璃（默认推荐：防文字重叠、100%原版质感）' },
      { v: 'strip', t: '⚡ 剥离毛玻璃并改用不透明底色（仅极低配/云桌面极限省 GPU 时开启）' },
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
    const customSec = doc.createElement('section');
    customSec.className = 'st-sp-section';

    const customTitle = doc.createElement('strong');
    customTitle.className = 'st-sp-sec-title';
    customTitle.textContent = '4. 手动细调性能开销参数（改动任意项自动切为自定义档）';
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
      label: '舞台渲染帧率上限 (FPS Cap)',
      min: 15, max: 144, step: 5, unit: ' FPS', key: 'fpsCap',
    });
    const streamSlider = makeSliderRow({
      label: 'AI 流式吐字刷新频率 (移动端降频极省电)',
      min: 10, max: 60, step: 2, unit: ' Hz', key: 'streamHz',
    });
    const tailSlider = makeSliderRow({
      label: '屏幕视口活跃渲染楼层数 (Active Window)',
      min: 2, max: 20, step: 1, unit: ' 层', key: 'tailSize',
    });
    const overscanSlider = makeSliderRow({
      label: '视口上下冻结保形缓冲层数 (Frozen Buffer)',
      min: 1, max: 6, step: 1, unit: ' 层', key: 'overscan',
    });
    const dprSlider = makeSliderRow({
      label: '高清屏画布像素倍率上限 (DPR Cap)',
      min: 1.0, max: 2.0, step: 0.25, unit: 'x', key: 'dprCap',
    });

    const canvasRow = makeCheckboxRow(
      '🖼️ 启用底层 Canvas 全屏舞台画布',
      '关闭后底层画布完全零开销休眠（省电档或开启主题背景兼容时可关闭）。',
      (checked) => onUpdatePerfConfig?.({ canvasEnabled: checked }),
    );
    const ambientRow = makeCheckboxRow(
      '✨ 开启画布动态氛围粒子（需启用底层画布）',
      '默认关闭以保持空闲 0% GPU 占用。',
      (checked) => onUpdatePerfConfig?.({ ambientAnimated: checked }),
    );
    const motionRow = makeCheckboxRow(
      '🔋 精简界面过渡与脉冲动画（省电/防晕）',
      '关闭抽屉滑动与流式指示灯呼吸动画，降低低端机合成开销。',
      (checked) => onUpdatePerfConfig?.({ reduceMotion: checked }),
    );

    customSec.appendChild(canvasRow.row);
    customSec.appendChild(ambientRow.row);
    customSec.appendChild(motionRow.row);

    wrap.appendChild(masterSec);
    wrap.appendChild(hwCard);
    wrap.appendChild(tierSec);
    wrap.appendChild(themeSec);
    wrap.appendChild(customSec);

    return {
      root: wrap,
      masterToggleBtn,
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
    b.masterToggleBtn.textContent = isEnabled ? '🟢 超频运行中 · 点击切回原版' : '⚪ 当前为原版 · 点击启动超频';
    b.masterToggleBtn.classList.toggle('is-active', isEnabled);
    const vp = state.viewport || {};
    b.masterStats.textContent = isEnabled
      ? `当前状态：100% 原版 UI 视口动态调度中（活跃渲染 ${vp.activeCount ?? 0} 层 · 冻结保形 ${vp.frozenCount ?? 0} 层 · 等高卸载释放 ${vp.unloadedCount ?? 0} 层）`
      : '当前状态：已切回原版酒馆全量 DOM 模式（点击右侧按钮即可恢复视口动态超频）。';
    b.hudPillCb.checked = state.showHudPill !== false;

    const memPart = hw.memoryGb > 0 ? ` · ${hw.memoryGb}GB 内存` : '';
    const sd = hw.sillyDroid;
    const sdBattPart = (sd?.detected && sd.batteryPercent !== null)
      ? ` · 电量 ${sd.batteryPercent}%${sd.isCharging ? '⚡' : ''}`
      : '';
    const sdThemePart = (sd?.detected && sd.activeTheme)
      ? ` · 宿主主题 ${sd.activeTheme}`
      : '';
    b.hwChipLine.textContent = `${hw.deviceCategoryLabel || '设备'} ｜ 识别芯片：${state.effectiveChipLabel || hw.chipModel || '未知'} (${hw.cores || 4} 线程${memPart}${sdBattPart}${sdThemePart})`;
    b.hwReasonLine.textContent = state.chipReason || hw.reason || '';

    if (b.chipSelect.value !== (state.chipSelectionId || 'auto')) {
      b.chipSelect.value = state.chipSelectionId || 'auto';
    }

    b.activeTierBadge.textContent = `当前：${tierDef.label}`;
    for (const [tid, btn] of b.tierButtons.entries()) {
      btn.classList.toggle('is-selected', tid === tierId);
    }
    b.tierDesc.textContent = tierDef.description || '';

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
    titleBold.textContent = '⚡ 酒馆超频引擎 (ST-Overclocking Engine) · 芯片性能与美化兼容';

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

  function openModal() {
    const doc = bridge.getDocument();
    if (!doc || !doc.body) return null;

    if (!modalOverlayEl || !modalOverlayEl.isConnected) {
      const existing = doc.getElementById('st-stage-settings-modal');
      if (existing) existing.remove();

      const overlay = doc.createElement('div');
      overlay.id = 'st-stage-settings-modal';
      overlay.className = 'st-sp-modal-overlay';
      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) closeModal();
      });

      const dialog = doc.createElement('div');
      dialog.className = 'st-sp-modal-dialog';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-label', '酒馆超频引擎 (ST-Overclocking Engine) 芯片性能与美化兼容设置');

      const topBar = doc.createElement('div');
      topBar.className = 'st-sp-modal-topbar';

      const heading = doc.createElement('strong');
      heading.textContent = '⚡ 酒馆超频引擎 (ST-Overclocking Engine) · 芯片定档 & 美化兼容';

      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'st-sp-modal-close';
      closeBtn.textContent = '✕ 关闭';
      closeBtn.addEventListener('click', () => closeModal());

      topBar.appendChild(heading);
      topBar.appendChild(closeBtn);

      const bodyWrap = doc.createElement('div');
      bodyWrap.className = 'st-sp-modal-body';
      modalBindings = buildFormInstance(doc, true);
      bodyWrap.appendChild(modalBindings.root);

      dialog.appendChild(topBar);
      dialog.appendChild(bodyWrap);
      overlay.appendChild(dialog);
      doc.body.appendChild(overlay);
      modalOverlayEl = overlay;
    }

    modalOverlayEl.hidden = false;
    syncAll();
    return modalOverlayEl;
  }

  function closeModal() {
    if (modalOverlayEl) {
      modalOverlayEl.hidden = true;
    }
    return false;
  }

  function toggleModal() {
    if (modalOverlayEl && !modalOverlayEl.hidden) {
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
