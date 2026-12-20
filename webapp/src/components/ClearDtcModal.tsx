interface ClearDtcModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ClearDtcModal({
  open,
  onCancel,
  onConfirm,
}: ClearDtcModalProps) {
  if (!open) return null;

  return (
    <div
      className="ct-modal-backdrop open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="clearModalTitle"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="ct-modal">
        <h3 id="clearModalTitle">Clear Diagnostic Trouble Codes (Mode 04)?</h3>
        <p>
          This sends OBD-II Service 04 to erase stored/pending DTCs, reset the
          MIL (Check Engine Light), and clear Freeze Frame #01 &amp; readiness
          monitors.
        </p>
        <div className="dtc-actions modal-actions">
          <button
            type="button"
            className="action-btn btn-primary"
            onClick={onCancel}
          >
            Cancel [⎋]
          </button>
          <button
            type="button"
            className="action-btn btn-danger"
            onClick={onConfirm}
          >
            Confirm Clear [⏎]
          </button>
        </div>
      </div>
    </div>
  );
}
