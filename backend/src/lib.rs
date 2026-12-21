pub mod obd;
pub mod protocol;
pub mod scheduler;
pub mod server;
mod state;
pub mod transport;

use std::{net::SocketAddr, path::PathBuf, time::Duration};

use clap::{Args, Parser, Subcommand, ValueEnum};
use obd::{
    dtc,
    elm327::{self, Elm327},
    pids, toyota,
};
use transport::{Capture, TransportError, ble, mock::Scenario, normalize_mac};

#[derive(Parser)]
#[command(name = "obd2d", version, about = "BridgeThing OBD-II telemetry daemon")]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Serve live telemetry via WebSocket.
    Serve(ServeOptions),
    /// Scan BLE, optionally inspect GATT and issue read-only diagnostics.
    Probe(ProbeOptions),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum TransportMode {
    Auto,
    Ble,
    Rfcomm,
}

fn adapter_name(value: &str) -> Result<String, String> {
    if value
        .strip_prefix("hci")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        Ok(value.into())
    } else {
        Err("expected an adapter name such as hci0".into())
    }
}

#[derive(Args, Debug)]
pub struct ServeOptions {
    #[arg(long, default_value = "127.0.0.1:8895")]
    pub bind: SocketAddr,
    /// Simulate an ELM327 and vehicle instead of opening Bluetooth.
    #[arg(long)]
    pub mock: bool,
    #[arg(long, value_enum, default_value = "fault")]
    pub scenario: Scenario,
    #[arg(long, value_enum, default_value = "auto")]
    pub transport: TransportMode,
    #[arg(long, value_name = "MAC", value_parser = normalize_mac)]
    pub device: Option<String>,
    /// Last working adapter (Linux: /var/lib/obd2d/last_device.json; otherwise or in mock mode: disabled).
    #[arg(long, value_name = "PATH")]
    pub state_file: Option<PathBuf>,
    #[arg(long, default_value = "hci0", value_parser = adapter_name)]
    pub adapter: String,
    /// Append timestamped TX and RX lines to this file.
    #[arg(long, value_name = "PATH")]
    pub capture: Option<PathBuf>,
}

#[derive(Args)]
pub struct ProbeOptions {
    #[arg(long, default_value = "hci0", value_parser = adapter_name)]
    pub adapter: String,
    /// Inspect this device directly; implies --connect.
    #[arg(long, value_parser = normalize_mac)]
    pub mac: Option<String>,
    /// After scanning, inspect the best matching OBD-II device.
    #[arg(long)]
    pub connect: bool,
    #[arg(long, default_value_t = 8, value_name = "SECS", value_parser = clap::value_parser!(u64).range(1..=300))]
    pub timeout: u64,
    #[arg(long, value_name = "PATH")]
    pub capture: Option<PathBuf>,
}

pub async fn probe(options: ProbeOptions) -> Result<(), TransportError> {
    let mac = match options.mac {
        Some(mac) => mac,
        None => {
            let devices =
                ble::scan_ble_devices(&options.adapter, Duration::from_secs(options.timeout))
                    .await?;
            println!("{} BLE device(s) on {}", devices.len(), options.adapter);
            for device in &devices {
                let rssi = device
                    .rssi
                    .map_or_else(|| "unknown".into(), |v| format!("{v} dBm"));
                println!(
                    "{}  {:?}  RSSI: {}  services: [{}]",
                    device.mac,
                    device.name,
                    rssi,
                    device.service_uuids.join(", ")
                );
            }
            if !options.connect {
                return Ok(());
            }
            ble::best_candidate(&devices)
                .ok_or_else(|| {
                    TransportError::Adapter(
                        "No OBD-II device found; specify --mac to inspect a device".into(),
                    )
                })?
                .mac
                .clone()
        }
    };
    let capture = Capture::open(options.capture.as_deref()).await?;
    println!("Connecting to {mac}");
    let transport = ble::connect(&options.adapter, &mac, true).await?;
    let mut elm = Elm327::new(transport, capture);
    let result = probe_commands(&mut elm).await;
    elm.transport.disconnect().await;
    result
}

async fn probe_commands(elm: &mut Elm327) -> Result<(), TransportError> {
    let mut protocol_detail = None;
    // ATSP0 does not identify the vehicle protocol until the first OBD request.
    for cmd in [
        "ATZ", "ATI", "ATE0", "ATL0", "ATS0", "ATSP0", "ATRV", "0100", "0120", "0140", "ATDP",
        "03", "07", "0A", "020200",
    ] {
        let raw = elm.raw(cmd).await?;
        println!("{cmd}  raw: {raw:?}");
        let frames = elm327::frames(cmd, &raw);
        let decoded = if cmd.starts_with("01") {
            let mut pids: Vec<_> = pids::supported_pids(&frames).into_iter().collect();
            pids.sort_unstable();
            format!("supported PIDs: {pids:02X?}")
        } else if let Some((_, category)) =
            dtc::DTC_MODES.into_iter().find(|(mode, _)| cmd == *mode)
        {
            let codes = dtc::decode_codes(&frames, category, false);
            let names: Vec<_> = codes
                .iter()
                .map(|e| format!("{}: {}", e.code, e.title))
                .collect();
            format!("{category:?}: [{}]", names.join(", "))
        } else if cmd == "020200" {
            format!(
                "frame 00 trigger: {}",
                dtc::trigger_dtc(&frames).as_deref().unwrap_or("none")
            )
        } else {
            elm327::clean_lines(cmd, &raw).join(" ")
        };
        println!("  {decoded}");
        if cmd == "ATDP" {
            protocol_detail = Some(decoded);
        }
    }
    println!("Toyota ATF");
    let temperature = |c: f32| format!("{:.1} °F ({c:.1} °C)", c * 1.8 + 32.);
    for source in toyota::diagnostic_sources(protocol_detail.as_deref()) {
        let header = source.header.unwrap_or("default");
        let cmd = source.kind.command();
        let reading = toyota::poll_atf(elm, source).await?;
        println!("{header} {cmd}  raw: {:?}", reading.raw);
        if let (Some(cmd), Some(raw)) = (source.converter_cmd, reading.converter_raw) {
            println!("{header} {cmd}  raw: {raw:?}");
        }
        if let Some(pan) = reading.pan_c {
            println!(
                "  Pan: {}  Converter: {}",
                temperature(pan),
                reading
                    .converter_c
                    .map_or_else(|| "n/a".into(), temperature)
            );
        }
    }
    Ok(())
}
