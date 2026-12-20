import { $, el, icon, iconFor, api, sizeLabel, timecode, elapsedTime, playbackRate } from './ui.js';

const [, view, reviewId] = location.pathname.split('/');
const editorView = view === 'editor-review';
const reviewPasswordLabel = document.documentElement.dataset.reviewPassword === 'digits' ? 'password' : 'passphrase';
const hostedReview = reviewPasswordLabel === 'password' && !editorView;
const endpoint = '/api/' + (editorView ? 'editor-review' : 'review') + '/' + reviewId;
const stage = $('#stage');
const wrap = $('#media-wrap');
const canvas = $('#drawing');
const video = $('#video');
const image = $('#image');
const scrubber = $('#scrubber');
const ctx = canvas.getContext('2d');
const drawButton = $('#draw');
const tools = $('#drawing-tools');
const comment = $('#comment');
const author = $('#author');
const post = $('#post');
const notesList = $('#notes');
const placeholder = $('#media-placeholder');
const reportButton = $('#review-report');
const drafts = new Map();
let transfer;
let asset;
let notes = [];
let selectedNote = null;
let drawing = false;
let activeStroke = null;
let color = '#fbbf74';
let ready = false;
let canvasHasStrokes = false;
let posting = false;
let previewFrame = null;
let queuedScrubFrame = null;
let scrubTimer = 0;
let mediaController = null;
let loadRevision = 0;
let timer;
const keysStorage = 'cutroom-comment-keys-' + reviewId;
let editKeys = {};
let ownerKey = '';
if (hostedReview) {
  try {
    editKeys = JSON.parse(localStorage.getItem(keysStorage) || '{}');
    ownerKey = (JSON.parse(localStorage.getItem('cutroom-uploads') || '[]').find((row) => row.id === reviewId) || {}).manageKey || '';
  } catch {}
}
function rememberEditKey(id, key) {
  editKeys[id] = key;
  try { localStorage.setItem(keysStorage, JSON.stringify(editKeys)); } catch {}
}
function noteCredentials(note) {
  return ownerKey ? { 'X-Cutroom-Manage': ownerKey } : { 'X-Cutroom-Edit': editKeys[note.id] };
}
async function changeNote(note, method, action, value) {
  if (posting) return;
  posting = true;
  loadRevision++;
  try {
    await api(assetURL() + '/notes/' + note.id + (action ? '/' + action : ''), method, value, noteCredentials(note));
    if (method === 'DELETE') {
      delete editKeys[note.id];
      try { localStorage.setItem(keysStorage, JSON.stringify(editKeys)); } catch {}
      if (selectedNote?.id === note.id) selectedNote = null;
    }
  } catch (error) {
    showError(error.message);
  } finally {
    posting = false;
    loadNotes();
  }
}
const timed = () => asset && ['video', 'audio'].includes(asset.kind);
const visual = () => asset && ['video', 'image'].includes(asset.kind);
const draft = () => drafts.get(asset.id);
const elapsed = () => asset?.timing?.mode === 'elapsed';
const fps = () => elapsed() ? 1000 : asset?.timing?.rate ?? playbackRate(transfer.rate);
const frameAt = (seconds) => elapsed() ? Math.ceil(seconds * 1000 - 0.00001) : Math.floor(seconds * fps() + 0.00001);
const lastFrame = () => Math.max(0, (asset?.timing?.frames ?? Math.ceil(video.duration * fps() - 0.00001)) - 1);
const currentFrame = () => ready && timed() ? Math.min(lastFrame(), Math.max(0, frameAt(video.currentTime))) : 0;
const displayTime = (frame) => elapsed() ? elapsedTime(frame) : timecode((asset?.timing?.startFrame ?? transfer.startFrame) + frame, fps(), asset?.timing?.dropFrame);
const seekTime = (frame, duration) => Math.min(Math.max(0, duration - 0.00001), (frame + (elapsed() ? 0 : 0.5)) / fps());
const assetURL = (item = asset) => endpoint + '/files/' + item.id;
function showError(message) {
  $('#comment-error').textContent = message;
  $('#comment-error').hidden = !message;
}
function unavailable(message, locked = false) {
  clearInterval(timer);
  if (asset) {
    draft().text = comment.value;
    setDrawing(false);
  }
  $('#review').hidden = true;
  video.pause();
  video.removeAttribute('src');
  video.load();
  image.removeAttribute('src');
  const status = $('#review-status');
  status.hidden = false;
  status.querySelector('h1').textContent = locked ? 'Unlock review' : 'Review unavailable';
  status.querySelector('p').textContent = message;
  $('#unlock-form').hidden = !locked;
}
function showPlaceholder(glyph, title, message = '') {
  const tile = placeholder.querySelector('.tile');
  tile.replaceChildren(icon(glyph));
  placeholder.querySelector('strong').textContent = title;
  placeholder.querySelector('p').textContent = message;
  placeholder.hidden = false;
  wrap.hidden = true;
}
function renderFileList() {
  const list = $('#asset-list');
  list.replaceChildren();
  for (const item of transfer.files) {
    const row = el('div', 'asset-row' + (asset.id === item.id ? ' current' : ''));
    const choose = el('button', 'asset-select');
    choose.type = 'button';
    choose.setAttribute('aria-pressed', String(asset.id === item.id));
    const glyph = el('span', 'tile muted');
    glyph.append(icon(iconFor[item.kind]));
    const meta = el('span', 'file-label');
    meta.append(el('strong', '', item.name), el('small', '', sizeLabel(item.size)));
    choose.append(glyph, meta);
    choose.onclick = () => selectFile(item);
    const download = el('a', 'icon-button');
    download.href = assetURL(item) + '/download';
    download.title = 'Download ' + item.name;
    download.setAttribute('aria-label', download.title);
    download.append(icon('download'));
    row.append(choose, download);
    list.append(row);
  }
}
function resizeCanvas() {
  if (!ready || !visual()) return;
  const width = asset.kind === 'video' ? video.videoWidth : image.naturalWidth;
  const height = asset.kind === 'video' ? video.videoHeight : image.naturalHeight;
  if (!width || !height) return;
  const scale = Math.min(stage.clientWidth / width, stage.clientHeight / height);
  const shownWidth = Math.max(1, Math.floor(width * scale));
  const shownHeight = Math.max(1, Math.floor(height * scale));
  wrap.style.width = shownWidth + 'px';
  wrap.style.height = shownHeight + 'px';
  const density = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(shownWidth * density);
  canvas.height = Math.round(shownHeight * density);
  canvasHasStrokes = false;
  paint();
}
new ResizeObserver(resizeCanvas).observe(stage);
function paint() {
  if (!ready || !visual()) return;
  const current = draft();
  let strokes = current.strokes;
  if (timed() && current.frame !== null && Math.abs(currentFrame() - current.frame) > 0) strokes = [];
  if (selectedNote && !drawing && (!timed() || Math.abs(currentFrame() - selectedNote.frame) <= 0)) {
    strokes = selectedNote.drawing;
  }
  if (!strokes.length && !canvasHasStrokes) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  paintStrokes(ctx, strokes);
  canvasHasStrokes = Boolean(strokes.length);
}
function paintStrokes(ctx, strokes) {
  const { canvas } = ctx;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.lineWidth = Math.max(2, Math.min(canvas.width, canvas.height) * 0.006);
  for (const stroke of strokes) {
    const [first, ...rest] = stroke.points;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.beginPath();
    if (!rest.length) {
      ctx.arc(first[0] * canvas.width, first[1] * canvas.height, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.moveTo(first[0] * canvas.width, first[1] * canvas.height);
    for (const [x, y] of rest) ctx.lineTo(x * canvas.width, y * canvas.height);
    ctx.stroke();
  }
}
function renderMarkers() {
  const markers = $('#timeline-markers');
  markers.replaceChildren();
  if (!timed() || !ready) return;
  const span = lastFrame();
  for (const note of notes) {
    if (note.frame === null || note.frame > span) continue;
    const marker = el('button', 'timeline-marker' + (selectedNote?.id === note.id ? ' selected-marker' : ''));
    marker.type = 'button';
    marker.style.left = (span ? note.frame / span * 100 : 0) + '%';
    marker.title = displayTime(note.frame) + ' · ' + note.author;
    marker.setAttribute('aria-label', marker.title);
    marker.onclick = () => openNote(note);
    markers.append(marker);
  }
}
function highlightSelectedNote(scroll = false) {
  for (const entry of notesList.querySelectorAll('.note')) {
    const selected = entry.dataset.noteId === selectedNote?.id;
    entry.classList.toggle('selected-note', selected);
    if (selected) entry.setAttribute('aria-current', 'true');
    else entry.removeAttribute('aria-current');
    if (selected && scroll) {
      const top = notesList.scrollTop + entry.getBoundingClientRect().top - notesList.getBoundingClientRect().top;
      if (top < notesList.scrollTop || top + entry.offsetHeight > notesList.scrollTop + notesList.clientHeight) {
        notesList.scrollTop = Math.max(0, top - 12);
      }
    }
  }
}
function syncTime(repaint = true) {
  if (!asset) return;
  const frame = previewFrame ?? currentFrame();
  if (timed() && ready) {
    const formatted = displayTime(frame);
    $('#timecode').textContent = formatted;
    $('#comment-time').textContent = displayTime(draft().frame ?? frame);
    $('#comment-time').hidden = false;
    scrubber.value = frame;
    scrubber.setAttribute('aria-valuetext', formatted);
    scrubber.style.setProperty('--played', (ready && lastFrame() ? frame / lastFrame() * 100 : 0) + '%');
  } else $('#comment-time').hidden = true;
  $('#drawing-attached').hidden = !draft().strokes.length;
  $('#undo').disabled = !draft().strokes.length;
  $('#clear-drawing').disabled = !draft().strokes.length;
  if (repaint) paint();
}
function setDrawing(value) {
  if (value && (!visual() || !ready || posting)) return;
  if (value) {
    const current = draft();
    video.pause();
    selectedNote = null;
    highlightSelectedNote();
    if (timed()) {
      current.frame ??= previewFrame ?? currentFrame();
      if (current.frame !== currentFrame()) seekFrame(current.frame, true);
    }
    renderMarkers();
  }
  drawing = value;
  activeStroke = null;
  canvas.classList.toggle('annotating', value);
  drawButton.setAttribute('aria-pressed', String(value));
  tools.hidden = !value;
  syncTime();
}
function seekFrame(frame, preserveNote = false) {
  if (!timed() || !ready) return;
  queuedScrubFrame = null;
  if (scrubTimer) clearTimeout(scrubTimer);
  scrubTimer = 0;
  const target = Math.max(0, Math.min(lastFrame(), frame));
  if (!preserveNote) {
    selectedNote = null;
    renderMarkers();
    highlightSelectedNote();
  }
  previewFrame = target;
  // Seek just inside the target frame to avoid landing on the previous frame at a rounded boundary.
  video.currentTime = seekTime(target, video.duration);
  syncTime();
}
function openNote(note) {
  setDrawing(false);
  selectedNote = note;
  if (note.frame !== null) {
    video.pause();
    seekFrame(note.frame, true);
  }
  renderMarkers();
  highlightSelectedNote(true);
  syncTime();
}
function markReady() {
  ready = true;
  if (visual()) {
    placeholder.hidden = true;
    wrap.hidden = false;
    resizeCanvas();
  } else showPlaceholder('audio', asset.name);
  if (timed()) scrubber.max = lastFrame();
  $('#timeline').hidden = !timed();
  $('#transport-controls').hidden = !timed();
  $('#rate-label').hidden = !timed();
  drawButton.hidden = !visual();
  $('#fullscreen').hidden = !visual() || !document.fullscreenEnabled;
  renderMarkers();
  syncTime();
}
function selectFile(item) {
  if (posting || asset?.id === item.id) return;
  if (asset) {
    draft().text = comment.value;
    setDrawing(false);
  }
  mediaController?.abort();
  queuedScrubFrame = null;
  if (scrubTimer) clearTimeout(scrubTimer);
  scrubTimer = 0;
  mediaController = new AbortController();
  const { signal } = mediaController;
  ready = false;
  canvasHasStrokes = false;
  video.pause();
  video.removeAttribute('src');
  video.load();
  image.removeAttribute('src');
  asset = item;
  if (!drafts.has(item.id)) drafts.set(item.id, { text: '', frame: null, strokes: [] });
  comment.value = draft().text;
  comment.placeholder = timed() ? 'Leave feedback on this frame…' : 'Leave feedback on this file…';
  notes = [];
  selectedNote = null;
  previewFrame = null;
  loadRevision++;
  showError('');
  for (const selector of ['#timeline', '#transport-controls', '#rate-label', '#fullscreen', '#draw']) $(selector).hidden = true;
  $('#rate-label').textContent = elapsed() ? 'Elapsed time' : Number(fps().toFixed(3)) + ' fps';
  for (const selector of ['#prev', '#next']) {
    $(selector).title = elapsed() ? (selector === '#prev' ? 'Back 0.1 seconds' : 'Forward 0.1 seconds') : (selector === '#prev' ? 'Previous frame (←)' : 'Next frame (→)');
    $(selector).setAttribute('aria-label', $(selector).title);
  }
  $('#download').href = assetURL() + '/download';
  $('#download').title = 'Download ' + item.name;
  stage.classList.toggle('file-stage', !visual());
  video.hidden = item.kind !== 'video';
  image.hidden = item.kind !== 'image';
  image.alt = item.name;
  renderFileList();
  renderNotes(true);
  if (timed() || visual()) {
    showPlaceholder(iconFor[item.kind], 'Loading preview…');
    const element = item.kind === 'image' ? image : video;
    const event = item.kind === 'image' ? 'load' : 'loadedmetadata';
    element.addEventListener(event, () => {
      if (timed() && (!Number.isFinite(video.duration) || !video.duration)) return;
      markReady();
      if (draft().frame !== null && timed()) seekFrame(draft().frame);
    }, { signal, once: true });
    element.addEventListener('error', () => {
      ready = false;
      for (const selector of ['#timeline', '#transport-controls', '#rate-label', '#fullscreen', '#draw']) $(selector).hidden = true;
      setDrawing(false);
      showPlaceholder(iconFor[item.kind], 'Preview unavailable', 'Download the original or ask the editor for a browser-compatible copy.');
    }, { signal });
    element.src = assetURL() + '/preview';
  } else showPlaceholder('file', item.name, sizeLabel(item.size) + ' · Download the original to open it.');
  syncTime();
  loadNotes();
}
function renderNotes(loading = false, failure = '') {
  if (reportButton) reportButton.hidden = !notes.length;
  const wasAtEnd = notesList.scrollTop + notesList.clientHeight >= notesList.scrollHeight - 10;
  $('#note-count').textContent = String(notes.length);
  notesList.replaceChildren();
  if (!notes.length) {
    const empty = el('div', 'feedback-empty');
    const tile = el('div', 'tile muted');
    tile.append(icon('comment'));
    empty.append(tile, el('strong', '', failure || (loading ? 'Loading feedback…' : 'No feedback yet')));
    if (!failure && !loading) empty.append(el('p', '', timed() ? 'Add a note at any point in the timeline.' : 'Leave a note about this file.'));
    notesList.append(empty);
    return;
  }
  for (const note of notes) {
    const entry = el('article', 'note' + (selectedNote?.id === note.id ? ' selected-note' : ''));
    entry.dataset.noteId = note.id;
    if (selectedNote?.id === note.id) entry.setAttribute('aria-current', 'true');
    const avatar = el('span', 'avatar', Array.from(note.author)[0]?.toUpperCase() || '?');
    const details = el('div', 'note-details');
    const head = el('div', 'note-head');
    const date = new Date(note.created);
    const created = el('time', 'note-date', date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
    created.dateTime = date.toISOString();
    created.title = date.toLocaleString();
    head.append(el('strong', '', note.author), created);
    details.append(head);
    if (note.frame !== null || note.drawing.length) {
      const jump = el('button', 'timestamp note-jump');
      jump.type = 'button';
      jump.textContent = note.frame !== null ? displayTime(note.frame) : 'View drawing';
      if (note.drawing.length) jump.append(icon('pencil'));
      jump.onclick = () => openNote(note);
      details.append(jump);
    }
    if (note.body) details.append(el('p', 'note-text', note.body));
    if (note.updated) details.append(el('small', 'note-updated', 'Edited'));
    if (note.resolved) details.append(el('span', 'note-done', '✓ Done'));
    if (hostedReview && (ownerKey || editKeys[note.id])) {
      const actions = el('div', 'note-actions');
      const edit = el('button', 'note-action', 'Edit');
      edit.type = 'button';
      edit.onclick = () => {
        const field = el('textarea', 'note-edit');
        field.value = note.body;
        field.maxLength = 1500;
        field.rows = 3;
        const save = el('button', 'note-action', 'Save');
        save.type = 'button';
        save.onclick = async () => {
          await changeNote(note, 'POST', '', { body: field.value });
        };
        const cancel = el('button', 'note-action', 'Cancel');
        cancel.type = 'button';
        cancel.onclick = () => renderNotes();
        details.replaceChildren(head, field, actions);
        actions.replaceChildren(save, cancel);
        field.focus();
      };
      const remove = el('button', 'note-action danger-text', 'Delete');
      remove.type = 'button';
      remove.onclick = () => { if (confirm('Delete this comment and its drawing?')) void changeNote(note, 'DELETE'); };
      actions.append(edit, remove);
      if (ownerKey) {
        const done = el('button', 'note-action', note.resolved ? 'Reopen' : 'Mark done');
        done.type = 'button';
        done.onclick = () => void changeNote(note, 'POST', 'resolve', { resolved: !note.resolved });
        actions.append(done);
      }
      details.append(actions);
    }
    entry.append(avatar, details);
    notesList.append(entry);
  }
  if (wasAtEnd) notesList.scrollTop = notesList.scrollHeight;
}
async function loadNotes() {
  if (!asset || posting) return;
  const revision = ++loadRevision;
  try {
    const result = await api(assetURL() + '/notes');
    if (revision !== loadRevision) return;
    if (JSON.stringify(result) === JSON.stringify(notes)) return;
    notes = result;
    if (selectedNote) selectedNote = notes.find((note) => note.id === selectedNote.id) || null;
    renderNotes();
    renderMarkers();
  } catch (error) {
    if (revision !== loadRevision) return;
    if (error.status === 401) return unavailable('Enter the ' + reviewPasswordLabel + ' from the uploader.', true);
    if (error.status === 404) return unavailable(error.message);
    if (!notes.length) renderNotes(false, 'Feedback could not be loaded.');
  }
}
function togglePlayback() {
  if (!ready || !timed()) return;
  if (video.paused) {
    setDrawing(false);
    selectedNote = null;
    renderMarkers();
    highlightSelectedNote();
    video.play().catch(() => showError('Playback could not start. Try downloading the original.'));
  } else video.pause();
}
function step(direction) {
  if (!timed() || !ready) return;
  video.pause();
  setDrawing(false);
  seekFrame((previewFrame ?? currentFrame()) + direction * (elapsed() ? 100 : 1));
}
$('#play').onclick = togglePlayback;
$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
function flushScrub() {
  scrubTimer = 0;
  if (queuedScrubFrame === null || !ready || !timed() || video.seeking) return;
  const target = queuedScrubFrame;
  if (Math.abs(video.currentTime - seekTime(target, video.duration)) < 0.00001) {
    queuedScrubFrame = null;
    previewFrame = null;
    syncTime();
    return;
  }
  video.currentTime = seekTime(target, video.duration);
}
function scheduleScrub() {
  if (!scrubTimer) scrubTimer = setTimeout(flushScrub, 16);
}
let draggingScrubber = false;
scrubber.addEventListener('pointerdown', () => { draggingScrubber = true; });
window.addEventListener('pointerup', () => {
  if (draggingScrubber && queuedScrubFrame !== null) scheduleScrub();
  draggingScrubber = false;
});
window.addEventListener('pointercancel', () => {
  if (draggingScrubber && queuedScrubFrame !== null) scheduleScrub();
  draggingScrubber = false;
});
scrubber.addEventListener('input', () => {
  const target = Number(scrubber.value);
  if (drawing) setDrawing(false);
  if (selectedNote) { selectedNote = null; renderMarkers(); highlightSelectedNote(); }
  if (!video.paused) video.pause();
  if (queuedScrubFrame === null && canvasHasStrokes) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvasHasStrokes = false;
  }
  previewFrame = target;
  queuedScrubFrame = target;
  syncTime(false);
  if (!draggingScrubber) scheduleScrub();
});
scrubber.addEventListener('change', () => {
  draggingScrubber = false;
  if (queuedScrubFrame !== null) scheduleScrub();
});
video.addEventListener('seeked', () => {
  if (queuedScrubFrame !== null) {
    if (Math.abs(video.currentTime - seekTime(queuedScrubFrame, video.duration)) < 0.00001) {
      queuedScrubFrame = null;
      previewFrame = null;
      syncTime();
    } else scheduleScrub();
    return;
  }
  previewFrame = null;
  syncTime();
});
video.addEventListener('timeupdate', () => {
  if (!('requestVideoFrameCallback' in video) || asset?.kind !== 'video') syncTime(queuedScrubFrame === null);
});
for (const event of ['play', 'pause', 'ended']) video.addEventListener(event, () => {
  const isPlaying = !video.paused && !video.ended;
  $('#play').replaceChildren(icon(isPlaying ? 'pause' : 'play'));
  $('#play').setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
});
if ('requestVideoFrameCallback' in video) {
  const repaint = () => {
    if (ready && asset.kind === 'video' && !video.paused) syncTime();
    video.requestVideoFrameCallback(repaint);
  };
  video.requestVideoFrameCallback(repaint);
}
document.addEventListener('keydown', (event) => {
  if (!asset || event.altKey || event.metaKey || event.ctrlKey || event.isComposing || event.repeat) return;
  if ((event.key === ' ' || event.key === 'Enter') && !event.target.closest('textarea, select, button, a, [contenteditable="true"], input:not([type="range"])')) {
    event.preventDefault();
    togglePlayback();
    return;
  }
  if (event.target.closest('input, textarea, select, button, a, [contenteditable="true"]')) return;
  const actions = { ' ': togglePlayback, ArrowLeft: () => step(-1), ArrowRight: () => step(1), Escape: () => setDrawing(false) };
  const action = actions[event.key];
  if (action) { event.preventDefault(); action(); }
});
comment.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing || event.repeat) return;
  event.preventDefault();
  if (!posting) $('#comment-form').requestSubmit();
});
$('#fullscreen').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else $('#viewer').requestFullscreen().catch(() => {});
};
if (reportButton) reportButton.onclick = async () => {
  if (!asset || !notes.length || reportButton.disabled) return;
  const status = $('#report-status');
  const file = asset;
  const feedback = notes.map((note) => ({ ...note, label: note.frame === null ? 'File feedback' : displayTime(note.frame) }));
  const rate = fps();
  const offset = elapsed() ? 0 : 0.5;
  reportButton.disabled = true;
  status.hidden = false;
  status.textContent = 'Preparing PDF…';
  try {
    const { downloadReviewReport } = await import('./review-report.js');
    const missing = await downloadReviewReport({
      title: transfer.title, asset: file, url: assetURL(file) + '/preview', notes: feedback,
      seconds: (note, duration) => Math.min(Math.max(0, duration - 0.00001), (note.frame + offset) / rate),
      paintStrokes,
      progress: (index, total) => { status.textContent = `Preparing PDF · ${index} of ${total}`; },
    });
    status.textContent = missing ? `PDF downloaded. ${missing} ${missing === 1 ? 'screenshot was' : 'screenshots were'} unavailable.` : 'PDF downloaded.';
  } catch (error) {
    status.textContent = error.message || 'The PDF could not be generated.';
  } finally { reportButton.disabled = false; }
};
drawButton.onclick = () => setDrawing(!drawing);
$('#finish-drawing').onclick = () => setDrawing(false);
for (const swatch of tools.querySelectorAll('.swatch')) {
  swatch.onclick = () => {
    color = swatch.dataset.color;
    for (const item of tools.querySelectorAll('.swatch')) item.setAttribute('aria-pressed', String(item === swatch));
  };
}
$('#undo').onclick = () => {
  draft().strokes.pop();
  if (!draft().strokes.length) draft().frame = timed() ? currentFrame() : null;
  syncTime();
};
$('#clear-drawing').onclick = () => {
  draft().strokes = [];
  draft().frame = timed() ? currentFrame() : null;
  syncTime();
};
function addPoint(event) {
  const rect = canvas.getBoundingClientRect();
  const clamp = (value) => Number(Math.min(1, Math.max(0, value)).toFixed(5));
  const point = [clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)];
  const last = activeStroke.points.at(-1);
  if (!last || Math.hypot(point[0] - last[0], point[1] - last[1]) >= 0.001) activeStroke.points.push(point);
}
canvas.onpointerdown = (event) => {
  if (!drawing || event.button !== 0 || activeStroke) return;
  if (timed() && (video.seeking || draft().frame !== currentFrame())) return;
  if (draft().strokes.length >= 40 || draft().strokes.reduce((sum, stroke) => sum + stroke.points.length, 0) >= 6000) {
    return showError('This drawing is full. Post it or undo a stroke to continue.');
  }
  canvas.setPointerCapture(event.pointerId);
  activeStroke = { color, points: [] };
  draft().strokes.push(activeStroke);
  addPoint(event);
  syncTime();
};
canvas.onpointermove = (event) => {
  if (!activeStroke || !canvas.hasPointerCapture(event.pointerId)) return;
  if (draft().strokes.reduce((sum, stroke) => sum + stroke.points.length, 0) < 6000) addPoint(event);
  paint();
};
canvas.onlostpointercapture = () => { activeStroke = null; };
comment.addEventListener('focus', () => {
  if (timed()) video.pause();
});
$('#comment-form').onsubmit = async (event) => {
  event.preventDefault();
  if (posting) return;
  showError('');
  const current = draft();
  const name = author.value.trim();
  const text = comment.value.trim();
  if (!name || (!text && !current.strokes.length)) return showError('Enter your name and add feedback or a drawing.');
  if (timed()) video.pause();
  setDrawing(false);
  posting = true;
  loadRevision++;
  post.disabled = true;
  try {
    const saved = await api(assetURL() + '/notes', 'POST', {
      author: name, body: text, frame: timed() && ready ? current.frame ?? previewFrame ?? currentFrame() : null,
      drawing: current.strokes,
    });
    if (!transfer.reviewerEmail) try { sessionStorage.setItem('cutroom-author', name); } catch {}
    comment.value = '';
    current.text = '';
    current.frame = null;
    current.strokes = [];
    if (hostedReview && saved.editKey) rememberEditKey(saved.id, saved.editKey);
    const { editKey, ...visible } = saved;
    notes.push(visible);
    renderNotes();
    openNote(visible);
  } catch (error) {
    showError(error.message);
  } finally {
    posting = false;
    post.disabled = false;
    loadNotes();
  }
};

