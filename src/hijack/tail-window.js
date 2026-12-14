/**
 * @file src/hijack/tail-window.js
 * In-Place `#chat` Active Tail Window (`K = 2` default, configurable `1..6`).
 *
 * Architectural invariants:
 * 1. NEVER moves `#chat` out of `body > #sheld > #chat` and NEVER re-parents existing `.mes` siblings,
 *    so `$('#chat > .mes[mesid="..."]')` works 100% natively and live Vue `<Iframe>` instances inside
 *    TavernHelper `.TH-render` containers NEVER reload!
 * 2. Keeps `#chat > .mes` sorted in ascending `mesid` order even when hydrating a historical floor,
 *    so TavernHelper's `Number($('#chat > .mes').first().attr('mesid'))` GC boundary works seamlessly.
 * 3. Non-destructively overrides `power_user.chat_truncation = tailSize` in memory while Stage Mode is
 *    active (protecting `JSON.stringify(power_user)` so dirty truncation values are never persisted to
 *    `settings.json`), restoring the exact original value on disable/uninstall.
 */

export const MIN_TAIL_SIZE = 1;
export const MAX_TAIL_SIZE = 20;
export const DEFAULT_TAIL_SIZE = 6;

export function clampTailSize(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_TAIL_SIZE;
  return Math.min(MAX_TAIL_SIZE, Math.max(MIN_TAIL_SIZE, Math.round(num)));
}

/**
 * Finds all direct `.mes` children of `#chat`.
 * Avoids `:scope` reliance so even older/minimal DOM parsers work identically.
 * @param {Element|null} chatEl
 * @returns {HTMLElement[]}
 */
export function getDirectMesChildren(chatEl) {
  const el = chatEl?.nodeType === 1 ? chatEl : (chatEl?.[0]?.nodeType === 1 ? chatEl[0] : chatEl);
  if (!el || !el.children || typeof el.children === 'function') return [];
  const list = [];
  for (let i = 0; i < el.children.length; i += 1) {
    const child = el.children[i];
    if (child && child.classList?.contains('mes')) {
      list.push(child);
    }
  }
  return list;
}

/**
 * Releases any live `<iframe>` browsing contexts inside an unloading `.mes` element
 * right before DOM removal so Chromium / Android WebView / GeckoView tears down the
 * sub-document and V8 context immediately (0 zombie background timers or memory leaks).
 *
 * @param {Element|null} mesNode
 * @returns {number} Number of iframes blanked & detached
 */
export function releaseMesIframes(mesNode) {
  if (!mesNode || typeof mesNode.querySelectorAll !== 'function') return 0;
  let released = 0;
  try {
    const iframes = mesNode.querySelectorAll('iframe');
    for (let i = 0; i < iframes.length; i += 1) {
      const frame = iframes[i];
      try {
        frame.setAttribute('src', 'about:blank');
      } catch {
        // Ignore
      }
      try {
        frame.remove();
      } catch {
        // Ignore
      }
      released += 1;
    }
  } catch {
    // Ignore synthetic DOM limitations
  }
  return released;
}

/**
 * Temporarily redirects any append operation on `chatEl` for a newly created `.mes[mesid="${targetMesId}"]`
 * so that its VERY FIRST DOM insertion lands right before `insertBeforeNode` (ascending `mesid` order).
 * Existing sibling `.mes` nodes are NEVER moved or detached (0 iframe reloads), and when `addOneMessage`
 * synchronously emits `CHARACTER_MESSAGE_RENDERED`, `#chat > .mes` is already in sorted order!
 *
 * @template T
 * @param {HTMLElement} chatEl
 * @param {number} targetMesId
 * @param {HTMLElement|null} insertBeforeNode
 * @param {() => T} callback
 * @returns {T}
 */
