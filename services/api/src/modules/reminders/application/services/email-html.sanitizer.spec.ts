// src/modules/reminders/application/services/email-html.sanitizer.spec.ts
import { sanitizeEmailHtml } from './email-html.sanitizer';

const HOSTS = ['cdn.ybbhub.com'];

describe('sanitizeEmailHtml', () => {
  it('strips script tags and event handlers', () => {
    expect(sanitizeEmailHtml('<script>x</script><p onclick="a">hi</p>', HOSTS)).toBe('<p>hi</p>');
  });

  it('drops javascript: hrefs, keeps https, mailto and the payments token', () => {
    const out = sanitizeEmailHtml(
      '<a href="javascript:alert(1)">x</a><a href="//evil.com">e</a><a href="relative">f</a>' +
        '<a href="https://x.com/?a=1&b=2">b</a><a href="mailto:a@b.co">c</a>' +
        '<a href="{{payments_url}}">Pay</a>',
      HOSTS,
    );
    expect(out).not.toContain('javascript');
    expect(out).not.toContain('evil.com');
    expect(out).not.toContain('relative');
    expect(out).toContain('href="https://x.com/?a=1&amp;b=2"');
    expect(out).toContain('href="mailto:a@b.co"');
    expect(out).toContain('<a href="{{payments_url}}">Pay</a>');
  });

  it('forces rel="noopener noreferrer" on links that set a target', () => {
    const out = sanitizeEmailHtml('<a target="_blank" rel="opener" href="https://x.com">x</a>', HOSTS);
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).toContain('target="_blank"');
    expect(out).not.toContain('opener"');
  });

  it('keeps an img only when it is https and on an allowed host', () => {
    const out = sanitizeEmailHtml(
      '<img src="https://evil.com/a.png"><img src="http://cdn.ybbhub.com/a.png">' +
        '<img src="data:image/png;base64,AA"><img src="https://cdn.ybbhub.com/a.png" alt="ok">',
      HOSTS,
    );
    expect(out).toBe('<img alt="ok" src="https://cdn.ybbhub.com/a.png" />');
  });

  it('fails closed: no allowed hosts means no images at all', () => {
    expect(sanitizeEmailHtml('<p>a</p><img src="https://cdn.ybbhub.com/a.png">', [])).toBe(
      '<p>a</p>',
    );
  });

  it('keeps only allowlisted style declarations', () => {
    expect(sanitizeEmailHtml('<p style="color:red;position:fixed">a</p>', HOSTS)).toBe(
      '<p style="color:red">a</p>',
    );
    expect(sanitizeEmailHtml('<p style="color:url(x);text-align:evil">a</p>', HOSTS)).toBe(
      '<p>a</p>',
    );
  });

  it('unwraps tags outside the allowlist but keeps their text', () => {
    expect(sanitizeEmailHtml('<iframe src="https://x.com"></iframe><font>hi</font>', HOSTS)).toBe(
      'hi',
    );
  });
});
