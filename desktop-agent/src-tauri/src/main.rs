// Ownify Desktop Agent — Tauri 2 + Rust native entry scaffold.
//
// NOTE: This machine does not currently have rustc/cargo installed, so this
// file serves as the documented native shell entry point implementing the
// Ownify agent command boundaries. See `desktop-agent/README.md` and
// `desktop-agent/agent-protocol.md` for full build and protocol details.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovedFolder {
    pub id: String,
    pub label: String,
    pub canonical_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentStatus {
    pub connected: bool,
    pub device_id: Option<String>,
    pub approved_folder_count: usize,
    pub transport: String,
}

/// Verifies a requested relative path stays strictly within an approved root
/// folder before opening any file descriptor.
pub fn resolve_contained_path(root: &Path, relative: &str) -> Result<PathBuf, &'static str> {
    let rel_path = Path::new(relative);
    if rel_path.is_absolute() {
        return Err("Absolute paths are forbidden");
    }
    for component in rel_path.components() {
        if matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
            return Err("Path traversal is forbidden");
        }
    }
    let canonical_root = root.canonicalize().map_err(|_| "Approved root unavailable")?;
    let canonical_target = canonical_root
        .join(rel_path)
        .canonicalize()
        .map_err(|_| "File not found")?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Resolved path escaped approved folder");
    }
    Ok(canonical_target)
}

#[tauri::command]
fn get_agent_status() -> AgentStatus {
    AgentStatus {
        connected: false,
        device_id: None,
        approved_folder_count: 0,
        transport: "webrtc-pending-rust-build".to_string(),
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_agent_status])
        .run(tauri::generate_context!())
        .expect("error while running Ownify Desktop Agent");
}
