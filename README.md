# bridgething-otp-int

OBD-II live telemetry and diagnostics interface (`obd2d` Rust daemon + 800×480 BridgeThing webapp) for the Spotify Car Thing running [BridgeThing](https://github.com/JoeyEamigh/bridgething).

Version is managed in [config.json](./config.json) (currently `v1.0.0`).

---

## 1. Prerequisites & Install

### Host dependencies (macOS)
```bash
brew install oven-sh/bun/bun zig
rustup target add aarch64-unknown-linux-musl
cargo install --locked cargo-zigbuild
```
*(Also requires `ssh`, `scp`, `tar`, `zip`, and `python3`.)*

### Deploy to Car Thing (over USB)
```bash
# Live Bluetooth mode (auto-discovers BLE GATT / RFCOMM OBD-II dongle)
./deploy/install-device.sh

# Desk preview mode (runs built-in ELM327/ECU simulator on device)
./deploy/install-device.sh --mock

# Pin a specific OBD-II Bluetooth MAC address
./deploy/install-device.sh --device AA:BB:CC:DD:EE:FF

# Build ARM64 binary & webapp zip locally without SSH
./deploy/install-device.sh --build-only
```

---

## 2. Inspecting Logs

`obd2d` logs state transitions and errors to `systemd-journald` (`RUST_LOG=warn,obd2d=info`, capped at `128M` on `/var/log/journal` with systemd rate-limiting; live telemetry ticks are not written to disk).

```bash
# Recent logs
ssh root@bridgething.local 'journalctl -u obd2d -n 100 --no-pager'

# Follow live logs
ssh root@bridgething.local 'journalctl -u obd2d -f'

# Previous boot / drive
ssh root@bridgething.local 'journalctl -u obd2d -b -1 --no-pager'
```

---

## 3. Basic Debugging

- **macOS `No route to host` to `bridgething.local`**: Allow your terminal / IDE under **System Settings → Privacy & Security → Local Network**, then verify `ssh root@bridgething.local 'uname -a'`.
- **Probe an unknown BLE OBD-II dongle** (dumps GATT UUIDs + raw ELM327/OBD-II handshake to RAM `/tmp`):
  ```bash
  ssh root@bridgething.local '
    systemctl stop obd2d
    /var/lib/obd2d/obd2d probe --connect --timeout 10 --capture /tmp/obd.log
    systemctl start obd2d
  '
  ```
- **Daemon health & saved auto-connect adapter**:
  ```bash
  ssh root@bridgething.local 'systemctl status obd2d --no-pager; cat /var/lib/obd2d/last_device.json 2>/dev/null || true'
  ```
- **Kiosk browser DevTools**: `http://bridgething.local:9222` (over USB).

---

## 4. Architecture & Packet Flow

```text
+-------------+   ISO 15765-4 CAN   +---------------+   BLE GATT UART (<=20B chunks)
| Vehicle ECU | <=================> | ELM327 Dongle | <============================+
+-------------+                     +---------------+                              |
                                                                                   v
+----------------------------+   RFC 6455 WebSocket (JSON)    +-------------------------+
| BridgeThing Kiosk (800x480)| <============================> | obd2d (Rust / BlueZ)    |
| ws://127.0.0.1:8895/ws     |   snapshot / scan_result / ack | /var/lib/obd2d/obd2d    |
+----------------------------+                                +-------------------------+
```

### Wire & OBD-II Frame Layout

```text
ELM327 ASCII Request / Response (over BLE GATT Write -> Notify until '>'):
  TX: "010C\r"
  RX: "41 0C 2C 60\r>"

SAE J1979 Mode 01 Response Payload (e.g., PID 0x0C RPM = ((A<<8)|B)/4):
   0                   1                   2                   3
   0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  | Service (0x41)|   PID (0x0C)  |    Data A     |    Data B     |
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

SAE J2012 16-bit Trouble Code (Modes 03 / 07 / 0A; e.g. 0x0171 -> P0171):
   0                   1
   0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
  |Fam|D1 |  D2   |  D3   |  D4   |   Fam: 00=P, 01=C, 10=B, 11=U
  +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

### Specifications & References
- **WebSocket Transport**: [RFC 6455 — The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455)
- **OBD-II Diagnostic Services & PIDs**: [ISO 15031-5 / SAE J1979](https://www.iso.org/standard/66369.html) ([PID reference](https://en.wikipedia.org/wiki/OBD-II_PIDs))
- **CAN Multi-Frame (ISO-TP) & Bus Layer**: [ISO 15765-2](https://www.iso.org/standard/66574.html) · [ISO 15765-4](https://www.iso.org/standard/79016.html)
- **Diagnostic Trouble Codes (DTCs)**: [ISO 15031-6 / SAE J2012](https://www.iso.org/standard/66370.html)
- **Bluetooth Core (BLE GATT & RFCOMM/SPP)**: [Bluetooth Core Specification](https://www.bluetooth.com/specifications/specs/)
- **BridgeThing Wire Protocol**: [JoeyEamigh/bridgething `docs/protocol.md`](https://github.com/JoeyEamigh/bridgething/blob/dev/docs/protocol.md)

