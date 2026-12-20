import { useEffect, useRef } from 'react';
import type { ViewId } from '../types/obd';

export interface HardwareInputHandlers {
  onSwitchView: (view: ViewId) => void;
  onToggleNight: () => void;
  onBack: () => void;
  onEnter: () => void;
  onRotateDial: (dir: 1 | -1) => void;
}

const WHEEL_THRESHOLD_PX = 16;
const WHEEL_COOLDOWN_MS = 65;
const WHEEL_IDLE_RESET_MS = 180;

/**
 * Maps Spotify Car Thing hardware controls (meson-g12a-superbird.dts) + desktop
 * keyboard/wheel equivalents:
 *  - Keys '1'..'4': switch views
 *  - Key 'm'/'M': toggle Night Amber mode (ignores key repeat for launcher hold)
 *  - Key 'Escape': close modal or return to Cockpit
 *  - Key 'Enter': confirm modal / connect BLE / jump to Freeze Frame
 *  - Wheel (both REL_HWHEEL deltaX and mouse deltaY): 1 detent = 1 rotary step
 */
export function useHardwareInput(handlers: HardwareInputHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    let wheelAcc = 0;
    let lastWheelEventAt = 0;
    let lastStepAt = 0;

    const handleKeyDown = (e: KeyboardEvent) => {
      const h = handlersRef.current;

      if (e.key === '1') {
        e.preventDefault();
        h.onSwitchView('cockpit');
      } else if (e.key === '2') {
        e.preventDefault();
        h.onSwitchView('sensors');
      } else if (e.key === '3') {
        e.preventDefault();
        h.onSwitchView('codes');
      } else if (e.key === '4') {
        e.preventDefault();
        h.onSwitchView('freeze');
      } else if (e.key === 'm' || e.key === 'M') {
        if (!e.repeat) {
          e.preventDefault();
          h.onToggleNight();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        h.onBack();
      } else if (e.key === 'Enter') {
        if (!e.repeat) {
          e.preventDefault();
          h.onEnter();
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        h.onRotateDial(1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        h.onRotateDial(-1);
      }
    };

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const raw = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (raw === 0) return;

      const now = performance.now();
      if (now - lastWheelEventAt > WHEEL_IDLE_RESET_MS) {
        wheelAcc = 0;
      }
      lastWheelEventAt = now;

      // Discrete line/page wheel ticks count as a full detent immediately
      const normalized =
        e.deltaMode !== 0 ? Math.sign(raw) * WHEEL_THRESHOLD_PX : raw;
      wheelAcc += normalized;

      if (Math.abs(wheelAcc) >= WHEEL_THRESHOLD_PX) {
        if (now - lastStepAt >= WHEEL_COOLDOWN_MS) {
          const dir: 1 | -1 = wheelAcc > 0 ? 1 : -1;
          lastStepAt = now;
          wheelAcc = 0;
          handlersRef.current.onRotateDial(dir);
        } else {
          // Absorb mechanical bounce / trackpad momentum during cooldown
          wheelAcc = 0;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('wheel', handleWheel);
    };
  }, []);
}
