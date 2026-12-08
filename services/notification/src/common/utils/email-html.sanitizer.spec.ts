// src/common/utils/email-html.sanitizer.spec.ts
import {
  sanitizeAndStyleEmailHtml,
  sanitizeEmailHtml,
} from './email-html.sanitizer';

describe('sanitizeEmailHtml', () => {
  it('strips script tags and their content', () => {
    expect(sanitizeEmailHtml('<p>a</p><script>alert(1)</script>')).toBe(
      '<p>a</p>',
    );
  });

  it('drops event handlers and javascript: hrefs but keeps http, mailto and the payments token', () => {
    const out = sanitizeEmailHtml(
      '<a href="javascript:alert(1)" onclick="x()">a</a>' +
        '<a href="https://x.com/?a=1&b=2">b</a><a href="mailto:a@b.co">c</a>' +
        '<a href="{{payments_url}}">d</a><a href="//evil.com">e</a><a href="relative">f</a>',
    );
    expect(out).not.toContain('javascript');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('evil.com');
    expect(out).not.toContain('relative');
    expect(out).toContain('href="https://x.com/?a=1&amp;b=2"');
    expect(out).toContain('href="mailto:a@b.co"');
    expect(out).toContain('href="{{payments_url}}"');
  });

  it('requires https for img src', () => {
    const out = sanitizeEmailHtml(
      '<img src="http://x.com/a.png"><img src="data:image/png;base64,AA"><img src="https://x.com/a.png" alt="ok">',
    );
    expect(out).toBe(
      '<img /><img /><img alt="ok" src="https://x.com/a.png" />',
    );
  });

  it('keeps only allowlisted style declarations', () => {
    const out = sanitizeEmailHtml(
      '<p style="text-align: center; position: fixed; color: #fff">a</p>' +
        '<p style="color: url(x)">b</p><p style="text-align: evil">c</p>',
    );
    expect(out).toContain('style="text-align:center;color:#fff"');
    expect(out).not.toContain('position');
    expect(out).not.toContain('url(');
    expect(out).not.toContain('evil');
  });

  it('drops tags outside the allowlist but keeps their text', () => {
    expect(
      sanitizeEmailHtml('<iframe src="https://x.com"></iframe><font>hi</font>'),
    ).toBe('hi');
  });
});

describe('sanitizeEmailHtml target/rel', () => {
  it('forces rel="noopener noreferrer" when target is present', () => {
    const out = sanitizeEmailHtml(
      '<a href="https://x.com" target="_blank" rel="opener">c</a>',
    );
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).not.toContain('rel="opener"');
  });
});

describe('sanitizeAndStyleEmailHtml', () => {
  it('adds p, img and a defaults and lets an existing style win', () => {
    const out = sanitizeAndStyleEmailHtml(
      '<p>a</p><p style="color:#fff">b</p><img src="https://x.com/a.png" /><a href="https://x.com" style="color:#000">c</a><a href="https://y.com">d</a>',
      '#123456',
    );
    expect(out).toContain('<p style="margin:0 0 12px">a</p>');
    expect(out).toContain('<p style="margin:0 0 12px;color:#fff">b</p>');
    expect(out).toContain('style="max-width:100%;height:auto"');
    expect(out).toContain('style="color:#123456;color:#000"');
    expect(out).toContain(
      '<a href="https://y.com" style="color:#123456">d</a>',
    );
  });

  it('is not fooled by "style=" inside another attribute value', () => {
    const out = sanitizeAndStyleEmailHtml(
      '<p title="a style=" class="x">hi</p>',
      '#123456',
    );
    expect(out).toContain('title="a style="');
    expect(out).toContain('class="x"');
    expect(out).toContain('style="margin:0 0 12px"');
  });

  it('does not let an author set other margins', () => {
    expect(
      sanitizeAndStyleEmailHtml('<p style="margin:0 0 99px">a</p>', '#123456'),
    ).toBe('<p style="margin:0 0 12px">a</p>');
  });
});
