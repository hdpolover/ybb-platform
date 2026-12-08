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
  (attribs: sanitizeHtml.Attributes): sanitizeHtml.Attributes => {
    const value = attribs[attr]?.trim();
    const rest = { ...attribs };
    delete rest[attr];
    return value && ok(value) ? { ...rest, [attr]: value } : rest;
  };

const cleanHref = dropUnless(
  'href',
  (v) => SAFE_HREF.test(v) || v === PAYMENTS_TOKEN,
);
const cleanSrc = dropUnless('src', (v) => SAFE_SRC.test(v));

// target="_blank" without rel hands the opened page a window.opener handle.
const withSafeRel = (attribs: sanitizeHtml.Attributes) =>
  attribs.target ? { ...attribs, rel: 'noopener noreferrer' } : attribs;

const DEFAULT_STYLE: Record<string, string> = {
  p: 'margin:0 0 12px',
  img: 'max-width:100%;height:auto',
};

// Defaults are added by transformTags, which runs BEFORE sanitize-html filters
// styles, so exactly these declarations are allow-listed per tag. They are
// placed first so an author's own (allowed) declaration comes later and wins.
const DEFAULT_STYLE_ALLOWANCE = {
  p: { margin: [/^0 0 12px$/] },
  img: { 'max-width': [/^100%$/], height: [/^auto$/] },
};

function build(html: string, accentColor?: string): string {
  const withDefault = (
    tagName: string,
    attribs: sanitizeHtml.Attributes,
    base: string | undefined,
  ) => ({
    tagName,
    attribs: base
      ? {
          ...attribs,
          style: attribs.style ? `${base};${attribs.style}` : base,
        }
      : attribs,
  });
  const styled = accentColor !== undefined;
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { '*': ALLOWED_ATTRIBUTES },
    allowedStyles: styled
      ? { ...ALLOWED_STYLES, ...DEFAULT_STYLE_ALLOWANCE }
      : ALLOWED_STYLES,
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    transformTags: {
      p: (tagName, attribs) =>
        withDefault(tagName, attribs, styled ? DEFAULT_STYLE.p : undefined),
      img: (tagName, attribs) =>
        withDefault(
          tagName,
          cleanSrc(attribs),
          styled ? DEFAULT_STYLE.img : undefined,
        ),
      a: (tagName, attribs) =>
        withDefault(
          tagName,
          withSafeRel(cleanHref(attribs)),
          styled ? `color:${accentColor}` : undefined,
        ),
    },
  });
}

export function sanitizeEmailHtml(html: string): string {
  return build(html);
}

/**
 * Sanitise AND add the default inline styles email clients need (they ignore
 * <style>), in one parse: p margin, responsive img, brand-coloured links.
 */
export function sanitizeAndStyleEmailHtml(
  html: string,
  accentColor: string,
): string {
  return build(html, accentColor);
}
