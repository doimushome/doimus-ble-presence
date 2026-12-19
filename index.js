"use strict";

const { BLEScanner, withTimeout } = require("./lib/ble-scanner");
const { PresenceTracker } = require("./lib/presence-tracker");

// ─── State ─────────────────────────────────────────────────────────────────────

let savedApi = null;
let log = null;
let scanner = null;
let tracker = null;
let scanTimer = null;
let debugEnabled = false;
let disposeAction = null;

// ─── Helpers ───────────────────────────────────────────────────────────────────

// Runs fn against a fresh BLE probe: the scanner is initialised, always
// stopped again, and a failure is reported with the standard "not reachable"
// message.
async function withProbe(fn) {
  const probe = new BLEScanner({ log });
  try {
    await withTimeout(
      probe.init(),
      10000,
      "Bluetooth did not become ready in time",
    );
    return { ok: true, value: await fn(probe) };
  } catch (err) {
    return {
      ok: false,
      message: `Bluetooth is not reachable: ${err.message} Check Docker BLE access (privileged + the dbus socket).`,
    };
  } finally {
    await probe.stop().catch(() => {});
  }
}

// One-off scan backing the config form's Scan button: lists nearby
// Bluetooth names ranked by signal, so the user can pick their phone
// without looking the name up in Settings.
async function scanBleDevices() {
  const res = await withProbe(async (probe) => {
    const peripherals = await withTimeout(
      probe.scan(8000),
      10000,
      "Scan did not finish in time",
    );
    const byName = new Map();
    for (const p of peripherals) {
      if (!p.localName) continue;
      const best = byName.get(p.localName);
      if (!best || p.rssi > best.rssi) byName.set(p.localName, p);
    }
    const candidates = [...byName.values()]
      .sort((a, b) => b.rssi - a.rssi)
      .map((p) => ({ label: `${p.localName} (${p.rssi} dBm)`, name: p.localName }));
    if (candidates.length === 0) {
      return {
        candidates: [],
        message: "No Bluetooth names found — keep the phone's Bluetooth on and try again.",
      };
    }
    return { candidates };
  });
  if (!res.ok) return { candidates: [], message: res.message };
  return res.value;
}

// Backs the config form's Test button: proves the BLE adapter is reachable.
async function testConfig() {
  const res = await withProbe(async () => {});
  if (!res.ok) return { ok: false, message: res.message };
  return { ok: true, message: "Bluetooth adapter is ready." };
}

// Device id for a person: the slug of their name, which is also the key the
// presence tracker stores them under.
function makeDeviceId(name) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `ble-${slug}`;
}

// Pushes occupancy/rssi for one tracked person to Doimus.
function pushPersonState(id) {
  const info = tracker.getState(id);
  if (!info) return;
  savedApi.updateDeviceState(makeDeviceId(id), {
    occupancy: info.state === "home" ? 1 : 0,
    rssi: info.avgRssi,
  });
}

// ─── Scan cycle ────────────────────────────────────────────────────────────────

async function runScanCycle(config) {
  if (!scanner || !tracker || !savedApi) return;

  const duration = (config.scanDuration || 10) * 1000;
  const people = config.people || [];

  if (people.length === 0) return;

  try {
    debugEnabled && log("debug", `Scanning BLE (${duration / 1000}s)...`);

    const peripherals = await scanner.scan(duration);
    debugEnabled && log("debug", `Found ${peripherals.length} BLE device(s)`);

    const seenThisCycle = new Set();

    for (const peripheral of peripherals) {
      const matched = people.find((p) => p.bleName === peripheral.localName);

      if (!matched) continue;

      seenThisCycle.add(matched.name);
      tracker.updateReading(matched.name, peripheral.rssi);
      debugEnabled && log("debug", `${matched.name}: RSSI ${peripheral.rssi} dBm`);
    }

    // Mark unseen people
    for (const person of people) {
      if (!seenThisCycle.has(person.name)) {
        tracker.markNotSeen(person.name);
      }
    }

    // Push state to Doimus for each tracked person
    for (const person of people) {
      pushPersonState(person.name);
    }
  } catch (err) {
    log("error", `Scan failed: ${err.message}`);
  }
}

