use std::cmp::Reverse;

use crate::protocol::ScannedDevice;

#[cfg(target_os = "linux")]
pub(crate) use linux::adapter_address;
#[cfg(target_os = "linux")]
pub use linux::{connect, discover_candidate, scan_ble_devices};
#[cfg(not(target_os = "linux"))]
pub use stub::{connect, discover_candidate, scan_ble_devices};

#[derive(Debug)]
pub struct GattService {
    pub path: String,
    pub uuid: String,
    pub characteristics: Vec<GattCharacteristic>,
}

#[derive(Debug)]
pub struct GattCharacteristic {
    pub path: String,
    pub uuid: String,
    pub flags: Vec<String>,
}

impl GattCharacteristic {
    fn has(&self, flag: &str) -> bool {
        self.flags.iter().any(|value| value == flag)
    }
}

pub struct UartPair<'a> {
    pub service: &'a GattService,
    pub tx: &'a GattCharacteristic,
    pub rx: &'a GattCharacteristic,
}

fn uuid_key(uuid: &str) -> String {
    let uuid = uuid.to_ascii_lowercase();
    if let Some(short) = uuid
        .strip_prefix("0000")
        .and_then(|s| s.strip_suffix("-0000-1000-8000-00805f9b34fb"))
    {
        return short.into();
    }
    uuid.strip_suffix("-b5a3-f393-e0a9-e50e24dcca9e")
        .unwrap_or(&uuid)
        .into()
}

// Lower ranks win. The write (TX) and notify (RX) directions are from the host.
fn profile(uuid: &str) -> (u8, &'static str, &'static str) {
    match uuid_key(uuid).as_str() {
        "fff0" => (0, "fff2", "fff1"),
        "18f0" => (1, "2af1", "2af0"),
        "ffe0" => (2, "ffe1", "ffe1"),
        "6e400001" => (3, "6e400002", "6e400003"),
        _ => (4, "", ""),
    }
}

pub fn sort_by_signal(devices: &mut [ScannedDevice]) {
    devices.sort_by(|a, b| {
        (!a.connected, Reverse(a.rssi), a.mac.as_str()).cmp(&(
            !b.connected,
            Reverse(b.rssi),
            b.mac.as_str(),
        ))
    });
}

pub fn best_candidate(devices: &[ScannedDevice]) -> Option<&ScannedDevice> {
    const NAMES: &[&str] = &[
        "OBD",
        "ELM",
        "VEEPEAK",
        "VGATE",
        "IOS-VLINK",
        "CARISTA",
        "KONNWEI",
        "BAFX",
    ];
    devices
        .iter()
        .filter_map(|device| {
            let rank = device
                .service_uuids
                .iter()
                .map(|uuid| profile(uuid).0)
                .min()
                .unwrap_or(4);
            let name = device.name.to_ascii_uppercase();
            let known = NAMES.iter().any(|needle| name.contains(needle));
            (known || rank < 4).then_some(((rank, !known, Reverse(device.rssi)), device))
        })
        .min_by_key(|(key, _)| *key)
        .map(|(_, device)| device)
}

pub fn choose_uart(services: &[GattService]) -> Option<UartPair<'_>> {
    services
        .iter()
        .filter_map(|service| {
            let (rank, expected_tx, expected_rx) = profile(&service.uuid);
            let key = uuid_key(&service.uuid);
            // Exclude adopted services (GAP, GATT, Device Information, etc.)
            // from the generic UART fallback. The known 18F0 profile wins above.
            if rank == 4 && key.len() == 4 && key.starts_with("18") {
                return None;
            }
            let tx = service
                .characteristics
                .iter()
                .filter(|ch| ch.has("write") || ch.has("write-without-response"))
                .min_by_key(|ch| {
                    (
                        uuid_key(&ch.uuid) != expected_tx,
                        !ch.has("write-without-response"),
                    )
                })?;
            let rx = service
                .characteristics
                .iter()
                .filter(|ch| ch.has("notify") || ch.has("indicate"))
                .min_by_key(|ch| (uuid_key(&ch.uuid) != expected_rx, !ch.has("notify")))?;
            let mismatches = u8::from(uuid_key(&tx.uuid) != expected_tx)
                + u8::from(uuid_key(&rx.uuid) != expected_rx);
            Some(((rank, mismatches), UartPair { service, tx, rx }))
        })
        .min_by_key(|(key, _)| *key)
        .map(|(_, pair)| pair)
}

