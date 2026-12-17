/**
 * @file src/stage/virtual-history.js
 * ST-Overclocking Engine — virtualize native SillyTavern messages within the existing chat.
 * Keep the live tail, pinned messages and editors even when the viewport is far away.
 * - Three-zone lifecycle driven by `#chat` scroll position:
 *   1. Active Zone (`[activeStart .. activeEnd]` + pinned floors): live `.mes` & live `<iframe>`s.
 *   2. Frozen Zone (`freezePad` floors just outside Active Zone): `.mes.st-oce-frozen` with
 *      content-visibility and an intrinsic size hint. Scripts can keep running off screen.
 *   3. Unloaded Zone (`< mountStart` above and `> mountEnd` below): exact outer height
 *      (`rect.height + marginTop + marginBottom + chatRowGap`) recorded in `FenwickHeightIndex`,
 *      iframes blanked & released (`about:blank`), and cumulative height absorbed 1:1 into
 *      `#st-oce-top-spacer` and `#st-oce-bottom-spacer`.
 * - Dual-Layer Scroll-Anchor Lock:
 *   1. Native CSS `overflow-anchor: auto` on visible `.mes` + `overflow-anchor: none` on spacers/frozen
 *      preserves native Android touch fling physics without JS interruption when supported.
 *   2. Synchronous mount/unload & async `ResizeObserver` visual-offset verification snaps
 *      `chatEl.scrollTop` back within the same frame whenever any above-viewport floor changes
 *      height by >= 0.5px, keeping visual drift strictly `< 1px`.
 */

import { escapeHtmlBasic } from '../core/st-bridge.js';
import {
  isEditingFloor,
  getDirectMesChildren,
  withSortedFirstInsertion,
  releaseMesIframes,
} from '../hijack/tail-window.js';

export const DEFAULT_ESTIMATED_HEIGHT = 220;
export const DEFAULT_OVERSCAN = 2;
const UNLOAD_HYSTERESIS_FLOORS = 1;

/**
 * O(log N) Fenwick Tree (Binary Indexed Tree) for variable-height floor prefix sums
 * and single-pass bit-lifting `findStartIndex(scrollTop)`.
 */
export class FenwickHeightIndex {
  /** @type {number} */
  #count = 0;
  /** @type {number} */
  #defaultHeight = DEFAULT_ESTIMATED_HEIGHT;
  /** @type {Float64Array} */
  #heights = new Float64Array(0);
  /** @type {Uint8Array} */
  #measured = new Uint8Array(0);
  /** @type {Float64Array} 1-indexed BIT */
  #tree = new Float64Array(1);

  constructor(count = 0, defaultHeight = DEFAULT_ESTIMATED_HEIGHT) {
    this.#defaultHeight = Math.max(16, Number(defaultHeight) || DEFAULT_ESTIMATED_HEIGHT);
    this.setCount(count);
  }

  get count() {
    return this.#count;
  }

