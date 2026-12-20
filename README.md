# bridgething-otp-int

OBD-II live telemetry & diagnostics (`obd2d` Rust daemon + 800×480 webapp) for the Spotify Car Thing running [BridgeThing](https://github.com/JoeyEamigh/bridgething). Version: [config.json](./config.json) (`v1.0.0`).

## Install

Requires [rustup](https://rustup.rs/), OpenSSH (`ssh`), `bun`, and `zig`:

```bash
# macOS
brew install oven-sh/bun/bun zig

# Windows 10/11 (PowerShell)
winget install Oven-sh.Bun zig.zig

# All platforms
rustup target add aarch64-unknown-linux-musl
cargo install --locked cargo-zigbuild
```

Deploy over USB (use `.\deploy\install-device.ps1` on Windows or `bun deploy/install-device.ts` anywhere):

```bash
./deploy/install-device.sh                       # build & deploy (live BLE/RFCOMM auto-connect)
./deploy/install-device.sh --mock                # build & deploy with built-in ECU simulator
./deploy/install-device.sh --device AA:BB:CC:DD:EE:FF  # pin adapter MAC
./deploy/install-device.sh --build-only          # compile ARM64 binary + webapp zip locally
./deploy/install-device.sh --skip-build          # re-deploy existing build artifacts
```

## Logs

`obd2d` logs state changes/errors to `systemd-journald` (`RUST_LOG=warn,obd2d=info`, capped at `128M`).

```bash
ssh root@bridgething.local 'journalctl -u obd2d -n 100 --no-pager'  # recent
ssh root@bridgething.local 'journalctl -u obd2d -f'                 # follow
ssh root@bridgething.local 'journalctl -u obd2d -b -1 --no-pager'   # previous boot
```

## Debug

- **macOS `No route to host`**: Enable your terminal/IDE in **System Settings → Privacy & Security → Local Network**.
- **Windows USB / Firewall**: Uses inbox CDC-NCM driver. If `bridgething.local` or `:8891` is blocked, set the USB Ethernet profile to **Private** or pass `--host 10.42.1.<x>` from `ipconfig`.
- **Probe BLE dongle** (dumps GATT UUIDs + raw ELM327 handshake to `/tmp`):
  ```bash
  ssh root@bridgething.local 'systemctl stop obd2d; /var/lib/obd2d/obd2d probe --connect --timeout 10 --capture /tmp/obd.log; systemctl start obd2d'
  ```
- **Status & remembered adapter**:
  ```bash
  ssh root@bridgething.local 'systemctl is-active obd2d; cat /var/lib/obd2d/last_device.json 2>/dev/null || true'
  ```
- **Kiosk DevTools**: `http://bridgething.local:9222`

## Architecture & Packet Flow

```text
+-------------+  ISO 15765-4 CAN  +---------------+  BLE GATT UART (<=20B)  +-------------------+
| Vehicle ECU | <===============> | ELM327 Dongle | <=====================> | obd2d (Rust/BlueZ)|
+-------------+                   +---------------+                         +---------+---------+
                                                                                      |
                                                              RFC 6455 WS JSON (:8895)|
                                                                                      v
                                                                            +-------------------+
                                                                            | Kiosk UI (800x480)|
                                                                            +-------------------+

ELM327 ASCII:  TX "010C\r"  ->  RX "41 0C 2C 60\r>"

SAE J1979 Mode 01 Response (e.g. PID 0x0C RPM = ((A<<8)|B)/4):
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| Service(0x41) |   PID (0x0C)  |    Data A     |    Data B     |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

SAE J2012 16-bit DTC (Modes 03/07/0A; e.g. 0x0171 -> P0171):
 0                   1
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|Fam|D1 |  D2   |  D3   |  D4   |   Fam: 00=P 01=C 10=B 11=U
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

**Specs**: [RFC 6455 (WebSocket)](https://datatracker.ietf.org/doc/html/rfc6455) · [ISO 15031-5 / SAE J1979](https://www.iso.org/standard/66369.html) ([PIDs](https://en.wikipedia.org/wiki/OBD-II_PIDs)) · [ISO 15765-2](https://www.iso.org/standard/66574.html) / [15765-4](https://www.iso.org/standard/79016.html) · [ISO 15031-6 / SAE J2012](https://www.iso.org/standard/66370.html) · [Bluetooth Core Spec](https://www.bluetooth.com/specifications/specs/) · [BridgeThing Protocol](https://github.com/JoeyEamigh/bridgething/blob/dev/docs/protocol.md)


