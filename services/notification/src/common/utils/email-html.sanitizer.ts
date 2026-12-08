// src/common/utils/email-html.sanitizer.ts
import sanitizeHtml from 'sanitize-html';

/**
 * Allowlist sanitiser for admin-authored participant email HTML. MIRRORS the
 * API's sanitiser (which also checks image hosts; this service has no host
 * allowlist), so the same rules apply at both ends: the API rejects/cleans on
 * save, this re-cleans on send because the queue payload is not trusted.
 */

const PAYMENTS_TOKEN = '{{payments_url}}';
const SAFE_HREF = /^(https?:|mailto:)/i;
const SAFE_SRC = /^https:/i;

const ALLOWED_TAGS = [
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'ul',
  'ol',
  'li',
  'blockquote',
  'code',
  'pre',
  'h1',
  'h2',
  'h3',
  'h4',
  'a',
  'span',
  'div',
  'img',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'hr',
];

const ALLOWED_ATTRIBUTES = [
  'href',
  'src',
  'alt',
  'title',
  'class',
  'target',
  'rel',
  'style',
];

// Per-property equivalent of /^(text-align:\s*(left|right|center|justify)|color:\s*(#hex|rgb()|word))$/i
const ALLOWED_STYLES = {
  '*': {
    'text-align': [/^(left|right|center|justify)$/i],
    color: [/^(#[0-9a-f]{3,8}|rgb\([\d,\s]+\)|[a-z]+)$/i],
  },
};

const dropUnless =
  (attr: 'href' | 'src', ok: (v: string) => boolean) =>
  (tagName: string, attribs: sanitizeHtml.Attributes) => {
    const value = attribs[attr]?.trim();
    const rest = { ...attribs };
    delete rest[attr];
    return {
      tagName,
      attribs: value && ok(value) ? { ...rest, [attr]: value } : rest,
    };
  };

export function sanitizeEmailHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { '*': ALLOWED_ATTRIBUTES },
    allowedStyles: ALLOWED_STYLES,
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    transformTags: {
      a: dropUnless('href', (v) => SAFE_HREF.test(v) || v === PAYMENTS_TOKEN),
      img: dropUnless('src', (v) => SAFE_SRC.test(v)),
    },
  });
}

const DEFAULT_STYLE: Record<string, string> = {
  p: 'margin:0 0 12px',
  img: 'max-width:100%;height:auto',
};

/**
 * Adds the default inline styles email clients need (they ignore <style>).
 * Runs on already-sanitised markup, where every attribute is double-quoted and
 * `>` inside a value is escaped, so a tag-level regex is safe. Defaults go
 * first so an author's own style declaration wins.
 */
export function inlineEmailStyles(html: string, accentColor: string): string {
  const defaults: Record<string, string> = {
    ...DEFAULT_STYLE,
    a: `color:${accentColor}`,
  };
  return html.replace(
    /<(p|img|a)(\s[^>]*?)?(\s*\/)?>/gi,
    (_m: string, tag: string, attrs = '', selfClose = '') => {
      const base = defaults[tag.toLowerCase()];
      const existing = /\sstyle="([^"]*)"/i.exec(attrs as string);
      if (existing) {
        const merged = `${base};${existing[1]}`;
        return `<${tag}${(attrs as string).replace(existing[0], ` style="${merged}"`)}${selfClose}>`;
      }
      return `<${tag}${attrs} style="${base}"${selfClose}>`;
    },
  );
}
