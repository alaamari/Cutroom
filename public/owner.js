import { $, el, icon, api, sizeLabel, parseTimecode, copyText, buttonWithIcon } from './ui.js';

const form = $('#transfer-form');
const fileInput = $('#file-input');
const drop = $('#drop');
const selected = $('#selected');
const submit = $('#publish');
const share = $('#share');
const error = $('#form-error');
const progress = $('#upload-progress');
const transferList = $('#transfer-list');
let files = [];
let transfers = [];
let reviewOrigin = null;
let draft = null;
let busy = false;
let sharing = null;
let actionBusy = false;
const passphrases = new Map();

function formError(message) {
  error.textContent = message;
  error.hidden = !message;
}
function selectFiles(newFiles) {
  if (busy) return;
  const merged = files.concat(Array.from(newFiles).filter((file) => !files.some((item) =>
    item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)));
  if (merged.length > 50) return formError('A transfer can contain up to 50 files.');
  if (merged.length !== files.length) draft = null;
  files = merged;
  formError('');
  renderFiles();
}
function renderFiles() {
  selected.replaceChildren();
  selected.hidden = files.length === 0;
  for (const [index, file] of files.entries()) {
    const row = el('div', 'selected-row');
    const info = el('div', 'file-label');
    info.append(el('strong', '', file.name), el('small', '', sizeLabel(file.size)));
    const remove = buttonWithIcon('Remove ' + file.name, 'close');
    remove.addEventListener('click', () => {
      if (busy) return;
      files.splice(index, 1);
      draft = null;
      renderFiles();
    });
    row.append(icon('file'), info, remove);
    selected.append(row);
  }
}
$('#browse').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  selectFiles(fileInput.files);
  fileInput.value = '';
});
let dragDepth = 0;
drop.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth++;
  if (!busy) drop.classList.add('dragging');
});
drop.addEventListener('dragover', (event) => event.preventDefault());
drop.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) drop.classList.remove('dragging');
});
drop.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  drop.classList.remove('dragging');
  selectFiles(event.dataTransfer.files);
});
function localLink(transfer) {
  return location.origin + '/r/' + transfer.token;
}
function shareLink(transfer) {
  return (reviewOrigin || location.origin) + '/r/' + transfer.token;
}
function showShare(transfer) {
  sharing = transfer.id;
  $('#share-link').value = shareLink(transfer);
  $('#open-link').href = localLink(transfer);
  $('#copy-link').textContent = 'Copy link';
  if (transfer.passphrase) passphrases.set(transfer.id, { token: transfer.token, value: transfer.passphrase });
  const saved = passphrases.get(transfer.id);
  const passphrase = saved?.token === transfer.token ? saved.value : '';
  $('#share-passphrase').value = passphrase || '';
  $('#passphrase-controls').hidden = !passphrase;
  $('#copy-passphrase').textContent = 'Copy passphrase';
  $('#share-scope').textContent = reviewOrigin
    ? transfer.protected
      ? passphrase ? 'Send the link and passphrase separately. The passphrase is shown only in this dashboard session.'
        : 'Clients need the passphrase. If you no longer have it, create a new link.'
      : 'Create a new link with a passphrase to share this transfer with clients.'
    : 'This link opens on this Mac. Set a client review address to share it with another device.';
  share.hidden = false;
}
$('#copy-link').addEventListener('click', async () => {
  const field = $('#share-link');
  if (await copyText(field.value)) $('#copy-link').textContent = 'Copied';
  else { field.select(); $('#copy-link').textContent = 'Select and copy'; }
});
$('#copy-passphrase').addEventListener('click', async () => {
  const field = $('#share-passphrase');
  if (await copyText(field.value)) $('#copy-passphrase').textContent = 'Copied';
  else { field.select(); $('#copy-passphrase').textContent = 'Select and copy'; }
});
function uploadFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('X-Cutroom-Write', '1');
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let message;
      try { message = JSON.parse(xhr.responseText).error; } catch {}
      reject(new Error(message || 'Upload failed. Press Create review link to retry.'));
    };
    xhr.onerror = () => reject(new Error('Upload interrupted. Press Create review link to retry.'));
    xhr.send(file);
  });
}
function setBusy(value) {
  busy = value;
  for (const control of form.querySelectorAll('input, textarea, select, button')) {
    if (!share.contains(control)) control.disabled = value;
  }
  submit.querySelector('span').textContent = value ? 'Uploading files…' : 'Create review link';
}
function progressAt(percent, label) {
  $('#progress-bar').value = percent;
  $('#progress-percent').textContent = Math.floor(percent) + '%';
  $('#progress-label').textContent = label;
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  formError('');
  if (!files.length) return formError('Add at least one file to start.');
  const rate = $('#rate').value;
  const startFrame = parseTimecode($('#start').value.trim(), rate);
  if (startFrame === null) {
    $('#start').focus();
    return formError('Use HH:MM:SS:FF with a frame number that fits the selected rate.');
  }
  const title = $('#title').value.trim();
  if (!title) return formError('Enter a transfer name.');
  const input = { title, message: $('#message').value, rate, startFrame, lifetime: Number($('#lifetime').value),
    files: files.map(({ name, size }) => ({ name, size })) };
  const signature = JSON.stringify(input);
  let published;
  setBusy(true);
  progress.hidden = false;
  share.hidden = true;
  progressAt(0, 'Preparing upload');
  try {
    if (!draft || draft.signature !== signature) {
      draft = { signature, transfer: await api('/api/transfers', 'POST', input) };
    }
    const transfer = draft.transfer;
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let completed = 0;
    const endpoint = '/api/transfers/' + transfer.id;
    for (const [index, file] of files.entries()) {
      const asset = transfer.files[index];
      const label = 'Uploading ' + (index + 1) + ' of ' + files.length + ' · ' + file.name;
      if (!asset.ready) {
        await uploadFile(endpoint + '/files/' + asset.id, file, (loaded) => {
          progressAt(total ? Math.min(99, (completed + loaded) * 100 / total) : 0, label);
        });
        asset.ready = true;
      }
      completed += file.size;
    }
    progressAt(100, 'Creating link');
    published = await api(endpoint + '/publish', 'POST');
    showShare(published);
    draft = null;
    files = [];
    form.reset();
    renderFiles();
    progress.hidden = true;
  } catch (cause) {
    progress.hidden = true;
    formError(cause.message);
  } finally {
    setBusy(false);
    await loadTransfers();
    if (published) share.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
});
function ask(title, message, action) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-action').textContent = action;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}
async function changeTransfer(transfer, action) {
  if (actionBusy) return;
  actionBusy = true;
  const actions = {
    revoke: ['Revoke this link?', 'The current link will stop opening. The files and feedback will stay on this Mac.', 'Revoke link'],
    renew: ['Create a new link?', 'This replaces the previous link and passphrase and restarts expiry. Existing feedback stays with the files.', 'Create new link'],
    delete: ['Delete this transfer?', 'This permanently removes its files and feedback from Cutroom.', 'Delete transfer'],
  };
  try {
    if (!await ask(...actions[action])) return;
    const endpoint = '/api/transfers/' + transfer.id;
    const result = action === 'delete' ? await api(endpoint, 'DELETE') : await api(endpoint + '/' + action, 'POST');
    if (action === 'delete' && draft?.transfer.id === transfer.id) draft = null;
    passphrases.delete(transfer.id);
    if (sharing === transfer.id) {
      share.hidden = true;
      $('#share-passphrase').value = '';
    }
    if (action === 'renew') showShare(result);
    formError('');
    await loadTransfers();
  } catch (cause) {
    formError(cause.message);
  } finally { actionBusy = false; }
}
function renderTransfers() {
  $('#transfer-count').textContent = transfers.length ? String(transfers.length) : '';
  transferList.replaceChildren();
  if (!transfers.length) {
    const empty = el('div', 'history-empty');
    const tile = el('div', 'tile muted');
    tile.append(icon('file'));
    const copy = el('div');
    copy.append(el('strong', '', 'No transfers yet'), el('p', '', 'Your review links will appear here.'));
    empty.append(tile, copy);
    transferList.append(empty);
    return;
  }
  for (const transfer of transfers) {
    const row = el('div', 'transfer-row');
    const tile = el('div', 'tile muted');
    tile.append(icon('file'));
    const info = el('div', 'file-label');
    const size = sizeLabel(transfer.files.reduce((sum, file) => sum + file.size, 0));
    const count = transfer.files.length + (transfer.files.length === 1 ? ' file' : ' files');
    info.append(el('strong', '', transfer.title), el('small', '', [count, size, new Date(transfer.created).toLocaleDateString()].join(' · ')));
    const status = el('span', 'status ' + transfer.status, transfer.status);
    const controls = el('div', 'row-controls');
    if (transfer.status !== 'draft') {
      const open = el('a', 'icon-button');
      open.href = '/editor-review/' + transfer.id;
      open.target = '_blank';
      open.rel = 'noopener';
      open.title = 'Open review';
      open.setAttribute('aria-label', 'Open review for ' + transfer.title);
      open.append(icon('external'));
      controls.append(open);
    }
    if (transfer.status === 'live') {
      const link = buttonWithIcon('Show review link', 'link');
      link.onclick = () => { showShare(transfer); share.scrollIntoView({ behavior: 'smooth' }); };
      const revoke = buttonWithIcon('Revoke link', 'lock');
      revoke.onclick = () => changeTransfer(transfer, 'revoke');
      const renew = buttonWithIcon('Create a new link and passphrase', 'arrow');
      renew.onclick = () => changeTransfer(transfer, 'renew');
      controls.append(link, renew, revoke);
    } else if (transfer.status !== 'draft') {
      const renew = buttonWithIcon('Create a new link', 'link');
      renew.onclick = () => changeTransfer(transfer, 'renew');
      controls.append(renew);
    }
    const remove = buttonWithIcon('Delete transfer', 'trash');
    remove.onclick = () => changeTransfer(transfer, 'delete');
    controls.append(remove);
    row.append(tile, info, status, controls);
    transferList.append(row);
  }
}
async function loadTransfers() {
  try {
    const result = await api('/api/transfers');
    transfers = result.transfers;
    reviewOrigin = result.reviewOrigin;
    $('#network-label').lastChild.textContent = reviewOrigin ? ' Client review address configured' : ' Localhost links';
    renderTransfers();
  } catch (cause) {
    transferList.replaceChildren(el('p', 'empty error-text', cause.message));
  }
}
loadTransfers();
