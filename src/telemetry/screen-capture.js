/**
 * @file src/telemetry/screen-capture.js
 * Zero-Dependency Real-Device Viewport Screenshot & Layout Geometry Inspector for ST-Overclocking Engine.
 *
 * Designed specifically for Android WebView, Mozilla GeckoView (SillyDroid), iOS Safari & Desktop browsers:
 * - Zero ADB, zero OS screen-recording permission prompt, zero external npm packages.
 * - Uses a taint-safe Computed-Style & Live-DOM Canvas-2D Visual Rasterizer (augmented by guarded
 *   same-origin image blitting and same-origin TavernHelper `<iframe>` sub-document penetration),
 *   so `canvas.toDataURL('image/png')` NEVER fails with `SecurityError` on strict mobile WebViews!
 * - Respects privacy: when `redactChatText` is enabled, prose characters can optionally be masked
 *   while preserving full bubble layout, colors, avatars, top bar, input bar, HUD pill, and iframe UI cards.
 */

function parseRadiusPx(raw, maxHalf = 24) {
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(maxHalf, n);
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rad <= 0.5) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function wrapTextLines(ctx, text, maxWidth, maxLines = 8) {
  const clean = String(text || '').replace(/\r/g, '').trim();
  if (!clean || maxWidth <= 20) return [];
  const paragraphs = clean.split('\n');
  const lines = [];

  for (const para of paragraphs) {
    if (lines.length >= maxLines) break;
    const trimmed = para.trim();
    if (!trimmed) continue;
    let current = '';
    for (const ch of trimmed) {
      const candidate = current + ch;
      const width = typeof ctx.measureText === 'function'
        ? (ctx.measureText(candidate)?.width ?? candidate.length * 13)
        : candidate.length * 13;
      if (width > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) break;
      } else {
        current = candidate;
      }
    }
    if (current && lines.length < maxLines) {
      lines.push(current);
    }
  }
  return lines;
}

function maskProseIfRedacted(text, redact = false) {
  const str = String(text || '').trim();
  if (!redact || !str) return str;
  // Preserve digits, punctuation, floor tags, and replace CJK/letters with subtle block dots for layout QA
  return str.replace(/[\u4e00-\u9fa5A-Za-z]/g, '·');
}

/**
 * Collects exact geometric coordinates & health flags of key SillyTavern + OCE UI surfaces.
 */
