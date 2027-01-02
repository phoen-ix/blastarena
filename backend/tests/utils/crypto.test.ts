import { describe, it, expect } from 'vitest';

import {
  hashPassword,
  comparePassword,
  needsRehash,
  generateToken,
  hashToken,
  encryptEmail,
  decryptEmail,
  scrubEmailError,
} from '../../../backend/src/utils/crypto';
import { argon2SelfTest } from '../../../backend/src/utils/passwords';

/** Made by the native bcrypt package the app used before argon2id (cost 4). */
const BCRYPT_HASH = '$2b$04$/bquvre2OyJgtYvs8s6daOBN1VKZ7Pc/qa8hbCZSOlQXDqp97YNAO';
const PASSWORD = 'correct horse battery staple';

describe('Crypto Utils', () => {
  describe('hashPassword', () => {
    it('makes an argon2id hash that verifies', async () => {
      const hash = await hashPassword(PASSWORD);
      expect(hash).toMatch(/^\$argon2id\$v=19\$m=47104,t=1,p=1\$/);
      expect(await comparePassword(PASSWORD, hash)).toBe(true);
      expect(needsRehash(hash)).toBe(false);
    });

    it('salts every hash', async () => {
      expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
    });

    it("matches Node's argon2id against the RFC 9106 test vector", async () => {
      await expect(argon2SelfTest()).resolves.toBeUndefined();
    });
  });

  describe('comparePassword', () => {
    it('rejects a wrong password against an argon2id hash', async () => {
      expect(await comparePassword('wrong password', await hashPassword(PASSWORD))).toBe(false);
    });

    it('verifies a legacy bcrypt hash with bcryptjs, and marks it for rehashing', async () => {
      expect(await comparePassword(PASSWORD, BCRYPT_HASH)).toBe(true);
      expect(needsRehash(BCRYPT_HASH)).toBe(true);
    });

    it('rejects a wrong password against a bcrypt hash', async () => {
      expect(await comparePassword('wrong password', BCRYPT_HASH)).toBe(false);
    });
  });

  describe('generateToken', () => {
    it('should return a 64-character hex string', () => {
      const token = generateToken();
      expect(token).toHaveLength(64);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    });

    it('should return unique values per call', () => {
      const token1 = generateToken();
      const token2 = generateToken();
      expect(token1).not.toBe(token2);
    });
  });

  describe('hashToken', () => {
    it('should return a consistent hash for the same input', () => {
      const token = 'some-token-value';
      const hash1 = hashToken(token);
      const hash2 = hashToken(token);
      expect(hash1).toBe(hash2);
    });

    it('should return a different hash for different input', () => {
      const hash1 = hashToken('token-a');
      const hash2 = hashToken('token-b');
      expect(hash1).not.toBe(hash2);
    });
  });
});

describe('encryptEmail', () => {
  const PEPPER = 'test-pepper-minimum-32-characters-long';

  it('comes back normalised, and differs on every call', () => {
    const a = encryptEmail(' Jane.Doe@Example.com ', PEPPER);
    expect(a).not.toContain('jane');
    expect(encryptEmail('jane.doe@example.com', PEPPER)).not.toBe(a);
    expect(decryptEmail(a, PEPPER)).toBe('jane.doe@example.com');
  });

  it('fits users.email_enc at the longest address accepted', () => {
    expect(encryptEmail(`${'a'.repeat(243)}@example.com`, PEPPER).length).toBeLessThanOrEqual(600);
  });

  it('throws under another pepper or when tampered with', () => {
    const a = encryptEmail('jane@example.com', PEPPER);
    expect(() => decryptEmail(a, `${PEPPER}x`)).toThrow();
    expect(() => decryptEmail(a.slice(0, -2) + (a.endsWith('00') ? '11' : '00'), PEPPER)).toThrow();
    expect(() => decryptEmail('garbage', PEPPER)).toThrow();
  });
});

describe('scrubEmailError', () => {
  /**
   * pino's default `err` serializer copies every enumerable own property of an Error. Nodemailer
   * attaches `response` (the raw SMTP line, which names the recipient), `rejected` and
   * `envelope.to` — so `logger.error({ err })` wrote addresses into the log even though no call
   * site passed one. This app hashes addresses with EMAIL_PEPPER specifically so it never keeps
   * them. (audit EMAIL-LOG-1)
   */
  function nodemailerError() {
    return Object.assign(new Error('Message failed: 550 5.1.1 <victim@example.com> User unknown'), {
      code: 'EENVELOPE',
      response: '550 5.1.1 <victim@example.com> User unknown',
      responseCode: 550,
      rejected: ['victim@example.com'],
      rejectedErrors: [{ recipient: 'victim@example.com' }],
      envelope: { from: 'noreply@blastarena.at', to: ['victim@example.com'] },
    });
  }

  it('drops every nodemailer field that carries an address', () => {
    const scrubbed = scrubEmailError(nodemailerError());
    const serialized = JSON.stringify(scrubbed);

    expect(serialized).not.toContain('victim@example.com');
    expect(serialized).not.toContain('rejected');
    expect(serialized).not.toContain('envelope');
    expect(serialized).not.toContain('response');
  });

  it('masks an address embedded in the message, keeping the diagnosis', () => {
    const scrubbed = scrubEmailError(nodemailerError());

    expect(scrubbed.message).toContain('550 5.1.1');
    expect(scrubbed.message).toContain('User unknown');
    expect(scrubbed.message).toContain('v***@e***.com');
    expect(scrubbed.message).not.toContain('victim@example.com');
  });

  it('keeps name and code, which are the useful parts', () => {
    const scrubbed = scrubEmailError(nodemailerError());
    expect(scrubbed.name).toBe('Error');
    expect(scrubbed.code).toBe('EENVELOPE');
  });

  it('caps the message so a huge SMTP response cannot flood the log', () => {
    const err = new Error('x'.repeat(10_000));
    expect(scrubEmailError(err).message.length).toBeLessThanOrEqual(300);
  });

  it('handles a non-Error without throwing', () => {
    expect(scrubEmailError('plain string with a@b.com').message).toContain('a***@b***.com');
    expect(scrubEmailError(undefined).message).toBe('undefined');
  });

  it('leaves a long run without an address untouched (no polynomial backtracking)', () => {
    const run = '!'.repeat(10_000);
    expect(scrubEmailError(new Error(run)).message).toBe(run.slice(0, 300));
    expect(scrubEmailError(new Error(`${run} a@b.com`)).message).toBe(run.slice(0, 300));
    expect(scrubEmailError(new Error('<a@b.com>,c@d.org;e@f.net')).message).toBe(
      '<a***@b***.com>,c***@d***.org;e***@f***.net',
    );
  });
});
