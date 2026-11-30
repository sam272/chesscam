// The phone's rear camera as a frame source.

import { VISION } from '../config.js';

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

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser cannot use the camera. On iPhone, open the page in Safari.');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    this.video.srcObject = this.stream;
    await new Promise((resolve) => {
      if (this.video.readyState >= 1) resolve();
      else this.video.addEventListener('loadedmetadata', resolve, { once: true });
    });
    await this.video.play().catch(() => {});
    this.updateSize();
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

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }
}
