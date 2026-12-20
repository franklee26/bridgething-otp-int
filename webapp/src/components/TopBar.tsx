import { memo, useLayoutEffect, useRef } from 'react';
import type { TelemetryStore } from '../services/telemetryStore';
import type { ConnectionInfo, ViewId } from '../types/obd';
import { topBarChipLabel } from '../utils/format';

interface TopBarProps {
  activeView: ViewId;
  onSelectView: (view: ViewId) => void;
  daemonConnected: boolean;
  connection: ConnectionInfo;
  telemetryStore: TelemetryStore;
  dtcCount: number;
  clockText: string;
}

const TABS: ReadonlyArray<{ id: ViewId; keyLabel: string; label: string }> = [
  { id: 'cockpit', keyLabel: '1', label: 'COCKPIT' },
  { id: 'sensors', keyLabel: '2', label: 'SENSORS' },
  { id: 'codes', keyLabel: '3', label: 'CODES' },
  { id: 'freeze', keyLabel: '4', label: 'FREEZE + CONNECT' },
];

export const TopBar = memo(function TopBar({
  activeView,
  onSelectView,
  daemonConnected,
  connection,
  telemetryStore,
  dtcCount,
  clockText,
}: TopBarProps) {
  const chipTextRef = useRef<HTMLSpanElement | null>(null);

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

  useLayoutEffect(() => {
    const syncChip = () => {
      const el = chipTextRef.current;
      if (!el) return;
      const next = topBarChipLabel(
        daemonConnected,
        connection,
        telemetryStore.pollHz,
      );
      if (el.textContent !== next) {
        el.textContent = next;
      }
    };

    syncChip();
    if (!isAdapterLive) return;
    return telemetryStore.subscribe(syncChip);
  }, [daemonConnected, connection, isAdapterLive, telemetryStore]);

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
                      ? 'dtc-pill'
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
          <span ref={chipTextRef} className="bt-chip-text" />
        </button>
        <span className="clock-readout">{clockText}</span>
      </div>
    </header>
  );
});
