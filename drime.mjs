import { extname } from 'node:path';

export const drimeUploadHost = 'drimestorage.18b804eaa6bc9759e2278f8d5367f42f.r2.cloudflarestorage.com';
export const drimePartSize = 8 * 1024 * 1024;
export const drimeSigningBatch = 32;
const api = 'https://app.drime.cloud/api/v1/';
const keyPattern = /^uploads\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;

export function drimeStorage(token, request = fetch) {
  const mediaUrls = new Map();
  function mediaExpiry(url) {
    const date = url.searchParams.get('X-Amz-Date');
    const lifetime = Number(url.searchParams.get('X-Amz-Expires'));
    if (!/^\d{8}T\d{6}Z$/.test(date || '') || !Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > 604800) return 0;
    const signedAt = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)),
      Number(date.slice(9, 11)), Number(date.slice(11, 13)), Number(date.slice(13, 15)));
    return Math.min(signedAt + lifetime * 1000 - 10_000, Date.now() + 5 * 60_000);
  }
  function apiRequest(path, payload, { headers, method = payload ? 'POST' : 'GET', signal = AbortSignal.timeout(15_000) } = {}) {
    return request(api + path, {
      method, redirect: 'manual', signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + token, ...(payload && { 'Content-Type': 'application/json' }), ...headers },
      body: payload ? JSON.stringify(payload) : undefined,
    });
  }
  async function json(path, payload) {
    const response = await apiRequest(path, payload);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Drime ' + path.split('?')[0] + ' returned ' + response.status);
    }
    return response.json();
  }
  function storageUrl(value) {
    const url = new URL(value);
    if (url.origin !== 'https://' + drimeUploadHost || url.username || url.password || !url.searchParams.has('X-Amz-Signature')) {
      throw new Error('Invalid Drime storage URL');
    }
    return url;
  }
  const extension = (row) => extname(row.name).slice(1).toLowerCase();
  const remoteName = (row) => 'cutroom-' + row.id + (extension(row) ? '.' + extension(row) : '');
  const session = (row) => ({ key: row.drime.key, uploadId: row.drime.uploadId });
  function entry(row, value) {
    if (value?.file_name !== row.drime.key.split('/').at(-1) || !Number.isSafeInteger(Number(value.id)) || Number(value.id) < 1 ||
        Number(value.file_size) !== row.size || typeof value.hash !== 'string' || !/^[a-zA-Z0-9_+/=-]{1,256}$/.test(value.hash)) {
      throw new Error('Unexpected Drime file entry');
    }
    return { entryId: Number(value.id), hash: value.hash };
  }

  return {
    async start(row) {
      const { key, uploadId, acl } = await json('s3/multipart/create', {
        filename: remoteName(row), mime: row.mime, size: row.size, extension: extension(row), workspaceId: 0,
      });
      if (!keyPattern.test(key) || typeof uploadId !== 'string' || !uploadId || (acl && acl !== 'private')) {
        throw new Error('Unexpected Drime upload session');
      }
      return { key, uploadId };
    },
    async sign(row, start = 0) {
      const count = Math.ceil(row.size / drimePartSize);
      const partNumbers = Array.from({ length: Math.min(drimeSigningBatch, count - start) }, (_, index) => start + index + 1);
      const { urls } = await json('s3/multipart/batch-sign-part-urls', { ...session(row), partNumbers });
      if (urls?.length !== partNumbers.length) throw new Error('Unexpected Drime upload URLs');
      return urls.map(({ partNumber, url }, index) => {
        const target = storageUrl(url);
        if (Number(partNumber) !== partNumbers[index] || target.pathname !== '/' + row.drime.key) throw new Error('Unexpected Drime upload part');
        return '/drime-upload' + target.pathname + target.search;
      });
    },
    async parts(row) {
      const { parts } = await json('s3/multipart/get-uploaded-parts', session(row));
      const count = Math.ceil(row.size / drimePartSize);
      if (parts?.length !== count) return null;
      const ordered = parts.toSorted((a, b) => a.PartNumber - b.PartNumber);
      if (ordered.some(({ PartNumber, Size, ETag }, i) => Number(PartNumber) !== i + 1 ||
          Number(Size) !== Math.min(drimePartSize, row.size - i * drimePartSize) || typeof ETag !== 'string' || !ETag)) return null;
      return ordered.map(({ PartNumber, ETag }) => ({ PartNumber: Number(PartNumber), ETag }));
    },
    async complete(row, parts) {
      await json('s3/multipart/complete', { ...session(row), parts });
    },
    async find(row) {
      const { data } = await json('drive/file-entries?workspaceId=0&perPage=20&query=' + encodeURIComponent(remoteName(row)));
      const value = data.find((item) => item.file_name === row.drime.key.split('/').at(-1));
      return value ? entry(row, value) : null;
    },
    async register(row) {
      const { fileEntry } = await json('s3/entries', {
        filename: row.drime.key.split('/').at(-1), size: row.size, clientName: remoteName(row),
        clientMime: row.mime, clientExtension: extension(row), workspaceId: 0, parentId: null,
      });
      return entry(row, fileEntry);
    },
    async discard(row) {
      if (row.drime.entryId) {
        await json('file-entries/delete', { entryIds: [row.drime.entryId], deleteForever: true });
        return;
      }
      const response = await apiRequest('s3/multipart/abort', session(row));
      await response.body?.cancel();
      if (!response.ok && response.status !== 404) throw new Error('Could not abort Drime upload');
    },
    async media(row, range, signal) {
      const headers = range ? { Range: range } : {};
      const cached = mediaUrls.get(row.drime.hash);
      if (cached && cached.expires > Date.now()) {
        const response = await request(cached.url, { headers, redirect: 'error', signal: signal ?? AbortSignal.timeout(290_000) });
        if (response.status !== 401 && response.status !== 403) return response;
        await response.body?.cancel();
        mediaUrls.delete(row.drime.hash);
      }
      const response = await apiRequest('file-entries/download/' + encodeURIComponent(row.drime.hash), undefined, { headers, signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel();
      const url = storageUrl(location);
      const expires = mediaExpiry(url);
      if (expires > Date.now()) {
        if (mediaUrls.size >= 64) mediaUrls.delete(mediaUrls.keys().next().value);
        mediaUrls.set(row.drime.hash, { url, expires });
      }
      return request(url, { headers, redirect: 'error', signal: signal ?? AbortSignal.timeout(290_000) });
    },
  };
}
