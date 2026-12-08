// src/modules/partner-contacts/contact-email-check.spec.ts
import { emailProblem, normalizeContactEmail } from './contact-email-check';

describe('contact-email-check', () => {
    it('trims and lowercases', () => {
        expect(normalizeContactEmail('  Dean@Uni.EDU ')).toBe('dean@uni.edu');
    });

    it('accepts a normal address', () => {
        expect(emailProblem('dean@uni.edu')).toBeNull();
    });

    it.each(['', 'no-at-sign', 'a@b', 'two words@uni.edu', 'a@@uni.edu'])('rejects invalid %j', (email) => {
        expect(emailProblem(email)).toBe('invalid_email');
    });

    it.each(['x@gmial.com', 'x@gmai.com', 'x@gmail.co', 'x@yahoo.co', 'x@outlok.com'])('flags typo domain %s', (email) => {
        expect(emailProblem(email)).toBe('typo_domain');
    });

    it('does not flag a real subdomain that merely ends like a typo', () => {
        expect(emailProblem('x@mail.gmail.com')).toBeNull();
    });
});
