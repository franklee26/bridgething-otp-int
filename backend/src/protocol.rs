use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ServerMessage {
    Snapshot(Arc<Snapshot>),
    Telemetry {
        ts_ms: u64,
        poll_hz: f32,
        telemetry: Telemetry,
        o2_delta: O2History,
    },
    Connection {
        ts_ms: u64,
        connection: ConnectionInfo,
    },
    Diagnostics {
        ts_ms: u64,
        dtcs: Arc<Vec<DtcEntry>>,
        freeze_frame: Arc<Option<FreezeFrame>>,
    },
    ScanResult {
        devices: Vec<ScannedDevice>,
    },
    CommandAck {
        command: String,
        ok: bool,
        message: String,
    },
}

impl ServerMessage {
    pub fn ack(command: &str, ok: bool, message: impl Into<String>) -> Self {
        Self::CommandAck {
            command: command.into(),
            ok,
            message: message.into(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    SetView { view: String },
    RefreshDtcs,
    ClearDtcs,
    ScanDevices,
    ConnectDevice { mac: Option<String> },
    SetMockScenario { scenario: String },
}

impl ClientMessage {
    pub fn name(&self) -> &'static str {
        match self {
            Self::SetView { .. } => "set_view",
            Self::RefreshDtcs => "refresh_dtcs",
            Self::ClearDtcs => "clear_dtcs",
            Self::ScanDevices => "scan_devices",
            Self::ConnectDevice { .. } => "connect_device",
            Self::SetMockScenario { .. } => "set_mock_scenario",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Disconnected,
    Scanning,
    Connecting,
    Initializing,
    Connected,
    Error,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    #[default]
    BleGatt,
    RfcommSpp,
    Mock,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScannedDevice {
    pub mac: String,
    pub name: String,
    pub rssi: Option<i16>,
    pub transport: TransportKind,
    pub connected: bool,
    #[serde(skip)]
    pub service_uuids: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub ts_ms: u64,
    pub connection: ConnectionInfo,
    pub telemetry: Telemetry,
    pub o2_history: O2History,
    pub dtcs: Arc<Vec<DtcEntry>>,
    pub freeze_frame: Arc<Option<FreezeFrame>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub status: Status,
    pub transport: TransportKind,
    pub adapter_name: Option<String>,
    pub adapter_mac: Option<String>,
    #[serde(default)]
    pub remembered_mac: Option<String>,
    pub service_uuid: Option<String>,
    pub protocol: Option<String>,
    pub protocol_detail: Option<String>,
    pub supported_pid_count: usize,
    pub poll_hz: f32,
    pub daemon_url: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Telemetry {
    pub rpm: Option<f32>,
    pub speed_mph: Option<f32>,
    pub speed_kph: Option<f32>,
    pub engine_load_pct: Option<f32>,
    pub coolant_temp_c: Option<f32>,
    pub trans_temp_c: Option<f32>,
    pub trans_converter_temp_c: Option<f32>,
    pub trans_temp_pid: Option<String>,
    pub stft_b1_pct: Option<f32>,
    pub ltft_b1_pct: Option<f32>,
    pub map_kpa: Option<f32>,
    pub timing_advance_deg: Option<f32>,
    pub intake_temp_c: Option<f32>,
    pub maf_gs: Option<f32>,
    pub throttle_pct: Option<f32>,
    pub o2_b1_s1_v: Option<f32>,
    pub o2_b1_s2_v: Option<f32>,
    pub lambda: Option<f32>,
    pub baro_kpa: Option<f32>,
    pub voltage_v: Option<f32>,
    pub voltage_source: Option<String>,
    pub fuel_system_status: Option<String>,
    pub mil_on: bool,
    pub dtc_count: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct O2History {
    pub b1s1: Vec<f32>,
    pub b1s2: Vec<f32>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Stored,
    Pending,
    Permanent,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DtcEntry {
    pub code: String,
    pub category: Category,
    pub status_label: String,
    pub system: String,
    pub title: String,
    pub description: String,
    pub causes: Vec<String>,
    pub has_freeze_frame: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FreezeFrame {
    pub trigger_dtc: String,
    pub status_label: String,
    pub summary: String,
    pub entries: Vec<FreezeFrameEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FreezeFrameEntry {
    pub label: String,
    pub pid_hex: String,
    pub value: String,
    pub unit: String,
    pub note: String,
    pub anomaly: bool,
}
