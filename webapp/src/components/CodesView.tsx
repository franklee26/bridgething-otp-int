import { memo, useEffect, useRef } from 'react';
import type { ConnectionInfo, DtcEntry } from '../types/obd';

interface CodesViewProps {
  daemonConnected: boolean;
  connection: ConnectionInfo;
  dtcs: DtcEntry[];
  milOn: boolean;
  selectedDtc: number;
  onSelectDtc: (index: number) => void;
  onRefreshDtcs: () => void;
  onOpenFreeze: () => void;
  onOpenClearModal: () => void;
}

function badgeClassForCategory(cat: DtcEntry['category']): string {
  if (cat === 'pending') return 'status-tag tag-warn';
  if (cat === 'permanent') return 'status-tag tag-purple';
  return 'status-tag tag-crit';
}

function shortCategoryLabel(cat: DtcEntry['category']): string {
  if (cat === 'pending') return 'PENDING';
  if (cat === 'permanent') return 'PERM';
  return 'STORED';
}

export const CodesView = memo(function CodesView({
  daemonConnected,
  connection,
  dtcs,
  milOn,
  selectedDtc,
  onSelectDtc,
  onRefreshDtcs,
  onOpenFreeze,
  onOpenClearModal,
}: CodesViewProps) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const safeIdx = dtcs.length > 0 ? Math.min(selectedDtc, dtcs.length - 1) : 0;

  useEffect(() => {
    const el = itemRefs.current[safeIdx];
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [safeIdx, dtcs.length]);

  const isLive = daemonConnected && connection.status === 'connected';

  if (dtcs.length === 0) {
    return (
      <div className="view-codes">
        <div className="card healthy-empty">
          <div className={`healthy-icon${isLive ? '' : ' offline'}`}>
            {isLive ? '✓' : '○'}
          </div>
          <div className="healthy-title">
            {isLive ? 'No Fault Codes Stored' : 'Awaiting OBD-II Scan'}
          </div>
          <div className="healthy-copy">
            {isLive
              ? 'Zero active, pending, or permanent trouble codes detected. Check Engine Light is OFF and vehicle readiness is nominal.'
              : 'Connect a Bluetooth OBD-II adapter on the Freeze + Connect screen [4] to scan for vehicle fault codes.'}
          </div>
          <div className="healthy-actions">
            <span className={`status-tag ${isLive ? 'tag-ok' : 'tag-muted'}`}>
              {isLive ? 'ALL SYSTEMS OK' : 'ADAPTER OFFLINE'}
            </span>
            <button
              type="button"
              className="btn-rescan"
              onClick={onRefreshDtcs}
            >
              RESCAN
            </button>
          </div>
        </div>
      </div>
    );
  }

  const sel = dtcs[safeIdx];

  return (
    <div className="view-codes">
      <div className="card dtc-list-card">
        <div className="card-header">
          <span className="card-label">CODES ({dtcs.length})</span>
          <span className={`status-tag ${milOn ? 'tag-crit' : 'tag-warn'}`}>
            {milOn ? 'MIL ON' : 'PENDING'}
          </span>
        </div>

        <div className="dtc-items">
          {dtcs.map((d, i) => (
            <button
              key={`${d.code}-${d.category}-${i}`}
              ref={(node) => {
                itemRefs.current[i] = node;
              }}
              type="button"
              className={`dtc-item ${d.category}${i === safeIdx ? ' selected' : ''}`}
              onClick={() => onSelectDtc(i)}
            >
              <div className="dtc-item-top">
                <span className="dtc-code">{d.code}</span>
                <span className={badgeClassForCategory(d.category)}>
                  {shortCategoryLabel(d.category)}
                </span>
              </div>
              <div className="dtc-short">{d.title}</div>
            </button>
          ))}
        </div>
      </div>

      <div className="card dtc-detail-card">
        <div className="dtc-detail-body">
          <div className="dtc-hero-row">
            <div className="dtc-hero-left">
              <div className="dtc-hero-code">{sel.code}</div>
              <span className={badgeClassForCategory(sel.category)}>
                {sel.statusLabel}
              </span>
            </div>
            <button
              type="button"
              className="btn-rescan"
              onClick={onRefreshDtcs}
            >
              RESCAN
            </button>
          </div>

          <div className="dtc-title">{sel.title}</div>
          <div className="dtc-desc">{sel.description}</div>

          {sel.causes.length > 0 && (
            <>
              <div className="dtc-causes-lbl">DIAGNOSTIC CHECKS</div>
              <div className="cause-chips">
                {sel.causes.slice(0, 3).map((c) => (
                  <span key={c} className="cause-chip">
                    {c}
                  </span>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="dtc-actions">
          <button
            type="button"
            className="action-btn btn-primary"
            onClick={onOpenFreeze}
          >
            FREEZE FRAME
          </button>
          <button
            type="button"
            className="action-btn btn-danger"
            onClick={onOpenClearModal}
          >
            CLEAR CODES
          </button>
        </div>
      </div>
    </div>
  );
});
