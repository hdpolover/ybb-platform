// src/shared/utils/reminder-message-tokens.util.spec.ts
import { renderReminderSubjectTokens, renderReminderTokens } from './reminder-message-tokens.util';

const values = {
  participantName: 'Ada Lovelace',
  programName: 'CYS 2026',
  paymentsUrl: 'https://pay.example.com/p?a=1&b=2',
};

describe('renderReminderTokens', () => {
  it('substitutes both tokens', () => {
    expect(
      renderReminderTokens('Hi {{participant_name}}, about {{program_name}}.', values),
    ).toBe('Hi Ada Lovelace, about CYS 2026.');
  });

  it('substitutes every occurrence, not just the first', () => {
    expect(renderReminderTokens('{{program_name}} / {{program_name}}', values)).toBe(
      'CYS 2026 / CYS 2026',
    );
  });

  it('leaves an unknown token verbatim instead of blanking it', () => {
    // An admin who typos a token should see the typo in the preview, not an
    // empty gap they cannot explain.
    expect(renderReminderTokens('Hi {{name}}', values)).toBe('Hi {{name}}');
  });

  it('does not choke on stray braces in ordinary prose', () => {
    // This is why substitution is a literal replace and not hbs.compile():
    // Handlebars would throw here and take a whole reminder down with it.
    expect(renderReminderTokens('See {{ attached }} and {{ note', values)).toBe(
      'See {{ attached }} and {{ note',
    );
  });

  it('does not re-scan substituted values for tokens', () => {
    expect(
      renderReminderTokens('{{participant_name}}', {
        ...values,
        participantName: '{{program_name}}',
      }),
    ).toBe('{{program_name}}');
  });
});

describe('renderReminderTokens escaping and payments_url', () => {
  it('HTML-escapes every substituted value', () => {
    expect(
      renderReminderTokens('Hi {{participant_name}}', {
        ...values,
        participantName: '<img src=x onerror=alert(1)>',
      }),
    ).toBe('Hi &lt;img src=x onerror=alert(1)&gt;');
    expect(
      renderReminderTokens('{{program_name}}', { ...values, programName: `"A" & 'B'` }),
    ).toBe('&quot;A&quot; &amp; &#39;B&#39;');
  });

  it('substitutes {{payments_url}} (escaped)', () => {
    expect(renderReminderTokens('<a href="{{payments_url}}">Pay</a>', values)).toBe(
      '<a href="https://pay.example.com/p?a=1&amp;b=2">Pay</a>',
    );
  });
});

describe('renderReminderSubjectTokens', () => {
  it('substitutes names without escaping and leaves {{payments_url}} alone', () => {
    expect(
      renderReminderSubjectTokens("{{participant_name}} <3 {{program_name}} {{payments_url}}", {
        participantName: "O'Brien & Co",
        programName: 'CYS "26"',
      }),
    ).toBe('O\'Brien & Co <3 CYS "26" {{payments_url}}');
  });
});
