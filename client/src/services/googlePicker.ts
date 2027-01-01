/**
 * Optional Google Picker helper for least-privilege `drive.file` access.
 *
 * Allows users to grant Ownify access only to explicitly selected audio files
 * or folders instead of broad `drive.readonly` full-Drive scanning.
 * Gracefully reports `isConfigured()` = false when Picker env keys are unset.
 */

export interface GooglePickedFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

interface PickerConfig {
  apiKey?: string;
  appId?: string;
}

function getPickerConfig(): PickerConfig {
  const env = import.meta.env as Record<string, string | undefined>;
  return {
    apiKey: env.VITE_GOOGLE_PICKER_API_KEY?.trim() || undefined,
    appId: env.VITE_GOOGLE_APP_ID?.trim() || undefined,
  };
}

export function isGooglePickerConfigured(): boolean {
  const cfg = getPickerConfig();
  return Boolean(cfg.apiKey && cfg.appId);
}

let scriptPromise: Promise<void> | null = null;

function loadGapiScript(): Promise<void> {
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[src="https://apis.google.com/js/api.js"]');
    if (existing) {
      resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://apis.google.com/js/api.js';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Google Picker API script.'));
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export async function openGoogleAudioPicker(accessToken: string): Promise<GooglePickedFile[]> {
  const cfg = getPickerConfig();
  if (!cfg.apiKey || !cfg.appId) {
    throw new Error('Google Picker is not configured (set VITE_GOOGLE_PICKER_API_KEY and VITE_GOOGLE_APP_ID).');
  }
  await loadGapiScript();

  const gapi = (window as unknown as {
    gapi?: { load(name: string, cb: () => void): void };
    google?: {
      picker?: {
        ViewId: { DOCS: string };
        Action: { PICKED: string; CANCEL: string };
        Feature: { MULTISELECT_ENABLED: string };
        DocsView: new (viewId: string) => {
          setIncludeFolders(v: boolean): unknown;
          setSelectFolderEnabled(v: boolean): unknown;
          setMimeTypes(mimes: string): unknown;
        };
        PickerBuilder: new () => {
          setAppId(id: string): unknown;
          setOAuthToken(tok: string): unknown;
          setDeveloperKey(key: string): unknown;
          addView(view: unknown): unknown;
          enableFeature(feature: string): unknown;
          setCallback(cb: (data: { action: string; docs?: GooglePickedFile[] }) => void): unknown;
          build(): { setVisible(v: boolean): void };
        };
      };
    };
  }).gapi;

  if (!gapi) throw new Error('Google API loader unavailable.');

  return new Promise((resolve, reject) => {
    gapi.load('picker', () => {
      const pickerNs = (window as unknown as { google?: { picker?: Record<string, any> } }).google?.picker;
      if (!pickerNs) {
        reject(new Error('Google Picker namespace failed to initialize.'));
        return;
      }

      const view = new pickerNs.DocsView(pickerNs.ViewId.DOCS);
      view.setIncludeFolders(true);
      view.setSelectFolderEnabled(true);

      const picker = new pickerNs.PickerBuilder()
        .setAppId(cfg.appId!)
        .setOAuthToken(accessToken)
        .setDeveloperKey(cfg.apiKey!)
        .addView(view)
        .enableFeature(pickerNs.Feature.MULTISELECT_ENABLED)
        .setCallback((data: { action: string; docs?: GooglePickedFile[] }) => {
          if (data.action === pickerNs.Action.PICKED) {
            resolve(data.docs ?? []);
          } else if (data.action === pickerNs.Action.CANCEL) {
            resolve([]);
          }
        })
        .build();

      picker.setVisible(true);
    });
  });
}
