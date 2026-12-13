/**
 * @file src/core/hardware-profiler.js
 * Zero-dependency PC, Mobile & SillyDroid Host SoC / GPU Chip Profiler and Performance Budget Tier Engine.
 *
 * Identifies Desktop GPUs (NVIDIA RTX/GTX, AMD Radeon RX/780M, Apple M1..M4, Intel Arc/Iris/UHD,
 * SwiftShader/LLVMpipe software renderers), Mobile SoCs (Qualcomm Snapdragon via Adreno 8xx/7xx/6xx/5xx,
 * MediaTek Dimensity via Immortalis/Mali, Apple A-series & M-series iPhone/iPad, Kirin/Exynos/Tensor),
 * and the SillyDroid co-located Android host (`window.SillyDroidAndroidHostBridge`, WebView + GeckoView,
 * Android battery/power-save/thermal telemetry).
 */

export const PERFORMANCE_TIERS = Object.freeze({
  ultra: Object.freeze({
    id: 'ultra',
    label: '🚀 旗舰满血 (120Hz)',
    shortBadge: '🚀 旗舰120Hz',
    fpsCap: 120,
    streamHz: 60,
    tailSize: 4,
    overscan: 6,
    dprCap: 2.0,
    canvasEnabled: true,
    ambientAnimated: false,
    backdropPolicy: 'strip',
    reduceMotion: false,
    description: '适合桌面独显与 Apple M Pro/Max：高刷 120Hz、活跃尾窗 K=4、预载 6 层、2x 高清画布。',
  }),
  high: Object.freeze({
    id: 'high',
    label: '⚡ 桌面/旗舰均衡 (60Hz)',
    shortBadge: '⚡ 均衡60Hz',
    fpsCap: 60,
    streamHz: 60,
    tailSize: 2,
    overscan: 4,
    dprCap: 1.75,
    canvasEnabled: true,
    ambientAnimated: false,
    backdropPolicy: 'strip',
    reduceMotion: false,
    description: '适合主流 PC 独显/强核显与骁龙 8 Gen 3 / 8 Elite / 天玑 9300+ / M系 iPad：满帧 60Hz、尾窗 K=2。',
  }),
  mobile: Object.freeze({
    id: 'mobile',
    label: '📱 移动畅玩温控 (45Hz)',
    shortBadge: '📱 移动45Hz',
    fpsCap: 45,
    streamHz: 30,
    tailSize: 2,
    overscan: 3,
    dprCap: 1.5,
    canvasEnabled: true,
    ambientAnimated: false,
    backdropPolicy: 'strip',
    reduceMotion: false,
    description: '适合主流手机与平板（骁龙 8 Gen 1~2 / 870 / 7+、天玑 8xxx、iPhone）：流式 30Hz 控温防掉帧，DPR 限 1.5 省显存。',
  }),
  eco: Object.freeze({
    id: 'eco',
    label: '🔋 省电续航 / 轻薄核显 (30Hz)',
    shortBadge: '🔋 省电30Hz',
    fpsCap: 30,
    streamHz: 20,
    tailSize: 1,
    overscan: 2,
    dprCap: 1.0,
    canvasEnabled: false,
    ambientAnimated: false,
    backdropPolicy: 'strip',
    reduceMotion: true,
    description: '适合轻薄办公核显本（Intel UHD）与中低端手机：30Hz 上限、流式 20Hz、尾窗 K=1、休眠背景画布与过渡动画。',
  }),
  potato: Object.freeze({
    id: 'potato',
    label: '🧊 极限救砖 / 云桌面 (15Hz)',
    shortBadge: '🧊 极限15Hz',
    fpsCap: 15,
    streamHz: 12,
    tailSize: 1,
    overscan: 1,
    dprCap: 1.0,
    canvasEnabled: false,
    ambientAnimated: false,
    backdropPolicy: 'strip',
    reduceMotion: true,
    description: '适合无显卡软渲染云桌面、老旧手机或 Termux 同机跑酒馆（≤4GB 内存）：极简 DOM 池与最低 CPU 唤醒频率。',
  }),
  custom: Object.freeze({
    id: 'custom',
    label: '🎛️ 自定义手动调控',
    shortBadge: '🎛️ 自定义',
    fpsCap: 60,
    streamHz: 60,
    tailSize: 2,
    overscan: 4,
    dprCap: 1.75,
    canvasEnabled: true,
    ambientAnimated: false,
    backdropPolicy: 'strip',
    reduceMotion: false,
    description: '按下方滑块与开关手动自由定制每一项帧率、流式频率与内存花销参数。',
  }),
});

