/**
 * @file src/hijack/stream-interceptor.js
 * Zero-core-patch SSE streaming hijack for SillyTavern (v1.14.0 / v1.18.0 / v1.19.1).
 *
 * Captures `StreamingProcessor.prototype` on the first `STREAM_TOKEN_RECEIVED` event
 * and intercepts `onProgressStreaming(messageId, text, isFinal)`:
 * - Plain intermediate chunks bypass the expensive native formatter and coalesce
 *   visual updates on `#st-fast-stream`. Native chat fields stay untouched until
 *   finalization; special generation modes always use native progress handling.
 * - Final chunk (`isFinal === true`) hides `#st-fast-stream` and delegates ONCE to native
 *   `origOnProgressStreaming(messageId, text, true)` right before `MESSAGE_RECEIVED` and
 *   `CHARACTER_MESSAGE_RENDERED` fire so native formatters still receive the completed message.
 */

import { StreamTagExtractor } from '../core/event-bus.js';
import { getDirectMesChildren } from './tail-window.js';

const PATCH_SYMBOL = Symbol.for('st.stageHost.streamingPatched');

/**
 * Legacy explicit memory synchronization helper. The interceptor does not call this:
 * native progress owns cleanup, timestamps, reasoning, and swipe metadata.
 *
 * @param {any[]} chat
 * @param {number|string} messageId
 * @param {string} text
 * @param {any} processorThis
 * @returns {any|null} The updated message object, or null if missing.
 */
export function syncChatMessageMemory(chat, messageId, text, processorThis = null) {
  if (!Array.isArray(chat)) return null;
  const idx = Number(messageId);
  const msg = Number.isInteger(idx) ? chat[idx] : chat[messageId];
  if (!msg || typeof msg !== 'object') return null;

  const nowIso = new Date().toISOString();
  if (!msg.gen_started) {
    const started = processorThis?.timeStarted;
    msg.gen_started = started instanceof Date ? started.toISOString() : (started || nowIso);
  }
  msg.gen_finished = nowIso;
  msg.mes = text;

  if (Array.isArray(msg.swipes) && typeof msg.swipe_id === 'number' && msg.swipe_id >= 0) {
    msg.swipes[msg.swipe_id] = text;
    if (Array.isArray(msg.swipe_info) && msg.swipe_info[msg.swipe_id] && typeof msg.swipe_info[msg.swipe_id] === 'object') {
      const sInfo = msg.swipe_info[msg.swipe_id];
      if (!sInfo.gen_started) sInfo.gen_started = msg.gen_started;
      sInfo.gen_finished = msg.gen_finished;
    }
  }

  return msg;
}

/**
 * Deterministically patches a `StreamingProcessor` prototype object.
 * Exported directly so Node/JSDOM test suites can test prototype interception without full ST boot.
 *
 * @param {object} proto - `Object.getPrototypeOf(streamingProcessor)`
 * @param {object} [controller]
 * @param {() => boolean} [controller.isEnabled]
 * @param {() => any[]} [controller.getChat]
 * @param {{ render?: (frame: any) => void, hide?: (messageId?: any) => void }} [controller.fastStreamView]
 * @param {{ emit?: (event: string, payload: any) => void }} [controller.stageBus]
 * @param {StreamTagExtractor} [controller.tagExtractor]
 * @param {{ skippedReflows: number, coalescedChunks: number, totalChunks: number, finalRenders: number }} [controller.telemetry]
 * @param {(cb: (ts: number) => void) => any} [controller.requestFrame]
 * @param {(id: any) => void} [controller.cancelFrame]
 * @param {(messageId: number|string, active: boolean) => void} [controller.onDeferredMesState]
 */
