/**
 * @file src/core/st-bridge.js
 * Dynamic SillyTavern module resolver (ST v1.14.0 / v1.18.0 / v1.19.1) + Dependency Injection
 * bridge for headless Node/JSDOM unit & integration testing.
 */

export const DEFAULT_EVENT_TYPES = Object.freeze({
  APP_READY: 'app_ready',
  CHAT_CHANGED: 'chat_id_changed',
  STREAM_TOKEN_RECEIVED: 'stream_token_received',
  MESSAGE_RECEIVED: 'message_received',
  MESSAGE_SENT: 'message_sent',
  MESSAGE_EDITED: 'message_edited',
  MESSAGE_DELETED: 'message_deleted',
  MESSAGE_SWIPED: 'message_swiped',
  CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
  USER_MESSAGE_RENDERED: 'user_message_rendered',
  MORE_MESSAGES_LOADED: 'more_messages_loaded',
  GENERATION_STARTED: 'generation_started',
  GENERATION_STOPPED: 'generation_stopped',
  GENERATION_ENDED: 'generation_ended',
});

/**
 * Computes candidate URLs for SillyTavern's root `script.js` across:
 * 1. Global third-party extension install: `public/scripts/extensions/third-party/st-stage-host/`
 *    -> `../../../../script.js` (relative to extension root)
 * 2. User-scoped / direct extension install: `data/<user>/extensions/st-stage-host/`
 *    served over HTTP under `/scripts/extensions/st-stage-host/` (`../../../script.js`)
 *    or `/extensions/st-stage-host/` (`../../script.js`), OR loaded from disk via `file://`
 *    (`../../../../public/script.js`)
 * 3. Browser `document.baseURI` / `location.href` root (including reverse-proxy subpaths).
 *
 * @param {string} [moduleUrl]
 * @param {Document|null} [doc]
 * @returns {string[]}
 */
export function buildScriptJsCandidates(moduleUrl = import.meta.url, doc = globalThis.document ?? null) {
  const candidates = [];
  const pushUnique = (urlStr) => {
    if (urlStr && !candidates.includes(urlStr)) {
      candidates.push(urlStr);
    }
  };

  // Extension root is `../../` from `src/core/st-bridge.js`
  try {
    const extRoot = new URL('../../', moduleUrl);
    // Global third-party path: public/scripts/extensions/third-party/st-stage-host/ -> ../../../../script.js
    pushUnique(new URL('../../../../script.js', extRoot).href);
    // User-scoped path A: scripts/extensions/st-stage-host/ -> ../../../script.js
    pushUnique(new URL('../../../script.js', extRoot).href);
    // User-scoped path B: extensions/st-stage-host/ -> ../../script.js
    pushUnique(new URL('../../script.js', extRoot).href);
    // Direct filesystem `file://` user-scoped path: data/<user>/extensions/st-stage-host/ -> ../../../../public/script.js
    pushUnique(new URL('../../../../public/script.js', extRoot).href);
  } catch {
    // Ignore malformed custom URL schemes in synthetic test harnesses
  }

  if (doc?.baseURI && /^https?:\/\//i.test(doc.baseURI)) {
    try {
      pushUnique(new URL('./script.js', doc.baseURI).href);
    } catch {
      // Ignore invalid baseURI
    }
  }

  return candidates;
}

/**
 * Computes candidate URLs for `scripts/power-user.js`.
 * @param {string|null} resolvedScriptJsUrl
 * @param {string} [moduleUrl]
 * @param {Document|null} [doc]
 * @returns {string[]}
 */
export function buildPowerUserCandidates(
  resolvedScriptJsUrl,
  moduleUrl = import.meta.url,
  doc = globalThis.document ?? null,
) {
  const candidates = [];
  const pushUnique = (urlStr) => {
    if (urlStr && !candidates.includes(urlStr)) {
      candidates.push(urlStr);
    }
  };

  if (resolvedScriptJsUrl) {
    try {
      pushUnique(new URL('./scripts/power-user.js', resolvedScriptJsUrl).href);
    } catch {
      // Fall through
    }
  }

  try {
    const extRoot = new URL('../../', moduleUrl);
    pushUnique(new URL('../../../../scripts/power-user.js', extRoot).href);
    pushUnique(new URL('../../../scripts/power-user.js', extRoot).href);
    pushUnique(new URL('../../../power-user.js', extRoot).href);
    pushUnique(new URL('../../power-user.js', extRoot).href);
    pushUnique(new URL('../../scripts/power-user.js', extRoot).href);
    pushUnique(new URL('../../../../public/scripts/power-user.js', extRoot).href);
  } catch {
    // Ignore
  }

  if (doc?.baseURI && /^https?:\/\//i.test(doc.baseURI)) {
    try {
      pushUnique(new URL('./scripts/power-user.js', doc.baseURI).href);
    } catch {
      // Ignore
    }
  }

  return candidates;
}

