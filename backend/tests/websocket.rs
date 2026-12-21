use std::time::Duration;

use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use obd2d::{Cli, Command, protocol::ServerMessage, server};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn receive(socket: &mut Socket, wanted: impl Fn(&Value) -> bool) -> Value {
    timeout(Duration::from_secs(6), async {
        loop {
            let message = socket.next().await.unwrap().unwrap();
            let json: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            if wanted(&json) {
                return json;
            }
        }
    })
    .await
    .expect("expected WebSocket message")
}

async fn command(socket: &mut Socket, request: Value, ok: bool) {
    socket
        .send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
    let reply = receive(socket, |v| v["type"] == "command_ack").await;
    assert_eq!(reply["command"], request["type"]);
    assert_eq!(reply["ok"], ok, "{reply}");
    assert!(reply["message"].is_string());
}

fn check_fields(value: &Value, fields: &str) {
    let object = value.as_object().unwrap();
    for key in fields.split_ascii_whitespace() {
        assert!(object.contains_key(key), "missing {key} in {value}");
    }
    assert_eq!(
        object.len(),
        fields.split_ascii_whitespace().count(),
        "{value}"
    );
}

fn check_atf(telemetry: &Value, hot: bool) {
    let (pan, converter) = if hot { (111.1, 118.9) } else { (83.3, 91.1) };
    assert_eq!(telemetry["transTempPid"], "21D9");
    assert!((telemetry["transTempC"].as_f64().unwrap() - pan).abs() < 1.1);
    assert!((telemetry["transConverterTempC"].as_f64().unwrap() - converter).abs() < 1.6);
}

