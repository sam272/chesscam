// Watches the stream of sampled boards and decides when the board has
// "settled" after something moved over it. Each time it settles, it reports
// how much every square changed compared to the reference (the last position
// the game accepted).
//
// Events (EventTarget):
//   'settled'  detail: { scores, z, max, change, changedCount, features }
//   'motion'   detail: { level }   (fires when movement starts)
//   'frame'    detail: { motion, state, live }   (every processed frame)

import { cellMeans } from './sampler.js';
import { changeScores, normalizeScores, changeProbabilities, motionScore } from './diff.js';

export class BoardTracker extends EventTarget {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.perCell = cfg.samplesPerSide * cfg.samplesPerSide;
    this.reference = null;
    this.referenceMeans = null;
    this.prevMeans = null;
    this.latest = null;
    this.latestMeans = null;
    this.quiet = 0;
    this.dirty = false;
    this.state = 'idle';
    this.computeLive = false;
  }

  /** Make `features` the baseline that changes are measured against. */
  setReference(features) {
    this.reference = Float32Array.from(features);
    this.referenceMeans = cellMeans(this.reference, this.perCell);
    this.dirty = false;
  }

  /** Use the most recent frame as the reference (after a move is accepted manually). */
  resyncToLatest() {
    if (this.latest) this.setReference(this.latest);
  }

  /** Force a fresh evaluation the next time the board is quiet. */
  requestEvaluation() {
    this.dirty = true;
  }

  get isQuiet() {
    return this.quiet >= this.cfg.stableFrames;
  }

  push(features) {
    const means = cellMeans(features, this.perCell);
    const motion = this.prevMeans ? motionScore(this.prevMeans, means) : 0;
    this.prevMeans = means;
    this.latest = Float32Array.from(features);
    this.latestMeans = means;

    if (motion > this.cfg.motionThreshold) {
      if (this.quiet >= this.cfg.stableFrames || this.state !== 'moving') {
        this.dispatchEvent(new CustomEvent('motion', { detail: { level: motion } }));
      }
      this.quiet = 0;
      this.dirty = true;
      this.state = 'moving';
    } else {
      this.quiet++;
      if (this.quiet >= this.cfg.stableFrames) this.state = 'stable';
    }

    let live = null;
    if (this.reference && (this.computeLive || (this.dirty && this.quiet >= this.cfg.stableFrames))) {
      live = this.evaluate(features, means);
    }

    if (this.reference && this.dirty && this.quiet >= this.cfg.stableFrames) {
      this.dirty = false;
      this.dispatchEvent(new CustomEvent('settled', { detail: live }));
    }

    this.dispatchEvent(new CustomEvent('frame', { detail: { motion, state: this.state, live } }));
  }

  /** Compare features with the reference. */
  evaluate(features, means) {
    const scores = changeScores(this.reference, features, this.cfg.samplesPerSide, this.referenceMeans, means);
    const { z, max } = normalizeScores(scores);
    const change = changeProbabilities(z, max, this.cfg);
    let changedCount = 0;
    for (let i = 0; i < 64; i++) if (change[i] >= 0.5) changedCount++;
    return { scores, z, max, change, changedCount, features: Float32Array.from(features) };
  }
}
