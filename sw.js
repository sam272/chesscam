// Offline support. Network first (so updates arrive right away when online),
// falling back to the cached copy when offline. Bump VERSION to clear old caches.
// Requests check with the server ('no-cache'): GitHub Pages lets browsers
// reuse files for 10 minutes, which otherwise hands out an old copy (or a
// mix of old and new files) right after a deploy. Unchanged files come back
// as a quick "not modified" and aren't downloaded again.
const VERSION = 'knightvision-v30';

const CORE = [
  './',
  'index.html',
  'styles.css',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/logo.svg',
  'icons/icon-192.png',
  'icons/apple-touch-icon.png',
  'src/main.js',
  'src/config.js',
  'src/engine.js',
  'src/game.js',
  'src/online.js',
  'src/speech.js',
  'src/storage.js',
  'src/sources/camera.js',
  'src/sources/simulator.js',
  'src/ui/boardView.js',
  'src/ui/viewport.js',
  'src/tuning.js',
  'src/zip.js',
  'src/vision/boardFinder.js',
  'src/vision/diff.js',
  'src/vision/geometry.js',
  'src/vision/matcher.js',
  'src/vision/orientation.js',
  'src/vision/sampler.js',
  'src/vision/tracker.js',
  'src/vision/boardFit.js',
  'src/vision/boardPhoto.js',
  'src/vision/squareModel.js',
  'models/squares.onnx',
  'vendor/onnxruntime-web/ort.wasm.min.mjs',
  'vendor/onnxruntime-web/ort-wasm-simd-threaded.mjs',
  'vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm',
  'vendor/chessjs/chess.js',
  'vendor/stockfish/stockfish-19-lite-single.js',
  'vendor/stockfish/stockfish-19-lite-single.wasm',
];

self.addEventListener('install', (event) => {
  const fresh = CORE.map((url) => new Request(url, { cache: 'no-cache' }));
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(fresh)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(VERSION).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request, { ignoreSearch: true })),
  );
});
