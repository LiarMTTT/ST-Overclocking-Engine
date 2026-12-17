/**
 * @file index.js
 * ST-Overclocking Engine · 酒馆超频引擎
 * Entry point for the native viewport, device preferences and on-demand diagnostics.
 */

import { StageEventBus, StreamTagExtractor, parseTagAttributes } from './src/core/event-bus.js';
import {
  createBridge,
  buildScriptJsCandidates,
  buildPowerUserCandidates,
  DEFAULT_EVENT_TYPES,
} from './src/core/st-bridge.js';
import {
  PERFORMANCE_TIERS,
  CHIP_CATALOG,
  clampPerfConfig,
  getTierPresetConfig,
  cleanGpuRendererString,
  detectSillyDroidHost,
  classifyHardware,
  detectDeviceHardware,
  resolveChipSelection,
} from './src/core/hardware-profiler.js';
import {
  patchStreamingPrototype,
  createStreamInterceptor,
  createFastStreamDomView,
  syncChatMessageMemory,
} from './src/hijack/stream-interceptor.js';
import {
  createTailWindow,
  clampTailSize,
  getDirectMesChildren,
  DEFAULT_TAIL_SIZE,
} from './src/hijack/tail-window.js';
import {
  createVirtualHistory,
  FenwickHeightIndex,
  stripHeavySandboxContent,
  sanitizeFormattedVirtualHtml,
  DEFAULT_OVERSCAN,
} from './src/stage/virtual-history.js';
import { createCanvasStage } from './src/stage/canvas-stage.js';
import { createHudLayer, LAYOUT_MODES } from './src/stage/hud-layer.js';
import { createNativeDrawer } from './src/stage/native-drawer.js';
import { createSettingsPanel } from './src/stage/settings-panel.js';
import {
  StageTelemetryAgent,
  createTelemetryAgent,
  renderDiagnosticsModal,
  createDiagnosticViews,
  sanitizePayload,
  captureViewportScreenshot,
  captureViewportLayoutMap,
  runAutomatedAbComparison,
  CLOUD_TAVERN_LAN_NOTICE,
} from './src/telemetry/telemetry-agent.js';

export const EXTENSION_NAME = 'st-overclocking-engine';
export const LEGACY_EXTENSION_NAME = 'st-stage-host';
export const EXTENSION_VERSION = '0.7.1';

const VALID_LAYOUTS = new Set(LAYOUT_MODES.map((m) => m.id));

/**
 * Creates a complete, self-contained ST-StageHost runtime instance.
 * Supports dependency injection via `options.injectedDeps` or `options.bridge`
 * for deterministic Node/JSDOM unit & integration testing.
 *
 * @param {object} [options]
 */