export function withSortedFirstInsertion(chatEl, targetMesId, insertBeforeNode, callback) {
  if (!insertBeforeNode || insertBeforeNode.parentNode !== chatEl) {
    return callback();
  }

  const origAppendChild = chatEl.appendChild;
  const origAppend = chatEl.append;
  const origInsertAdjacentElement = chatEl.insertAdjacentElement;

  const isTargetMesElement = (node) => (
    node
    && node.nodeType === 1
    && node.classList?.contains('mes')
    && Number(node.getAttribute('mesid')) === targetMesId
  );

  const isTargetMes = (node) => {
    if (!node) return false;
    if (isTargetMesElement(node)) return true;
    // jQuery 3.7+ (`domManip` in ST v1.18.0 / v1.19.1) wraps `.append($el)` in a DocumentFragment (`nodeType === 11`)
    if (node.nodeType === 11) {
      const list = node.children || node.childNodes || [];
      for (let i = 0; i < list.length; i += 1) {
        if (isTargetMesElement(list[i])) return true;
      }
    }
    return false;
  };

  chatEl.appendChild = function interceptedAppendChild(node) {
    if (isTargetMes(node) && insertBeforeNode.parentNode === chatEl) {
      return chatEl.insertBefore(node, insertBeforeNode);
    }
    return origAppendChild.call(this, node);
  };

  if (typeof origAppend === 'function') {
    chatEl.append = function interceptedAppend(...nodes) {
      if (nodes.length === 1 && isTargetMes(nodes[0]) && insertBeforeNode.parentNode === chatEl) {
        chatEl.insertBefore(nodes[0], insertBeforeNode);
        return;
      }
      return origAppend.apply(this, nodes);
    };
  }

  if (typeof origInsertAdjacentElement === 'function') {
    chatEl.insertAdjacentElement = function interceptedInsertAdjacent(position, element) {
      if (
        typeof position === 'string'
        && position.toLowerCase() === 'beforeend'
        && isTargetMes(element)
        && insertBeforeNode.parentNode === chatEl
      ) {
        return chatEl.insertBefore(element, insertBeforeNode);
      }
      return origInsertAdjacentElement.call(this, position, element);
    };
  }

  try {
    return callback();
  } finally {
    chatEl.appendChild = origAppendChild;
    if (typeof origAppend === 'function') chatEl.append = origAppend;
    if (typeof origInsertAdjacentElement === 'function') {
      chatEl.insertAdjacentElement = origInsertAdjacentElement;
    }
  }
}

/**
 * Creates the In-Place `#chat` Active Tail Window controller.
 *
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} [options.stageBus]
 * @param {number} [options.initialTailSize=2]
 * @param {(info: { cutoffIndex: number, chatLength: number, pinnedMesIds: number[], prunedCount: number, activeDomCount: number }) => void} [options.onBoundaryChange]
 */