export function patchStreamingPrototype(proto, controller = {}) {
  if (!proto || typeof proto.onProgressStreaming !== 'function') {
    throw new TypeError('[ST-StageHost] Cannot patch StreamingProcessor prototype: missing onProgressStreaming');
  }

  if (proto[PATCH_SYMBOL]) {
    return proto[PATCH_SYMBOL];
  }

  const origOnProgressStreaming = proto.onProgressStreaming;
  const telemetry = controller.telemetry || {
    skippedReflows: 0,
    coalescedChunks: 0,
    totalChunks: 0,
    finalRenders: 0,
  };
  const tagExtractor = controller.tagExtractor || new StreamTagExtractor();

  const reqFrame = controller.requestFrame
    || (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb) => globalThis.requestAnimationFrame(cb)
      : (cb) => setTimeout(() => cb(Date.now()), 16));

  const cxlFrame = controller.cancelFrame
    || (typeof globalThis.cancelAnimationFrame === 'function'
      ? (id) => globalThis.cancelAnimationFrame(id)
      : (id) => clearTimeout(id));

  let rafId = null;
  let throttleTimerId = null;
  let lastFlushTs = 0;
  let pendingFrame = null;
  let activeStreamingMessageId = null;
  let activeProcessorInstance = null;
  let activeChat = null;
  let activeMessage = null;
  let activeText = '';
  let installed = true;

  function currentChat() {
    return typeof controller.getChat === 'function' ? controller.getChat() : null;
  }

  function canCoalesce(processor, messageId, text, chat) {
    // Generate(undefined) is a normal reply in all three supported ST versions.
    if (processor?.type !== undefined && processor?.type !== 'normal') return false;
    const idx = Number(messageId);
    if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(chat) || !chat[idx]) return false;
    if (processor?.messageId !== undefined && Number(processor.messageId) !== idx) return false;
    if (typeof text !== 'string') return false;
    if (Array.isArray(processor?.swipes) && processor.swipes.length) return false;
    if (Array.isArray(processor?.toolCalls) && processor.toolCalls.length) return false;
    if (Array.isArray(processor?.images) && processor.images.length) return false;
    if (processor?.reasoningSignature || /<think(?:ing)?(?:\s|>)/i.test(text)) return false;
    const reasoning = processor?.reasoningHandler;
    // ST can set type="model" before it receives any reasoning. The state
    // and the accumulated content tell us whether native reasoning is active.
    if (reasoning && (reasoning.reasoning || (reasoning.state && reasoning.state !== 'none'))) return false;
    if (processor?.promptReasoning?.prefixReasoning || processor?.promptReasoning?.prefixIncomplete) return false;
    return true;
  }

  function getMinStreamIntervalMs() {
    const hz = typeof controller.getStreamHz === 'function' ? Number(controller.getStreamHz()) : 60;
    if (!Number.isFinite(hz) || hz >= 58) return 0;
    return Math.round(1000 / Math.max(10, hz));
  }

  function flushPendingFrame() {
    rafId = null;
    if (throttleTimerId !== null) {
      clearTimeout(throttleTimerId);
      throttleTimerId = null;
    }
    if (!pendingFrame) return;
    lastFlushTs = Date.now();

    const frame = pendingFrame;
    pendingFrame = null;

    controller.fastStreamView?.render?.(frame);

    const discoveredTags = tagExtractor.feed(frame.messageId, frame.text);
    if (discoveredTags.length > 0 && controller.stageBus?.emit) {
      for (const tagPayload of discoveredTags) {
        controller.stageBus.emit('stream:tag', tagPayload);
      }
    }

    controller.stageBus?.emit?.('stream:delta', {
      messageId: frame.messageId,
      text: frame.text,
      speakerName: frame.speakerName,
    });
  }

  function cancelPendingFrame() {
    if (rafId !== null) {
      cxlFrame(rafId);
      rafId = null;
    }
    if (throttleTimerId !== null) {
      clearTimeout(throttleTimerId);
      throttleTimerId = null;
    }
    pendingFrame = null;
  }

  function clearActiveStreamUi(messageId = activeStreamingMessageId) {
    cancelPendingFrame();
    if (messageId !== null && messageId !== undefined) {
      controller.onDeferredMesState?.(messageId, false);
    }
    controller.fastStreamView?.hide?.(messageId);
    activeStreamingMessageId = null;
    activeProcessorInstance = null;
    activeChat = null;
    activeMessage = null;
    activeText = '';
  }

  async function finishActiveStream() {
    if (activeStreamingMessageId === null) return false;
    const messageId = activeStreamingMessageId;
    const processor = activeProcessorInstance;
    const chat = activeChat;
    const text = activeText;
    const stillCurrent = chat === currentChat() && Array.isArray(chat) && chat[Number(messageId)] === activeMessage;
    clearActiveStreamUi(messageId);
    tagExtractor.reset(null);
    if (!stillCurrent || !processor) return false;
    // A stopped stream has no native onFinishStreaming call. Use intermediate
    // cleanup so an unfinished sentence already shown in the overlay survives.
    await origOnProgressStreaming.call(processor, messageId, text, false);
    return true;
  }

  const wrappedProgress = async function stStageOnProgressStreaming(messageId, text, isFinal, ...rest) {
    // An extension installed later may keep a reference to this method.
    if (!installed) return origOnProgressStreaming.call(this, messageId, text, isFinal, ...rest);
    const stageActive = typeof controller.isEnabled === 'function' ? Boolean(controller.isEnabled()) : true;

    if (!stageActive) {
      if (activeStreamingMessageId !== null) {
        await finishActiveStream();
      }
      return origOnProgressStreaming.call(this, messageId, text, isFinal, ...rest);
    }

    const chat = currentChat();
    if (!isFinal && !canCoalesce(this, messageId, text, chat)) {
      if (activeStreamingMessageId !== null) clearActiveStreamUi();
      tagExtractor.reset(null);
      return origOnProgressStreaming.call(this, messageId, text, isFinal, ...rest);
    }

    if (!isFinal) {
      if (activeStreamingMessageId !== null &&
          (activeStreamingMessageId !== messageId || activeProcessorInstance !== this || activeChat !== chat)) {
        await finishActiveStream();
      }

      telemetry.totalChunks += 1;
      telemetry.skippedReflows += 1;

      if (activeStreamingMessageId !== messageId) {
        activeStreamingMessageId = messageId;
        activeProcessorInstance = this;
        activeChat = chat;
        activeMessage = chat[Number(messageId)];
        tagExtractor.reset(messageId);
        controller.onDeferredMesState?.(messageId, true);
      }
      activeText = text;

      pendingFrame = {
        messageId,
        text,
        speakerName: chat[Number(messageId)]?.name || '',
      };

      if (rafId !== null || throttleTimerId !== null) {
        telemetry.coalescedChunks += 1;
      } else {
        const minInterval = getMinStreamIntervalMs();
        const elapsed = lastFlushTs > 0 ? (Date.now() - lastFlushTs) : minInterval;
        if (minInterval > 0 && elapsed < minInterval) {
          throttleTimerId = setTimeout(() => {
            throttleTimerId = null;
            if (pendingFrame && rafId === null) {
              rafId = reqFrame(flushPendingFrame);
            }
          }, Math.max(4, minInterval - elapsed));
        } else {
          rafId = reqFrame(flushPendingFrame);
        }
      }

      return undefined;
    }

    // `isFinal === true`: finalize stream cleanly and hand back to ST's native renderer ONCE!
    const finalText = typeof text === 'string' ? text : String(text ?? '');
    const finalTags = tagExtractor.feed(messageId, finalText);
    if (finalTags.length > 0 && controller.stageBus?.emit) {
      for (const tagPayload of finalTags) {
        controller.stageBus.emit('stream:tag', tagPayload);
      }
    }
    tagExtractor.reset(null);

    clearActiveStreamUi();
    telemetry.finalRenders += 1;
    controller.stageBus?.emit?.('stream:final', { messageId, text: finalText });

    return origOnProgressStreaming.call(this, messageId, text, isFinal, ...rest);
  };

  proto.onProgressStreaming = wrappedProgress;
  const handle = {
    originalMethod: origOnProgressStreaming,
    telemetry,
    isPatched: () => installed && proto.onProgressStreaming !== origOnProgressStreaming,
    flushNow: () => {
      if (rafId !== null) {
        cxlFrame(rafId);
        rafId = null;
      }
      if (throttleTimerId !== null) {
        clearTimeout(throttleTimerId);
        throttleTimerId = null;
      }
      flushPendingFrame();
    },
    abortActiveStreamFallback: finishActiveStream,
    finishActiveStream,
    clearActiveStream: () => {
      clearActiveStreamUi();
      tagExtractor.reset(null);
    },
    uninstall() {
      if (!installed) return;
      // Do the native handoff before removing the view and prototype. Callers
      // needing a guaranteed completion should await finishActiveStream first.
      void finishActiveStream().catch(() => {});
      clearActiveStreamUi();
      tagExtractor.reset(null);
      if (proto.onProgressStreaming === wrappedProgress) {
        proto.onProgressStreaming = origOnProgressStreaming;
      }
      if (proto[PATCH_SYMBOL] === handle) delete proto[PATCH_SYMBOL];
      installed = false;
    },
  };

  Object.defineProperty(proto, PATCH_SYMBOL, {
    value: handle,
    configurable: true,
    enumerable: false,
    writable: false,
  });

  return handle;
}

