const elapsed = { mode: 'elapsed' };
const metadataLimit = 8 * 1024 * 1024;

const fourCC = (view, offset) => String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset, 4));
function box(view, offset, end) {
  const length = view.getUint32(offset);
  const header = length === 1 ? 16 : 8;
  const size = length === 1 ? Number(view.getBigUint64(offset + 8)) : length || end - offset;
  if (!Number.isSafeInteger(size) || size < header || offset + size > end) throw new Error('Invalid video metadata box');
  return { type: fourCC(view, offset + 4), start: offset + header, end: offset + size };
}
function* children(view, parent) {
  for (let offset = parent.start; offset + 8 <= parent.end;) {
    const child = box(view, offset, parent.end);
    yield child;
    offset = child.end;
  }
}
function child(view, parent, name) {
  return parent && Array.from(children(view, parent)).find((item) => item.type === name);
}
function table(view, track) {
  const media = child(view, track, 'mdia');
  return child(view, child(view, media, 'minf'), 'stbl');
}

async function quickTime(file) {
  let view;
  for (let offset = 0, count = 0; offset + 8 <= file.size && count < 2000; count++) {
    const header = new DataView(await file.slice(offset, offset + 16).arrayBuffer());
    const item = box(header, 0, file.size - offset);
    if (item.type === 'moov') {
      if (item.end - item.start > metadataLimit) return elapsed;
      view = new DataView(await file.slice(offset + item.start, offset + item.end).arrayBuffer());
      break;
    }
    offset += item.end;
  }
  if (!view) return elapsed;
  const tracks = Array.from(children(view, { start: 0, end: view.byteLength })).filter(({ type }) => type === 'trak');
  const handler = (track) => {
    const item = child(view, child(view, track, 'mdia'), 'hdlr');
    return item && fourCC(view, item.start + 8);
  };
  const video = tracks.find((track) => handler(track) === 'vide');
  if (!video) return elapsed;
  const header = child(view, child(view, video, 'mdia'), 'mdhd');
  const timing = child(view, table(view, video), 'stts');
  if (!header || !timing || timing.end - timing.start < 16) return elapsed;
  const timescale = view.getUint32(header.start + (view.getUint8(header.start) === 1 ? 20 : 12));
  const entries = view.getUint32(timing.start + 4);
  if (!entries || entries > (timing.end - timing.start - 8) / 8) return elapsed;
  const delta = view.getUint32(timing.start + 12);
  let frames = 0;
  for (let i = 0; i < entries; i++) {
    const offset = timing.start + 8 + i * 8;
    if (view.getUint32(offset + 4) !== delta) return elapsed;
    frames += view.getUint32(offset);
  }
  const rate = timescale / delta;
  if (!frames || !Number.isFinite(rate) || rate < 1 || rate > 240) return elapsed;
  const result = { mode: 'frames', rate, frames, startFrame: 0, dropFrame: false };
  const timecodeRef = child(view, child(view, video, 'tref'), 'tmcd');
  const timecodeTrack = tracks.find((track) => {
    if (handler(track) !== 'tmcd') return false;
    if (!timecodeRef) return true;
    const trackHeader = child(view, track, 'tkhd');
    return trackHeader && view.getUint32(trackHeader.start + (view.getUint8(trackHeader.start) === 1 ? 20 : 12)) === view.getUint32(timecodeRef.start);
  });
  if (!timecodeTrack) return result;
  const timecodeTable = table(view, timecodeTrack);
  const sampleDescription = child(view, timecodeTable, 'stsd');
  const offsetTable = child(view, timecodeTable, 'stco') ?? child(view, timecodeTable, 'co64');
  if (!sampleDescription || !offsetTable || view.getUint32(offsetTable.start + 4) < 1) return result;
  const sample = box(view, sampleDescription.start + 8, sampleDescription.end);
  if (sample.type !== 'tmcd' || sample.end - sample.start < 25 || view.getUint8(sample.start + 24) !== Math.round(rate)) return result;
  const flags = view.getUint32(sample.start + 12);
  const drop = Boolean(flags & 1);
  if (flags & 8 || (drop && Math.abs(rate - Math.round(rate) * 1000 / 1001) > 0.002)) return result;
  const offset = offsetTable.type === 'co64' ? Number(view.getBigUint64(offsetTable.start + 8)) : view.getUint32(offsetTable.start + 8);
  if (offset < 0 || offset + 4 > file.size) return result;
  const frame = new DataView(await file.slice(offset, offset + 4).arrayBuffer()).getInt32(0);
  return { ...result, startFrame: frame, dropFrame: drop };
}

export async function videoMetadata(file) {
  if (!/\.(mp4|m4v|mov|webm)$/i.test(file.name)) return undefined;
  if (/\.webm$/i.test(file.name)) return elapsed;
  try { return await quickTime(file); }
  catch { return elapsed; }
}