#[cfg(not(target_os = "linux"))]
mod stub {
    use std::time::Duration;

    use crate::protocol::{ScannedDevice, TransportKind};
    use crate::transport::{ObdTransport, TransportError};

    pub async fn scan_ble_devices(
        _: &str,
        _: Duration,
    ) -> Result<Vec<ScannedDevice>, TransportError> {
        Err(TransportError::Unsupported)
    }

    pub async fn discover_candidate(
        _: &str,
        _: TransportKind,
    ) -> Result<Option<ScannedDevice>, TransportError> {
        Err(TransportError::Unsupported)
    }

    pub async fn connect(
        _: &str,
        _: &str,
        _: bool,
    ) -> Result<Box<dyn ObdTransport>, TransportError> {
        Err(TransportError::Unsupported)
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::{BTreeMap, HashMap};
    use std::time::Duration;

    use async_trait::async_trait;
    use futures_util::StreamExt;
    use tokio::time::{Instant, sleep, timeout};
    use zbus::proxy::SignalStream;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};
    use zbus::{Connection, Proxy};

    use super::{GattCharacteristic, GattService, best_candidate, choose_uart, sort_by_signal};
    use crate::protocol::{ScannedDevice, TransportKind};
    use crate::transport::{
        ObdTransport, ResponseBuffer, TransportError, TransportMeta, normalize_mac,
    };

    const BLUEZ: &str = "org.bluez";
    const DEVICE: &str = "org.bluez.Device1";
    const SERVICE: &str = "org.bluez.GattService1";
    const CHARACTERISTIC: &str = "org.bluez.GattCharacteristic1";

    type Props = HashMap<String, OwnedValue>;
    type Objects = HashMap<OwnedObjectPath, HashMap<String, Props>>;

