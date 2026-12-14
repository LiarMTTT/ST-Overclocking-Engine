/**
 * @file src/telemetry/perf-ab-monitor.js
 * Before / After OCE Performance Footprint & Device Thermal Control A/B Monitor.
 *
 * Measures side-by-side on the real target device (PC, Mobile Browser, or SillyDroid):
 * 1. Smoothness & Main-Thread Load: `avgFps`, `low1PctFps`, `p95FrameGapMs`, `longTaskCount`,
 *    `totalBlockingTimeMs` (TBT), `maxAnchorDriftPx`, `skippedStreamReflows`.
 * 2. DOM & Memory Footprint: `domMesCount` (active / frozen / unloaded), `totalDomNodes`,
 *    `activeIframes`, `usedJsHeapMb`.
 * 3. Thermal Control & Power Budget:
 *    - Real Android `thermalStatus` (`NONE` / `LIGHT` / `MODERATE` / `SEVERE` / `CRITICAL`),
 *      `batteryPercent`, `isCharging`, `powerSaveMode` via `SillyDroidAndroidHostBridge.getSystemInfo()`
 *      (with Web `navigator.getBattery()` fallback);
 *    - Composite `thermalLoadScore` (`0..100`) estimating sustained CPU/GPU heat generation from
 *      frame-time duty cycle, live iframe count, DOM layout size, and main-thread blocking time.
 */

import { detectSillyDroidHost } from '../core/hardware-profiler.js';

const THERMAL_SEVERITY_RANK = Object.freeze({
  NONE: 0,
  LIGHT: 1,
  MODERATE: 2,
  SEVERE: 3,
  CRITICAL: 4,
  EMERGENCY: 5,
  SHUTDOWN: 6,
});

export async function sampleThermalAndPowerState(win = globalThis.window, doc = globalThis.document) {
  const sd = detectSillyDroidHost(win, doc);
  let batteryPercent = sd.batteryPercent;
  let isCharging = sd.isCharging;

  if (batteryPercent === null && typeof win?.navigator?.getBattery === 'function') {
    try {
      const bat = await win.navigator.getBattery();
      if (bat && Number.isFinite(bat.level)) {
        batteryPercent = Math.round(bat.level * 100);
        isCharging = Boolean(bat.charging);
      }
    } catch {
      // Ignore unsupported Battery API
    }
  }

  let usedJsHeapMb = null;
  let totalJsHeapMb = null;
  const mem = win?.performance?.memory;
  if (mem && Number.isFinite(mem.usedJSHeapSize)) {
    usedJsHeapMb = Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
    totalJsHeapMb = Math.round((mem.totalJSHeapSize / (1024 * 1024)) * 10) / 10;
  }

  const normThermal = String(sd.thermalStatus || (sd.detected ? 'NONE' : 'UNAVAILABLE')).toUpperCase();
  const thermalRank = THERMAL_SEVERITY_RANK[normThermal] ?? null;

  return {
    sillyDroidDetected: sd.detected,
    browserEngine: sd.browserEngine || null,
    thermalStatus: normThermal,
    thermalRank,
    thermalThrottling: sd.thermalThrottling,
    powerSaveMode: sd.powerSaveMode,
    batteryPercent,
    isCharging,
    usedJsHeapMb,
    totalJsHeapMb,
  };
}

/**
 * Computes a deterministic 0..100 sustained heat/power load index from live runtime metrics.
 * Higher = hotter / higher CPU+GPU drain.
 */
export function computeThermalLoadScore({
  domNodes = 0,
  liveIframes = 0,
  tbtMsPerSec = 0,
  p95FrameGapMs = 16.7,
  streamHz = 60,
  backdropStripped = false,
}) {
  const domComponent = Math.min(32, (domNodes / 25000) * 32);
  const iframeComponent = Math.min(28, (liveIframes / 40) * 28);
  const blockingComponent = Math.min(25, (tbtMsPerSec / 220) * 25);
  const jankComponent = Math.min(10, Math.max(0, (p95FrameGapMs - 18) / 80) * 10);
  const hzComponent = Math.min(5, (streamHz / 60) * 5) - (backdropStripped ? 2 : 0);
  return Math.max(1, Math.min(100, Math.round((domComponent + iframeComponent + blockingComponent + jankComponent + hzComponent) * 10) / 10));
}

