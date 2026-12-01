export type TopBarMode = "floating" | "notch" | "strip";
export type TopBarMaterial = "oled" | "glass-dark" | "glass-light";
export type TopBarDensity = "compact" | "standard" | "full";
export type TopBarScope = "all" | "local";
export type TopBarRange = "today" | "7d" | "30d" | "cycle";
export type TopBarDisplayMode = "primary" | "active" | "all" | "specific";
export type TopBarTopPosition = "screen-top" | "below-menubar";

export interface TopBarModules {
  cost: boolean;
  tokens: boolean;
  wave: boolean;
  apps: boolean;
  cache: boolean;
  quota: boolean;
  speed: boolean;
  menubarText: boolean;
}

export interface TopBarConfig {
  enabled: boolean;
  mode: TopBarMode;
  material: TopBarMaterial;
  density: TopBarDensity;
  scope: TopBarScope;
  range: TopBarRange;
  displayMode: TopBarDisplayMode;
  monitorId: string;
  topPosition: TopBarTopPosition;
  hoverExpand: boolean;
  autoFade: boolean;
  /** Tuck the bar into a thin strip at the screen edge until the pointer touches it. */
  autoHide: boolean;
  dragOffsetX: number;
  modules: TopBarModules;
}

export interface TopBarMonitorInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
  hasNotch: boolean;
  notchWidth: number;
  menuBarHeight: number;
}

export interface TopBarDisplayInfo {
  hasNotch: boolean;
  notchWidth: number;
  menuBarHeight: number;
  platform: string;
  monitorId: string;
  monitorName: string;
  monitors: TopBarMonitorInfo[];
}

export interface UsageSpeedSummary {
  speedOutputTokens: number;
  speedGenerationMs: number;
  estSpeedOutputTokens: number;
  estSpeedDurationMs: number;
}

export const DEFAULT_TOP_BAR_MODULES: TopBarModules = {
  cost: true,
  tokens: true,
  wave: true,
  apps: true,
  cache: true,
  quota: false,
  speed: false,
  menubarText: false,
};

export const DEFAULT_TOP_BAR_CONFIG: TopBarConfig = {
  enabled: false,
  mode: "floating",
  material: "oled",
  density: "standard",
  scope: "all",
  range: "today",
  displayMode: "primary",
  monitorId: "",
  topPosition: "below-menubar",
  hoverExpand: true,
  autoFade: false,
  autoHide: false,
  dragOffsetX: 0,
  modules: { ...DEFAULT_TOP_BAR_MODULES },
};

const VALID_MODES = new Set<TopBarMode>(["floating", "notch", "strip"]);
const VALID_MATERIALS = new Set<TopBarMaterial>([
  "oled",
  "glass-dark",
  "glass-light",
]);
const VALID_DENSITIES = new Set<TopBarDensity>(["compact", "standard", "full"]);
const VALID_SCOPES = new Set<TopBarScope>(["all", "local"]);
const VALID_RANGES = new Set<TopBarRange>(["today", "7d", "30d", "cycle"]);
const VALID_DISPLAY_MODES = new Set<TopBarDisplayMode>([
  "primary",
  "active",
  "all",
  "specific",
]);
const VALID_TOP_POSITIONS = new Set<TopBarTopPosition>([
  "screen-top",
  "below-menubar",
]);

export const TOP_BAR_RANGE_ORDER: readonly TopBarRange[] = [
  "today",
  "7d",
  "30d",
  "cycle",
];

export const TOP_BAR_RANGE_LABELS: Record<TopBarRange, string> = {
  today: "今日",
  "7d": "7天",
  "30d": "30天",
  cycle: "周期",
};

