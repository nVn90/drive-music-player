// Ownify Desktop — standalone Tauri 2 + Rust companion app.
//
// Zero PowerShell, zero Node.js required on the user's computer:
//  1. Sign in with Ownify email + password (`login_ownify`)
//  2. Auto-register this computer as a `desktop-agent` (`register_desktop_device`)
//  3. Approve music folders (`add_approved_folder`) with canonical realpath containment
//  4. Index & push metadata in batches of 200 (`scan_and_sync_folders`)
//  5. Maintain a persistent authenticated WSS `/ws/device` loop (`start_agent_stream`)
//     with 25s heartbeats, exponential backoff reconnect, and bounded byte-range
//     relay streaming (`relay_range_request` -> `POST /api/playback/relay-upload/:id`).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::watch;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;

const AUDIO_EXTENSIONS: &[(&str, &str)] = &[
    ("mp3", "audio/mpeg"),
    ("wav", "audio/wav"),
    ("wave", "audio/wav"),
    ("flac", "audio/flac"),
    ("ogg", "audio/ogg"),
    ("oga", "audio/ogg"),
    ("opus", "audio/opus"),
    ("m4a", "audio/mp4"),
    ("alac", "audio/mp4"),
    ("aac", "audio/aac"),
    ("webm", "audio/webm"),
    ("wma", "audio/x-ms-wma"),
    ("aiff", "audio/aiff"),
    ("aif", "audio/aiff"),
    ("wv", "audio/wavpack"),
    ("ape", "audio/ape"),
    ("dsf", "audio/dsd"),
    ("dff", "audio/dsd"),
];

const HEARTBEAT_SECS: u64 = 25;
const MAX_CHUNK_BYTES: usize = 1024 * 1024;

#[derive(Default)]
struct AgentState {
    server_url: Option<String>,
    session_token: Option<String>,
    device_id: Option<String>,
    device_token: Option<String>,
    source_id: Option<String>,
    approved_folders: HashMap<String, ApprovedFolder>,
    stream_running: bool,
    stream_connected: bool,
    last_error: Option<String>,
    last_synced_count: usize,
    stop_tx: Option<watch::Sender<bool>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovedFolder {
    pub id: String,
    pub label: String,
    pub path_display: String,
    #[serde(skip_serializing)]
    pub canonical_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentStatus {
    pub signed_in: bool,
    pub device_id: Option<String>,
    pub source_id: Option<String>,
    pub approved_folders: Vec<ApprovedFolder>,
    pub stream_running: bool,
    pub stream_connected: bool,
    pub last_synced_count: usize,
    pub last_error: Option<String>,
    pub default_music_dir: Option<String>,
    pub transport: String,
}

#[derive(Debug, Serialize)]
struct TrackIngest {
    #[serde(rename = "externalFileId")]
    external_file_id: String,
    name: String,
    size: u64,
    #[serde(rename = "mimeType")]
    mime_type: String,
    #[serde(rename = "folderPath")]
    folder_path: String,
    #[serde(rename = "sourceDeviceId")]
    source_device_id: String,
}

type SharedState = Arc<Mutex<AgentState>>;

fn default_music_directory() -> Option<String> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)?;
    let music = home.join("Music");
    if music.is_dir() {
        Some(music.to_string_lossy().to_string())
    } else {
        Some(home.to_string_lossy().to_string())
    }
}

fn mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    AUDIO_EXTENSIONS
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, m)| *m)
}

/// Verifies a requested relative path stays strictly within an approved root
/// folder before opening any file descriptor (prevents `..`, absolute overrides,
/// and symlink escapes).
fn resolve_contained_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let rel_path = Path::new(relative);
    if rel_path.is_absolute() {
        return Err("Absolute paths are forbidden".to_string());
    }
    for component in rel_path.components() {
        if matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err("Path traversal is forbidden".to_string());
        }
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|_| "Approved root unavailable".to_string())?;
    let canonical_target = canonical_root
        .join(rel_path)
        .canonicalize()
        .map_err(|_| "File not found".to_string())?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Resolved path escaped approved folder".to_string());
    }
    Ok(canonical_target)
}