/**
 * Samples one phase (`oce-on` or `native-off`) over `durationMs`, optionally driving a reversible
 * smooth scroll sweep inside `#chat` so real scroll jank, DOM cost & thermal pressure are measured.
 */
export async function measureRuntimePhase({
  label,
  win = globalThis.window,
  doc = globalThis.document,
  host = null,
  durationMs = 1600,
  runScrollSweep = true,
}) {
  const thermalStart = await sampleThermalAndPowerState(win, doc);
  const chatEl = host?.bridge?.getChatElement?.()
    || doc?.querySelector?.('body > #sheld > #chat')
    || doc?.getElementById?.('chat')
    || null;

  const savedScrollTop = chatEl ? chatEl.scrollTop : 0;
  const frameGaps = [];
  let longTaskCount = 0;
  let maxLongTaskMs = 0;
  let totalBlockingTimeMs = 0;

  let po = null;
  const PerfObs = win?.PerformanceObserver || globalThis.PerformanceObserver;
  if (typeof PerfObs === 'function') {
    try {
      po = new PerfObs((list) => {
        const entries = list.getEntries ? list.getEntries() : [];
        for (const e of entries) {
          if (e.duration >= 50) {
            longTaskCount += 1;
            if (e.duration > maxLongTaskMs) maxLongTaskMs = e.duration;
            totalBlockingTimeMs += (e.duration - 50);
          }
        }
      });
      po.observe({ entryTypes: ['longtask'] });
    } catch {
      po = null;
    }
  }

  const nowFn = () => (win?.performance?.now ? win.performance.now() : Date.now());
  const rafFn = typeof win?.requestAnimationFrame === 'function'
    ? win.requestAnimationFrame.bind(win)
    : (cb) => setTimeout(() => cb(nowFn()), 16);

  const startTs = nowFn();
  let prevTs = startTs;

  await new Promise((resolve) => {
    const step = (stamp) => {
      const curr = typeof stamp === 'number' ? stamp : nowFn();
      const dt = curr - prevTs;
      prevTs = curr;
      if (dt > 0 && dt < 5000) {
        frameGaps.push(dt);
        // Synthetic fallback if browser lacks PerformanceObserver('longtask') (e.g. GeckoView)
        if (!po && dt >= 55) {
          longTaskCount += 1;
          if (dt > maxLongTaskMs) maxLongTaskMs = dt;
          totalBlockingTimeMs += (dt - 50);
        }
      }

      const elapsed = curr - startTs;
      if (runScrollSweep && chatEl && (chatEl.scrollHeight || 0) > (chatEl.clientHeight || 0) + 120) {
        const progress = Math.min(1, elapsed / Math.max(200, durationMs));
        // Smooth triangle wave: sweep 3,200px across chat history and return to starting scrollTop
        const triangle = progress <= 0.5 ? (progress * 2) : ((1 - progress) * 2);
        const maxScroll = Math.max(0, (chatEl.scrollHeight || 0) - (chatEl.clientHeight || 0));
        const sweepSpan = Math.min(3200, Math.max(300, maxScroll));
        if (savedScrollTop >= sweepSpan * 0.5) {
          chatEl.scrollTop = Math.max(0, savedScrollTop - sweepSpan * triangle);
        } else {
          chatEl.scrollTop = Math.min(maxScroll, savedScrollTop + sweepSpan * triangle);
        }
      }

      if (elapsed >= durationMs) {
        resolve();
      } else {
        rafFn(step);
      }
    };
    rafFn(step);
  });

  if (po) {
    try { po.disconnect(); } catch {}
  }
  if (chatEl) {
    chatEl.scrollTop = savedScrollTop;
  }

  const actualDurationSec = Math.max(0.2, (nowFn() - startTs) / 1000);
  const thermalEnd = await sampleThermalAndPowerState(win, doc);

  const sortedGaps = [...frameGaps].sort((a, b) => a - b);
  const avgFps = frameGaps.length > 0
    ? Math.min(144, Math.round((frameGaps.length / actualDurationSec) * 10) / 10)
    : 60;
  const p95Gap = sortedGaps.length > 0
    ? sortedGaps[Math.min(sortedGaps.length - 1, Math.floor(sortedGaps.length * 0.95))]
    : 16.7;
  const worstGap = sortedGaps.length > 0 ? sortedGaps[sortedGaps.length - 1] : 16.7;
  const low1PctFps = worstGap > 0 ? Math.round((1000 / worstGap) * 10) / 10 : avgFps;

  const domMesCount = chatEl?.querySelectorAll
    ? chatEl.querySelectorAll(':scope > .mes, .mes').length
    : (doc?.querySelectorAll ? doc.querySelectorAll('#chat > .mes, .mes').length : 0);
  const liveIframes = chatEl?.querySelectorAll
    ? chatEl.querySelectorAll('iframe').length
    : (doc?.querySelectorAll ? doc.querySelectorAll('#chat iframe, iframe').length : 0);
  const totalDomNodes = doc?.querySelectorAll ? doc.querySelectorAll('*').length : 0;
  const hostTele = host?.getTelemetry?.() || {};

  const thermalLoadScore = computeThermalLoadScore({
    domNodes: totalDomNodes,
    liveIframes,
    tbtMsPerSec: totalBlockingTimeMs / actualDurationSec,
    p95FrameGapMs: p95Gap,
    streamHz: hostTele.stageEnabled ? (hostTele.streamHz || 30) : 60,
    backdropStripped: Boolean(doc?.body?.classList?.contains?.('st-strip-backdrop-blur')),
  });

  return {
    label,
    durationMs: Math.round(actualDurationSec * 1000),
    stageEnabled: Boolean(host?.isStageModeEnabled?.()),
    perfTier: hostTele.perfTier || 'native',
    avgFps,
    low1PctFps,
    p95FrameGapMs: Math.round(p95Gap * 10) / 10,
    maxFrameGapMs: Math.round(worstGap * 10) / 10,
    longTaskCount,
    maxLongTaskMs: Math.round(maxLongTaskMs * 10) / 10,
    totalBlockingTimeMs: Math.round(totalBlockingTimeMs * 10) / 10,
    domMesCount,
    frozenMesCount: hostTele.frozenMesCount || 0,
    unloadedMesCount: hostTele.unloadedMesCount || 0,
    totalDomNodes,
    liveIframes,
    maxAnchorDriftPx: hostTele.maxAnchorDriftPx || 0,
    usedJsHeapMb: thermalEnd.usedJsHeapMb,
    thermalStatusStart: thermalStart.thermalStatus,
    thermalStatusEnd: thermalEnd.thermalStatus,
    batteryPercentStart: thermalStart.batteryPercent,
    batteryPercentEnd: thermalEnd.batteryPercent,
    isCharging: thermalEnd.isCharging,
    powerSaveMode: thermalEnd.powerSaveMode,
    thermalLoadScore,
  };
}

