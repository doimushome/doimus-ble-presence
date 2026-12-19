"use strict";

/**
 * Presence Tracker — RSSI smoothing + state machine.
 *
 * For each person, maintains:
 *   - Rolling window of RSSI readings (moving average)
 *   - Presence state: 'unknown' | 'home' | 'away'
 *   - Timestamp of the last strong sighting, which times the away transition
 *
 * State transitions require sustained signal:
 *   unknown → home   (after homeDelay of continuous detection)
 *   unknown → away   (after awayDelay with no sighting, e.g. never seen)
 *   home    → away   (after awayDelay since the last strong sighting)
 *   away    → home   (after homeDelay of continuous detection)
 */

const STATE = {
  UNKNOWN: "unknown",
  HOME: "home",
  AWAY: "away",
};

// How many RSSI readings the moving average keeps.
const RSSI_WINDOW = 10;

// Synthetic reading fed to the average while a phone is absent, so the
// displayed signal decays instead of freezing at its last real value. It only
// affects the reported RSSI: the away transition is timed from the last
// strong sighting, never from this average crossing the threshold.
const ABSENT_RSSI = -100;

class PresenceTracker {
  /**
   * @param {object} opts
   * @param {number} opts.rssiThreshold  - dBm cutoff (default -70)
   * @param {number} opts.homeDelay      - ms before confirming home (default 5000)
   * @param {number} opts.awayDelay      - ms unseen before confirming away (default 120000)
   * @param {function} opts.onStateChange - (personId, oldState, newState, avgRssi)
   */
  constructor({
    rssiThreshold = -70,
    homeDelay = 5000,
    awayDelay = 120000,
    onStateChange = () => {},
  } = {}) {
    this.rssiThreshold = rssiThreshold;
    this.homeDelay = homeDelay;
    this.awayDelay = awayDelay;
    this.onStateChange = onStateChange;
    this._devices = new Map();
  }

  _device(deviceId) {
    let dev = this._devices.get(deviceId);
    if (!dev) {
      dev = {
        readings: [],
        avgRssi: ABSENT_RSSI,
        detected: false,
        state: STATE.UNKNOWN,
        lastSeenAt: Date.now(),
        timer: null,
      };
      this._devices.set(deviceId, dev);
    }
    return dev;
  }

  _updateRssiAverage(dev, rssi) {
    dev.readings.push(rssi);
    if (dev.readings.length > RSSI_WINDOW) dev.readings.shift();
    dev.avgRssi = dev.readings.reduce((s, r) => s + r, 0) / dev.readings.length;
  }

  _clearTimer(dev) {
    if (dev.timer) {
      clearTimeout(dev.timer);
      dev.timer = null;
    }
  }

  _setState(deviceId, dev, target) {
    const old = dev.state;
    if (old === target) return;
    dev.state = target;
    this.onStateChange(deviceId, old, target, Math.round(dev.avgRssi));
  }

  _scheduleHome(deviceId, dev) {
    this._clearTimer(dev);
    dev.timer = setTimeout(() => {
      dev.timer = null;
      this._setState(deviceId, dev, STATE.HOME);
    }, this.homeDelay);
  }

  _scheduleAway(deviceId, dev) {
    this._clearTimer(dev);
    if (dev.state === STATE.AWAY) return;

    const remaining = this.awayDelay - (Date.now() - dev.lastSeenAt);
    if (remaining <= 0) {
      this._setState(deviceId, dev, STATE.AWAY);
      return;
    }
    dev.timer = setTimeout(() => {
      dev.timer = null;
      this._setState(deviceId, dev, STATE.AWAY);
    }, remaining);
  }

  updateReading(deviceId, rssi) {
    const dev = this._device(deviceId);
    this._updateRssiAverage(dev, rssi);

    if (dev.avgRssi > this.rssiThreshold) {
      dev.lastSeenAt = Date.now();
      if (!dev.detected) {
        dev.detected = true;
        this._scheduleHome(deviceId, dev);
      }
    } else if (dev.detected) {
      dev.detected = false;
      this._scheduleAway(deviceId, dev);
    }
  }

  markNotSeen(deviceId) {
    // Create on demand: a person who has never been seen still needs an entry,
    // otherwise unknown → away could never happen for them.
    const dev = this._device(deviceId);

    this._updateRssiAverage(dev, ABSENT_RSSI);
    dev.detected = false;
    this._scheduleAway(deviceId, dev);
  }

  getState(deviceId) {
    const dev = this._devices.get(deviceId);
    if (!dev) return null;
    return { state: dev.state, avgRssi: Math.round(dev.avgRssi) };
  }

  resetAll() {
    for (const dev of this._devices.values()) {
      this._clearTimer(dev);
    }
    this._devices.clear();
  }
}

module.exports = { PresenceTracker };
