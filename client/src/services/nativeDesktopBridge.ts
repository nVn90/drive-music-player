/**
 * Zero-dependency bridge from the Ownify React UI to the native Tauri 2 + Rust
 * backend when running inside the installed Ownify Desktop app (`.exe`, `.dmg`,
 * `.AppImage`). Returns `isTauriDesktop() === false` in normal web browsers.
 */

export interface NativeApprovedFolder {
  id: string;
  label: string;
  path_display: string;
}

export interface NativeAgentStatus {
  signed_in: boolean;
  device_id: string | null;
  source_id: string | null;
  approved_folders: NativeApprovedFolder[];
  stream_running: boolean;
  stream_connected: boolean;
  last_synced_count: number;
  last_error: string | null;
  default_music_dir: string | null;
  transport: string;
}

type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getInvoke(): TauriInvoke | null {
  if (typeof window === 'undefined') return null;
  const invoke = (window as unknown as { __TAURI__?: { core?: { invoke?: TauriInvoke } } })
    .__TAURI__?.core?.invoke;
  return typeof invoke === 'function' ? invoke : null;
}

export function isTauriDesktop(): boolean {
  return getInvoke() !== null;
}

export async function nativeGetStatus(): Promise<NativeAgentStatus | null> {
  const invoke = getInvoke();
  if (!invoke) return null;
  return invoke<NativeAgentStatus>('get_agent_status');
}

export async function nativeAttachSession(
  serverUrl: string,
  sessionToken: string
): Promise<void> {
  const invoke = getInvoke();
  if (!invoke) return;
  await invoke('attach_session', { serverUrl, sessionToken });
}

export async function nativeRegisterDevice(
  name: string
): Promise<[string, string]> {
  const invoke = getInvoke();
  if (!invoke) throw new Error('Native desktop bridge unavailable');
  return invoke<[string, string]>('register_desktop_device', { name });
}

export async function nativeAddApprovedFolder(
  folderPath: string
): Promise<NativeApprovedFolder> {
  const invoke = getInvoke();
  if (!invoke) throw new Error('Native desktop bridge unavailable');
  return invoke<NativeApprovedFolder>('add_approved_folder', { folderPath });
}

export async function nativeScanAndSyncFolders(): Promise<number> {
  const invoke = getInvoke();
  if (!invoke) throw new Error('Native desktop bridge unavailable');
  return invoke<number>('scan_and_sync_folders');
}

export async function nativeStartStream(): Promise<void> {
  const invoke = getInvoke();
  if (!invoke) return;
  await invoke('start_agent_stream');
}

export async function nativeStopStream(): Promise<void> {
  const invoke = getInvoke();
  if (!invoke) return;
  await invoke('stop_agent_stream');
}
