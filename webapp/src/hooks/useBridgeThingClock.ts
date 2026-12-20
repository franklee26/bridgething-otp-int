import { useEffect, useRef, useState } from 'react';
import {
  attachBridgeThing,
  formatClockFromState,
  type BridgeThingTimeState,
} from '../services/bridgething';

export interface BridgeThingRuntime {
  clockText: string;
  ambientLevel: number | null;
}

export function useBridgeThingRuntime(): BridgeThingRuntime {
  const timeStateRef = useRef<BridgeThingTimeState | null>(null);
  const [clockText, setClockText] = useState<string>(() =>
    formatClockFromState(Date.now(), null),
  );
  const [ambientLevel, setAmbientLevel] = useState<number | null>(null);

  useEffect(() => {
    const tick = () => {
      const next = formatClockFromState(Date.now(), timeStateRef.current);
      setClockText((prev) => (prev === next ? prev : next));
    };

    const detach = attachBridgeThing({
      onTimeSync: (ts) => {
        timeStateRef.current = ts;
        tick();
      },
      onAmbientLight: (level) => {
        setAmbientLevel((prev) => (prev === level ? prev : level));
      },
    });

    const intervalId = window.setInterval(tick, 1000);
    return () => {
      window.clearInterval(intervalId);
      detach();
    };
  }, []);

  return { clockText, ambientLevel };
}