    async fn proxy(
        bus: &Connection,
        path: &str,
        interface: &'static str,
    ) -> zbus::Result<Proxy<'static>> {
        Proxy::new_owned(bus.clone(), BLUEZ, path.to_owned(), interface).await
    }

    async fn objects(bus: &Connection) -> zbus::Result<Objects> {
        let manager = proxy(bus, "/", "org.freedesktop.DBus.ObjectManager").await?;
        manager.call("GetManagedObjects", &()).await
    }

    pub(crate) async fn adapter_address(adapter: &str) -> Result<String, TransportError> {
        let bus = Connection::system().await?;
        let adapter = proxy(&bus, &format!("/org/bluez/{adapter}"), "org.bluez.Adapter1").await?;
        Ok(adapter.get_property("Address").await?)
    }

    fn text(props: &Props, field: &str) -> Option<String> {
        <&str>::try_from(props.get(field)?).ok().map(str::to_owned)
    }

    fn strings(props: &Props, field: &str) -> Vec<String> {
        props
            .get(field)
            .and_then(|value| value.try_clone().ok())
            .and_then(|v| Vec::<String>::try_from(v).ok())
            .unwrap_or_default()
    }

    fn devices(objects: &Objects, adapter: &str, transport: TransportKind) -> Vec<ScannedDevice> {
        let prefix = format!("/org/bluez/{adapter}/dev_");
        objects
            .iter()
            .filter(|(path, _)| path.as_str().starts_with(&prefix))
            .filter_map(|(_, interfaces)| {
                let props = interfaces.get(DEVICE)?;
                Some(ScannedDevice {
                    mac: text(props, "Address")?,
                    name: text(props, "Name")
                        .or_else(|| text(props, "Alias"))
                        .unwrap_or_default(),
                    rssi: props.get("RSSI").and_then(|v| i16::try_from(v).ok()),
                    connected: props
                        .get("Connected")
                        .and_then(|v| bool::try_from(v).ok())
                        .unwrap_or(false),
                    transport,
                    service_uuids: strings(props, "UUIDs"),
                })
            })
            .collect()
    }

    enum Search<'a> {
        All,
        Candidate,
        Mac(&'a str),
    }

    async fn scan(
        adapter: &str,
        duration: Duration,
        transport: TransportKind,
        search: Search<'_>,
    ) -> Result<Vec<ScannedDevice>, TransportError> {
        // Scope discovery to this D-Bus client, never another app's adapter session.
        let bus = Connection::system().await?;
        let adapter_proxy =
            proxy(&bus, &format!("/org/bluez/{adapter}"), "org.bluez.Adapter1").await?;
        let bearer = if transport == TransportKind::BleGatt {
            "le"
        } else {
            "bredr"
        };
        let filter = HashMap::from([("Transport", Value::from(bearer))]);
        adapter_proxy
            .call::<_, _, ()>("SetDiscoveryFilter", &(filter,))
            .await?;
        adapter_proxy
            .call::<_, _, ()>("StartDiscovery", &())
            .await?;

        // No early returns between StartDiscovery and StopDiscovery, including on error.
        let result = async {
            let until = Instant::now() + duration;
            let mut seen = BTreeMap::new();
            loop {
                sleep(
                    Duration::from_millis(350).min(until.saturating_duration_since(Instant::now())),
                )
                .await;
                let snapshot = timeout(Duration::from_secs(1), objects(&bus))
                    .await
                    .map_err(|_| TransportError::Timeout("BlueZ scan results"))??;
                let current = devices(&snapshot, adapter, transport);
                let found = current.iter().any(|device| {
                    if device.rssi.is_none() && !device.connected {
                        return false;
                    }
                    match search {
                        Search::All => false,
                        Search::Candidate => best_candidate(std::slice::from_ref(device)).is_some(),
                        Search::Mac(mac) => device.mac.eq_ignore_ascii_case(mac),
                    }
                });
                for device in current {
                    if device.rssi.is_some() || device.connected {
                        seen.insert(device.mac.clone(), device);
                    }
                }
                if found || Instant::now() >= until {
                    break;
                }
            }
            let mut list: Vec<ScannedDevice> = seen.into_values().collect();
            sort_by_signal(&mut list);
            Ok(list)
        }
        .await;
        adapter_proxy.call::<_, _, ()>("StopDiscovery", &()).await?;
        result
    }

    pub async fn scan_ble_devices(
        adapter: &str,
        duration: Duration,
    ) -> Result<Vec<ScannedDevice>, TransportError> {
        scan(adapter, duration, TransportKind::BleGatt, Search::All).await
    }

    pub async fn discover_candidate(
        adapter: &str,
        transport: TransportKind,
    ) -> Result<Option<ScannedDevice>, TransportError> {
        let devices = scan(
            adapter,
            Duration::from_secs(3),
            transport,
            Search::Candidate,
        )
        .await?;
        Ok(best_candidate(&devices).cloned())
    }

    fn services(objects: &Objects, device_path: &str) -> Vec<GattService> {
        let prefix = format!("{device_path}/");
        let mut services = Vec::new();
        for (path, interfaces) in objects {
            let Some(props) = interfaces.get(SERVICE) else {
                continue;
            };
            if !path.as_str().starts_with(&prefix) {
                continue;
            }
            let child_prefix = format!("{path}/");
            let mut characteristics: Vec<_> = objects
                .iter()
                .filter(|(p, _)| p.as_str().starts_with(&child_prefix))
                .filter_map(|(p, interfaces)| {
                    let props = interfaces.get(CHARACTERISTIC)?;
                    Some(GattCharacteristic {
                        path: p.to_string(),
                        uuid: text(props, "UUID")?,
                        flags: strings(props, "Flags"),
                    })
                })
                .collect();
            characteristics.sort_by(|a, b| a.path.cmp(&b.path));
            services.push(GattService {
                path: path.to_string(),
                uuid: text(props, "UUID").unwrap_or_default(),
                characteristics,
            });
        }
        services.sort_by(|a, b| a.path.cmp(&b.path));
        services
    }

    pub async fn connect(
        adapter: &str,
        mac: &str,
        dump: bool,
    ) -> Result<Box<dyn ObdTransport>, TransportError> {
        let mac = normalize_mac(mac)?;
        let path = format!("/org/bluez/{adapter}/dev_{}", mac.replace(':', "_"));
        let bus = Connection::system().await?;
        if !objects(&bus).await?.keys().any(|key| key.as_str() == path) {
            scan(
                adapter,
                Duration::from_secs(4),
                TransportKind::BleGatt,
                Search::Mac(&mac),
            )
            .await?;
        }
        let device = proxy(&bus, &path, DEVICE).await?;
        let was_connected = device.get_property::<bool>("Connected").await?;
        let result = timeout(Duration::from_secs(18), async {
            if !was_connected {
                device.call::<_, _, ()>("Connect", &()).await?;
            }
            while !device.get_property::<bool>("ServicesResolved").await? {
                sleep(Duration::from_millis(150)).await;
            }
            let services = services(&objects(&bus).await?, &path);
            if dump {
                for service in &services {
                    println!("Service {} ({})", service.uuid, service.path);
                    for ch in &service.characteristics {
                        println!("  {} [{}] ({})", ch.uuid, ch.flags.join(", "), ch.path);
                    }
                }
            }
            let pair = choose_uart(&services).ok_or_else(|| {
                TransportError::Adapter("No writable / notifiable GATT UART service".into())
            })?;
            let write_type = if pair.tx.has("write-without-response") {
                "command"
            } else {
                "request"
            };
            if dump {
                println!(
                    "UART: TX {} ({write_type}), RX {}",
                    pair.tx.uuid, pair.rx.uuid
                );
            }
            let tx = proxy(&bus, &pair.tx.path, CHARACTERISTIC).await?;
            let rx = proxy(&bus, &pair.rx.path, CHARACTERISTIC).await?;
            let properties = proxy(&bus, &pair.rx.path, "org.freedesktop.DBus.Properties").await?;
            let notifications = properties.receive_signal("PropertiesChanged").await?;
            let meta = TransportMeta {
                transport: TransportKind::BleGatt,
                name: device.get_property::<String>("Name").await.ok(),
                mac: Some(mac),
                service_uuid: Some(pair.service.uuid.clone()),
            };
            rx.call::<_, _, ()>("StartNotify", &()).await?;
            Ok::<_, TransportError>(BleTransport {
                device: device.clone(),
                own_connection: !was_connected,
                tx,
                rx,
                notifications,
                write_type,
                buffer: ResponseBuffer::default(),
                connected: true,
                meta,
            })
        })
        .await
        .unwrap_or(Err(TransportError::Timeout("BlueZ GATT services")));
        if result.is_err() && !was_connected {
            let _ = timeout(
                Duration::from_secs(2),
                device.call::<_, _, ()>("Disconnect", &()),
            )
            .await;
        }
        Ok(Box::new(result?))
    }

    struct BleTransport {
        device: Proxy<'static>,
        own_connection: bool,
        tx: Proxy<'static>,
        rx: Proxy<'static>,
        notifications: SignalStream<'static>,
        write_type: &'static str,
        buffer: ResponseBuffer,
        connected: bool,
        meta: TransportMeta,
    }

    impl BleTransport {
        async fn exchange(&mut self, cmd: &str) -> Result<String, TransportError> {
            let options = HashMap::from([("type", Value::from(self.write_type))]);
            for chunk in format!("{cmd}\r").as_bytes().chunks(20) {
                self.tx
                    .call::<_, _, ()>("WriteValue", &(chunk, &options))
                    .await?;
            }
            loop {
                let message = self
                    .notifications
                    .next()
                    .await
                    .ok_or(TransportError::Disconnected)?;
                let (interface, mut props, _): (String, Props, Vec<String>) =
                    message.body().deserialize()?;
                if interface == CHARACTERISTIC
                    && let Some(data) = props.remove("Value")
                {
                    let data = Vec::<u8>::try_from(data)
                        .map_err(|e| TransportError::Adapter(e.to_string()))?;
                    if let Some(response) = self.buffer.push(&data)? {
                        return Ok(response);
                    }
                }
            }
        }
    }

    #[async_trait]
    impl ObdTransport for BleTransport {
        async fn send_command(
            &mut self,
            cmd: &str,
            duration: Duration,
        ) -> Result<String, TransportError> {
            let result = timeout(duration, self.exchange(cmd))
                .await
                .unwrap_or(Err(TransportError::Timeout("GATT response")));
            self.connected = result.is_ok();
            result
        }

        fn meta(&self) -> TransportMeta {
            self.meta.clone()
        }

        fn is_connected(&self) -> bool {
            self.connected
        }

        fn partial_response(&self) -> &[u8] {
            &self.buffer.0
        }

        async fn disconnect(&mut self) {
            self.connected = false;
            let _ = timeout(
                Duration::from_secs(2),
                self.rx.call::<_, _, ()>("StopNotify", &()),
            )
            .await;
            if self.own_connection {
                let _ = timeout(
                    Duration::from_secs(2),
                    self.device.call::<_, _, ()>("Disconnect", &()),
                )
                .await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::TransportKind;

    fn service(uuid: &str, tx: &str, rx: &str) -> GattService {
        GattService {
            uuid: uuid.into(),
            path: String::new(),
            characteristics: vec![
                GattCharacteristic {
                    uuid: "other".into(),
                    path: String::new(),
                    flags: vec!["write-without-response".into(), "notify".into()],
                },
                GattCharacteristic {
                    uuid: tx.into(),
                    path: String::new(),
                    flags: vec!["write".into()],
                },
                GattCharacteristic {
                    uuid: rx.into(),
                    path: String::new(),
                    flags: vec!["indicate".into()],
                },
            ],
        }
    }

    #[test]
    fn selects_canonical_characteristics_by_service_priority() {
        let mut services = vec![
            service("1800", "a", "b"),
            service("1801", "a", "b"),
            service("0000180a-0000-1000-8000-00805f9b34fb", "a", "b"),
        ];
        assert!(choose_uart(&services).is_none());
        services.push(service("custom", "a", "b"));
        assert_eq!(choose_uart(&services).unwrap().service.uuid, "custom");
        for (uuid, tx, rx) in [
            (
                "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
                "6e400002",
                "6e400003",
            ),
            ("ffe0", "ffe1", "ffe1"),
            ("18f0", "2af1", "2af0"),
            ("0000FFF0-0000-1000-8000-00805F9B34FB", "fff2", "fff1"),
        ] {
            services.push(service(uuid, tx, rx));
            let pair = choose_uart(&services).unwrap();
            assert_eq!((pair.tx.uuid.as_str(), pair.rx.uuid.as_str()), (tx, rx));
        }
    }

    #[test]
    fn accepts_one_bidirectional_uart_but_never_combines_services() {
        let mut tx = service("fff0", "fff2", "fff1");
        let mut rx = service("18f0", "2af1", "2af0");
        tx.characteristics.retain(|ch| ch.has("write"));
        rx.characteristics.retain(|ch| ch.has("indicate"));
        assert!(choose_uart(&[tx, rx]).is_none());

        let mut uart = service("ffe0", "unused", "unused");
        uart.characteristics.truncate(1);
        uart.characteristics[0].uuid = "ffe1".into();
        let services = [uart];
        let pair = choose_uart(&services).unwrap();
        assert!(std::ptr::eq(pair.tx, pair.rx));
    }

    #[test]
    fn ignores_unrelated_devices_and_accepts_no_name_uart() {
        let mut device = ScannedDevice {
            mac: "00:11:22:33:44:55".into(),
            name: "Phone".into(),
            rssi: Some(-30),
            transport: TransportKind::BleGatt,
            connected: true,
            service_uuids: vec![],
        };
        assert!(best_candidate(std::slice::from_ref(&device)).is_none());
        device.name = "VeePeak BLE".into();
        let mut anonymous = device.clone();
        anonymous.name.clear();
        anonymous.service_uuids.push("FFF0".into());
        let devices = [device, anonymous];
        assert!(best_candidate(&devices).unwrap().name.is_empty());
    }

    #[test]
    fn sorts_scanned_devices_by_connected_then_strongest_rssi() {
        let mk = |mac: &str, rssi: Option<i16>, connected: bool| ScannedDevice {
            mac: mac.into(),
            name: String::new(),
            rssi,
            transport: TransportKind::BleGatt,
            connected,
            service_uuids: vec![],
        };
        let mut list = vec![
            mk("AA:00:00:00:00:01", None, false),
            mk("BB:00:00:00:00:02", Some(-82), false),
            mk("CC:00:00:00:00:03", Some(-48), false),
            mk("DD:00:00:00:00:04", Some(-75), true),
            mk("EE:00:00:00:00:05", Some(-61), false),
        ];
        sort_by_signal(&mut list);
        let ordered: Vec<&str> = list.iter().map(|d| d.mac.as_str()).collect();
        assert_eq!(
            ordered,
            [
                "DD:00:00:00:00:04",
                "CC:00:00:00:00:03",
                "EE:00:00:00:00:05",
                "BB:00:00:00:00:02",
                "AA:00:00:00:00:01",
            ]
        );
    }
}
