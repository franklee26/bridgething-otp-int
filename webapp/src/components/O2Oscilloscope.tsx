import { useLayoutEffect, useRef } from 'react';
import type { O2History } from '../types/obd';
import { clamp } from '../utils/format';

interface O2OscilloscopeProps {
  o2History: O2History;
  nightMode: boolean;
}

const LOGICAL_W = 448;
const LOGICAL_H = 132;

function drawScope(
  canvas: HTMLCanvasElement,
  o2History: O2History,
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

  const s1 = o2History.b1s1;
  const s2 = o2History.b1s2;

  if (s1.length === 0 && s2.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '700 12px "SF Mono", "JetBrains Mono", Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('AWAITING O2 SAMPLES...', gutter + plotW / 2, h / 2 + 4);
    ctx.restore();
    return;
  }

  const plotLine = (arr: number[], color: string, width: number) => {
    if (arr.length === 0) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    const denom = Math.max(1, arr.length - 1);
    for (let i = 0; i < arr.length; i++) {
      const x = gutter + (i / denom) * plotW;
      const y = h - padV - clamp(arr[i], 0, 1) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };

  plotLine(s2, '#10b981', 2.5);
  plotLine(s1, nightMode ? '#e06c3a' : '#00d8ff', 3.0);
  ctx.restore();
}

export function O2Oscilloscope({ o2History, nightMode }: O2OscilloscopeProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const hasDrawnRef = useRef(false);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Draw synchronously on initial mount so tab switch never flashes blank
    if (!hasDrawnRef.current) {
      hasDrawnRef.current = true;
      drawScope(canvas, o2History, nightMode);
      return;
    }

    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      if (canvasRef.current) {
        drawScope(canvasRef.current, o2History, nightMode);
      }
    });

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [o2History, nightMode]);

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
}