/**
 * Builds and manages the lightweight `#st-fast-stream` DOM view inside `#sheld`
 * right after `#chat` (never polluting `#chat > .mes` child selectors).
 *
 * @param {object} params
 * @param {any} params.bridge
 */
export function createFastStreamDomView({ bridge }) {
  let rootEl = null;
  let surfaceRoot = null;
  let speakerEl = null;
  let floorBadgeEl = null;
  let textBodyEl = null;
  let resizeObserver = null;
  let followTop = null;

  function releaseFollow() {
    resizeObserver?.disconnect();
    resizeObserver = null;
    followTop = null;
  }

  function ensureMounted() {
    const doc = bridge.getDocument();
    if (!doc) return null;

    if (rootEl && rootEl.isConnected) return rootEl;
    releaseFollow();

    const existing = doc.getElementById('st-fast-stream');
    if (existing) {
      rootEl = existing;
      surfaceRoot = existing.shadowRoot || existing;
      speakerEl = surfaceRoot.querySelector('.st-fast-stream-speaker');
      floorBadgeEl = surfaceRoot.querySelector('.st-fast-stream-floor');
      textBodyEl = surfaceRoot.querySelector('.st-fast-stream-body');
      return rootEl;
    }

    const sheld = bridge.getSheldElement();
    const chatEl = bridge.getChatElement();
    const parent = chatEl || sheld || doc.body;
    if (!parent) return null;

    rootEl = doc.createElement('st-fast-stream');
    rootEl.id = 'st-fast-stream';
    rootEl.className = 'st-fast-stream';
    rootEl.hidden = true;
    rootEl.setAttribute('aria-live', 'polite');

    // Encapsulate streaming DOM inside an open ShadowRoot when supported so global
    // `MutationObserver(document.body, { subtree: true, characterData: true })` listeners
    // (such as ST-UniPhone's 125KB varbar observer) receive ZERO mutation storms during SSE streaming!
    if (typeof rootEl.attachShadow === 'function') {
      try {
        surfaceRoot = rootEl.attachShadow({ mode: 'open' });
        const shadowStyle = doc.createElement('style');
        shadowStyle.textContent = `
          :host { display: block; contain: content; }
          :host([hidden]) { display: none !important; }
          .st-fast-stream-header { display: flex; align-items: center; gap: 8px; padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,0.08); font-size: 12.5px; color: #9fb3c8; }
          .st-fast-stream-dot { width: 8px; height: 8px; border-radius: 50%; background: #38bdf8; }
          .st-fast-stream-speaker { font-weight: 600; color: #e2e8f0; }
          .st-fast-stream-floor { opacity: 0.7; font-family: ui-monospace, monospace; }
          .st-fast-stream-hint { margin-left: auto; font-size: 11.5px; opacity: 0.72; }
          .st-fast-stream-body { white-space: pre-wrap; word-break: break-word; line-height: 1.68; font-size: 15px; color: #e6edf3; }
        `;
        surfaceRoot.appendChild(shadowStyle);
      } catch {
        surfaceRoot = rootEl;
      }
    } else {
      surfaceRoot = rootEl;
    }

    const header = doc.createElement('div');
    header.className = 'st-fast-stream-header';

    const dot = doc.createElement('span');
    dot.className = 'st-fast-stream-dot';

    speakerEl = doc.createElement('span');
    speakerEl.className = 'st-fast-stream-speaker';
    speakerEl.textContent = 'Streaming';

    floorBadgeEl = doc.createElement('span');
    floorBadgeEl.className = 'st-fast-stream-floor';
    floorBadgeEl.textContent = '';

    const hint = doc.createElement('span');
    hint.className = 'st-fast-stream-hint';
    hint.textContent = '⚡ 零重排极速流 (Shadow 隔离 · 完成后自动挂载沙箱/正则)';

    header.appendChild(dot);
    header.appendChild(speakerEl);
    header.appendChild(floorBadgeEl);
    header.appendChild(hint);

    textBodyEl = doc.createElement('div');
    textBodyEl.className = 'st-fast-stream-body';

    surfaceRoot.appendChild(header);
    surfaceRoot.appendChild(textBodyEl);

    parent.appendChild(rootEl);

    return rootEl;
  }

  function render({ messageId, text, speakerName }) {
    const el = ensureMounted();
    if (!el || !textBodyEl) return;

    const chatEl = bridge.getChatElement();
    const sheld = bridge.getSheldElement();
    const scrollBox = chatEl || sheld;
    // Keep `#st-fast-stream` at the very bottom of `#chat` during streaming
    if (chatEl && el.parentElement === chatEl && chatEl.lastElementChild !== el && chatEl.children?.at?.(-1) !== el) {
      const lastChild = chatEl.children?.[chatEl.children.length - 1];
      if (lastChild && lastChild !== el) {
        chatEl.appendChild(el);
      }
    }

    // Respect ST's own follow preference and its five-pixel bottom tolerance.
    // Someone reading a few lines above the tail must not be pulled back.
    const prefs = bridge.getPowerUser?.();
    const top = scrollBox?.scrollTop;
    const shouldAutoScroll = scrollBox && prefs?.auto_scroll_chat_to_bottom !== false && !prefs?.waifuMode &&
      Math.abs(scrollBox.scrollHeight - scrollBox.clientHeight - top) < 5;
    followTop = shouldAutoScroll ? top : null;

    if (el.hidden) el.hidden = false;
    if (!el.classList.contains('is-active')) el.classList.add('is-active');
    const mesIdStr = String(messageId);
    if (el.getAttribute('data-streaming-mesid') !== mesIdStr) {
      el.setAttribute('data-streaming-mesid', mesIdStr);
    }
    const spk = speakerName || 'AI 响应中';
    if (speakerEl && speakerEl.textContent !== spk) speakerEl.textContent = spk;
    const badge = `#${mesIdStr}`;
    if (floorBadgeEl && floorBadgeEl.textContent !== badge) floorBadgeEl.textContent = badge;

    // A plain text preview keeps partial tokens out of the native markdown renderer.
    textBodyEl.textContent = text;

    if (!shouldAutoScroll || resizeObserver) return;
    const Observer = bridge.getWindow?.()?.ResizeObserver;
    if (typeof Observer !== 'function') {
      scrollBox.scrollTop = scrollBox.scrollHeight;
      return;
    }
    // Only a change in preview height needs a scroll. Let layout finish before
    // reading the new height, and give any intervening user scroll priority.
    resizeObserver = new Observer(() => {
      const current = bridge.getPowerUser?.();
      if (followTop === null || el.hidden || !el.isConnected ||
          current?.auto_scroll_chat_to_bottom === false || current?.waifuMode ||
          scrollBox.scrollTop < followTop - 4) return;
      scrollBox.scrollTop = scrollBox.scrollHeight;
      followTop = null;
    });
    resizeObserver.observe(el);
  }

  function hide() {
    releaseFollow();
    if (!rootEl) return;
    rootEl.hidden = true;
    rootEl.classList.remove('is-active');
    rootEl.removeAttribute('data-streaming-mesid');
    if (textBodyEl) textBodyEl.textContent = '';
  }

  function destroy() {
    hide();
    if (rootEl?.parentNode) {
      rootEl.parentNode.removeChild(rootEl);
    }
    rootEl = null;
    speakerEl = null;
    floorBadgeEl = null;
    textBodyEl = null;
  }

  return {
    ensureMounted,
    render,
    hide,
    destroy,
    getElement: () => rootEl,
    getTextContent: () => textBodyEl?.textContent ?? '',
  };
}