export const CHIP_CATALOG = Object.freeze([
  { id: 'auto', group: '自动检测', label: '🔍 自动识别当前设备芯片 (推荐)', tier: null, deviceType: 'auto' },

  // PC Desktop & Laptop GPUs
  { id: 'pc-rtx-40-50', group: 'PC 桌面 / 游戏本', label: 'NVIDIA GeForce RTX 40 / 50 系列 (4060~5090)', tier: 'ultra', deviceType: 'pc' },
  { id: 'pc-rtx-20-30', group: 'PC 桌面 / 游戏本', label: 'NVIDIA GeForce RTX 20 / 30 系列 (2060~3090)', tier: 'ultra', deviceType: 'pc' },
  { id: 'pc-gtx-10-16', group: 'PC 桌面 / 游戏本', label: 'NVIDIA GTX 10 / 16 / MX 系列独显', tier: 'high', deviceType: 'pc' },
  { id: 'pc-amd-rx', group: 'PC 桌面 / 游戏本', label: 'AMD Radeon RX 6000 / 7000 / 9000 系列独显', tier: 'ultra', deviceType: 'pc' },
  { id: 'pc-amd-igpu', group: 'PC 轻薄本 / 掌机', label: 'AMD Radeon 780M / 880M / 890M / Vega 核显', tier: 'high', deviceType: 'pc' },
  { id: 'pc-apple-m-pro', group: 'Mac (Apple Silicon)', label: 'Apple M1~M4 Pro / Max / Ultra', tier: 'ultra', deviceType: 'pc' },
  { id: 'pc-apple-m-base', group: 'Mac (Apple Silicon)', label: 'Apple M1 / M2 / M3 / M4 标准版 (MacBook Air / mini)', tier: 'high', deviceType: 'pc' },
  { id: 'pc-intel-arc-xe', group: 'PC 轻薄本 / 掌机', label: 'Intel Arc 独显/核显 · Core Ultra · Iris Xe', tier: 'high', deviceType: 'pc' },
  { id: 'pc-intel-uhd', group: 'PC 轻薄本 / 办公机', label: 'Intel UHD / HD Graphics 办公核显', tier: 'eco', deviceType: 'pc' },
  { id: 'pc-software-vm', group: 'PC 云桌面 / 虚拟机', label: '无硬件显卡 / 远程云桌面软渲染 (SwiftShader)', tier: 'potato', deviceType: 'pc' },

  // Mobile & Tablet SoCs
  { id: 'mob-sd-8elite-8g3', group: '安卓手机 / 平板 (高通骁龙)', label: '骁龙 8 Elite / 骁龙 8 Gen 3 / 8s Gen 3 (Adreno 830/750)', tier: 'high', deviceType: 'mobile' },
  { id: 'mob-sd-8g2-8g1-7p', group: '安卓手机 / 平板 (高通骁龙)', label: '骁龙 8 Gen 2 / 8+ Gen 1 / 7+ Gen 2~3 (Adreno 740/730/725)', tier: 'mobile', deviceType: 'mobile' },
  { id: 'mob-sd-870-888', group: '安卓手机 / 平板 (高通骁龙)', label: '骁龙 888 / 870 / 865 / 7 Gen 系列 (Adreno 660/650/644)', tier: 'mobile', deviceType: 'mobile' },
  { id: 'mob-sd-6xx', group: '安卓手机 / 平板 (高通骁龙)', label: '骁龙 6 系 / 4 系中低端省电芯 (Adreno 619/610/5xx)', tier: 'eco', deviceType: 'mobile' },
  { id: 'mob-mtk-9400-9300', group: '安卓手机 / 平板 (联发科天玑)', label: '天玑 9400 / 9300 / 9200 旗舰 (Immortalis-G925/G720/G715)', tier: 'high', deviceType: 'mobile' },
  { id: 'mob-mtk-8xxx', group: '安卓手机 / 平板 (联发科天玑)', label: '天玑 9000 / 8400 / 8300 / 8200 / 8100 (Mali-G710/G610)', tier: 'mobile', deviceType: 'mobile' },
  { id: 'mob-mtk-midlow', group: '安卓手机 / 平板 (联发科天玑)', label: '天玑 7000 / 6000 / Helio G 系 (Mali-G68/G57/G52)', tier: 'eco', deviceType: 'mobile' },
  { id: 'mob-apple-m-ipad', group: '苹果 iPhone / iPad', label: 'iPad Pro / iPad Air (Apple M1 / M2 / M3 / M4)', tier: 'high', deviceType: 'tablet' },
  { id: 'mob-apple-a17-a18', group: '苹果 iPhone / iPad', label: 'iPhone 15 Pro / 16 / 17 系列 (A17 Pro / A18 / A18 Pro)', tier: 'high', deviceType: 'mobile' },
  { id: 'mob-apple-a15-a16', group: '苹果 iPhone / iPad', label: 'iPhone 13 / 14 / 15 标准版 & iPad mini (A15 / A16)', tier: 'mobile', deviceType: 'mobile' },
  { id: 'mob-apple-a14-old', group: '苹果 iPhone / iPad', label: 'iPhone 12 及更早机型 / 基础款 iPad (A14 及更早)', tier: 'eco', deviceType: 'mobile' },
  { id: 'mob-kirin-other', group: '安卓手机 / 平板 (麒麟/其他)', label: '华为麒麟 9000S / 9010 / 9020 · Exynos · Tensor', tier: 'mobile', deviceType: 'mobile' },
  { id: 'mob-sillydroid-auto', group: 'SillyDroid / 本地安卓宿主', label: 'SillyDroid 安卓同机宿主 (同机 Node + WebView/GeckoView 温控均衡)', tier: 'mobile', deviceType: 'mobile' },
  { id: 'mob-sillydroid-eco', group: 'SillyDroid / 本地安卓宿主', label: 'SillyDroid 安卓同机省电档 (长续航 / 省电模式 / 控温 30Hz)', tier: 'eco', deviceType: 'mobile' },
  { id: 'mob-low-ram', group: '低内存 / Termux 同机', label: '≤4GB 内存旧手机 / Termux 本地后台跑酒馆', tier: 'potato', deviceType: 'mobile' },
]);

