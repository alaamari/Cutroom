function waitForMedia(element, event, action) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => finish(new Error('The frame took too long to load.')), 15_000);
    function finish(error) {
      clearTimeout(timer);
      controller.abort();
      if (error) reject(error);
      else resolve();
    }
    element.addEventListener(event, () => finish(), { once: true, signal });
    element.addEventListener('error', () => finish(new Error('The browser could not decode the original.')), { once: true, signal });
    try { action(); } catch (error) { finish(error); }
  });
}

function wrap(ctx, text, width) {
  return String(text).split(/\r?\n/).flatMap((paragraph) => {
    const lines = [];
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      if (line && ctx.measureText(line + ' ' + word).width > width) {
        lines.push(line);
        line = '';
      }
      if (line) line += ' ';
      if (ctx.measureText(word).width <= width) line += word;
      else for (const character of word) {
        if (ctx.measureText(line + character).width > width) {
          lines.push(line);
          line = '';
        }
        line += character;
      }
    }
    return [...lines, line];
  });
}

// Each PDF page contains a JPEG rendered locally with the browser's Unicode fonts.
export function imagePagesToPdf(images) {
  const encoder = new TextEncoder();
  const chunks = [];
  const offsets = [0];
  let length = 0;
  function append(value) {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    chunks.push(bytes);
    length += bytes.byteLength;
  }
  function object(number, body, stream) {
    offsets[number] = length;
    append(`${number} 0 obj\n${body}`);
    if (stream) { append('\nstream\n'); append(stream); append('\nendstream'); }
    append('\nendobj\n');
  }
  append('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${images.length} /Kids [${images.map((_, index) => `${3 + 3 * index} 0 R`).join(' ')}] >>`);
  for (const [index, image] of images.entries()) {
    const page = 3 + 3 * index;
    object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /PageImage ${page + 1} 0 R >> >> /Contents ${page + 2} 0 R >>`);
    object(page + 1, `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.bytes.length} >>`, image.bytes);
    const instructions = 'q 595 0 0 842 0 0 cm /PageImage Do Q';
    object(page + 2, `<< /Length ${instructions.length} >>`, instructions);
  }
  const xref = length;
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) append(String(offset).padStart(10, '0') + ' 00000 n \n');
  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: 'application/pdf' });
}

export async function downloadReviewReport({ title, asset, url, notes, seconds, paintStrokes, progress }) {
  const canvas = document.createElement('canvas');
  canvas.width = 1190;
  canvas.height = 1684;
  const ctx = canvas.getContext('2d');
  const snapshot = document.createElement('canvas');
  const video = asset.kind === 'video' ? document.createElement('video') : null;
  const image = asset.kind === 'image' ? new Image() : null;
  const pages = [];
  const margin = 78;
  const width = canvas.width - 2 * margin;
  let missing = 0;
  let mediaError;
  try {
    if (video) {
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      await waitForMedia(video, 'loadeddata', () => { video.src = url; });
    } else if (image) await waitForMedia(image, 'load', () => { image.src = url; });
  } catch (error) { mediaError = error; }

  async function capture(note) {
    if (video && note.frame === null) return false;
    const media = video || image;
    if (!media) return false;
    if (mediaError) throw mediaError;
    if (video) {
      const target = seconds(note, video.duration);
      if (!Number.isFinite(target) || target < 0 || target >= video.duration) throw new Error('Frame is outside the video.');
      if (Math.abs(video.currentTime - target) > 0.00001) {
        await waitForMedia(video, 'seeked', () => { video.currentTime = target; });
      }
      if (video.readyState < 2) throw new Error('Frame could not be decoded.');
    }
    const sourceWidth = video ? video.videoWidth : image.naturalWidth;
    const sourceHeight = video ? video.videoHeight : image.naturalHeight;
    const scale = Math.min(1, width / sourceWidth, 680 / sourceHeight);
    snapshot.width = Math.max(1, Math.round(sourceWidth * scale));
    snapshot.height = Math.max(1, Math.round(sourceHeight * scale));
    const drawing = snapshot.getContext('2d');
    drawing.drawImage(media, 0, 0, snapshot.width, snapshot.height);
    paintStrokes(drawing, note.drawing);
    // Fail the frame individually if the original is served without canvas access.
    drawing.getImageData(0, 0, 1, 1);
    return true;
  }

  async function page(note, index, captured, failed, lines, continuation) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#171521';
    ctx.font = 'bold 46px system-ui';
    ctx.fillText('Cutroom feedback report', margin, 113);
    ctx.font = '26px system-ui';
    ctx.fillText(title, margin, 161, width);
    ctx.fillStyle = '#534d63';
    ctx.fillText(asset.name, margin, 201, width);
    ctx.fillRect(margin, 230, width, 2);
    ctx.fillStyle = '#302167';
    ctx.font = 'bold 32px system-ui';
    ctx.fillText(note.label + (continuation ? ' (continued)' : ''), margin, 285, width);
    ctx.fillStyle = '#534d63';
    ctx.font = '25px system-ui';
    ctx.fillText(`${note.author}  ·  ${new Date(note.created).toLocaleString()}`, margin, 330, width);
    let y = 382;
    if (captured) {
      ctx.drawImage(snapshot, margin, y);
      y += snapshot.height + 55;
    } else if (failed) {
      ctx.fillText('Screenshot unavailable for this frame.', margin, y, width);
      y += 48;
    }
    ctx.fillStyle = '#171521';
    ctx.font = '28px system-ui';
    const available = Math.floor((canvas.height - 110 - y) / 40) + 1;
    for (const line of lines.splice(0, available)) {
      ctx.fillText(line, margin, y);
      y += 40;
    }
    ctx.fillStyle = '#534d63';
    ctx.font = '22px system-ui';
    ctx.fillText(`Feedback ${index + 1} of ${notes.length}  ·  Page ${pages.length + 1}`, margin, canvas.height - 55);
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (!jpeg) throw new Error('The PDF page could not be generated.');
    pages.push({ bytes: new Uint8Array(await jpeg.arrayBuffer()), width: canvas.width, height: canvas.height });
  }

  try {
    for (const [index, note] of notes.entries()) {
      progress(index + 1, notes.length);
      let captured = false;
      let failed = false;
      try { captured = await capture(note); }
      catch { failed = true; missing++; }
      ctx.font = '28px system-ui';
      const lines = wrap(ctx, note.body || (note.drawing.length ? 'Drawing annotation' : ''), width);
      await page(note, index, captured, failed, lines, false);
      while (lines.length) await page(note, index, false, false, lines, true);
    }
    const download = URL.createObjectURL(imagePagesToPdf(pages));
    const link = document.createElement('a');
    link.href = download;
    link.download = asset.name.replace(/\.[^.]+$/, '').slice(0, 120) + '-feedback.pdf';
    link.click();
    setTimeout(() => URL.revokeObjectURL(download), 30_000);
    return missing;
  } finally {
    if (video) { video.removeAttribute('src'); video.load(); }
    if (image) image.removeAttribute('src');
  }
}
