// Camera / lens choice, with a stand-in for the phone's camera list (there's
// no real camera in the test browser). Each fake camera is a canvas stream.

import { test, assert, eq } from './harness.js';
import { CameraSource, describeCamera } from '../src/sources/camera.js';

const IPHONE = [
  ['triple', 'Back Triple Camera'],
  ['dualwide', 'Back Dual Wide Camera'],
  ['ultra', 'Back Ultra Wide Camera'],
  ['wide', 'Back Camera'],
  ['tele', 'Back Telephoto Camera'],
  ['front', 'Front Camera'],
];

/** Pretend to be a phone with these cameras; returns a restore function. */
function fakeCameras(list, { defaultId = list[0][0] } = {}) {
  const opened = [];
  const fake = {
    async enumerateDevices() {
      return list.map(([deviceId, label]) => ({ kind: 'videoinput', deviceId, label }));
    },
    async getUserMedia({ video }) {
      const want = video.deviceId?.exact;
      const entry = want ? list.find(([id]) => id === want) : list.find(([id]) => id === defaultId);
      if (!entry) throw Object.assign(new Error('not found'), { name: 'OverconstrainedError' });
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      canvas.getContext('2d').fillRect(0, 0, 10, 10);
      const stream = canvas.captureStream(5);
      const track = stream.getVideoTracks()[0];
      track.getSettings = () => ({ deviceId: entry[0] });
      Object.defineProperty(track, 'label', { value: entry[1] });
      opened.push(entry[0]);
      return stream;
    },
  };
  const before = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { value: fake, configurable: true });
  return {
    opened,
    restore() {
      if (before) Object.defineProperty(navigator, 'mediaDevices', before);
      else delete navigator.mediaDevices;
    },
  };
}

test('camera names: iPhone lenses and generic Android cameras', async () => {
  eq(describeCamera('Back Ultra Wide Camera', 0).name, 'Ultra wide (0.5×)');
  eq(describeCamera('Back Camera', 0).name, 'Wide (1×)');
  eq(describeCamera('Back Triple Camera', 0).name, 'Auto (switches lenses)');
  eq(describeCamera('Front Camera', 0).name, 'Front');
  const fake = fakeCameras([['a', 'camera2 0, facing back'], ['b', 'camera2 2, facing back'], ['c', 'camera2 1, facing front']]);
  try {
    const cams = await new CameraSource().listCameras();
    eq(cams.map((c) => c.name), ['Back camera 1', 'Back camera 2', 'Front']);
  } finally {
    fake.restore();
  }
});

test('by default, the widest single lens is used (the ultra wide), never one that switches lenses', async () => {
  for (const defaultId of ['triple', 'wide']) {
    const fake = fakeCameras(IPHONE, { defaultId });
    const cam = new CameraSource();
    try {
      await cam.start();
      eq(cam.deviceId, 'ultra', `browser offered ${defaultId}`);
    } finally {
      cam.stop();
      fake.restore();
    }
  }
});

test('a phone without an ultra wide gets its ordinary lens, not the lens-switching one', async () => {
  const fake = fakeCameras(IPHONE.filter(([id]) => id !== 'ultra'), { defaultId: 'triple' });
  const cam = new CameraSource();
  try {
    await cam.start();
    eq(cam.deviceId, 'wide');
  } finally {
    cam.stop();
    fake.restore();
  }
});

test('where the browser offers zoom, the camera zooms all the way out', async () => {
  const fake = fakeCameras([['a', 'camera2 0, facing back']]);
  const cam = new CameraSource();
  try {
    await cam.start();
    const track = cam.stream.getVideoTracks()[0];
    let zoom = 1;
    track.getCapabilities = () => ({ zoom: { min: 0.6, max: 8, step: 0.1 } });
    track.getSettings = () => ({ deviceId: 'a', zoom });
    track.applyConstraints = async ({ advanced }) => { zoom = advanced[0].zoom; };
    await cam.zoomOut();
    eq(zoom, 0.6);
  } finally {
    cam.stop();
    fake.restore();
  }
});

test('the remembered camera is used, and can be switched', async () => {
  const fake = fakeCameras(IPHONE);
  const cam = new CameraSource();
  try {
    await cam.start({ deviceId: 'ultra', label: 'Back Ultra Wide Camera' });
    eq(cam.deviceId, 'ultra');
    eq(cam.calibrationKey, 'camera:ultra');
    await cam.switchTo('tele');
    eq([cam.deviceId, cam.label], ['tele', 'Back Telephoto Camera']);
    const names = (await cam.listCameras()).map((c) => c.name);
    eq(names.slice(0, 3), ['Wide (1×)', 'Ultra wide (0.5×)', 'Telephoto']);
  } finally {
    cam.stop();
    fake.restore();
  }
});

test('if the remembered camera ID changed, the same lens is found by name', async () => {
  const fake = fakeCameras(IPHONE, { defaultId: 'triple' });
  const cam = new CameraSource();
  try {
    await cam.start({ deviceId: 'old-id', label: 'Back Ultra Wide Camera' });
    eq(cam.deviceId, 'ultra');
    assert(fake.opened.includes('triple'), 'fell back to the default camera first');
  } finally {
    cam.stop();
    fake.restore();
  }
});
