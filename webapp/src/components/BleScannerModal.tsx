import { memo, useEffect, useRef } from 'react';
import type { ScannedDevice } from '../types/obd';

interface BleScannerModalProps {
  open: boolean;
  scanning: boolean;
  devices: ScannedDevice[];
  rememberedMac: string | null;
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  onRescan: () => void;
  onConnect: (mac: string | null) => void;
  onClose: () => void;
}

const BAR_HEIGHTS = [8, 12, 16, 20] as const;

function rssiBars(rssi: number | null): number {
  if (rssi === null) return 0;
  if (rssi >= -60) return 4;
  if (rssi >= -72) return 3;
  if (rssi >= -84) return 2;
  return 1;
}

export const BleScannerModal = memo(function BleScannerModal({
  open,
  scanning,
  devices,
  rememberedMac,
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
      <div className="bt-modal">
        <div className="bt-modal-head">
          <h3 id="bleModalTitle" className="bt-modal-title">
            Bluetooth Devices Scanner
          </h3>
          <span className={`status-tag ${scanning ? 'tag-warn' : 'tag-cyan'}`}>
            {scanning ? 'SCANNING...' : `${devices.length} FOUND`}
          </span>
        </div>

        <div className="bt-device-list">
          {devices.length === 0 ? (
            <div className="bt-empty">
              {scanning
                ? 'Scanning nearby BLE & Bluetooth OBD-II adapters...'
                : 'No OBD-II adapters found. Ensure the dongle is plugged in and tap RESCAN.'}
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
                  className={`bt-device-row${active ? ' selected' : ''}`}
                  onClick={() => {
                    if (active) {
                      onConnect(dev.mac);
                    } else {
                      onSelectIndex(idx);
                    }
                  }}
                >
                  <div className="bt-dev-info">
                    <div className="bt-dev-name-line">
                      <span className="bt-dev-name">
                        {dev.name || 'Unnamed OBD Adapter'}
                      </span>
                      {dev.connected && (
                        <span className="status-tag tag-ok">LINKED</span>
                      )}
                      {!dev.connected &&
                        rememberedMac &&
                        dev.mac.toUpperCase() === rememberedMac.toUpperCase() && (
                          <span className="status-tag tag-cyan">SAVED</span>
                        )}
                    </div>
                    <div className="bt-dev-meta">
                      <span>{dev.mac}</span>
                      <span
                        className={`bt-ble-pill${dev.transport === 'rfcomm_spp' ? ' spp' : ''}`}
                      >
                        {dev.transport === 'ble_gatt' ? 'BLE' : 'SPP'}
                      </span>
                    </div>
                  </div>

                  <div className="bt-sig-wrap">
                    <span className="bt-rssi">
                      {dev.rssi !== null ? `${dev.rssi} dBm` : '—'}
                    </span>
                    <div
                      className="sig-bars"
                      aria-label={`Signal strength ${bars} of 4`}
                    >
                      {BAR_HEIGHTS.map((h, bi) => {
                        const lit = bi < bars;
                        const barCls = lit ? (bars <= 2 ? 'warn' : 'on') : '';
                        return (
                          <span
                            key={h}
                            className={`sig-bar${barCls ? ` ${barCls}` : ''}`}
                            style={{ height: `${h}px` }}
                          />
                        );
                      })}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="bt-modal-actions">
          <button
            type="button"
            className="bt-act-btn btn-neutral"
            onClick={onRescan}
            disabled={scanning}
          >
            RESCAN
          </button>
          <button
            type="button"
            className="bt-act-btn btn-primary"
            onClick={() => onConnect(null)}
          >
            AUTO
          </button>
          <button
            type="button"
            className="bt-act-btn btn-solid-cyan"
            disabled={!selectedDevice}
            onClick={() => {
              if (selectedDevice) onConnect(selectedDevice.mac);
            }}
          >
            CONNECT
          </button>
          <button
            type="button"
            className="bt-act-btn btn-neutral"
            onClick={onClose}
          >
            CLOSE
          </button>
        </div>
      </div>
    </div>
  );
});
