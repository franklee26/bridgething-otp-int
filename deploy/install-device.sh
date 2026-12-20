#!/usr/bin/env bash
# Build and install both the Rust `obd2d` daemon and the BridgeThing OBD-II
# webapp onto a USB-connected Spotify Car Thing running BridgeThing.
#
# Usage:
#   ./deploy/install-device.sh [options]
#
# Options:
#   --host <hostname>      Device hostname/IP (default: bridgething.local)
#   --device <MAC>         Pin obd2d to a specific OBD-II Bluetooth MAC
#   --transport <mode>     auto | ble | rfcomm (default: auto)
#   --mock                 Start obd2d in desk-test --mock mode on device
#   --build-only           Cross-compile & bundle artifacts locally without SSH
#   --no-activate          Do not switch the Car Thing screen to OBD-II app
#   -h, --help             Show this help
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${SUPERBIRD_HOST:-bridgething.local}"
DEVICE_MAC=""
TRANSPORT="auto"
MOCK_MODE=0
BUILD_ONLY=0
ACTIVATE=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)        HOST="$2"; shift 2 ;;
    --device)      DEVICE_MAC="$2"; shift 2 ;;
    --transport)   TRANSPORT="$2"; shift 2 ;;
    --mock)        MOCK_MODE=1; shift ;;
    --build-only)  BUILD_ONLY=1; shift ;;
    --no-activate) ACTIVATE=0; shift ;;
    -h|--help)
      sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

SSH_OPTS=(
  -o AddressFamily=inet
  -o UserKnownHostsFile=/dev/null
  -o StrictHostKeyChecking=no
  -o GlobalKnownHostsFile=/dev/null
  -o ConnectTimeout=6
  -o LogLevel=ERROR
)

echo "==> [1/4] Cross-compiling obd2d for ARM64 Linux (aarch64-unknown-linux-musl)..."
(
  cd "$ROOT_DIR/backend"
  cargo zigbuild --release --target aarch64-unknown-linux-musl
)
OBD2D_BIN="$ROOT_DIR/backend/target/aarch64-unknown-linux-musl/release/obd2d"
ls -lh "$OBD2D_BIN"

echo "==> [2/4] Building BridgeThing webapp bundle..."
(
  cd "$ROOT_DIR/webapp"
  bun install --frozen-lockfile 2>/dev/null || bun install
  bun run typecheck
  bun run build
)

MANIFEST_PATH="$ROOT_DIR/webapp/dist/manifest.json"
MANIFEST_ID="$(python3 -c "import json; print(json.load(open('$MANIFEST_PATH'))['id'])")"
BUNDLE_DIR_NAME="$(python3 -c "print('$MANIFEST_ID'.replace('-', '').lower())")"

# Also emit a portable BridgeThing webapp zip (can be installed via companion/desktop app)
mkdir -p "$ROOT_DIR/deploy/artifacts"
ZIP_OUT="$ROOT_DIR/deploy/artifacts/obd2-telemetry-webapp.zip"
rm -f "$ZIP_OUT"
(
  cd "$ROOT_DIR/webapp/dist"
  zip -qr "$ZIP_OUT" .
)
cp "$OBD2D_BIN" "$ROOT_DIR/deploy/artifacts/obd2d-aarch64-linux-musl"
echo "    Webapp ID:  $MANIFEST_ID (dir: $BUNDLE_DIR_NAME)"
echo "    Zip bundle: $ZIP_OUT"
echo "    Daemon bin: $ROOT_DIR/deploy/artifacts/obd2d-aarch64-linux-musl"

if [[ "$BUILD_ONLY" -eq 1 ]]; then
  echo "==> --build-only complete."
  exit 0
fi

echo "==> [3/4] Installing obd2d daemon & webapp to root@${HOST}..."
EXTRA_ARGS="--transport ${TRANSPORT}"
if [[ "$MOCK_MODE" -eq 1 ]]; then
  EXTRA_ARGS="${EXTRA_ARGS} --mock"
fi
if [[ -n "$DEVICE_MAC" ]]; then
  EXTRA_ARGS="${EXTRA_ARGS} --device ${DEVICE_MAC}"
fi

