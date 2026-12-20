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
  return (c * 9) / 5 + 32;
}

export function kpaToPsi(kpa: number | null): number | null {
  if (kpa === null || !Number.isFinite(kpa)) return null;
  return kpa * 0.1450377;
}

export function gsToLbMin(gs: number | null): number | null {
  if (gs === null || !Number.isFinite(gs)) return null;
  return gs * 0.13227736;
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

export function transportShortLabel(transport: TransportKind): string {
  switch (transport) {
    case 'ble_gatt':
      return 'BLE';
    case 'rfcomm_spp':
      return 'SPP';
    case 'mock':
      return 'SIM';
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
      return 'INITIALIZING';
    case 'connected':
      return 'CONNECTED';
    case 'error':
      return 'ERROR';
    case 'disconnected':
    default:
      return 'DISCONNECTED';
  }
}

export function topBarChipLabel(
  daemonConnected: boolean,
  conn: ConnectionInfo,
  pollHzOverride?: number,
): string {
  if (!daemonConnected) return 'OFFLINE';
  const hz = pollHzOverride !== undefined ? pollHzOverride : conn.pollHz;
  switch (conn.status) {
    case 'connected':
      return hz > 0 ? `${Math.round(hz)} Hz` : 'LIVE';
    case 'scanning':
      return 'SCAN...';
    case 'connecting':
      return 'LINK...';
    case 'initializing':
      return 'INIT...';
    case 'error':
      return 'ERROR';
    case 'disconnected':
    default:
      return 'NO LINK';
  }
}

export function shortProtocolLabel(conn: ConnectionInfo): string {
  const proto = conn.protocol ?? '';
  const detail = conn.protocolDetail ?? '';
  const combined = `${proto} ${detail}`;

  if (/15765|CAN/i.test(combined)) {
    const baudMatch = combined.match(/(\d{3})\s*k/i);
    return baudMatch ? `CAN ${baudMatch[1]}k` : 'CAN';
  }
  if (/9141|14230|KWP/i.test(combined)) {
    return 'K-LINE';
  }
  if (/1850/i.test(combined)) {
    return 'J1850';
  }
  if (conn.transport === 'mock') {
    return 'SIM';
  }
  if (proto) {
    return proto.length > 14 ? proto.slice(0, 14) : proto;
  }
  return 'OBD-II';
}

export function shortAdapterName(conn: ConnectionInfo): string {
  const raw = conn.adapterName?.trim();
  if (!raw) return 'ELM327';
  return raw.length > 18 ? raw.slice(0, 18) : raw;
}