export function normalizeTopBarConfig(raw: unknown): TopBarConfig {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawMods =
    obj.modules && typeof obj.modules === "object"
      ? (obj.modules as Record<string, unknown>)
      : {};

  const bool = (v: unknown, fallback: boolean) =>
    typeof v === "boolean" ? v : fallback;
  const num = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(-2000, Math.min(2000, Math.round(v)))
      : fallback;

  const mode =
    typeof obj.mode === "string" && VALID_MODES.has(obj.mode as TopBarMode)
      ? (obj.mode as TopBarMode)
      : DEFAULT_TOP_BAR_CONFIG.mode;
  const material =
    typeof obj.material === "string" &&
    VALID_MATERIALS.has(obj.material as TopBarMaterial)
      ? (obj.material as TopBarMaterial)
      : DEFAULT_TOP_BAR_CONFIG.material;
  const density =
    typeof obj.density === "string" &&
    VALID_DENSITIES.has(obj.density as TopBarDensity)
      ? (obj.density as TopBarDensity)
      : DEFAULT_TOP_BAR_CONFIG.density;
  const scope =
    typeof obj.scope === "string" && VALID_SCOPES.has(obj.scope as TopBarScope)
      ? (obj.scope as TopBarScope)
      : DEFAULT_TOP_BAR_CONFIG.scope;
  const range =
    typeof obj.range === "string" && VALID_RANGES.has(obj.range as TopBarRange)
      ? (obj.range as TopBarRange)
      : DEFAULT_TOP_BAR_CONFIG.range;
  const displayMode =
    typeof obj.displayMode === "string" &&
    VALID_DISPLAY_MODES.has(obj.displayMode as TopBarDisplayMode)
      ? (obj.displayMode as TopBarDisplayMode)
      : DEFAULT_TOP_BAR_CONFIG.displayMode;
  const monitorId = typeof obj.monitorId === "string" ? obj.monitorId : "";
  const topPosition =
    typeof obj.topPosition === "string" &&
    VALID_TOP_POSITIONS.has(obj.topPosition as TopBarTopPosition)
      ? (obj.topPosition as TopBarTopPosition)
      : DEFAULT_TOP_BAR_CONFIG.topPosition;

  return {
    enabled: bool(obj.enabled, DEFAULT_TOP_BAR_CONFIG.enabled),
    mode,
    material,
    density,
    scope,
    range,
    displayMode,
    monitorId,
    topPosition,
    hoverExpand: bool(obj.hoverExpand, DEFAULT_TOP_BAR_CONFIG.hoverExpand),
    autoFade: bool(obj.autoFade, DEFAULT_TOP_BAR_CONFIG.autoFade),
    autoHide: bool(obj.autoHide, DEFAULT_TOP_BAR_CONFIG.autoHide),
    dragOffsetX: num(obj.dragOffsetX, DEFAULT_TOP_BAR_CONFIG.dragOffsetX),
    modules: {
      cost: bool(rawMods.cost, DEFAULT_TOP_BAR_MODULES.cost),
      tokens: bool(rawMods.tokens, DEFAULT_TOP_BAR_MODULES.tokens),
      wave: bool(rawMods.wave, DEFAULT_TOP_BAR_MODULES.wave),
      apps: bool(rawMods.apps, DEFAULT_TOP_BAR_MODULES.apps),
      cache: bool(rawMods.cache, DEFAULT_TOP_BAR_MODULES.cache),
      quota: bool(rawMods.quota, DEFAULT_TOP_BAR_MODULES.quota),
      speed: bool(rawMods.speed, DEFAULT_TOP_BAR_MODULES.speed),
      menubarText: bool(
        rawMods.menubarText,
        DEFAULT_TOP_BAR_MODULES.menubarText,
      ),
    },
  };
}

export function nextTopBarRange(current: TopBarRange): TopBarRange {
  const idx = TOP_BAR_RANGE_ORDER.indexOf(current);
  return TOP_BAR_RANGE_ORDER[(idx + 1) % TOP_BAR_RANGE_ORDER.length];
}

export function shouldShowTopBarModule(
  config: TopBarConfig,
  key: Exclude<keyof TopBarModules, "menubarText">,
): boolean {
  if (!config.modules[key]) return false;
  if (config.density === "compact") {
    return key === "cost" || key === "tokens" || key === "wave";
  }
  return true;
}

export function computeSpeedTokensPerSec(
  speed?: UsageSpeedSummary | null,
): { value: number; estimated: boolean } | null {
  if (!speed) return null;
  if (speed.speedOutputTokens > 0 && speed.speedGenerationMs > 0) {
    const value = (speed.speedOutputTokens * 1000) / speed.speedGenerationMs;
    if (Number.isFinite(value) && value > 0) {
      return { value, estimated: false };
    }
  }
  if (speed.estSpeedOutputTokens > 0 && speed.estSpeedDurationMs > 0) {
    const value =
      (speed.estSpeedOutputTokens * 1000) / speed.estSpeedDurationMs;
    if (Number.isFinite(value) && value > 0) {
      return { value, estimated: true };
    }
  }
  return null;
}

const APP_BAR_COLORS: Record<string, string> = {
  claude: "#d97757",
  codex: "#38bdf8",
  antigravity: "#8b5cf6",
  opencode: "#ec4899",
  gemini: "#3b82f6",
  kimi: "#10b981",
  mcode: "#f59e0b",
  pi: "#14b8a6",
  openclaw: "#ef4444",
  grokbuild: "#a3e635",
  zcode: "#6366f1",
};

const FALLBACK_COLORS = [
  "#7d6eff",
  "#38bdf8",
  "#ec4899",
  "#10b981",
  "#f59e0b",
  "#a855f7",
];

export function appBarColor(appType: string): string {
  const key = appType.toLowerCase();
  if (APP_BAR_COLORS[key]) return APP_BAR_COLORS[key];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}