export function clampPerfConfig(raw = {}) {
  const fpsRaw = Number(raw.fpsCap);
  const fpsCap = Number.isFinite(fpsRaw) ? Math.min(144, Math.max(15, Math.round(fpsRaw))) : 60;

  const hzRaw = Number(raw.streamHz);
  const streamHz = Number.isFinite(hzRaw) ? Math.min(60, Math.max(10, Math.round(hzRaw))) : 60;

  const tailRaw = Number(raw.tailSize);
  const tailSize = Number.isFinite(tailRaw) ? Math.min(6, Math.max(1, Math.round(tailRaw))) : 2;

  const overRaw = Number(raw.overscan);
  const overscan = Number.isFinite(overRaw) ? Math.min(10, Math.max(1, Math.round(overRaw))) : 4;

  const dprRaw = Number(raw.dprCap);
  const dprCap = Number.isFinite(dprRaw)
    ? Math.round(Math.min(2.0, Math.max(1.0, dprRaw)) * 100) / 100
    : 1.75;

  const backdropPolicy = raw.backdropPolicy === 'keep' ? 'keep' : 'strip';

  return {
    fpsCap,
    streamHz,
    tailSize,
    overscan,
    dprCap,
    canvasEnabled: raw.canvasEnabled !== false,
    ambientAnimated: Boolean(raw.ambientAnimated),
    backdropPolicy,
    reduceMotion: Boolean(raw.reduceMotion),
  };
}

export function getTierPresetConfig(tierId) {
  const tier = PERFORMANCE_TIERS[tierId] || PERFORMANCE_TIERS.high;
  return clampPerfConfig(tier);
}

/**
 * Cleans verbose ANGLE / Direct3D / Vulkan wrapper strings into a concise human-readable GPU name.
 * e.g. `ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti (0x00002805) Direct3D11 vs_5_0 ps_5_0, D3D11)`
 *   -> `NVIDIA GeForce RTX 4060 Ti`
 * @param {string} rawRenderer
 * @returns {string}
 */
export function cleanGpuRendererString(rawRenderer) {
  const raw = String(rawRenderer || '').trim();
  if (!raw) return '未知 GPU 渲染器';

  let s = raw;
  const angleMatch = /^ANGLE\s*\((.+)\)$/i.exec(s);
  if (angleMatch) {
    const parts = angleMatch[1].split(',').map((p) => p.trim()).filter(Boolean);
    s = parts.length >= 2 ? parts[1] : parts[0];
  }
  s = s
    .replace(/\s*\(0x[0-9a-fA-F]+\)/g, '')
    .replace(/\s+Direct3D\d*\b.*$/i, '')
    .replace(/\s+OpenGL\b.*$/i, '')
    .replace(/\s+vs_\d+_\d+.*$/i, '')
    .replace(/\s+\/PCIe\/SSE2.*$/i, '')
    .trim();
  return s || raw;
}

function parseBridgeJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Detects the `jialmaster/SillyDroid` Android co-located host environment:
 * - Official bridge `window.SillyDroidAndroidHostBridge` (`getHostVersionInfo()`, `getSystemInfo()`)
 * - Dual browser engines: `WEBVIEW` (Android System WebView) & `GECKOVIEW` (Mozilla Firefox engine)
 * - Built-in SillyDroid theme attribute (`html[data-sillydroid-theme="glass"]`)
 * - Android battery / powerSaveMode / thermalStatus telemetry for co-located Node.js CPU budgeting.
 *
 * Never throws in standard browsers or headless Node tests.
 *
 * @param {Window|any} [win]
 * @param {Document|any} [doc]
 */