export function createStageHost(options = {}) {
  const stageBus = new StageEventBus();
  const bridge = options.bridge || createBridge(options.injectedDeps || null);

  let stageEnabled = false;
  let initialized = false;
  // Keep the native layout and toolbar on first use.
  let layoutMode = VALID_LAYOUTS.has(options.initialLayout) ? options.initialLayout : 'native';

  let hardwareProfile = options.hardwareProfile
    || detectDeviceHardware(bridge.getWindow(), bridge.getDocument());
  let themeCompat = options.initialThemeCompat !== undefined
    ? Boolean(options.initialThemeCompat)
    : true;
  let keepNativeTopBar = options.initialKeepNativeTopBar !== undefined
    ? Boolean(options.initialKeepNativeTopBar)
    : true;
  let showHudPill = options.initialShowHudPill !== undefined
    ? Boolean(options.initialShowHudPill)
    : true;
  let pillPosition = null;
  let chipSelectionId = options.initialChipModel || 'auto';

  const hasExplicitInitialTail = options.initialTailSize !== undefined;
  const resolvedInitialChip = resolveChipSelection(chipSelectionId, hardwareProfile);
  let perfTier = options.initialPerfTier
    || (hasExplicitInitialTail ? 'high' : resolvedInitialChip.recommendedTier);

  let perfConfig = clampPerfConfig({
    ...getTierPresetConfig(perfTier),
    ...(options.initialPerfConfig || {}),
    ...(hasExplicitInitialTail ? { tailSize: clampTailSize(options.initialTailSize) } : {}),
    ...(options.initialAmbient !== undefined ? { ambientAnimated: Boolean(options.initialAmbient) } : {}),
  });
  let autoHardwareTier = chipSelectionId === 'auto'
    && options.initialPerfTier === undefined
    && options.initialPerfConfig === undefined
    && !hasExplicitInitialTail
    && options.initialAmbient === undefined;

  const eventCleanups = [];

  function readPersistedSettings() {
    const extSettings = bridge.getExtensionSettings();
    if (!extSettings || typeof extSettings !== 'object') return null;
    if (!extSettings[EXTENSION_NAME] || typeof extSettings[EXTENSION_NAME] !== 'object') {
      const legacyStore = (extSettings[LEGACY_EXTENSION_NAME] && typeof extSettings[LEGACY_EXTENSION_NAME] === 'object')
        ? extSettings[LEGACY_EXTENSION_NAME]
        : null;
      extSettings[EXTENSION_NAME] = legacyStore
        ? { ...legacyStore }
        : {
          enabled: options.autoEnable !== false,
          layoutMode,
          themeCompat,
          keepNativeTopBar,
          showHudPill,
        };
    }
    // Keep legacy key mirrored for backward compatibility with older scripts & benchmarks
    extSettings[LEGACY_EXTENSION_NAME] = extSettings[EXTENSION_NAME];
    return extSettings[EXTENSION_NAME];
  }

  function getLocalPerfStorage() {
    try {
      const win = bridge.getWindow();
      const storage = win?.localStorage;
      if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return null;
      storage.getItem(`${EXTENSION_NAME}:perf:probe`);
      const store = readPersistedSettings();
      if (!store) return null;
      let namespace = store.localPerfNamespace;
      if (typeof namespace !== 'string' || !/^[a-f0-9]{32}$/.test(namespace)) {
        const crypto = win?.crypto;
        if (!crypto?.getRandomValues) return null;
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        namespace = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        store.localPerfNamespace = namespace;
        bridge.saveSettingsDebounced?.();
      }
      return { storage, key: `${EXTENSION_NAME}:perf:v1:${namespace}` };
    } catch {
      return null;
    }
  }

  function readLocalPerfSettings() {
    try {
      const target = getLocalPerfStorage();
      if (!target) return null;
      const saved = JSON.parse(target.storage.getItem(target.key));
      return saved?.schema === 1 && typeof saved === 'object' ? saved : null;
    } catch {
      return null;
    }
  }

  function persistLocalPerfSettings() {
    try {
      const target = getLocalPerfStorage();
      target?.storage.setItem(target.key, JSON.stringify({
        schema: 1,
        pillPosition,
        chipSelectionId,
        perfTier,
        perfConfig,
        autoHardwareTier,
      }));
    } catch {
      // Storage can be unavailable or full; current-session settings still work.
    }
  }

  function persistAccountSettings(values) {
    const store = readPersistedSettings();
    if (!store || !Object.keys(values).some(key => store[key] !== values[key])) return;
    Object.assign(store, values);
    if (initialized) bridge.saveSettingsDebounced?.();
  }

  function persistAllSettings() {
    persistAccountSettings({ layoutMode, themeCompat, keepNativeTopBar, showHudPill });
    persistLocalPerfSettings();
  }

  const canvasStage = createCanvasStage({
    bridge,
    stageBus,
    initialAmbient: perfConfig.ambientAnimated,
    initialFpsCap: perfConfig.fpsCap,
    initialDprCap: perfConfig.dprCap,
    initialCanvasEnabled: perfConfig.canvasEnabled,
  });

  const nativeDrawer = createNativeDrawer({
    bridge,
    stageBus,
  });

  let virtualHistory = null;

  const tailWindow = createTailWindow({
    bridge,
    stageBus,
    initialTailSize: perfConfig.tailSize,
    onBoundaryChange: ({ cutoffIndex }, viewportSynced) => {
      if (!viewportSynced) virtualHistory?.setCutoffIndex(cutoffIndex);
    },
  });

  virtualHistory = createVirtualHistory({
    bridge,
    tailWindow,
    stageBus,
    overscan: perfConfig.overscan ?? DEFAULT_OVERSCAN,
  });

  const streamInterceptor = createStreamInterceptor({
    bridge,
    stageBus,
    isEnabled: () => stageEnabled,
    requestFrame: options.requestFrame,
    cancelFrame: options.cancelFrame,
    initialStreamHz: perfConfig.streamHz,
  });

  let telemetryAgent = null;

  function ensureTelemetryAgent() {
    if (telemetryAgent) return telemetryAgent;
    const win = bridge.getWindow();
    const doc = bridge.getDocument();
    const protocol = String(win?.location?.protocol || '');
    const isHttpOrigin = protocol === 'http:' || protocol === 'https:';
    const fetchCandidate = options.fetchFn !== undefined
      ? options.fetchFn
      : (isHttpOrigin && typeof win?.fetch === 'function' ? win.fetch.bind(win) : null);

    telemetryAgent = createTelemetryAgent({
      windowObj: win,
      documentObj: doc,
      fetchFn: fetchCandidate,
      requestAnimationFrameFn: (isHttpOrigin && options.enableTelemetryFrameWatchdog !== false && typeof win?.requestAnimationFrame === 'function')
        ? win.requestAnimationFrame.bind(win)
        : null,
      cancelAnimationFrameFn: (isHttpOrigin && typeof win?.cancelAnimationFrame === 'function')
        ? win.cancelAnimationFrame.bind(win)
        : null,
      autoStart: options.enableTelemetry !== false,
      stContext: {
        eventSource: bridge.getEventSource(),
        event_types: bridge.getEventTypes(),
        getRequestHeaders: () => bridge.getRequestHeaders?.() || {},
      },
      onToggleStageMode: (nextState) => toggleStageMode(nextState, { reprintNativeChat: true }),
      onGcIframes: () => tailWindow.pruneChatTail(),
      getHost: () => host,
    });
    return telemetryAgent;
  }

  stageBus.on('stream:delta', () => {
    if (telemetryAgent) {
      telemetryAgent.perfMetrics.skippedStreamReflows = streamInterceptor.getTelemetry().skippedReflows;
    }
  });

  function applyBodyAttributes({ destroying = false } = {}) {
    const doc = bridge.getDocument();
    if (!doc?.body) return;
    // ST's keyboard observer scans a changed body class and adds focusout
    // listeners to every scroll-reset container. Keep our flags above its
    // subtree. Layout and tier attributes remain on body for theme selectors.
    const flags = doc.documentElement?.classList ?? doc.body.classList;
    const sd = hardwareProfile?.sillyDroid;
    const isSillyDroid = Boolean(sd?.detected);
    flags.toggle('st-stage-mode', stageEnabled);
    flags.toggle('st-oce-native-ui', stageEnabled && layoutMode === 'native');
    flags.toggle('st-theme-compat', stageEnabled && (layoutMode === 'native' || themeCompat));
    flags.toggle('st-keep-topbar', stageEnabled && (layoutMode === 'native' || keepNativeTopBar));
    flags.toggle('st-allow-backdrop-blur', stageEnabled && perfConfig.backdropPolicy === 'keep');
    flags.toggle('st-strip-backdrop-blur', stageEnabled && perfConfig.backdropPolicy === 'strip');
    flags.toggle('st-reduce-motion', stageEnabled && Boolean(perfConfig.reduceMotion));
    flags.toggle('st-sillydroid-host', stageEnabled && isSillyDroid);
    flags.toggle('st-sillydroid-bubble', stageEnabled && Boolean(sd?.floatingLogBubbleEnabled));
    flags.toggle('st-hide-hud-pill', !destroying && !showHudPill);

    if (stageEnabled) {
      doc.body.setAttribute('data-stage-layout', layoutMode);
      doc.body.setAttribute('data-stage-tier', perfTier);
    } else {
      doc.body.removeAttribute('data-stage-layout');
      doc.body.removeAttribute('data-stage-tier');
      flags.remove('st-gal-backlog-open');
    }
  }

  function applyPerfConfigToSubsystems() {
    canvasStage.setFpsCap(perfConfig.fpsCap);
    canvasStage.setDprCap(perfConfig.dprCap);
    canvasStage.setCanvasEnabled(perfConfig.canvasEnabled);
    canvasStage.setAmbientAnimation(perfConfig.ambientAnimated);
    streamInterceptor.setStreamHz(perfConfig.streamHz);
    virtualHistory.setOverscan(perfConfig.overscan);
    tailWindow.setTailSize(perfConfig.tailSize);
    if (keepNativeTopBar && nativeDrawer.isOpen()) {
      nativeDrawer.close();
    }
    applyBodyAttributes();
  }

  function getPerformanceState() {
    const chipResolved = resolveChipSelection(chipSelectionId, hardwareProfile);
    const vpStats = virtualHistory.getStats();
    return {
      stageEnabled,
      layoutMode,
      showHudPill,
      perfTier,
      tierLabel: (PERFORMANCE_TIERS[perfTier] || PERFORMANCE_TIERS.custom).label,
      tierBadge: (PERFORMANCE_TIERS[perfTier] || PERFORMANCE_TIERS.custom).shortBadge,
      autoHardwareTier,
      perfConfig: { ...perfConfig },
      themeCompat,
      keepNativeTopBar,
      chipSelectionId: chipResolved.chipSelectionId,
      effectiveChipLabel: chipResolved.effectiveChipLabel,
      chipReason: chipResolved.reason,
      hardware: { ...hardwareProfile },
      viewport: {
        activeCount: vpStats.activeCount ?? 0,
        frozenCount: vpStats.frozenCount ?? 0,
        unloadedCount: vpStats.unloadedCount ?? 0,
        totalFloors: vpStats.totalFloors ?? 0,
        maxAnchorDriftPx: vpStats.maxAnchorDriftPx ?? 0,
      },
    };
  }

  function applyPerformanceTier(nextTierId, { auto = false } = {}) {
    autoHardwareTier = auto;
    if (!PERFORMANCE_TIERS[nextTierId] || nextTierId === 'custom') {
      perfTier = 'custom';
    } else {
      perfTier = nextTierId;
      perfConfig = getTierPresetConfig(nextTierId);
    }
    applyPerfConfigToSubsystems();
    persistAllSettings();
    hudLayer.syncUi();
    stageBus.emit('perf:updated', getPerformanceState());
    return getPerformanceState();
  }

  function setChipModel(nextChipCatalogId) {
    chipSelectionId = nextChipCatalogId || 'auto';
    const resolved = resolveChipSelection(chipSelectionId, hardwareProfile);
    chipSelectionId = resolved.chipSelectionId;
    return applyPerformanceTier(resolved.recommendedTier, { auto: chipSelectionId === 'auto' });
  }

  function resetAutoHardwareTier() {
    hardwareProfile = detectDeviceHardware(bridge.getWindow(), bridge.getDocument());
    chipSelectionId = 'auto';
    const resolved = resolveChipSelection('auto', hardwareProfile);
    return applyPerformanceTier(resolved.recommendedTier, { auto: true });
  }

  function updatePerformanceConfig(partial = {}) {
    autoHardwareTier = false;
    perfConfig = clampPerfConfig({
      ...perfConfig,
      ...partial,
    });
    perfTier = 'custom';
    applyPerfConfigToSubsystems();
    persistAllSettings();
    hudLayer.syncUi();
    stageBus.emit('perf:updated', getPerformanceState());
    return getPerformanceState();
  }

  function setThemeCompat(nextThemeCompat, extraOpts = {}) {
    if (typeof nextThemeCompat === 'boolean') {
      themeCompat = nextThemeCompat;
    } else if (nextThemeCompat && typeof nextThemeCompat === 'object') {
      extraOpts = nextThemeCompat;
      if (typeof extraOpts.themeCompat === 'boolean') themeCompat = extraOpts.themeCompat;
    }
    if (typeof extraOpts.keepNativeTopBar === 'boolean') {
      keepNativeTopBar = extraOpts.keepNativeTopBar;
    }
    if (keepNativeTopBar && nativeDrawer.isOpen()) {
      nativeDrawer.close();
    }
    applyBodyAttributes();
    persistAllSettings();
    hudLayer.syncUi();
    stageBus.emit('perf:updated', getPerformanceState());
    return { themeCompat, keepNativeTopBar };
  }

  function getTelemetry() {
    const streamStats = streamInterceptor.getTelemetry();
    const vhStats = virtualHistory.getStats();
    return {
      stageEnabled,
      layoutMode,
      perfTier,
      themeCompat,
      keepNativeTopBar,
      showHudPill,
      fpsCap: canvasStage.getFpsCap(),
      streamHz: streamInterceptor.getStreamHz(),
      dprCap: canvasStage.getDprCap(),
      tailSize: tailWindow.getTailSize(),
      overscan: virtualHistory.getOverscan(),
      domMesCount: tailWindow.getActiveDomMesCount(),
      activeMesCount: vhStats.activeCount ?? tailWindow.getActiveDomMesCount(),
      frozenMesCount: vhStats.frozenCount ?? 0,
      unloadedMesCount: vhStats.unloadedCount ?? 0,
      virtualPoolSize: vhStats.renderedPoolSize,
      virtualTotalCount: vhStats.totalFloors ?? vhStats.cutoffIndex,
      totalVirtualHeight: vhStats.totalVirtualHeight,
      maxAnchorDriftPx: vhStats.maxAnchorDriftPx ?? 0,
      pinnedFloors: [...tailWindow.getPinnedMesIds()],
      skippedReflows: streamStats.skippedReflows,
      coalescedChunks: streamStats.coalescedChunks,
      totalChunks: streamStats.totalChunks,
      finalRenders: streamStats.finalRenders,
      streamPatched: streamInterceptor.isPatched(),
      fps: canvasStage.getFps(),
      ambient: canvasStage.isAmbientAnimated(),
      canvasEnabled: canvasStage.isCanvasEnabled(),
      drawerOpen: nativeDrawer.isOpen(),
    };
  }

  function setHudPillVisible(visible) {
    showHudPill = Boolean(visible);
    applyBodyAttributes();
    persistAllSettings();
    hudLayer.syncUi();
    settingsPanel.syncAll();
    return showHudPill;
  }

  const settingsPanel = createSettingsPanel({
    bridge,
    stageBus,
    getState: getPerformanceState,
    onToggleStageMode: () => toggleStageMode(undefined, { reprintNativeChat: true }),
    onToggleHudPill: (vis) => setHudPillVisible(vis),
    onSelectChipModel: (chipId) => setChipModel(chipId),
    onRedetectHardware: () => resetAutoHardwareTier(),
    onSelectTier: (tid) => applyPerformanceTier(tid),
    onOpenDiagnostics: (options) => createDiagnosticViews(ensureTelemetryAgent(), options),
    onUpdatePerfConfig: (partial) => updatePerformanceConfig(partial),
    onUpdateThemeCompat: (opts) => setThemeCompat(opts),
  });

  const hudLayer = createHudLayer({
    bridge,
    stageBus,
    isStageEnabled: () => stageEnabled,
    onToggleStageMode: () => toggleStageMode(undefined, { reprintNativeChat: true }),
    getLayoutMode: () => layoutMode,
    onSelectLayoutMode: (nextMode) => setLayoutMode(nextMode),
    onToggleDrawer: () => nativeDrawer.toggle(),
    getTailSize: () => tailWindow.getTailSize(),
    onChangeTailSize: (nextK) => {
      autoHardwareTier = false;
      const k = tailWindow.setTailSize(nextK);
      perfConfig = clampPerfConfig({ ...perfConfig, tailSize: k });
      persistAllSettings();
      settingsPanel.syncAll();
    },
    isAmbientAnimated: () => canvasStage.isAmbientAnimated(),
    onToggleAmbient: (active) => {
      autoHardwareTier = false;
      if (active && !canvasStage.isCanvasEnabled()) {
        canvasStage.setCanvasEnabled(true);
        perfConfig.canvasEnabled = true;
      }
      const state = canvasStage.setAmbientAnimation(active);
      perfConfig = clampPerfConfig({ ...perfConfig, ambientAnimated: state });
      persistAllSettings();
      settingsPanel.syncAll();
    },
    isThemeCompat: () => themeCompat,
    onToggleThemeCompat: () => setThemeCompat(!themeCompat),
    getPerfBadgeLabel: () => (PERFORMANCE_TIERS[perfTier] || PERFORMANCE_TIERS.custom).shortBadge,
    onOpenPerfSettings: () => settingsPanel.toggleModal(),
    isKeepNativeTopBar: () => keepNativeTopBar,
    isHudPillVisible: () => showHudPill,
    getPillPosition: () => pillPosition,
    onMovePill(point) { pillPosition = point; persistLocalPerfSettings(); },
    onHidePill: () => setHudPillVisible(false),
    onOpenDiagnostics: () => settingsPanel.openModal('tw'),
    getTelemetrySnapshot: getTelemetry,
  });

  function setLayoutMode(nextMode) {
    if (!VALID_LAYOUTS.has(nextMode)) return layoutMode;
    layoutMode = nextMode;
    persistAccountSettings({ layoutMode });
    applyBodyAttributes();
    hudLayer.syncUi();
    if (stageEnabled) {
      virtualHistory.renderNow();
    }
    stageBus.emit('stage:layout', { layoutMode });
    return layoutMode;
  }

  function anchorScrollToBottom() {
    const scrollBox = bridge.getChatElement() || bridge.getSheldElement();
    if (!scrollBox) return;
    const targetBottom = Math.max(
      scrollBox.scrollHeight || 0,
      virtualHistory.getStats().totalVirtualHeight || 0,
    );
    if (targetBottom > 0) {
      scrollBox.scrollTop = targetBottom;
    }
  }

  function enableStageMode({ persist = true } = {}) {
    stageEnabled = true;
    if (persist) persistAccountSettings({ enabled: true });
    applyBodyAttributes();

    canvasStage.enable();
    nativeDrawer.enable();
    streamInterceptor.install();

    const boundary = tailWindow.enable();
    virtualHistory.enable(boundary.cutoffIndex);
    anchorScrollToBottom();
    hudLayer.mount();
    hudLayer.syncUi();
    settingsPanel.syncAll();

    stageBus.emit('stage:enabled', { enabled: true, boundary });
    return true;
  }

  function keepUnsavedHistory() {
    const id = tailWindow.getOutsideEditor();
    if (id === null) return false;
    const message = '第 ' + id + ' 楼还有草稿，超出酒馆原生加载范围。请先保存或取消编辑，再关闭超频。';
    const toast = bridge.getWindow()?.toastr;
    if (toast?.warning) toast.warning(message);
    else console.warn(message);
    virtualHistory.scrollToFloor(id);
    hudLayer.syncUi();
    settingsPanel.syncAll();
    return true;
  }

  function disableStageMode({ reprintNativeChat = true, persist = true } = {}) {
    if (reprintNativeChat && keepUnsavedHistory()) return true;
    streamInterceptor.finishActiveStream().catch(console.warn);
    stageEnabled = false;
    if (persist) persistAccountSettings({ enabled: false });

    nativeDrawer.disable();
    virtualHistory.disable();
    tailWindow.disable({ reprintNativeChat });
    canvasStage.disable();

    applyBodyAttributes();
    hudLayer.syncUi();
    settingsPanel.syncAll();

    stageBus.emit('stage:enabled', { enabled: false });
    return false;
  }

  function toggleStageMode(forceState, opts = {}) {
    const target = typeof forceState === 'boolean' ? forceState : !stageEnabled;
    return target ? enableStageMode(opts) : disableStageMode(opts);
  }

  function bindGlobalStLifecycle() {
    const evSource = bridge.getEventSource();
    const evTypes = bridge.getEventTypes();
    if (!evSource || typeof evSource.on !== 'function') return;

    const subscribe = (eventName, fn) => {
      if (!eventName) return;
      evSource.on(eventName, fn);
      eventCleanups.push(() => {
        if (typeof evSource.removeListener === 'function') {
          evSource.removeListener(eventName, fn);
        } else if (typeof evSource.off === 'function') {
          evSource.off(eventName, fn);
        }
      });
    };

    subscribe(evTypes.CHAT_CHANGED, () => {
      if (telemetryAgent) {
        telemetryAgent.lastLifecycleReport = null;
        telemetryAgent.resetLifecycle?.();
      }
      virtualHistory.resetAll();
      if (stageEnabled) {
        anchorScrollToBottom();
      }
      hudLayer.syncUi();
    });

    subscribe(evTypes.MESSAGE_EDITED, (mesId) => {
      if (mesId !== undefined) virtualHistory.invalidateFloor(mesId);
    });

    subscribe(evTypes.MESSAGE_SWIPED, (mesId) => {
      if (mesId !== undefined) virtualHistory.invalidateFloor(mesId);
    });

    subscribe(evTypes.APP_READY, () => {
      settingsPanel.mountInlineExtensionSettings();
      if (stageEnabled) {
        tailWindow.pruneChatTail();
        anchorScrollToBottom();
        hudLayer.syncUi();
      }
    });
  }

  async function init() {
    if (initialized) return host;
    await bridge.init();

    // Re-probe SillyDroid DOM theme attribute in case `sillydroid-android-host` mounted `data-sillydroid-theme` right before init
    if (!options.hardwareProfile) {
      const latestSd = detectSillyDroidHost(bridge.getWindow(), bridge.getDocument());
      if (latestSd.detected && (!hardwareProfile?.sillyDroid?.detected || latestSd.activeTheme !== hardwareProfile?.sillyDroid?.activeTheme)) {
        hardwareProfile = detectDeviceHardware(bridge.getWindow(), bridge.getDocument());
      }
    }

    const extSettings = bridge.getExtensionSettings();
    const existingSaved = (extSettings && typeof extSettings === 'object')
      ? ((extSettings[EXTENSION_NAME] && typeof extSettings[EXTENSION_NAME] === 'object' ? extSettings[EXTENSION_NAME] : null)
        || (extSettings[LEGACY_EXTENSION_NAME] && typeof extSettings[LEGACY_EXTENSION_NAME] === 'object' ? extSettings[LEGACY_EXTENSION_NAME] : null))
      : null;

    if (existingSaved) {
      if (VALID_LAYOUTS.has(existingSaved.layoutMode)) {
        layoutMode = existingSaved.layoutMode;
      }
      if (typeof existingSaved.themeCompat === 'boolean') {
        themeCompat = existingSaved.themeCompat;
      } else if (options.initialThemeCompat === undefined && hardwareProfile?.sillyDroid?.activeTheme) {
        themeCompat = true;
      }
      if (typeof existingSaved.keepNativeTopBar === 'boolean') {
        keepNativeTopBar = existingSaved.keepNativeTopBar;
      }
      if (typeof existingSaved.showHudPill === 'boolean') {
        showHudPill = existingSaved.showHudPill;
      }
    } else if (options.initialThemeCompat === undefined && hardwareProfile?.sillyDroid?.activeTheme) {
      themeCompat = true;
    }

    const deviceSaved = readLocalPerfSettings();
    if (deviceSaved) {
      const pos = deviceSaved.pillPosition;
      if (Number.isFinite(pos?.x) && Number.isFinite(pos?.y)) pillPosition = pos;
      const resolved = resolveChipSelection(deviceSaved.chipSelectionId, hardwareProfile);
      chipSelectionId = resolved.chipSelectionId;
      autoHardwareTier = deviceSaved.autoHardwareTier === true && chipSelectionId === 'auto';
      perfTier = PERFORMANCE_TIERS[deviceSaved.perfTier] ? deviceSaved.perfTier : resolved.recommendedTier;
      perfConfig = deviceSaved.perfConfig && typeof deviceSaved.perfConfig === 'object'
        ? clampPerfConfig(deviceSaved.perfConfig)
        : getTierPresetConfig(perfTier);
    }
    if (autoHardwareTier) {
      perfTier = resolveChipSelection('auto', hardwareProfile).recommendedTier;
      perfConfig = getTierPresetConfig(perfTier);
    }

    const saved = readPersistedSettings();
    applyPerfConfigToSubsystems();
    persistAllSettings();

    ensureTelemetryAgent();
    hudLayer.mount();
    settingsPanel.mount();
    streamInterceptor.install();
    bindGlobalStLifecycle();

    const shouldEnable = options.autoEnable !== undefined
      ? Boolean(options.autoEnable)
      : (saved ? saved.enabled !== false : true);

    if (shouldEnable) {
      enableStageMode();
    } else {
      hudLayer.syncUi();
    }

    const win = bridge.getWindow();
    if (win && typeof win === 'object') {
      win.STOverclockingEngine = host;
      win.STStageHost = host;
    }

    initialized = true;
    return host;
  }

  function destroy() {
    if (keepUnsavedHistory()) return false;
    while (eventCleanups.length > 0) {
      const fn = eventCleanups.pop();
      try {
        fn();
      } catch {
        // Ignore
      }
    }
    streamInterceptor.finishActiveStream().catch(console.warn);
    streamInterceptor.destroy();
    virtualHistory.destroy();
    tailWindow.uninstall();
    nativeDrawer.destroy();
    canvasStage.destroy();
    hudLayer.destroy();
    settingsPanel.destroy();
    if (telemetryAgent) {
      telemetryAgent.destroy();
      telemetryAgent = null;
    }

    stageEnabled = false;
    initialized = false;
    applyBodyAttributes({ destroying: true });
    stageBus.clear();

    const win = bridge.getWindow();
    if (win?.STOverclockingEngine === host) {
      delete win.STOverclockingEngine;
    }
    if (win?.STStageHost === host) {
      delete win.STStageHost;
    }
  }

  const host = {
    version: EXTENSION_VERSION,
    bus: stageBus,
    bridge,
    streamInterceptor,
    tailWindow,
    virtualHistory,
    canvasStage,
    hudLayer,
    nativeDrawer,
    settingsPanel,

    init,
    destroy,
    uninstall: destroy,

    // Mode, Theme Compatibility & Layout API
    enableStageMode,
    disableStageMode,
    toggleStageMode,
    isStageModeEnabled: () => stageEnabled,
    setLayoutMode,
    getLayoutMode: () => layoutMode,
    setThemeCompat,
    isThemeCompatEnabled: () => themeCompat,
    isKeepNativeTopBarEnabled: () => keepNativeTopBar,
    setHudPillVisible,
    isHudPillVisible: () => showHudPill,

    // Hardware Chip Auto-Profiler, SillyDroid Host Status & Performance Budget Tier API
    detectHardware: () => {
      hardwareProfile = detectDeviceHardware(bridge.getWindow(), bridge.getDocument());
      return { ...hardwareProfile };
    },
    getHardwareProfile: () => ({ ...hardwareProfile }),
    getSillyDroidStatus: () => ({
      ...(hardwareProfile?.sillyDroid || detectSillyDroidHost(bridge.getWindow(), bridge.getDocument())),
    }),
    applyPerformanceTier,
    setChipModel,
    resetAutoHardwareTier,
    updatePerformanceConfig,
    getPerformanceState,
    openSettings: tab => settingsPanel.openModal(tab),
    closeSettings: () => settingsPanel.closeModal(),

    // Public Canvas Stage API (`window.STStageHost`)
    setLayer: (name, cfg) => canvasStage.setLayer(name, cfg),
    getLayer: (name) => canvasStage.getLayer(name),
    clearLayer: (name) => canvasStage.clearLayer(name),
    onStreamTag: (tag, fn) => canvasStage.onStreamTag(tag, fn),
    getCanvas: () => canvasStage.getCanvas(),
    setAmbientAnimation: (active) => {
      const st = canvasStage.setAmbientAnimation(active);
      perfConfig = clampPerfConfig({ ...perfConfig, ambientAnimated: st });
      autoHardwareTier = false;
      persistAllSettings();
      settingsPanel.syncAll();
      return st;
    },
    setMood: (mood) => canvasStage.setMood(mood),

    // Active Tail & Virtual History API
    setTailSize: (k) => {
      const nextK = tailWindow.setTailSize(k);
      perfConfig = clampPerfConfig({ ...perfConfig, tailSize: nextK });
      autoHardwareTier = false;
      persistAllSettings();
      settingsPanel.syncAll();
      return nextK;
    },
    getTailSize: () => tailWindow.getTailSize(),
    setOverscan: (n) => {
      const nextO = virtualHistory.setOverscan(n);
      perfConfig = clampPerfConfig({ ...perfConfig, overscan: nextO });
      autoHardwareTier = false;
      persistAllSettings();
      settingsPanel.syncAll();
      return nextO;
    },
    getOverscan: () => virtualHistory.getOverscan(),
    pruneChatTail: (opts) => tailWindow.pruneChatTail(opts),
    hydrateFloor: (mesId, opts) => tailWindow.hydrateFloor(mesId, opts),
    dehydrateFloor: (mesId) => tailWindow.dehydrateFloor(mesId),
    scrollToFloor: (mesId) => virtualHistory.scrollToFloor(mesId),

    // Native Settings Slide-Over Drawer API
    openDrawer: () => nativeDrawer.open(),
    closeDrawer: () => nativeDrawer.close(),
    toggleDrawer: () => nativeDrawer.toggle(),

    // Telemetry, TW 6-Digit PIN Pairing, Real-Device Screenshot & A/B Thermal Benchmark
    getTelemetry,
    getTelemetryAgent: () => ensureTelemetryAgent(),
    openDiagnostics: () => settingsPanel.openModal('tw'),
    openLifecycle: () => settingsPanel.openModal('lifecycle'),
    exportDiagnosticBundle: () => ensureTelemetryAgent().exportDiagnosticBundle(),
    pairWithTwHub: (opts) => ensureTelemetryAgent().pairWithTwHub(opts),
    disconnectTwHub: () => ensureTelemetryAgent().disconnectTwHub(),
    captureScreenshot: (opts) => ensureTelemetryAgent().captureAndSendScreenshot(opts),
    runAbComparison: (opts) => ensureTelemetryAgent().runAndSendAbComparison(opts),
  };

  return host;
}

