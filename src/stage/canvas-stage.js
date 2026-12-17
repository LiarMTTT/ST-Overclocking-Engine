/**
 * @file src/stage/canvas-stage.js
 * Layer-0 Fullscreen `100vw × 100vh` `<canvas id="st-stage-canvas">` Stage Engine.
 *
 * - Mounted behind `#sheld` (`z-index: 0`), DPR-aware (`Math.min(dpr, 2)`).
 * - Supports 0% idle GPU static composite mode (redraws ONLY when dirty/resized)
 *   AND toggleable 60fps ambient grid/mote atmospheric stage renderer.
 * - Exposes public stage hooks (`setLayer`, `getLayer`, `clearLayer`, `onStreamTag`, `getCanvas`)
 *   and reacts automatically to real-time SSE `<stage ...>` / `<scene ...>` stream tags.
 */

const MOOD_PRESETS = Object.freeze({
  default: { top: '#0b101b', bottom: '#121a2b', accent: 'rgba(94, 168, 255, 0.14)', grid: 'rgba(130, 175, 255, 0.05)' },
  day: { top: '#132238', bottom: '#1d3452', accent: 'rgba(135, 206, 250, 0.18)', grid: 'rgba(160, 215, 255, 0.06)' },
  dusk: { top: '#241528', bottom: '#3d2235', accent: 'rgba(255, 148, 102, 0.18)', grid: 'rgba(255, 170, 128, 0.06)' },
  night: { top: '#060913', bottom: '#0d1426', accent: 'rgba(104, 138, 255, 0.14)', grid: 'rgba(110, 145, 255, 0.045)' },
  crimson: { top: '#19070d', bottom: '#2b0d17', accent: 'rgba(235, 68, 98, 0.2)', grid: 'rgba(245, 90, 120, 0.055)' },
  fog: { top: '#121820', bottom: '#1e2733', accent: 'rgba(190, 210, 225, 0.16)', grid: 'rgba(200, 220, 235, 0.05)' },
});

/**
 * Creates the Layer-0 `<canvas id="st-stage-canvas">` controller.
 *
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} options.stageBus
 * @param {boolean} [options.initialAmbient=false] - Default false = 0% idle GPU static mode
 */
