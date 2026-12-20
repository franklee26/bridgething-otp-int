use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::fs::{self, File};
use tokio::io::AsyncWriteExt;
use tracing::{debug, warn};

use crate::{ServeOptions, protocol::TransportKind, transport::normalize_mac};

impl ServeOptions {
    pub(crate) fn state_path(&self) -> Option<PathBuf> {
        #[cfg(target_os = "linux")]
        if !self.mock && self.state_file.is_none() {
            return Some("/var/lib/obd2d/last_device.json".into());
        }
        self.state_file.clone()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SavedDevice {
    pub mac: String,
    pub name: Option<String>,
    pub transport: TransportKind,
}

impl SavedDevice {
    fn normalized(mut self) -> Option<Self> {
        if self.transport == TransportKind::Mock {
            return None;
        }
        self.mac = normalize_mac(&self.mac).ok()?;
        Some(self)
    }
}

pub(crate) struct DeviceState {
    path: Option<PathBuf>,
    pub remembered: Option<SavedDevice>,
    pending_write: bool,
}

impl DeviceState {
    pub async fn load(path: Option<PathBuf>) -> Self {
        let remembered = match &path {
            None => None,
            Some(path) => match fs::read(path).await {
                Ok(bytes) => {
                    let device = serde_json::from_slice::<SavedDevice>(&bytes)
                        .ok()
                        .and_then(SavedDevice::normalized);
                    if device.is_none() {
                        warn!(path = %path.display(), "Ignoring invalid saved OBD-II adapter");
                    }
                    device
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    debug!(path = %path.display(), "No saved OBD-II adapter");
                    None
                }
                Err(err) => {
                    warn!(path = %path.display(), "Cannot read saved OBD-II adapter: {err}");
                    None
                }
            },
        };
        Self {
            path,
            remembered,
            pending_write: false,
        }
    }

    pub async fn save(&mut self, device: SavedDevice) -> io::Result<()> {
        let Some(device) = device.normalized() else {
            return Ok(());
        };
        if !self.pending_write && self.remembered.as_ref() == Some(&device) {
            return Ok(());
        }
        let result = match &self.path {
            Some(path) => write_atomic(path, &device).await,
            None => Ok(()),
        };
        // A read-only or temporarily unavailable disk must not prevent fast reconnects.
        self.pending_write = result.is_err();
        self.remembered = Some(device);
        result
    }

    pub async fn clear(&mut self) -> io::Result<()> {
        self.remembered = None;
        self.pending_write = false;
        let Some(path) = &self.path else {
            return Ok(());
        };
        match fs::remove_file(path).await {
            Ok(()) => sync_parent(path).await,
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }
}

fn parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

async fn sync_parent(path: &Path) -> io::Result<()> {
    // Persist the directory entry as well as the file contents across power loss.
    #[cfg(unix)]
    File::open(parent_dir(path)).await?.sync_all().await?;
    Ok(())
}

async fn write_atomic(path: &Path, device: &SavedDevice) -> io::Result<()> {
    fs::create_dir_all(parent_dir(path)).await?;
    let mut tmp = path.to_path_buf();
    tmp.as_mut_os_string()
        .push(format!(".tmp.{}", std::process::id()));
    let mut file = match File::create_new(&tmp).await {
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            // A previous boot may have left an incomplete file with the same PID.
            fs::remove_file(&tmp).await?;
            File::create_new(&tmp).await?
        }
        other => other?,
    };
    let result = async {
        file.write_all(&serde_json::to_vec(device)?).await?;
        file.flush().await?;
        file.sync_all().await?;
        drop(file);
        fs::rename(&tmp, path).await
    }
    .await;
    if let Err(err) = result {
        let _ = fs::remove_file(tmp).await;
        return Err(err);
    }
    sync_parent(path).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cli, Command};
    use clap::Parser;

    fn device() -> SavedDevice {
        SavedDevice {
            mac: "00:1D:A5:68:98:8B".into(),
            name: Some("Veepeak OBDCheck BLE+".into()),
            transport: TransportKind::BleGatt,
        }
    }

    #[test]
    fn persistence_defaults_are_device_only() {
        let Command::Serve(mut options) = Cli::parse_from(["obd2d", "serve", "--mock"]).command
        else {
            unreachable!()
        };
        assert_eq!(options.state_path(), None);
        options.mock = false;
        #[cfg(target_os = "linux")]
        assert_eq!(
            options.state_path(),
            Some("/var/lib/obd2d/last_device.json".into())
        );
        #[cfg(not(target_os = "linux"))]
        assert_eq!(options.state_path(), None);
    }

    #[tokio::test]
    async fn round_trip_normalizes_mac_and_clear_is_idempotent() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("nested/last_device.json");
        let mut state = DeviceState::load(Some(path.clone())).await;
        assert!(state.remembered.is_none());
        let mut saved = device();
        saved.mac.make_ascii_lowercase();
        state.save(saved).await.unwrap();
        let mut loaded = DeviceState::load(Some(path.clone())).await;
        assert_eq!(loaded.remembered, Some(device()));
        loaded.clear().await.unwrap();
        assert!(!path.exists());
        assert!(loaded.remembered.is_none());
        loaded.clear().await.unwrap();
    }

    #[tokio::test]
    async fn overwrite_replaces_the_file_without_modifying_the_old_inode() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("last_device.json");
        let previous = dir.path().join("previous");
        let mut state = DeviceState::load(Some(path.clone())).await;
        state.save(device()).await.unwrap();
        fs::hard_link(&path, &previous).await.unwrap();
        let tmp = dir
            .path()
            .join(format!("last_device.json.tmp.{}", std::process::id()));
        fs::write(&tmp, b"{").await.unwrap();
        let next = SavedDevice {
            mac: "FE:00:AB:CD:01:02".into(),
            name: None,
            transport: TransportKind::RfcommSpp,
        };
        state.save(next.clone()).await.unwrap();
        assert_eq!(DeviceState::load(Some(path)).await.remembered, Some(next));
        assert_eq!(
            DeviceState::load(Some(previous)).await.remembered,
            Some(device())
        );
        assert!(!tmp.exists());
    }

    #[tokio::test]
    async fn unchanged_reconnect_preserves_original_bytes() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("last_device.json");
        let original = serde_json::to_vec_pretty(&device()).unwrap();
        fs::write(&path, &original).await.unwrap();
        let mut state = DeviceState::load(Some(path.clone())).await;
        state.save(device()).await.unwrap();
        assert_eq!(fs::read(&path).await.unwrap(), original);
    }

    #[tokio::test]
    async fn ignores_corruption_invalid_addresses_and_mock_devices() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("last_device.json");
        for json in [
            "{",
            r#"{"mac":"not a MAC","transport":"ble_gatt"}"#,
            r#"{"mac":"FE:00:AB:CD:01:02","transport":"mock"}"#,
        ] {
            fs::write(&path, json).await.unwrap();
            assert!(
                DeviceState::load(Some(path.clone()))
                    .await
                    .remembered
                    .is_none()
            );
        }
    }
}