fn resolve_opaque_file(
    folders: &HashMap<String, ApprovedFolder>,
    file_id: &str,
) -> Result<(PathBuf, &'static str), String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(file_id.as_bytes())
        .map_err(|_| "Invalid base64url file id".to_string())?;
    let decoded = String::from_utf8(bytes).map_err(|_| "Invalid UTF-8 file id".to_string())?;
    let (root_id, rel_posix) = decoded
        .split_once(':')
        .ok_or_else(|| "Malformed file id".to_string())?;
    let folder = folders
        .get(root_id)
        .ok_or_else(|| "File belongs to an unapproved folder".to_string())?;
    let target = resolve_contained_path(&folder.canonical_path, rel_posix)?;
    let mime = mime_for_path(&target)
        .ok_or_else(|| "Unsupported or disallowed file extension".to_string())?;
    Ok((target, mime))
}

fn collect_audio_tracks(
    root_id: &str,
    root: &Path,
    dir: &Path,
    device_id: &str,
    out: &mut Vec<TrackIngest>,
    depth: usize,
) {
    if depth > 32 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            collect_audio_tracks(root_id, root, &path, device_id, out, depth + 1);
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let Some(mime) = mime_for_path(&path) else {
            continue;
        };
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let rel_posix = rel
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect::<Vec<_>>()
            .join("/");
        let folder_path = rel
            .parent()
            .map(|p| {
                p.components()
                    .filter_map(|c| c.as_os_str().to_str())
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .unwrap_or_default();
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("track")
            .to_string();
        let opaque_id = URL_SAFE_NO_PAD.encode(format!("{root_id}:{rel_posix}"));
        out.push(TrackIngest {
            external_file_id: opaque_id,
            name: file_name,
            size: meta.len(),
            mime_type: mime.to_string(),
            folder_path,
            source_device_id: device_id.to_string(),
        });
    }
}

async fn handle_relay_range_request(
    shared: SharedState,
    server_url: String,
    device_token: String,
    request_id: String,
    file_id: String,
    start: u64,
    max_bytes: usize,
) -> Result<(), String> {
    let folders = {
        let s = shared.lock().unwrap();
        s.approved_folders.clone()
    };
    let (target_path, mime) = resolve_opaque_file(&folders, &file_id)?;

    let mut file = tokio::fs::File::open(&target_path)
        .await
        .map_err(|e| format!("Failed to open audio file: {e}"))?;
    let total_size = file
        .metadata()
        .await
        .map_err(|e| format!("Failed to stat audio file: {e}"))?
        .len();

    let (safe_start, safe_end, buf) = if total_size == 0 {
        (0u64, 0u64, Vec::new())
    } else {
        let clamped_start = start.min(total_size - 1);
        let clamped_len = max_bytes.max(1).min(MAX_CHUNK_BYTES) as u64;
        let clamped_end = (clamped_start + clamped_len - 1).min(total_size - 1);
        let to_read = (clamped_end - clamped_start + 1) as usize;
        file.seek(SeekFrom::Start(clamped_start))
            .await
            .map_err(|e| format!("Seek failed: {e}"))?;
        let mut data = vec![0u8; to_read];
        file.read_exact(&mut data)
            .await
            .map_err(|e| format!("Read failed: {e}"))?;
        (clamped_start, clamped_end, data)
    };

    let client = reqwest::Client::new();
    let res = client
        .post(format!("{server_url}/api/playback/relay-upload/{request_id}"))
        .header("X-Ownify-Device-Token", &device_token)
        .header("Content-Type", "application/octet-stream")
        .header("X-Ownify-Audio-Mime", mime)
        .header("X-Ownify-Total-Size", total_size.to_string())
        .header("X-Ownify-Range-Start", safe_start.to_string())
        .header("X-Ownify-Range-End", safe_end.to_string())
        .body(buf)
        .send()
        .await
        .map_err(|e| format!("Relay upload failed: {e}"))?;

    if !res.status().is_success() {
        return Err(format!("Relay upload rejected ({})", res.status()));
    }
    Ok(())
}

async fn run_ws_agent_loop(
    shared: SharedState,
    server_url: String,
    device_token: String,
    mut stop_rx: watch::Receiver<bool>,
) {
    let mut backoff_secs: u64 = 1;

    loop {
        if *stop_rx.borrow() {
            break;
        }

        let ws_url_res = Url::parse(&server_url).and_then(|mut u| {
            let scheme = if u.scheme() == "https" { "wss" } else { "ws" };
            let _ = u.set_scheme(scheme);
            u.set_path("/ws/device");
            u.query_pairs_mut().append_pair("token", &device_token);
            Ok(u)
        });

        let ws_url = match ws_url_res {
            Ok(u) => u,
            Err(e) => {
                let mut s = shared.lock().unwrap();
                s.last_error = Some(format!("Invalid server URL: {e}"));
                s.stream_connected = false;
                break;
            }
        };

        match connect_async(ws_url.as_str()).await {
            Ok((ws_stream, _)) => {
                backoff_secs = 1;
                {
                    let mut s = shared.lock().unwrap();
                    s.stream_connected = true;
                    s.last_error = None;
                }

                let (mut write, mut read) = ws_stream.split();
                let mut heartbeat = tokio::time::interval(Duration::from_secs(HEARTBEAT_SECS));

                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                let _ = write.close().await;
                                let mut s = shared.lock().unwrap();
                                s.stream_connected = false;
                                s.stream_running = false;
                                return;
                            }
                        }
                        _ = heartbeat.tick() => {
                            if write.send(Message::Text(r#"{"type":"heartbeat"}"#.to_string())).await.is_err() {
                                break;
                            }
                        }
                        incoming = read.next() => {
                            match incoming {
                                Some(Ok(Message::Text(text))) => {
                                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                        if val.get("type").and_then(|v| v.as_str()) == Some("relay_range_request") {
                                            let req_id = val.get("requestId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            let file_id = val.get("fileId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            let start = val.get("start").and_then(|v| v.as_u64()).unwrap_or(0);
                                            let max_bytes = val.get("maxBytes").and_then(|v| v.as_u64()).unwrap_or(MAX_CHUNK_BYTES as u64) as usize;
                                            if !req_id.is_empty() && !file_id.is_empty() {
                                                let s_clone = shared.clone();
                                                let base_clone = server_url.clone();
                                                let tok_clone = device_token.clone();
                                                tokio::spawn(async move {
                                                    if let Err(err) = handle_relay_range_request(
                                                        s_clone.clone(),
                                                        base_clone,
                                                        tok_clone,
                                                        req_id,
                                                        file_id,
                                                        start,
                                                        max_bytes,
                                                    ).await {
                                                        s_clone.lock().unwrap().last_error = Some(err);
                                                    }
                                                });
                                            }
                                        }
                                    }
                                }
                                Some(Ok(Message::Close(frame))) => {
                                    let revoked = frame.as_ref().map(|f| f.code.into()).unwrap_or(0u16) == 4003;
                                    if revoked {
                                        let mut s = shared.lock().unwrap();
                                        s.stream_connected = false;
                                        s.stream_running = false;
                                        s.last_error = Some("Device revoked by user.".to_string());
                                        return;
                                    }
                                    break;
                                }
                                Some(Ok(Message::Ping(data))) => {
                                    if write.send(Message::Pong(data)).await.is_err() {
                                        break;
                                    }
                                }
                                Some(Err(e)) => {
                                    shared.lock().unwrap().last_error = Some(format!("WS error: {e}"));
                                    break;
                                }
                                None => break,
                                _ => {}
                            }
                        }
                    }
                }

                shared.lock().unwrap().stream_connected = false;
            }
            Err(e) => {
                let mut s = shared.lock().unwrap();
                s.stream_connected = false;
                s.last_error = Some(format!("Connect error: {e}"));
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break;
                }
            }
        }
        backoff_secs = (backoff_secs * 2).min(30);
    }

    let mut s = shared.lock().unwrap();
    s.stream_connected = false;
    s.stream_running = false;
}

