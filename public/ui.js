export const $ = (selector) => document.querySelector(selector);
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '/mark.svg#' + name);
  svg.append(use);
  return svg;
}
export async function api(url, method = 'GET', value, credentials) {
  const options = { method };
  if (method !== 'GET') options.headers = { 'X-Cutroom-Write': '1' };
  if (credentials) options.headers = { ...options.headers, ...credentials };
  if (value !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(value);
  }
  const response = await fetch(url, options);
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const error = new Error(result.error || 'The request failed. Please try again.');
    error.status = response.status;
    throw error;
  }
  return response.json();
}
export const iconFor = { video: 'film', audio: 'audio', image: 'image', file: 'file' };
export function sizeLabel(size) {
  if (size < 1024) return size + ' B';
  const unit = Math.min(4, Math.floor(Math.log(size) / Math.log(1024)));
  return (size / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
}
export const nominalRate = (rate) => Math.round(Number(rate));
export const playbackRate = (rate) => ({ '23.976': 24000 / 1001, '29.97': 30000 / 1001, '59.94': 60000 / 1001 })[rate] || Number(rate);
export function timecode(frame, rate, dropFrame = false) {
  const nominal = nominalRate(rate);
  const dropped = dropFrame ? nominal / 15 : 0;
  const tenMinutes = nominal * 600 - dropped * 9;
  const minute = nominal * 60 - dropped;
  const day = tenMinutes * 144;
  let value = ((Math.floor(frame) % day) + day) % day;
  if (dropped) value += dropped * (9 * Math.floor(value / tenMinutes) + Math.max(0, Math.floor((value % tenMinutes - dropped) / minute)));
  const parts = [Math.floor(value / (nominal * 3600)), Math.floor(value / (nominal * 60)) % 60,
    Math.floor(value / nominal) % 60, value % nominal].map((part) => String(part).padStart(2, '0'));
  return parts.slice(0, 3).join(':') + (dropFrame ? ';' : ':') + parts[3];
}
export function elapsedTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':') +
    '.' + String(Math.floor(milliseconds) % 1000).padStart(3, '0');
}
export function parseTimecode(value, rate) {
  if (!/^\d{2}:\d{2}:\d{2}:\d{2}$/.test(value)) return null;
  const [hours, minutes, seconds, frames] = value.split(':').map(Number);
  const nominal = nominalRate(rate);
  if (hours > 23 || minutes > 59 || seconds > 59 || frames >= nominal) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * nominal + frames;
}
export async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  const field = el('textarea', 'copy-fallback');
  field.value = text;
  document.body.append(field);
  field.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch {}
  field.remove();
  return copied;
}
export function buttonWithIcon(label, glyph, className = 'icon-button') {
  const button = el('button', className);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(glyph));
  return button;
}