export function createTailWindow({
  bridge,
  stageBus = null,
  initialTailSize = DEFAULT_TAIL_SIZE,
  onBoundaryChange = null,
}) {
  let tailSize = clampTailSize(initialTailSize);
  const pinnedMesIds = new Set();
  let cutoffIndex = 0;
  let enabled = false;

  // Saved original `power_user.chat_truncation` state for lossless restoration
  let hasSavedTruncation = false;
  let savedTruncationValue = undefined;
  let hadOwnToJSON = false;
  let savedToJSON = undefined;

  const eventUnsubs = [];
  let boundEventSource = null;
  let viewportDelegate = null;

  function applyNonDestructiveTruncationOverride() {
    const powerUser = bridge.getPowerUser();
    if (!powerUser || typeof powerUser !== 'object') return;

    if (!hasSavedTruncation) {
      savedTruncationValue = powerUser.chat_truncation;
      hasSavedTruncation = true;

      hadOwnToJSON = Object.prototype.hasOwnProperty.call(powerUser, 'toJSON');
      savedToJSON = powerUser.toJSON;

      // Protect `settings.json` if ST runs `JSON.stringify(power_user)` while Stage Mode is active
      Object.defineProperty(powerUser, 'toJSON', {
        configurable: true,
        enumerable: false,
        writable: true,
        value() {
          const base = hadOwnToJSON && typeof savedToJSON === 'function'
            ? savedToJSON.call(this)
            : { ...this };
          return {
            ...base,
            chat_truncation: savedTruncationValue,
          };
        },
      });
    }

    powerUser.chat_truncation = tailSize;
  }

  function restoreOriginalTruncation() {
    if (!hasSavedTruncation) return;
    const powerUser = bridge.getPowerUser();
    if (powerUser && typeof powerUser === 'object') {
      powerUser.chat_truncation = savedTruncationValue;
      if (hadOwnToJSON) {
        powerUser.toJSON = savedToJSON;
      } else {
        delete powerUser.toJSON;
      }
    }
    hasSavedTruncation = false;
    savedTruncationValue = undefined;
    hadOwnToJSON = false;
    savedToJSON = undefined;
  }

  function normalizePinnedSet(customPinned) {
    if (!customPinned) return pinnedMesIds;
    const set = new Set();
    for (const item of customPinned) {
      const n = Number(item);
      if (Number.isInteger(n) && n >= 0) set.add(n);
    }
    return set;
  }

  function decorateHydratedMesNode(mesNode, mesId) {
    const doc = bridge.getDocument();
    if (!doc || !mesNode) return;

    mesNode.classList.add('st-mes-hydrated');
    if (mesNode.querySelector('.st-hydrated-banner')) return;

    const banner = doc.createElement('div');
    banner.className = 'st-hydrated-banner';

    const label = doc.createElement('span');
    label.className = 'st-hydrated-label';
    label.textContent = `📌 已唤醒历史交互沙箱 · 第 #${mesId} 楼`;

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'st-hydrated-close-btn';
    closeBtn.textContent = '收起回虚拟历史';
    closeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      dehydrateFloor(mesId);
    });

    banner.appendChild(label);
    banner.appendChild(closeBtn);

    // Prepend directly on `.mes` (OUTSIDE `.mes_text` so TavernHelper selectors stay 100% clean)
    mesNode.insertBefore(banner, mesNode.firstChild);
  }

  function undecorateHydratedMesNode(mesNode) {
    if (!mesNode) return;
    mesNode.classList.remove('st-mes-hydrated');
    const banner = mesNode.querySelector('.st-hydrated-banner');
    if (banner) banner.remove();
  }

  function notifyBoundary(prunedCount = 0) {
    const chat = bridge.getChat();
    const chatLength = Array.isArray(chat) ? chat.length : 0;
    const chatEl = bridge.getChatElement();
    const activeDomCount = getDirectMesChildren(chatEl).length;
    const payload = {
      cutoffIndex,
      chatLength,
      tailSize,
      pinnedMesIds: [...pinnedMesIds].sort((a, b) => a - b),
      prunedCount,
      activeDomCount,
    };
    onBoundaryChange?.(payload);
    stageBus?.emit?.('tail:boundary', payload);
    return payload;
  }

  /**
   * Prunes `#chat > .mes` nodes whose `Number(mesid)` is `< chat.length - tailSize`
   * unless `mesid` is in `pinnedMesIds`.
   *
   * @param {object} [opts]
   * @param {number} [opts.tailSize]
   * @param {Iterable<number|string>} [opts.pinnedMesIds]
   */
  function pruneChatTail(opts = {}) {
    const effectiveTail = opts.tailSize !== undefined ? clampTailSize(opts.tailSize) : tailSize;
    if (opts.tailSize !== undefined) {
      tailSize = effectiveTail;
      if (enabled) applyNonDestructiveTruncationOverride();
    }

    const effectivePinned = opts.pinnedMesIds !== undefined
      ? normalizePinnedSet(opts.pinnedMesIds)
      : pinnedMesIds;

    const chat = bridge.getChat();
    const chatEl = bridge.getChatElement();
    const mesChildren = getDirectMesChildren(chatEl);

    let chatLength = Array.isArray(chat) ? chat.length : 0;
    if (chatLength === 0 && mesChildren.length > 0) {
      // Fallback if DOM populated before chat array reference synced
      let maxId = -1;
      for (const node of mesChildren) {
        const id = Number(node.getAttribute('mesid'));
        if (Number.isInteger(id) && id > maxId) maxId = id;
      }
      if (maxId >= 0) chatLength = maxId + 1;
    }

    cutoffIndex = Math.max(0, chatLength - effectiveTail);

    // Clean up any stale pinned IDs beyond chatLength
    for (const pinnedId of [...pinnedMesIds]) {
      if (pinnedId >= chatLength) {
        pinnedMesIds.delete(pinnedId);
      }
    }

    let prunedCount = 0;
    for (const node of mesChildren) {
      const mesId = Number(node.getAttribute('mesid'));
      if (!Number.isFinite(mesId)) continue;

      if (mesId < cutoffIndex) {
        if (effectivePinned.has(mesId)) {
          decorateHydratedMesNode(node, mesId);
        } else {
          // If bidirectional viewport windowing is attached, let viewport controller manage scroll-anchored unloading!
          if (!viewportDelegate) {
            releaseMesIframes(node);
            node.remove();
            prunedCount += 1;
          }
        }
      } else {
        // Active tail floor: remove historical banner if it rolled into active tail
        undecorateHydratedMesNode(node);
      }
    }

    if (viewportDelegate && enabled) {
      prunedCount += viewportDelegate.onTailLifecyclePrune({
        cutoffIndex,
        chatLength,
        tailSize: effectiveTail,
        pinnedMesIds: effectivePinned,
      });
    }

    const summary = notifyBoundary(prunedCount);
    stageBus?.emit?.('tail:pruned', summary);
    return summary;
  }

  /**
   * Mounts a specific historical floor `mesId` back into `#chat` on demand
   * in exact ascending `mesid` order without re-parenting existing `.mes` siblings.
   *
   * @param {number|string} mesId
   * @param {{ scrollIntoView?: boolean }} [options]
   * @returns {HTMLElement|null}
   */
  function hydrateFloor(mesId, options = {}) {
    const id = Number(mesId);
    const chat = bridge.getChat();
    const chatEl = bridge.getChatElement();
    if (!Number.isInteger(id) || id < 0 || !Array.isArray(chat) || !chat[id] || !chatEl) {
      return null;
    }

    pinnedMesIds.add(id);

    const mesChildren = getDirectMesChildren(chatEl);
    const existing = mesChildren.find((el) => Number(el.getAttribute('mesid')) === id);
    if (existing) {
      if (id < cutoffIndex) {
        decorateHydratedMesNode(existing, id);
      }
      notifyBoundary(0);
      stageBus?.emit?.('tail:hydrated', { mesId: id, alreadyMounted: true });
      if (options.scrollIntoView && typeof existing.scrollIntoView === 'function') {
        existing.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return existing;
    }

    // Find the first currently mounted `.mes` with `mesid > id` (or bottom spacer / fast stream) so `#chat > .mes` stays sorted
    const nextHigherSibling = mesChildren.find((el) => {
      const sibId = Number(el.getAttribute('mesid'));
      return Number.isFinite(sibId) && sibId > id;
    }) || chatEl.querySelector?.('#st-oce-bottom-spacer, #st-fast-stream') || null;

    withSortedFirstInsertion(chatEl, id, nextHigherSibling, () => {
      const prevGuard = isInternalMounting;
      isInternalMounting = true;
      try {
        bridge.addOneMessage(chat[id], {
          type: 'normal',
          forceId: id,
          scroll: false,
        });
        const evSource = bridge.getEventSource();
        const evTypes = bridge.getEventTypes();
        if (evSource && typeof evSource.emit === 'function') {
          try { evSource.emit('TH_REQUEST_RENDER_MESSAGE', id); } catch {}
          if (evTypes?.MORE_MESSAGES_LOADED) {
            try { evSource.emit(evTypes.MORE_MESSAGES_LOADED); } catch {}
          }
        }
      } finally {
        isInternalMounting = prevGuard;
      }
    });

    const mounted = getDirectMesChildren(chatEl).find((el) => Number(el.getAttribute('mesid')) === id) || null;
    if (mounted && id < cutoffIndex) {
      decorateHydratedMesNode(mounted, id);
    }

    notifyBoundary(0);
    stageBus?.emit?.('tail:hydrated', { mesId: id, alreadyMounted: false });

    if (mounted && options.scrollIntoView && typeof mounted.scrollIntoView === 'function') {
      mounted.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    return mounted;
  }

  /**
   * Unmounts a previously hydrated historical floor `mesId` from `#chat`
   * (allowing TavernHelper to garbage-collect its Vue `<Iframe>` sandbox)
   * and returns it to the lightweight Virtual History Rail.
   *
   * @param {number|string} mesId
   * @returns {boolean}
   */
  function dehydrateFloor(mesId) {
    const id = Number(mesId);
    if (!Number.isInteger(id) || id < 0) return false;

    const wasPinned = pinnedMesIds.delete(id);
    const chatEl = bridge.getChatElement();
    let removed = false;

    if (chatEl && id < cutoffIndex) {
      const node = getDirectMesChildren(chatEl).find((el) => Number(el.getAttribute('mesid')) === id);
      if (node) {
        undecorateHydratedMesNode(node);
        if (viewportDelegate && viewportDelegate.isFloorInCurrentWindow(id)) {
          // Floor is currently visible on screen; keep it mounted in the viewport window without pinned badge!
          removed = false;
        } else {
          viewportDelegate?.recordHeightBeforeUnload?.(id, node);
          releaseMesIframes(node);
          node.remove();
          removed = true;
          viewportDelegate?.refreshSpacers?.();
        }
      }
    }

    notifyBoundary(removed ? 1 : 0);
    stageBus?.emit?.('tail:dehydrated', { mesId: id, removed });
    return wasPinned || removed;
  }

  function setTailSize(nextSize) {
    const clamped = clampTailSize(nextSize);
    if (clamped === tailSize && enabled) return tailSize;
    const prevCutoff = cutoffIndex;
    tailSize = clamped;

    if (enabled) {
      applyNonDestructiveTruncationOverride();
      const chat = bridge.getChat();
      const chatLen = Array.isArray(chat) ? chat.length : 0;
      const nextCutoff = Math.max(0, chatLen - tailSize);

      // If user increased `tailSize` (e.g. K=2 -> K=4), hydrate newly uncovered tail floors `[nextCutoff .. prevCutoff - 1]`
      if (nextCutoff < prevCutoff) {
        const chatEl = bridge.getChatElement();
        const existingIds = new Set(
          getDirectMesChildren(chatEl).map((el) => Number(el.getAttribute('mesid'))),
        );
        for (let id = nextCutoff; id < prevCutoff; id += 1) {
          if (chat[id] && !existingIds.has(id)) {
            const nextSib = getDirectMesChildren(chatEl).find(
              (el) => Number(el.getAttribute('mesid')) > id,
            ) || null;
            withSortedFirstInsertion(chatEl, id, nextSib, () => {
              bridge.addOneMessage(chat[id], { type: 'normal', forceId: id, scroll: false });
            });
          }
        }
      }

      pruneChatTail();
    }
    return tailSize;
  }

  let isInternalMounting = false;

  function bindEvents() {
    const evSource = bridge.getEventSource();
    const evTypes = bridge.getEventTypes();
    if (!evSource || boundEventSource === evSource) return;
    boundEventSource = evSource;

    const onChatChanged = () => {
      if (isInternalMounting) return;
      pinnedMesIds.clear();
      if (enabled) {
        pruneChatTail();
      }
    };

    const onMessageLifecycle = () => {
      if (isInternalMounting) return;
      if (enabled) {
        pruneChatTail();
      }
    };

    const subscribe = (eventName, handler) => {
      if (!eventName || typeof evSource.on !== 'function') return;
      evSource.on(eventName, handler);
      eventUnsubs.push(() => {
        if (typeof evSource.removeListener === 'function') {
          evSource.removeListener(eventName, handler);
        } else if (typeof evSource.off === 'function') {
          evSource.off(eventName, handler);
        }
      });
    };

    subscribe(evTypes.CHAT_CHANGED, onChatChanged);
    subscribe(evTypes.MESSAGE_SENT, onMessageLifecycle);
    subscribe(evTypes.MESSAGE_RECEIVED, onMessageLifecycle);
    subscribe(evTypes.CHARACTER_MESSAGE_RENDERED, onMessageLifecycle);
    subscribe(evTypes.USER_MESSAGE_RENDERED, onMessageLifecycle);
    subscribe(evTypes.MESSAGE_DELETED, onMessageLifecycle);
    subscribe(evTypes.MORE_MESSAGES_LOADED, onMessageLifecycle);
  }

  function unbindEvents() {
    while (eventUnsubs.length > 0) {
      const off = eventUnsubs.pop();
      try {
        off();
      } catch {
        // Ignore
      }
    }
    boundEventSource = null;
  }

  function enable() {
    enabled = true;
    applyNonDestructiveTruncationOverride();
    bindEvents();
    return pruneChatTail();
  }

  /**
   * Disables Stage Mode tail pruning and restores `power_user.chat_truncation`.
   * Note: We intentionally do NOT move or re-render active `#chat > .mes` nodes unless
   * the user explicitly requests `reprintNativeChat: true`, preserving live iframes!
   */
  function disable({ reprintNativeChat = false } = {}) {
    enabled = false;
    restoreOriginalTruncation();

    const chatEl = bridge.getChatElement();
    for (const node of getDirectMesChildren(chatEl)) {
      undecorateHydratedMesNode(node);
    }

    if (reprintNativeChat) {
      const p = bridge.printMessages();
      Promise.resolve(p)
        .then(() => {
          if (enabled) return;
          const evSource = bridge.getEventSource();
          const evTypes = bridge.getEventTypes();
          if (evSource && typeof evSource.emit === 'function' && evTypes?.MORE_MESSAGES_LOADED) {
            try {
              evSource.emit(evTypes.MORE_MESSAGES_LOADED);
            } catch {
              // Ignore
            }
          }
        })
        .catch(() => {});
    }
  }

  function uninstall() {
    unbindEvents();
    disable({ reprintNativeChat: false });
    pinnedMesIds.clear();
    cutoffIndex = 0;
  }

  return {
    enable,
    disable,
    uninstall,
    pruneChatTail,
    hydrateFloor,
    dehydrateFloor,
    setTailSize,
    getTailSize: () => tailSize,
    getCutoffIndex: () => cutoffIndex,
    getPinnedMesIds: () => new Set(pinnedMesIds),
    isFloorPinned: (mesId) => pinnedMesIds.has(Number(mesId)),
    isEnabled: () => enabled,
    getActiveDomMesCount: () => getDirectMesChildren(bridge.getChatElement()).length,
    attachViewportDelegate: (delegate) => { viewportDelegate = delegate; },
    runWithInternalMountGuard: (fn) => {
      const prev = isInternalMounting;
      isInternalMounting = true;
      try {
        return fn();
      } finally {
        isInternalMounting = prev;
      }
    },
  };
}