export function createCanvasStage({
  bridge,
  stageBus,
  initialAmbient = false,
  initialFpsCap = 60,
  initialDprCap = 2.0,
  initialCanvasEnabled = true,
}) {
  let canvasEl = null;
  let ctx = null;
  let enabled = false;
  let canvasEnabled = initialCanvasEnabled !== false;
  let ambientAnimated = Boolean(initialAmbient);
  let fpsCap = Math.min(144, Math.max(15, Math.round(Number(initialFpsCap) || 60)));
  let dprCap = Math.min(2.0, Math.max(1.0, Number(initialDprCap) || 2.0));
  let lastFrameDrawTs = 0;
  let rafId = null;
  let coverObserver = null;
  let covered = false;
  let dirty = true;

  let logicalWidth = 1280;
  let logicalHeight = 720;
  let currentDpr = 1;
  let currentMood = 'default';

  // Custom render layers sorted by `zIndex`
  const layers = new Map();
  // Stream tag subscribers: tagName ('*' or lowercase tag) -> Set<handler>
  const tagHandlers = new Map();

  // Lightweight deterministic ambient motes for 60fps mode
  const motes = Array.from({ length: 28 }, (_, i) => ({
    x: ((i * 137.5) % 100) / 100,
    y: ((i * 73.1) % 100) / 100,
    vx: (((i % 5) - 2) * 0.00008) || 0.00005,
    vy: -0.00012 - (i % 4) * 0.00004,
    r: 1.1 + (i % 3) * 0.7,
    alpha: 0.15 + (i % 4) * 0.08,
  }));

  let fpsLastSampleTime = 0;
  let fpsFrameCounter = 0;
  let measuredFps = 0;

  let unsubStreamTag = null;
  let resizeBound = false;

  function ensureCanvas() {
    const doc = bridge.getDocument();
    if (!doc || !doc.body) return null;
    if (canvasEl && canvasEl.isConnected) return canvasEl;

    const existing = doc.getElementById('st-stage-canvas');
    if (existing && existing.tagName?.toLowerCase() === 'canvas') {
      canvasEl = existing;
    } else {
      canvasEl = doc.createElement('canvas');
      canvasEl.id = 'st-stage-canvas';
      canvasEl.className = 'st-stage-canvas';
      canvasEl.setAttribute('aria-hidden', 'true');
      doc.body.insertBefore(canvasEl, doc.body.firstChild);
    }

    try {
      ctx = typeof canvasEl.getContext === 'function'
        ? canvasEl.getContext('2d', { alpha: false })
        : null;
    } catch {
      // Headless JSDOM without `canvas` native addon gracefully returns null
      ctx = null;
    }

    syncViewportSize();
    return canvasEl;
  }

  function syncViewportSize() {
    if (!canvasEl) return;
    const win = bridge.getWindow();
    const w = Math.max(320, Number(win?.innerWidth) || 1280);
    const h = Math.max(240, Number(win?.innerHeight) || 720);
    const dpr = Math.min(dprCap, Math.max(1, Number(win?.devicePixelRatio) || 1));

    logicalWidth = w;
    logicalHeight = h;
    currentDpr = dpr;

    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
      dirty = true;
    }
  }

  function renderFrame(timestamp = Date.now()) {
    if (!enabled || !canvasEnabled || covered) return;
    if (!canvasEl) ensureCanvas();
    dirty = false;
    lastFrameDrawTs = timestamp;

    if (ambientAnimated) {
      fpsFrameCounter += 1;
      if (fpsLastSampleTime === 0) {
        fpsLastSampleTime = timestamp;
      } else if (timestamp - fpsLastSampleTime >= 500) {
        measuredFps = Math.round((fpsFrameCounter * 1000) / (timestamp - fpsLastSampleTime));
        fpsFrameCounter = 0;
        fpsLastSampleTime = timestamp;
      }
    } else {
      measuredFps = 0;
    }

    if (!ctx) return;

    const w = logicalWidth;
    const h = logicalHeight;
    const palette = MOOD_PRESETS[currentMood] || MOOD_PRESETS.default;

    ctx.save();
    ctx.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);

    // 1. Base atmospheric gradient
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, palette.top);
    bgGrad.addColorStop(1, palette.bottom);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // 2. Soft radial stage spotlight
    const radial = ctx.createRadialGradient(w * 0.5, h * 0.36, 20, w * 0.5, h * 0.42, Math.max(w, h) * 0.62);
    radial.addColorStop(0, palette.accent);
    radial.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = radial;
    ctx.fillRect(0, 0, w, h);

    // 3. Subtle architectural stage perspective grid
    const step = 64;
    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = (w % step) * 0.5; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = (h % step) * 0.5; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    // 4. Optional 60fps ambient motes (0% idle GPU when disabled)
    if (ambientAnimated) {
      for (const m of motes) {
        m.x = (m.x + m.vx + 1) % 1;
        m.y = (m.y + m.vy + 1) % 1;
        ctx.fillStyle = `rgba(195, 222, 255, ${m.alpha})`;
        ctx.beginPath();
        ctx.arc(m.x * w, m.y * h, m.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 5. Custom registered layers (`background`, `map`, `sprites`, `lighting`, `fx`, etc.)
    if (layers.size > 0) {
      const ordered = [...layers.values()]
        .filter((l) => l && l.visible !== false)
        .sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));

      for (const layer of ordered) {
        ctx.save();
        if (typeof layer.opacity === 'number') {
          ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity));
        }
        if (typeof layer.fill === 'string') {
          ctx.fillStyle = layer.fill;
          ctx.fillRect(0, 0, w, h);
        }
        if (layer.imageElement && layer.imageLoaded) {
          try {
            ctx.drawImage(layer.imageElement, 0, 0, w, h);
          } catch {
            // Ignore broken image draw
          }
        }
        if (typeof layer.render === 'function') {
          try {
            layer.render(ctx, w, h, { timestamp, mood: currentMood, layer });
          } catch (err) {
            console.error(`[ST-StageHost] Canvas layer "${layer.name}" render error:`, err);
          }
        }
        ctx.restore();
      }
    }

    ctx.restore();
  }

  function scheduleLoopOrSingleDraw() {
    const win = bridge.getWindow();
    const req = win?.requestAnimationFrame
      || globalThis.requestAnimationFrame
      || ((cb) => setTimeout(() => cb(Date.now()), 16));

    if (!enabled || !canvasEnabled || covered || rafId !== null) return;

    rafId = req(function tick(ts) {
      rafId = null;
      if (!enabled || !canvasEnabled) return;
      const nowTs = ts || Date.now();
      const minIntervalMs = fpsCap >= 120 ? 0 : (1000 / fpsCap) * 0.9;
      if (dirty || (ambientAnimated && (lastFrameDrawTs === 0 || (nowTs - lastFrameDrawTs) >= minIntervalMs))) {
        renderFrame(nowTs);
      }
      if (ambientAnimated && enabled && canvasEnabled) {
        scheduleLoopOrSingleDraw();
      }
    });
  }

  function stopLoop() {
    if (rafId !== null) {
      const win = bridge.getWindow();
      const cxl = win?.cancelAnimationFrame || globalThis.cancelAnimationFrame || clearTimeout;
      cxl(rafId);
      rafId = null;
    }
    measuredFps = 0;
    fpsFrameCounter = 0;
    fpsLastSampleTime = 0;
  }

  function markDirty() {
    dirty = true;
    if (enabled) {
      scheduleLoopOrSingleDraw();
    }
  }

  /**
   * Public API: Configures or updates a named stage rendering layer.
   * @param {string} layerName
   * @param {object|null} config
   */
  function setLayer(layerName, config) {
    if (!layerName || typeof layerName !== 'string') {
      throw new TypeError('setLayer requires a non-empty layerName string');
    }
    if (config === null) {
      return clearLayer(layerName);
    }

    const prev = layers.get(layerName) || {};
    const entry = {
      ...prev,
      ...config,
      name: layerName,
      zIndex: config?.zIndex ?? prev.zIndex ?? layers.size,
      visible: config?.visible ?? prev.visible ?? true,
    };

    // Load background/map/sprite image asynchronously if `imageUrl` provided
    if (typeof config?.imageUrl === 'string' && config.imageUrl !== prev.imageUrl) {
      const win = bridge.getWindow();
      const ImgCtor = win?.Image || globalThis.Image;
      if (typeof ImgCtor === 'function') {
        const img = new ImgCtor();
        img.crossOrigin = 'anonymous';
        entry.imageLoaded = false;
        entry.imageElement = img;
        img.onload = () => {
          entry.imageLoaded = true;
          markDirty();
        };
        img.src = config.imageUrl;
      }
    }

    if (typeof config?.mood === 'string' && MOOD_PRESETS[config.mood]) {
      currentMood = config.mood;
    }

    layers.set(layerName, entry);
    stageBus?.emit?.('stage:layer', { layerName, layer: entry });
    markDirty();
    return entry;
  }

  function getLayer(layerName) {
    return layers.get(layerName) || null;
  }

  function clearLayer(layerName) {
    const existed = layers.delete(layerName);
    if (existed) markDirty();
    return existed;
  }

  /**
   * Public API: Subscribes to incremental SSE `<tag>` or `[stage:...]` directives.
   * Pass `'*'` to receive every extracted stream tag, or a specific tag name (e.g. `'stage'`, `'map'`).
   *
   * @param {string} tagName
   * @param {(payload: { tag: string, attributes: Record<string, string>, content: string, messageId: any }) => void} handler
   * @returns {() => void} Unsubscribe function
   */
  function onStreamTag(tagName, handler) {
    if (typeof tagName === 'function') {
      handler = tagName;
      tagName = '*';
    }
    if (typeof handler !== 'function') {
      throw new TypeError('onStreamTag requires a callback function');
    }
    const key = String(tagName || '*').toLowerCase();
    let set = tagHandlers.get(key);
    if (!set) {
      set = new Set();
      tagHandlers.set(key, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) tagHandlers.delete(key);
    };
  }

  function handleIncomingStreamTag(payload) {
    if (!payload || !payload.tag) return;
    const tag = payload.tag.toLowerCase();
    const attrs = payload.attributes || {};

    // Built-in lighting / mood reactivity for `<stage mood="...">` or `<lighting>...</lighting>`
    if (tag === 'stage' || tag === 'scene' || tag === 'lighting') {
      const requestedMood = (attrs.mood || attrs.lighting || attrs.time || payload.content || '').toLowerCase();
      if (MOOD_PRESETS[requestedMood]) {
        currentMood = requestedMood;
        markDirty();
      }
      if (attrs.tint || attrs.color) {
        setLayer('stream-lighting', {
          zIndex: 5,
          fill: attrs.tint || attrs.color,
          opacity: Number(attrs.opacity) || 0.16,
        });
      }
    }

    const specific = tagHandlers.get(tag);
    if (specific) {
      for (const fn of [...specific]) {
        try {
          fn(payload);
        } catch (err) {
          console.error(`[ST-StageHost] onStreamTag("${tag}") error:`, err);
        }
      }
    }

    const wildcard = tagHandlers.get('*');
    if (wildcard) {
      for (const fn of [...wildcard]) {
        try {
          fn(payload);
        } catch (err) {
          console.error('[ST-StageHost] onStreamTag("*") error:', err);
        }
      }
    }
  }

  function onWindowResize() {
    syncViewportSize();
    if (enabled) renderFrame(Date.now());
  }

  function setAmbientAnimation(active) {
    ambientAnimated = Boolean(active);
    if (!ambientAnimated) {
      stopLoop();
      markDirty();
    } else if (enabled) {
      scheduleLoopOrSingleDraw();
    }
    stageBus?.emit?.('stage:ambient', { ambientAnimated });
    return ambientAnimated;
  }

  function setMood(mood) {
    if (MOOD_PRESETS[mood]) {
      currentMood = mood;
      markDirty();
    }
    return currentMood;
  }

  function setFpsCap(nextFps) {
    fpsCap = Math.min(144, Math.max(15, Math.round(Number(nextFps) || 60)));
    lastFrameDrawTs = 0;
    return fpsCap;
  }

  function setDprCap(nextDpr) {
    dprCap = Math.round(Math.min(2.0, Math.max(1.0, Number(nextDpr) || 2.0)) * 100) / 100;
    syncViewportSize();
    if (enabled && canvasEnabled) markDirty();
    return dprCap;
  }

  function setCanvasEnabled(nextActive) {
    canvasEnabled = Boolean(nextActive);
    if (!canvasEnabled) {
      stopLoop();
      if (canvasEl) canvasEl.hidden = true;
    } else if (enabled) {
      ensureCanvas();
      if (canvasEl) canvasEl.hidden = false;
      dirty = true;
      renderFrame(Date.now());
      if (ambientAnimated) scheduleLoopOrSingleDraw();
    }
    return canvasEnabled;
  }

  // An opaque fullscreen phone covers the stage. Story and side-by-side views still show it.
  function syncCover() {
    const doc = bridge.getDocument();
    const hidden = Boolean(doc?.hidden || doc?.body?.classList?.contains('ph-fs-phone-cover'));
    if (covered === hidden) return;
    covered = hidden;
    if (covered) stopLoop();
    else markDirty();
  }

  function enable() {
    const doc = bridge.getDocument();
    const Observer = bridge.getWindow()?.MutationObserver;
    if (doc?.body && Observer && !coverObserver) {
      coverObserver = new Observer(syncCover);
      coverObserver.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
      doc.addEventListener?.('visibilitychange', syncCover);
      syncCover();
    }
    enabled = true;
    ensureCanvas();
    if (canvasEl) canvasEl.hidden = !canvasEnabled;

    if (!unsubStreamTag && stageBus?.on) {
      unsubStreamTag = stageBus.on('stream:tag', handleIncomingStreamTag);
    }

    const win = bridge.getWindow();
    if (!resizeBound && win && typeof win.addEventListener === 'function') {
      win.addEventListener('resize', onWindowResize, { passive: true });
      resizeBound = true;
    }

    dirty = true;
    if (canvasEnabled) {
      renderFrame(Date.now());
      if (ambientAnimated) {
        scheduleLoopOrSingleDraw();
      }
    }
  }

  function disable() {
    enabled = false;
    coverObserver?.disconnect();
    coverObserver = null;
    bridge.getDocument()?.removeEventListener?.('visibilitychange', syncCover);
    covered = false;
    stopLoop();
    if (canvasEl) {
      canvasEl.hidden = true;
    }
  }

  function destroy() {
    disable();
    if (unsubStreamTag) {
      unsubStreamTag();
      unsubStreamTag = null;
    }
    const win = bridge.getWindow();
    if (resizeBound && win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('resize', onWindowResize);
      resizeBound = false;
    }
    layers.clear();
    tagHandlers.clear();
    if (canvasEl?.parentNode) {
      canvasEl.parentNode.removeChild(canvasEl);
    }
    canvasEl = null;
    ctx = null;
  }

  return {
    enable,
    disable,
    destroy,
    markDirty,
    renderFrame,
    setLayer,
    getLayer,
    clearLayer,
    onStreamTag,
    setAmbientAnimation,
    isAmbientAnimated: () => ambientAnimated,
    setFpsCap,
    getFpsCap: () => fpsCap,
    setDprCap,
    getDprCap: () => dprCap,
    setCanvasEnabled,
    isCanvasEnabled: () => canvasEnabled,
    setMood,
    getMood: () => currentMood,
    getFps: () => (enabled && !covered && ambientAnimated && canvasEnabled ? measuredFps : 0),
    getCanvas: () => ensureCanvas(),
  };
}
