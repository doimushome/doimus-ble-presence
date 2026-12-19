# doimus-ble-presence

BLE-based home occupancy detection for Doimus. Scans for Bluetooth signals from phones to detect who's home and who's away.

## Setup

1. Enable BLE in Docker (privileged mode, host network, dbus socket volume).
2. Install the plugin via the plugin catalog.
3. Configure people in plugin settings (Name + Phone Bluetooth Name; use Scan to pick).

## Config

| Field | Description |
|-------|-------------|
| Name | Person's name (shown as the sensor) |
| Phone Bluetooth Name | Name your phone broadcasts (exact, case-sensitive) |

Optional tuning:

| Setting | Default | Description |
|---------|---------|-------------|
| Scan Interval | 1 minute | How often to scan |
| Scan Duration | 10 seconds | How long each scan lasts |
| Signal Threshold | -70 dBm | Cutoff for "home" |
| Home Delay | 5 seconds | Time before marking "home" |
| Away Delay | 120 seconds | Time unseen before marking "away" |

## Devices

| Device | Capabilities |
|---|---|
| Presence Sensor (per person) | `occupancy`, `rssi`, `presence_feeder` |

## License

MIT — see [LICENSE.md](./LICENSE.md).