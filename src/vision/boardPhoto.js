// A photo of the board from the camera's full-resolution picture, cropped to
// the board plus the space above it where pieces stand. The square classifier
// reads these, and the photos players share are these too (so what's saved is
// exactly what was judged).

import { boardToImage, uprightAt } from './geometry.js';

export const PHOTO_MAX_WIDTH = 720;
const round1 = (v) => Math.round(v * 10) / 10;

/**
 * corners: board corners in processing-frame pixels. Returns
 * { canvas, width, height, cornersInPhoto, at } or null.
 */
export function captureBoard(source, corners, { maxWidth = PHOTO_MAX_WIDTH } = {}) {
  if (!source || !corners) return null;
  const img = source.kind === 'camera' ? source.video : source.canvas;
  const fullW = source.kind === 'camera' ? source.video.videoWidth : source.canvas.width;
  const fullH = source.kind === 'camera' ? source.video.videoHeight : source.canvas.height;
  if (!fullW || !source.width) return null;
  const k = fullW / source.width; // processing frame -> full picture
  const H = boardToImage(corners);
  let lift = 0;
  for (const [u, v] of [[0.5, 0.5], [7.5, 0.5], [7.5, 7.5], [0.5, 7.5]]) lift = Math.max(lift, uprightAt(H, u, v).up * 1.9);
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const pad = 0.04 * (Math.max(...xs) - Math.min(...xs));
  const x0 = Math.max(0, (Math.min(...xs) - pad) * k);
  const y0 = Math.max(0, (Math.min(...ys) - lift - pad) * k);
  const x1 = Math.min(fullW, (Math.max(...xs) + pad) * k);
  const y1 = Math.min(fullH, (Math.max(...ys) + pad) * k);
  const scale = Math.min(1, maxWidth / (x1 - x0));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round((x1 - x0) * scale));
  canvas.height = Math.max(1, Math.round((y1 - y0) * scale));
  canvas.getContext('2d').drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, canvas.width, canvas.height);
  const cornersInPhoto = corners.map(([x, y]) => [round1((x * k - x0) * scale), round1((y * k - y0) * scale)]);
  return { canvas, width: canvas.width, height: canvas.height, cornersInPhoto, at: Date.now() };
}

/** The photo as a JPEG (made once, then reused). */
export function photoBlob(photo, quality = 0.8) {
  if (!photo) return Promise.resolve(null);
  photo.blob ||= new Promise((resolve) => photo.canvas.toBlob(resolve, 'image/jpeg', quality));
  return photo.blob;
}
