"use strict";

/**
 * BLE Scanner — wraps @stoprocent/noble for Docker-friendly BLE scanning.
 *
 * BlueZ is reached over D-Bus (no root needed in Docker).
 */

// One scan at a time across the whole process: every BLEScanner instance wraps
// the same underlying adapter (withBindings returns a new wrapper, not a new
// radio), so the guard has to be module-level rather than per-instance.
let activeScan = null;

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class BLEScanner {
  /**
   * @param {object} opts
   * @param {function} opts.log   - prefixed log function
   */
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this._noble = null;
  }

  async init() {
    // Lazy require: pulling in @stoprocent/noble is expensive, so it happens on
    // first use only. When no people are configured the host never constructs a
    // scanner, so noble is never loaded at all.
    let noble;
    try {
      noble = require("@stoprocent/noble");
    } catch {
      noble = null;
    }

    if (!noble) {
      throw new Error(
        "@stoprocent/noble not installed. Run: npm install",
      );
    }

    this.log("info", "BLE scanner init (binding=dbus)");

    this._noble = noble.withBindings("dbus");
    await withTimeout(
      this._noble.waitForPoweredOnAsync(),
      15000,
      "Bluetooth did not become ready in time (is the adapter switched on?)",
    );
    this.log("info", "BLE adapter powered on");
  }

  /**
   * Run a single scan. Returns discovered peripherals.
   * @param {number} durationMs
   * @returns {Promise<Array<{address: string, localName: string, rssi: number}>>}
   */
  async scan(durationMs = 10000) {
    if (!this._noble) {
      throw new Error("Scanner not initialised");
    }
    if (activeScan) {
      this.log("debug", "Scan already in progress, skipping");
      return [];
    }

    const devices = new Map();
    const token = {};

    return new Promise((resolve) => {
      let settled = false;
      let timeout;

      const onDiscover = (peripheral) => {
        devices.set(peripheral.address, {
          address: peripheral.address,
          localName: peripheral.advertisement?.localName || "",
          rssi: peripheral.rssi,
        });
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this._noble.removeListener("discover", onDiscover);
        if (activeScan === token) activeScan = null;
        resolve(Array.from(devices.values()));
      };

      activeScan = token;
      this._noble.on("discover", onDiscover);

      timeout = setTimeout(() => {
        this._noble.stopScanningAsync().catch(() => {});
        finish();
      }, durationMs);

      this._noble
        .startScanningAsync([], true)
        .catch((err) => {
          this.log("error", `Scan start failed: ${err.message}`);
          finish();
        });
    });
  }

  async stop() {
    if (this._noble) {
      try { await this._noble.stopScanningAsync(); } catch {}
    }
    activeScan = null;
  }
}

module.exports = { BLEScanner, withTimeout };
