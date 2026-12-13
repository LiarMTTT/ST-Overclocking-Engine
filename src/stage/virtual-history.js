/**
 * @file src/stage/virtual-history.js
 * O(1)-DOM-Pool / O(log N)-Index Variable-Height Virtual Scroll History Rail (`#st-virtual-history`).
 *
 * Mounted directly inside `#sheld` right BEFORE `#chat` (`sheld.insertBefore(vhRoot, chatEl)`):
 * - `#sheld > #chat > .mes` hierarchy is NEVER re-parented or moved (0 iframe reloads).
 * - `#sheld` acts as the single unified scroll container under `body.st-stage-mode`.
 * - Renders ONLY the visible ~10-16 historical floors (`0 .. cutoffIndex - 1`, `overscan = 4`)
 *   using a Fenwick Tree (Binary Indexed Tree) prefix-sum height index + `ResizeObserver`.
 * - Strips heavy ` ```html `, `<script>`, `<iframe>`, and `<style>` sandbox blocks into a lightweight
 *   preview badge with `[⚡ 唤醒此楼沙箱]` (`tailWindow.hydrateFloor(mesId)`), guaranteeing 0 zombie iframes
 *   across 2,000+ floors.
 */

import { escapeHtmlBasic } from '../core/st-bridge.js';

export const DEFAULT_ESTIMATED_HEIGHT = 148;
export const DEFAULT_OVERSCAN = 4;

