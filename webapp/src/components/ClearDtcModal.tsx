import { memo } from 'react';

interface ClearDtcModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ClearDtcModal = memo(function ClearDtcModal({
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
        <h3 id="clearModalTitle">Clear Trouble Codes?</h3>
        <p>
          Erases stored and pending fault codes, turns off the Check Engine
          Light, and clears Freeze Frame data.
        </p>
        <div className="dtc-actions modal-actions">
          <button
            type="button"
            className="action-btn btn-neutral"
            onClick={onCancel}
          >
            CANCEL
          </button>
          <button
            type="button"
            className="action-btn btn-danger"
            onClick={onConfirm}
          >
            CLEAR CODES
          </button>
        </div>
      </div>
    </div>
  );
});
