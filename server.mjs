import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { createWriteStream, readFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as sqlite from 'node:sqlite';
import { archive } from './archive.mjs';
import { hasReviewSession, newPassphrase, sessionCookie, verifyPassphrase } from './review-access.mjs';

process.umask(0o077);

const root = dirname(fileURLToPath(import.meta.url));
const data = resolve(process.env.CUTROOM_DATA || join(root, 'data'));
const uploads = join(data, 'files');
mkdirSync(uploads, { recursive: true, mode: 0o700 });
const Database = sqlite.Database ?? sqlite.DatabaseSync;
const lock = new Database(join(data, 'server-lock.sqlite'));
try {
  lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
} catch (error) {
  if (/locked/i.test(error.message)) throw new Error('Cutroom is already using this data directory.');
  throw error;
}
const db = new Database(join(data, 'cutroom.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL,
    rate TEXT NOT NULL, start_frame INTEGER NOT NULL, created INTEGER NOT NULL,
    published INTEGER, lifetime INTEGER NOT NULL, revoked INTEGER, review_verifier TEXT
  );
  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY, transfer_id TEXT NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
    name TEXT NOT NULL, size INTEGER NOT NULL, position INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    author TEXT NOT NULL, body TEXT NOT NULL, seconds REAL, frame INTEGER,
    drawing TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assets_transfer ON assets(transfer_id, position);
  CREATE INDEX IF NOT EXISTS notes_asset ON notes(asset_id, created, id);
`);
const q = (sql) => db.prepare(sql);
if (!q('PRAGMA table_info(transfers)').all().some((column) => column.name === 'review_verifier')) {
  db.exec('ALTER TABLE transfers ADD COLUMN review_verifier TEXT');
}
const now = () => Date.now();
const day = 86400000;
const id = () => randomBytes(16).toString('hex');
const token = () => randomBytes(24).toString('hex');
const rates = { '23.976': 24, '24': 24, '25': 25, '29.97': 30, '30': 30, '50': 50, '59.94': 60, '60': 60 };
const colors = new Set(['#fbbf74', '#ff6383', '#54d7ef', '#ffffff']);
const active = new Set();
const storedAsset = q('SELECT 1 FROM assets WHERE id = ? AND ready = 1');
for (const name of readdirSync(uploads)) {
  if (/^[a-f0-9]{32}\.part$/.test(name) || (/^[a-f0-9]{32}$/.test(name) && !storedAsset.get(name))) {
    unlinkSync(join(uploads, name));
  }
}
const assetRows = q('SELECT * FROM assets WHERE transfer_id = ? ORDER BY position');
const byId = q('SELECT * FROM transfers WHERE id = ?');
const byToken = q('SELECT * FROM transfers WHERE token = ? AND published IS NOT NULL AND revoked IS NULL');
const assetById = q('SELECT * FROM assets WHERE transfer_id = ? AND id = ?');
const noteRows = q('SELECT * FROM notes WHERE asset_id = ? ORDER BY created, id');
const lifetimeValues = [0, 1, 7, 30];
const expires = (row) => row.published && row.lifetime ? row.published + row.lifetime * day : null;
function status(row) {
  if (row.revoked) return 'revoked';
  if (!row.published) return 'draft';
  const deadline = expires(row);
  return deadline !== null && deadline <= now() ? 'expired' : 'live';
}
const media = new Map(Object.entries({
  '.mp4': ['video', 'video/mp4'], '.m4v': ['video', 'video/mp4'],
  '.mov': ['video', 'video/quicktime'], '.webm': ['video', 'video/webm'],
  '.ogv': ['video', 'video/ogg'], '.mp3': ['audio', 'audio/mpeg'],
  '.wav': ['audio', 'audio/wav'], '.m4a': ['audio', 'audio/mp4'], '.aac': ['audio', 'audio/aac'],
  '.flac': ['audio', 'audio/flac'], '.ogg': ['audio', 'audio/ogg'], '.opus': ['audio', 'audio/ogg'],
  '.jpg': ['image', 'image/jpeg'], '.jpeg': ['image', 'image/jpeg'],
  '.png': ['image', 'image/png'], '.webp': ['image', 'image/webp'],
  '.gif': ['image', 'image/gif'], '.avif': ['image', 'image/avif'],
}));
const mediaType = (asset) => media.get(extname(asset.name).toLowerCase()) || ['file', 'application/octet-stream'];
const presentAsset = (a) => ({ id: a.id, name: a.name, size: a.size, kind: mediaType(a)[0], ready: Boolean(a.ready) });
function present(row, owner = false) {
  const files = assetRows.all(row.id).filter((asset) => owner || asset.ready).map(presentAsset);
  const result = { title: row.title, message: row.message, rate: row.rate, startFrame: row.start_frame,
    created: row.created, expires: expires(row), files };
  if (owner) Object.assign(result, { id: row.id, token: row.token, status: status(row), protected: Boolean(row.review_verifier) });
  return result;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new HttpError(status, message); };
function json(res, value, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
function bounded(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
async function body(req, limit = 192 * 1024) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, 'Expected JSON.');
  if (Number(req.headers['content-length']) > limit) fail(413, 'This request is too large.');
  let size = 0;
  const parts = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      fail(413, 'This request is too large.');
    }
    parts.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  fail(400, 'Invalid JSON.');
}
function checkMutation(req) {
  if (req.headers['x-cutroom-write'] !== '1' ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    fail(403, 'Open Cutroom directly to make changes.');
  }
  if (req.headers.origin) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch { fail(403, 'Invalid request origin.'); }
    if (origin.origin !== (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host) fail(403, 'Invalid request origin.');
  }
}
function prepareTransfer(input) {
  const title = bounded(input.title, 120);
  const rate = String(input.rate || '25');
  const startFrame = input.startFrame ?? 0;
  const lifetime = input.lifetime ?? 7;
  if (!title || !Object.hasOwn(rates, rate) || !Number.isInteger(startFrame) ||
      startFrame < 0 || startFrame >= 86400 * rates[rate] || !lifetimeValues.includes(lifetime)) {
    fail(400, 'Check the title, timecode and expiry.');
  }
  if (!Array.isArray(input.files) || !input.files.length || input.files.length > 50) {
    fail(400, 'Add between 1 and 50 files.');
  }
  const files = input.files.map((file) => {
    const name = typeof file?.name === 'string' ? file.name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim() : '';
    if (!name || Buffer.byteLength(name) > 1024 || !Number.isSafeInteger(file.size) || file.size < 0) {
      fail(400, 'A file name or size is invalid.');
    }
    return { id: id(), name, size: file.size };
  });
  const transfer = id();
  db.exec('BEGIN');
  try {
    q('INSERT INTO transfers (id, token, title, message, rate, start_frame, created, lifetime) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(transfer, token(), title, bounded(input.message, 2000), rate, startFrame, now(), lifetime);
    const insert = q('INSERT INTO assets (id, transfer_id, name, size, position) VALUES (?, ?, ?, ?, ?)');
    files.forEach((file, position) => insert.run(file.id, transfer, file.name, file.size, position));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return present(byId.get(transfer), true);
}
async function receive(req, res, transfer, asset) {
  if (transfer.published) fail(409, 'Published transfers are locked.');
  if (asset.ready) return json(res, { ready: true });
  if (active.has(asset.id)) fail(409, 'This file is already uploading.');
  const length = req.headers['content-length'];
  if (length === undefined || Number(length) !== asset.size) fail(400, 'The upload size does not match.');
  active.add(asset.id);
  const temp = join(uploads, asset.id + '.part');
  const destination = join(uploads, asset.id);
  let size = 0;
  try {
    const count = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > asset.size) return done(new HttpError(413, 'The upload is too large.'));
        done(null, chunk);
      },
    });
    await pipeline(req, count, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    if (size !== asset.size) fail(400, 'Upload incomplete. Please retry.');
    await rename(temp, destination);
    q('UPDATE assets SET ready = 1 WHERE id = ?').run(asset.id);
    json(res, { ready: true });
  } finally {
    try { await rm(temp, { force: true }); } finally { active.delete(asset.id); }
  }
}
function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || !size || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0 ? [Math.max(0, size - suffix), size - 1] : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start < size && start <= end ? [start, end] : null;
}
function attachment(name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
async function serveFile(req, res, asset, download) {
  const [kind, mime] = mediaType(asset);
  if (kind === 'file' && !download) fail(415, 'Download this file to open it.');
  const filepath = join(uploads, asset.id);
  let handle;
  try { handle = await open(filepath); } catch (error) {
    if (error.code === 'ENOENT') fail(404, 'This file is unavailable.');
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const headers = { 'Content-Type': download ? 'application/octet-stream' : mime, 'Accept-Ranges': 'bytes' };
    if (download) headers['Content-Disposition'] = attachment(asset.name);
    const range = req.headers.range ? parseRange(req.headers.range, size) : null;
    if (req.headers.range && !range) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
      return res.end();
    }
    if (range) headers['Content-Range'] = `bytes ${range[0]}-${range[1]}/${size}`;
    headers['Content-Length'] = range ? range[1] - range[0] + 1 : size;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD' || !size) return res.end();
    await pipeline(handle.createReadStream(range ? { start: range[0], end: range[1], autoClose: false } : { autoClose: false }), res);
  } finally {
    await handle.close();
  }
}
function asNote(note) {
  return { id: note.id, author: note.author, body: note.body, seconds: note.seconds, frame: note.frame,
    drawing: JSON.parse(note.drawing), created: note.created };
}
function addNote(asset, transfer, input) {
  const author = bounded(input.author, 70);
  const text = bounded(input.body, 3000);
  const [kind] = mediaType(asset);
  const timed = kind === 'video' || kind === 'audio';
  const frame = timed ? input.frame ?? null : null;
  const rate = { '23.976': 24000 / 1001, '29.97': 30000 / 1001, '59.94': 60000 / 1001 }[transfer.rate] || Number(transfer.rate);
  if (frame !== null && (!Number.isInteger(frame) || frame < 0 || frame > rate * 86400)) fail(400, 'Invalid timecode.');
  const drawing = input.drawing ?? [];
  if (!Array.isArray(drawing) || drawing.length > 40 || (drawing.length && !['image', 'video'].includes(kind))) {
    fail(400, 'Invalid drawing.');
  }
  let pointCount = 0;
  for (const stroke of drawing) {
    if (!stroke || !colors.has(stroke.color) || !Array.isArray(stroke.points) || !stroke.points.length) fail(400, 'Invalid drawing.');
    pointCount += stroke.points.length;
    for (const point of stroke.points) {
      if (!Array.isArray(point) || point.length !== 2 || point.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
        fail(400, 'Invalid drawing.');
      }
    }
  }
  if (pointCount > 6000 || (timed && drawing.length && frame === null) || !author || (!text && !drawing.length)) fail(400, 'Enter your name and some feedback, or draw on the frame.');
  const note = id();
  const seconds = frame === null ? null : frame / rate;
  const cleanDrawing = drawing.map(({ color, points }) => ({ color, points }));
  q('INSERT INTO notes (id, asset_id, author, body, seconds, frame, drawing, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(note, asset.id, author, text, seconds, frame, JSON.stringify(cleanDrawing), now());
  return asNote(q('SELECT * FROM notes WHERE id = ?').get(note));
}

const localPort = Number(process.env.CUTROOM_PORT || 8770);
const reviewHost = process.env.CUTROOM_REVIEW_HOST;
const reviewPort = Number(process.env.CUTROOM_REVIEW_PORT || 8771);
const cert = process.env.CUTROOM_TLS_CERT;
const key = process.env.CUTROOM_TLS_KEY;
if (Boolean(cert) !== Boolean(key)) throw new Error('Set both CUTROOM_TLS_CERT and CUTROOM_TLS_KEY.');
const reviewBase = process.env.CUTROOM_REVIEW_URL
  ? new URL(process.env.CUTROOM_REVIEW_URL) : null;
if (reviewBase && !reviewHost) throw new Error('Set CUTROOM_REVIEW_HOST to enable the client listener.');
if (reviewBase && (!['http:', 'https:'].includes(reviewBase.protocol) || reviewBase.pathname !== '/' ||
    reviewBase.search || reviewBase.hash || reviewBase.username || reviewBase.password)) {
  throw new Error('CUTROOM_REVIEW_URL must be an HTTP(S) origin without a path or credentials.');
}
if (cert && reviewBase?.protocol === 'http:') throw new Error('Use an HTTPS review address with a TLS certificate.');
if (reviewHost && !cert) {
  const privateIPv4 = isIPv4(reviewHost) && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)\d/.test(reviewHost);
  if (process.env.CUTROOM_ALLOW_INSECURE_LAN !== '1' || !privateIPv4 || reviewBase?.protocol === 'https:' ||
      (reviewBase && reviewBase.hostname !== reviewHost)) {
    throw new Error('Client reviews require TLS. For a private LAN test, see CUTROOM_ALLOW_INSECURE_LAN in the README.');
  }
}
const adminHosts = new Set([`127.0.0.1:${localPort}`, `localhost:${localPort}`]);
const sharedFiles = new Map([
  ['/styles.css', ['styles.css', 'text/css']], ['/ui.js', ['ui.js', 'text/javascript']],
  ['/review.js', ['review.js', 'text/javascript']], ['/mark.svg', ['mark.svg', 'image/svg+xml']],
  ['/review-report.js', ['review-report.js', 'text/javascript']],
]);
const ownerFiles = new Map([
  ['/', ['index.html', 'text/html']], ['/owner.js', ['owner.js', 'text/javascript']],
]);
function sendStatic(res, [file, type]) {
  const content = readFileSync(join(root, 'public', file));
  res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Content-Length': content.length });
  res.end(content);
}
async function ownerRoute(req, res, route) {
  if (route.length === 2) {
    if (req.method === 'GET') {
      const rows = q('SELECT * FROM transfers ORDER BY created DESC, id').all();
      return json(res, { transfers: rows.map((row) => present(row, true)), reviewOrigin: reviewBase?.origin || null });
    }
    if (req.method === 'POST') return json(res, prepareTransfer(await body(req)), 201);
  }
  const transfer = byId.get(route[2]);
  if (!transfer) fail(404, 'Transfer unavailable.');
  const action = route[3];
  if (route.length === 4 && req.method === 'POST') {
    if (action === 'publish' && transfer.published) return json(res, present(transfer, true));
    if (action === 'publish' || (action === 'renew' && transfer.published)) {
      if (assetRows.all(transfer.id).some((asset) => !asset.ready)) fail(409, 'Finish all uploads first.');
      const access = await newPassphrase();
      const changed = q(`UPDATE transfers SET token = ?, published = ?, revoked = NULL, review_verifier = ?
        WHERE id = ? AND token = ? AND published IS ? AND revoked IS ?`)
        .run(action === 'renew' ? token() : transfer.token, now(), access.verifier, transfer.id, transfer.token, transfer.published, transfer.revoked);
      if (!changed.changes) fail(409, 'The transfer changed. Reload the dashboard and try again.');
      return json(res, { ...present(byId.get(transfer.id), true), passphrase: access.passphrase });
    }
    if (action === 'revoke' && transfer.published) {
      q('UPDATE transfers SET revoked = ? WHERE id = ?').run(now(), transfer.id);
      return json(res, present(byId.get(transfer.id), true));
    }
    fail(404, 'Action unavailable.');
  }
  if (route.length === 3 && req.method === 'DELETE') {
    const files = assetRows.all(transfer.id);
    if (files.some((file) => active.has(file.id))) fail(409, 'Wait for the upload to finish or cancel it.');
    q('DELETE FROM transfers WHERE id = ?').run(transfer.id);
    await Promise.all(files.map((file) => rm(join(uploads, file.id), { force: true })));
    return json(res, { deleted: true });
  }
  if (route.length === 5 && action === 'files' && req.method === 'PUT') {
    const asset = assetById.get(transfer.id, route[4]);
    if (asset) return receive(req, res, transfer, asset);
  }
  fail(404, 'Action unavailable.');
}
async function reviewRoute(req, res, route, editor = false, local = false) {
  const find = () => {
    if (editor) {
      const row = byId.get(route[2]);
      if (row?.published) return row;
    } else {
      const row = byToken.get(route[2]);
      if (row && status(row) === 'live' && (local || row.review_verifier)) return row;
    }
    fail(404, 'This review link is unavailable or has expired.');
  };
  const transfer = find();
  if (!editor && transfer.review_verifier) {
    if (route.length === 4 && route[3] === 'unlock' && req.method === 'POST') {
      const input = await body(req, 1024);
      const verified = await verifyPassphrase(req, transfer.review_verifier, input.passphrase);
      if (verified === null) {
        res.setHeader('Retry-After', '300');
        fail(429, 'Too many attempts. Try again in a few minutes.');
      }
      if (!verified) fail(401, 'Incorrect review passphrase.');
      const current = find();
      res.setHeader('Set-Cookie', sessionCookie(req, current.token, expires(current)));
      return json(res, { unlocked: true });
    }
    if (!hasReviewSession(req, transfer.token)) fail(401, 'Enter the review passphrase to continue.');
  }
  if (route.length === 3 && req.method === 'GET') return json(res, present(transfer));
  if (route.length === 4 && route[3] === 'download' && req.method === 'GET') {
    const name = transfer.title.replace(/[\u0000-\u001f\u007f/\\]/g, '_') + '.zip';
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': attachment(name) });
    return pipeline(archive(assetRows.all(transfer.id), (file) => join(uploads, file.id), transfer.created), res);
  }
  if (route.length === 6 && route[3] === 'files') {
    const asset = assetById.get(transfer.id, route[4]);
    if (!asset?.ready) fail(404, 'File unavailable.');
    const action = route[5];
    if (['preview', 'download'].includes(action) && ['GET', 'HEAD'].includes(req.method)) {
      return serveFile(req, res, asset, action === 'download');
    }
    if (action === 'notes') {
      if (req.method === 'GET') return json(res, noteRows.all(asset.id).map(asNote));
      if (req.method === 'POST') {
        const input = await body(req);
        // Recheck after reading the body in case the editor revoked the link during submission.
        const current = find();
        return json(res, addNote(asset, current, input), 201);
      }
    }
  }
  fail(404, 'Action unavailable.');
}
export function handler(owner) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if (req.socket.encrypted) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (owner && !adminHosts.has(req.headers.host)) fail(403, 'Use the localhost address for the editor dashboard.');
      const path = new URL(req.url, 'http://localhost').pathname;
      const route = path.split('/').slice(1);
      if (!['GET', 'HEAD'].includes(req.method)) checkMutation(req);
      if (req.method === 'GET') {
        const staticFile = sharedFiles.get(path) || (owner && ownerFiles.get(path));
        if (staticFile) return sendStatic(res, staticFile);
        if (/^\/r\/[a-f0-9]{48}\/?$/.test(path) || (owner && /^\/editor-review\/[a-f0-9]{32}\/?$/.test(path))) {
          return sendStatic(res, ['review.html', 'text/html']);
        }
      }
      if (route[0] === 'api' && route[1] === 'review' && route[2]) return await reviewRoute(req, res, route, false, owner);
      if (owner && route[0] === 'api' && route[1] === 'editor-review' && route[2]) return await reviewRoute(req, res, route, true);
      if (owner && route[0] === 'api' && route[1] === 'transfers') return await ownerRoute(req, res, route);
      fail(404, 'Page unavailable.');
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const code = error.status || (error.code === 'ENOSPC' ? 507 : 500);
        if (code === 500) console.error(error);
        json(res, { error: error.status ? error.message : code === 507 ? 'The storage drive is full.' : 'The server could not complete this request.' }, code);
      } else if (!res.writableEnded) res.destroy();
    }
  };
}
function start() {
  const options = { requestTimeout: 0, headersTimeout: 15000 };
  const local = http.createServer(options, handler(true));
  const reportListenerError = (error) => {
    const detail = error.code === 'EPERM' ? 'Run Cutroom in Terminal to allow a local listener.' : error.message;
    console.error('Could not start Cutroom. ' + detail);
    process.exit(1);
  };
  local.on('error', reportListenerError);
  local.setTimeout(120000, (socket) => socket.destroy());
  local.listen(localPort, '127.0.0.1', () => console.log(`Cutroom editor: http://127.0.0.1:${localPort}`));
  if (reviewHost) {
    const client = cert
      ? https.createServer({ ...options, cert: readFileSync(cert), key: readFileSync(key) }, handler(false))
      : http.createServer(options, handler(false));
    client.on('error', reportListenerError);
    client.setTimeout(120000, (socket) => socket.destroy());
    client.listen(reviewPort, reviewHost, () => {
      const protocol = cert ? 'https' : 'http';
      const candidates = Object.values(networkInterfaces()).flat().filter((item) => item.family === 'IPv4' && !item.internal);
      console.log(`Client listener: ${protocol}://${reviewHost}:${reviewPort}`);
      if (!reviewBase) for (const item of candidates) console.log(`LAN candidate: ${protocol}://${item.address}:${reviewPort}`);
    });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
