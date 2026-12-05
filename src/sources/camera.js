// The phone's camera as a frame source, with a choice of camera/lens.
//
// iPhones list each rear lens as its own camera ("Back Camera", "Back Ultra
// Wide Camera", "Back Telephoto Camera") plus combined ones ("Back Dual Wide
// Camera", "Back Triple Camera") that switch lenses by themselves, for
// example when focusing close up. A lens switch mid-game shifts the whole
// picture, so the app prefers a single lens: the widest one (the ultra wide,
// 0.5×) unless the player picks another, since it fits the whole board in
// from closer. Android phones usually list one or two rear cameras without
// saying which is wider, and often offer zoom instead (zoomOut()).

import { VISION } from '../config.js';

const LENS = [
  [/ultra ?wide/i, 'Ultra wide (0.5×)', 1],
  [/telephoto/i, 'Telephoto', 2],
  [/dual|triple/i, 'Auto (switches lenses)', 3],
  [/^back camera$/i, 'Wide (1×)', 0],
  [/front|user|facing front/i, 'Front', 5],
];

/** Friendly name and sort order for a camera's label. */
export function describeCamera(label, index) {
  for (const [re, name, order] of LENS) if (re.test(label)) return { name, order };
  if (/back|rear|environment/i.test(label)) return { name: null, order: 0.5 }; // named in listCameras
  return { name: label || `Camera ${index + 1}`, order: 4 };
}

export class CameraSource {
  constructor() {
    this.kind = 'camera';
    this.video = document.createElement('video');
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('muted', '');
    this.video.muted = true;
    this.video.autoplay = true;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.stream = null;
    this.sizeChanged = false;
    this.deviceId = null;
    this.label = '';
  }

  get element() {
    return this.video;
  }

  /** Canvas holding the most recent processed frame (for the magnifier). */
  get frameCanvas() {
    return this.canvas;
  }

  get width() {
    return this.canvas.width;
  }

  get height() {
    return this.canvas.height;
  }

  /** Calibration is remembered per camera. */
  get calibrationKey() {
    return this.deviceId ? `camera:${this.deviceId}` : 'camera';
  }

  /**
   * Start a camera: the remembered one if it's still there, otherwise the
   * widest single rear lens (the ultra wide), or failing that the ordinary
   * rear lens instead of a combined one that switches lenses by itself.
   */
  async start({ deviceId = null, label = '' } = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("This browser can't use the camera. Try an up-to-date Safari or Chrome.");
    }
    if (deviceId) {
      try {
        await this.open({ deviceId: { exact: deviceId } });
        return;
      } catch {
        // Device IDs can change; fall back to the same lens by name below.
      }
    }
    await this.open({ facingMode: { ideal: 'environment' } });
    const cams = await this.listCameras();
    const byLabel = label && cams.find((c) => c.label === label);
    const widest = cams.find((c) => c.name === 'Ultra wide (0.5×)');
    const single = cams.find((c) => c.name === 'Wide (1×)');
    const wanted = byLabel || widest || (/dual|triple/i.test(this.label) && single);
    if (wanted && wanted.deviceId !== this.deviceId) await this.switchTo(wanted.deviceId);
  }

  async open(videoConstraints) {
    this.stopStream();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { ...videoConstraints, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    const track = this.stream.getVideoTracks()[0];
    this.deviceId = track?.getSettings?.().deviceId || null;
    this.label = track?.label || '';
    this.video.srcObject = this.stream;
    await new Promise((resolve) => {
      if (this.video.readyState >= 1) resolve();
      else this.video.addEventListener('loadedmetadata', resolve, { once: true });
    });
    await this.video.play().catch(() => {});
    if (this.updateSize()) this.sizeChanged = true;
  }

  /** Cameras on this device, best candidates first. Names need camera permission. */
  async listCameras() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices
      .filter((d) => d.kind === 'videoinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label, ...describeCamera(d.label, i) }));
    let n = 0;
    for (const c of cams) if (!c.name) c.name = `Back camera ${++n}`;
    return cams.sort((a, b) => a.order - b.order);
  }

  async switchTo(deviceId) {
    await this.open({ deviceId: { exact: deviceId } });
  }

  /** Zoom range if the browser lets us control it (mostly Android Chrome), else null. */
  get zoomRange() {
    const track = this.stream?.getVideoTracks()[0];
    const caps = track?.getCapabilities?.();
    if (!caps?.zoom || caps.zoom.max <= caps.zoom.min) return null;
    return { min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step || 0.1, value: track.getSettings().zoom ?? caps.zoom.min };
  }

  /** Zoom all the way out, where the browser lets us (the widest view this camera has). */
  async zoomOut() {
    const zoom = this.zoomRange;
    if (zoom && zoom.value > zoom.min) await this.setZoom(zoom.min);
  }

  async setZoom(value) {
    const track = this.stream?.getVideoTracks()[0];
    if (!track) return;
    await track.applyConstraints({ advanced: [{ zoom: value }] }).catch(() => {});
  }

  updateSize() {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (!vw || !vh) return false;
    const scale = Math.min(1, VISION.frameLongSide / Math.max(vw, vh));
    const w = Math.round(vw * scale);
    const h = Math.round(vh * scale);
    if (w === this.canvas.width && h === this.canvas.height) return false;
    this.canvas.width = w;
    this.canvas.height = h;
    return true;
  }

  /** Current frame as ImageData, or null if the camera isn't delivering yet. */
  grab() {
    if (this.video.readyState < 2) return null;
    if (this.updateSize()) this.sizeChanged = true;
    const { width, height } = this.canvas;
    if (!width) return null;
    this.ctx.drawImage(this.video, 0, 0, width, height);
    return this.ctx.getImageData(0, 0, width, height);
  }

  stopStream() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  stop() {
    this.stopStream();
    this.video.srcObject = null;
  }
}
