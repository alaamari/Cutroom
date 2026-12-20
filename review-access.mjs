import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const cost = { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const sessionKey = randomBytes(32);
const sessionSeconds = 12 * 60 * 60;
const cookieName = 'cutroom_review';
const attemptWindow = 5 * 60 * 1000;
const attempts = new Map();
let checking = 0;

export async function newPassphrase() {
  const passphrase = randomBytes(15).toString('base64url');
  const salt = randomBytes(16);
  const hash = await derive(passphrase, salt, 32, cost);
  return { passphrase, verifier: salt.toString('hex') + ':' + hash.toString('hex') };
}

export async function verifyPassphrase(req, verifier, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length > 128 || !passphrase.length) return false;
  const now = Date.now();
  const address = req.socket.remoteAddress ?? 'local';
  let bucket = attempts.get(address);
  if (!bucket || bucket.until <= now) {
    if (attempts.size >= 2048) {
      for (const [ip, value] of attempts) if (value.until <= now) attempts.delete(ip);
      if (attempts.size >= 2048) return null;
    }
    bucket = { count: 0, until: now + attemptWindow };
    attempts.set(address, bucket);
  }
  if (bucket.count >= 8 || checking >= 2) return null;
  bucket.count++;
  checking++;
  try {
    const [salt, expected] = verifier.split(':').map((part) => Buffer.from(part, 'hex'));
    return timingSafeEqual(expected, await derive(passphrase, salt, expected.length, cost));
  } finally {
    checking--;
  }
}

function sign(token, until) {
  return createHmac('sha256', sessionKey).update(token + ':' + until).digest();
}
export function sessionCookie(req, token, expires) {
  const now = Math.floor(Date.now() / 1000);
  const until = Math.min(now + sessionSeconds, expires ? Math.ceil(expires / 1000) : Infinity);
  const value = until + '.' + sign(token, until).toString('hex');
  return cookieName + '=' + value + '; Path=/api/review/' + token + '; Max-Age=' + (until - now) +
    '; HttpOnly; SameSite=Strict' + (req.socket.encrypted ? '; Secure' : '');
}
export function hasReviewSession(req, token) {
  const match = new RegExp('(?:^|;\\s*)' + cookieName + '=(\\d{1,12})\\.([a-f0-9]{64})(?:;|$)')
    .exec(req.headers.cookie ?? '');
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(Buffer.from(match[2], 'hex'), sign(token, match[1]));
}