let singletonHost = null;

/**
 * Idempotent singleton initializer used by SillyTavern's extension loader.
 * @param {object} [options]
 */
export async function initStageHost(options = {}) {
  if (!singletonHost) {
    singletonHost = createStageHost(options);
  }
  return singletonHost.init();
}

// Auto-boot ONLY inside a real browser SillyTavern DOM environment (never during Node imports)
if (
  typeof window !== 'undefined'
  && typeof document !== 'undefined'
  && !window.__ST_OVERCLOCKING_ENGINE_DISABLE_AUTOBOOT__
  && !window.__ST_STAGE_HOST_DISABLE_AUTOBOOT__
) {
  const bootWhenDomReady = () => {
    if (document.getElementById('chat') || document.getElementById('sheld')) {
      initStageHost().catch((err) => {
        console.error('[ST-Overclocking Engine] Initialization failed:', err);
      });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootWhenDomReady, { once: true });
  } else {
    bootWhenDomReady();
  }
}

export {
  StageEventBus,
  StreamTagExtractor,
  parseTagAttributes,
  createBridge,
  buildScriptJsCandidates,
  buildPowerUserCandidates,
  DEFAULT_EVENT_TYPES,
  PERFORMANCE_TIERS,
  CHIP_CATALOG,
  clampPerfConfig,
  getTierPresetConfig,
  cleanGpuRendererString,
  detectSillyDroidHost,
  classifyHardware,
  detectDeviceHardware,
  resolveChipSelection,
  patchStreamingPrototype,
  createStreamInterceptor,
  createFastStreamDomView,
  syncChatMessageMemory,
  createTailWindow,
  clampTailSize,
  getDirectMesChildren,
  createVirtualHistory,
  FenwickHeightIndex,
  stripHeavySandboxContent,
  sanitizeFormattedVirtualHtml,
  createCanvasStage,
  createHudLayer,
  LAYOUT_MODES,
  createNativeDrawer,
  createSettingsPanel,
  StageTelemetryAgent,
  createTelemetryAgent,
  renderDiagnosticsModal,
  sanitizePayload,
  captureViewportScreenshot,
  captureViewportLayoutMap,
  runAutomatedAbComparison,
  CLOUD_TAVERN_LAN_NOTICE,
};
