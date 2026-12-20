use std::io;
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use axum::{Json, Router, routing::get};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{Instant, timeout};

use crate::ServeOptions;
use crate::protocol::{ClientMessage, ServerMessage, Status};
use crate::scheduler::{self, Command, Hub};

pub async fn serve(options: ServeOptions) -> io::Result<()> {
    let listener = TcpListener::bind(options.bind).await?;
    serve_on(listener, options).await
}

pub async fn serve_on(listener: TcpListener, mut options: ServeOptions) -> io::Result<()> {
    options.bind = listener.local_addr()?;
    let addr = options.bind;
    let (hub, worker) = scheduler::start(options).await?;
    let router = Router::new()
        .route("/", get(upgrade))
        .route("/ws", get(upgrade))
        .route("/health", get(health))
        .with_state(hub);
    tracing::info!("Serving OBD-II telemetry on ws://{addr}");
    let result = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown())
        .await;
    let _ = timeout(Duration::from_secs(5), worker).await;
    result
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = term.recv() => (),
            _ = tokio::signal::ctrl_c() => (),
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn health(State(hub): State<Hub>) -> Json<Value> {
    let status = hub.snapshots.borrow().connection.status;
    Json(json!({ "ok": true, "status": status }))
}

async fn upgrade(ws: WebSocketUpgrade, State(hub): State<Hub>) -> Response {
    ws.max_message_size(4096)
        .max_frame_size(4096)
        .on_upgrade(move |socket| client(socket, hub))
}

async fn send(socket: &mut WebSocket, message: ServerMessage) -> bool {
    let Ok(text) = serde_json::to_string(&message) else {
        return false;
    };
    matches!(
        timeout(
            Duration::from_secs(5),
            socket.send(Message::Text(text.into()))
        )
        .await,
        Ok(Ok(()))
    )
}

async fn client(mut socket: WebSocket, mut hub: Hub) {
    let (reply, mut replies) = mpsc::channel(16);
    let initial = hub.snapshots.borrow_and_update().clone();
    if !send(&mut socket, ServerMessage::Snapshot(initial)).await {
        return;
    }
    loop {
        // watch coalesces telemetry for slow clients; command replies are private.
        let message = tokio::select! {
            changed = hub.snapshots.changed() => {
                if changed.is_err() { break }
                ServerMessage::Snapshot(hub.snapshots.borrow_and_update().clone())
            }
            Some(message) = replies.recv() => message,
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => continue,
                };
                match serde_json::from_str::<ClientMessage>(&text) {
                    Err(_) => ServerMessage::ack("unknown", false, "Invalid command"),
                    Ok(ClientMessage::ClearDtcs) if hub.snapshots.borrow().connection.status != Status::Connected => {
                        ServerMessage::ack("clear_dtcs", false, "No adapter connected")
                    }
                    Ok(request) => {
                        let name = request.name();
                        let command = Command { request, submitted: Instant::now(), reply: reply.clone() };
                        if hub.commands.try_send(command).is_ok() {
                            continue;
                        }
                        ServerMessage::ack(name, false, "Adapter busy or unavailable")
                    }
                }
            }
        };
        if !send(&mut socket, message).await {
            break;
        }
    }
}
