// src/modules/reminders/application/services/email-html.sanitizer.ts
import * as sanitizeHtml from 'sanitize-html';

/**
 * Allowlist sanitiser for admin-authored participant email HTML, run on save.
 * MIRRORED (minus the image-host check) in services/notification at
 * src/common/utils/email-html.sanitizer.ts, which re-cleans at send time.
 */

const PAYMENTS_TOKEN = '{{payments_url}}';
const SAFE_HREF = /^(https?:|mailto:)/i;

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

const ALLOWED_ATTRIBUTES = ['href', 'src', 'alt', 'title', 'class', 'target', 'rel', 'style'];

const ALLOWED_STYLES = {
  '*': {
    'text-align': [/^(left|right|center|justify)$/i],
    color: [/^(#[0-9a-f]{3,8}|rgb\([\d,\s]+\)|[a-z]+)$/i],
  },
};

// Keeps `attr` only when ok(value); sanitize-html's own scheme check can't see
// the {{payments_url}} token, so href/src are validated here instead.
const keepAttrIf =
  (attr: 'href' | 'src', ok: (value: string) => boolean) =>
  (tagName: string, attribs: sanitizeHtml.Attributes) => {
    const { [attr]: raw, ...rest } = attribs;
    const value = raw?.trim();
    return {
      tagName,
      attribs: value && ok(value) ? { ...rest, [attr]: value } : rest,
    };
  };

function isAllowedImage(src: string, hosts: readonly string[]): boolean {
  try {
    const url = new URL(src);
    return url.protocol === 'https:' && hosts.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const keepHref = keepAttrIf('href', (v) => SAFE_HREF.test(v) || v === PAYMENTS_TOKEN);

/**
 * `imageHosts` is the exact hostname allowlist for <img>. Fails closed: an
 * empty list removes every image (unlike getMaskableHosts' "empty = allow all").
 */
export function sanitizeEmailHtml(html: string, imageHosts: readonly string[]): string {
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { '*': ALLOWED_ATTRIBUTES },
    allowedStyles: ALLOWED_STYLES,
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attribs) => {
        const { tagName: tag, attribs: kept } = keepHref(tagName, attribs);
        return { tagName: tag, attribs: kept.target ? { ...kept, rel: 'noopener noreferrer' } : kept };
      },
      img: keepAttrIf('src', (v) => isAllowedImage(v, imageHosts)),
    },
    // An img that lost its src (or never had an allowed one) is removed entirely.
    exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src,
  });
}
