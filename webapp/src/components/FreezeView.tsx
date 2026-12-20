import type {
  ConnectionInfo,
  FreezeFrame,
  FreezeFrameEntry,
} from '../types/obd';
import { connectionStatusLabel, transportShortLabel } from '../utils/format';

interface FreezeViewProps {
  daemonConnected: boolean;
  daemonUrl: string;
  connection: ConnectionInfo;
  freezeFrame: FreezeFrame | null;
  onOpenBleScanner: () => void;
}

const EMPTY_SLOTS: readonly FreezeFrameEntry[] = [
  { label: 'RPM', pidHex: '020C00', value: '—', unit: 'RPM', note: '', anomaly: false },
  { label: 'SPEED', pidHex: '020D00', value: '—', unit: 'MPH', note: '', anomaly: false },
  { label: 'COOLANT', pidHex: '020500', value: '—', unit: '°F', note: '', anomaly: false },
  { label: 'LOAD', pidHex: '020400', value: '—', unit: '%', note: '', anomaly: false },
  { label: 'STFT B1', pidHex: '020600', value: '—', unit: '%', note: '', anomaly: false },
  { label: 'LTFT B1', pidHex: '020700', value: '—', unit: '%', note: '', anomaly: false },
];

function formatFreezeUnit(unit: string): string {
  if (!unit) return '';
  if (unit === 'rpm') return 'RPM';
  if (unit === 'mph') return 'MPH';
  return unit;
}

function formatAnomalyBadge(note: string): string {
  const trimmed = note.trim();
  if (!trimmed) return '▲ ALERT';
  return trimmed.startsWith('▲') ? trimmed : `▲ ${trimmed}`;
}

export function FreezeView({
  daemonConnected,
  daemonUrl,
  connection,
  freezeFrame,
  onOpenBleScanner,
}: FreezeViewProps) {
  const hasFault = freezeFrame !== null && freezeFrame.entries.length > 0;

  const cells: FreezeFrameEntry[] = hasFault
    ? Array.from({ length: 6 }, (_, idx) => {
        return freezeFrame.entries[idx] ?? EMPTY_SLOTS[idx];
      })
    : [...EMPTY_SLOTS];

  const isLive = daemonConnected && connection.status === 'connected';

  const adapterHeading = connection.adapterName
    ? `${connection.adapterName} · ${transportShortLabel(connection.transport)}`
    : daemonConnected
      ? `No Adapter · ${transportShortLabel(connection.transport)}`
      : 'Daemon Offline';

  const adapterSub = connection.adapterMac
    ? connection.adapterMac
    : daemonConnected
      ? connectionStatusLabel(true, connection)
      : daemonUrl;

  const protoMain = connection.protocol ?? 'Auto-Detect';
  const hzText =
    Number.isFinite(connection.pollHz) && connection.pollHz > 0
      ? `${Math.round(connection.pollHz)} Hz`
      : null;

  let protoSub: string;
  if (isLive) {
    const baudMatch = `${connection.protocol ?? ''} ${connection.protocolDetail ?? ''}`.match(
      /(\d{3})\s*k/i,
    );
    const detailPart = baudMatch
      ? `${baudMatch[1]}k`
      : connection.protocolDetail?.trim() || null;
    if (detailPart && hzText) protoSub = `${detailPart} · ${hzText}`;
    else if (hzText) protoSub = hzText;
    else if (detailPart) protoSub = detailPart;
    else protoSub = 'LIVE';
  } else {
    protoSub =
      daemonConnected && connection.error
        ? connection.error
        : 'Waiting for ECU';
  }

  return (
    <div className="view-freeze">
      <div className="card freeze-banner">
        <div className="freeze-banner-left">
          <span className="card-label">FREEZE FRAME</span>
          <span
            className="freeze-trigger"
            style={{ opacity: hasFault ? 1 : 0.45 }}
          >
            {hasFault ? freezeFrame.triggerDtc : 'NONE'}
          </span>
        </div>
        <span className={`status-tag ${hasFault ? 'tag-warn' : 'tag-ok'}`}>
          {hasFault ? freezeFrame.statusLabel : 'NO DATA'}
        </span>
      </div>

      <div className="freeze-grid">
        {cells.map((f, idx) => {
          const isPopulated = hasFault && f.value !== '—';
          const unitText = isPopulated ? formatFreezeUnit(f.unit) : '';
          return (
            <div
              key={`${f.pidHex}-${idx}`}
              className={`ff-cell${isPopulated && f.anomaly ? ' anomaly' : ''}`}
            >
              <div className="ff-top">
                <span className="pid-name">{f.label}</span>
                {isPopulated && f.anomaly && (
                  <span className="ff-anom-badge">
                    {formatAnomalyBadge(f.note)}
                  </span>
                )}
              </div>
              <div className="ff-val">
                {isPopulated ? f.value : '—'}
                {unitText && <span className="pid-unit">{unitText}</span>}
              </div>
            </div>
          );
        })}
      </div>

      <div className="card obd-link-bar">
        <div className="link-info-group">
          <div className="link-col">
            <span className="link-col-lbl">ADAPTER</span>
            <span className="link-col-val">{adapterHeading}</span>
            <span className="link-col-sub">{adapterSub}</span>
          </div>
          <div className="link-col">
            <span className="link-col-lbl">PROTOCOL</span>
            <span className="link-col-val">{protoMain}</span>
            <span className="link-col-sub mono-num">{protoSub}</span>
          </div>
        </div>

        <button
          type="button"
          className="bt-scan-cta"
          onClick={onOpenBleScanner}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M4.2 4.5L11.5 11.2L8 14.2V1.8L11.5 4.8L4.2 11.5"
              stroke="#05080d"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>SCAN BLUETOOTH</span>
        </button>
      </div>
    </div>
  );
}