async function start() {
  try {
    transfer = await api(endpoint);
    $('#project-title').textContent = transfer.title;
    $('#review-title').textContent = transfer.title;
    document.title = transfer.title + ' · Cutroom';
    $('#client-message').textContent = transfer.message;
    $('#client-message').hidden = !transfer.message;
    $('#asset-count').textContent = transfer.files.length;
    $('#download-all').href = endpoint + '/download';
    $('#download-all').hidden = transfer.files.length < 2 || document.documentElement.dataset.reviewPassword === 'digits';
    $('#rate-label').textContent = transfer.rate + ' fps';
    if (transfer.expires && !editorView) {
      $('#review-expiry span').textContent = 'Expires ' + new Date(transfer.expires).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      $('#review-expiry').hidden = false;
    }
    author.readOnly = Boolean(transfer.reviewerEmail);
    if (transfer.reviewerEmail) author.value = transfer.reviewerEmail;
    else try { author.value = sessionStorage.getItem('cutroom-author') || ''; } catch {}
    $('#review-status').hidden = true;
    $('#review').hidden = false;
    asset = null;
    selectFile(transfer.files.find((file) => file.kind === 'video') || transfer.files[0]);
    timer = setInterval(loadNotes, 8000);
  } catch (error) {
    if (error.status === 401) unavailable('Enter the ' + reviewPasswordLabel + ' from the uploader.', true);
    else unavailable(error.message);
  }
}
$('#unlock-form').onsubmit = async (event) => {
  event.preventDefault();
  const field = $('#unlock-passphrase');
  const button = $('#unlock-button');
  const status = $('#unlock-error');
  button.disabled = true;
  status.hidden = true;
  try {
    await api(endpoint + '/unlock', 'POST', { passphrase: field.value.trim() });
    field.value = '';
    await start();
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
  } finally {
    button.disabled = false;
  }
};
start();
