import { memo, useLayoutEffect, useRef } from 'react';
import type { TelemetryStore } from '../services/telemetryStore';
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
  telemetryStore: TelemetryStore;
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

const POLL_HZ_THROTTLE_MS = 1000;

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

function formatProtoSub(
  daemonConnected: boolean,
  isLive: boolean,
  connection: ConnectionInfo,
  pollHz: number,
): string {
  if (!isLive) {
    return daemonConnected && connection.error
      ? connection.error
      : 'Waiting for ECU';
  }
  const hzText =
    Number.isFinite(pollHz) && pollHz > 0 ? `${Math.round(pollHz)} Hz` : null;
  const baudMatch = `${connection.protocol ?? ''} ${connection.protocolDetail ?? ''}`.match(
    /(\d{3})\s*k/i,
  );
  const detailPart = baudMatch
    ? `${baudMatch[1]}k`
    : connection.protocolDetail?.trim() || null;
  if (detailPart && hzText) return `${detailPart} · ${hzText}`;
  if (hzText) return hzText;
  if (detailPart) return detailPart;
  return 'LIVE';
}

export const FreezeView = memo(function FreezeView({
  daemonConnected,
  daemonUrl,
  connection,
  telemetryStore,
  freezeFrame,
  onOpenBleScanner,
}: FreezeViewProps) {
  const protoSubRef = useRef<HTMLSpanElement | null>(null);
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

  useLayoutEffect(() => {
    let lastSyncAt = 0;

    const writeSub = () => {
      const el = protoSubRef.current;
      if (!el) return;
      const next = formatProtoSub(
        daemonConnected,
        isLive,
        connection,
        telemetryStore.pollHz,
      );
      if (el.textContent !== next) {
        el.textContent = next;
      }
    };

    let hadHz =
      Number.isFinite(telemetryStore.pollHz) && telemetryStore.pollHz > 0;
    writeSub();
    if (!isLive) return;

    lastSyncAt = performance.now();
    return telemetryStore.subscribe(() => {
      const now = performance.now();
      const hasHzNow =
        Number.isFinite(telemetryStore.pollHz) && telemetryStore.pollHz > 0;
      if (hadHz && now - lastSyncAt < POLL_HZ_THROTTLE_MS) return;
      hadHz = hasHzNow;
      lastSyncAt = now;
      writeSub();
    });
  }, [daemonConnected, isLive, connection, telemetryStore]);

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
            <span ref={protoSubRef} className="link-col-sub mono-num" />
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
});
