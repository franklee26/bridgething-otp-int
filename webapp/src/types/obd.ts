export type ConnectionStatus =
  | 'disconnected'
  | 'scanning'
  | 'connecting'
  | 'initializing'
  | 'connected'
  | 'error';

export type TransportKind = 'ble_gatt' | 'rfcomm_spp' | 'mock';
export type DtcCategory = 'stored' | 'pending' | 'permanent';
export type ViewId = 'cockpit' | 'sensors' | 'codes' | 'freeze';

export const VIEW_ORDER: readonly ViewId[] = [
  'cockpit',
  'sensors',
  'codes',
  'freeze',
] as const;

export interface ConnectionInfo {
  status: ConnectionStatus;
  transport: TransportKind;
  adapterName: string | null;
  adapterMac: string | null;
  rememberedMac?: string | null;
  serviceUuid: string | null;
  protocol: string | null;
  protocolDetail: string | null;
  supportedPidCount: number;
  pollHz: number;
  daemonUrl: string;
  error: string | null;
}

export interface Telemetry {
  rpm: number | null;
  speedMph: number | null;
  speedKph: number | null;
  engineLoadPct: number | null;
  coolantTempC: number | null;
  transTempC: number | null;
  transConverterTempC: number | null;
  transTempPid: string | null;
  stftB1Pct: number | null;
  ltftB1Pct: number | null;
  mapKpa: number | null;
  timingAdvanceDeg: number | null;
  intakeTempC: number | null;
  mafGs: number | null;
  throttlePct: number | null;
  o2B1S1V: number | null;
  o2B1S2V: number | null;
  lambda: number | null;
  baroKpa: number | null;
  voltageV: number | null;
  voltageSource: string | null;
  fuelSystemStatus: string | null;
  milOn: boolean;
  dtcCount: number;
}

export interface O2History {
  b1s1: number[];
  b1s2: number[];
}

export interface O2Delta {
  b1s1: number[];
  b1s2: number[];
}

export interface DtcEntry {
  code: string;
  category: DtcCategory;
  statusLabel: string;
  system: string;
  title: string;
  description: string;
  causes: string[];
  hasFreezeFrame: boolean;
}

export interface FreezeFrameEntry {
  label: string;
  pidHex: string;
  value: string;
  unit: string;
  note: string;
  anomaly: boolean;
}

export interface FreezeFrame {
  triggerDtc: string;
  statusLabel: string;
  summary: string;
  entries: FreezeFrameEntry[];
}

export interface ScannedDevice {
  mac: string;
  name: string;
  rssi: number | null;
  transport: 'ble_gatt' | 'rfcomm_spp';
  connected: boolean;
}

export type ServerMessage =
  | {
      type: 'snapshot';
      tsMs: number;
      connection: ConnectionInfo;
      telemetry: Telemetry;
      o2History: O2History;
      dtcs: DtcEntry[];
      freezeFrame: FreezeFrame | null;
    }
  | {
      type: 'telemetry';
      tsMs: number;
      pollHz: number;
      telemetry: Telemetry;
      o2Delta: O2Delta;
    }
  | {
      type: 'connection';
      tsMs: number;
      connection: ConnectionInfo;
    }
  | {
      type: 'diagnostics';
      tsMs: number;
      dtcs: DtcEntry[];
      freezeFrame: FreezeFrame | null;
    }
  | { type: 'scan_result'; devices: ScannedDevice[] }
  | { type: 'command_ack'; command: string; ok: boolean; message: string };

export type ClientCommand =
  | { type: 'set_view'; view: ViewId }
  | { type: 'refresh_dtcs' }
  | { type: 'clear_dtcs' }
  | { type: 'scan_devices' }
  | { type: 'connect_device'; mac: string | null }
  | { type: 'set_mock_scenario'; scenario: 'fault' | 'healthy' | 'hot' };

export const EMPTY_TELEMETRY: Telemetry = {
  rpm: null,
  speedMph: null,
  speedKph: null,
  engineLoadPct: null,
  coolantTempC: null,
  transTempC: null,
  transConverterTempC: null,
  transTempPid: null,
  stftB1Pct: null,
  ltftB1Pct: null,
  mapKpa: null,
  timingAdvanceDeg: null,
  intakeTempC: null,
  mafGs: null,
  throttlePct: null,
  o2B1S1V: null,
  o2B1S2V: null,
  lambda: null,
  baroKpa: null,
  voltageV: null,
  voltageSource: null,
  fuelSystemStatus: null,
  milOn: false,
  dtcCount: 0,
};

export const EMPTY_O2_HISTORY: O2History = {
  b1s1: [],
  b1s2: [],
};

export function createDefaultConnection(daemonUrl: string): ConnectionInfo {
  return {
    status: 'disconnected',
    transport: 'ble_gatt',
    adapterName: null,
    adapterMac: null,
    rememberedMac: null,
    serviceUuid: null,
    protocol: null,
    protocolDetail: null,
    supportedPidCount: 0,
    pollHz: 0,
    daemonUrl,
    error: null,
  };
}