export function detectSillyDroidHost(win = globalThis.window, doc = globalThis.document) {
  const bridge = win?.SillyDroidAndroidHostBridge || globalThis?.SillyDroidAndroidHostBridge || null;
  let hostInfo = null;
  let sysInfo = null;

  if (bridge && typeof bridge === 'object') {
    try {
      if (typeof bridge.getHostVersionInfo === 'function') {
        hostInfo = parseBridgeJsonSafe(bridge.getHostVersionInfo());
      }
    } catch {
      // Ignore bridge call errors
    }
    try {
      if (typeof bridge.getSystemInfo === 'function') {
        sysInfo = parseBridgeJsonSafe(bridge.getSystemInfo());
      }
    } catch {
      // Ignore bridge call errors
    }
  }

  let activeTheme = '';
  try {
    const docEl = doc?.documentElement;
    if (docEl && typeof docEl.getAttribute === 'function') {
      activeTheme = String(docEl.getAttribute('data-sillydroid-theme') || '').trim();
    } else if (docEl?.dataset?.sillydroidTheme) {
      activeTheme = String(docEl.dataset.sillydroidTheme).trim();
    }
  } catch {
    // Ignore
  }

  const ua = String(win?.navigator?.userAgent || '');
  const detected = Boolean(bridge || activeTheme || /sillydroid/i.test(ua));

  const rawEngine = String(hostInfo?.browserEngine || '').trim().toUpperCase();
  const browserEngine = rawEngine || (detected && /gecko\/\d+/i.test(ua) && /firefox\/\d+/i.test(ua) ? 'GECKOVIEW' : (detected ? 'WEBVIEW' : ''));

  const levelRaw = Number(sysInfo?.battery?.levelPercent);
  const batteryPercent = Number.isFinite(levelRaw) && levelRaw >= 0 ? levelRaw : null;
  const isCharging = typeof sysInfo?.battery?.charging === 'boolean' ? sysInfo.battery.charging : null;
  const powerSaveMode = Boolean(sysInfo?.power?.powerSaveMode);
  const thermalRaw = sysInfo?.power?.thermalStatus;
  const thermalStatus = thermalRaw != null ? String(thermalRaw).trim() : '';
  const thermalNum = Number(thermalRaw);
  const thermalThrottling = (
    /moderate|severe|critical|emergency|shutdown/i.test(thermalStatus)
    || (Number.isFinite(thermalNum) && thermalNum >= 2 && thermalStatus !== '')
  );

  return {
    detected,
    browserEngine,
    versionName: String(hostInfo?.versionName || '').trim(),
    pullRefreshEnabled: hostInfo?.webViewPullRefreshEnabled !== undefined
      ? Boolean(hostInfo.webViewPullRefreshEnabled)
      : detected,
    floatingLogBubbleEnabled: Boolean(hostInfo?.floatingLogBubbleEnabled),
    activeTheme,
    batteryPercent,
    isCharging,
    powerSaveMode,
    thermalStatus,
    thermalThrottling,
  };
}

/**
 * Pure deterministic hardware classifier for PC, Mobile & SillyDroid co-located host chips.
 * @param {object} info
 * @returns {{
 *   deviceCategory: 'pc' | 'mobile' | 'tablet',
 *   deviceCategoryLabel: string,
 *   chipModel: string,
 *   matchedCatalogId: string,
 *   recommendedTier: 'ultra' | 'high' | 'mobile' | 'eco' | 'potato',
 *   cleanRenderer: string,
 *   isMaskedAppleGpu: boolean,
 *   sillyDroid: ReturnType<typeof detectSillyDroidHost> | null,
 *   reason: string
 * }}
 */
export function classifyHardware(info = {}) {
  const base = classifyBaseHardware(info);
  const sd = info.sillyDroid && typeof info.sillyDroid === 'object' ? info.sillyDroid : null;
  if (!sd || !sd.detected) {
    return {
      ...base,
      sillyDroid: sd,
    };
  }

  const screenW = Math.max(0, Number(info.screenWidth) || 0);
  const screenH = Math.max(0, Number(info.screenHeight) || 0);
  const minDim = Math.min(screenW || 9999, screenH || 9999);
  const deviceCategory = base.deviceCategory === 'pc'
    ? (minDim >= 680 ? 'tablet' : 'mobile')
    : base.deviceCategory;

  const engineLabel = sd.browserEngine === 'GECKOVIEW'
    ? 'GeckoView 火狐内核'
    : (sd.browserEngine === 'WEBVIEW' ? 'Android WebView 内核' : '安卓内置内核');
  const verPart = sd.versionName ? ` v${sd.versionName}` : '';
  const deviceCategoryLabel = `📱 SillyDroid 安卓同机宿主${verPart} (${engineLabel})`;

  // Co-located Node.js + Browser on one phone SoC:
  // Step down 60Hz/120Hz tiers to `mobile` (45FPS / stream 30Hz) so local Node.js backend isn't CPU-starved,
  // and step down further to `eco` (30FPS / stream 20Hz) if Android battery saver, low battery (<=15% unplugged), or thermal throttling is active.
  let recommendedTier = base.recommendedTier;
  const needsPowerOrThermalStepDown = Boolean(
    sd.powerSaveMode
    || sd.thermalThrottling
    || (sd.batteryPercent !== null && sd.batteryPercent <= 15 && sd.isCharging === false)
  );

  let reason = '';
  let matchedCatalogId = base.matchedCatalogId;

  if (recommendedTier === 'ultra' || recommendedTier === 'high') {
    recommendedTier = 'mobile';
    matchedCatalogId = 'mob-sillydroid-auto';
  }

  if (needsPowerOrThermalStepDown && (recommendedTier === 'mobile' || recommendedTier === 'high')) {
    recommendedTier = 'eco';
    matchedCatalogId = 'mob-sillydroid-eco';
    const stateDesc = sd.thermalThrottling
      ? `机身发热控温 (${sd.thermalStatus})`
      : (sd.powerSaveMode ? '安卓系统省电模式' : `低电量 (${sd.batteryPercent}%)`);
    reason = `识别到 SillyDroid 同机宿主（${engineLabel}）当前处于${stateDesc}，自动切入 30Hz 省电续航档，降低发热并保障同机 Node 后端流畅。`;
  } else if (recommendedTier === 'mobile') {
    reason = `识别到 SillyDroid 同机宿主（${engineLabel}）与 ${base.chipModel}，自动匹配 45Hz 移动畅玩温控档（流式 30Hz），为同机后台 Node 酒馆服务端预留充足 CPU。`;
  } else {
    reason = `识别到 SillyDroid 同机宿主（${engineLabel}），已匹配 ${PERFORMANCE_TIERS[recommendedTier].label} 为同机前后端减负。`;
  }

  return {
    ...base,
    deviceCategory,
    deviceCategoryLabel,
    matchedCatalogId,
    recommendedTier,
    sillyDroid: sd,
    reason,
  };
}

