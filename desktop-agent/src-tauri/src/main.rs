// Ownify Desktop — Tauri 2 + Rust native companion app.
//
// Gives users a zero-PowerShell desktop experience:
//  1. Sign in with Ownify email + password (`login_ownify`)
//  2. Auto-register this computer as a `desktop-agent` (`register_desktop_device`)
//  3. Approve music folders (`add_approved_folder`) with canonical realpath containment
//  4. Index audio files & push metadata in batches (`scan_and_sync_folders`)
//
// WebRTC DataChannel streaming (`webrtc-rs`) + `coturn` relay credentials are
// provisioned from the control plane (`POST /api/playback/:trackId/resolve`).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::State;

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

#[derive(Default)]
struct AgentState {
    server_url: Option<String>,
    session_token: Option<String>,
    device_id: Option<String>,
    device_token: Option<String>,
    source_id: Option<String>,
    approved_folders: HashMap<String, ApprovedFolder>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovedFolder {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing)]
    pub canonical_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentStatus {
    pub signed_in: bool,
    pub device_id: Option<String>,
    pub source_id: Option<String>,
    pub approved_folders: Vec<ApprovedFolder>,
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
pub fn resolve_contained_path(root: &Path, relative: &str) -> Result<PathBuf, &'static str> {
    let rel_path = Path::new(relative);
    if rel_path.is_absolute() {
        return Err("Absolute paths are forbidden");
    }
    for component in rel_path.components() {
        if matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err("Path traversal is forbidden");
        }
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|_| "Approved root unavailable")?;
    let canonical_target = canonical_root
        .join(rel_path)
        .canonicalize()
        .map_err(|_| "File not found")?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Resolved path escaped approved folder");
    }
    Ok(canonical_target)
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

#[tauri::command]
fn get_agent_status(state: State<'_, Mutex<AgentState>>) -> AgentStatus {
    let s = state.lock().unwrap();
    AgentStatus {
        signed_in: s.session_token.is_some(),
        device_id: s.device_id.clone(),
        source_id: s.source_id.clone(),
        approved_folders: s.approved_folders.values().cloned().collect(),
        transport: "webrtc+relay".to_string(),
    }
}

#[tauri::command]
async fn login_ownify(
    server_url: String,
    email: String,
    password: String,
    state: State<'_, Mutex<AgentState>>,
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
    state: State<'_, Mutex<AgentState>>,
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
            "capabilities": ["range-read", "relay-stream", "webrtc-datachannel"]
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

    let mut s = state.lock().unwrap();
    s.device_id = Some(device_id.clone());
    s.device_token = Some(device_token);
    s.source_id = Some(source_id.clone());
    Ok((device_id, source_id))
}

#[tauri::command]
fn add_approved_folder(
    folder_path: String,
    state: State<'_, Mutex<AgentState>>,
) -> Result<ApprovedFolder, String> {
    let canonical = Path::new(&folder_path)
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
async fn scan_and_sync_folders(state: State<'_, Mutex<AgentState>>) -> Result<usize, String> {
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
    Ok(total)
}

fn main() {
    tauri::Builder::default()
        .manage(Mutex::new(AgentState::default()))
        .invoke_handler(tauri::generate_handler![
            get_agent_status,
            login_ownify,
            register_desktop_device,
            add_approved_folder,
            scan_and_sync_folders
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ownify Desktop");
}
