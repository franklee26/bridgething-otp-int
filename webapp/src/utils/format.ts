import type { ConnectionInfo, TransportKind } from '../types/obd';

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function normalizeZero(val: number, decimals = 1): number {
  const epsilon = Math.pow(10, -(decimals + 1)) * 5;
  return Math.abs(val) < epsilon ? 0 : val;
}

export function formatRpm(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return Math.round(val).toLocaleString('en-US');
}

export function formatInt(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return String(Math.round(val));
}

export function formatFixed(val: number | null, decimals: number): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const clean = normalizeZero(val, decimals);
  return clean.toFixed(decimals);
}

export function formatSignedFixed(val: number | null, decimals: number): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const clean = normalizeZero(val, decimals);
  const sign = clean >= 0 ? '+' : '';
  return `${sign}${clean.toFixed(decimals)}`;
}

export function celsiusToFahrenheit(c: number | null): number | null {
  if (c === null || !Number.isFinite(c)) return null;
  return Math.round((c * 9) / 5 + 32);
}

export function transportLabel(transport: TransportKind): string {
  switch (transport) {
    case 'ble_gatt':
      return 'BLE GATT';
    case 'rfcomm_spp':
      return 'BT RFCOMM';
    case 'mock':
      return 'MOCK SIM';
  }
}

export function connectionStatusLabel(
  daemonConnected: boolean,
  conn: ConnectionInfo,
): string {
  if (!daemonConnected) return 'DAEMON OFFLINE';
  switch (conn.status) {
    case 'scanning':
      return 'SCANNING BLE...';
    case 'connecting':
      return 'CONNECTING';
    case 'initializing':
      return 'INITIALIZING ELM327';
    case 'connected':
      return 'CONNECTED';
    case 'error':
      return 'ERROR';
    case 'disconnected':
    default:
      return 'DISCONNECTED';
  }
}

export function shortProtocolChip(conn: ConnectionInfo): string {
  const hz = conn.pollHz > 0 ? `${Math.round(conn.pollHz)} Hz` : 'LIVE';
  const proto = conn.protocol ?? '';
  const detail = conn.protocolDetail ?? '';
  const combined = `${proto} ${detail}`;

  if (/15765|CAN/i.test(combined)) {
    const baudMatch = combined.match(/(\d{3})\s*k/i);
    return baudMatch ? `CAN ${baudMatch[1]}k · ${hz}` : `CAN · ${hz}`;
  }
  if (/9141|14230|KWP/i.test(combined)) {
    return `K-LINE · ${hz}`;
  }
  if (/1850/i.test(combined)) {
    return `J1850 · ${hz}`;
  }
  if (conn.transport === 'mock') {
    return `SIM · ${hz}`;
  }
  if (proto) {
    const compact = proto.length > 12 ? proto.slice(0, 12) : proto;
    return `${compact} · ${hz}`;
  }
  return `OBD · ${hz}`;
}