function classifyBaseHardware(info = {}) {
  const rendererRaw = String(info.renderer || '');
  const vendorRaw = String(info.vendor || '');
  const ua = String(info.userAgent || '');
  const platform = String(info.platform || '');
  const cores = Math.max(1, Number(info.cores) || 4);
  const memoryGb = Number(info.memoryGb) > 0 ? Number(info.memoryGb) : 0;
  const screenW = Math.max(0, Number(info.screenWidth) || 0);
  const screenH = Math.max(0, Number(info.screenHeight) || 0);
  const maxDim = Math.max(screenW, screenH);
  const minDim = Math.min(screenW || 9999, screenH || 9999);
  const maxTouch = Number(info.maxTouchPoints) || 0;

  const cleanRenderer = cleanGpuRendererString(rendererRaw);
  const rLower = `${rendererRaw} ${vendorRaw}`.toLowerCase();
  const uaLower = ua.toLowerCase();

  // Determine device category (PC vs Mobile vs Tablet)
  const isIPhone = /iphone|ipod/i.test(uaLower);
  const isIPad = /ipad/i.test(uaLower) || (/macintosh/i.test(uaLower) && maxTouch > 1);
  const isAndroid = /android/i.test(uaLower);
  const isMobileUa = isIPhone || (/mobile/i.test(uaLower) && isAndroid) || /harmonyos.*mobile/i.test(uaLower);
  const isMobileGpuHint = /adreno|mali-|immortalis|powervr|maleoon/i.test(rLower);

  let deviceCategory = 'pc';
  if (isIPad || (isAndroid && !isMobileUa)) {
    deviceCategory = 'tablet';
  } else if (isMobileUa || isMobileGpuHint) {
    deviceCategory = minDim >= 680 ? 'tablet' : 'mobile';
  } else if (maxTouch > 1 && minDim < 600) {
    deviceCategory = 'mobile';
  }

  const deviceCategoryLabel = deviceCategory === 'pc'
    ? '💻 PC 桌面 / 笔记本端'
    : (deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端');

  // 0. Software renderer / Cloud VM fallback (SwiftShader, LLVMpipe, Basic Render Driver)
  if (/swiftshader|llvmpipe|softpipe|microsoft basic render/i.test(rLower)) {
    return {
      deviceCategory,
      deviceCategoryLabel,
      chipModel: `${cleanRenderer} (纯 CPU 软渲染)`,
      matchedCatalogId: 'pc-software-vm',
      recommendedTier: 'potato',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: '检测到无硬件加速 GPU（软渲染/远程云桌面），自动启用 15Hz 极限减负档。',
    };
  }

  // 1. Qualcomm Adreno (Mobile / Tablet / Snapdragon)
  const adrenoMatch = /adreno\s*(?:\(tm\))?\s*(\d{3,4})/i.exec(rendererRaw);
  if (adrenoMatch) {
    const num = Number(adrenoMatch[1]);
    if (deviceCategory === 'pc') deviceCategory = 'mobile';
    if (num >= 750) {
      const soc = num >= 800 ? '骁龙 8 Elite 旗舰级' : '骁龙 8 Gen 3 旗舰级';
      return {
        deviceCategory,
        deviceCategoryLabel: deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
        chipModel: `高通 ${soc} (Adreno ${num})`,
        matchedCatalogId: 'mob-sd-8elite-8g3',
        recommendedTier: 'high',
        cleanRenderer,
        isMaskedAppleGpu: false,
        reason: `识别到旗舰移动 GPU Adreno ${num}，自动匹配 60Hz 均衡高帧档。`,
      };
    }
    if (num >= 720) {
      const soc = num >= 740 ? '骁龙 8 Gen 2 / 8s Gen 3' : '骁龙 8 Gen 1 / 7+ Gen 2~3';
      return {
        deviceCategory,
        deviceCategoryLabel: deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
        chipModel: `高通 ${soc} (Adreno ${num})`,
        matchedCatalogId: 'mob-sd-8g2-8g1-7p',
        recommendedTier: 'mobile',
        cleanRenderer,
        isMaskedAppleGpu: false,
        reason: `识别到次旗舰移动 GPU Adreno ${num}，匹配 45Hz 移动畅玩控温档。`,
      };
    }
    if (num >= 640) {
      return {
        deviceCategory,
        deviceCategoryLabel: deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
        chipModel: `高通 骁龙 870/888/865 系 (Adreno ${num})`,
        matchedCatalogId: 'mob-sd-870-888',
        recommendedTier: memoryGb > 0 && memoryGb <= 4 ? 'eco' : 'mobile',
        cleanRenderer,
        isMaskedAppleGpu: false,
        reason: `识别到主流移动 GPU Adreno ${num}，匹配 45Hz 移动畅玩档。`,
      };
    }
    return {
      deviceCategory,
      deviceCategoryLabel: deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
      chipModel: `高通 中低端骁龙 (Adreno ${num})`,
      matchedCatalogId: memoryGb > 0 && memoryGb <= 4 ? 'mob-low-ram' : 'mob-sd-6xx',
      recommendedTier: memoryGb > 0 && memoryGb <= 4 ? 'potato' : 'eco',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: `识别到省电型移动 GPU Adreno ${num}，匹配省电防卡顿档。`,
    };
  }

  // 2. ARM Immortalis & Mali (MediaTek Dimensity / Exynos / Tensor)
  if (/immortalis/i.test(rLower)) {
    const imMatch = /immortalis[- ]*g(\d{3})/i.exec(rendererRaw);
    const modelNum = imMatch ? Number(imMatch[1]) : 720;
    const soc = modelNum >= 920 ? '天玑 9400' : (modelNum >= 720 ? '天玑 9300' : '天玑 9200');
    return {
      deviceCategory: deviceCategory === 'pc' ? 'mobile' : deviceCategory,
      deviceCategoryLabel: deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
      chipModel: `联发科 ${soc} 级 (${cleanRenderer})`,
      matchedCatalogId: 'mob-mtk-9400-9300',
      recommendedTier: 'high',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: `识别到光追旗舰级 ${cleanRenderer}，自动匹配 60Hz 高帧档。`,
    };
  }

  const maliMatch = /mali[- ]*g(\d{2,3})/i.exec(rendererRaw);
  if (maliMatch) {
    const num = Number(maliMatch[1]);
    const cat = deviceCategory === 'pc' ? 'mobile' : deviceCategory;
    if (num >= 610 || num === 78 || num === 710 || num === 715) {
      return {
        deviceCategory: cat,
        deviceCategoryLabel: cat === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
        chipModel: `联发科 天玑 8000/9000 系 (${cleanRenderer})`,
        matchedCatalogId: 'mob-mtk-8xxx',
        recommendedTier: 'mobile',
        cleanRenderer,
        isMaskedAppleGpu: false,
        reason: `识别到中高端移动 GPU ${cleanRenderer}，匹配 45Hz 移动畅玩控温档。`,
      };
    }
    return {
      deviceCategory: cat,
      deviceCategoryLabel: cat === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
      chipModel: `移动端 Mali-G${num} 省电芯`,
      matchedCatalogId: memoryGb > 0 && memoryGb <= 4 ? 'mob-low-ram' : 'mob-mtk-midlow',
      recommendedTier: memoryGb > 0 && memoryGb <= 4 ? 'potato' : 'eco',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: `识别到入门/省电型 ${cleanRenderer}，匹配 30Hz 省电续航档。`,
    };
  }

  // 3. Huawei Maleoon / Kirin
  if (/maleoon|kirin/i.test(rLower) || /harmonyos/i.test(uaLower)) {
    return {
      deviceCategory: deviceCategory === 'pc' ? 'mobile' : deviceCategory,
      deviceCategoryLabel: deviceCategory === 'tablet' ? '📟 平板移动端' : '📱 手机移动端',
      chipModel: `麒麟 / 鸿蒙移动芯片 (${cleanRenderer})`,
      matchedCatalogId: 'mob-kirin-other',
      recommendedTier: 'mobile',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: '识别到麒麟/鸿蒙移动平台，自动匹配 45Hz 移动畅玩控温档。',
    };
  }

  // 4. Apple Silicon (Mac M1..M4 & iPhone/iPad masked "Apple GPU")
  if (/apple\s*m[1-9]/i.test(rendererRaw)) {
    const isProMax = /pro|max|ultra/i.test(rendererRaw);
    return {
      deviceCategory: isIPad ? 'tablet' : 'pc',
      deviceCategoryLabel: isIPad ? '📟 iPad 平板端' : '💻 Mac 桌面端',
      chipModel: cleanRenderer,
      matchedCatalogId: isProMax ? 'pc-apple-m-pro' : 'pc-apple-m-base',
      recommendedTier: isProMax ? 'ultra' : 'high',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: `识别到 Apple Silicon ${cleanRenderer}，匹配${isProMax ? ' 120Hz 旗舰满血' : ' 60Hz 均衡'}档。`,
    };
  }

  if (isIPhone || isIPad || /apple gpu/i.test(rLower)) {
    // iOS/iPadOS Safari masks exact A15/A17/M2 model as "Apple GPU"
    if (isIPad) {
      const highEndPad = maxDim >= 1180 || cores >= 8;
      return {
        deviceCategory: 'tablet',
        deviceCategoryLabel: '📟 iPad 平板端',
        chipModel: highEndPad ? 'Apple iPad (M系/高配 Apple GPU · 型号被 Safari 隐藏)' : 'Apple iPad (A系 Apple GPU · 型号被 Safari 隐藏)',
        matchedCatalogId: highEndPad ? 'mob-apple-m-ipad' : 'mob-apple-a15-a16',
        recommendedTier: highEndPad ? 'high' : 'mobile',
        cleanRenderer,
        isMaskedAppleGpu: true,
        reason: 'iPadOS Safari 默认隐藏具体芯片代数，已按屏幕规格智能匹配（可在下方手动点选具体型号微调）。',
      };
    }
    const proMaxPhone = maxDim >= 852 && Number(info.dpr || 2) >= 3;
    return {
      deviceCategory: 'mobile',
      deviceCategoryLabel: '📱 iPhone 移动端',
      chipModel: proMaxPhone ? 'Apple iPhone (A15~A18 级 · 具体代数被 Safari 隐藏)' : 'Apple iPhone (Apple GPU · 具体代数被 Safari 隐藏)',
      matchedCatalogId: proMaxPhone ? 'mob-apple-a15-a16' : 'mob-apple-a14-old',
      recommendedTier: proMaxPhone ? 'mobile' : 'eco',
      cleanRenderer,
      isMaskedAppleGpu: true,
      reason: 'iOS Safari 默认隐藏具体 A 系芯片型号，已自动匹配 45Hz 温控防发烫档（可在下方手动点选具体机型）。',
    };
  }

  // 5. Desktop NVIDIA GeForce / RTX / Quadro
  if (/nvidia|geforce|rtx|gtx|quadro/i.test(rLower)) {
    const rtxMatch = /rtx\s*(\d{4})/i.exec(rendererRaw);
    if (rtxMatch) {
      const model = Number(rtxMatch[1]);
      const is4050 = model >= 4000;
      return {
        deviceCategory: 'pc',
        deviceCategoryLabel,
        chipModel: cleanRenderer,
        matchedCatalogId: is4050 ? 'pc-rtx-40-50' : 'pc-rtx-20-30',
        recommendedTier: 'ultra',
        cleanRenderer,
        isMaskedAppleGpu: false,
        reason: `识别到桌面/游戏本独显 ${cleanRenderer}，自动开启 120Hz 旗舰满血档。`,
      };
    }
    return {
      deviceCategory: 'pc',
      deviceCategoryLabel,
      chipModel: cleanRenderer,
      matchedCatalogId: 'pc-gtx-10-16',
      recommendedTier: 'high',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: `识别到 NVIDIA 独显 ${cleanRenderer}，自动匹配 60Hz 桌面均衡档。`,
    };
  }

  // 6. Desktop / Laptop AMD Radeon
  if (/radeon|amd/i.test(rLower)) {
    const isDiscreteRx = /rx\s*[6789]\d{3}/i.test(rendererRaw);
    if (isDiscreteRx) {
      return {
        deviceCategory: 'pc',
        deviceCategoryLabel,
        chipModel: cleanRenderer,
        matchedCatalogId: 'pc-amd-rx',
        recommendedTier: 'ultra',
        cleanRenderer,
        isMaskedAppleGpu: false,
        reason: `识别到 AMD 独显 ${cleanRenderer}，自动开启 120Hz 旗舰满血档。`,
      };
    }
    return {
      deviceCategory: 'pc',
      deviceCategoryLabel,
      chipModel: cleanRenderer,
      matchedCatalogId: 'pc-amd-igpu',
      recommendedTier: 'high',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: `识别到 AMD Radeon 显卡/核显 (${cleanRenderer})，匹配 60Hz 桌面均衡档。`,
    };
  }

  // 7. Intel Arc / Iris Xe / UHD / HD Graphics
  if (/intel/i.test(rLower)) {
    const isArcOrIris = /arc|iris/i.test(rendererRaw);
    return {
      deviceCategory: 'pc',
      deviceCategoryLabel,
      chipModel: cleanRenderer,
      matchedCatalogId: isArcOrIris ? 'pc-intel-arc-xe' : 'pc-intel-uhd',
      recommendedTier: isArcOrIris ? 'high' : 'eco',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: isArcOrIris
        ? `识别到 ${cleanRenderer}，匹配 60Hz 均衡档。`
        : `识别到轻薄办公核显 ${cleanRenderer}，自动匹配 30Hz 省电流畅档避免风扇狂转。`,
    };
  }

  // 8. Generic fallback by device category, RAM & CPU cores
  if (deviceCategory !== 'pc') {
    const lowRam = memoryGb > 0 && memoryGb <= 4;
    return {
      deviceCategory,
      deviceCategoryLabel,
      chipModel: `${cleanRenderer} (${cores} 核移动设备)`,
      matchedCatalogId: lowRam ? 'mob-low-ram' : 'mob-sd-870-888',
      recommendedTier: lowRam ? 'potato' : 'mobile',
      cleanRenderer,
      isMaskedAppleGpu: false,
      reason: lowRam
        ? '检测到 ≤4GB 内存移动设备，自动启用 15Hz 极限省内存档。'
        : '识别为移动触控设备，自动启用 45Hz 移动畅玩控温档。',
    };
  }

  const tier = (cores >= 12 && (memoryGb === 0 || memoryGb >= 16))
    ? 'high'
    : (cores <= 4 || (memoryGb > 0 && memoryGb <= 4) ? 'eco' : 'high');

  return {
    deviceCategory: 'pc',
    deviceCategoryLabel,
    chipModel: `${cleanRenderer} (${cores} 线程)`,
    matchedCatalogId: tier === 'eco' ? 'pc-intel-uhd' : 'pc-intel-arc-xe',
    recommendedTier: tier,
    cleanRenderer,
    isMaskedAppleGpu: false,
    reason: `按 ${cores} 线程 CPU 与当前渲染器自动匹配 ${PERFORMANCE_TIERS[tier].label}。`,
  };
}

/**
 * Probes the live browser environment (WebGL unmasked renderer, navigator threads/RAM, viewport)
 * and returns the full hardware classification profile. Safe in headless Node/JSDOM (never throws).
 *
 * @param {Window|any} [win]
 * @param {Document|any} [doc]
 */
export function detectDeviceHardware(win = globalThis.window, doc = globalThis.document) {
  let renderer = '';
  let vendor = '';

  try {
    if (doc && typeof doc.createElement === 'function') {
      const canvas = doc.createElement('canvas');
      if (canvas && typeof canvas.getContext === 'function') {
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (gl && typeof gl.getParameter === 'function') {
          const dbg = typeof gl.getExtension === 'function'
            ? gl.getExtension('WEBGL_debug_renderer_info')
            : null;
          if (dbg) {
            renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
            vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || '');
          }
          if (!renderer) {
            renderer = String(gl.getParameter(gl.RENDERER) || '');
          }
          if (!vendor) {
            vendor = String(gl.getParameter(gl.VENDOR) || '');
          }
          // Release temporary WebGL context immediately so we don't leak one of the browser's 16 context slots
          const loseCtx = typeof gl.getExtension === 'function' ? gl.getExtension('WEBGL_lose_context') : null;
          loseCtx?.loseContext?.();
        }
      }
    }
  } catch {
    // Headless Node / MockDOM safe fallback
  }

  const nav = win?.navigator || globalThis.navigator || {};
  const scr = win?.screen || globalThis.screen || {};
  const sillyDroid = detectSillyDroidHost(win, doc);

  const probeInput = {
    renderer,
    vendor,
    userAgent: String(nav.userAgent || ''),
    platform: String(nav.userAgentData?.platform || nav.platform || ''),
    cores: Number(nav.hardwareConcurrency) || 4,
    memoryGb: Number(nav.deviceMemory) || 0,
    maxTouchPoints: Number(nav.maxTouchPoints) || 0,
    screenWidth: Number(scr.width || win?.innerWidth) || 1280,
    screenHeight: Number(scr.height || win?.innerHeight) || 720,
    dpr: Number(win?.devicePixelRatio) || 1,
    sillyDroid,
  };

  const classification = classifyHardware(probeInput);
  return {
    ...probeInput,
    ...classification,
  };
}