export function captureViewportLayoutMap(winOrOpts = globalThis.window, docArg = globalThis.document) {
  const isOpts = winOrOpts && typeof winOrOpts === 'object' && ('windowObj' in winOrOpts || 'documentObj' in winOrOpts);
  const win = isOpts ? (winOrOpts.windowObj || globalThis.window) : winOrOpts;
  const doc = isOpts ? (winOrOpts.documentObj || win?.document || globalThis.document) : docArg;
  const vw = Math.max(1, Number(win?.innerWidth) || 412);
  const vh = Math.max(1, Number(win?.innerHeight) || 915);
  const dpr = Math.round((Number(win?.devicePixelRatio) || 1) * 100) / 100;

  const rectOf = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    return {
      top: Math.round(r.top * 10) / 10,
      left: Math.round(r.left * 10) / 10,
      right: Math.round(r.right * 10) / 10,
      bottom: Math.round(r.bottom * 10) / 10,
      width: Math.round(r.width * 10) / 10,
      height: Math.round(r.height * 10) / 10,
    };
  };

  const topBarEl = doc?.getElementById?.('top-settings-holder') || doc?.getElementById?.('top-bar') || null;
  const chatEl = doc?.querySelector?.('body > #sheld > #chat') || doc?.getElementById?.('chat') || null;
  const sendFormEl = doc?.querySelector?.('body > #sheld #send_form')
    || doc?.querySelector?.('body > #sheld #form_sheld')
    || doc?.getElementById?.('send_form')
    || doc?.getElementById?.('form_sheld')
    || null;
  const hudEl = doc?.getElementById?.('st-stage-hud') || null;

  const topBarRect = rectOf(topBarEl);
  const chatRect = rectOf(chatEl);
  const sendFormRect = rectOf(sendFormEl);
  const hudRect = hudEl && !hudEl.hidden ? rectOf(hudEl) : null;

  const visibleFloors = [];
  const allMes = chatEl && typeof chatEl.querySelectorAll === 'function'
    ? Array.from(chatEl.querySelectorAll(':scope > .mes'))
    : [];

  for (const mesEl of allMes) {
    const r = rectOf(mesEl);
    if (!r || r.height <= 0 || r.bottom < 0 || r.top > vh) continue;
    const iframes = typeof mesEl.querySelectorAll === 'function'
      ? Array.from(mesEl.querySelectorAll('iframe'))
      : [];
    const exposedPreCount = typeof mesEl.querySelectorAll === 'function'
      ? Array.from(mesEl.querySelectorAll('pre')).filter((p) => {
        const pr = rectOf(p);
        return pr && pr.height > 40 && String(p.textContent || '').includes('<!DOCTYPE html');
      }).length
      : 0;

    visibleFloors.push({
      mesid: Number(mesEl.getAttribute?.('mesid')),
      isUser: mesEl.getAttribute?.('is_user') === 'true',
      isFrozen: Boolean(mesEl.classList?.contains?.('st-oce-frozen')),
      rect: r,
      screenWidthRatioPct: Math.round((r.width / vw) * 1000) / 10,
      liveIframes: iframes.length,
      exposedHtmlCodeBlocks: exposedPreCount,
    });
  }

  let sendFormBackdropFilter = '';
  if (sendFormEl && typeof win?.getComputedStyle === 'function') {
    try {
      const cs = win.getComputedStyle(sendFormEl);
      sendFormBackdropFilter = cs.backdropFilter || cs.webkitBackdropFilter || '';
    } catch {
      // Ignore
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    viewport: { width: vw, height: vh, dpr },
    oceStageMode: Boolean((doc?.documentElement?.classList ?? doc?.body?.classList)?.contains?.('st-stage-mode')),
    oceNativeUi: Boolean((doc?.documentElement?.classList ?? doc?.body?.classList)?.contains?.('st-oce-native-ui')),
    topBarRect,
    hudRect,
    chatRect,
    sendFormRect,
    checks: {
      hudBelowTopBar: (topBarRect && hudRect) ? hudRect.top >= topBarRect.bottom - 2 : true,
      noChatInputOverlap: (chatRect && sendFormRect && sendFormRect.top > 40)
        ? chatRect.bottom <= sendFormRect.top + 4
        : true,
      sendFormBackdropFilter,
      mountedMesTotal: allMes.length,
      visibleMesCount: visibleFloors.length,
      maxBubbleWidthRatioPct: visibleFloors.length > 0
        ? Math.max(...visibleFloors.map((f) => f.screenWidthRatioPct))
        : 0,
      exposedHtmlCodeBlocksTotal: visibleFloors.reduce((s, f) => s + f.exposedHtmlCodeBlocks, 0),
    },
    visibleFloors,
  };
}

/**
 * Captures a real `.png` visual screenshot of the active SillyTavern viewport + layout map.
 * Never throws or taints `<canvas>` on Android WebView / GeckoView.
 *
 * @param {object} [options]
 * @param {Window|any} [options.windowObj]
 * @param {Document|any} [options.documentObj]
 * @param {boolean} [options.redactChatText=false]
 * @param {number} [options.maxScale=1.5]
 */
