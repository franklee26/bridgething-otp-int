import { memo, useLayoutEffect, useRef } from 'react';
import type {
  FloatRingBuffer,
  TelemetryStore,
} from '../services/telemetryStore';
import { clamp } from '../utils/format';

interface O2OscilloscopeProps {
  telemetryStore: TelemetryStore;
  nightMode: boolean;
}

const LOGICAL_W = 448;
const LOGICAL_H = 132;

function drawScope(
  canvas: HTMLCanvasElement,
  s1: FloatRingBuffer,
  s2: FloatRingBuffer,
  nightMode: boolean,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = LOGICAL_W;
  const h = LOGICAL_H;

  ctx.save();
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const gutter = 48;
  const padV = 12;
  const plotW = w - gutter - 8;
  const plotH = h - padV * 2;

  // Grid lines at 0.2V and 0.8V
  ctx.strokeStyle = '#192436';
  ctx.lineWidth = 1;
  for (const v of [0.2, 0.8]) {
    const y = h - padV - v * plotH;
    ctx.beginPath();
    ctx.moveTo(gutter, y);
    ctx.lineTo(w - 6, y);
    ctx.stroke();
  }

  // Dashed stoichiometric reference at 0.45V
  ctx.save();
  ctx.strokeStyle = '#3b4c66';
  ctx.setLineDash([5, 4]);
  const yStoich = h - padV - 0.45 * plotH;
  ctx.beginPath();
  ctx.moveTo(gutter, yStoich);
  ctx.lineTo(w - 6, yStoich);
  ctx.stroke();
  ctx.restore();

  // Left axis divider & clean 12px bold labels
  ctx.strokeStyle = '#223047';
  ctx.beginPath();
  ctx.moveTo(gutter - 5, 4);
  ctx.lineTo(gutter - 5, h - 4);
  ctx.stroke();

  ctx.fillStyle = '#94a3b8';
  ctx.font = '700 12px "SF Mono", "JetBrains Mono", Menlo, monospace';
  ctx.fillText('1.0V', 6, 17);
  ctx.fillText('0.45', 6, yStoich + 4);
  ctx.fillText('0.0V', 6, h - 7);

  if (s1.length === 0 && s2.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '700 12px "SF Mono", "JetBrains Mono", Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('AWAITING O2 SAMPLES...', gutter + plotW / 2, h / 2 + 4);
    ctx.restore();
    return;
  }

  const plotLine = (buf: FloatRingBuffer, color: string, width: number) => {
    const len = buf.length;
    if (len === 0) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    const denom = len > 1 ? len - 1 : 1;
    for (let i = 0; i < len; i++) {
      const x = gutter + (i / denom) * plotW;
      const y = h - padV - clamp(buf.at(i), 0, 1) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };

  plotLine(s2, '#10b981', 2.5);
  plotLine(s1, nightMode ? '#e06c3a' : '#00d8ff', 3.0);
  ctx.restore();
}

export const O2Oscilloscope = memo(function O2Oscilloscope({
  telemetryStore,
  nightMode,
}: O2OscilloscopeProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let lastO2Version = -1;

    const paint = () => {
      const cur = canvasRef.current;
      if (!cur) return;
      if (telemetryStore.o2Version === lastO2Version) return;
      lastO2Version = telemetryStore.o2Version;
      drawScope(cur, telemetryStore.o2B1S1, telemetryStore.o2B1S2, nightMode);
    };

    // Draw synchronously on initial mount or nightMode toggle so tab switches never flash blank
    paint();

    // TelemetryStore already coalesces subscriber callbacks on requestAnimationFrame
    return telemetryStore.subscribe(paint);
  }, [telemetryStore, nightMode]);

  return (
    <div className="scope-canvas-wrap">
      <canvas
        ref={canvasRef}
        width={LOGICAL_W * 2}
        height={LOGICAL_H * 2}
        aria-label="Dual-Bank O2 Sensor Oscilloscope"
      />
    </div>
  );
});
