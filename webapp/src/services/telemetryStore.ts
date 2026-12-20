import {
  EMPTY_TELEMETRY,
  type O2Delta,
  type O2History,
  type Telemetry,
} from '../types/obd';

export const O2_HISTORY_CAP = 64;

/**
 * Fixed-capacity Float32 ring buffer for O2 waveform history.
 * Mutates in-place with zero per-frame array allocations.
 */
export class FloatRingBuffer {
  readonly data = new Float32Array(O2_HISTORY_CAP);
  private head = 0;
  private count = 0;

  get length(): number {
    return this.count;
  }

  replace(values: readonly number[]): void {
    const srcLen = values.length;
    const take = srcLen < O2_HISTORY_CAP ? srcLen : O2_HISTORY_CAP;
    const start = srcLen - take;
    for (let i = 0; i < take; i++) {
      const v = values[start + i];
      this.data[i] = typeof v === 'number' && Number.isFinite(v) ? v : 0;
    }
    this.head = 0;
    this.count = take;
  }

  append(values: readonly number[]): boolean {
    const n = values.length;
    if (n === 0) return false;
    if (n >= O2_HISTORY_CAP) {
      this.replace(values);
      return true;
    }
    for (let i = 0; i < n; i++) {
      const v = values[i];
      const clean = typeof v === 'number' && Number.isFinite(v) ? v : 0;
      if (this.count < O2_HISTORY_CAP) {
        this.data[(this.head + this.count) % O2_HISTORY_CAP] = clean;
        this.count += 1;
      } else {
        this.data[this.head] = clean;
        this.head = (this.head + 1) % O2_HISTORY_CAP;
      }
    }
    return true;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  at(index: number): number {
    return this.data[(this.head + index) % O2_HISTORY_CAP];
  }
}

export type TelemetryListener = () => void;

/**
 * Imperative 10 Hz telemetry store that drives DOM refs & canvas directly,
 * keeping React tree re-renders at 0 Hz during live driving telemetry.
 */
export class TelemetryStore {
  telemetry: Telemetry = EMPTY_TELEMETRY;
  pollHz = 0;
  o2Version = 0;
  readonly o2B1S1 = new FloatRingBuffer();
  readonly o2B1S2 = new FloatRingBuffer();

  private readonly listeners = new Set<TelemetryListener>();
  private rafId: number | null = null;

  subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  applySnapshot(
    telemetry: Telemetry,
    o2History: O2History,
    pollHz: number,
  ): void {
    this.telemetry = telemetry;
    this.pollHz = Number.isFinite(pollHz) ? pollHz : 0;
    this.o2B1S1.replace(o2History?.b1s1 ?? []);
    this.o2B1S2.replace(o2History?.b1s2 ?? []);
    this.o2Version += 1;
    this.scheduleNotify();
  }

  applyTelemetry(
    telemetry: Telemetry,
    o2Delta: O2Delta,
    pollHz: number,
  ): void {
    this.telemetry = telemetry;
    this.pollHz = Number.isFinite(pollHz) ? pollHz : 0;
    let o2Changed = false;
    if (o2Delta) {
      if (Array.isArray(o2Delta.b1s1) && this.o2B1S1.append(o2Delta.b1s1)) {
        o2Changed = true;
      }
      if (Array.isArray(o2Delta.b1s2) && this.o2B1S2.append(o2Delta.b1s2)) {
        o2Changed = true;
      }
    }
    if (o2Changed) {
      this.o2Version += 1;
    }
    this.scheduleNotify();
  }

  setPollHz(pollHz: number): void {
    const clean = Number.isFinite(pollHz) ? pollHz : 0;
    if (this.pollHz !== clean) {
      this.pollHz = clean;
      this.scheduleNotify();
    }
  }

  reset(): void {
    this.telemetry = EMPTY_TELEMETRY;
    this.pollHz = 0;
    this.o2B1S1.clear();
    this.o2B1S2.clear();
    this.o2Version += 1;
    this.scheduleNotify();
  }

  cancelPending(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private scheduleNotify(): void {
    if (this.rafId !== null || this.listeners.size === 0) return;
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      this.flush();
      return;
    }
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      this.flush();
    });
  }

  private flush(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
