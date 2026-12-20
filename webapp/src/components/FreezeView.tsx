import type {
  ConnectionInfo,
  FreezeFrame,
  FreezeFrameEntry,
} from '../types/obd';
import { connectionStatusLabel, transportLabel } from '../utils/format';

interface FreezeViewProps {
  daemonConnected: boolean;
  daemonUrl: string;
  connection: ConnectionInfo;
  freezeFrame: FreezeFrame | null;
  onOpenBleScanner: () => void;
}

const EMPTY_SLOTS: readonly FreezeFrameEntry[] = [
  { label: 'Engine RPM', pidHex: '0x0C', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'Vehicle Speed', pidHex: '0x0D', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'Coolant Temp', pidHex: '0x05', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'Calc Load', pidHex: '0x04', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'STFT Bank 1', pidHex: '0x06', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'LTFT Bank 1', pidHex: '0x07', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'MAF Airflow', pidHex: '0x10', value: '—', unit: '', note: 'No fault captured', anomaly: false },
  { label: 'Fuel System', pidHex: '0x03', value: '—', unit: '', note: 'No fault captured', anomaly: false },
];

export function FreezeView({
  daemonConnected,
  daemonUrl,
  connection,
  freezeFrame,
  onOpenBleScanner,
}: FreezeViewProps) {
  const hasFault = freezeFrame !== null && freezeFrame.entries.length > 0;

  const cells: FreezeFrameEntry[] = hasFault
    ? Array.from({ length: 8 }, (_, idx) => {
        return freezeFrame.entries[idx] ?? EMPTY_SLOTS[idx];
      })
    : [...EMPTY_SLOTS];

  const isLive = daemonConnected && connection.status === 'connected';
  const daemonStateColor = isLive
    ? 'var(--emerald)'
    : !daemonConnected || connection.status === 'error'
      ? '#f87171'
      : 'var(--amber)';

  const adapterHeading = connection.adapterName
    ? `${connection.adapterName} · ${transportLabel(connection.transport)}`
    : `No Adapter · ${transportLabel(connection.transport)}`;

  const adapterSub = connection.adapterMac
    ? `MAC ${connection.adapterMac}`
    : 'Tap to scan BLE / BT adapters';

  const protoMain = connection.protocol ?? 'Auto-Detect';
  const protoSub =
    connection.protocolDetail ??
    (connection.serviceUuid ? `GATT ${connection.serviceUuid}` : 'Waiting for ECU');

  const daemonMain = daemonConnected
    ? connection.daemonUrl || daemonUrl
    : 'DAEMON OFFLINE';
  const daemonSub =
    daemonConnected && connection.error
      ? connection.error
      : daemonConnected
        ? connectionStatusLabel(true, connection)
        : daemonUrl;

  return (
    <div className="view-freeze">
      <div className="card freeze-banner">
        <div className="freeze-banner-left">
          <span className="card-label">Mode 02 Freeze Frame #01</span>
          <span
            className="freeze-trigger"
            style={{ opacity: hasFault ? 1 : 0.48 }}
          >
            {hasFault ? `TRIGGER: ${freezeFrame.triggerDtc}` : 'NO FREEZE DATA'}
          </span>
          <span className="freeze-meta">
            {hasFault
              ? freezeFrame.summary
              : 'ECU snapshot latched at MIL onset'}
          </span>
        </div>
        <span className={`status-tag ${hasFault ? 'tag-warn' : 'tag-ok'}`}>
          {hasFault ? freezeFrame.statusLabel : 'EMPTY'}
        </span>
      </div>

      <div className="freeze-grid">
        {cells.map((f, idx) => (
          <div
            key={`${f.pidHex}-${idx}`}
            className={`ff-cell${hasFault && f.anomaly ? ' anomaly' : ''}`}
          >
            <div className="pid-tile-top">
              <span className="pid-name">{f.label}</span>
              <span className="pid-hex">{f.pidHex}</span>
            </div>
            <div className="ff-val">
              {f.value}
              {f.unit && <span className="pid-unit">{f.unit}</span>}
            </div>
            <div className="ff-note">{f.note}</div>
          </div>
        ))}
      </div>

      <div className="card obd-link-bar">
        <button
          type="button"
          className="link-col-btn"
          onClick={onOpenBleScanner}
          title="Tap to scan and pick a Bluetooth OBD-II adapter"
        >
          <div className="link-col-head">
            <span className="link-col-lbl">OBD-II Bluetooth Adapter</span>
            <span className="link-scan-pill">SCAN ▸</span>
          </div>
          <div className="link-col-val">{adapterHeading}</div>
          <div className="link-col-sub">{adapterSub}</div>
        </button>

        <div className="link-col">
          <div className="link-col-lbl">Vehicle Bus Protocol</div>
          <div className="link-col-val">{protoMain}</div>
          <div className="link-col-sub">{protoSub}</div>
        </div>

        <div className="link-col">
          <div className="link-col-lbl">Supported PIDs</div>
          <div className="link-col-val mono-num">
            {Number.isFinite(connection.supportedPidCount)
              ? connection.supportedPidCount
              : 0}{' '}
            Active
          </div>
          <div className="link-col-sub mono-num">
            Poll Rate:{' '}
            {Number.isFinite(connection.pollHz)
              ? connection.pollHz.toFixed(1)
              : '0.0'}{' '}
            Hz
          </div>
        </div>

        <div className="link-col">
          <div className="link-col-lbl">On-Device Daemon</div>
          <div className="link-col-val" style={{ color: daemonStateColor }}>
            {daemonMain}
          </div>
          <div className="link-col-sub">{daemonSub}</div>
        </div>
      </div>
    </div>
  );
}
