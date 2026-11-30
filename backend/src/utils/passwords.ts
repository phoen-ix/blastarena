// fleet-copy: keyB@253c01b backend/src/modules/auth/passwords.ts
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Password hashes: argon2id from Node's crypto, stored as a PHC string
 * (`$argon2id$v=19$m=…,t=…,p=…$salt$hash`, base64 without padding). Passwords are
 * NFKC-normalised first, so the same password typed with composed or decomposed letters matches.
 * At most four hashes run at once; when the queue is long, sign-ins answer 429 instead of piling up.
 */

export interface Argon2Params {
  /** KiB. */
  memory: number;
  passes: number;
  parallelism: number;
}

/** OWASP's argon2id choice (46 MiB, one pass): about 50 ms on the server. */
export const PASSWORD_PARAMS: Argon2Params = { memory: 47104, passes: 1, parallelism: 1 };
const SALT_BYTES = 16;
const TAG_BYTES = 32;
const MAX_RUNNING = 4;
const MAX_WAITING = 64;

export class PasswordBusyError extends Error {
  // app-specific: an exposable 429 makes errorHandler answer RATE_LIMITED
  readonly status = 429;
  readonly expose = true;
  constructor() {
    super('too many password hashes are waiting');
    this.name = 'PasswordBusyError';
  }
}

function derive(
  message: Buffer,
  salt: Buffer,
  params: Argon2Params,
  extra: { secret?: Buffer; associatedData?: Buffer; tagLength?: number } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message,
        nonce: salt,
        parallelism: params.parallelism,
        memory: params.memory,
        passes: params.passes,
        tagLength: extra.tagLength ?? TAG_BYTES,
        ...(extra.secret ? { secret: extra.secret } : {}),
        ...(extra.associatedData ? { associatedData: extra.associatedData } : {}),
      },
      (err, key) => {
        if (err) reject(err);
        else resolve(key);
      },
    );
  });
}

let running = 0;
const waiting: (() => void)[] = [];

/** Runs `work` when one of the four slots is free; refuses when too many wait. */
async function inSlot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) throw new PasswordBusyError();
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

const b64 = (data: Buffer): string => data.toString('base64').replace(/=+$/, '');

export function normalizePassword(password: string): Buffer {
  return Buffer.from(password.normalize('NFKC'), 'utf8');
}

export async function hashPassword(password: string, params = PASSWORD_PARAMS): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await inSlot(() => derive(normalizePassword(password), salt, params));
  return `$argon2id$v=19$m=${String(params.memory)},t=${String(params.passes)},p=${String(params.parallelism)}$${b64(salt)}$${b64(hash)}`;
}

interface Phc {
  params: Argon2Params;
  salt: Buffer;
  hash: Buffer;
}

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

export function parsePhc(phc: string): Phc | null {
  const match = PHC.exec(phc);
  if (!match) return null;
  return {
    params: { memory: Number(match[1]), passes: Number(match[2]), parallelism: Number(match[3]) },
    salt: Buffer.from(match[4] ?? '', 'base64'),
    hash: Buffer.from(match[5] ?? '', 'base64'),
  };
}

export async function verifyPassword(phc: string, password: string): Promise<boolean> {
  const parsed = parsePhc(phc);
  if (!parsed || parsed.hash.length < 16) return false;
  const derived = await inSlot(() =>
    derive(normalizePassword(password), parsed.salt, parsed.params, {
      tagLength: parsed.hash.length,
    }),
  );
  return timingSafeEqual(derived, parsed.hash);
}

/** Made with other parameters than today's (or not argon2id at all): rehash it at the next sign-in. */
export function needsRehash(phc: string, params = PASSWORD_PARAMS): boolean {
  const parsed = parsePhc(phc);
  if (!parsed) return true;
  return (
    parsed.params.memory !== params.memory ||
    parsed.params.passes !== params.passes ||
    parsed.params.parallelism !== params.parallelism
  );
}

let dummy: Promise<string> | undefined;
/** A hash of nothing anyone knows: an unknown username costs as much time as a wrong password. */
export function dummyHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(24).toString('base64'));
  return dummy;
}

/**
 * RFC 9106 §5.3's argon2id test vector: the app refuses to start when Node's argon2 does not
 * give it (a broken or changed implementation would lock everyone out — or worse, let a wrong
 * password in).
 */
export async function argon2SelfTest(): Promise<void> {
  const tag = await derive(
    Buffer.alloc(32, 0x01),
    Buffer.alloc(16, 0x02),
    { memory: 32, passes: 3, parallelism: 4 },
    { secret: Buffer.alloc(8, 0x03), associatedData: Buffer.alloc(12, 0x04), tagLength: 32 },
  );
  const expected = '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659';
  if (tag.toString('hex') !== expected) {
    throw new Error('argon2id does not match RFC 9106: refusing to handle passwords');
  }
}