/**
 * Creates the full lifecycle stream interceptor wired to SillyTavern's `eventSource`
 * (`STREAM_TOKEN_RECEIVED`, `GENERATION_STOPPED`, `GENERATION_ENDED`).
 *
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} options.stageBus
 * @param {() => boolean} options.isEnabled
 * @param {(cb: (ts: number) => void) => any} [options.requestFrame]
 * @param {(id: any) => void} [options.cancelFrame]
 */
export function createStreamInterceptor({
  bridge,
  stageBus,
  isEnabled,
  requestFrame,
  cancelFrame,
  initialStreamHz = 60,
}) {
  let streamHz = Math.min(60, Math.max(10, Math.round(Number(initialStreamHz) || 60)));
  const telemetry = {
    skippedReflows: 0,
    coalescedChunks: 0,
    totalChunks: 0,
    finalRenders: 0,
  };
  const tagExtractor = new StreamTagExtractor();
  const fastStreamView = createFastStreamDomView({ bridge });

  let patchHandle = null;
  let boundEventSource = null;
  const cleanupCallbacks = [];

  function setDeferredMesClass(messageId, active) {
    const chatEl = bridge.getChatElement();
    if (!chatEl) return;
    const targetId = String(messageId);
    const mesNode = getDirectMesChildren(chatEl).find(
      (el) => el.getAttribute('mesid') === targetId,
    );
    if (!mesNode) return;
    if (active) {
      mesNode.classList.add('st-mes-streaming-deferred');
    } else {
      mesNode.classList.remove('st-mes-streaming-deferred');
    }
  }

  function tryCapturePrototype() {
    if (patchHandle?.isPatched()) return true;
    const proc = bridge.getStreamingProcessor();
    if (!proc || typeof proc !== 'object') return false;

    const proto = Object.getPrototypeOf(proc);
    if (!proto || typeof proto.onProgressStreaming !== 'function') return false;

    patchHandle = patchStreamingPrototype(proto, {
      isEnabled,
      getChat: () => bridge.getChat(),
      fastStreamView,
      stageBus,
      tagExtractor,
      telemetry,
      requestFrame,
      cancelFrame,
      getStreamHz: () => streamHz,
      onDeferredMesState: setDeferredMesClass,
    });

    stageBus?.emit?.('stream:patched', { patched: true });
    return true;
  }

  function install() {
    // The first preview mounts itself. During a chat switch #chat belongs
    // to ST until printMessages has populated the new conversation.
    tryCapturePrototype();

    const evSource = bridge.getEventSource();
    const evTypes = bridge.getEventTypes();
    if (evSource && boundEventSource !== evSource) {
      boundEventSource = evSource;

      const onStreamToken = () => {
        if (!patchHandle || !patchHandle.isPatched()) {
          tryCapturePrototype();
        }
      };

      const onGenEndedOrStopped = () => patchHandle?.finishActiveStream?.();
      // If the event precedes the chat swap, preserve the seen text. If the
      // swap already happened, finishActiveStream only clears the old overlay.
      const onChatChanged = () => patchHandle?.finishActiveStream?.();

      const subscribe = (eventName, fn) => {
        if (!eventName) return;
        if (typeof evSource.on === 'function') {
          evSource.on(eventName, fn);
          cleanupCallbacks.push(() => {
            if (typeof evSource.removeListener === 'function') {
              evSource.removeListener(eventName, fn);
            } else if (typeof evSource.off === 'function') {
              evSource.off(eventName, fn);
            }
          });
        }
      };

      subscribe(evTypes.STREAM_TOKEN_RECEIVED, onStreamToken);
      subscribe(evTypes.GENERATION_STOPPED, onGenEndedOrStopped);
      subscribe(evTypes.GENERATION_ENDED, onGenEndedOrStopped);
      subscribe(evTypes.CHAT_CHANGED, onChatChanged);
    }
  }

  function uninstall() {
    while (cleanupCallbacks.length > 0) {
      const fn = cleanupCallbacks.pop();
      try {
        fn();
      } catch {
        // Ignore listener removal errors
      }
    }
    boundEventSource = null;

    if (patchHandle) {
      patchHandle.uninstall();
      patchHandle = null;
    }
    fastStreamView.hide();
  }

  function destroy() {
    uninstall();
    fastStreamView.destroy();
  }

  return {
    install,
    uninstall,
    destroy,
    tryCapturePrototype,
    isPatched: () => Boolean(patchHandle?.isPatched()),
    flushNow: () => patchHandle?.flushNow?.(),
    finishActiveStream: () => patchHandle?.finishActiveStream?.() ?? Promise.resolve(false),
    setStreamHz: (nextHz) => {
      streamHz = Math.min(60, Math.max(10, Math.round(Number(nextHz) || 60)));
      return streamHz;
    },
    getStreamHz: () => streamHz,
    getTelemetry: () => ({ ...telemetry }),
    resetTelemetry: () => {
      telemetry.skippedReflows = 0;
      telemetry.coalescedChunks = 0;
      telemetry.totalChunks = 0;
      telemetry.finalRenders = 0;
    },
    getFastStreamElement: () => fastStreamView.getElement(),
  };
}