  setCount(nextCount) {
    const n = Math.max(0, Math.floor(Number(nextCount) || 0));
    if (n === this.#count && this.#heights.length >= n) return;

    const nextHeights = new Float64Array(n);
    const nextMeasured = new Uint8Array(n);
    const preserve = Math.min(this.#count, n);

    for (let i = 0; i < preserve; i += 1) {
      nextHeights[i] = this.#heights[i];
      nextMeasured[i] = this.#measured[i];
    }
    for (let i = preserve; i < n; i += 1) {
      nextHeights[i] = this.#defaultHeight;
    }

    this.#count = n;
    this.#heights = nextHeights;
    this.#measured = nextMeasured;
    this.#rebuildTree();
  }

  reset(nextCount = 0) {
    this.#count = 0;
    this.#heights = new Float64Array(0);
    this.#measured = new Uint8Array(0);
    this.#tree = new Float64Array(1);
    this.setCount(nextCount);
  }

  #rebuildTree() {
    const n = this.#count;
    const tree = new Float64Array(n + 1);
    for (let i = 1; i <= n; i += 1) {
      tree[i] += this.#heights[i - 1];
      const parent = i + (i & -i);
      if (parent <= n) {
        tree[parent] += tree[i];
      }
    }
    this.#tree = tree;
  }

  getHeight(index) {
    if (index < 0 || index >= this.#count) return 0;
    return this.#heights[index];
  }

  isMeasured(index) {
    if (index < 0 || index >= this.#count) return false;
    return this.#measured[index] === 1;
  }

  setHeight(index, height) {
    if (index < 0 || index >= this.#count) return 0;
    const clamped = Math.max(24, Number(height) || this.#defaultHeight);
    const prev = this.#heights[index];
    this.#measured[index] = 1;
    const delta = clamped - prev;
    if (Math.abs(delta) < 0.25) return 0;

    this.#heights[index] = clamped;
    for (let i = index + 1; i <= this.#count; i += i & -i) {
      this.#tree[i] += delta;
    }
    return delta;
  }

  getOffsetTop(index) {
    if (this.#count === 0 || index <= 0) return 0;
    const limit = Math.min(this.#count, Math.floor(index));
    let sum = 0;
    for (let i = limit; i > 0; i -= i & -i) {
      sum += this.#tree[i];
    }
    return sum;
  }

  getRangeSum(startIndex, endIndexInclusive) {
    if (this.#count === 0 || endIndexInclusive < startIndex) return 0;
    return this.getOffsetTop(endIndexInclusive + 1) - this.getOffsetTop(startIndex);
  }

  getTotalHeight() {
    return this.getOffsetTop(this.#count);
  }

  findStartIndex(scrollTop) {
    if (this.#count <= 1 || scrollTop <= 0) return 0;

    let idx = 0;
    let acc = 0;
    let bitMask = 1;
    while ((bitMask << 1) > 0 && (bitMask << 1) <= this.#count) {
      bitMask <<= 1;
    }

    for (let step = bitMask; step > 0; step >>= 1) {
      const next = idx + step;
      if (next <= this.#count && acc + this.#tree[next] <= scrollTop) {
        idx = next;
        acc += this.#tree[next];
      }
    }

    return Math.min(this.#count - 1, idx);
  }
}

/**
 * Utility helpers retained for diagnostic/sanitizer unit compatibility.
 */
export function stripHeavySandboxContent(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { cleanedText: '', sandboxCount: 0, titles: [] };
  }
  let sandboxCount = 0;
  const titles = [];
  const captureTitle = (snippet) => {
    const m = /<title[^>]*>([^<]{1,60})<\/title>/i.exec(snippet);
    if (m && m[1]?.trim()) {
      const t = m[1].trim();
      if (!titles.includes(t)) titles.push(t);
    }
  };

  let text = rawText;
  text = text.replace(/```([a-zA-Z0-9_-]*)\s*\n([\s\S]*?)```/g, (full, lang, body) => {
    const lowerLang = (lang || '').toLowerCase();
    const looksLikeHtmlSandbox = lowerLang === 'html'
      || lowerLang === 'htm'
      || lowerLang === 'xhtml'
      || /<!doctype\s+html|<html\b|<script\b|<iframe\b|<body\b/i.test(body);
    if (!looksLikeHtmlSandbox) return full;
    sandboxCount += 1;
    captureTitle(body);
    return '\n@@ST_STAGE_SANDBOX_MARKER@@\n';
  });
  text = text.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>|<iframe\b[^>]*\/?>/gi, (m) => {
    sandboxCount += 1;
    captureTitle(m);
    return '\n@@ST_STAGE_SANDBOX_MARKER@@\n';
  });
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, () => {
    sandboxCount += 1;
    return '\n@@ST_STAGE_SANDBOX_MARKER@@\n';
  });
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  text = text.replace(/(?:@@ST_STAGE_SANDBOX_MARKER@@\s*){2,}/g, '@@ST_STAGE_SANDBOX_MARKER@@\n');

  return { cleanedText: text, sandboxCount, titles };
}

export function sanitizeFormattedVirtualHtml(formattedHtml) {
  if (typeof formattedHtml !== 'string' || formattedHtml.length === 0) {
    return { safeHtml: '', extraSandboxes: 0 };
  }
  let extraSandboxes = 0;
  let html = formattedHtml;
  html = html.replace(/<div\b[^>]*class=["'][^"']*TH-render[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, () => {
    extraSandboxes += 1;
    return '@@ST_STAGE_SANDBOX_MARKER@@';
  });
  html = html.replace(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (full, codeBody) => {
    const plain = String(codeBody || '')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>');
    if (/<!doctype\s+html|<html\b|<head\b|<body\b|<script\b/i.test(plain)) {
      extraSandboxes += 1;
      return '@@ST_STAGE_SANDBOX_MARKER@@';
    }
    return full;
  });
  html = html.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>|<iframe\b[^>]*\/?>/gi, () => {
    extraSandboxes += 1;
    return '@@ST_STAGE_SANDBOX_MARKER@@';
  });
  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, () => {
    extraSandboxes += 1;
    return '@@ST_STAGE_SANDBOX_MARKER@@';
  });
  html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  html = html.replace(/<(?:object|embed|applet)\b[^>]*>[\s\S]*?<\/(?:object|embed|applet)>/gi, '');
  html = html.replace(/\s+on[a-zA-Z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2');
  return { safeHtml: escapeHtmlBasic ? html : html, extraSandboxes };
}

/**
 * Creates the In-Place Native `#chat` 3-Zone Viewport Sliding Window & Scroll-Anchor Lock Engine.
 */
export function createVirtualHistory({
  bridge,
  tailWindow,
  stageBus = null,
  overscan = DEFAULT_OVERSCAN,
  estimatedItemHeight = DEFAULT_ESTIMATED_HEIGHT,
}) {
  const heightIndex = new FenwickHeightIndex(0, estimatedItemHeight);
  const observedMesSet = new WeakSet();
  const gapSpacers = [];
  let mountedMessages = new WeakMap();
  let idObserver = null;

  let cutoffIndex = 0;
  let activeStart = 0;
  let activeEnd = -1;
  let mountStart = 0;
  let mountEnd = -1;
  let frozenCount = 0;
  let maxAnchorDriftPx = 0;
  let enabled = false;
  let swipeRefreshPending = false;
  let isSyncingDom = false;

  let topSpacerEl = null;
  let bottomSpacerEl = null;
  let resizeObserver = null;
  let scrollRafId = null;
  let boundScrollEl = null;
  let lastRenderScrollTop = 0;
  let lastRowGap = null;
  let hydrateTimer = null;
  const pendingHydrateIds = new Set();

  /** @type {{ el: HTMLElement, id: number, visualTop: number } | null} */
  let liveAnchorSnapshot = null;

  function getScrollContainer() {
    return bridge.getChatElement() || bridge.getSheldElement();
  }

  function flushPendingHydration() {
    if (hydrateTimer !== null) {
      clearTimeout(hydrateTimer);
      hydrateTimer = null;
    }
    if (!enabled || pendingHydrateIds.size === 0 || topSpacerEl?.parentNode !== boundScrollEl) {
      pendingHydrateIds.clear();
      return;
    }
    const chatEl = bridge.getChatElement();
    const mountedNow = new Set(
      getDirectMesChildren(chatEl).map((el) => Number(el.getAttribute('mesid'))).filter(Number.isInteger),
    );
    const idsToHydrate = [...pendingHydrateIds].filter((id) => mountedNow.has(id)).sort((a, b) => a - b);
    pendingHydrateIds.clear();
    if (idsToHydrate.length === 0) return;

    const evSource = bridge.getEventSource();
    const evTypes = bridge.getEventTypes();
    const runGuarded = tailWindow?.runWithInternalMountGuard || ((fn) => fn());
    if (evSource && typeof evSource.emit === 'function') {
      runGuarded(() => {
        for (const mountedId of idsToHydrate) {
          try {
            evSource.emit('TH_REQUEST_RENDER_MESSAGE', mountedId);
          } catch {
            // Ignore
          }
        }
        if (evTypes?.MORE_MESSAGES_LOADED) {
          try {
            evSource.emit(evTypes.MORE_MESSAGES_LOADED);
          } catch {
            // Ignore
          }
        }
      });
    }
  }

  function readChatFlexGapPx(chatEl) {
    const win = bridge.getWindow();
    if (!chatEl || !win || typeof win.getComputedStyle !== 'function') return 0;
    try {
      const cs = win.getComputedStyle(chatEl);
      const rg = parseFloat(cs.rowGap);
      if (Number.isFinite(rg) && rg > 0) return rg;
      const g = parseFloat(cs.gap);
      return Number.isFinite(g) && g > 0 ? g : 0;
    } catch {
      return 0;
    }
  }

  function measureMesOuterHeight(mesEl, chatGapPx = 0) {
    if (!mesEl) return 0;
    let rectH = 0;
    if (typeof mesEl.getBoundingClientRect === 'function') {
      try {
        rectH = mesEl.getBoundingClientRect().height || 0;
      } catch {
        rectH = 0;
      }
    }
    if (!rectH && mesEl.offsetHeight > 0) {
      rectH = mesEl.offsetHeight;
    }
    if (rectH <= 0) return 0;

    let mt = 0;
    let mb = 0;
    const win = bridge.getWindow();
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(mesEl);
        mt = parseFloat(cs.marginTop) || 0;
        mb = parseFloat(cs.marginBottom) || 0;
      } catch {
        // Ignore
      }
    }
    return rectH + mt + mb + chatGapPx;
  }

  function observeMesNode(mesEl) {
    if (!mesEl || !resizeObserver || observedMesSet.has(mesEl)) return;
    observedMesSet.add(mesEl);
    resizeObserver.observe(mesEl);
  }

  function unobserveMesNode(mesEl) {
    if (!mesEl || !resizeObserver) return;
    try {
      observedMesSet.delete(mesEl);
      resizeObserver.unobserve(mesEl);
    } catch {
      // Ignore
    }
  }

  function getVisualTopRelativeToScrollBox(el, scrollBox) {
    if (!el || !scrollBox) return null;
    if (typeof el.getBoundingClientRect === 'function' && typeof scrollBox.getBoundingClientRect === 'function') {
      try {
        return el.getBoundingClientRect().top - scrollBox.getBoundingClientRect().top;
      } catch {
        // Fall through
      }
    }
    if (typeof el.offsetTop === 'number' && typeof scrollBox.scrollTop === 'number') {
      return el.offsetTop - scrollBox.scrollTop;
    }
    return null;
  }

  function captureFirstVisibleAnchor(chatEl, candidateIdsSet = null, mesList = getDirectMesChildren(chatEl)) {
    const scrollBox = getScrollContainer();
    if (!chatEl || !scrollBox) return null;

    if (mesList.length === 0) return null;

    let boxTop = 0;
    let boxHeight = 0;
    const hasRect = typeof scrollBox.getBoundingClientRect === 'function';
    if (hasRect) {
      try {
        const br = scrollBox.getBoundingClientRect();
        boxTop = br.top;
        if (br.height > 0) boxHeight = br.height;
      } catch {
        // Ignore
      }
    }

    if (!boxHeight) boxHeight = scrollBox.clientHeight || 720;
    let fallbackCandidate = null;
    for (let i = 0; i < mesList.length; i += 1) {
      const el = mesList[i];
      const id = Number(el.getAttribute('mesid'));
      if (!Number.isInteger(id)) continue;
      if (candidateIdsSet && !candidateIdsSet.has(id)) continue;

      if (hasRect && typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        const visualTop = r.top - boxTop;
        fallbackCandidate ??= { el, id, visualTop };
        if (r.height > 0 && r.bottom > boxTop + 4 && r.top < boxTop + boxHeight) {
          return { el, id, visualTop };
        }
      } else {
        const visualTop = getVisualTopRelativeToScrollBox(el, scrollBox);
        if (visualTop === null) continue;
        fallbackCandidate ??= { el, id, visualTop };
        if (visualTop + (el.offsetHeight || 140) > 4) return { el, id, visualTop };
      }
    }

    return fallbackCandidate;
  }

  function ensureSpacersMounted(attach = false) {
    const doc = bridge.getDocument();
    const chatEl = bridge.getChatElement();
    if (!doc || !chatEl) return false;
    // ST clears #chat before awaiting metadata for the next conversation.
    // Scroll and message callbacks must leave that gap to native printMessages.
    // Only enable or CHAT_CHANGED may attach a fresh viewport.
    if (!attach && topSpacerEl?.parentNode !== chatEl) return false;

    if (!topSpacerEl || topSpacerEl.ownerDocument !== doc) {
      const existingTop = doc.getElementById?.('st-oce-top-spacer');
      topSpacerEl = existingTop || doc.createElement('st-oce-spacer');
      topSpacerEl.id = 'st-oce-top-spacer';
      topSpacerEl.className = 'st-oce-spacer st-oce-spacer-top';
      topSpacerEl.setAttribute('aria-hidden', 'true');
      topSpacerEl.hidden = true;
    }

    if (!bottomSpacerEl || bottomSpacerEl.ownerDocument !== doc) {
      const existingBottom = doc.getElementById?.('st-oce-bottom-spacer');
      bottomSpacerEl = existingBottom || doc.createElement('st-oce-spacer');
      bottomSpacerEl.id = 'st-oce-bottom-spacer';
      bottomSpacerEl.className = 'st-oce-spacer st-oce-spacer-bottom';
      bottomSpacerEl.setAttribute('aria-hidden', 'true');
      bottomSpacerEl.hidden = true;
    }

    if (topSpacerEl.parentNode !== chatEl || chatEl.children[0] !== topSpacerEl) {
      chatEl.insertBefore(topSpacerEl, chatEl.firstChild || null);
    }

    const fastStreamEl = chatEl.querySelector?.('#st-fast-stream') || null;
    if (bottomSpacerEl.parentNode !== chatEl) {
      chatEl.insertBefore(bottomSpacerEl, fastStreamEl);
    }

    setupResizeObserver();
    bindScrollContainer(getScrollContainer());
    return true;
  }

  function setupResizeObserver() {
    if (resizeObserver) return;
    const win = bridge.getWindow();
    const RO = win?.ResizeObserver || globalThis.ResizeObserver;
    if (typeof RO !== 'function') return;

    resizeObserver = new RO((entries) => {
      if (!enabled || isSyncingDom) return;
      const chatEl = bridge.getChatElement();
      const scrollBox = getScrollContainer();
      if (!chatEl || !scrollBox) return;

      const chatGapPx = readChatFlexGapPx(chatEl);
      let anyAboveAnchorChanged = false;
      const anchor = liveAnchorSnapshot && liveAnchorSnapshot.el?.parentNode === chatEl
        ? liveAnchorSnapshot
        : captureFirstVisibleAnchor(chatEl);

      for (const entry of entries) {
        const target = entry.target;
        const id = Number(target.getAttribute?.('mesid'));
        if (!Number.isInteger(id) || id < 0 || id >= heightIndex.count) continue;

        const measuredH = measureMesOuterHeight(target, chatGapPx);
        if (measuredH > 0) {
          const delta = heightIndex.setHeight(id, measuredH);
          if (target.classList?.contains('st-oce-frozen')) {
            target.style.containIntrinsicSize = `auto ${Math.round(measuredH)}px`;
          }
          if (delta !== 0 && anchor && id < anchor.id) {
            anyAboveAnchorChanged = true;
          }
        }
      }

      if (anyAboveAnchorChanged && anchor && anchor.el?.parentNode === chatEl) {
        const nowTop = getVisualTopRelativeToScrollBox(anchor.el, scrollBox);
        if (nowTop !== null) {
          const drift = nowTop - anchor.visualTop;
          if (Math.abs(drift) >= 0.75) {
            scrollBox.scrollTop += drift;
          }
          const postTop = getVisualTopRelativeToScrollBox(anchor.el, scrollBox);
          if (postTop !== null) {
            const residual = Math.abs(postTop - anchor.visualTop);
            if (residual > maxAnchorDriftPx) maxAnchorDriftPx = residual;
          }
        }
      }
      liveAnchorSnapshot = captureFirstVisibleAnchor(chatEl);
    });
  }

  // ST assigns sequential DOM ids after deleting, copying or moving a message.
  // A virtual window has gaps. Follow the actual chat objects across renumbering.
  function reconcileMessageIds(nodes, chat) {
    if (!Array.isArray(chat)) return;
    let positions;
    for (const node of nodes) {
      const message = mountedMessages.get(node);
      if (!message || chat[Number(node.getAttribute('mesid'))] === message) continue;
      positions ??= new Map(chat.map((item, index) => [item, index]));
      const id = positions.get(message);
      if (id === undefined) continue;
      node.setAttribute('mesid', String(id));
      const label = node.querySelector('.mesIDDisplay');
      if (label) label.textContent = '#' + id;
    }
    if (positions) {
      heightIndex.reset(chat.length);
      pendingHydrateIds.clear();
      tailWindow?.remapPinned?.(positions);
    }
  }

  function bindScrollContainer(scrollEl) {
    if (!scrollEl || boundScrollEl === scrollEl) return;
    unbindScrollContainer();
    boundScrollEl = scrollEl;
    boundScrollEl.addEventListener('scroll', onScroll, { passive: true });
    const Observer = bridge.getWindow()?.MutationObserver;
    if (Observer) {
      idObserver = new Observer(records => {
        if (!enabled || isSyncingDom || !records.some(r => r.target.parentNode === boundScrollEl &&
          r.target.classList?.contains('mes') && r.oldValue !== r.target.getAttribute('mesid'))) return;
        reconcileMessageIds(getDirectMesChildren(boundScrollEl), bridge.getChat());
        onScroll();
      });
      idObserver.observe(scrollEl, { attributes: true, attributeOldValue: true, attributeFilter: ['mesid'], subtree: true });
    }
  }

  function unbindScrollContainer() {
    idObserver?.disconnect();
    idObserver = null;
    if (boundScrollEl) {
      boundScrollEl.removeEventListener('scroll', onScroll);
      boundScrollEl = null;
    }
    if (scrollRafId !== null) {
      const win = bridge.getWindow();
      const cxl = win?.cancelAnimationFrame || globalThis.cancelAnimationFrame || clearTimeout;
      cxl(scrollRafId);
      scrollRafId = null;
    }
  }

  function onScroll() {
    if (!enabled || isSyncingDom) return;
    if (scrollRafId !== null) return;
    const win = bridge.getWindow();
    const req = win?.requestAnimationFrame
      || globalThis.requestAnimationFrame
      || ((cb) => setTimeout(cb, 16));
    scrollRafId = req(() => {
      scrollRafId = null;
      renderNow({ scrolling: true });
    });
  }

  // Use one spacer per missing range, always before its next real floor.
  // Only spacers move. In particular the true tail stays AFTER the historical gap.
  function updateSpacersFromMountedSet(chatLength, mountedIdSet, nodes) {
    if (!topSpacerEl || !bottomSpacerEl) return;
    const chatEl = bridge.getChatElement();
    nodes ??= getDirectMesChildren(chatEl);
    const setPad = (el, height, before) => {
      const px = Math.max(0, Math.round(height * 100) / 100);
      if (before && el.nextSibling !== before) chatEl.insertBefore(el, before);
      if (el.style.height !== px + 'px') el.style.height = px + 'px';
      if (el.hidden !== (px <= 0.5)) el.hidden = px <= 0.5;
    };
    const gaps = [];
    let cursor = 0;
    for (const node of nodes) {
      const id = Number(node.getAttribute('mesid'));
      if (!mountedIdSet.has(id) || id < cursor || id >= chatLength) continue;
      if (cursor > 0 && cursor < id) gaps.push([heightIndex.getRangeSum(cursor, id - 1), node]);
      cursor = id + 1;
    }
    const first = Number(nodes[0]?.getAttribute('mesid'));
    setPad(topSpacerEl, mountedIdSet.size && first > 0 ? heightIndex.getOffsetTop(first) : 0);
    if (cursor && cursor < chatLength) gaps.push([heightIndex.getRangeSum(cursor, chatLength - 1), null]);
    const last = gaps.pop();
    setPad(bottomSpacerEl, last?.[0] ?? 0, last?.[1]);
    if (!last?.[1]) {
      const fast = chatEl.querySelector?.('#st-fast-stream') || null;
      if (bottomSpacerEl.nextSibling !== fast) chatEl.insertBefore(bottomSpacerEl, fast);
    }
    while (gapSpacers.length > gaps.length) gapSpacers.pop().remove();
    for (const [i, [height, before]] of gaps.entries()) {
      if (!gapSpacers[i]) {
        const gap = bridge.getDocument().createElement('st-oce-spacer');
        gap.className = 'st-oce-spacer';
        gap.setAttribute('aria-hidden', 'true');
        gapSpacers.push(gap);
      }
      setPad(gapSpacers[i], height, before);
    }
  }

  function applyFreezeStateToMes(mesEl, mesId, shouldFreeze, chatGapPx = 0) {
    if (!mesEl) return;
    if (shouldFreeze) {
      const h = heightIndex.isMeasured(mesId)
        ? heightIndex.getHeight(mesId)
        : (measureMesOuterHeight(mesEl, chatGapPx) || estimatedItemHeight);
      if (!mesEl.classList.contains('st-oce-frozen')) mesEl.classList.add('st-oce-frozen');
      if (mesEl.style) {
        const size = `auto ${Math.round(h)}px`;
        if (mesEl.style.containIntrinsicSize !== size) mesEl.style.containIntrinsicSize = size;
      }
    } else {
      if (mesEl.classList.contains('st-oce-frozen')) mesEl.classList.remove('st-oce-frozen');
      if (mesEl.style && mesEl.style.containIntrinsicSize) {
        mesEl.style.containIntrinsicSize = '';
      }
    }
  }

  /**
   * Synchronizes the 3-Zone Viewport Sliding Window (`Active`, `Frozen`, `Unloaded`)
   * inside native `#chat` with zero-drift scroll anchor compensation.
   */
  function renderNow(opts = {}) {
    if (!enabled) {
      return { renderedCount: 0, cutoffIndex, startIndex: 0, endIndex: -1, totalHeight: 0 };
    }
    if (!ensureSpacersMounted(opts.attach)) {
      return { renderedCount: 0, cutoffIndex, startIndex: 0, endIndex: -1, totalHeight: 0 };
    }

    const chat = bridge.getChat();
    const chatEl = bridge.getChatElement();
    const scrollBox = getScrollContainer();
    if (!chatEl || !scrollBox) {
      return { renderedCount: 0, cutoffIndex, startIndex: 0, endIndex: -1, totalHeight: 0 };
    }

    const mesChildrenBefore = getDirectMesChildren(chatEl);
    reconcileMessageIds(mesChildrenBefore, chat);
    let chatLength = Array.isArray(chat) ? chat.length : 0;
    if (chatLength === 0 && mesChildrenBefore.length > 0) {
      let maxId = -1;
      for (const n of mesChildrenBefore) {
        const id = Number(n.getAttribute('mesid'));
        if (Number.isInteger(id) && id > maxId) maxId = id;
      }
      if (maxId >= 0) chatLength = maxId + 1;
    }

    heightIndex.setCount(chatLength);
    if (chatLength === 0) {
      activeStart = 0;
      activeEnd = -1;
      mountStart = 0;
      mountEnd = -1;
      frozenCount = 0;
      updateSpacersFromMountedSet(0, new Set());
      return { renderedCount: 0, cutoffIndex: 0, startIndex: 0, endIndex: -1, totalHeight: 0 };
    }

    const chatGapPx = readChatFlexGapPx(chatEl);
    // ResizeObserver already tracks size changes on live rows. Recheck every row
    // for a new layout or explicit refresh, and on hosts without the observer.
    const reuse = opts.scrolling && resizeObserver && lastRowGap === chatGapPx;
    lastRowGap = chatGapPx;

    const existingById = new Map();
    for (const node of mesChildrenBefore) {
      const id = Number(node.getAttribute('mesid'));
      if (!Number.isInteger(id) || id < 0 || id >= chatLength) continue;
      existingById.set(id, node);
      if (reuse && observedMesSet.has(node) && mountedMessages.get(node) === chat?.[id] && heightIndex.isMeasured(id)) continue;
      mountedMessages.set(node, chat?.[id]);
      observeMesNode(node);
      const h = measureMesOuterHeight(node, chatGapPx);
      if (h > 0) {
        heightIndex.setHeight(id, h);
      }
    }

    const win = bridge.getWindow();
    const viewportH = Math.max(
      280,
      scrollBox.clientHeight || bridge.getSheldElement()?.clientHeight || win?.innerHeight || 760,
    );
    const totalEstH = heightIndex.getTotalHeight();
    const rawScrollTop = Math.max(0, Number(scrollBox.scrollTop) || 0);
    const scrollStepDeltaPx = Math.abs(rawScrollTop - lastRenderScrollTop);
    lastRenderScrollTop = rawScrollTop;

    const tailK = Math.max(1, Number(tailWindow?.getTailSize?.()) || 6);
    const pinnedSet = tailWindow?.getPinnedMesIds?.() || new Set();

    // Determine whether viewport is currently at/near the very bottom of the chat
    const maxScroll = Math.max(0, (scrollBox.scrollHeight || totalEstH) - viewportH);
    const stickToBottom = Boolean(opts.stickToBottom)
      || (opts.targetFloorId === undefined && maxScroll > 0 && rawScrollTop >= maxScroll - 24)
      || (opts.targetFloorId === undefined && rawScrollTop === 0 && mountEnd === -1 && existingById.has(chatLength - 1));

    let nextActiveStart = 0;
    let nextActiveEnd = chatLength - 1;
    let nextMountStart = 0;
    let nextMountEnd = chatLength - 1;

    // When `tailK` is small (e.g. explicit K=2 benchmark or mobile K=5), honor exact tail budget at bottom,
    // and use `overscan` as the warm Frozen buffer when scrolling!
    const freezePad = stickToBottom ? 0 : Math.max(1, Math.min(3, overscan));
    const activePad = Math.max(1, Math.floor(overscan));

    if (opts.targetFloorId !== undefined) {
      const targetId = Math.max(0, Math.min(chatLength - 1, Number(opts.targetFloorId)));
      const half = Math.max(1, Math.floor(tailK / 2));
      nextActiveStart = Math.max(0, targetId - half);
      nextActiveEnd = Math.min(chatLength - 1, Math.max(targetId + half, nextActiveStart + tailK - 1));
      nextMountStart = Math.max(0, nextActiveStart - freezePad);
      nextMountEnd = Math.min(chatLength - 1, nextActiveEnd + freezePad);
    } else if (stickToBottom) {
      nextActiveStart = Math.max(0, chatLength - tailK);
      nextActiveEnd = chatLength - 1;
      nextMountStart = nextActiveStart;
      nextMountEnd = nextActiveEnd;
    } else {
      const visStart = heightIndex.findStartIndex(rawScrollTop);
      const visEnd = heightIndex.findStartIndex(rawScrollTop + viewportH - 1);

      nextActiveStart = Math.max(0, visStart - activePad);
      nextActiveEnd = Math.min(chatLength - 1, visEnd + activePad);

      // Ensure at least `tailK` floors in active window
      if (nextActiveEnd - nextActiveStart + 1 < tailK) {
        const deficit = tailK - (nextActiveEnd - nextActiveStart + 1);
        const addBefore = Math.floor(deficit / 2);
        const addAfter = deficit - addBefore;
        nextActiveStart = Math.max(0, nextActiveStart - addBefore);
        nextActiveEnd = Math.min(chatLength - 1, nextActiveEnd + addAfter);
        if (nextActiveEnd - nextActiveStart + 1 < tailK) {
          nextActiveStart = Math.max(0, nextActiveEnd - tailK + 1);
        }
      }

      nextMountStart = Math.max(0, nextActiveStart - freezePad);
      nextMountEnd = Math.min(chatLength - 1, nextActiveEnd + freezePad);
    }

    cutoffIndex = Math.max(0, chatLength - tailK);

    // Build desired keep-set with 1-floor unload hysteresis during scrolling so micro-wiggles never thrash DOM!
    const desiredIds = new Set();
    for (let id = nextMountStart; id <= nextMountEnd; id += 1) {
      desiredIds.add(id);
    }
    // Native deleteLastMessage, swipe controls and stream processors use the
    // last physical .mes. Keep its identity even while reading older messages.
    desiredIds.add(chatLength - 1);
    for (const [id, node] of existingById) {
      if (!isEditingFloor(node)) continue;
      pinnedSet.add(id);
      if (id > 0) desiredIds.add(id - 1);
      if (id + 1 < chatLength) desiredIds.add(id + 1);
    }
    for (const pid of pinnedSet) {
      if (pid >= 0 && pid < chatLength) desiredIds.add(pid);
    }

    const unloadKeepLow = stickToBottom ? nextMountStart : Math.max(0, nextMountStart - UNLOAD_HYSTERESIS_FLOORS);
    const unloadKeepHigh = stickToBottom ? nextMountEnd : Math.min(chatLength - 1, nextMountEnd + UNLOAD_HYSTERESIS_FLOORS);

    const survivingIds = new Set(desiredIds);
    if (!opts.forceExactWindow) {
      for (const existingId of existingById.keys()) {
        if (existingId >= unloadKeepLow && existingId <= unloadKeepHigh) {
          survivingIds.add(existingId);
          if (existingId < nextMountStart) nextMountStart = existingId;
          if (existingId > nextMountEnd) nextMountEnd = existingId;
        }
      }
    }

    // 2. Capture Visual Finger Anchor BEFORE any DOM removal or insertion!
    const anchorBefore = (!stickToBottom && opts.targetFloorId === undefined && rawScrollTop > 2)
      ? captureFirstVisibleAnchor(chatEl, survivingIds, mesChildrenBefore)
      : null;
    let mountedNodes = mesChildrenBefore;

    isSyncingDom = true;
    try {
      // Capture the final geometry of departing rows before removing any of them.
      if (reuse) {
        for (const [id, node] of existingById) {
          if (survivingIds.has(id)) continue;
          const h = measureMesOuterHeight(node, chatGapPx);
          if (h > 0) heightIndex.setHeight(id, h);
        }
      }
      for (const [id, node] of existingById) {
        if (!survivingIds.has(id)) {
          unobserveMesNode(node);
          releaseMesIframes(node);
          node.remove();
          existingById.delete(id);
        }
      }

      // 4. Mount missing floors inside `desiredIds` in strict ascending `mesid` order (0 sibling reparents!)
      const newlyMountedIds = [];
      if (existingById.size < survivingIds.size) {
        const sortedDesired = [...desiredIds].sort((a, b) => a - b);
        const runGuarded = tailWindow?.runWithInternalMountGuard || ((fn) => fn());
        const surviving = [...existingById];
        let cursor = 0;
        const fast = chatEl.querySelector?.('#st-fast-stream') || null;

        runGuarded(() => {
          for (const id of sortedDesired) {
            if (existingById.has(id) || !Array.isArray(chat) || !chat[id] || tailWindow?.isPendingNative?.(chat[id])) continue;

            while (cursor < surviving.length && surviving[cursor][0] < id) cursor++;
            const nextHigher = surviving[cursor]?.[1] || fast;
            const result = withSortedFirstInsertion(chatEl, id, nextHigher, () =>
              bridge.addOneMessage(chat[id], { type: 'normal', forceId: id, scroll: false, showSwipes: false }));
            const newlyMounted = result?.[0] || result || chatEl.querySelector('.mes[mesid="' + id + '"]');
            if (newlyMounted?.parentNode === chatEl) {
              existingById.set(id, newlyMounted);
              mountedMessages.set(newlyMounted, chat[id]);
              newlyMountedIds.push(id);
              observeMesNode(newlyMounted);
            }
          }
        });
      }
      for (const id of newlyMountedIds) {
        // On a return trip the index already knows this row. Observe the new node
        // for changes instead of forcing a layout between insertion and freezing.
        if (reuse && heightIndex.isMeasured(id)) continue;
        const h = measureMesOuterHeight(existingById.get(id), chatGapPx);
        if (h > 0) heightIndex.setHeight(id, h);
      }

      // 5. Apply Active vs Frozen CSS state (`content-visibility: auto` on Frozen buffer)
      activeStart = nextActiveStart;
      activeEnd = nextActiveEnd;
      mountStart = nextMountStart;
      mountEnd = nextMountEnd;

      let nextFrozenCount = 0;
      for (const [id, node] of existingById.entries()) {
        const isActive = (id >= activeStart && id <= activeEnd) || pinnedSet.has(id);
        const shouldFreeze = !isActive;
        if (shouldFreeze) nextFrozenCount += 1;
        if (node.classList.contains('last_mes') !== (id === chatLength - 1)) {
          node.classList.toggle('last_mes', id === chatLength - 1);
        }
        applyFreezeStateToMes(node, id, shouldFreeze, chatGapPx);
      }
      frozenCount = nextFrozenCount;

      // ST 1.18+ indexes the swipe buttons by firstDisplayedId + DOM index.
      // Let the retained tail keep its native controls across a historical gap.
      const contiguous = existingById.size > 0 &&
        existingById.size === chatLength - Math.min(...existingById.keys());
      if (!contiguous) swipeRefreshPending = true;
      else if (newlyMountedIds.length || swipeRefreshPending) {
        swipeRefreshPending = false;
        bridge.refreshSwipeButtons?.();
      }

      // Ensure top & bottom spacers stay at exact start/end positions inside `#chat`
      ensureSpacersMounted();
      if (newlyMountedIds.length || existingById.size !== mesChildrenBefore.length) {
        mountedNodes = getDirectMesChildren(chatEl);
      }
      updateSpacersFromMountedSet(chatLength, existingById, mountedNodes);

      // Hide native `#show_more_messages` inside `#chat` while OCE viewport scrolling is active
      const showMoreEl = chatEl.querySelector?.('#show_more_messages');
      if (showMoreEl && !showMoreEl.hidden) showMoreEl.hidden = true;

      // 6. Dual-Layer Visual Anchor Lock: compensate any above-viewport height delta in the SAME frame!
      if (anchorBefore && anchorBefore.el?.parentNode === chatEl) {
        const nowTop = getVisualTopRelativeToScrollBox(anchorBefore.el, scrollBox);
        if (nowTop !== null) {
          const drift = nowTop - anchorBefore.visualTop;
          let verifiedTop = nowTop;
          if (Math.abs(drift) >= 0.5) {
            scrollBox.scrollTop += drift;
            verifiedTop = getVisualTopRelativeToScrollBox(anchorBefore.el, scrollBox);
          }
          if (verifiedTop !== null) {
            const residual = Math.abs(verifiedTop - anchorBefore.visualTop);
            if (residual > maxAnchorDriftPx) maxAnchorDriftPx = residual;
          }
        }
      } else if (stickToBottom && opts.stickToBottom) {
        scrollBox.scrollTop = scrollBox.scrollHeight;
      }
      // 7. Velocity-Aware TavernHelper & Companion Hydration:
      //    - Initial mount / floor jump / gentle nudge (<18px/frame): hydrate immediately.
      //    - Active scrolling (>=18px/frame, >1,000px/s): coalesce by 75ms so intermediate floors
      //      scrolled past at speed never stall main-thread rAF with throwaway `<iframe>` boots!
      if (newlyMountedIds.length > 0) {
        for (const id of newlyMountedIds) pendingHydrateIds.add(id);
        const isActiveScroll = !stickToBottom && opts.targetFloorId === undefined && scrollStepDeltaPx >= 18;
        if (isActiveScroll) {
          if (hydrateTimer !== null) clearTimeout(hydrateTimer);
          hydrateTimer = setTimeout(() => {
            hydrateTimer = null;
            flushPendingHydration();
          }, 75);
        } else {
          flushPendingHydration();
        }
      }
    } finally {
      isSyncingDom = false;
    }

    liveAnchorSnapshot = captureFirstVisibleAnchor(chatEl, null, mountedNodes);

    const stats = {
      renderedCount: existingById.size,
      activeCount: Math.max(0, existingById.size - frozenCount),
      frozenCount,
      cutoffIndex,
      startIndex: mountStart,
      endIndex: mountEnd,
      activeStart,
      activeEnd,
      totalHeight: heightIndex.getTotalHeight(),
      maxAnchorDriftPx: Math.round(maxAnchorDriftPx * 100) / 100,
    };
    stageBus?.emit?.('virtual:rendered', stats);
    return stats;
  }

  function setCutoffIndex(nextCutoff) {
    cutoffIndex = Math.max(0, Math.floor(Number(nextCutoff) || 0));
    if (enabled && !isSyncingDom) {
      renderNow();
    }
  }

  function resetAll() {
    mountedMessages = new WeakMap();
    activeStart = 0;
    activeEnd = -1;
    mountStart = 0;
    mountEnd = -1;
    frozenCount = 0;
    maxAnchorDriftPx = 0;
    liveAnchorSnapshot = null;
    if (hydrateTimer !== null) {
      clearTimeout(hydrateTimer);
      hydrateTimer = null;
    }
    pendingHydrateIds.clear();
    const chat = bridge.getChat();
    heightIndex.reset(Array.isArray(chat) ? chat.length : 0);
    if (enabled) {
      renderNow({ attach: true, stickToBottom: true, forceExactWindow: true });
    }
  }

  function scrollToFloor(mesId) {
    if (!enabled || (typeof mesId !== 'number' && (typeof mesId !== 'string' || !mesId.trim()))) return false;
    const chat = bridge.getChat();
    const chatLen = Array.isArray(chat) ? chat.length : heightIndex.count;
    const id = Number(mesId);
    if (!Number.isInteger(id) || id < 0 || id >= chatLen) return false;

    const scrollBox = getScrollContainer();
    if (!scrollBox) return false;

    heightIndex.setCount(chatLen);
    // Position scrollTop to target floor's prefix-sum offset and mount window centered on `id`
    const targetOffset = heightIndex.getOffsetTop(id);
    scrollBox.scrollTop = targetOffset;
    renderNow({ targetFloorId: id, forceExactWindow: true });

    // Fine-align exact top of newly mounted `.mes[mesid="${id}"]` inside `#chat`
    const chatEl = bridge.getChatElement();
    const liveMes = getDirectMesChildren(chatEl).find((el) => Number(el.getAttribute('mesid')) === id);
    if (liveMes) {
      const relTop = getVisualTopRelativeToScrollBox(liveMes, scrollBox);
      if (relTop !== null && Math.abs(relTop) > 1) {
        scrollBox.scrollTop = Math.max(0, scrollBox.scrollTop + relTop);
      }
      liveAnchorSnapshot = captureFirstVisibleAnchor(chatEl);
      return true;
    }
    return false;
  }

  function enable(initialCutoff = cutoffIndex) {
    enabled = true;
    cutoffIndex = Math.max(0, Math.floor(Number(initialCutoff) || 0));
    const chat = bridge.getChat();
    heightIndex.setCount(Array.isArray(chat) ? chat.length : cutoffIndex);
    // A manual toggle during clearChat must not attach to either the old
    // array or the new array until ST has printed its window. A new empty
    // session can still accept its first message without a chat switch.
    const attach = (!topSpacerEl && !chat?.length)
      || getDirectMesChildren(bridge.getChatElement()).length > 0;
    return renderNow({ attach, stickToBottom: true, forceExactWindow: true });
  }

  function disable() {
    enabled = false;
    unbindScrollContainer();
    while (gapSpacers.length) gapSpacers.pop().remove();
    liveAnchorSnapshot = null;
    if (hydrateTimer !== null) {
      clearTimeout(hydrateTimer);
      hydrateTimer = null;
    }
    pendingHydrateIds.clear();
    const chatEl = bridge.getChatElement();
    if (chatEl) {
      for (const node of getDirectMesChildren(chatEl)) {
        unobserveMesNode(node);
        node.classList.remove('st-oce-frozen');
        if (node.style && node.style.containIntrinsicSize) {
          node.style.containIntrinsicSize = '';
        }
      }
      const showMoreEl = chatEl.querySelector?.('#show_more_messages');
      if (showMoreEl) {
        showMoreEl.hidden = false;
      }
    }
    if (topSpacerEl) {
      topSpacerEl.style.height = '0px';
      topSpacerEl.hidden = true;
    }
    if (bottomSpacerEl) {
      bottomSpacerEl.style.height = '0px';
      bottomSpacerEl.hidden = true;
    }
  }

  function destroy() {
    disable();
    unbindScrollContainer();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (topSpacerEl?.parentNode) topSpacerEl.parentNode.removeChild(topSpacerEl);
    if (bottomSpacerEl?.parentNode) bottomSpacerEl.parentNode.removeChild(bottomSpacerEl);
    topSpacerEl = null;
    bottomSpacerEl = null;
  }

  function setOverscan(nextOverscan) {
    const clamped = Math.min(10, Math.max(1, Math.round(Number(nextOverscan) || DEFAULT_OVERSCAN)));
    if (clamped === overscan) return overscan;
    overscan = clamped;
    if (enabled) {
      renderNow();
    }
    return overscan;
  }

  function invalidateFloor(mesId) {
    const id = Number(mesId);
    if (!Number.isInteger(id) || id < 0) return;
    const chatEl = bridge.getChatElement();
    if (!chatEl) return;
    const liveNode = getDirectMesChildren(chatEl).find((el) => Number(el.getAttribute('mesid')) === id);
    if (liveNode) {
      const h = measureMesOuterHeight(liveNode, readChatFlexGapPx(chatEl));
      if (h > 0) heightIndex.setHeight(id, h);
    }
  }

  // Wire bidirectional delegation hook into `tailWindow`
  if (tailWindow && typeof tailWindow.attachViewportDelegate === 'function') {
    tailWindow.attachViewportDelegate({
      onTailLifecyclePrune() {
        if (!enabled || isSyncingDom) return 0;
        const beforeCount = getDirectMesChildren(bridge.getChatElement()).length;
        renderNow({ forceExactWindow: mountEnd === -1 });
        const afterCount = getDirectMesChildren(bridge.getChatElement()).length;
        return Math.max(0, beforeCount - afterCount);
      },
      isFloorInCurrentWindow(mesId) {
        return enabled && mesId >= mountStart && mesId <= mountEnd;
      },
      recordHeightBeforeUnload(mesId, node) {
        const chatEl = bridge.getChatElement();
        const h = measureMesOuterHeight(node, readChatFlexGapPx(chatEl));
        if (h > 0) heightIndex.setHeight(mesId, h);
      },
      refreshSpacers() {
        const chat = bridge.getChat();
        const chatLen = Array.isArray(chat) ? chat.length : 0;
        const mountedIds = new Set(
          getDirectMesChildren(bridge.getChatElement()).map((el) => Number(el.getAttribute('mesid'))),
        );
        updateSpacersFromMountedSet(chatLen, mountedIds);
      },
    });
  }

  return {
    enable,
    disable,
    destroy,
    renderNow,
    setCutoffIndex,
    setOverscan,
    getOverscan: () => overscan,
    resetAll,
    scrollToFloor,
    findStartIndex: (scrollTop) => heightIndex.findStartIndex(scrollTop),
    invalidateFloor,
    getStats: () => {
      const mountedNow = getDirectMesChildren(bridge.getChatElement()).length;
      const chat = bridge.getChat();
      const totalFloors = Array.isArray(chat) ? chat.length : heightIndex.count;
      return {
        enabled,
        cutoffIndex,
        totalFloors,
        renderedPoolSize: mountedNow,
        activeCount: Math.max(0, mountedNow - frozenCount),
        frozenCount,
        unloadedCount: Math.max(0, totalFloors - mountedNow),
        visibleStart: mountStart,
        visibleEnd: mountEnd,
        activeStart,
        activeEnd,
        totalVirtualHeight: Math.round(heightIndex.getTotalHeight()),
        maxAnchorDriftPx: Math.round(maxAnchorDriftPx * 100) / 100,
      };
    },
    getHeightIndex: () => heightIndex,
    getElement: () => topSpacerEl,
    getSpacers: () => ({ top: topSpacerEl, bottom: bottomSpacerEl }),
  };
}
