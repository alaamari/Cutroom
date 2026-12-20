import { $, copyText, el, icon, sizeLabel } from './ui.js';
import { videoMetadata } from './video-metadata.js';

const form = $('#upload');
const pick = $('#file');
const drop = $('#drop');
const title = $('#title');
const submit = $('#submit');
const error = $('#error');
const progress = $('#progress');
const bar = $('#upload-bar');
const status = $('#progress-label');
const verification = $('#email-verification');
const changeEmail = $('#change-email');
const email = $('#upload-email');
const code = $('#upload-code');
const emailStatus = $('#email-status');
const gate = $('#access-gate');
const requestForm = $('#access-request');
const verificationHome = verification.parentElement;
function showUploadGate(access) {
  const approved = Boolean(access.approved);
  if (approved) verificationHome.insertBefore(verification, $('#accept-policies').closest('label'));
  else gate.append(verification);
  gate.hidden = approved;
  form.hidden = !approved;
  $('#recent').hidden = !approved || !localUploads().length;
  if (!approved) $('#approved-entry').hidden = false;
}
$('#gate-verify').onclick = () => {
  const field = $('#gate-email');
  if (!field.reportValidity() || !field.value.trim()) { $('#gate-status').textContent = 'Enter your approved email.'; return; }
  email.value = field.value.trim();
  showVerification();
};
$('#gate-email').onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); $('#gate-verify').click(); } };
requestForm.onsubmit = async (event) => {
  event.preventDefault();
  const button = requestForm.querySelector('button[type="submit"]');
  button.disabled = true;
  $('#apply-status').textContent = 'Sending your request…';
  try {
    const fields = Object.fromEntries(new FormData(requestForm));
    await api('/apply', 'POST', fields);
    requestForm.reset();
    $('#apply-status').textContent = 'Request sent. We’ll email you if access is approved.';
  } catch (cause) { $('#apply-status').textContent = cause.message; }
  finally { button.disabled = false; }
};
if (/^#[a-f0-9]{48}$/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
let files = [];
let metadata;
let draft = null;
let busy = false;
let challenge;
let uploadAccess = { verified: false, fileBytes: 250_000_000, totalBytes: 750_000_000 };

async function api(path = '', method = 'GET', value, manageKey) {
  const headers = { 'X-Cutroom-Write': '1' };
  if (manageKey) headers['X-Cutroom-Manage'] = manageKey;
  if (value) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/upload' + path, { method, headers, body: value ? JSON.stringify(value) : undefined });
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error || 'The request failed.'), { status: response.status });
  return body;
}
function showVerification() {
  verification.hidden = false;
  email.focus();
}
$('#close-verification').onclick = () => { verification.hidden = true; changeEmail.focus(); };
changeEmail.onclick = () => {
  challenge = undefined;
  email.value = '';
  code.value = '';
  $('#code-entry').hidden = true;
  $('#send-code').textContent = 'Send code';
  emailStatus.textContent = '';
  showVerification();
};
function applyUploadAccess(access) {
  uploadAccess = access;
  verification.hidden = true;
  showUploadGate(access);
  changeEmail.hidden = !access.required;
  changeEmail.textContent = access.verified ? 'Change verified email' : 'Verify email to upload';
  $('#upload-limits').textContent = access.totalBytes === 2_000_000_000
    ? 'Up to 10 files · 2 GB total, including a single 2 GB file'
    : access.totalBytes === 1_000_000_000
      ? 'Up to 10 files · 1 GB total, including a single 1 GB file'
      : 'Up to 10 files · 250 MB per file · 750 MB total';
}
$('#send-code').onclick = async (event) => {
  if (!email.value.trim() || !email.reportValidity()) {
    emailStatus.textContent = 'Enter a valid email address.';
    email.focus();
    return;
  }
  const button = event.currentTarget;
  button.disabled = true;
  emailStatus.textContent = 'Sending code…';
  try {
    challenge = await api('/email/send', 'POST', { email: email.value.trim() });
    $('#code-entry').hidden = false;
    code.value = '';
    code.focus();
    button.textContent = 'Resend code';
    emailStatus.textContent = 'Check your inbox for a code from Cutroom.';
  } catch (cause) { emailStatus.textContent = cause.message; }
  finally { button.disabled = false; }
};
$('#verify-code').onclick = async (event) => {
  if (!challenge || !/^\d{6}$/.test(code.value.trim())) {
    emailStatus.textContent = 'Enter the six-digit code from your email.';
    code.focus();
    return;
  }
  const button = event.currentTarget;
  button.disabled = true;
  try {
    applyUploadAccess(await api('/email/verify', 'POST', { id: challenge.id, code: code.value.trim() }));
    $('#code-entry').hidden = true;
    challenge = undefined;
    code.value = '';
    showError(selectionError());
    if (uploadAccess.approved) submit.focus();
  } catch (cause) { emailStatus.textContent = cause.message; }
  finally { button.disabled = false; }
};
code.onkeydown = (event) => {
  if (event.key === 'Enter') { event.preventDefault(); $('#verify-code').click(); }
};
function showError(message = '') {
  error.textContent = message;
  error.hidden = !message;
}
function selectionError() {
  if (!files.some((file) => file.size > uploadAccess.fileBytes) &&
      files.reduce((sum, file) => sum + file.size, 0) <= uploadAccess.totalBytes) return '';
  return uploadAccess.verified
    ? 'This selection exceeds your upload limit. Choose smaller files or verify a different email.'
    : 'Verify your email to check if you can upload files this large.';
}
function choose(selected) {
  if (busy || !selected.length) return;
  if (draft) void api('/' + draft.id, 'DELETE', undefined, draft.manageKey).catch(() => {});
  draft = null;
  files = [];
  $('#selected-file').hidden = true;
  $('#result').hidden = true;
  showError();
  if (selected.length > 10 || selected.some((file) => !file.size) ||
      selected.reduce((sum, file) => sum + file.size, 0) > 2_000_000_000) {
    title.value = '';
    showError('Choose up to 10 non-empty files with a total of 2 GB or less.');
    return;
  }
  files = selected;
  metadata = Promise.all(files.map(videoMetadata));
  title.value = files[0].name.replace(/\.[^.]+$/, '').slice(0, 120);
  const list = el('ul');
  for (const file of files) list.append(el('li', '', file.name + ' · ' + sizeLabel(file.size)));
  const selectedSize = files.reduce((sum, file) => sum + file.size, 0);
  $('#selected-file').replaceChildren(el('strong', '', `${files.length} ${files.length === 1 ? 'file' : 'files'} selected · ${sizeLabel(selectedSize)} total`), list);
  $('#selected-file').hidden = false;
  showError(selectionError());
}
$('#browse').onclick = () => pick.click();
pick.onchange = () => { choose(Array.from(pick.files)); pick.value = ''; };
drop.ondragover = (event) => { event.preventDefault(); if (!busy) drop.classList.add('dragging'); };
drop.ondragleave = () => drop.classList.remove('dragging');
drop.ondrop = (event) => {
  event.preventDefault();
  drop.classList.remove('dragging');
  choose(Array.from(event.dataTransfer.files));
};
function uploadPart(url, data, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error('Upload failed. Try again.'));
    };
    xhr.onerror = () => reject(new Error('The upload was interrupted. Try again.'));
    xhr.send(data);
  });
}
async function upload(file, entry, onProgress) {
  if (entry.parts || entry.partCount) {
    let index = entry.completedParts ?? 0;
    const count = entry.partCount ?? entry.parts.length;
    while (index < count) {
      const parts = entry.parts?.slice(index) ?? (await api('/' + draft.id + '/parts', 'POST', { fileId: entry.id, start: index }, draft.manageKey)).parts;
      const start = index;
      let next = 0;
      let failed = false;
      const completed = new Set();
      const active = new Map();
      const report = () => onProgress(Math.min(file.size,
        start * entry.partSize + [...completed].reduce((sum, part) => sum + Math.min(entry.partSize, file.size - (start + part) * entry.partSize), 0) +
        [...active.values()].reduce((sum, bytes) => sum + bytes, 0)));
      const worker = async () => {
        while (!failed && next < parts.length) {
          const part = next++;
          const offset = (start + part) * entry.partSize;
          active.set(part, 0);
          try {
            await uploadPart(parts[part], file.slice(offset, offset + entry.partSize), { 'x-cutroom-part': '1' },
              (bytes) => { active.set(part, bytes); report(); });
            active.delete(part);
            completed.add(part);
            while (completed.has(entry.completedParts - start)) entry.completedParts++;
            report();
          } catch (error) {
            active.delete(part);
            failed = true;
            report();
            throw error;
          }
        }
      };
      entry.completedParts = start;
      const results = await Promise.allSettled(Array.from({ length: Math.min(3, parts.length) }, worker));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      index = start + parts.length;
    }
    return;
  }
  await uploadPart(entry.uploadUrl, file, {
    'x-vercel-blob-access': 'private', 'x-api-version': '12', 'x-vercel-blob-store-id': entry.storeId,
    'x-content-length': String(file.size), 'x-content-type': entry.contentType, 'Content-Type': entry.contentType,
  }, onProgress);
}
function localUploads() {
  try { return (JSON.parse(localStorage.getItem('cutroom-uploads')) ?? []).filter((row) => row.expires > Date.now()); }
  catch { return []; }
}
function rememberUploads(rows) {
  try { localStorage.setItem('cutroom-uploads', JSON.stringify(rows)); } catch {}
}
function loadUploads() {
  const rows = localUploads();
  const panel = $('#uploads');
  panel.replaceChildren();
  $('#recent').hidden = !uploadAccess.approved || !rows.length;
  for (const row of rows) {
    const line = el('div', 'transfer-row');
    const text = el('div', 'file-label');
    const link = el('a', '', row.title);
    link.href = '/r/' + row.id;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    text.append(link, el('small', '', sizeLabel(row.size) + ' · Expires ' + new Date(row.expires).toLocaleDateString()));
    const remove = el('button', 'icon-button');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove ' + row.title);
    remove.title = 'Remove upload';
    remove.append(icon('trash'));
    remove.onclick = async () => {
      if (!confirm('Remove this upload and close its review link?')) return;
      remove.disabled = true;
      try {
        await api('/' + row.id, 'DELETE', undefined, row.manageKey);
        rememberUploads(localUploads().filter((item) => item.id !== row.id));
        loadUploads();
      } catch (cause) { showError(cause.message); remove.disabled = false; }
    };
    line.append(text, remove);
    panel.append(line);
  }
}
form.onsubmit = async (event) => {
  event.preventDefault();
  if (busy) return;
  showError();
  if (!files.length) return showError('Choose at least one file.');
  if (uploadAccess.required && !uploadAccess.verified) {
    showVerification();
    return showError('Verify your email before uploading.');
  }
  const invalidSelection = selectionError();
  if (!draft && invalidSelection) {
    if (!uploadAccess.verified) showVerification();
    return showError(invalidSelection);
  }
  busy = true;
  for (const control of form.elements) control.disabled = true;
  progress.hidden = false;
  bar.value = 0;
  status.textContent = 'Preparing upload…';
  const total = files.reduce((sum, file) => sum + file.size, 0);
  try {
    const expiryDays = Number($('#expiry').value);
    const clientEmail = $('#client-email').value.trim();
    const timing = await metadata;
    const uploadFiles = files;
    const value = { files: files.map(({ name, size }, index) => ({ name, size, timing: timing[index] })), title: title.value, expiryDays, protectReview: $('#protect-review').checked || Boolean(clientEmail), clientEmail, acceptedPolicies: '2026-11-13' };
    const signature = JSON.stringify(value);
    if (!draft || draft.signature !== signature || (!draft.uploaded && draft.uploadExpires <= Date.now())) {
      if (draft) await api('/' + draft.id, 'DELETE', undefined, draft.manageKey);
      draft = { ...await api('', 'POST', value), signature };
    }
    if (!draft.uploaded) {
      let transferred = 0;
      const transferTotal = uploadFiles.reduce((sum, file) => sum + file.size, 0);
      try {
        for (const [index, file] of uploadFiles.entries()) {
          const entry = draft.files[index];
          status.textContent = `Uploading file ${index + 1} of ${uploadFiles.length}…`;
          if (!entry.uploaded) {
            await upload(file, entry, (bytes) => {
              const sent = Math.min(transferTotal, transferred + bytes);
              const percent = Math.min(99, Math.floor(sent * 100 / transferTotal));
              if (bar.value !== percent) {
                bar.value = percent;
                status.textContent = `Uploading ${index + 1} of ${uploadFiles.length} · ${percent}% · ${sizeLabel(sent)} of ${sizeLabel(transferTotal)}`;
              }
            });
            entry.uploaded = true;
          }
          transferred += file.size;
          bar.value = Math.min(99, transferred * 100 / transferTotal);
        }
      }
      catch (failure) {
        if (failure.status === 401) throw failure;
        try { await api('/' + draft.id, 'POST', undefined, draft.manageKey); }
        catch { throw failure; }
      }
      draft.uploaded = true;
    }
    status.textContent = 'Creating review link…';
    const { reviewUrl, expires, protected: protectedReview, invited, password } = await api('/' + draft.id, 'POST', undefined, draft.manageKey);
    bar.value = 100;
    $('#link').value = reviewUrl;
    $('#open').href = reviewUrl;
    $('#link-expiry').textContent = 'Expires ' + new Date(expires).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) +
      (invited ? '. The link and password were emailed to ' + clientEmail + '.' : protectedReview ? '. The password was sent to your verified email. Share it with your reviewers.' : '. Anyone with the link can view the file and leave feedback.');
    $('#copy').textContent = 'Copy link';
    $('#password-result').hidden = !password;
    $('#review-password').textContent = password || '';
    $('#password-copy-status').textContent = '';
    $('#result').hidden = false;
    form.hidden = true;
    rememberUploads([{ id: draft.id, manageKey: draft.manageKey, title: value.title, size: total, expires }, ...localUploads()]);
    draft = null;
    files = [];
    form.reset();
    $('#selected-file').hidden = true;
    loadUploads();
  } catch (cause) {
    showError(cause.message);
    if (cause.status === 401) {
      const access = await api('/email').catch(() => null);
      if (access) applyUploadAccess(access);
      if (!access?.verified || (draft?.files.some((entry) => entry.partCount) && total > access.totalBytes)) showVerification();
    }
  }
  finally {
    busy = false;
    for (const control of form.elements) control.disabled = false;
    progress.hidden = true;
  }
};
$('#send-another').onclick = () => {
  $('#result').hidden = true;
  form.hidden = false;
  showError();
  $('#browse').focus();
};
$('#copy').onclick = async () => {
  const field = $('#link');
  if (await copyText(field.value)) $('#copy').textContent = 'Copied';
  else field.select();
};
$('#review-password').onclick = async () => {
  const value = $('#review-password').textContent;
  if (!value) return;
  $('#password-copy-status').textContent = await copyText(value)
    ? 'Password copied successfully.'
    : 'Could not copy automatically. Select the code in your email to copy it.';
};
form.hidden = true;
gate.hidden = false;
loadUploads();
api('/email').then((access) => {
  applyUploadAccess(access);
  if (files.length) showError(selectionError());
}).catch(() => {});