fn spawn_stream_if_ready(shared: SharedState) {
    let (server_url, device_token, old_stop) = {
        let mut s = shared.lock().unwrap();
        if s.stream_running {
            return;
        }
        let Some(base) = s.server_url.clone() else { return };
        let Some(tok) = s.device_token.clone() else { return };
        s.stream_running = true;
        (base, tok, s.stop_tx.take())
    };
    if let Some(tx) = old_stop {
        let _ = tx.send(true);
    }
    let (stop_tx, stop_rx) = watch::channel(false);
    shared.lock().unwrap().stop_tx = Some(stop_tx);
    tokio::spawn(run_ws_agent_loop(shared, server_url, device_token, stop_rx));
}

#[tauri::command]
fn get_agent_status(state: State<'_, SharedState>) -> AgentStatus {
    let s = state.lock().unwrap();
    AgentStatus {
        signed_in: s.session_token.is_some(),
        device_id: s.device_id.clone(),
        source_id: s.source_id.clone(),
        approved_folders: s.approved_folders.values().cloned().collect(),
        stream_running: s.stream_running,
        stream_connected: s.stream_connected,
        last_synced_count: s.last_synced_count,
        last_error: s.last_error.clone(),
        default_music_dir: default_music_directory(),
        transport: "native-rust-ws-relay".to_string(),
    }
}

