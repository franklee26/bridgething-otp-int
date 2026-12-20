import { useEffect, useRef } from 'react';
import type { ScannedDevice } from '../types/obd';

interface BleScannerModalProps {
  open: boolean;
  scanning: boolean;
  devices: ScannedDevice[];
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  onRescan: () => void;
  onConnect: (mac: string | null) => void;
  onClose: () => void;
}

function rssiBars(rssi: number | null): number {
  if (rssi === null) return 0;
  if (rssi >= -60) return 4;
  if (rssi >= -72) return 3;
  if (rssi >= -84) return 2;
  return 1;
}

export function BleScannerModal({
  open,
  scanning,
  devices,
  selectedIndex,
  onSelectIndex,
  onRescan,
  onConnect,
  onClose,
}: BleScannerModalProps) {
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const safeIdx =
    devices.length > 0 ? Math.min(selectedIndex, devices.length - 1) : 0;

  useEffect(() => {
    if (!open) return;
    const el = rowRefs.current[safeIdx];
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [open, safeIdx, devices.length]);

  if (!open) return null;

  const selectedDevice = devices.length > 0 ? devices[safeIdx] : null;

  return (
    <div
      className="ct-modal-backdrop open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bleModalTitle"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ct-modal ble-modal">
        <div className="card-header">
          <h3 id="bleModalTitle" className="ble-modal-title">
            Bluetooth OBD-II Adapter Picker
          </h3>
          <span className={`status-tag ${scanning ? 'tag-cyan' : 'tag-ok'}`}>
            {scanning ? 'SCANNING BLE...' : `${devices.length} FOUND`}
          </span>
        </div>

        <div className="ble-list">
          {devices.length === 0 ? (
            <div className="ble-empty">
              {scanning
                ? 'Scanning nearby BLE GATT & Bluetooth SPP OBD-II dongles...'
                : 'No OBD-II adapters found yet. Ensure dongle is plugged in and tap Rescan.'}
            </div>
          ) : (
            devices.map((dev, idx) => {
              const active = idx === safeIdx;
              const bars = rssiBars(dev.rssi);
              return (
                <button
                  key={`${dev.mac}-${dev.transport}`}
                  ref={(node) => {
                    rowRefs.current[idx] = node;
                  }}
                  type="button"
                  className={`ble-row${active ? ' selected' : ''}`}
                  onClick={() => {
                    if (active) {
                      onConnect(dev.mac);
                    } else {
                      onSelectIndex(idx);
                    }
                  }}
                >
                  <div className="ble-row-main">
                    <div className="ble-name">
                      <span>{dev.name || 'Unnamed OBD Adapter'}</span>
                      {dev.connected && (
                        <span className="status-tag tag-ok">CONNECTED</span>
                      )}
                    </div>
                    <div className="ble-mac">{dev.mac}</div>
                  </div>

                  <div className="ble-row-meta">
                    <span
                      className={`status-tag ${dev.transport === 'ble_gatt' ? 'tag-cyan' : 'tag-warn'}`}
                    >
                      {dev.transport === 'ble_gatt' ? 'BLE' : 'SPP'}
                    </span>
                    <div className="ble-signal">
                      <span className="ble-rssi">
                        {dev.rssi !== null ? `${dev.rssi} dBm` : '—'}
                      </span>
                      <span className="signal-bars" aria-hidden="true">
                        {[1, 2, 3, 4].map((lvl) => (
                          <span
                            key={lvl}
                            className={`sig-bar lvl-${lvl}${bars >= lvl ? ' on' : ''}`}
                          />
                        ))}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="ble-hint-row">
          <span>↻ DIAL SELECT</span>
          <span>⏎ OR TAP AGAIN TO CONNECT</span>
        </div>

        <div className="ble-actions">
          <button
            type="button"
            className="action-btn btn-secondary"
            onClick={onRescan}
            disabled={scanning}
          >
            {scanning ? 'Scanning...' : 'Rescan'}
          </button>
          <button
            type="button"
            className="action-btn btn-secondary"
            onClick={() => onConnect(null)}
          >
            Auto-Connect
          </button>
          <button
            type="button"
            className="action-btn btn-primary"
            disabled={!selectedDevice}
            onClick={() => {
              if (selectedDevice) onConnect(selectedDevice.mac);
            }}
          >
            Connect [⏎]
          </button>
          <button
            type="button"
            className="action-btn btn-muted"
            onClick={onClose}
          >
            Close [⎋]
          </button>
        </div>
      </div>
    </div>
  );
}