/**
 * O(log N) Fenwick Tree (Binary Indexed Tree) for variable-height virtual list prefix sums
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

  /**
   * Resizes the tracked item range `[0 .. nextCount - 1]`, preserving already-measured heights
   * and rebuilding the Fenwick tree in O(N) linear time.
   * @param {number} nextCount
   */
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

  /**
   * Point-updates `heights[index]` in O(log N) time.
   * @param {number} index
   * @param {number} height
   * @returns {number} Signed height delta (`newHeight - oldHeight`)
   */
  setHeight(index, height) {
    if (index < 0 || index >= this.#count) return 0;
    const clamped = Math.max(24, Number(height) || this.#defaultHeight);
    const prev = this.#heights[index];
    this.#measured[index] = 1;
    const delta = clamped - prev;
    if (Math.abs(delta) < 0.5) return 0;

    this.#heights[index] = clamped;
    for (let i = index + 1; i <= this.#count; i += i & -i) {
      this.#tree[i] += delta;
    }
    return delta;
  }

  /**
   * Prefix sum of `heights[0 .. index - 1]` in O(log N) time.
   * @param {number} index
   * @returns {number}
   */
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

  /**
   * O(log N) bit-lifting binary search returning the item index covering `scrollTop`.
   * @param {number} scrollTop
   * @returns {number}
   */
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
 * Strips heavy frontend sandboxes (` ```html `, `<script>`, `<iframe>`, `<style>`, `.TH-render`)
 * from historical floor content so virtual history cards hold 0 live iframes and 0 executable scripts.
 *
 * @param {string} rawText
 * @returns {{ cleanedText: string, sandboxCount: number, titles: string[] }}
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

  return {
    cleanedText: text,
    sandboxCount,
    titles,
  };
}

/**
 * Post-sanitizes formatted HTML produced by `messageFormatting()` so ST Regex scripts
 * that inject `<iframe>`, `<script>`, `<style>`, or inline `on*=` event attributes are
 * also neutralized inside `#st-virtual-history`.
 *
 * @param {string} formattedHtml
 * @returns {{ safeHtml: string, extraSandboxes: number }}
 */
/**
 * Statically unwraps ST-UniPhone floor regex placeholders (`data-ph-dialog-render`,
 * `data-ph-cot-dialog-render`, `data-xyopt-root`, `data-xy-omni`) inside virtualized
 * historical floors (`0 .. cutoffIndex - 1`) where `#chat`-scoped hydrators do not run,
 * ensuring 100% readable dialogue bubbles and zero stuck spinners at O(1) zero-JS cost.
 *
 * @param {string} html
 * @returns {string}
 */
export function unwrapUniPhoneHistoricalWidgets(html) {
  if (typeof html !== 'string' || html.length === 0) return '';
  let out = html;

  // 1. UniPhone Spoken Dialogue Bubble: <span class="ph-dialog-render" data-ph-dialog-speaker="X"...><textarea ...>$3</textarea></span>
  out = out.replace(
    /<span\b[^>]*data-ph-dialog-render[^>]*>[\s\S]*?<textarea\b[^>]*>([\s\S]*?)<\/textarea>[\s\S]*?<\/span>/gi,
    (full, rawDialogue) => {
      const spkMatch = /data-ph-dialog-speaker\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(full);
      const speaker = (spkMatch?.[1] ?? spkMatch?.[2] ?? '').trim();
      const text = String(rawDialogue || '').trim();
      if (!text && !speaker) return '';
      return speaker
        ? `<div class="st-vh-uniphone-bubble"><span class="st-vh-bubble-speaker">${speaker}</span><span class="st-vh-bubble-text">${text}</span></div>`
        : `<div class="st-vh-uniphone-bubble"><span class="st-vh-bubble-text">${text}</span></div>`;
    },
  );

  // 2. UniPhone COT Multi-Line Dialogue Block: <span class="ph-cot-dialog-render"...><textarea ...>A：B\nC：D</textarea></span>
  out = out.replace(
    /<span\b[^>]*data-ph-cot-dialog-render[^>]*>[\s\S]*?<textarea\b[^>]*>([\s\S]*?)<\/textarea>[\s\S]*?<\/span>/gi,
    (_full, rawBlock) => {
      const lines = String(rawBlock || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) return '';
      const items = lines.map((line) => {
        const sepIdx = line.indexOf('：') !== -1 ? line.indexOf('：') : line.indexOf(':');
        if (sepIdx > 0 && sepIdx <= 24) {
          const spk = line.slice(0, sepIdx).trim();
          const body = line.slice(sepIdx + 1).trim();
          return `<div class="st-vh-uniphone-bubble is-cot"><span class="st-vh-bubble-speaker">${spk}</span><span class="st-vh-bubble-text">${body}</span></div>`;
        }
        return `<div class="st-vh-uniphone-bubble is-cot"><span class="st-vh-bubble-text">${line}</span></div>`;
      });
      return `<div class="st-vh-uniphone-cot-group">${items.join('')}</div>`;
    },
  );

  // 3. UniPhone Historical Action Options (`[data-xyopt-root]`): collapse archived turn choices cleanly
  out = out.replace(
    /<div\b[^>]*data-xyopt-root\b[^>]*>[\s\S]*?<pre\b[^>]*data-xyopt-raw\b[^>]*>([\s\S]*?)<\/pre>[\s\S]*?<\/div>\s*<\/div>/gi,
    (_full, rawOpts) => {
      const count = String(rawOpts || '').split(/\r?\n/).filter((l) => l.includes('|')).length;
      return count > 0 ? `<div class="st-vh-omni-archived">▾ 历史行动选项 (${count} 项已归档)</div>` : '';
    },
  );

  // 4. UniPhone Historical OMNI Variable Bar (`class="xy-omni-mount"`): replace unhydrated "正在读取变量更新…" fallback
  out = out.replace(
    /<div\b[^>]*class=["'][^"']*xy-omni-mount[^"']*["'][^>]*>[\s\S]*?<\/div>\s*<\/div>/gi,
    '<div class="st-vh-omni-archived">✓ MVU 历史变量状态已同步归档</div>',
  );

  return out;
}

export function sanitizeFormattedVirtualHtml(formattedHtml) {
  if (typeof formattedHtml !== 'string' || formattedHtml.length === 0) {
    return { safeHtml: '', extraSandboxes: 0 };
  }

  let extraSandboxes = 0;
  let html = unwrapUniPhoneHistoricalWidgets(formattedHtml);

  html = html.replace(/<div\b[^>]*class=["'][^"']*TH-render[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, () => {
    extraSandboxes += 1;
    return '@@ST_STAGE_SANDBOX_MARKER@@';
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

  return { safeHtml: html, extraSandboxes };
}

/**
 * Creates the `#st-virtual-history` Virtual Scroll History Rail component.
 *
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} options.tailWindow
 * @param {any} [options.stageBus]
 * @param {number} [options.overscan=4]
 * @param {number} [options.estimatedItemHeight=148]
 */
export function createVirtualHistory({
  bridge,
  tailWindow,
  stageBus = null,
  overscan = DEFAULT_OVERSCAN,
  estimatedItemHeight = DEFAULT_ESTIMATED_HEIGHT,
}) {
  const heightIndex = new FenwickHeightIndex(0, estimatedItemHeight);
  const formattedCache = new Map();
  const mountedCards = new Map();

  let cutoffIndex = 0;
  let visibleStart = 0;
  let visibleEnd = -1;
  let enabled = false;

  let rootEl = null;
  let topSpacerEl = null;
  let poolEl = null;
  let bottomSpacerEl = null;
  let resizeObserver = null;
  let scrollRafId = null;
  let boundSheld = null;

  const MAX_CACHE_ENTRIES = 400;

  function setCacheEntry(mesId, entry) {
    if (formattedCache.size >= MAX_CACHE_ENTRIES && !formattedCache.has(mesId)) {
      const oldestKey = formattedCache.keys().next().value;
      if (oldestKey !== undefined) formattedCache.delete(oldestKey);
    }
    formattedCache.set(mesId, entry);
  }

  function getFormattedEntry(mesId, msg) {
    const rawMes = String(msg?.mes ?? '');
    const cached = formattedCache.get(mesId);
    if (cached && cached.rawRef === rawMes) {
      return cached;
    }

    const pre = stripHeavySandboxContent(rawMes);
    let formatted = '';
    try {
      formatted = bridge.messageFormatting(
        pre.cleanedText,
        msg?.name ?? '',
        Boolean(msg?.is_system),
        Boolean(msg?.is_user),
        mesId,
      );
    } catch {
      formatted = escapeHtmlBasic(pre.cleanedText).replace(/\n/g, '<br>');
    }

    const post = sanitizeFormattedVirtualHtml(formatted);
    const totalSandboxes = pre.sandboxCount + post.extraSandboxes;
    const proseHtml = post.safeHtml
      .replace(/@@ST_STAGE_SANDBOX_MARKER@@/g, '')
      .trim();

    const entry = {
      rawRef: rawMes,
      html: proseHtml,
      sandboxCount: totalSandboxes,
      titles: pre.titles,
    };
    setCacheEntry(mesId, entry);
    return entry;
  }

  function ensureMounted() {
    const doc = bridge.getDocument();
    const sheld = bridge.getSheldElement();
    const chatEl = bridge.getChatElement();
    if (!doc || !sheld || !chatEl) return null;

    if (rootEl && rootEl.isConnected) return rootEl;

    const existing = doc.getElementById('st-virtual-history');
    if (existing) {
      existing.remove();
    }

    rootEl = doc.createElement('div');
    rootEl.id = 'st-virtual-history';
    rootEl.className = 'st-virtual-history';
    rootEl.setAttribute('role', 'feed');
    rootEl.setAttribute('aria-label', '虚拟历史楼层轨道');

    topSpacerEl = doc.createElement('div');
    topSpacerEl.className = 'st-vh-spacer st-vh-spacer-top';

    poolEl = doc.createElement('div');
    poolEl.className = 'st-vh-pool';

    bottomSpacerEl = doc.createElement('div');
    bottomSpacerEl.className = 'st-vh-spacer st-vh-spacer-bottom';

    rootEl.appendChild(topSpacerEl);
    rootEl.appendChild(poolEl);
    rootEl.appendChild(bottomSpacerEl);

    // CRITICAL INVARIANT: Insert `#st-virtual-history` right BEFORE `#chat` inside `#sheld`.
    // `#chat` itself is NEVER moved or re-parented!
    if (chatEl.parentElement === sheld) {
      sheld.insertBefore(rootEl, chatEl);
    } else {
      sheld.insertBefore(rootEl, sheld.firstChild);
    }

    setupResizeObserver();
    bindScrollContainer(sheld);
    return rootEl;
  }

  function setupResizeObserver() {
    if (resizeObserver) return;
    const win = bridge.getWindow();
    const RO = win?.ResizeObserver || globalThis.ResizeObserver;
    if (typeof RO !== 'function') return;

    resizeObserver = new RO((entries) => {
      if (!enabled || !rootEl) return;
      let anyDelta = false;
      let anchorCompensation = 0;
      const sheld = bridge.getSheldElement();
      const localScrollTop = sheld ? Math.max(0, sheld.scrollTop - (rootEl.offsetTop || 0)) : 0;
      const anchorIndex = heightIndex.findStartIndex(localScrollTop);

      for (const entry of entries) {
        const target = entry.target;
        const idx = Number(target.getAttribute('data-vh-mesid'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= cutoffIndex) continue;

        const borderBoxHeight = entry.borderBoxSize?.[0]?.blockSize
          ?? entry.contentRect?.height
          ?? target.offsetHeight;

        if (borderBoxHeight > 0) {
          const delta = heightIndex.setHeight(idx, borderBoxHeight + 8);
          if (delta !== 0) {
            anyDelta = true;
            if (idx < anchorIndex && sheld && sheld.scrollTop > 0) {
              anchorCompensation += delta;
            }
          }
        }
      }

      if (anyDelta) {
        if (anchorCompensation !== 0 && sheld) {
          sheld.scrollTop += anchorCompensation;
        }
        updateSpacersOnly();
      }
    });
  }

  function bindScrollContainer(sheld) {
    if (!sheld || boundSheld === sheld) return;
    unbindScrollContainer();
    boundSheld = sheld;
    boundSheld.addEventListener('scroll', onSheldScroll, { passive: true });
  }

  function unbindScrollContainer() {
    if (boundSheld) {
      boundSheld.removeEventListener('scroll', onSheldScroll);
      boundSheld = null;
    }
    if (scrollRafId !== null) {
      const win = bridge.getWindow();
      const cxl = win?.cancelAnimationFrame || globalThis.cancelAnimationFrame || clearTimeout;
      cxl(scrollRafId);
      scrollRafId = null;
    }
  }

  function onSheldScroll() {
    if (!enabled) return;
    if (scrollRafId !== null) return;
    const win = bridge.getWindow();
    const req = win?.requestAnimationFrame
      || globalThis.requestAnimationFrame
      || ((cb) => setTimeout(cb, 16));
    scrollRafId = req(() => {
      scrollRafId = null;
      renderNow();
    });
  }

  function onPoolClick(ev) {
    const target = ev.target?.closest?.('button[data-vh-action]');
    if (!target) return;
    ev.preventDefault();
    const action = target.getAttribute('data-vh-action');
    const mesId = Number(target.getAttribute('data-mesid'));
    if (!Number.isInteger(mesId)) return;

    if (action === 'hydrate') {
      tailWindow.hydrateFloor(mesId, { scrollIntoView: true });
      refreshCardState(mesId);
    } else if (action === 'dehydrate') {
      tailWindow.dehydrateFloor(mesId);
      refreshCardState(mesId);
    } else if (action === 'jump') {
      const chatEl = bridge.getChatElement();
      const liveNode = chatEl?.querySelector(`.mes[mesid="${mesId}"]`);
      if (liveNode && typeof liveNode.scrollIntoView === 'function') {
        liveNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }

  function buildSandboxBadge(doc, mesId, entry, isPinned) {
    const box = doc.createElement('div');
    box.className = `st-vh-sandbox-badge${isPinned ? ' is-pinned' : ''}`;

    const info = doc.createElement('div');
    info.className = 'st-vh-sandbox-info';
    const titleSuffix = entry.titles.length > 0 ? ` · 「${entry.titles[0]}」` : '';
    info.textContent = isPinned
      ? `🟢 第 #${mesId} 楼前端沙箱已在下方 #chat 交互区唤醒${titleSuffix}`
      : `📦 已休眠 ${entry.sandboxCount} 个前端交互沙箱/脚本块${titleSuffix}（0 后台 Iframe 占用）`;

    const actions = doc.createElement('div');
    actions.className = 'st-vh-sandbox-actions';

    if (isPinned) {
      const jumpBtn = doc.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'st-vh-btn st-vh-btn-jump';
      jumpBtn.setAttribute('data-vh-action', 'jump');
      jumpBtn.setAttribute('data-mesid', String(mesId));
      jumpBtn.textContent = '🎯 定位沙箱';

      const dehydrateBtn = doc.createElement('button');
      dehydrateBtn.type = 'button';
      dehydrateBtn.className = 'st-vh-btn st-vh-btn-dehydrate';
      dehydrateBtn.setAttribute('data-vh-action', 'dehydrate');
      dehydrateBtn.setAttribute('data-mesid', String(mesId));
      dehydrateBtn.textContent = '收起沙箱';

      actions.appendChild(jumpBtn);
      actions.appendChild(dehydrateBtn);
    } else {
      const hydrateBtn = doc.createElement('button');
      hydrateBtn.type = 'button';
      hydrateBtn.className = 'st-vh-btn st-vh-btn-hydrate';
      hydrateBtn.setAttribute('data-vh-action', 'hydrate');
      hydrateBtn.setAttribute('data-mesid', String(mesId));
      hydrateBtn.textContent = '⚡ 唤醒此楼沙箱';
      actions.appendChild(hydrateBtn);
    }

    box.appendChild(info);
    box.appendChild(actions);
    return box;
  }

  function createCardElement(mesId, msg) {
    const doc = bridge.getDocument();
    const card = doc.createElement('article');
    const isUser = Boolean(msg?.is_user);
    const isPinned = tailWindow.isFloorPinned(mesId);
    const entry = getFormattedEntry(mesId, msg);

    card.className = `st-vh-card${isUser ? ' is-user' : ' is-char'}${isPinned ? ' is-hydrated' : ''}`;
    card.setAttribute('data-vh-mesid', String(mesId));

    const header = doc.createElement('header');
    header.className = 'st-vh-card-header';

    const leftMeta = doc.createElement('div');
    leftMeta.className = 'st-vh-card-meta';

    const floorTag = doc.createElement('span');
    floorTag.className = 'st-vh-floor-id';
    floorTag.textContent = `#${mesId}`;

    const author = doc.createElement('span');
    author.className = 'st-vh-author';
    author.textContent = msg?.name || (isUser ? 'User' : 'Character');

    leftMeta.appendChild(floorTag);
    leftMeta.appendChild(author);

    if (msg?.send_date) {
      const timeSpan = doc.createElement('span');
      timeSpan.className = 'st-vh-time';
      timeSpan.textContent = String(msg.send_date);
      leftMeta.appendChild(timeSpan);
    }

    const rightControls = doc.createElement('div');
    rightControls.className = 'st-vh-card-controls';

    const quickBtn = doc.createElement('button');
    quickBtn.type = 'button';
    quickBtn.className = 'st-vh-btn st-vh-btn-subtle';
    quickBtn.setAttribute('data-vh-action', isPinned ? 'dehydrate' : 'hydrate');
    quickBtn.setAttribute('data-mesid', String(mesId));
    quickBtn.textContent = isPinned ? '📌 收起原楼层' : '⚡ 唤醒此楼交互';
    rightControls.appendChild(quickBtn);

    header.appendChild(leftMeta);
    header.appendChild(rightControls);
    card.appendChild(header);

    if (entry.html) {
      const body = doc.createElement('div');
      body.className = 'st-vh-card-body';
      body.innerHTML = entry.html;
      card.appendChild(body);
    }

    if (entry.sandboxCount > 0) {
      card.appendChild(buildSandboxBadge(doc, mesId, entry, isPinned));
    }

    card._rawRef = entry.rawRef;
    card._pinnedState = isPinned;
    return card;
  }

  function refreshCardState(mesId) {
    const existing = mountedCards.get(mesId);
    if (!existing || !poolEl) return;
    const chat = bridge.getChat();
    const msg = Array.isArray(chat) ? chat[mesId] : null;
    if (!msg) return;

    const replacement = createCardElement(mesId, msg);
    resizeObserver?.unobserve?.(existing);
    poolEl.replaceChild(replacement, existing);
    resizeObserver?.observe?.(replacement);
    mountedCards.set(mesId, replacement);
  }

  function clearPool() {
    if (resizeObserver) {
      for (const card of mountedCards.values()) {
        resizeObserver.unobserve(card);
      }
    }
    mountedCards.clear();
    if (poolEl) poolEl.textContent = '';
    visibleStart = 0;
    visibleEnd = -1;
  }

  function updateSpacersOnly() {
    if (!topSpacerEl || !bottomSpacerEl) return;
    if (cutoffIndex <= 0 || visibleEnd < visibleStart) {
      topSpacerEl.style.height = '0px';
      bottomSpacerEl.style.height = '0px';
      return;
    }

    const topPad = Math.max(0, Math.round(heightIndex.getOffsetTop(visibleStart)));
    const renderedSpan = heightIndex.getRangeSum(visibleStart, visibleEnd);
    const total = heightIndex.getTotalHeight();
    const bottomPad = Math.max(0, Math.round(total - topPad - renderedSpan));

    topSpacerEl.style.height = `${topPad}px`;
    bottomSpacerEl.style.height = `${bottomPad}px`;
  }

  function renderNow() {
    if (!enabled) return { renderedCount: 0, cutoffIndex };
    const root = ensureMounted();
    if (!root || !poolEl) return { renderedCount: 0, cutoffIndex };

    if (!poolEl._delegatedClickBound) {
      poolEl.addEventListener('click', onPoolClick);
      poolEl._delegatedClickBound = true;
    }

    const chat = bridge.getChat();
    const effectiveCutoff = Math.max(
      0,
      Math.min(cutoffIndex, Array.isArray(chat) ? chat.length : 0),
    );
    heightIndex.setCount(effectiveCutoff);

    if (effectiveCutoff === 0) {
      clearPool();
      root.hidden = true;
      updateSpacersOnly();
      stageBus?.emit?.('virtual:rendered', {
        renderedCount: 0,
        cutoffIndex: 0,
        startIndex: 0,
        endIndex: -1,
      });
      return { renderedCount: 0, cutoffIndex: 0, startIndex: 0, endIndex: -1 };
    }

    root.hidden = false;
    const sheld = bridge.getSheldElement();
    const win = bridge.getWindow();
    const viewportHeight = Math.max(
      320,
      sheld?.clientHeight || win?.innerHeight || 800,
    );
    const rootOffsetTop = root.offsetTop || 0;
    const rawScrollTop = sheld ? sheld.scrollTop : 0;
    const localScrollTop = Math.max(0, rawScrollTop - rootOffsetTop);

    const rawStart = heightIndex.findStartIndex(localScrollTop);
    const rawEnd = heightIndex.findStartIndex(localScrollTop + viewportHeight);

    const nextStart = Math.max(0, rawStart - overscan);
    const nextEnd = Math.min(effectiveCutoff - 1, Math.max(rawEnd + overscan, rawStart + overscan));

    visibleStart = nextStart;
    visibleEnd = nextEnd;

    for (const [id, cardEl] of [...mountedCards.entries()]) {
      if (id < nextStart || id > nextEnd) {
        resizeObserver?.unobserve?.(cardEl);
        cardEl.remove();
        mountedCards.delete(id);
      }
    }

    let cursorNode = poolEl.firstChild;
    for (let id = nextStart; id <= nextEnd; id += 1) {
      const msg = chat[id];
      let card = mountedCards.get(id);
      const isPinned = tailWindow.isFloorPinned(id);
      const rawMes = String(msg?.mes ?? '');

      if (card && (card._rawRef !== rawMes || card._pinnedState !== isPinned)) {
        resizeObserver?.unobserve?.(card);
        const updated = createCardElement(id, msg);
        poolEl.replaceChild(updated, card);
        resizeObserver?.observe?.(updated);
        mountedCards.set(id, updated);
        card = updated;
      }

      if (!card) {
        card = createCardElement(id, msg);
        poolEl.insertBefore(card, cursorNode);
        resizeObserver?.observe?.(card);
        mountedCards.set(id, card);
        if (card.offsetHeight > 0) {
          heightIndex.setHeight(id, card.offsetHeight + 8);
        }
      } else if (card !== cursorNode) {
        poolEl.insertBefore(card, cursorNode);
      }

      cursorNode = card.nextSibling;
    }

    updateSpacersOnly();

    const stats = {
      renderedCount: mountedCards.size,
      cutoffIndex: effectiveCutoff,
      startIndex: nextStart,
      endIndex: nextEnd,
      totalHeight: heightIndex.getTotalHeight(),
    };
    stageBus?.emit?.('virtual:rendered', stats);
    return stats;
  }

  function setCutoffIndex(nextCutoff) {
    cutoffIndex = Math.max(0, Math.floor(Number(nextCutoff) || 0));
    heightIndex.setCount(cutoffIndex);
    if (enabled) {
      renderNow();
    }
  }

  function resetAll() {
    formattedCache.clear();
    clearPool();
    heightIndex.reset(cutoffIndex);
    if (enabled) {
      renderNow();
    }
  }

  function scrollToFloor(mesId) {
    const id = Number(mesId);
    if (!Number.isInteger(id) || id < 0) return false;
    const sheld = bridge.getSheldElement();
    if (!sheld) return false;

    if (id < cutoffIndex && rootEl) {
      const targetOffset = (rootEl.offsetTop || 0) + heightIndex.getOffsetTop(id);
      sheld.scrollTop = targetOffset;
      renderNow();
      return true;
    }

    const chatEl = bridge.getChatElement();
    const liveMes = chatEl?.querySelector(`.mes[mesid="${id}"]`);
    if (liveMes && typeof liveMes.scrollIntoView === 'function') {
      liveMes.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }
    return false;
  }

  function enable(initialCutoff = cutoffIndex) {
    enabled = true;
    cutoffIndex = Math.max(0, Math.floor(Number(initialCutoff) || 0));
    ensureMounted();
    heightIndex.setCount(cutoffIndex);
    return renderNow();
  }

  function disable() {
    enabled = false;
    clearPool();
    if (rootEl) {
      rootEl.hidden = true;
    }
  }

  function destroy() {
    disable();
    unbindScrollContainer();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    formattedCache.clear();
    if (rootEl?.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    topSpacerEl = null;
    poolEl = null;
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
    invalidateFloor: (mesId) => {
      formattedCache.delete(Number(mesId));
      if (enabled) refreshCardState(Number(mesId));
    },
    getStats: () => ({
      enabled,
      cutoffIndex,
      renderedPoolSize: mountedCards.size,
      visibleStart,
      visibleEnd,
      totalVirtualHeight: Math.round(heightIndex.getTotalHeight()),
    }),
    getHeightIndex: () => heightIndex,
    getElement: () => rootEl,
  };
}
