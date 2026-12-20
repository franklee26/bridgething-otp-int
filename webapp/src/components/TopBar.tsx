import type { ConnectionInfo, DtcEntry, Telemetry, ViewId } from '../types/obd';
import { topBarChipLabel } from '../utils/format';

interface TopBarProps {
  activeView: ViewId;
  onSelectView: (view: ViewId) => void;
  daemonConnected: boolean;
  connection: ConnectionInfo;
  telemetry: Telemetry;
  dtcs: DtcEntry[];
  clockText: string;
}

const TABS: ReadonlyArray<{ id: ViewId; keyLabel: string; label: string }> = [
  { id: 'cockpit', keyLabel: '1', label: 'COCKPIT' },
  { id: 'sensors', keyLabel: '2', label: 'SENSORS' },
  { id: 'codes', keyLabel: '3', label: 'CODES' },
  { id: 'freeze', keyLabel: '4', label: 'FREEZE + CONNECT' },
];

export function TopBar({
  activeView,
  onSelectView,
  daemonConnected,
  connection,
  telemetry,
  dtcs,
  clockText,
}: TopBarProps) {
  const dtcCount = Math.max(dtcs.length, telemetry.dtcCount);
  const isAdapterLive = daemonConnected && connection.status === 'connected';
  const isAdapterBusy =
    daemonConnected &&
    (connection.status === 'scanning' ||
      connection.status === 'connecting' ||
      connection.status === 'initializing');

  const dotClass = isAdapterLive
    ? 'bt-dot ok'
    : isAdapterBusy
      ? 'bt-dot busy'
      : daemonConnected && connection.status === 'disconnected'
        ? 'bt-dot warn'
        : 'bt-dot err';

  const chipText = topBarChipLabel(daemonConnected, connection);

  return (
    <header className="ct-topbar">
      {TABS.map((tab) => {
        const active = activeView === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            className={`ct-tab${active ? ' active' : ''}`}
            onClick={() => onSelectView(tab.id)}
          >
            <span className="ct-tab-key">{tab.keyLabel}</span>
            <span>{tab.label}</span>
            {tab.id === 'codes' && (
              <span
                className={
                  !daemonConnected
                    ? 'dtc-pill offline'
                    : dtcCount > 0
                      ? 'dtc-pill alert-pulse'
                      : 'dtc-pill ok'
                }
              >
                {!daemonConnected ? '—' : dtcCount}
              </span>
            )}
          </button>
        );
      })}

      <div className="ct-topbar-right">
        <button
          type="button"
          className="bt-chip"
          onClick={() => onSelectView('freeze')}
          title="Open Freeze + Connect"
        >
          <span className={dotClass} />
          <span className="bt-chip-text">{chipText}</span>
        </button>
        <span className="clock-readout">{clockText}</span>
      </div>
    </header>
  );
}
