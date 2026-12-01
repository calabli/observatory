import { usageCall } from "../native/usageClient";
import {
  normalizeTopBarConfig,
  type TopBarConfig,
  type TopBarDisplayInfo,
} from "./topBarConfig";

const DEFAULT_DISPLAY_INFO: TopBarDisplayInfo = {
  hasNotch: false,
  notchWidth: 0,
  menuBarHeight: 28,
  platform: /Mac/i.test(navigator.platform) ? "macos" : "desktop",
  monitorId: "",
  monitorName: "",
  monitors: [],
};

export async function loadTopBarConfig(): Promise<TopBarConfig> {
  try {
    const raw = await usageCall<unknown>("top_bar_config_get");
    return normalizeTopBarConfig(raw);
  } catch {
    return normalizeTopBarConfig(null);
  }
}

let saveQueue = Promise.resolve();
let pendingSaves = 0;

export function hasPendingTopBarConfigSave(): boolean {
  return pendingSaves > 0;
}

export function saveAndSyncTopBarConfig(
  config: TopBarConfig,
  previous: TopBarConfig,
): Promise<TopBarConfig> {
  const normalized = normalizeTopBarConfig(config);
  pendingSaves++;
  const saved = saveQueue
    .then(async () => {
      if (!window.__TAURI_INTERNALS__) {
        await usageCall<unknown>("top_bar_config_save", normalized);
        return normalized;
      }
      // The desktop command merges only edited fields into the latest config,
      // including edits from the settings window, other bars and the tray.
      const patch = Object.fromEntries(
        Object.entries(normalized).filter(
          ([key, value]) =>
            key !== "modules" && value !== previous[key as keyof TopBarConfig],
        ),
      );
      const modules = Object.fromEntries(
        Object.entries(normalized.modules).filter(
          ([key, value]) =>
            value !== previous.modules[key as keyof TopBarConfig["modules"]],
        ),
      );
      if (Object.keys(modules).length > 0) patch.modules = modules;
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<TopBarConfig>("top_bar_sync", { patch });
    })
    .finally(() => {
      pendingSaves--;
    });
  // Each caller still receives its own error. The next edit can proceed.
  saveQueue = saved.then(
    () => undefined,
    () => undefined,
  );
  return saved;
}

export async function resizeTopBarWindow(
  width: number,
  height: number,
  expanded: boolean,
): Promise<void> {
  if (!window.__TAURI_INTERNALS__) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("top_bar_resize", { width, height, expanded });
}

export async function setTopBarDragOffset(offsetX: number): Promise<void> {
  if (!window.__TAURI_INTERNALS__) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("top_bar_set_offset", { offsetX });
}

export async function getTopBarDisplayInfo(): Promise<TopBarDisplayInfo> {
  if (!window.__TAURI_INTERNALS__) return DEFAULT_DISPLAY_INFO;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<TopBarDisplayInfo>("top_bar_display_info");
  } catch {
    return DEFAULT_DISPLAY_INFO;
  }
}

export async function runTopBarAction(
  action: "open" | "settings" | "hide",
): Promise<void> {
  if (!window.__TAURI_INTERNALS__) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("top_bar_action", { action });
}