// ─── Plugin entry ──────────────────────────────────────────────────────────────

module.exports = {
  start(config, api) {
    savedApi = api;
    debugEnabled = !!config.debug;
    log = (level, msg) => api.log(level, `[BlePresence] ${msg}`);

    log("info", "Starting BLE Presence plugin...");

    // Hub actions: the config form's Scan button (scanBleDevices) and
    // Test button (testConfig). Single-slot — the returned disposer
    // tears it down on stop.
    disposeAction = api.onAction(async (action) => {
      switch (action) {
        case "scanBleDevices":
          return scanBleDevices();
        case "testConfig":
          return testConfig();
        default:
          throw new Error(`unknown action: ${action}`);
      }
    });

    const people = config.people || [];
    const rssiThreshold = config.rssiThreshold || -70;
    const awayDelay = (config.awayDelay || 120) * 1000;

    const homeDelay = (config.homeDelay || 5) * 1000;

    // Init presence tracker
    tracker = new PresenceTracker({
      rssiThreshold,
      homeDelay,
      awayDelay,
      onStateChange: (personId, oldState, newState, avgRssi) => {
        log("info", `${personId}: ${oldState} → ${newState} (RSSI: ${avgRssi} dBm)`);
        pushPersonState(personId);
      },
    });

    // Register a sensor for each configured person
    for (const person of people) {
      const deviceId = makeDeviceId(person.name);
      api.registerDevice({
        id: deviceId,
        name: person.name,
        type: "presence_sensor",
        capabilities: ["occupancy", "rssi", "presence_feeder"],
        state: { occupancy: 0, rssi: 0 },
        // person_id is the cross-feeder identity: the hub aggregator
        // counts a person once even when several feeders (BLE, LAN) each
        // publish an occupancy sensor for them. It is the slug of the
        // name — the same derivation the LAN feeder uses.
        metadata: {
          person_id: deviceId.replace(/^ble-/, ""),
          activity: {
            occupancy: { label: "Occupancy" },
            rssi: { label: "Signal", threshold: 5 },
          },
          ui: {
            sections: [
              {
                title: "Presence",
                rows: [
                  { type: "value", key: "occupancy", label: "Present" },
                  { type: "value", key: "rssi", label: "Signal", unit: "dBm" },
                ],
              },
            ],
          },
        },
      });
      log("info", `Registered: ${person.name} (${deviceId})`);
    }

    if (people.length === 0) {
      log("warn", "No people configured. Add people in the plugin settings.");
      return;
    }

    // Init BLE scanner
    scanner = new BLEScanner({ log });
    const thisScanner = scanner;

    thisScanner
      .init()
      .then(() => {
        // stop() may have run while init was in flight: never resurrect.
        if (scanner !== thisScanner) return;
        log("info", "BLE adapter ready");

        const intervalMs =
          {
            "1m": 60 * 1000,
            "15m": 15 * 60 * 1000,
            "30m": 30 * 60 * 1000,
            "1h": 60 * 60 * 1000,
          }[config.scanInterval] || 60000;
        log("info", `Scan interval: ${config.scanInterval || "1m"}`);

        // First scan immediately
        runScanCycle(config).catch((e) =>
          log("error", `Initial scan: ${e.message}`),
        );

        // Periodic scans
        scanTimer = setInterval(() => {
          runScanCycle(config).catch((e) =>
            log("error", `Periodic scan: ${e.message}`),
          );
        }, intervalMs);
        scanTimer.unref();
      })
      .catch((err) => {
        log("error", `BLE init failed: ${err.message}. Check Docker BLE access.`);
      });
  },

  stop() {
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    if (scanner) {
      scanner.stop().catch(() => {});
      scanner = null;
    }
    if (disposeAction) {
      disposeAction();
      disposeAction = null;
    }
    if (tracker) {
      tracker.resetAll();
      tracker = null;
    }
    savedApi = null;
    log = null;
  },

  setConfig(config) {
    const api = savedApi;
    if (!api) return;
    this.stop();
    this.start(config, api);
  },
};