#[tokio::test]
async fn saved_adapter_is_reported_and_auto_forgets_it() {
    let dir = tempfile::tempdir_in(".").unwrap();
    let path = dir.path().join("last_device.json");
    // A mock connection must not replace a real adapter in an explicitly supplied file.
    let saved = json!({"mac":"00:1d:a5:68:98:8b","name":"OBD","transport":"ble_gatt"});
    tokio::fs::write(&path, saved.to_string()).await.unwrap();
    let Command::Serve(options) = Cli::parse_from([
        "obd2d",
        "serve",
        "--mock",
        "--state-file",
        path.to_str().unwrap(),
    ])
    .command
    else {
        unreachable!()
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let daemon = tokio::spawn(server::serve_on(listener, options));
    let (mut socket, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    let snapshot = receive(&mut socket, |s| s["connection"]["status"] == "connected").await;
    assert_eq!(snapshot["connection"]["rememberedMac"], "00:1D:A5:68:98:8B");
    assert_eq!(
        tokio::fs::read_to_string(&path).await.unwrap(),
        saved.to_string()
    );
    command(
        &mut socket,
        json!({"type":"connect_device","mac":null}),
        true,
    )
    .await;
    receive(&mut socket, |s| {
        s["connection"]["status"] == "connected"
            && s["connection"]
                .get("rememberedMac")
                .is_some_and(Value::is_null)
    })
    .await;
    assert!(!path.exists());
    daemon.abort();
}

#[tokio::test]
async fn mock_to_websocket_round_trip_and_live_commands() {
    let Command::Serve(options) = Cli::parse_from(["obd2d", "serve", "--mock"]).command else {
        unreachable!()
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let daemon = tokio::spawn(server::serve_on(listener, options));
    let (mut socket, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    let first = receive(&mut socket, |_| true).await;
    assert_eq!(first["type"], "snapshot");
    if first["connection"]["status"] != "connected" {
        let connection = receive(&mut socket, |s| s["connection"]["status"] == "connected").await;
        check_fields(&connection, "type tsMs connection");
        assert_eq!(connection["type"], "connection");
        let diagnostics = receive(&mut socket, |s| s["type"] == "diagnostics").await;
        check_fields(&diagnostics, "type tsMs dtcs freezeFrame");
        assert_eq!(diagnostics["dtcs"][0]["code"], "P0171");
        assert_eq!(diagnostics["freezeFrame"]["triggerDtc"], "P0171");
    }
    let cockpit = receive(&mut socket, |s| s["type"] == "telemetry").await;
    check_fields(&cockpit, "type tsMs pollHz telemetry o2Delta");
    check_fields(&cockpit["o2Delta"], "b1s1 b1s2");
    assert_eq!(cockpit["o2Delta"]["b1s1"], json!([]));
    assert_eq!(cockpit["o2Delta"]["b1s2"], json!([]));
    check_atf(&cockpit["telemetry"], false);
    assert!(cockpit["pollHz"].as_f64().unwrap() > 0.);
    assert!(cockpit["telemetry"]["stftB1Pct"].is_null());
    assert!(cockpit["telemetry"]["o2B1S1V"].is_null());
    assert!(cockpit["telemetry"]["throttlePct"].is_null());

    // A late joiner gets the complete current state, not just the next delta.
    let (mut root, _) = connect_async(format!("ws://{addr}/")).await.unwrap();
    let snapshot = receive(&mut root, |_| true).await;
    check_fields(
        &snapshot,
        "type tsMs connection telemetry o2History dtcs freezeFrame",
    );
    check_fields(
        &snapshot["connection"],
        "status transport adapterName adapterMac rememberedMac serviceUuid protocol protocolDetail supportedPidCount pollHz daemonUrl error",
    );
    check_fields(
        &snapshot["telemetry"],
        "rpm speedMph speedKph engineLoadPct coolantTempC transTempC transConverterTempC transTempPid stftB1Pct ltftB1Pct mapKpa timingAdvanceDeg intakeTempC mafGs throttlePct o2B1S1V o2B1S2V lambda baroKpa voltageV voltageSource fuelSystemStatus milOn dtcCount",
    );
    check_atf(&snapshot["telemetry"], false);
    check_fields(&snapshot["o2History"], "b1s1 b1s2");
    check_fields(
        &snapshot["dtcs"][0],
        "code category statusLabel system title description causes hasFreezeFrame",
    );
    check_fields(
        &snapshot["freezeFrame"],
        "triggerDtc statusLabel summary entries",
    );
    check_fields(
        &snapshot["freezeFrame"]["entries"][0],
        "label pidHex value unit note anomaly",
    );
    assert_eq!(snapshot["type"], "snapshot");
    assert_eq!(snapshot["connection"]["transport"], "mock");
    assert!(snapshot["connection"]["rememberedMac"].is_null());
    assert_eq!(snapshot["connection"]["daemonUrl"], format!("ws://{addr}"));
    assert_eq!(snapshot["dtcs"][0]["code"], "P0171");
    assert_eq!(snapshot["dtcs"][0]["category"], "stored");
    assert_eq!(snapshot["dtcs"][0]["hasFreezeFrame"], true);
    assert_eq!(snapshot["dtcs"][1]["code"], "P0420");
    assert_eq!(snapshot["dtcs"][1]["category"], "pending");
    assert_eq!(snapshot["freezeFrame"]["triggerDtc"], "P0171");
    assert_eq!(snapshot["freezeFrame"]["statusLabel"], "LEAN EVENT");
    let entries = &snapshot["freezeFrame"]["entries"];
    assert_eq!(entries[2]["value"], "199");
    assert_eq!(entries[2]["unit"], "°F");
    assert_eq!(entries[6]["value"], "2.79");
    assert_eq!(entries[6]["unit"], "lb/min");
    let message: ServerMessage = serde_json::from_value(snapshot.clone()).unwrap();
    let encoded = serde_json::to_string(&message).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), snapshot);
    let ServerMessage::Snapshot(initial) = message else {
        unreachable!()
    };
    assert!(initial.connection.poll_hz > 0.);
    assert!(initial.connection.supported_pid_count > 10);
    assert!(initial.telemetry.rpm.unwrap() > 500.);
    assert!(initial.telemetry.mil_on && initial.telemetry.dtc_count == 1);
    assert_eq!(
        initial.telemetry.fuel_system_status.as_deref(),
        Some("CLOSED LOOP")
    );
    assert!(initial.o2_history.b1s1.is_empty() && initial.o2_history.b1s2.is_empty());

    let mut http = TcpStream::connect(addr).await.unwrap();
    http.write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut response = String::new();
    http.read_to_string(&mut response).await.unwrap();
    let health: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(health, json!({"ok":true, "status":"connected"}));

    command(
        &mut socket,
        json!({"type":"set_view","view":"sensors"}),
        true,
    )
    .await;
    let sensors = receive(&mut root, |s| {
        assert_eq!(
            s["type"], "telemetry",
            "acks must be private to the requester"
        );
        s["telemetry"]["ltftB1Pct"].is_number()
            && s["telemetry"]["intakeTempC"].is_number()
            && s["o2Delta"]["b1s1"]
                .as_array()
                .is_some_and(|samples| !samples.is_empty())
            && s["o2Delta"]["b1s2"]
                .as_array()
                .is_some_and(|samples| !samples.is_empty())
    })
    .await;
    assert!(sensors["telemetry"]["stftB1Pct"].is_number());
    assert!(sensors["telemetry"]["throttlePct"].is_number());
    assert!(sensors["telemetry"]["baroKpa"].is_null());
    assert!(sensors["tsMs"].as_u64().unwrap() > initial.ts_ms);

    // An unchanged refresh must not send a redundant copy of the codes.
    command(&mut socket, json!({"type":"refresh_dtcs"}), true).await;
    command(&mut socket, json!({"type":"clear_dtcs"}), true).await;
    let cleared = receive(&mut root, |s| {
        assert!(matches!(
            s["type"].as_str(),
            Some("telemetry" | "diagnostics")
        ));
        s["type"] == "diagnostics"
    })
    .await;
    check_fields(&cleared, "type tsMs dtcs freezeFrame");
    assert_eq!(cleared["dtcs"], json!([]));
    assert!(cleared["freezeFrame"].is_null());
    let live = receive(&mut root, |s| {
        assert_eq!(s["type"], "telemetry");
        s["telemetry"]["milOn"] == false
    })
    .await;
    assert_eq!(live["telemetry"]["dtcCount"], 0);
    assert_ne!(live["telemetry"]["rpm"], snapshot["telemetry"]["rpm"]);
    assert!(live["tsMs"].as_u64().unwrap() > initial.ts_ms);

    for (scenario, hot) in [("hot", true), ("healthy", false), ("fault", false)] {
        command(
            &mut socket,
            json!({"type":"set_mock_scenario","scenario":scenario}),
            true,
        )
        .await;
        let next = receive(&mut root, |s| s["type"] == "snapshot").await;
        assert_eq!(
            next["telemetry"]["coolantTempC"].as_f64().unwrap() >= 110.,
            hot
        );
        check_atf(&next["telemetry"], hot);
        assert_eq!(next["telemetry"]["milOn"], scenario == "fault");
        assert_eq!(next["o2History"]["b1s1"].as_array().unwrap().len(), 1);
        assert_eq!(
            next["dtcs"].as_array().unwrap().is_empty(),
            scenario != "fault"
        );
    }
    command(
        &mut socket,
        json!({"type":"set_mock_scenario","scenario":"unknown"}),
        false,
    )
    .await;
    command(
        &mut socket,
        json!({"type":"connect_device","mac":"invalid"}),
        false,
    )
    .await;
    socket
        .send(Message::Text(
            json!({"type":"scan_devices"}).to_string().into(),
        ))
        .await
        .unwrap();
    let scan = receive(&mut socket, |s| s["type"] == "scan_result").await;
    check_fields(&scan["devices"][0], "mac name rssi transport connected");
    assert_eq!(scan["devices"][0]["transport"], "ble_gatt");
    let ack = receive(&mut socket, |s| s["type"] == "command_ack").await;
    assert_eq!(ack["ok"], true);
    for status in ["scanning", "connected"] {
        let change = receive(&mut root, |s| s["type"] == "connection").await;
        check_fields(&change, "type tsMs connection");
        assert_eq!(change["connection"]["status"], status);
    }
    command(
        &mut socket,
        json!({"type":"connect_device","mac":null}),
        true,
    )
    .await;
    let reset = receive(&mut root, |s| s["type"] == "diagnostics").await;
    assert_eq!(reset["dtcs"], json!([]));
    assert!(reset["freezeFrame"].is_null());
    receive(&mut root, |s| s["connection"]["status"] == "connected").await;
    daemon.abort();
}
