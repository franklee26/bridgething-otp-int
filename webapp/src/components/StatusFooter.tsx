import { memo } from 'react';
import { APP_CONFIG } from '../config';
import type { ConnectionInfo } from '../types/obd';
import {
  connectionStatusLabel,
  shortAdapterName,
  shortProtocolLabel,
  transportShortLabel,
} from '../utils/format';

interface StatusFooterProps {
  daemonConnected: boolean;
  connection: ConnectionInfo;
}

export const StatusFooter = memo(function StatusFooter({
  daemonConnected,
  connection,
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

  return (
    <footer className="ct-footer">
      <span className="footer-link">
        <span style={{ color: dotColor }}>●</span>
        <span className="footer-link-text">{leftText}</span>
      </span>

      <span className="footer-version">{APP_CONFIG.versionLabel}</span>
    </footer>
  );
});