export async function captureViewportScreenshot(options = {}) {
  const win = options.windowObj || globalThis.window;
  const doc = options.documentObj || win?.document || globalThis.document;
  const redact = Boolean(options.redactChatText);

  const layoutMap = captureViewportLayoutMap(win, doc);
  const vw = layoutMap.viewport.width;
  const vh = layoutMap.viewport.height;
  const scale = Math.min(Number(options.maxScale) || 1.5, Math.max(1, Number(win?.devicePixelRatio) || 1));

  if (!doc || typeof doc.createElement !== 'function') {
    return { ok: false, error: 'Document unavailable', layoutMap, dataUrl: null };
  }

  const canvas = doc.createElement('canvas');
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);

  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  if (!ctx) {
    return { ok: false, error: 'Canvas 2D context unavailable', layoutMap, dataUrl: null };
  }

  if (typeof ctx.scale === 'function') {
    ctx.scale(scale, scale);
  }

  const getStyle = (el) => {
    if (!el || typeof win?.getComputedStyle !== 'function') return {};
    try {
      return win.getComputedStyle(el) || {};
    } catch {
      return {};
    }
  };

  // Helper to blit an already-loaded `<img>` safely without tainting the main canvas
  const tryDrawImageSafe = (imgEl, dx, dy, dw, dh, radius = 0) => {
    if (!imgEl || !imgEl.complete || !(imgEl.naturalWidth > 0)) return false;
    try {
      // Test in a tiny 2x2 probe canvas first so main canvas is NEVER tainted!
      const probe = doc.createElement('canvas');
      probe.width = 2;
      probe.height = 2;
      const pCtx = probe.getContext('2d');
      pCtx.drawImage(imgEl, 0, 0, 2, 2);
      probe.toDataURL('image/png');

      ctx.save();
      if (radius > 0) {
        roundRectPath(ctx, dx, dy, dw, dh, radius);
        if (typeof ctx.clip === 'function') ctx.clip();
      }
      ctx.drawImage(imgEl, dx, dy, dw, dh);
      ctx.restore();
      return true;
    } catch {
      return false;
    }
  };

  // 1. Paint root / `#bg1` background
  const bodyCs = getStyle(doc.body);
  ctx.fillStyle = bodyCs.backgroundColor && bodyCs.backgroundColor !== 'rgba(0, 0, 0, 0)'
    ? bodyCs.backgroundColor
    : '#181a20';
  ctx.fillRect(0, 0, vw, vh);

  // subtle ambient gradient matching ST dark/glass depth
  if (typeof ctx.createLinearGradient === 'function') {
    const grad = ctx.createLinearGradient(0, 0, 0, vh);
    grad.addColorStop?.(0, 'rgba(22, 30, 46, 0.55)');
    grad.addColorStop?.(1, 'rgba(12, 16, 24, 0.72)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, vw, vh);
  }

  // 2. Paint `#chat` container & visible `.mes` bubbles + inner `<iframe>` cards!
  const chatEl = doc.querySelector?.('body > #sheld > #chat') || doc.getElementById?.('chat');
  if (chatEl && layoutMap.chatRect) {
    const cr = layoutMap.chatRect;
    const chatCs = getStyle(chatEl);
    ctx.save();
    roundRectPath(ctx, cr.left, cr.top, cr.width, cr.height, 0);
    if (typeof ctx.clip === 'function') ctx.clip();

    if (chatCs.backgroundColor && chatCs.backgroundColor !== 'rgba(0, 0, 0, 0)') {
      ctx.fillStyle = chatCs.backgroundColor;
      ctx.fillRect(cr.left, cr.top, cr.width, cr.height);
    }

    const mesNodes = typeof chatEl.querySelectorAll === 'function'
      ? Array.from(chatEl.querySelectorAll(':scope > .mes'))
      : [];

    for (const mesEl of mesNodes) {
      if (typeof mesEl.getBoundingClientRect !== 'function') continue;
      const mr = mesEl.getBoundingClientRect();
      if (mr.height <= 0 || mr.bottom < cr.top || mr.top > cr.bottom) continue;

      const mCs = getStyle(mesEl);
      const rad = parseRadiusPx(mCs.borderRadius, 14);
      const bg = mCs.backgroundColor && mCs.backgroundColor !== 'rgba(0, 0, 0, 0)'
        ? mCs.backgroundColor
        : (mesEl.getAttribute('is_user') === 'true' ? 'rgba(34, 47, 72, 0.72)' : 'rgba(24, 30, 42, 0.78)');

      roundRectPath(ctx, mr.left, mr.top, mr.width, mr.height, rad);
      ctx.fillStyle = bg;
      ctx.fill();

      ctx.strokeStyle = mCs.borderColor && mCs.borderColor !== 'rgba(0, 0, 0, 0)'
        ? mCs.borderColor
        : 'rgba(140, 175, 230, 0.16)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // Avatar
      const avatarImg = mesEl.querySelector?.('.avatar img');
      const avatarBox = mesEl.querySelector?.('.avatar') || avatarImg;
      let textLeft = mr.left + 14;
      if (avatarBox && typeof avatarBox.getBoundingClientRect === 'function') {
        const ar = avatarBox.getBoundingClientRect();
        if (ar.width > 8 && ar.height > 8) {
          textLeft = Math.max(textLeft, ar.right + 10);
          const drew = tryDrawImageSafe(avatarImg, ar.left, ar.top, ar.width, ar.height, ar.width / 2);
          if (!drew) {
            roundRectPath(ctx, ar.left, ar.top, ar.width, ar.height, ar.width / 2);
            ctx.fillStyle = '#2b3a55';
            ctx.fill();
          }
        }
      }

      // Header: Author name + #mesid + timestamp
      const mesIdStr = `#${mesEl.getAttribute('mesid') ?? ''}`;
      const nameStr = mesEl.querySelector?.('.name_text')?.textContent?.trim()
        || mesEl.getAttribute('ch_name')
        || 'Character';
      const timeStr = mesEl.querySelector?.('.timestamp')?.textContent?.trim() || '';

      ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#eef4ff';
      ctx.fillText?.(nameStr, textLeft, mr.top + 20);

      ctx.font = '11px ui-monospace, monospace';
      ctx.fillStyle = '#8bb8ff';
      ctx.fillText?.(`${mesIdStr}  ${timeStr}`, mr.left + 10, mr.top + Math.min(mr.height - 6, 72));

      // Penetrate any live same-origin TavernHelper `<iframe>` cards inside `.mes`
      const iframes = typeof mesEl.querySelectorAll === 'function'
        ? Array.from(mesEl.querySelectorAll('iframe'))
        : [];
      let contentStartY = mr.top + 38;

      for (const frame of iframes) {
        if (typeof frame.getBoundingClientRect !== 'function') continue;
        const fr = frame.getBoundingClientRect();
        if (fr.width <= 4 || fr.height <= 4) continue;

        roundRectPath(ctx, fr.left, fr.top, fr.width, fr.height, 8);
        ctx.fillStyle = 'rgba(17, 27, 42, 0.95)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(91, 166, 255, 0.45)';
        ctx.lineWidth = 1;
        ctx.stroke();

        let frameSummaryText = `⚡ 前端交互沙箱 (${Math.round(fr.width)}×${Math.round(fr.height)})`;
        try {
          const subDoc = frame.contentDocument;
          if (subDoc?.body) {
            const rawTxt = String(subDoc.body.innerText || subDoc.body.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            if (rawTxt) {
              frameSummaryText = maskProseIfRedacted(rawTxt.slice(0, 140), redact);
            }
          }
        } catch {
          // Cross-origin frame safe fallback
        }

        ctx.font = '12px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = '#9be7ff';
        const fLines = wrapTextLines(ctx, frameSummaryText, fr.width - 20, 4);
        fLines.forEach((ln, idx) => {
          ctx.fillText?.(ln, fr.left + 10, fr.top + 20 + idx * 17);
        });
        contentStartY = Math.max(contentStartY, fr.bottom + 12);
      }

      // Prose inside `.mes_text`
      const mesTextEl = mesEl.querySelector?.('.mes_text');
      if (mesTextEl) {
        const rawProse = maskProseIfRedacted(mesTextEl.innerText || mesTextEl.textContent || '', redact);
        ctx.font = '13.5px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = mCs.color || '#dce6f5';
        const maxTextW = Math.max(60, mr.right - textLeft - 12);
        const availLines = Math.max(1, Math.floor((mr.bottom - contentStartY - 8) / 19));
        const lines = wrapTextLines(ctx, rawProse, maxTextW, Math.min(12, availLines));
        lines.forEach((ln, idx) => {
          const y = contentStartY + idx * 19;
          if (y < mr.bottom - 4) {
            ctx.fillText?.(ln, textLeft, y);
          }
        });
      }
    }

    ctx.restore();
  }

  // 3. Paint Native Top Bar (`#top-settings-holder`)
  if (layoutMap.topBarRect) {
    const tr = layoutMap.topBarRect;
    ctx.fillStyle = 'rgba(18, 22, 31, 0.94)';
    ctx.fillRect(tr.left, tr.top, tr.width, tr.height);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.beginPath();
    ctx.moveTo(tr.left, tr.bottom);
    ctx.lineTo(tr.right, tr.bottom);
    ctx.stroke();

    ctx.font = '13px system-ui, sans-serif';
    ctx.fillStyle = '#b9c8de';
    const tabIcons = ['⚙ AI', '🔌 API', 'A 格式', '📖 世界书', '👤 用户', '🖼 背景', '📦 扩展', '😊 表情', '🪪 角色'];
    const slotW = tr.width / tabIcons.length;
    tabIcons.forEach((lbl, idx) => {
      ctx.fillText?.(lbl.split(' ')[0], tr.left + idx * slotW + slotW * 0.32, tr.top + tr.height * 0.66);
    });
  }

  // 4. Paint Bottom `#send_form` Frosted Input Bar
  if (layoutMap.sendFormRect && layoutMap.sendFormRect.height > 0) {
    const sr = layoutMap.sendFormRect;
    roundRectPath(ctx, sr.left, sr.top, sr.width, sr.height, 8);
    ctx.fillStyle = 'rgba(22, 27, 38, 0.94)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(130, 172, 245, 0.25)';
    ctx.stroke();

    const ta = doc?.querySelector?.('body > #sheld #send_textarea') || doc?.getElementById?.('send_textarea');
    const hint = ta?.getAttribute?.('placeholder') || '输入想发送的消息...';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillStyle = '#8fa3bf';
    ctx.fillText?.(`☰ ✨   ${hint}`, sr.left + 12, sr.top + Math.min(sr.height - 8, 26));
  }

  // 5. Paint OCE Quick Switch Mini-Capsule (`#st-stage-hud`)
  const hudEl = doc.getElementById?.('st-stage-hud');
  if (hudEl && !hudEl.hidden && layoutMap.hudRect) {
    const hr = layoutMap.hudRect;
    roundRectPath(ctx, hr.left, hr.top, hr.width, hr.height, 16);
    ctx.fillStyle = 'rgba(12, 18, 30, 0.92)';
    ctx.fill();
    ctx.strokeStyle = layoutMap.oceStageMode ? 'rgba(60, 208, 143, 0.65)' : 'rgba(130, 172, 245, 0.45)';
    ctx.stroke();

    ctx.font = 'bold 11.5px system-ui, sans-serif';
    ctx.fillStyle = layoutMap.oceStageMode ? '#a6f7d0' : '#dce7f7';
    const hudTxt = (hudEl.innerText || hudEl.textContent || '⚡ 超频 ON  ⚙').replace(/\s+/g, ' ').trim();
    ctx.fillText?.(hudTxt.slice(0, 32), hr.left + 10, hr.top + hr.height * 0.64);
  }

  // 6. Watermark header strip for developer QA clarity
  let dataUrl = null;
  try {
    dataUrl = typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : null;
  } catch (err) {
    return { ok: false, error: err.message, layoutMap, dataUrl: null };
  }

  return {
    ok: Boolean(dataUrl),
    mimeType: 'image/png',
    width: canvas.width,
    height: canvas.height,
    dataUrl,
    layoutMap,
  };
}
