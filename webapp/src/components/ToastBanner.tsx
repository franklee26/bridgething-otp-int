import { memo } from 'react';
import type { ToastNotice } from '../hooks/useObdTelemetry';

interface ToastBannerProps {
  toast: ToastNotice | null;
  onDismiss: () => void;
}

export const ToastBanner = memo(function ToastBanner({
  toast,
  onDismiss,
}: ToastBannerProps) {
  if (!toast) return null;

  return (
    <button
      type="button"
      className={`ct-toast ${toast.ok ? 'ok' : 'err'}`}
      onClick={onDismiss}
      role="status"
      aria-live="polite"
    >
      <span className="ct-toast-dot">{toast.ok ? '✓' : '▲'}</span>
      <span className="ct-toast-msg">{toast.message}</span>
    </button>
  );
});
