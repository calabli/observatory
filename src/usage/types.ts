import type {
  UsageSummary,
  UsageSummaryByApp,
  DailyStats,
  ModelTrendBucket,
  ProviderStats,
  ModelStats,
  ModelProviderStats,
  ModelEffortStats,
  PaginatedLogs,
  LogFilters,
} from "../types/usage";
export interface SourceStatus {
  id: string;
  name: string;
  nativeSupported: boolean;
  enabled: boolean;
  requests: number;
}
export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  appVersion: string;
  platform: string;
  startedAt: number;
}
export interface NativeStatus {
  version: string;
  dataDir: string;
  databasePath: string;
  device: DeviceInfo;
  ccSwitchPath: string;
  ccSwitchAvailable: boolean;
  detailRecords: number;
  lastScanAt: number | null;
  refreshInterval: string;
  initialImportError?: string | null;
  initialImportNotice?: string | null;
  sources: SourceStatus[];
}
export interface Dashboard {
  summary: UsageSummary;
  byApp: UsageSummaryByApp[];
  trends: DailyStats[];
  modelTrends?: ModelTrendBucket[];
  providers: ProviderStats[];
  models: ModelStats[];
  modelProviders?: ModelProviderStats[];
  modelEfforts?: ModelEffortStats[];
  logs: PaginatedLogs;
  firstDate: string | null;
  /** An effort filter is active and the range includes daily rollups, which keep no effort. */
  effortSkipsRollups?: boolean;
  options: { models: string[]; providers: string[]; efforts?: string[] };
}
export interface UsageFilters extends LogFilters {
  multiDevice: boolean;
  deviceIds?: string[];
  page: number;
  pageSize: number;
}
export interface LanSettings {
  sharedAppTypes: string[];
  enabled: boolean;
  port: number;
  deviceName: string;
  autoSync: boolean;
  autoSyncIntervalSecs: number;
}
export type DeviceMode = "sync" | "readonly" | "disabled";

export interface Peer {
  deviceId: string;
  deviceName: string;
  host: string;
  port: number;
  enabled: boolean;
  syncEnabled?: boolean;
  paired: boolean;
  hasSnapshot?: boolean;
  lastSeenAt?: number;
  lastSyncAt?: number;
  lastError?: string;
  lastImported: number;
}
export interface LanStatus {
  settings: LanSettings;
  local: DeviceInfo;
  devices: Peer[];
  localAddresses?: string[];
  pairCodeActive?: boolean;
  pairCodeExpiresAt?: number | null;
  pairCodeId?: string | null;
  pairCodeUsedId?: string | null;
}
export interface Discovered extends DeviceInfo {
  host: string;
  port: number;
}
