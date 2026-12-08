// src/common/utils/reminder-message-tokens.spec.ts
import {
  renderReminderSubjectTokens,
  renderReminderTokens,
} from './reminder-message-tokens';

const values = {
  participantName: 'Ada Lovelace',
  programName: 'CYS 2026',
  paymentsUrl: 'https://p.example.com/pay?a=1&b=2',
};

describe('renderReminderTokens (notification mirror)', () => {
  it('substitutes both tokens, every occurrence', () => {
    expect(
      renderReminderTokens(
        'Hi {{participant_name}}, about {{program_name}} ({{program_name}}).',
        values,
      ),
    ).toBe('Hi Ada Lovelace, about CYS 2026 (CYS 2026).');
  });

  it('does not choke on stray braces in ordinary prose', () => {
    // Handlebars would throw here and take a whole reminder down with it.
    expect(renderReminderTokens('See {{ attached }} and {{ note', values)).toBe(
      'See {{ attached }} and {{ note',
    );
  });

  it('leaves an unknown token verbatim instead of blanking it', () => {
    expect(renderReminderTokens('Hi {{name}}', values)).toBe('Hi {{name}}');
  });

  it('does not re-scan substituted values for tokens', () => {
    expect(
      renderReminderTokens('{{participant_name}}', {
        participantName: '{{program_name}}',
        programName: 'CYS 2026',
        paymentsUrl: '',
      }),
    ).toBe('{{program_name}}');
  });

  it('HTML-escapes every value and substitutes {{payments_url}}', () => {
    expect(
      renderReminderTokens(
        '<a href="{{payments_url}}">{{participant_name}} / {{program_name}}</a>',
        {
          participantName: `<b>"O'Neil" & co</b>`,
          programName: '<i>x</i>',
          paymentsUrl: values.paymentsUrl,
        },
      ),
    ).toBe(
      '<a href="https://p.example.com/pay?a=1&amp;b=2">&lt;b&gt;&quot;O&#39;Neil&quot; &amp; co&lt;/b&gt; / &lt;i&gt;x&lt;/i&gt;</a>',
    );
  });
});

describe('renderReminderSubjectTokens', () => {
  it('substitutes without escaping and leaves {{payments_url}} alone', () => {
    expect(
      renderReminderSubjectTokens(
        'Hi {{participant_name}} & co {{payments_url}} {{program_name}}',
        { participantName: 'A&B', programName: 'CYS' },
      ),
    ).toBe('Hi A&B & co {{payments_url}} CYS');
  });
});
