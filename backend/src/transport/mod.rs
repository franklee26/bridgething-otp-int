pub mod ble;
pub mod mock;
pub mod rfcomm;

use std::{io, path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use thiserror::Error;
use tokio::fs::{File, OpenOptions};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

use crate::protocol::{TransportKind, now_ms};
use mock::Scenario;

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("{0}")]
    Io(#[from] io::Error),
    #[cfg(target_os = "linux")]
    #[error("BlueZ: {0}")]
    Bus(#[from] zbus::Error),
    #[error("timed out waiting for {0}")]
    Timeout(&'static str),
    #[error("Bluetooth connection closed")]
    Disconnected,
    #[error("No OBD-II adapter found")]
    NoAdapter,
    #[error("Bluetooth requires Linux and BlueZ; use `obd2d serve --mock` on this platform")]
    Unsupported,
    #[error("expected a Bluetooth MAC address such as 00:11:22:33:44:55")]
    InvalidMac,
    #[error("{0}")]
    Adapter(String),
}

#[derive(Debug, Clone)]
pub struct TransportMeta {
    pub transport: TransportKind,
    pub name: Option<String>,
    pub mac: Option<String>,
    pub service_uuid: Option<String>,
}

#[async_trait]
pub trait ObdTransport: Send {
    async fn send_command(
        &mut self,
        cmd: &str,
        timeout: Duration,
    ) -> Result<String, TransportError>;
    fn meta(&self) -> TransportMeta;
    fn is_connected(&self) -> bool;

    fn partial_response(&self) -> &[u8] {
        &[]
    }

    async fn disconnect(&mut self) {}

    fn set_scenario(&mut self, _scenario: Scenario) -> bool {
        false
    }
}

pub fn parse_mac(mac: &str) -> Result<[u8; 6], TransportError> {
    let mut octets = [0; 6];
    let mut parts = mac.split(':');
    for octet in &mut octets {
        let part = parts.next().ok_or(TransportError::InvalidMac)?;
        if part.len() != 2 || !part.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(TransportError::InvalidMac);
        }
        *octet = u8::from_str_radix(part, 16).map_err(|_| TransportError::InvalidMac)?;
    }
    if parts.next().is_some() {
        return Err(TransportError::InvalidMac);
    }
    Ok(octets)
}

pub fn normalize_mac(mac: &str) -> Result<String, TransportError> {
    parse_mac(mac)?;
    Ok(mac.to_ascii_uppercase())
}

#[derive(Default, Clone)]
pub struct Capture(Option<Arc<Mutex<File>>>);

impl Capture {
    pub fn enabled(&self) -> bool {
        self.0.is_some()
    }

    pub async fn open(path: Option<&Path>) -> io::Result<Self> {
        let Some(path) = path else {
            return Ok(Self::default());
        };
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .await?;
        Ok(Self(Some(Arc::new(Mutex::new(file)))))
    }

    pub async fn record(&self, direction: &str, raw: &str) -> io::Result<()> {
        let Some(file) = &self.0 else {
            return Ok(());
        };
        let mut file = file.lock().await;
        let ts = now_ms();
        for line in raw.split_inclusive(['\r', '\n']) {
            let line = format!("{ts} {direction} {}\n", line.escape_default());
            file.write_all(line.as_bytes()).await?;
        }
        file.flush().await
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Default)]
struct ResponseBuffer(Vec<u8>);

#[cfg(any(target_os = "linux", test))]
impl ResponseBuffer {
    fn push(&mut self, chunk: &[u8]) -> Result<Option<String>, TransportError> {
        self.0.extend_from_slice(chunk);
        if self.0.len() > 64 * 1024 {
            return Err(TransportError::Adapter(
                "ELM327 response exceeds 64 KiB".into(),
            ));
        }
        let Some(end) = self.0.iter().position(|&b| b == b'>') else {
            return Ok(None);
        };
        let response = String::from_utf8_lossy(&self.0[..=end]).into_owned();
        self.0.drain(..=end);
        Ok(Some(response))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_mac_before_addressing_bluez() {
        assert_eq!(
            normalize_mac("fe:00:ab:cd:01:02").unwrap(),
            "FE:00:AB:CD:01:02"
        );
        for mac in [
            "",
            "12:34",
            "1:23:45:67:89:0a",
            "10:20:30:40:50:60:",
            "40:GG:00:00:00:AA",
        ] {
            assert!(parse_mac(mac).is_err());
        }
    }

    #[test]
    fn buffers_fragmented_prompts_and_limits_unterminated_data() {
        let mut buf = ResponseBuffer::default();
        assert!(buf.push(b"41 0").unwrap().is_none());
        assert_eq!(
            buf.push(b"C 2C 60\r>OK").unwrap().unwrap(),
            "41 0C 2C 60\r>"
        );
        assert_eq!(buf.push(b"\r>").unwrap().unwrap(), "OK\r>");
        assert!(buf.push(&vec![0; 65537]).is_err());
    }
}
