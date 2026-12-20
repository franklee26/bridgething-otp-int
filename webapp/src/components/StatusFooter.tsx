import type { ConnectionInfo, DtcEntry, ViewId } from '../types/obd';
import {
  connectionStatusLabel,
  shortAdapterName,
  shortProtocolLabel,
  transportShortLabel,
} from '../utils/format';

interface StatusFooterProps {
  daemonConnected: boolean;
  daemonUrl: string;
  connection: ConnectionInfo;
  dtcs: DtcEntry[];
  onSelectView: (view: ViewId) => void;
}

export function StatusFooter({
  daemonConnected,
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
    ? `${transportShortLabel(connection.transport)} · ${shortAdapterName(connection)} · ${shortProtocolLabel(connection)}`
    : daemonConnected
      ? `${connectionStatusLabel(true, connection)}${connection.adapterName ? ` · ${shortAdapterName(connection)}` : ''}`
      : 'DAEMON OFFLINE';

  const codePreview = dtcs
    .slice(0, 3)
    .map((d) => d.code)
    .join(', ');
  const overflow = dtcs.length > 3 ? ` +${dtcs.length - 3}` : '';

  return (
    <footer className="ct-footer">
      <span className="footer-link">
        <span style={{ color: dotColor }}>●</span>
        <span className="footer-link-text">{leftText}</span>
      </span>

      {dtcs.length > 0 ? (
        <button
          type="button"
          className="footer-alert footer-alert-btn"
          onClick={() => onSelectView('codes')}
        >
          ▲ {dtcs.length} CODE{dtcs.length > 1 ? 'S' : ''}: {codePreview}
          {overflow}
        </button>
      ) : isLive ? (
        <span className="footer-alert ok">✓ NO FAULT CODES</span>
      ) : connection.error && daemonConnected ? (
        <span className="footer-alert">▲ {connection.error}</span>
      ) : (
        <span className="footer-alert muted">
          {daemonConnected ? '○ WAITING FOR ADAPTER' : '○ RECONNECTING...'}
        </span>
      )}
    </footer>
  );
}
