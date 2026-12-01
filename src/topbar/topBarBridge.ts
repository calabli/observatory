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

export async function saveAndSyncTopBarConfig(
  config: TopBarConfig,
): Promise<TopBarConfig> {
  const normalized = normalizeTopBarConfig(config);
  await usageCall<unknown>("top_bar_config_save", normalized);
  if (window.__TAURI_INTERNALS__) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("top_bar_sync", { config: normalized });
  }
  return normalized;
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