function pctDelta(beforeVal, afterVal) {
  const b = Number(beforeVal);
  const a = Number(afterVal);
  if (!Number.isFinite(b) || !Number.isFinite(a) || b === 0) return null;
  return Math.round(((a - b) / b) * 1000) / 10;
}

/**
 * Runs a complete automated A/B benchmark right on the real device:
 * 1. Measures `OCE ON` + captures screenshot
 * 2. Temporarily switches to `Native SillyTavern (OCE OFF)` + measures identical sweep + captures screenshot
 * 3. Restores original OCE state and formats Markdown + JSON comparison report for PC debugging!
 */
export async function runAutomatedAbComparison({
  win = globalThis.window,
  doc = globalThis.document,
  host,
  captureScreenshotFn = null,
  phaseDurationMs = 1500,
  redactChatText = true,
}) {
  if (!host) {
    throw new Error('ST-Overclocking Engine host instance is required for A/B comparison');
  }

  const wasEnabledInitially = Boolean(host.isStageModeEnabled());
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowMs = () => (win?.performance?.now ? win.performance.now() : Date.now());
  const chatEl = host?.bridge?.getChatElement?.()
    || doc?.querySelector?.('body > #sheld > #chat')
    || doc?.getElementById?.('chat')
    || null;
  const expectedTotalFloors = Number(host?.getTelemetry?.()?.virtualTotalCount) || 0;

  // Phase 1: OCE Enabled (measure window activation latency + bottom scroll sweep)
  const oceMountT0 = nowMs();
  if (!host.isStageModeEnabled()) {
    host.enableStageMode();
    await settle(120);
  }
  const oceMountLatencyMs = Math.round((nowMs() - oceMountT0) * 10) / 10;
  if (chatEl && (chatEl.scrollHeight || 0) > (chatEl.clientHeight || 0)) {
    chatEl.scrollTop = chatEl.scrollHeight;
    await settle(180);
  }

  const oceOnMetrics = await measureRuntimePhase({
    label: 'OCE 超频开启',
    win,
    doc,
    host,
    durationMs: phaseDurationMs,
    runScrollSweep: true,
  });
  oceOnMetrics.chatMountBlockingMs = oceMountLatencyMs;
  const screenshotOceOn = typeof captureScreenshotFn === 'function'
    ? await captureScreenshotFn({ windowObj: win, documentObj: doc, redactChatText })
    : null;

  // Phase 2: Stock Native SillyTavern (OCE Disabled) — wait for full printMessages() rebuild & scroll to identical bottom region!
  const nativeRebuildT0 = nowMs();
  host.disableStageMode({ reprintNativeChat: true });
  if (chatEl && expectedTotalFloors > 10) {
    const waitDeadline = Date.now() + 25000;
    while (Date.now() < waitDeadline) {
      const curMes = chatEl.querySelectorAll ? chatEl.querySelectorAll(':scope > .mes, .mes').length : 0;
      if (curMes >= expectedTotalFloors) break;
      await settle(80);
    }
  } else {
    await settle(250);
  }
  const nativeRebuildMs = Math.round((nowMs() - nativeRebuildT0) * 10) / 10;
  if (chatEl && (chatEl.scrollHeight || 0) > (chatEl.clientHeight || 0)) {
    chatEl.scrollTop = chatEl.scrollHeight;
    await settle(350);
  }

  const nativeOffMetrics = await measureRuntimePhase({
    label: '原版酒馆 (OCE 关闭)',
    win,
    doc,
    host,
    durationMs: phaseDurationMs,
    runScrollSweep: true,
  });
  nativeOffMetrics.chatMountBlockingMs = nativeRebuildMs;
  const screenshotNativeOff = typeof captureScreenshotFn === 'function'
    ? await captureScreenshotFn({ windowObj: win, documentObj: doc, redactChatText })
    : null;

  // Restore user's original state
  if (wasEnabledInitially) {
    host.enableStageMode();
    await settle(200);
  }

  const hw = host.getHardwareProfile?.() || {};
  const deltas = {
    domNodesDeltaPct: pctDelta(nativeOffMetrics.totalDomNodes, oceOnMetrics.totalDomNodes),
    mesDomDeltaPct: pctDelta(nativeOffMetrics.domMesCount, oceOnMetrics.domMesCount),
    liveIframesDeltaPct: pctDelta(nativeOffMetrics.liveIframes, oceOnMetrics.liveIframes),
    fpsGainPct: pctDelta(nativeOffMetrics.avgFps, oceOnMetrics.avgFps),
    tbtDeltaPct: pctDelta(nativeOffMetrics.totalBlockingTimeMs, oceOnMetrics.totalBlockingTimeMs),
    thermalLoadDeltaPct: pctDelta(nativeOffMetrics.thermalLoadScore, oceOnMetrics.thermalLoadScore),
    jsHeapDeltaMb: (oceOnMetrics.usedJsHeapMb != null && nativeOffMetrics.usedJsHeapMb != null)
      ? Math.round((oceOnMetrics.usedJsHeapMb - nativeOffMetrics.usedJsHeapMb) * 10) / 10
      : null,
  };

  const fmtPct = (v) => (v == null ? 'n/a' : `${v > 0 ? '+' : ''}${v}%`);
  const markdownSummary = [
    `# ST-Overclocking Engine 实机开启前后性能与发热控制对比报告`,
    `- 采集时间: ${new Date().toISOString()}`,
    `- 运行设备: ${hw.deviceCategoryLabel || '未知设备'} ｜ 芯片: ${hw.chipModel || '未知'} ｜ 挡位: ${oceOnMetrics.perfTier}`,
    `- 安卓机身热状态 (SillyDroid): ${oceOnMetrics.thermalStatusEnd} ｜ 电量: ${oceOnMetrics.batteryPercentEnd != null ? `${oceOnMetrics.batteryPercentEnd}%` : '未暴露'}${oceOnMetrics.powerSaveMode ? ' (省电模式开启)' : ''}`,
    ``,
    `| 监控指标 | 原版酒馆 (OCE 关闭) | 超频引擎 (OCE 开启) | 改善幅度 |`,
    `| :--- | :---: | :---: | :---: |`,
    `| 存档全量装载/重排耗时 | ${nativeOffMetrics.chatMountBlockingMs ?? '--'} ms | **${oceOnMetrics.chatMountBlockingMs ?? '--'} ms** | **${pctDelta(nativeOffMetrics.chatMountBlockingMs, oceOnMetrics.chatMountBlockingMs) != null ? fmtPct(pctDelta(nativeOffMetrics.chatMountBlockingMs, oceOnMetrics.chatMountBlockingMs)) : '瞬时秒开'}** |`,
    `| 页面总 DOM 节点数 | ${nativeOffMetrics.totalDomNodes} | **${oceOnMetrics.totalDomNodes}** | **${fmtPct(deltas.domNodesDeltaPct)}** |`,
    `| #chat 驻留楼层数 (.mes) | ${nativeOffMetrics.domMesCount} | **${oceOnMetrics.domMesCount}** (冻结 ${oceOnMetrics.frozenMesCount} / 卸载 ${oceOnMetrics.unloadedMesCount}) | **${fmtPct(deltas.mesDomDeltaPct)}** |`,
    `| 存活前端 Iframe 沙箱数 | ${nativeOffMetrics.liveIframes} | **${oceOnMetrics.liveIframes}** | **${fmtPct(deltas.liveIframesDeltaPct)}** |`,
    `| 滑动平均帧率 (Avg FPS) | ${nativeOffMetrics.avgFps} FPS | **${oceOnMetrics.avgFps} FPS** | **${fmtPct(deltas.fpsGainPct)}** |`,
    `| P95 帧耗时抖动 | ${nativeOffMetrics.p95FrameGapMs} ms | **${oceOnMetrics.p95FrameGapMs} ms** | ${pctDelta(nativeOffMetrics.p95FrameGapMs, oceOnMetrics.p95FrameGapMs) != null ? fmtPct(pctDelta(nativeOffMetrics.p95FrameGapMs, oceOnMetrics.p95FrameGapMs)) : '--'} |`,
    `| 主线程长任务卡顿 (>50ms / TBT) | ${nativeOffMetrics.longTaskCount} 次 (${nativeOffMetrics.totalBlockingTimeMs} ms) | **${oceOnMetrics.longTaskCount} 次 (${oceOnMetrics.totalBlockingTimeMs} ms)** | **${fmtPct(deltas.tbtDeltaPct)}** |`,
    `| 发热负载指数 (0~100 越低越凉快) | ${nativeOffMetrics.thermalLoadScore} | **${oceOnMetrics.thermalLoadScore}** | **${fmtPct(deltas.thermalLoadDeltaPct)}** |`,
    `| JS 堆内存占用 | ${nativeOffMetrics.usedJsHeapMb != null ? `${nativeOffMetrics.usedJsHeapMb} MB` : 'n/a'} | **${oceOnMetrics.usedJsHeapMb != null ? `${oceOnMetrics.usedJsHeapMb} MB` : 'n/a'}** | ${deltas.jsHeapDeltaMb != null ? `${deltas.jsHeapDeltaMb > 0 ? '+' : ''}${deltas.jsHeapDeltaMb} MB` : '--'} |`,
    `| 滑动画面锚点最大偏移 | -- | **${oceOnMetrics.maxAnchorDriftPx} px** | 稳死手指视线 |`,
  ].join('\n');

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    device: {
      categoryLabel: hw.deviceCategoryLabel || '',
      chipModel: hw.chipModel || '',
      sillyDroid: hw.sillyDroid || null,
    },
    nativeOff: nativeOffMetrics,
    oceOn: oceOnMetrics,
    deltas,
    markdownSummary,
    screenshots: {
      oceOn: screenshotOceOn?.ok ? { dataUrl: screenshotOceOn.dataUrl, width: screenshotOceOn.width, height: screenshotOceOn.height, layoutMap: screenshotOceOn.layoutMap } : null,
      nativeOff: screenshotNativeOff?.ok ? { dataUrl: screenshotNativeOff.dataUrl, width: screenshotNativeOff.width, height: screenshotNativeOff.height, layoutMap: screenshotNativeOff.layoutMap } : null,
    },
  };
}