/**
 * Escapes plain text safely for fallback HTML formatting in test harnesses.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtmlBasic(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Creates a SillyTavern runtime bridge supporting both live dynamic ESM discovery
 * and explicit dependency injection (`createBridge(injectedDeps)`) for Node/JSDOM tests.
 *
 * IMPORTANT: `chat` and `streamingProcessor` in ST's `public/script.js` are mutable
 * `export let` live bindings. Always access them via property lookup on `scriptModule`
 * (or `injectedDeps`) rather than caching destructured values at startup!
 *
 * @param {object} [injectedDeps]
 */
export function createBridge(injectedDeps = null) {
  const deps = injectedDeps || null;
  let scriptModule = deps?.scriptModule ?? null;
  let powerUserModule = deps?.powerUserModule ?? null;
  let extensionsModule = deps?.extensionsModule ?? null;
  let resolvedScriptUrl = null;
  let resolvedPowerUserUrl = null;
  let ready = Boolean(deps);
  const fallbackPowerUser = { chat_truncation: 100 };
  const fallbackExtensionSettings = {};

  const importer = typeof deps?.importModule === 'function'
    ? deps.importModule
    : (specifier) => import(specifier);

  function getWindow() {
    if (deps?.window) return deps.window;
    if (typeof globalThis.window !== 'undefined') return globalThis.window;
    return globalThis;
  }

  function getDocument() {
    if (deps?.document) return deps.document;
    const win = getWindow();
    if (win?.document) return win.document;
    if (typeof globalThis.document !== 'undefined') return globalThis.document;
    return null;
  }

  function getStContext() {
    if (typeof deps?.getContext === 'function') return deps.getContext();
    const win = getWindow();
    if (typeof win?.SillyTavern?.getContext === 'function') {
      try {
        return win.SillyTavern.getContext();
      } catch {
        return null;
      }
    }
    return null;
  }

  async function tryImportFirst(urlList) {
    const errors = [];
    for (const candidate of urlList) {
      try {
        const mod = await importer(candidate);
        if (mod) {
          return { mod, url: candidate };
        }
      } catch (err) {
        errors.push({ candidate, message: err?.message || String(err) });
      }
    }
    return { mod: null, url: null, errors };
  }

  async function init() {
    if (deps && (
      deps.scriptModule ||
      'chat' in deps ||
      typeof deps.getChat === 'function' ||
      'streamingProcessor' in deps ||
      typeof deps.getStreamingProcessor === 'function'
    )) {
      ready = true;
      return bridge;
    }

    const doc = getDocument();
    const moduleUrl = deps?.moduleUrl || import.meta.url;

    if (!scriptModule) {
      const scriptCandidates = buildScriptJsCandidates(moduleUrl, doc);
      const res = await tryImportFirst(scriptCandidates);
      if (res.mod) {
        scriptModule = res.mod;
        resolvedScriptUrl = res.url;
      }
    }

    if (!powerUserModule) {
      const puCandidates = buildPowerUserCandidates(resolvedScriptUrl, moduleUrl, doc);
      const res = await tryImportFirst(puCandidates);
      if (res.mod) {
        powerUserModule = res.mod;
        resolvedPowerUserUrl = res.url;
      }
    }

    if (!extensionsModule && resolvedScriptUrl) {
      try {
        const extUrl = new URL('./scripts/extensions.js', resolvedScriptUrl).href;
        extensionsModule = await importer(extUrl);
      } catch {
        // Optional module; ST context or local fallback covers extension_settings
      }
    }

    ready = Boolean(scriptModule || getStContext() || deps);
    return bridge;
  }

  function getChat() {
    if (typeof deps?.getChat === 'function') return deps.getChat();
    if (deps && 'chat' in deps) return deps.chat;
    if (scriptModule && 'chat' in scriptModule) return scriptModule.chat;
    const ctx = getStContext();
    if (ctx?.chat) return ctx.chat;
    return [];
  }

  function unwrapElement(raw) {
    if (!raw) return null;
    if (raw.nodeType === 1) return raw;
    if (raw[0]?.nodeType === 1) return raw[0];
    return null;
  }

  function findMainSheld(doc) {
    if (!doc) return null;
    const bodyChildren = doc.body?.children;
    if (bodyChildren && typeof bodyChildren.length === 'number') {
      for (let i = 0; i < bodyChildren.length; i += 1) {
        const child = bodyChildren[i];
        if (child && child.id === 'sheld') return child;
      }
    }
    if (typeof doc.querySelectorAll === 'function') {
      const all = doc.querySelectorAll('[id="sheld"]');
      for (let i = 0; i < all.length; i += 1) {
        const candidate = all[i];
        // Skip ST v1.18+ Theme Preview miniature `#sheld` inside `#top-settings-holder`
        if (typeof candidate.closest === 'function' && candidate.closest('#top-settings-holder')) {
          continue;
        }
        return candidate;
      }
    }
    return typeof doc.getElementById === 'function' ? doc.getElementById('sheld') : null;
  }

  function findMainChat(doc) {
    if (!doc) return null;
    const mainSheld = findMainSheld(doc);
    const sheldChildren = mainSheld?.children;
    if (sheldChildren && typeof sheldChildren.length === 'number') {
      for (let i = 0; i < sheldChildren.length; i += 1) {
        const child = sheldChildren[i];
        if (child && child.id === 'chat') return child;
      }
    }
    if (typeof doc.querySelectorAll === 'function') {
      const all = doc.querySelectorAll('[id="chat"]');
      for (let i = 0; i < all.length; i += 1) {
        const candidate = all[i];
        if (typeof candidate.closest === 'function' && candidate.closest('#top-settings-holder')) {
          continue;
        }
        return candidate;
      }
    }
    return typeof doc.getElementById === 'function' ? doc.getElementById('chat') : null;
  }

  function getChatElement() {
    if (typeof deps?.getChatElement === 'function') return unwrapElement(deps.getChatElement());
    if (deps?.chatElement) {
      const unwrapped = unwrapElement(deps.chatElement);
      if (unwrapped) return unwrapped;
    }
    const doc = getDocument();
    if (doc) {
      const mainChat = findMainChat(doc);
      if (mainChat) return mainChat;
    }
    if (scriptModule?.chatElement) {
      const raw = scriptModule.chatElement;
      if (raw?.nodeType === 1) return raw;
      if (raw?.[0]?.nodeType === 1) return raw[0];
    }
    return null;
  }

  function getSheldElement() {
    if (typeof deps?.getSheldElement === 'function') return deps.getSheldElement();
    if (deps?.sheldElement) return deps.sheldElement;
    const doc = getDocument();
    return findMainSheld(doc);
  }

  function getStreamingProcessor() {
    if (typeof deps?.getStreamingProcessor === 'function') {
      return deps.getStreamingProcessor();
    }
    if (deps && 'streamingProcessor' in deps) {
      return deps.streamingProcessor;
    }
    if (scriptModule && 'streamingProcessor' in scriptModule) {
      return scriptModule.streamingProcessor;
    }
    return null;
  }

  function getEventSource() {
    if (deps?.eventSource) return deps.eventSource;
    if (scriptModule?.eventSource) return scriptModule.eventSource;
    const ctx = getStContext();
    return ctx?.eventSource ?? null;
  }

  function getEventTypes() {
    const raw = deps?.event_types || scriptModule?.event_types || getStContext()?.event_types;
    return raw ? { ...DEFAULT_EVENT_TYPES, ...raw } : DEFAULT_EVENT_TYPES;
  }

  function getPowerUser() {
    if (deps?.power_user) return deps.power_user;
    if (powerUserModule?.power_user) return powerUserModule.power_user;
    const ctx = getStContext();
    if (ctx?.powerUserSettings) return ctx.powerUserSettings;
    return fallbackPowerUser;
  }

  function getExtensionSettings() {
    if (deps?.extension_settings) return deps.extension_settings;
    if (extensionsModule?.extension_settings) return extensionsModule.extension_settings;
    const ctx = getStContext();
    if (ctx?.extensionSettings) return ctx.extensionSettings;
    return fallbackExtensionSettings;
  }

  function messageFormatting(mes, chName, isSystem, isUser, messageId, ...rest) {
    const fn = deps?.messageFormatting || scriptModule?.messageFormatting || getStContext()?.messageFormatting;
    if (typeof fn === 'function') {
      return fn(mes, chName, isSystem, isUser, messageId, ...rest);
    }
    return escapeHtmlBasic(mes).replace(/\n/g, '<br>');
  }

  function addOneMessage(mes, options = {}) {
    const fn = deps?.addOneMessage || scriptModule?.addOneMessage || getStContext()?.addOneMessage;
    if (typeof fn === 'function') {
      return fn(mes, options);
    }

    const doc = getDocument();
    const chatEl = getChatElement();
    if (!doc || !chatEl || !mes) return null;

    const mesId = options.forceId ?? getChat().indexOf(mes);
    const mesDiv = doc.createElement('div');
    mesDiv.className = 'mes';
    mesDiv.setAttribute('mesid', String(mesId));
    mesDiv.setAttribute('ch_name', String(mes.name || ''));
    mesDiv.setAttribute('is_user', String(Boolean(mes.is_user)));
    mesDiv.setAttribute('is_system', String(Boolean(mes.is_system)));

    const blockDiv = doc.createElement('div');
    blockDiv.className = 'mes_block';

    const nameDiv = doc.createElement('div');
    nameDiv.className = 'ch_name';
    nameDiv.textContent = mes.name || (mes.is_user ? 'User' : 'Character');

    const textDiv = doc.createElement('div');
    textDiv.className = 'mes_text';
    textDiv.innerHTML = messageFormatting(
      mes.mes ?? '',
      mes.name ?? '',
      Boolean(mes.is_system),
      Boolean(mes.is_user),
      mesId,
    );

    blockDiv.appendChild(nameDiv);
    blockDiv.appendChild(textDiv);
    mesDiv.appendChild(blockDiv);
    chatEl.appendChild(mesDiv);

    const evSource = getEventSource();
    const evTypes = getEventTypes();
    if (evSource && typeof evSource.emit === 'function') {
      const evName = mes.is_user ? evTypes.USER_MESSAGE_RENDERED : evTypes.CHARACTER_MESSAGE_RENDERED;
      evSource.emit(evName, mesId);
    }
    return mesDiv;
  }

  function printMessages(...args) {
    const fn = deps?.printMessages || scriptModule?.printMessages || getStContext()?.printMessages;
    if (typeof fn === 'function') return fn(...args);
    return undefined;
  }

  function stopGeneration(...args) {
    const fn = deps?.stopGeneration || scriptModule?.stopGeneration || getStContext()?.stopGeneration;
    if (typeof fn === 'function') return fn(...args);
    return undefined;
  }

  function generate(...args) {
    const fn = deps?.Generate || scriptModule?.Generate || getStContext()?.generate;
    if (typeof fn === 'function') return fn(...args);
    return undefined;
  }

  function saveSettingsDebounced() {
    const fn = deps?.saveSettingsDebounced || scriptModule?.saveSettingsDebounced || getStContext()?.saveSettingsDebounced;
    if (typeof fn === 'function') return fn();
    return undefined;
  }

  const bridge = {
    init,
    isReady: () => ready,
    getWindow,
    getDocument,
    getChat,
    getChatElement,
    getSheldElement,
    getStreamingProcessor,
    getEventSource,
    getEventTypes,
    getPowerUser,
    getExtensionSettings,
    getRequestHeaders: () => (deps?.getRequestHeaders || scriptModule?.getRequestHeaders || getStContext()?.getRequestHeaders)?.() || {},
    messageFormatting,
    addOneMessage,
    printMessages,
    refreshSwipeButtons: () => (deps?.refreshSwipeButtons || scriptModule?.refreshSwipeButtons || getStContext()?.refreshSwipeButtons)?.(),
    stopGeneration,
    generate,
    saveSettingsDebounced,
    getResolvedUrls: () => ({
      scriptJs: resolvedScriptUrl,
      powerUserJs: resolvedPowerUserUrl,
    }),
  };

  return bridge;
}