#[tauri::command]
fn attach_session(
    server_url: String,
    session_token: String,
    state: State<'_, SharedState>,
) {
    let base = server_url.trim_end_matches('/').to_string();
    let mut s = state.lock().unwrap();
    s.server_url = Some(base);
    s.session_token = Some(session_token);
}

#[tauri::command]
async fn login_ownify(
    server_url: String,
    email: String,
    password: String,
    state: State<'_, SharedState>,
) -> Result<String, String> {
    let base = server_url.trim_end_matches('/').to_string();
    let client = reqwest::Client::new();
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&serde_json::json!({ "email": email, "password": password }))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Sign-in failed ({})", res.status()));
    }
    let body: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
    let token = body
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or("Missing session token")?
        .to_string();
    let display_name = body
        .get("user")
        .and_then(|u| u.get("displayName"))
        .and_then(|v| v.as_str())
        .unwrap_or("Ownify User")
        .to_string();
    let mut s = state.lock().unwrap();
    s.server_url = Some(base);
    s.session_token = Some(token);
    Ok(display_name)
}

#[tauri::command]
async fn register_desktop_device(
    name: String,
    state: State<'_, SharedState>,
) -> Result<(String, String), String> {
    let (base, session_token) = {
        let s = state.lock().unwrap();
        (
            s.server_url.clone().ok_or("Not signed in")?,
            s.session_token.clone().ok_or("Not signed in")?,
        )
    };
    let client = reqwest::Client::new();
    let dev_res = client
        .post(format!("{base}/api/devices/register"))
        .bearer_auth(&session_token)
        .json(&serde_json::json!({
            "name": name,
            "platform": std::env::consts::OS,
            "kind": "desktop-agent",
            "capabilities": ["range-read", "relay-stream", "native-rust"]
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !dev_res.status().is_success() {
        return Err(format!("Device registration failed ({})", dev_res.status()));
    }
    let dev_json: serde_json::Value = dev_res.json().await.map_err(|e| e.to_string())?;
    let device_id = dev_json["device"]["id"]
        .as_str()
        .ok_or("Missing device id")?
        .to_string();
    let device_token = dev_json["deviceToken"]
        .as_str()
        .ok_or("Missing device token")?
        .to_string();

    let src_res = client
        .post(format!("{base}/api/library/sources"))
        .bearer_auth(&session_token)
        .json(&serde_json::json!({
            "provider": "remote-desktop",
            "label": format!("{name} Music"),
            "deviceId": device_id,
            "rootRef": format!("{device_id}:desktop")
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let src_json: serde_json::Value = src_res.json().await.map_err(|e| e.to_string())?;
    let source_id = src_json["source"]["id"]
        .as_str()
        .ok_or("Missing source id")?
        .to_string();

    {
        let mut s = state.lock().unwrap();
        s.device_id = Some(device_id.clone());
        s.device_token = Some(device_token);
        s.source_id = Some(source_id.clone());
    }
    spawn_stream_if_ready(state.inner().clone());
    Ok((device_id, source_id))
}

#[tauri::command]
fn add_approved_folder(
    folder_path: String,
    state: State<'_, SharedState>,
) -> Result<ApprovedFolder, String> {
    let cleaned = folder_path.trim().trim_matches('"');
    let canonical = Path::new(cleaned)
        .canonicalize()
        .map_err(|e| format!("Invalid folder path: {e}"))?;
    if !canonical.is_dir() {
        return Err("Selected path is not a directory".to_string());
    }
    let mut hasher = Sha256::new();
    hasher.update(canonical.to_string_lossy().as_bytes());
    let id = format!("{:x}", hasher.finalize())[..12].to_string();
    let label = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Music")
        .to_string();
    let folder = ApprovedFolder {
        id: id.clone(),
        label,
        path_display: canonical.to_string_lossy().to_string(),
        canonical_path: canonical,
    };
    state
        .lock()
        .unwrap()
        .approved_folders
        .insert(id, folder.clone());
    Ok(folder)
}

#[tauri::command]
async fn scan_and_sync_folders(state: State<'_, SharedState>) -> Result<usize, String> {
    let (base, device_token, device_id, source_id, folders) = {
        let s = state.lock().unwrap();
        (
            s.server_url.clone().ok_or("Not signed in")?,
            s.device_token.clone().ok_or("Device not registered")?,
            s.device_id.clone().ok_or("Device not registered")?,
            s.source_id.clone().ok_or("Source not created")?,
            s.approved_folders.values().cloned().collect::<Vec<_>>(),
        )
    };

    let mut tracks = Vec::new();
    for folder in &folders {
        collect_audio_tracks(
            &folder.id,
            &folder.canonical_path,
            &folder.canonical_path,
            &device_id,
            &mut tracks,
            0,
        );
    }

    let client = reqwest::Client::new();
    let total = tracks.len();
    let chunks: Vec<&[TrackIngest]> = tracks.chunks(200).collect();
    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx + 1 == chunks.len();
        let res = client
            .post(format!("{base}/api/library/sources/{source_id}/scan"))
            .header("X-Ownify-Device-Token", &device_token)
            .json(&serde_json::json!({
                "tracks": chunk,
                "markMissingUnavailable": is_last
            }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("Metadata sync failed ({})", res.status()));
        }
    }

    state.lock().unwrap().last_synced_count = total;
    spawn_stream_if_ready(state.inner().clone());
    Ok(total)
}

#[tauri::command]
fn start_agent_stream(state: State<'_, SharedState>) {
    spawn_stream_if_ready(state.inner().clone());
}

#[tauri::command]
fn stop_agent_stream(state: State<'_, SharedState>) {
    let tx = {
        let mut s = state.lock().unwrap();
        s.stream_running = false;
        s.stream_connected = false;
        s.stop_tx.take()
    };
    if let Some(sender) = tx {
        let _ = sender.send(true);
    }
}

fn main() {
    let shared: SharedState = Arc::new(Mutex::new(AgentState::default()));
    tauri::Builder::default()
        .manage(shared)
        .invoke_handler(tauri::generate_handler![
            get_agent_status,
            attach_session,
            login_ownify,
            register_desktop_device,
            add_approved_folder,
            scan_and_sync_folders,
            start_agent_stream,
            stop_agent_stream
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ownify Desktop");
}
