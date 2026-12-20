import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BlobNotFoundError, BlobPreconditionFailedError, del, get, getDownloadUrl, head, issueSignedToken, presignUrl, put } from '@vercel/blob';
import { drimePartSize, drimeStorage } from '../drime.mjs';
import { gmailSender, gmailApplicationSender } from '../mail.mjs';

const origin = 'https://cutroom.amarialaa.com';
const statePath = 'workspace/v1.json';
const day = 86_400_000;
const expiryOptions = new Set([1, 3, 7]);
const maxFiles = 10;
const standardLimits = { fileBytes: 1_000_000_000, totalBytes: 1_000_000_000 };
const legacyBlobLimits = { fileBytes: 250_000_000, totalBytes: 750_000_000 };
const ownerLimits = { fileBytes: 2_000_000_000, totalBytes: 2_000_000_000 };
const largeUploadEmail = 'contact@amarialaa.com';
const blobStorageLimit = 750_000_000;
const drimeStorageLimit = 20_000_000_000;
const uploadWindow = 30 * 60_000;
const hour = 60 * 60_000;
const largeUploadWindow = 3 * hour;
const maxAttemptsPerHour = 12;
const maxPendingPerNetwork = 3;
const dailyUploadLimit = 2_000_000_000;
const dailyNetworkLimit = 1_000_000_000;
const maxDailyAttempts = 200;
const codeLifetime = 10 * 60_000;
const sessionLifetime = 12 * hour;
const cookieName = '__Host-cutroom-email';
const assetId = /^[a-f0-9]{48}$/;
const rateMap = new Map([['23.976', 24000 / 1001], ['24', 24], ['25', 25], ['29.97', 30000 / 1001], ['30', 30], ['50', 50], ['59.94', 60000 / 1001], ['60', 60]]);
const colors = new Set(['#fbbf74', '#ff6383', '#54d7ef', '#ffffff']);
const formats = new Map([
  ['.mp4', ['video', 'video/mp4']], ['.m4v', ['video', 'video/mp4']],
  ['.mov', ['video', 'video/quicktime']], ['.webm', ['video', 'video/webm']],
  ['.mp3', ['audio', 'audio/mpeg']], ['.wav', ['audio', 'audio/wav']], ['.m4a', ['audio', 'audio/mp4']],
  ['.png', ['image', 'image/png']], ['.jpg', ['image', 'image/jpeg']], ['.jpeg', ['image', 'image/jpeg']],
  ['.webp', ['image', 'image/webp']], ['.gif', ['image', 'image/gif']], ['.avif', ['image', 'image/avif']],
]);
const flags = { access: 'private', useCache: false };
const freshId = () => randomBytes(24).toString('hex');
const clean = (v, limit) => typeof v === 'string' ? v.trim().slice(0, limit) : '';
const pathFor = (r) => 'media/' + r.id + '/' + r.name;
const filesOf = (row) => row.files ?? [row];
const visibleFilesOf = (row) => filesOf(row).filter((file) => !file.previewOf);
const fileOf = (row, id) => filesOf(row).find((file) => file.id === id);
function videoTiming(value) {
  if (value?.mode !== 'frames') return { mode: 'elapsed' };
  const { rate, frames, startFrame, dropFrame } = value;
  const nominal = Math.round(rate);
  if (!Number.isFinite(rate) || rate < 1 || rate > 240 || !Number.isSafeInteger(frames) || frames < 1 || frames / rate > 86400 ||
      !Number.isInteger(startFrame) || startFrame < -2147483648 || startFrame > 2147483647 || typeof dropFrame !== 'boolean' ||
      (dropFrame && (![30, 60].includes(nominal) || Math.abs(rate - nominal * 1000 / 1001) > 0.002))) return { mode: 'elapsed' };
  return { mode: 'frames', rate, frames, startFrame, dropFrame };
}
const uploadUntil = (r) => r.uploadUntil ?? r.created + uploadWindow;
const deadline = (r) => r.expires ?? uploadUntil(r) + 5 * 60_000;
const validEmail = (email) => email.length <= 254 && email.indexOf('@') <= 64 && /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(email);

class Failure extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
const reject = (status, message) => { throw new Failure(status, message); };
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin' };
const reply = (body, status = 200, extra) => Response.json(body, { status, headers: { ...headers, ...extra } });

function limit(message, retryAfter) {
  throw new Failure(429, message, Math.max(1, Math.ceil(retryAfter / 1000)));
}