/**
 * Resolves a manual or `auto` chip catalog selection into a recommended tier & chip label.
 * @param {string} chipSelectionId
 * @param {ReturnType<typeof detectDeviceHardware>} detectedProfile
 */
export function resolveChipSelection(chipSelectionId, detectedProfile) {
  if (!chipSelectionId || chipSelectionId === 'auto') {
    return {
      chipSelectionId: 'auto',
      effectiveChipLabel: detectedProfile?.chipModel || '自动探针识别设备',
      recommendedTier: detectedProfile?.recommendedTier || 'high',
      reason: detectedProfile?.reason || '由浏览器硬件探针自动匹配。',
    };
  }
  const entry = CHIP_CATALOG.find((c) => c.id === chipSelectionId);
  if (!entry || !entry.tier) {
    return {
      chipSelectionId: 'auto',
      effectiveChipLabel: detectedProfile?.chipModel || '自动探针识别设备',
      recommendedTier: detectedProfile?.recommendedTier || 'high',
      reason: detectedProfile?.reason || '由浏览器硬件探针自动匹配。',
    };
  }
  return {
    chipSelectionId: entry.id,
    effectiveChipLabel: entry.label,
    recommendedTier: entry.tier,
    reason: `已按手动选定的「${entry.label}」匹配推荐挡位 ${PERFORMANCE_TIERS[entry.tier].label}。`,
  };
}
