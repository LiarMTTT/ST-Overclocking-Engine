/**
 * ST-StageHost Privacy-First Telemetry Sanitizer (Pure ES2022)
 *
 * Guarantees:
 * 1. Always scrubs API keys (sk-..., AIza..., ghp_..., glpat-..., xoxb-...), Bearer tokens,
 *    CSRF tokens, cookies, and authorization headers — even when includeRawSnippets is enabled.
 * 2. By default (redactChatText: true, includeRawSnippets: false), strips raw roleplay chat prose
 *    while preserving string lengths, line counts, XML/HTML tag skeletons (e.g. <status_bar>...</status_bar>),
 *    regex execution timings, and full JavaScript stack traces.
 */

const SECRET_RULES = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bAIza[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bghp_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, replacement: '[REDACTED_KEY]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  {
    re: /((?:api[_-]?key|access[_-]?token|csrf[_-]?token|x-csrf-token|password|secret)\s*[:=]\s*["']?)([^"'\s,&;]{6,})/gi,
    replacement: '$1[REDACTED_SECRET]',
  },
  {
    re: /((?:cookie|set-cookie)\s*[:=]\s*)([^\r\n]+)/gi,
    replacement: '$1[REDACTED_COOKIE]',
  },
  {
    re: /\b((?:connect\.sid|session[_-]?id|csrf[_-]?token|st[_-]?token)\s*=\s*)([^;\s"']+)/gi,
    replacement: '$1[REDACTED_COOKIE]',
  },
];

const SENSITIVE_FIELD_RE = /^(authorization|cookie|set-cookie|x-csrf-token|csrf-token|csrftoken|api_key|apikey|secret|password|access_token|token)$/i;

const CHAT_PROSE_FIELD_RE = /^(mes|chatText|rawText|rawMessage|messageText|swipeText|storyText|prompt|characterPrompt|renderedHtml|srcdoc|chat_prose|rpText)$/i;

// Common RP / character-card custom XML/HTML wrapper tags whose inner prose should be reduced to skeletons
const RP_CUSTOM_TAG_BLOCK_RE = /<([a-zA-Z][a-zA-Z0-9_-]{1,32})(\s[^<>]{0,120})?>([\s\S]*?)<\/\1>/g;

/**
 * Scrubs all secret keys, Bearer tokens, CSRF tokens, and cookies from a string.
 */
export function scrubSecretsInString(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out = input;
  for (const { re, replacement } of SECRET_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * Extracts a privacy-safe XML/HTML tag skeleton from RP message text or frontend card markup.
 * Example:
 *   "Hello traveler!\n<status_bar>HP: 100 | Location: Secret Cave</status_bar>\n<script>alert(1)</script>"
 * ->
 *   "[REDACTED_CHAT len=98 lines=3 tags=<status_bar>...</status_bar><script>...</script>]"
 */
export function extractTagSkeleton(rawText, maxTags = 24) {
  const str = String(rawText ?? '');
  const charLen = str.length;
  const lineCount = str ? str.split(/\r?\n/).length : 0;

  const tagTokens = [];
  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9_:-]{0,32})(?:\s[^<>]*)?(\/?)>/g;
  let match;
  while ((match = tagRegex.exec(str)) !== null && tagTokens.length < maxTags * 2) {
    const full = match[0];
    const tagName = match[1].toLowerCase();
    const isClosing = full.startsWith('</');
    const isSelfClosing = full.endsWith('/>') || match[2] === '/';
    if (isClosing) {
      tagTokens.push(`</${tagName}>`);
    } else if (isSelfClosing) {
      tagTokens.push(`<${tagName}/>`);
    } else {
      tagTokens.push(`<${tagName}>`);
    }
  }

  // Collapse adjacent <tag></tag> pairs into <tag>...</tag> for clean readability
  const skeletonParts = [];
  for (let i = 0; i < tagTokens.length; i++) {
    const cur = tagTokens[i];
    const next = tagTokens[i + 1];
    if (
      cur.startsWith('<') &&
      !cur.startsWith('</') &&
      !cur.endsWith('/>') &&
      next === `</${cur.slice(1)}`
    ) {
      skeletonParts.push(`${cur}...${next}`);
      i += 1;
    } else {
      skeletonParts.push(cur);
    }
    if (skeletonParts.length >= maxTags) break;
  }

  const skeleton = skeletonParts.join('');
  return skeleton
    ? `[REDACTED_CHAT len=${charLen} lines=${lineCount} skeleton=${skeleton}]`
    : `[REDACTED_CHAT len=${charLen} lines=${lineCount}]`;
}

/**
 * Redacts custom RP XML/HTML tag bodies embedded inside general log strings while keeping JS errors & stack traces intact.
 */
function redactEmbeddedRpBlocks(str) {
  if (!str || !str.includes('<') || !str.includes('</')) return str;
  // Do not mangle JS stack traces (e.g. "at Object.<anonymous> (https://...)")
  return str.replace(RP_CUSTOM_TAG_BLOCK_RE, (_full, tagName, _attrs, inner) => {
    const cleanTag = String(tagName);
    const innerLen = String(inner || '').length;
    // Nested tags inside? Keep inner tag skeleton too
    const nestedMatches = String(inner || '').match(/<\/?[a-zA-Z][a-zA-Z0-9_-]*\b[^<>]*>/g);
    if (nestedMatches && nestedMatches.length > 0) {
      const innerSkel = extractTagSkeleton(inner, 8);
      return `<${cleanTag}>${innerSkel}</${cleanTag}>`;
    }
    return `<${cleanTag}>...[len=${innerLen}]</${cleanTag}>`;
  });
}

/**
 * Sanitizes any telemetry event, error object, or diagnostic bundle before storage, network transport, or export.
 *
 * @param {any} payload - Arbitrary JS value / Error / log object
 * @param {object} [options]
 * @param {boolean} [options.redactChatText=true] - Redact RP chat message prose by default
 * @param {boolean} [options.includeRawSnippets=false] - Explicit user opt-in for bounded raw snippets (secrets are STILL scrubbed)
 * @param {number} [options.maxSnippetLength=500] - Max snippet length when includeRawSnippets is opted in
 */
export function sanitizePayload(payload, options = {}) {
  const redactChatText = options.redactChatText !== false;
  const includeRawSnippets = Boolean(options.includeRawSnippets);
  const maxSnippetLength = Number(options.maxSnippetLength) || 500;
  const seen = new WeakSet();

  function walk(val, keyName = '', depth = 0) {
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'number' || t === 'boolean') return val;
    if (t === 'bigint') return val.toString();
    if (t === 'function') return `[Function ${val.name || 'anonymous'}]`;
    if (t === 'symbol') return val.toString();

    if (t === 'string') {
      // 1. Always scrub API keys, Bearer tokens, CSRF tokens, cookies
      let clean = scrubSecretsInString(val);

      // 2. Sensitive header/token key names
      if (keyName && SENSITIVE_FIELD_RE.test(keyName)) {
        return '[REDACTED_SECRET]';
      }

      // 3. Explicit RP chat prose fields
      if (keyName && CHAT_PROSE_FIELD_RE.test(keyName)) {
        if (redactChatText && !includeRawSnippets) {
          return extractTagSkeleton(clean);
        }
        return clean.length > maxSnippetLength
          ? `${clean.slice(0, maxSnippetLength)}...[truncated total=${clean.length}]`
          : clean;
      }

      // 4. Preserve JS stack traces intact (after secret scrubbing)
      if (keyName === 'stack') {
        return clean.length > 4000 ? `${clean.slice(0, 4000)}\n...[stack truncated]` : clean;
      }

      // 5. Redact embedded RP XML/HTML tag prose inside general messages when redactChatText is active
      if (redactChatText && !includeRawSnippets) {
        clean = redactEmbeddedRpBlocks(clean);
      }

      if (clean.length > 3000) {
        return `${clean.slice(0, 3000)}...[truncated len=${clean.length}]`;
      }
      return clean;
    }

    if (depth > 10) return '[MaxDepth]';
    if (seen.has(val)) return '[Circular]';
    seen.add(val);

    // Error / DOMException preservation
    if (val instanceof Error || (val && typeof val.name === 'string' && typeof val.message === 'string' && 'stack' in val)) {
      return {
        name: scrubSecretsInString(String(val.name || 'Error')),
        message: walk(String(val.message || ''), 'errorMessage', depth + 1),
        ...(val.stack ? { stack: walk(String(val.stack), 'stack', depth + 1) } : {}),
        ...(val.code !== undefined ? { code: val.code } : {}),
      };
    }

    if (Array.isArray(val)) {
      return val.slice(0, 2500).map((item) => walk(item, keyName, depth + 1));
    }

    // Ignore raw DOM Elements safely if accidentally logged to console.error
    if (typeof val.nodeType === 'number' && typeof val.nodeName === 'string') {
      const idPart = val.id ? `#${val.id}` : '';
      const clsPart = typeof val.className === 'string' && val.className.trim()
        ? `.${val.className.trim().split(/\s+/).slice(0, 3).join('.')}`
        : '';
      const mesAttr = typeof val.getAttribute === 'function' ? val.getAttribute('mesid') : null;
      return `[DOMNode <${val.nodeName.toLowerCase()}${idPart}${clsPart}${mesAttr != null ? ` mesid=${mesAttr}` : ''}>]`;
    }

    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_FIELD_RE.test(k)) {
        out[k] = '[REDACTED_SECRET]';
      } else {
        out[k] = walk(v, k, depth + 1);
      }
    }
    return out;
  }

  return walk(payload, '', 0);
}