function authenticated(req, env) {
  const provided = req.headers.get('authorization') || '';
  if (!env || provided.length > 200) return false;
  const digest = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(provided), digest('Bearer ' + env));
}
async function input(req, max = 28_000) {
  if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') reject(415, 'Expected JSON.');
  if (Number(req.headers.get('content-length')) > max) reject(413, 'This request is too large.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.body ?? []) {
    size += chunk.length;
    if (size > max) reject(413, 'This request is too large.');
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  reject(400, 'Invalid JSON.');
}

const productionStore = { get, put, head, del, issueSignedToken, presignUrl };
export function makeHandler(store = productionStore, config = process.env, drime = config.DRIME_API_TOKEN && drimeStorage(config.DRIME_API_TOKEN),
    sendCode = config.CUTROOM_GMAIL_APP_PASSWORD && gmailSender(config.CUTROOM_GMAIL_APP_PASSWORD.trim())) {
  const siteOrigin = config.CUTROOM_SITE_ORIGIN || (config.VERCEL_ENV === 'preview' && config.VERCEL_URL ? 'https://' + config.VERCEL_URL : origin);
  const workspacePath = config.CUTROOM_STATE_PATH || statePath;
  const networkSecret = config.CRON_SECRET || config.BLOB_READ_WRITE_TOKEN;
  const verificationRequired = Boolean(config.VERCEL || sendCode);
  const allowedEmails = new Set([largeUploadEmail, ...(config.CUTROOM_ALLOWED_EMAILS || '').split(/[\s,;]+/)]
    .map((address) => address.trim().toLowerCase()).filter((address) => validEmail(address)));
  const isAllowed = (session) => Boolean(session?.recipient && allowedEmails.has(openRecipient(session.recipient).toLowerCase()));
  const sendApplication = config.CUTROOM_GMAIL_APP_PASSWORD && gmailApplicationSender(config.CUTROOM_GMAIL_APP_PASSWORD.trim());
  const emailDigest = (purpose, value) => createHmac('sha256', networkSecret).update('cutroom-email:' + purpose + ':' + value).digest('hex');
  const cookie = (req, name) => req.headers.get('cookie')?.split(/;\s*/).find((item) => item.startsWith(name + '='))?.slice(name.length + 1);
  const matches = (left, right) => /^[a-f0-9]{64}$/.test(left ?? '') && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
  const recipientKey = networkSecret && Buffer.from(emailDigest('encryption', 'v1'), 'hex');
  function sealRecipient(email) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', recipientKey, iv);
    const ciphertext = Buffer.concat([cipher.update(email, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  }
  function openRecipient(sealed) {
    const bytes = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', recipientKey, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  }
  function verifiedSession(req) {
    const token = cookie(req, cookieName);
    if (!networkSecret || !token || !/^\d{13}\.[a-zA-Z0-9_-]{38,376}\.[a-f0-9]{64}$/.test(token)) return null;
    const [expiry, payload, signature] = token.split('.');
    if (Number(expiry) <= Date.now() || !matches(signature, emailDigest('session', expiry + '.' + payload))) return null;
    return { recipient: /^[a-f0-9]{48}$/.test(payload) ? undefined : payload };
  }
  function uploadLimits(session) {
    return drime && session?.recipient && openRecipient(session.recipient).toLowerCase() === largeUploadEmail
      ? ownerLimits : drime ? standardLimits : legacyBlobLimits;
  }
  function uploadStatus(session) {
    return { required: verificationRequired, verified: Boolean(session), approved: isAllowed(session), ...uploadLimits(session) };
  }

  async function requestAccess(req) {
    if (!sendApplication || !networkSecret) reject(503, 'Applications are temporarily unavailable. Please try again later.');
    const value = await input(req, 2048);
    const email = clean(value.email, 255).toLowerCase();
    const name = clean(value.name, 100);
    const work = clean(value.work, 120);
    const reason = clean(value.reason, 500);
    if (!validEmail(email) || typeof value.name !== 'string' || typeof value.work !== 'string' || typeof value.reason !== 'string' ||
        name.length < 2 || work.length < 2 || reason.length < 10 ||
        name.length !== value.name.trim().length || work.length !== value.work.trim().length || reason.length !== value.reason.trim().length) {
      reject(400, 'Enter your email, full name, work, and why you need Cutroom.');
    }
    const now = Date.now();
    const network = uploadNetwork(req);
    const address = emailDigest('address', email);
    await update((_data, _attempts, checks) => {
      const applications = checks.filter((check) => check.application);
      const fromNetwork = applications.filter((check) => check.network === network && check.at > now - hour);
      const fromAddress = applications.filter((check) => check.address === address);
      if (applications.length >= 30) limit('Applications are temporarily full. Try again tomorrow.', applications[0].at + day - now);
      if (fromNetwork.length >= 3) limit('Please wait before trying again.', fromNetwork[0].at + hour - now);
      if (fromAddress.length >= 2) limit('An application was already sent from this email.', fromAddress[0].at + day - now);
      checks.push({ application: true, network, address, at: now });
      return {};
    });
    try { await sendApplication({ email, name, work, reason }); }
    catch { console.error('Cutroom application email delivery failed'); reject(503, 'Could not send your application. Try again later.'); }
    return reply({ submitted: true }, 201);
  }
  function uploadNetwork(req) {
    const ip = req.headers.get('x-vercel-forwarded-for')?.trim() ?? '';
    const version = isIP(ip);
    if (!networkSecret || !version) return 'unknown';
    // Store a keyed fingerprint instead of the address. Group IPv6 privacy addresses by /64.
    if (version === 4) return createHmac('sha256', networkSecret).update(ip).digest('hex');
    const normalized = new URL('http://[' + ip + ']/').hostname.slice(1, -1);
    const mapped = normalized.match(/^::ffff:([a-f0-9]+):([a-f0-9]+)$/);
    if (mapped) {
      const first = Number.parseInt(mapped[1], 16);
      const last = Number.parseInt(mapped[2], 16);
      return createHmac('sha256', networkSecret).update([first >> 8, first & 255, last >> 8, last & 255].join('.')).digest('hex');
    }
    const [left, right] = normalized.split('::');
    const blocks = left.split(':').filter(Boolean);
    if (right !== undefined) {
      const tail = right.split(':').filter(Boolean);
      blocks.push(...Array(8 - blocks.length - tail.length).fill('0'), ...tail);
    }
    return createHmac('sha256', networkSecret).update(blocks.slice(0, 4).join(':')).digest('hex');
  }
  async function read() {
    const file = await store.get(workspacePath, flags);
    if (!file) return { data: {}, attempts: [], emailChecks: [], etag: null };
    // The private download endpoint can mark the stored ETag weak after compression.
    // Conditional writes compare the original stored ETag, including its quotes.
    const { _uploadAttempts: attempts = [], _emailChecks: emailChecks = [], ...data } = await new Response(file.stream).json();
    return { data, attempts, emailChecks, etag: file.blob.etag.replace(/^W\//, '') };
  }
  async function update(change) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { data, attempts, emailChecks, etag } = await read();
      const recent = attempts.filter((attempt) => attempt.at > Date.now() - day);
      const checks = emailChecks.filter((check) => check.at > Date.now() - day).map((check) => {
        if (check.at > Date.now() - codeLifetime || !check.code) return check;
        const { code, recipient, ...expired } = check;
        return expired;
      });
      const result = change(data, recent, checks);
      if (result.unchanged) return result.value;
      try {
        await store.put(workspacePath, JSON.stringify({ ...data, ...(recent.length && { _uploadAttempts: recent }), ...(checks.length && { _emailChecks: checks }) }), {
          access: 'private', contentType: 'application/json', addRandomSuffix: false,
          ...(etag ? { ifMatch: etag, allowOverwrite: true } : { allowOverwrite: false }),
        });
        return result.value;
      } catch (error) {
        const conflict = error instanceof BlobPreconditionFailedError ||
          /conditional request cannot succeed due to a conflicting operation/i.test(error.message) ||
          (!etag && /already exists|overwrite/i.test(error.message));
        if (!conflict) throw error;
        if (attempt < 7) await delay(40 * (attempt + 1) + randomInt(40));
      }
    }
    reject(409, 'The workspace is busy. Please try again.');
  }

  async function requestCode(req) {
    if (!sendCode || !networkSecret) reject(503, 'Email verification is temporarily unavailable.');
    const value = await input(req, 1024);
    const email = typeof value.email === 'string' ? value.email.trim() : '';
    if (!validEmail(email)) {
      reject(400, 'Enter a valid email address.');
    }
    if (!allowedEmails.has(email.toLowerCase())) reject(403, 'This address is not approved yet. Request access below.');
    const address = emailDigest('address', email.toLowerCase());
    const network = uploadNetwork(req);
    const now = Date.now();
    const id = freshId();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    await update((_data, _attempts, checks) => {
      const codes = checks.filter((check) => !check.invite && !check.application);
      const recent = codes.filter((check) => check.network === network && check.at > now - hour);
      const same = codes.filter((check) => check.address === address);
      if (codes.length >= 40) limit('Cutroom reached its daily email limit. Try again later.', codes[0].at + day - now);
      if (recent.length >= 5) limit('Too many code requests from this network. Try again later.', recent[0].at + hour - now);
      if (same.length >= 3) limit('Too many codes requested for this address. Try again later.', same[0].at + day - now);
      if (same.at(-1)?.at > now - 60_000) limit('Wait a minute before requesting another code.', same.at(-1).at + 60_000 - now);
      checks.push({ id, address, network, at: now, code: emailDigest('code', id + ':' + code), tries: 0, recipient: sealRecipient(email) });
      return {};
    });
    try {
      await sendCode(email, code);
    } catch {
      console.error('Cutroom verification email delivery failed');
      reject(503, 'Could not send a verification code. Please try again later.');
    }
    return reply({ id }, 201);
  }

  async function verifyCode(req) {
    if (!networkSecret) reject(503, 'Email verification is temporarily unavailable.');
    const value = await input(req, 1024);
    if (typeof value.id !== 'string' || !assetId.test(value.id) || typeof value.code !== 'string' || !/^\d{6}$/.test(value.code)) {
      reject(400, 'Enter the six-digit code from your email.');
    }
    const guess = Buffer.from(emailDigest('code', value.id + ':' + value.code), 'hex');
    const valid = await update((_data, _attempts, checks) => {
      const check = checks.find((item) => item.id === value.id);
      if (!check?.code || check.at + codeLifetime <= Date.now() || check.tries >= 5) return { unchanged: true, value: false };
      const matches = timingSafeEqual(guess, Buffer.from(check.code, 'hex'));
      check.tries++;
      const recipient = check.recipient;
      if (matches || check.tries >= 5) {
        delete check.code;
        delete check.recipient;
      }
      return { value: matches ? recipient || freshId() : false };
    });
    if (!valid) reject(400, 'That code is incorrect, expired, or already used.');
    const token = (Date.now() + sessionLifetime) + '.' + valid;
    const session = { recipient: /^[a-f0-9]{48}$/.test(valid) ? undefined : valid };
    return reply(uploadStatus(session), 200, { 'Set-Cookie': cookieName + '=' + token + '.' + emailDigest('session', token) +
      '; Path=/; Max-Age=' + (sessionLifetime / 1000) + '; Secure; HttpOnly; SameSite=Strict' });
  }

  async function signed(r, operation) {
    const pathname = pathFor(r);
    const validUntil = operation === 'put' ? r.created + uploadWindow : Math.min(r.expires, Date.now() + 10 * 60_000);
    const constraints = operation === 'put' ? { maximumSizeInBytes: r.size, allowedContentTypes: [r.mime] } : {};
    const delegation = await store.issueSignedToken({ pathname, operations: [operation], validUntil, ...constraints });
    return (await store.presignUrl(delegation, {
      pathname, access: 'private', operation, validUntil, ...constraints,
      ...(operation === 'put' ? { allowOverwrite: false, addRandomSuffix: false } : {}),
    })).presignedUrl;
  }

  async function create(req, session) {
    if (!isAllowed(session)) reject(403, 'This address is not approved for uploading.');
    const value = await input(req, 16_384);
    if (value.acceptedPolicies !== '2026-11-13') reject(400, 'Read and accept the Cutroom policies before uploading.');
    if (value.protectReview !== undefined && typeof value.protectReview !== 'boolean') reject(400, 'Choose a valid review password setting.');
    if (value.clientEmail !== undefined && typeof value.clientEmail !== 'string') reject(400, 'Enter a valid client email address.');
    const clientEmail = value.clientEmail?.trim();
    if (clientEmail && !validEmail(clientEmail)) reject(400, 'Enter a valid client email address.');
    const protectedReview = value.protectReview || Boolean(clientEmail);
    const recipient = protectedReview && session?.recipient;
    if (protectedReview && !recipient) reject(401, 'Verify your email again to receive the review password.');
    if (protectedReview && !sendCode) reject(503, 'Review password email is temporarily unavailable.');
    const title = clean(value.title, 120);
    const rate = value.rate ?? '25';
    const startFrame = value.startFrame ?? 0;
    const expiryDays = value.expiryDays === undefined ? 7 : value.expiryDays;
    const batch = value.files !== undefined;
    const requested = batch ? value.files : [value];
    if (!Array.isArray(requested) || !requested.length || requested.length > maxFiles * 2) reject(400, 'Choose between 1 and 10 files.');
    const limits = uploadLimits(session);
    const isOwner = limits === ownerLimits;
    const id = freshId();
    const files = requested.map((item) => {
      const name = clean(item?.name, 180).replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '');
      const size = item?.size;
      if (!name || !Number.isSafeInteger(size) || size < 1 || size > limits.fileBytes) {
        reject(400, 'Each file must be between 1 byte and ' + (limits.fileBytes / 1_000_000_000 || 0.25) + ' GB.');
      }
      const [kind, mime] = formats.get(extname(name).toLowerCase()) || ['file', 'application/octet-stream'];
      const timing = kind === 'video' && (item.timing !== undefined || value.rate === undefined) ? videoTiming(item.timing) : undefined;
      return { id: batch ? freshId() : id, name, size, kind, mime, notes: [], ...(timing && { timing }) };
    });
    const originalIndexes = requested.map((item, index) => item?.previewFor === undefined ? index : -1).filter((index) => index >= 0);
    if (!originalIndexes.length || originalIndexes.length > maxFiles) reject(400, 'Choose between 1 and 10 files.');
    const originalSize = originalIndexes.reduce((sum, index) => sum + files[index].size, 0);
    if (originalSize > limits.totalBytes) reject(400, 'A review can contain up to ' + (limits.totalBytes / 1_000_000_000) + ' GB of files.');
    const seenPreviews = new Set();
    for (let index = 0; index < requested.length; index++) {
      const target = requested[index]?.previewFor;
      if (target === undefined) continue;
      if (!batch || !drime || !Number.isInteger(target) || !originalIndexes.includes(target) ||
          target >= index || seenPreviews.has(target) || files[target].kind !== 'video' ||
          files[index].kind !== 'video' || !files[index].name.endsWith('.mp4') ||
          files[index].size > files[target].size || files[index].size > 1_000_000_000) {
        reject(400, 'Invalid playback copy.');
      }
      seenPreviews.add(target);
      files[index].previewOf = files[target].id;
      files[target].previewId = files[index].id;
    }
    const size = files.reduce((sum, file) => sum + file.size, 0);
    if (size > originalSize * 2) reject(400, 'Playback copies exceed their storage allowance.');
    const largeUpload = size > legacyBlobLimits.totalBytes || files.some((file) => file.size > legacyBlobLimits.fileBytes);
    if (!expiryOptions.has(expiryDays)) reject(400, 'Choose a link expiration of 1, 3, or 7 days.');
    if (!title || !rateMap.has(rate) || !Number.isInteger(startFrame) ||
        startFrame < 0 || startFrame >= Math.round(rateMap.get(rate)) * 86400) {
      reject(400, 'Check the review title, frame rate and timecode.');
    }
    const manageKey = freshId();
    const ownerHash = createHash('sha256').update(manageKey).digest('hex');
    const network = uploadNetwork(req);
    const r = { ...(batch ? { files } : files[0]), id, ownerHash, title, rate, startFrame, size, expiryDays, created: Date.now() };
    if (largeUpload) r.uploadUntil = r.created + largeUploadWindow;
    if (recipient) r.protection = { recipient, ...(clientEmail && { client: sealRecipient(clientEmail) }) };
    // Reserve space before requesting any provider credentials. Reservations and quota checks share one conditional write.
    await update((data, attempts) => {
      const own = attempts.filter((attempt) => attempt.network === network);
      const hourly = own.filter((attempt) => attempt.at > r.created - hour);
      if (hourly.length >= maxAttemptsPerHour) limit('Too many uploads from this network. Try again later.', hourly[0].at + hour - r.created);
      if (attempts.length >= maxDailyAttempts) {
        limit('Cutroom has reached its daily upload allowance. Try again later.', attempts[0].at + day - r.created);
      }
      if (!isOwner) {
        const publicAttempts = attempts.filter((attempt) => !attempt.owner);
        const publicNetwork = own.filter((attempt) => !attempt.owner);
        if (publicNetwork.reduce((total, attempt) => total + attempt.size, originalSize) > dailyNetworkLimit) {
          limit('This network has reached its daily upload allowance.', publicNetwork[0].at + day - r.created);
        }
        if (publicAttempts.reduce((total, attempt) => total + attempt.size, originalSize) > dailyUploadLimit) {
          limit('Cutroom has reached its daily upload allowance. Try again later.', publicAttempts[0].at + day - r.created);
        }
      }
      const records = Object.values(data);
      const pending = records.filter((row) => !row.expires && !row.removing && deadline(row) > r.created && row.network === network);
      if (pending.length >= maxPendingPerNetwork) {
        limit('Finish or cancel an existing upload before starting another.', Math.min(...pending.map(deadline)) - r.created);
      }
      const reserved = records.filter((row) => Boolean(row.drime || row.preparingDrime || row.drimeBatch) === Boolean(drime));
      if (reserved.reduce((total, row) => total + row.size, size) > (drime ? drimeStorageLimit : blobStorageLimit) ||
          reserved.reduce((total, row) => total + filesOf(row).length, files.length) > (drime ? 100 : 35)) {
        reject(409, 'The workspace is full. Free up space by removing an old upload.');
      }
      data[r.id] = { ...r, network, ...(drime && { preparingDrime: true, ...(batch && { drimeBatch: true }) }) };
      attempts.push({ at: r.created, network, size: originalSize, ...(isOwner && { owner: true }) });
      return {};
    });
    const uploads = [];
    try {
      for (const file of filesOf(r)) {
        if (drime) {
          file.drime = await drime.start(file);
          await update((data) => {
            const row = data[id];
            if (!row?.preparingDrime || row.removing) reject(409, 'This upload is unavailable.');
            fileOf(row, file.id).drime = file.drime;
            return {};
          });
        }
        const upload = file.drime
          ? { partSize: drimePartSize, ...(largeUpload ? { partCount: Math.ceil(file.size / drimePartSize) } : { parts: await drime.sign(file) }) }
          : { uploadUrl: await signed({ ...file, created: r.created }, 'put'), storeId: config.BLOB_READ_WRITE_TOKEN?.split('_')[3] ?? config.BLOB_STORE_ID };
        uploads.push({ ...upload, id: file.id, contentType: file.mime });
      }
      if (drime) await update((data) => {
        delete data[id].preparingDrime;
        return {};
      });
    } catch (error) {
      await update((data) => {
        const row = data[id];
        if (!row) return { unchanged: true };
        for (const file of filesOf(r)) if (file.drime) fileOf(row, file.id).drime = file.drime;
        return {};
      }).then(() => remove(id)).catch(() => {});
      throw error;
    }
    return reply({ id, manageKey, ...(batch ? { files: uploads } : uploads[0]), uploadExpires: uploadUntil(r) }, 201);
  }

  async function signUploadParts(req, row) {
    const session = verifiedSession(req);
    if (!session || visibleFilesOf(row).reduce((sum, file) => sum + file.size, 0) > uploadLimits(session).totalBytes ||
        visibleFilesOf(row).some((file) => file.size > uploadLimits(session).fileBytes)) {
      reject(401, 'Verify your upload email again to continue.');
    }
    if (!row.uploadUntil || row.expires || row.removing || row.preparingDrime || uploadUntil(row) <= Date.now()) {
      reject(404, 'This upload is unavailable.');
    }
    const { fileId, start } = await input(req, 1024);
    const file = fileOf(row, fileId);
    if (!file?.drime || file.ready || file.drime.finalizing || !Number.isInteger(start) || start < 0 || start >= Math.ceil(file.size / drimePartSize)) {
      reject(400, 'These upload parts are unavailable.');
    }
    return reply({ parts: await drime.sign(file, start) });
  }

  async function finishDrime(id, row) {
    if (!drime) reject(503, 'Drime storage is temporarily unavailable.');
    const lease = freshId();
    const alreadyReady = await update((data) => {
      const current = data[id];
      if (!current || current.removing || deadline(current) <= Date.now()) reject(404, 'This upload has expired.');
      const file = fileOf(current, row.id);
      if (current.expires || file.ready) return { unchanged: true, value: true };
      if (file.drime.finalizing?.until > Date.now()) reject(409, 'The upload is being finalized. Try again in a moment.');
      file.drime.finalizing = { lease, until: Date.now() + 120_000 };
      return {};
    });
    if (alreadyReady) return;
    try {
      let file = row.drime.entryId ? { entryId: row.drime.entryId, hash: row.drime.hash } : await drime.find(row);
      if (!file) {
        if (!row.drime.parts) {
          const parts = await drime.parts(row);
          if (!parts) reject(409, 'The file has not finished uploading.');
          row.drime.parts = await update((data) => {
            const current = data[id] && fileOf(data[id], row.id);
            if (current?.drime.finalizing?.lease !== lease) reject(409, 'This upload is already being finalized.');
            current.drime.parts = parts;
            return { value: parts };
          });
        }
        // If the completion response was lost, registering and checking the object also confirms the upload.
        await drime.complete(row, row.drime.parts).catch(() => {});
        file = await drime.register(row);
      }
      if (!row.drime.entryId) await update((data) => {
        const current = data[id] && fileOf(data[id], row.id);
        if (current?.drime.finalizing?.lease !== lease) reject(409, 'This upload is already being finalized.');
        Object.assign(current.drime, file);
        return {};
      });
      const ready = { ...row, drime: { ...row.drime, ...file } };
      await verifyDrimeUpload(ready);
      await update((data) => {
        const current = data[id];
        if (!current || current.removing || deadline(current) <= Date.now()) reject(404, 'This upload has expired.');
        const asset = fileOf(current, row.id);
        if (asset.drime.finalizing?.lease !== lease) reject(409, 'This upload is already being finalized.');
        asset.drime = file;
        asset.ready = true;
        return {};
      });
    } finally {
      await update((data) => {
        const file = data[id] && fileOf(data[id], row.id);
        if (file?.drime?.finalizing?.lease !== lease) return { unchanged: true };
        delete file.drime.finalizing;
        return {};
      });
    }
  }

  async function verifyDrimeUpload(row) {
    for (const wait of [0, 400, 1200, 2400]) {
      if (wait) await delay(wait);
      let response;
      try {
        response = await drime.media(row, 'bytes=0-0', AbortSignal.timeout(5000));
      } catch (error) {
        if (error.name === 'TimeoutError' || error instanceof TypeError) continue;
        throw error;
      }
      const range = response.headers.get('content-range')?.match(/^bytes\s+0-0\/(\d+)$/i);
      await response.body?.cancel();
      if (response.status === 206 && range) {
        if (Number(range[1]) === row.size) return;
        reject(409, 'The stored file does not match the upload.');
      }
      if (response.status === 401 || response.status === 403) break;
    }
    reject(503, 'Drime could not verify the uploaded file yet. Press Upload and create link again to retry.');
  }

  async function emailReviewPassword(id, reviewUrl) {
    if (!sendCode || !recipientKey) reject(503, 'Review password email is temporarily unavailable.');
    const lease = freshId();
    const delivery = await update((data, _attempts, checks) => {
      const row = live(data, id);
      const protection = row.protection;
      if (protection.sent) return { unchanged: true };
      if (protection.sending?.until > Date.now()) reject(409, 'The review email is being sent. Try again in a moment.');
      if (protection.client) {
        const now = Date.now();
        const address = emailDigest('address', openRecipient(protection.client).toLowerCase());
        const invitations = checks.filter((check) => check.invite);
        const same = invitations.filter((check) => check.address === address);
        const network = invitations.filter((check) => check.network === row.network && check.at > now - hour);
        if (invitations.length >= 40) limit('Cutroom reached its daily invitation limit.', invitations[0].at + day - now);
        if (same.length >= 5) limit('This address reached its daily invitation limit.', same[0].at + day - now);
        if (network.length >= 10) limit('This network reached its hourly invitation limit.', network[0].at + hour - now);
        checks.push({ invite: true, address, network: row.network, at: now });
      }
      protection.password ||= sealRecipient(String(randomInt(10_000_000_000)).padStart(10, '0'));
      protection.sending = { lease, until: Date.now() + 60_000 };
      return { value: { recipient: protection.recipient, client: protection.client, password: protection.password, expires: row.expires } };
    });
    if (!delivery) return;
    let sent = false;
    let password;
    try {
      password = openRecipient(delivery.password);
      const uploader = openRecipient(delivery.recipient);
      const client = delivery.client && openRecipient(delivery.client);
      const recipient = client || uploader;
      const result = await sendCode(recipient, password, {
        url: reviewUrl, expires: delivery.expires, invitation: Boolean(client),
        copy: client && client.toLowerCase() !== uploader.toLowerCase() ? uploader : undefined,
      });
      if (result?.accepted && !result.accepted.some((address) => address.toLowerCase() === recipient.toLowerCase())) {
        throw new Error('Review email recipient rejected');
      }
      sent = true;
    } catch {
      console.error('Cutroom review password email delivery failed');
    } finally {
      await update((data) => {
        const protection = data[id]?.protection;
        if (protection?.sending?.lease !== lease) return { unchanged: true };
        if (sent) data[id].protection = { sent: true, digest: emailDigest('review-password', id + ':' + password), ...(delivery.client && { client: delivery.client }) };
        else delete protection.sending;
        return {};
      });
    }
    if (!sent) reject(503, 'Your file is uploaded. Press Upload and create link again to retry sending the password.');
    return password;
  }

  async function publish(id) {
    const row = (await read()).data[id];
    if (!row || row.removing || deadline(row) <= Date.now()) reject(404, 'This upload has expired.');
    let expires = row.expires;
    if (!expires) {
      // Every file checkpoints into the same workspace blob. Finalize them in order.
      for (const asset of filesOf(row)) {
        if (asset.drime) {
          await finishDrime(id, asset);
          continue;
        }
        let file;
        try { file = await store.head(pathFor(asset)); }
        catch (error) {
          if (error instanceof BlobNotFoundError) reject(409, 'A file has not finished uploading.');
          throw error;
        }
        if (file.size !== asset.size || file.contentType !== asset.mime) reject(409, 'The stored file does not match the upload.');
      }
      expires = await update((data) => {
        const current = data[id];
        if (!current || current.removing || deadline(current) <= Date.now()) reject(404, 'This upload has expired.');
        if (current.expires) return { unchanged: true, value: current.expires };
        current.expires = Date.now() + (current.expiryDays ?? 7) * day;
        return { value: current.expires };
      });
    }
    const reviewUrl = siteOrigin + '/r/' + id;
    const password = row.protection && !row.protection.sent ? await emailReviewPassword(id, reviewUrl) : undefined;
    return reply({ reviewUrl, expires, protected: Boolean(row.protection), invited: Boolean(row.protection?.client), ...(password && { password }) });
  }

  async function remove(id) {
    const marked = await update((data) => {
      const row = data[id];
      if (!row || row.removing) return { unchanged: true, value: row };
      if (filesOf(row).some((file) => file.drime?.finalizing?.until > Date.now())) reject(409, 'The upload is being finalized. Try again in a moment.');
      row.removing = true;
      return { value: row };
    });
    if (!marked) return;
    if (!marked.drimeBatch && !marked.drime && !marked.preparingDrime && Date.now() < marked.created + uploadWindow) return;
    for (const asset of filesOf(marked)) {
      if (asset.discarded) continue;
      if (asset.drime) {
        if (!drime) reject(503, 'Drime storage is temporarily unavailable.');
        const file = !asset.drime.entryId && asset.drime.parts ? await drime.find(asset) : null;
        await drime.discard(file ? { ...asset, drime: file } : asset);
      } else if (!marked.drimeBatch && !marked.preparingDrime) await store.del(pathFor(asset));
      if (marked.files) await update((data) => {
        if (!data[id]) return { unchanged: true };
        fileOf(data[id], asset.id).discarded = true;
        return {};
      });
    }
    await update((data) => {
      if (!data[id]) return { unchanged: true };
      delete data[id];
      return { value: null };
    });
  }

  function live(data, id) {
    const r = data[id];
    if (!r?.expires || r.removing || r.expires <= Date.now()) reject(404, 'This review link is unavailable or has expired.');
    return r;
  }
  const reviewCookie = (id) => '__Secure-cutroom-review-' + id;
  function checkReviewAccess(req, row) {
    if (!row.protection) return;
    const token = cookie(req, reviewCookie(row.id));
    if (!row.protection.sent || !networkSecret || !matches(token, emailDigest('review-session', row.id + ':' + row.protection.digest))) {
      reject(401, 'Enter the review password.');
    }
  }
  async function unlockReview(req, id) {
    if (!networkSecret) reject(503, 'Review access is temporarily unavailable.');
    const { passphrase } = await input(req, 1024);
    if (typeof passphrase !== 'string' || !/^\d{10}$/.test(passphrase)) reject(400, 'Enter the 10-digit password.');
    const guess = emailDigest('review-password', id + ':' + passphrase);
    const expires = await update((data) => {
      const row = live(data, id);
      const protection = row.protection;
      if (!protection?.sent) reject(404, 'This review is unavailable.');
      const now = Date.now();
      const recent = (protection.attempts ?? []).filter((at) => at > now - 15 * 60_000);
      if (recent.length >= 10) limit('Too many password attempts. Try again later.', recent[0] + 15 * 60_000 - now);
      if (matches(protection.digest, guess)) return { unchanged: true, value: row.expires };
      protection.attempts = [...recent, now];
      return { value: null };
    });
    if (!expires) reject(401, 'That review password is incorrect.');
    const maxAge = Math.max(0, Math.floor((expires - Date.now()) / 1000));
    return reply({ unlocked: true }, 200, { 'Set-Cookie': reviewCookie(id) + '=' + emailDigest('review-session', id + ':' + guess) +
      '; Path=/api/review/' + id + '; Max-Age=' + maxAge + '; Secure; HttpOnly; SameSite=Strict' });
  }
  async function drimeMedia(req, row, action) {
    if (!drime) reject(503, 'Drime storage is temporarily unavailable.');
    const filename = encodeURIComponent(row.name).replace(/['()]/g, (character) => '%' + character.charCodeAt(0).toString(16));
    const disposition = action === 'download' ? "attachment; filename*=UTF-8''" + filename : 'inline';
    const mediaHeaders = { ...headers, 'Content-Type': row.mime, 'Content-Disposition': disposition, 'Accept-Ranges': 'bytes' };
    if (req.method === 'HEAD') return new Response(null, { headers: { ...mediaHeaders, 'Content-Length': String(row.size) } });
    const range = req.headers.get('range');
    if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
      return new Response(null, { status: 416, headers: { ...mediaHeaders, 'Content-Range': 'bytes */' + row.size } });
    }
    const upstream = await drime.media(row, range);
    if (![200, 206, 416].includes(upstream.status) || (range && upstream.status === 200)) {
      await upstream.body?.cancel();
      reject(503, 'The stored file is temporarily unavailable.');
    }
    if (upstream.status === 416) {
      await upstream.body?.cancel();
      return new Response(null, { status: 416, headers: { ...mediaHeaders, 'Content-Range': 'bytes */' + row.size } });
    }
    for (const key of ['content-length', 'content-range']) {
      const value = upstream.headers.get(key);
      if (value) mediaHeaders[key] = value;
    }
    return new Response(upstream.body, { status: upstream.status, headers: mediaHeaders });
  }
  function note(r, asset, value, editHash) {
    const author = r.protection?.client ? openRecipient(r.protection.client) : clean(value.author, 70);
    const body = clean(value.body, 1500);
    const timed = asset.kind === 'video' || asset.kind === 'audio';
    const frame = timed ? value.frame ?? null : null;
    const timing = asset.timing;
    const rate = timing?.mode === 'elapsed' ? 1000 : timing?.rate ?? rateMap.get(r.rate);
    if (frame !== null && (!Number.isInteger(frame) || frame < 0 || frame >= (timing?.frames ?? rate * 86400))) reject(400, 'Invalid timecode.');
    const drawing = value.drawing ?? [];
    if (!Array.isArray(drawing) || drawing.length > 40 || (drawing.length && (!['image', 'video'].includes(asset.kind) || (timed && frame === null)))) {
      reject(400, 'Invalid drawing.');
    }
    let points = 0;
    const strokes = drawing.map((stroke) => {
      if (!stroke || !colors.has(stroke.color) || !Array.isArray(stroke.points) || !stroke.points.length) reject(400, 'Invalid drawing.');
      points += stroke.points.length;
      if (points > 6000) reject(400, 'This drawing is too large.');
      for (const point of stroke.points) {
        if (!Array.isArray(point) || point.length !== 2 || point.some((x) => !Number.isFinite(x) || x < 0 || x > 1)) reject(400, 'Invalid drawing.');
      }
      return { color: stroke.color, points: stroke.points };
    });
    if (!author || (!body && !strokes.length)) reject(400, 'Enter your name and some feedback, or draw on the frame.');
    return { id: freshId(), author, body, frame, drawing: strokes, seconds: frame === null ? null : frame / rate, created: Date.now(), editHash };
  }

  function canManageNote(req, row, item) {
    const manageKey = req.headers.get('x-cutroom-manage') ?? '';
    if (assetId.test(manageKey) && timingSafeEqual(Buffer.from(row.ownerHash, 'hex'), createHash('sha256').update(manageKey).digest())) return true;
    const editKey = req.headers.get('x-cutroom-edit') ?? '';
    return Boolean(item.editHash && assetId.test(editKey) &&
      timingSafeEqual(Buffer.from(item.editHash, 'hex'), createHash('sha256').update(editKey).digest()));
  }
  const visibleNote = ({ editHash, ...item }) => item;

  async function handle(req) {
    const url = new URL(req.url);
    const route = (url.searchParams.get('path') ?? '').split('/').filter(Boolean);
    const [scope, id, part, file, action, noteId, noteAction] = route;
    if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(req.method)) reject(405, 'Method unavailable.');
    if (scope === 'cron' && req.method === 'GET' && route.length === 1) {
      if (!authenticated(req, config.CRON_SECRET)) reject(404, 'Page unavailable.');
      const { data } = await read();
      const outdated = Object.values(data).filter((r) => r.removing || deadline(r) <= Date.now());
      for (let offset = 0; offset < outdated.length; offset += 4) {
        await Promise.all(outdated.slice(offset, offset + 4).map(async (r) => {
          try { await remove(r.id); }
          catch (error) { console.error('Cutroom cleanup failed', error.name); }
        }));
      }
      return reply({ ok: true });
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      const fetchSite = req.headers.get('sec-fetch-site');
      if (req.headers.get('origin') !== siteOrigin || req.headers.get('x-cutroom-write') !== '1' || (fetchSite && fetchSite !== 'same-origin')) {
        reject(403, 'Open Cutroom directly to make changes.');
      }
    }
    if (scope === 'upload') {
      if (route.length === 2 && id === 'apply' && req.method === 'POST') return requestAccess(req);
      if (route.length === 2 && id === 'email' && req.method === 'GET') {
        return reply(uploadStatus(verifiedSession(req)));
      }
      if (route.length === 3 && id === 'email' && req.method === 'POST') {
        if (part === 'send') return requestCode(req);
        if (part === 'verify') return verifyCode(req);
      }
      if (req.method === 'POST' && route.length === 1) {
        const session = verifiedSession(req);
        if (verificationRequired && !session) reject(401, 'Verify your email before starting a new upload.');
        if (!isAllowed(session)) reject(403, 'This address is not approved for uploading.');
        return create(req, session);
      }
      const signingParts = req.method === 'POST' && route.length === 3 && part === 'parts';
      if (assetId.test(id ?? '') && (route.length === 2 || signingParts)) {
        const row = (await read()).data[id];
        const manageKey = req.headers.get('x-cutroom-manage') ?? '';
        if (!row || !assetId.test(manageKey) ||
            !timingSafeEqual(Buffer.from(row.ownerHash, 'hex'), createHash('sha256').update(manageKey).digest())) {
          reject(404, 'This upload is unavailable.');
        }
        if (signingParts) return signUploadParts(req, row);
        if (req.method === 'POST') return publish(id);
        if (req.method === 'DELETE') { await remove(id); return reply({ removed: true }); }
      }
    }
    if (scope !== 'review' || !assetId.test(id ?? '')) reject(404, 'Page unavailable.');
    const isReviewInfo = req.method === 'GET' && route.length === 2;
    const isUnlock = req.method === 'POST' && route.length === 3 && part === 'unlock';
    const isFileRoute = route.length === 5 && part === 'files' && assetId.test(file ?? '');
    const isNoteRoute = part === 'files' && assetId.test(file ?? '') && action === 'notes';
    const isWriteNote = isNoteRoute && route.length === 5 && req.method === 'POST';
    const isReadNote = isNoteRoute && route.length === 5 && req.method === 'GET';
    const isChangeNote = isNoteRoute && route.length === 6 && assetId.test(noteId ?? '') && ['POST', 'DELETE'].includes(req.method);
    const isResolveNote = isNoteRoute && route.length === 7 && assetId.test(noteId ?? '') && noteAction === 'resolve' && req.method === 'POST';
    const isMedia = isFileRoute && ['GET', 'HEAD'].includes(req.method) && ['download', 'preview'].includes(action);
    if (!isReviewInfo && !isUnlock && !isWriteNote && !isReadNote && !isChangeNote && !isResolveNote && !isMedia) reject(404, 'Page unavailable.');
    if (isUnlock) return unlockReview(req, id);
    if (isWriteNote) {
      const value = await input(req, 128_000);
      const editKey = freshId();
      const saved = await update((data) => {
        const r = live(data, id);
        checkReviewAccess(req, r);
        const asset = fileOf(r, file);
        if (!asset || asset.previewOf) reject(404, 'This file is unavailable.');
        const notes = filesOf(r).flatMap((entry) => entry.notes);
        if (notes.length >= 60) reject(409, 'This review has reached its feedback limit.');
        const item = note(r, asset, value, createHash('sha256').update(editKey).digest('hex'));
        if (Buffer.byteLength(JSON.stringify([...notes, item])) > 105_000) reject(409, 'This review has reached its feedback limit.');
        asset.notes.push(item);
        return { value: visibleNote(item) };
      });
      return reply({ ...saved, editKey }, 201);
    }
    if (isChangeNote || isResolveNote) {
      const value = req.method === 'POST' ? await input(req, 2048) : null;
      const changed = await update((data) => {
        const row = live(data, id);
        checkReviewAccess(req, row);
        const asset = fileOf(row, file);
        const index = asset && !asset.previewOf ? asset.notes.findIndex((item) => item.id === noteId) : -1;
        if (index < 0) reject(404, 'This comment is unavailable.');
        const item = asset.notes[index];
        if (isResolveNote) {
          const key = req.headers.get('x-cutroom-manage') ?? '';
          if (!assetId.test(key) || !timingSafeEqual(Buffer.from(row.ownerHash, 'hex'), createHash('sha256').update(key).digest())) reject(403, 'Only the uploader can mark feedback done.');
          if (typeof value.resolved !== 'boolean') reject(400, 'Choose a valid feedback status.');
          item.resolved = value.resolved;
        } else {
          if (!canManageNote(req, row, item)) reject(403, 'You cannot change this comment from this browser.');
          if (req.method === 'DELETE') {
            asset.notes.splice(index, 1);
            return { value: { deleted: true } };
          }
          if (typeof value.body !== 'string' || value.body.length > 1500) reject(400, 'Enter valid feedback.');
          const body = value.body.trim();
          if (!body && !item.drawing.length) reject(400, 'Enter feedback or keep a drawing.');
          item.body = body;
          item.resolved = false;
          item.updated = Date.now();
          const all = filesOf(row).flatMap((entry) => entry.notes);
          if (Buffer.byteLength(JSON.stringify(all)) > 105_000) reject(409, 'This review has reached its feedback limit.');
        }
        return { value: visibleNote(item) };
      });
      return reply(changed);
    }
    const { data } = await read();
    const r = live(data, id);
    checkReviewAccess(req, r);
    if (isReviewInfo) {
      return reply({ title: r.title, message: '', rate: r.rate, startFrame: r.startFrame, expires: r.expires,
        ...(r.protection?.client && { reviewerEmail: openRecipient(r.protection.client) }),
        files: visibleFilesOf(r).map(({ id, name, size, kind, timing, previewId }) => ({ id, name, size, kind, timing, ready: true, ...(previewId && { optimizedPlayback: true }) })) });
    }
    if (isFileRoute) {
      const asset = fileOf(r, file);
      if (!asset || asset.previewOf) reject(404, 'This file is unavailable.');
      if (isReadNote) return reply(asset.notes.map(visibleNote));
      if (action === 'download' || (action === 'preview' && asset.kind !== 'file')) {
        const served = action === 'preview' && asset.previewId ? fileOf(r, asset.previewId) : asset;
        if (served.drime) return drimeMedia(req, served, action);
        const target = await signed({ ...served, expires: r.expires }, req.method === 'HEAD' ? 'head' : 'get');
        return new Response(null, { status: 307, headers: { ...headers, Location: action === 'download' ? getDownloadUrl(target) : target } });
      }
    }
    reject(404, 'Page unavailable.');
  }

  return async (req) => {
    try { return await handle(req); }
    catch (error) {
      if (error instanceof Failure) return reply({ error: error.message }, error.status, error.retryAfter && { 'Retry-After': String(error.retryAfter) });
      console.error('Cutroom request failed', error.name, /^Drime [a-z0-9/-]+ returned \d{3}$|^(Unexpected|Invalid) Drime [a-z ]+$|^Could not abort Drime upload$/.test(error.message) ? error.message : '');
      return reply({ error: 'Cutroom storage is temporarily unavailable. Try again shortly.' }, 503);
    }
  };
}
export default { fetch: makeHandler() };
