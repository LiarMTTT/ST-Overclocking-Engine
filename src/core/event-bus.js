/**
 * @file src/core/event-bus.js
 * Lightweight synchronous pub/sub bus and incremental stream tag/KV extractor
 * for driving real-time Layer-0 Canvas Stage updates during SSE streaming.
 */

export class StageEventBus {
  #listeners = new Map();

  /**
   * Subscribe to an event channel.
   * @param {string} event
   * @param {(payload: any) => void} handler
   * @returns {() => void} Unsubscribe callback
   */
  on(event, handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('StageEventBus.on requires a function handler');
    }
    let bucket = this.#listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.#listeners.set(event, bucket);
    }
    bucket.add(handler);
    return () => this.off(event, handler);
  }

  /**
   * Subscribe once to an event channel.
   * @param {string} event
   * @param {(payload: any) => void} handler
   * @returns {() => void}
   */
  once(event, handler) {
    const wrapper = (payload) => {
      this.off(event, wrapper);
      handler(payload);
    };
    return this.on(event, wrapper);
  }

  /**
   * Unsubscribe from an event channel.
   * @param {string} event
   * @param {(payload: any) => void} handler
   */
  off(event, handler) {
    const bucket = this.#listeners.get(event);
    if (!bucket) return;
    bucket.delete(handler);
    if (bucket.size === 0) {
      this.#listeners.delete(event);
    }
  }

  /**
   * Emit an event synchronously to all subscribers.
   * Errors in individual handlers are isolated so one faulty listener never breaks ST execution.
   * @param {string} event
   * @param {any} payload
   */
  emit(event, payload) {
    const bucket = this.#listeners.get(event);
    if (!bucket || bucket.size === 0) return;
    for (const handler of [...bucket]) {
      try {
        handler(payload);
      } catch (err) {
        console.error(`[ST-StageHost] Event handler error on "${event}":`, err);
      }
    }
  }

  clear() {
    this.#listeners.clear();
  }
}

/**
 * Parses HTML/XML-like attributes from an opening/self-closing tag string.
 * Example: `mood="night" intensity='0.8' rain` -> `{ mood: 'night', intensity: '0.8', rain: 'true' }`
 * @param {string} attrSource
 * @returns {Record<string, string>}
 */
export function parseTagAttributes(attrSource) {
  const attrs = Object.create(null);
  if (!attrSource || !attrSource.trim()) return attrs;

  const attrRegex = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRegex.exec(attrSource)) !== null) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? match[4] ?? 'true';
    attrs[key] = value;
  }
  return attrs;
}

/**
 * Incremental stream extractor for `<tag attr="val">content</tag>`, `<tag attr="val" />`,
 * and `[stage:key=val, ...]` directives arriving across progressive SSE full-text snapshots.
 * Tracks emitted spans per `messageId` so each completed tag/directive fires only once.
 */
export class StreamTagExtractor {
  #activeMessageId = null;
  #emittedSignatures = new Set();

  // Matches self-closing `<stage ... />` or paired `<stage ...>body</stage>` (non-nested fast scan)
  static #XML_TAG_RE = /<([a-zA-Z][a-zA-Z0-9_:-]*)(\s+[^<>]*?)?(?:\/>|>([\s\S]*?)<\/\1>)/g;

  // Matches bracketed stage directives `[stage:mood=night, map=shrine]`
  static #KV_DIRECTIVE_RE = /\[stage:([^\]]+)\]/gi;

  reset(messageId = null) {
    this.#activeMessageId = messageId;
    this.#emittedSignatures.clear();
  }

  /**
   * Scans accumulated streaming text for newly completed tags or key-value stage directives.
   * @param {number|string} messageId
   * @param {string} fullText
   * @returns {Array<{ tag: string, attributes: Record<string, string>, content: string, index: number, messageId: number|string }>}
   */
   feed(messageId, fullText) {
    if (messageId !== this.#activeMessageId) {
      this.reset(messageId);
    }
    if (typeof fullText !== 'string' || fullText.length === 0) {
      return [];
    }

    const discovered = [];

    StreamTagExtractor.#XML_TAG_RE.lastIndex = 0;
    let match;
    while ((match = StreamTagExtractor.#XML_TAG_RE.exec(fullText)) !== null) {
      const raw = match[0];
      const tag = match[1].toLowerCase();
      // Skip common formatting tags that are never stage directives
      if (tag === 'p' || tag === 'br' || tag === 'b' || tag === 'i' || tag === 'em' || tag === 'strong' || tag === 'span' || tag === 'div') {
        continue;
      }
      const sig = `xml:${match.index}:${raw.length}:${tag}`;
      if (this.#emittedSignatures.has(sig)) continue;
      this.#emittedSignatures.add(sig);

      discovered.push({
        tag,
        attributes: parseTagAttributes(match[2] || ''),
        content: (match[3] || '').trim(),
        index: match.index,
        messageId,
      });
    }

    StreamTagExtractor.#KV_DIRECTIVE_RE.lastIndex = 0;
    while ((match = StreamTagExtractor.#KV_DIRECTIVE_RE.exec(fullText)) !== null) {
      const sig = `kv:${match.index}:${match[0].length}`;
      if (this.#emittedSignatures.has(sig)) continue;
      this.#emittedSignatures.add(sig);

      const kvBody = match[1];
      const attributes = Object.create(null);
      for (const pair of kvBody.split(/[;,]/)) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          const k = pair.slice(0, eqIdx).trim();
          const v = pair.slice(eqIdx + 1).trim();
          if (k) attributes[k] = v;
        }
      }
      discovered.push({
        tag: 'stage',
        attributes,
        content: kvBody.trim(),
        index: match.index,
        messageId,
      });
    }

    return discovered;
  }
}
