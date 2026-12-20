import type { ConnectionInfo, DtcEntry, ViewId } from '../types/obd';
import { connectionStatusLabel, transportLabel } from '../utils/format';

interface StatusFooterProps {
  daemonConnected: boolean;
  daemonUrl: string;
  connection: ConnectionInfo;
  dtcs: DtcEntry[];
  onSelectView: (view: ViewId) => void;
}

export function StatusFooter({
  daemonConnected,
  daemonUrl,
  connection,
  dtcs,
  onSelectView,
}: StatusFooterProps) {
  const isLive = daemonConnected && connection.status === 'connected';
  const isBusy =
    daemonConnected &&
    (connection.status === 'scanning' ||
      connection.status === 'connecting' ||
      connection.status === 'initializing');

  const dotColor = isLive
    ? 'var(--emerald)'
    : isBusy
      ? 'var(--cyan)'
      : !daemonConnected || connection.status === 'error'
        ? 'var(--crimson)'
        : 'var(--amber)';

  const leftText = isLive
    ? [
        transportLabel(connection.transport),
        connection.adapterName ?? 'ELM327',
        connection.protocol ?? 'OBD-II',
      ].join(' · ')
    : daemonConnected
      ? `${connectionStatusLabel(true, connection)}${connection.adapterName ? ` · ${connection.adapterName}` : ''}`
      : `DAEMON OFFLINE · ${daemonUrl}`;

  const codePreview = dtcs
    .slice(0, 3)
    .map((d) => d.code)
    .join(', ');
  const overflow = dtcs.length > 3 ? ` +${dtcs.length - 3}` : '';

  return (
    <footer className="ct-footer">
      <span className="footer-link">
        <span style={{ color: dotColor }}>●</span> {leftText}
      </span>

      {dtcs.length > 0 ? (
        <button
          type="button"
          className="footer-alert footer-alert-btn"
          onClick={() => onSelectView('codes')}
        >
          ▲ {dtcs.length} TROUBLE CODE{dtcs.length > 1 ? 'S' : ''}: {codePreview}
          {overflow} — PRESS [3]
        </button>
      ) : isLive ? (
        <span className="footer-alert ok">✓ NO ACTIVE FAULT CODES · MIL OFF</span>
      ) : connection.error && daemonConnected ? (
        <span className="footer-alert">▲ {connection.error}</span>
      ) : (
        <span className="footer-alert muted">
          {daemonConnected ? '○ WAITING FOR OBD-II ADAPTER' : '○ RECONNECTING TO OBD2D...'}
        </span>
      )}

      <div className="footer-hints">
        <span>↻ DIAL</span>
        <span>⏎ SELECT</span>
        <span>⎋ BACK</span>
      </div>
    </footer>
  );
}
