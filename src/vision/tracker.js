// Watches the stream of sampled boards and decides when the board has
// "settled" after something moved over it. Each time it settles, it reports
// how much every square changed compared to the reference (the last position
// the game accepted).
//
// While the board is still, recent frames are averaged before judging, which
// cuts camera noise. If the caller isn't sure what it saw, retry() asks for
// another look a few frames later (more frames averaged, and the phone's
// auto-exposure has had longer to settle after the hand left).
//
// While the caller is still working on one look (busy: the square classifier
// takes a moment on a phone), the next one waits rather than being lost, and
// accepting a move doesn't cancel a look that movement since then asked for:
// otherwise a quick reply made meanwhile would sit unseen until something
// moved again.
//
// And while the board stays still, it takes another look every
// idleLookFrames anyway: a move it somehow never saw being made (no look
// came after it) is then read a few seconds late instead of never.
//
// Each look also notes how noisy the camera was, so a look far noisier than
// usual (an arm over the board) isn't judged against its own inflated noise
// (see noiseCapFactor in config.js).
//
// Events (EventTarget):
//   'settled'  detail: { scores, z, max, change, pillarChange, maxChange,
//                        changedCount, noise, measuredNoise, usualNoise,
//                        features, attempt, idle }
//   (idle: a look taken only because the board had been still a while)
//   (change: per cell 0..1 from the squares themselves; pillarChange: from
//   the upright strips where pieces stand, see sampler.js)
//   'motion'   detail: { level }   (fires when movement starts)
//   'frame'    detail: { motion, state, live }   (every processed frame)

import { cellMeans, PILLAR } from './sampler.js';
import { changeScores, normalizeScores, changeProbabilities, noiseCap, median, motionScore, pillarScores, channelGains } from './diff.js';

export class BoardTracker extends EventTarget {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.perCell = cfg.samplesPerSide * cfg.samplesPerSide;
    this.reference = null;
    this.referenceMeans = null;
    this.prevMeans = null;
    this.latest = null;
    this.recent = []; // frames since the board went still (newest last)
    this.quiet = 0;
    this.dirty = false;
    this.evalAt = cfg.stableFrames; // quiet frames needed before the next look
    this.attempt = 0; // looks since the last movement
    this.busy = false; // the caller is still working on the last look: hold the next
    this.movedSinceLook = false;
    this.sinceLook = 0; // frames since the last look (or new reference)
    this.state = 'idle';
    this.computeLive = false;
    this.noises = []; // measured noise of recent looks (not retries), newest last
  }

  /**
   * Make `features` the baseline that changes are measured against. If
   * something moved since the last look, there's still a look to come.
   */
  setReference(features) {
    this.reference = Float32Array.from(features);
    this.referenceMeans = cellMeans(this.reference, this.perCell);
    this.dirty = this.movedSinceLook;
    this.sinceLook = 0;
  }

  /**
   * Forget recent frames: call whenever the sampling changes (markers moved,
   * camera switched), so frames sampled two different ways aren't averaged.
   */
  resetFrames() {
    this.prevMeans = null;
    this.recent = [];
    this.quiet = 0;
    this.state = 'idle';
    this.noises = []; // a different camera or view: its noise is learned again
  }

  /** The camera's usual noise lately (null until it has looked a few times). */
  usualNoise() {
    return this.noises.length < this.cfg.usualNoiseMinLooks ? null : median(this.noises);
  }

  /** Average of the frames since the board went still (or the latest frame). */
  stableFeatures() {
    if (!this.recent.length) return this.latest;
    const n = this.recent.length;
    const out = new Float32Array(this.recent[0].length);
    for (const f of this.recent) for (let i = 0; i < out.length; i++) out[i] += f[i];
    for (let i = 0; i < out.length; i++) out[i] /= n;
    return out;
  }

  /** Use the current still board as the reference (after a move is accepted manually). */
  resyncToLatest() {
    const f = this.stableFeatures();
    if (f) this.setReference(f);
  }

  /** Force a fresh look the next time the board is still. */
  requestEvaluation() {
    this.dirty = true;
    this.evalAt = Math.max(this.cfg.stableFrames, this.quiet);
  }

  /** Look again `frames` frames from now (if nothing moves meanwhile). */
  retry(frames = 4) {
    this.dirty = true;
    this.attempt++;
    this.evalAt = this.quiet + frames;
  }

  get isQuiet() {
    return this.quiet >= this.cfg.stableFrames;
  }

  push(features) {
    const means = cellMeans(features, this.perCell);
    const motion = this.prevMeans ? motionScore(this.prevMeans, means) : 0;
    this.prevMeans = means;
    this.latest = Float32Array.from(features);

    if (motion > this.cfg.motionThreshold) {
      if (this.quiet >= this.cfg.stableFrames || this.state !== 'moving') {
        this.dispatchEvent(new CustomEvent('motion', { detail: { level: motion } }));
      }
      this.quiet = 0;
      this.recent = [];
      this.dirty = true;
      this.movedSinceLook = true;
      this.attempt = 0;
      this.evalAt = this.cfg.stableFrames;
      this.state = 'moving';
    } else {
      this.quiet++;
      this.recent.push(this.latest);
      if (this.recent.length > this.cfg.averageFrames) this.recent.shift();
      if (this.quiet >= this.cfg.stableFrames) this.state = 'stable';
    }

    this.sinceLook++;
    const looking = this.reference && !this.busy;
    const due = looking && this.dirty && this.quiet >= this.evalAt;
    const idle =
      looking && !due && !!this.cfg.idleLookFrames && this.quiet >= this.cfg.stableFrames && this.sinceLook >= this.cfg.idleLookFrames;
    let live = null;
    if (due || idle) live = this.evaluate(this.stableFeatures());
    else if (this.reference && this.computeLive) live = this.evaluate(features, means);

    if (due || idle) {
      // Retries come in quick succession; only the first look after
      // movement, and looks while still, say what's usual.
      if (idle || this.attempt === 0) {
        this.noises.push(live.measuredNoise);
        if (this.noises.length > this.cfg.usualNoiseLooks) this.noises.shift();
      }
      this.dirty = false;
      this.movedSinceLook = false;
      this.sinceLook = 0;
      this.dispatchEvent(new CustomEvent('settled', { detail: { ...live, attempt: this.attempt, idle } }));
    }

    this.dispatchEvent(new CustomEvent('frame', { detail: { motion, state: this.state, live } }));
  }

  /** Compare features with the reference. */
  evaluate(features, means = cellMeans(features, this.perCell)) {
    const scores = changeScores(this.reference, features, this.cfg.samplesPerSide, this.referenceMeans, means);
    const { z, max } = normalizeScores(scores);
    const usualNoise = this.usualNoise();
    const { change, noise, measured } = changeProbabilities(z, max, this.cfg, noiseCap(usualNoise, this.cfg));
    let changedCount = 0;
    let maxChange = 0;
    for (let i = 0; i < 64; i++) {
      if (change[i] >= 0.5) changedCount++;
      if (change[i] > maxChange) maxChange = change[i];
    }
    let pillarChange = null;
    const offset = 64 * this.perCell * 3;
    if (features.length > offset) {
      const gains = channelGains(this.referenceMeans, means);
      const p = normalizeScores(pillarScores(this.reference, features, offset, PILLAR.cols, PILLAR.rows, gains));
      pillarChange = changeProbabilities(p.z, p.max, this.cfg).change;
    }
    return {
      scores, z, max, change, pillarChange, maxChange, changedCount,
      noise, measuredNoise: measured, usualNoise,
      features: Float32Array.from(features),
    };
  }
}