# Push obd2d binary + env file to writable /var/lib/obd2d
ssh "${SSH_OPTS[@]}" "root@${HOST}" "mkdir -p /var/lib/obd2d /var/bridgething/webapps"
scp "${SSH_OPTS[@]}" "$OBD2D_BIN" "root@${HOST}:/var/lib/obd2d/obd2d.new"
scp "${SSH_OPTS[@]}" "$ROOT_DIR/deploy/obd2d.service" "root@${HOST}:/var/lib/obd2d/obd2d.service"

ssh "${SSH_OPTS[@]}" "root@${HOST}" bash -s <<EOF
set -euo pipefail
chmod +x /var/lib/obd2d/obd2d.new
mv /var/lib/obd2d/obd2d.new /var/lib/obd2d/obd2d
printf 'OBD2D_EXTRA_ARGS="%s"\n' '${EXTRA_ARGS}' > /var/lib/obd2d/obd2d.env

# Install persistent systemd unit when rootfs is remountable ext4 (bridgething-prod-image);
# otherwise install runtime unit + /opt/bridgething/kiosk-env hook (squashfs dev image).
if mount -o remount,rw / 2>/dev/null; then
  cp /var/lib/obd2d/obd2d.service /etc/systemd/system/obd2d.service
  systemctl daemon-reload
  systemctl enable obd2d.service
  mount -o remount,ro / || true
  echo "Installed persistent /etc/systemd/system/obd2d.service"
else
  cp /var/lib/obd2d/obd2d.service /run/systemd/system/obd2d.service
  systemctl daemon-reload
  if [ -d /opt/bridgething ] && ! grep -q 'obd2d.service' /opt/bridgething/kiosk-env 2>/dev/null; then
    cat >> /opt/bridgething/kiosk-env <<'HOOK'
# Auto-start obd2d sidecar on immutable squashfs dev images
if [ -x /var/lib/obd2d/obd2d ] && ! systemctl is-active --quiet obd2d.service; then
  cp /var/lib/obd2d/obd2d.service /run/systemd/system/obd2d.service 2>/dev/null || true
  systemctl daemon-reload 2>/dev/null || true
  systemctl start obd2d.service 2>/dev/null || true
fi
HOOK
  fi
  echo "Installed runtime obd2d.service + /opt/bridgething/kiosk-env boot hook"
fi

systemctl restart obd2d.service
sleep 1
systemctl is-active obd2d.service
EOF

# Push webapp bundle atomically to /var/bridgething/webapps/<bundle_dir>
STAGED=".push.${BUNDLE_DIR_NAME}"
tar -czf - -C "$ROOT_DIR/webapp/dist" . | ssh "${SSH_OPTS[@]}" "root@${HOST}" \
  "set -e; cd /var/bridgething/webapps; rm -rf ${STAGED} .old.${BUNDLE_DIR_NAME}; mkdir -p ${STAGED}; tar -xzf - -C ${STAGED}; [ -d ${BUNDLE_DIR_NAME} ] && mv ${BUNDLE_DIR_NAME} .old.${BUNDLE_DIR_NAME} || true; mv ${STAGED} ${BUNDLE_DIR_NAME}; rm -rf .old.${BUNDLE_DIR_NAME}"

echo "==> [4/4] Verifying obd2d health, deployed bundle, and activating webapp..."
ssh "${SSH_OPTS[@]}" "root@${HOST}" "
  printf '    obd2d.env: ' && cat /var/lib/obd2d/obd2d.env
  printf '    webapp js: ' && ls /var/bridgething/webapps/${BUNDLE_DIR_NAME}/assets/index-*.js 2>/dev/null || true
  printf '    health:    '
  if command -v curl >/dev/null 2>&1; then
    curl -fsS http://127.0.0.1:8895/health && echo
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- http://127.0.0.1:8895/health && echo
  elif command -v nc >/dev/null 2>&1; then
    printf 'GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n' | nc 127.0.0.1 8895 | tail -n 1 && echo
  else
    systemctl is-active obd2d.service
  fi
" || true

if [[ "$ACTIVATE" -eq 1 ]]; then
  bun "$ROOT_DIR/deploy/activate-webapp.ts" "$HOST" "$MANIFEST_ID" || \
    echo "Note: Could not auto-activate over port 8891; open 'OBD-II Telemetry' from the Car Thing launcher."
fi

echo "==> Done! OBD-II Telemetry is installed on ${HOST}."
