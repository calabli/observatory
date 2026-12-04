import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  KeyRound,
  Laptop,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { isMobilePlatform } from "../mobile";
import { usageCall } from "../native/usageClient";
import { DevicePairModal, type PairModalSeed } from "./DevicePairModal";
import type {
  DeviceMode,
  Discovered,
  LanSettings,
  LanStatus,
  NativeStatus,
  Peer,
} from "./types";
import { friendlyError, timeLabel } from "./ui";
import { countSyncFailures, deviceMode, type SyncResult } from "./usageShared";

type Notice = {
  tone: "ok" | "info" | "err";
  text: string;
};

type SettingsTab = "sharing" | "api" | "incoming";

type ActivePairCode = {
  code: string;
  expiresAt: number;
  id: string;
};

const COUNT_FORMAT = new Intl.NumberFormat("zh-CN");

function formatPairCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

function formatCountdown(remainingSecs: number): string {
  const clamped = Math.max(0, remainingSecs);
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function modeLabel(mode: DeviceMode): string {
  if (mode === "sync") return "同步";
  if (mode === "readonly") return "只读";
  return "停用";
}

function DeviceRow({
  device,
  mode,
  isSyncing,
  isModePending,
  isRemoving,
  confirmingRemove,
  onChangeMode,
  onSyncOne,
  onRepair,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  device: Peer;
  mode: DeviceMode;
  isSyncing: boolean;
  isModePending: boolean;
  isRemoving: boolean;
  confirmingRemove: boolean;
  onChangeMode: (next: DeviceMode) => void;
  onSyncOne: () => void;
  onRepair: () => void;
  onRequestRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}) {
  const hasLocalData = device.hasSnapshot === true || device.lastImported > 0;
  const isError = mode === "sync" && Boolean(device.lastError);
  const needsPair = mode === "sync" && !device.paired;
  const isReadOnly = mode === "readonly";
  const isDisabled = mode === "disabled";

  const iconClass = isDisabled
    ? "dm-device-icon muted"
    : isReadOnly
      ? "dm-device-icon readonly"
      : needsPair
        ? "dm-device-icon warn"
        : isError
          ? "dm-device-icon error"
          : "dm-device-icon ok";

  return (
    <div
      className={`dm-device-card ${mode} ${isError ? "has-error" : ""} ${needsPair ? "needs-pair" : ""}`}
      data-device-id={device.deviceId}
      data-device-mode={mode}
    >
      <div className="dm-device-main">
        <span className={iconClass} aria-hidden="true">
          {isReadOnly ? (
            <Eye size={16} />
          ) : needsPair || isError ? (
            <AlertTriangle size={16} />
          ) : (
            <Laptop size={16} />
          )}
        </span>

        <div className="dm-device-info">
          <div className="dm-device-title-row">
            <strong>{device.deviceName}</strong>
            <span className={`dm-role-pill ${mode}`}>
              {isReadOnly ? "只读 · 仅查询" : modeLabel(mode)}
            </span>
            {device.lastImported > 0 && (
              <span className="dm-record-pill">
                {COUNT_FORMAT.format(device.lastImported)} 条记录
              </span>
            )}
          </div>

          <div className="dm-device-meta">
            <span className="dm-mono">
              {device.host}:{device.port}
            </span>
            <span className="dm-dot" aria-hidden="true">
              ·
            </span>
            {isSyncing ? (
              <span className="dm-status-accent">正在拉取最新用量…</span>
            ) : isDisabled ? (
              <span className="dm-status-muted">
                已停用 · 不参与查询与同步（保留本地缓存）
              </span>
            ) : isReadOnly ? (
              <span className="dm-status-readonly">
                {hasLocalData
                  ? `使用本地快照查询${device.lastSyncAt ? ` · 更新于 ${timeLabel(device.lastSyncAt)}` : ""} · 同步时跳过${!device.paired ? "（远端已解绑）" : ""}`
                  : "暂无本地快照 · 可切换为「同步」拉取一次数据"}
              </span>
            ) : needsPair ? (
              <span className="dm-status-warn">
                授权已失效，需要重新配对后才能继续同步
              </span>
            ) : isError ? (
              <span className="dm-status-err" title={device.lastError}>
                {device.lastError}
              </span>
            ) : device.lastSyncAt ? (
              <span className="dm-status-ok">
                已同步 · {timeLabel(device.lastSyncAt)}
              </span>
            ) : (
              <span className="dm-status-muted">正在首次同步…</span>
            )}
          </div>
        </div>

        <div className="dm-device-controls">
          {mode === "sync" && (
            <div className="dm-quick-actions">
              {needsPair ? (
                <>
                  <button
                    type="button"
                    className="button primary dm-compact-btn"
                    onClick={onRepair}
                  >
                    <Link2 size={13} />
                    重新配对
                  </button>
                  {hasLocalData && (
                    <button
                      type="button"
                      className="button dm-compact-btn"
                      disabled={isModePending}
                      onClick={() => onChangeMode("readonly")}
                    >
                      <Eye size={13} />
                      转为只读
                    </button>
                  )}
                </>
              ) : isError ? (
                <>
                  <button
                    type="button"
                    className="button dm-compact-btn"
                    disabled={isSyncing}
                    onClick={onSyncOne}
                  >
                    <RefreshCw
                      size={13}
                      className={isSyncing ? "dm-spin" : undefined}
                    />
                    {isSyncing ? "重试中…" : "重试"}
                  </button>
                  <button
                    type="button"
                    className="button dm-compact-btn"
                    disabled={isModePending}
                    onClick={() => onChangeMode("readonly")}
                  >
                    <Eye size={13} />
                    转为只读
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="button dm-compact-btn"
                  disabled={isSyncing}
                  onClick={onSyncOne}
                >
                  <RefreshCw
                    size={13}
                    className={isSyncing ? "dm-spin" : undefined}
                  />
                  {isSyncing ? "同步中…" : "同步"}
                </button>
              )}
            </div>
          )}

          <div
            className="dm-mode-segment"
            role="radiogroup"
            aria-label={`${device.deviceName} 的同步模式`}
          >
            {(["sync", "readonly", "disabled"] as const).map((option) => {
              const active = mode === option;
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={isModePending || isRemoving}
                  className={`dm-mode-opt ${option} ${active ? "active" : ""}`}
                  onClick={() => {
                    if (!active) onChangeMode(option);
                  }}
                >
                  {modeLabel(option)}
                </button>
              );
            })}
          </div>

          {!confirmingRemove && (
            <button
              type="button"
              className="button dm-icon-danger"
              title={`移除 ${device.deviceName}`}
              aria-label={`移除 ${device.deviceName}`}
              disabled={isRemoving}
              onClick={onRequestRemove}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      {confirmingRemove && (
        <div className="dm-confirm-bar" role="alert">
          <span>
            确认移除「{device.deviceName}
            」？将清除本机缓存的快照与授权，不影响对方设备数据。
          </span>
          <div className="dm-confirm-actions">
            <button
              type="button"
              className="button dm-compact-btn"
              disabled={isRemoving}
              onClick={onCancelRemove}
            >
              取消
            </button>
            <button
              type="button"
              className="button dm-danger-btn dm-compact-btn"
              disabled={isRemoving}
              onClick={onConfirmRemove}
            >
              {isRemoving ? "移除中…" : "确认移除"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function DeviceManagerImpl() {
  const qc = useQueryClient();
  const isAndroid = isMobilePlatform();

  const [isVisible, setIsVisible] = useState(
    typeof document === "undefined"
      ? true
      : document.visibilityState === "visible",
  );
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const followUpTimers = useRef<number[]>([]);

  // Local Hero state
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [copiedIp, setCopiedIp] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [pairCode, setPairCode] = useState<ActivePairCode | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  // Add / Re-pair modal state
  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [repairSeed, setRepairSeed] = useState<PairModalSeed | null>(null);
  const [found, setFound] = useState<Discovered[]>([]);
  const [hasScanned, setHasScanned] = useState(false);

  // Per-device action states (no global lock across unrelated cards)
  const [syncingIds, setSyncingIds] = useState<Set<string>>(() => new Set());
  const [pendingModeIds, setPendingModeIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removingIds, setRemovingIds] = useState<Set<string>>(() => new Set());
  const [revokingIncomingIds, setRevokingIncomingIds] = useState<Set<string>>(
    () => new Set(),
  );

  // Bottom settings state
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("sharing");
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [portError, setPortError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [copiedApiKey, setCopiedApiKey] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [confirmApiAction, setConfirmApiAction] = useState<
    "rotate" | "revoke" | null
  >(null);

  const showNotice = useCallback((tone: Notice["tone"], text: string) => {
    if (noticeTimer.current !== null) {
      window.clearTimeout(noticeTimer.current);
      noticeTimer.current = null;
    }
    setNotice({ tone, text });
    if (tone !== "err") {
      noticeTimer.current = window.setTimeout(() => {
        setNotice(null);
        noticeTimer.current = null;
      }, 4500);
    }
  }, []);

  const scheduleUsageRefresh = useCallback(() => {
    for (const delay of [2000, 5000]) {
      const timer = window.setTimeout(() => {
        void qc.invalidateQueries({ queryKey: ["usage"] });
      }, delay);
      followUpTimers.current.push(timer);
    }
  }, [qc]);

  useEffect(() => {
    const onVisChange = () => {
      setIsVisible(document.visibilityState === "visible");
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      if (noticeTimer.current !== null) {
        window.clearTimeout(noticeTimer.current);
      }
      for (const id of followUpTimers.current) window.clearTimeout(id);
      followUpTimers.current = [];
    };
  }, []);

  const pairRemainingSecs = pairCode
    ? Math.max(0, pairCode.expiresAt - nowSec)
    : 0;

  useEffect(() => {
    if (!pairOpen || !pairCode) return;
    setNowSec(Math.floor(Date.now() / 1000));
    const id = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [pairOpen, pairCode]);

  const apiKeyStatus = useQuery({
    queryKey: ["usage", "api-key-status"],
    queryFn: () => usageCall<{ configured: boolean }>("usage_api_key_status"),
    enabled: !isAndroid,
  });

  const state = useQuery({
    queryKey: ["usage", "lan"],
    queryFn: () => usageCall<LanStatus>("lan_status"),
    staleTime: 5000,
    refetchInterval: !isVisible
      ? false
      : pairOpen && pairCode && pairRemainingSecs > 0
        ? 3000
        : 10000,
  });
  const pairExpired =
    pairCode !== null &&
    (pairRemainingSecs === 0 ||
      (state.data?.pairCodeId === pairCode.id &&
        state.data?.pairCodeActive === false));

  const status = useQuery({
    queryKey: ["usage", "status"],
    queryFn: () => usageCall<NativeStatus>("status"),
    staleTime: 10000,
    enabled: !isAndroid,
  });

  const incoming = useQuery({
    queryKey: ["usage", "incoming"],
    queryFn: () => usageCall<string[]>("lan_incoming_list"),
    refetchInterval: isVisible ? 30000 : false,
  });

  // Detect pairing code consumption by a peer automatically.
  useEffect(() => {
    if (!pairCode || state.data?.pairCodeUsedId !== pairCode.id) return;
    setPairCode(null);
    setPairOpen(false);
    showNotice("ok", "配对成功");
    void qc.invalidateQueries({ queryKey: ["usage"] });
    scheduleUsageRefresh();
  }, [
    pairCode,
    state.data?.pairCodeUsedId,
    qc,
    showNotice,
    scheduleUsageRefresh,
  ]);

  const invalidateAll = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: ["usage"] });
  }, [qc]);

  const invalidateDevices = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["usage", "lan"] }),
      qc.invalidateQueries({ queryKey: ["usage", "incoming"] }),
    ]);
  }, [qc]);

  const latestSettings = useRef<LanSettings | null>(null);
  const pendingSaves = useRef(0);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());

  const saveSettings = useMutation({
    mutationFn: ({
      settings,
    }: {
      settings: LanSettings;
      successNotice?: string;
    }) => {
      const run = saveChain.current
        .catch(() => undefined)
        .then(() => usageCall("lan_settings_save", settings));
      saveChain.current = run;
      return run;
    },
    onMutate: async ({ settings }) => {
      await qc.cancelQueries({ queryKey: ["usage", "lan"] });
      qc.setQueryData<LanStatus>(["usage", "lan"], (old) =>
        old ? { ...old, settings } : old,
      );
    },
    onSuccess: (_res, { successNotice }) => {
      if (successNotice) showNotice("ok", successNotice);
    },
    onError: (err) => {
      if (pendingSaves.current <= 1) latestSettings.current = null;
      showNotice("err", `保存设置失败：${friendlyError(err)}`);
    },
    onSettled: async () => {
      pendingSaves.current = Math.max(0, pendingSaves.current - 1);
      if (pendingSaves.current === 0) {
        latestSettings.current = null;
        await invalidateDevices();
      }
    },
  });

  const config = state.data?.settings;
  const devices = useMemo(
    () => state.data?.devices ?? [],
    [state.data?.devices],
  );
  const localAddresses = state.data?.localAddresses ?? [];
  const primaryLanIp = localAddresses[0] ?? null;

  const updateSettings = (
    patch:
      | Partial<LanSettings>
      | ((current: LanSettings) => Partial<LanSettings>),
    successNotice?: string,
  ) => {
    const base = latestSettings.current ?? config;
    if (!base) return;
    const next = {
      ...base,
      ...(typeof patch === "function" ? patch(base) : patch),
    };
    latestSettings.current = next;
    pendingSaves.current += 1;
    saveSettings.mutate({ settings: next, successNotice });
  };

  const discovery = useMutation({
    mutationFn: () => usageCall<Discovered[]>("lan_discover"),
    onSuccess: (r) => {
      setFound(r);
      setHasScanned(true);
    },
    onError: (err) => {
      setHasScanned(true);
      showNotice("err", `局域网扫描失败：${friendlyError(err)}`);
    },
  });

  const connect = useMutation({
    mutationFn: (args: {
      host: string;
      port?: number;
      code: string;
      readOnlyAfterSync?: boolean;
    }) =>
      usageCall<{ syncPending?: boolean; readOnlyAfterSync?: boolean }>(
        "lan_connect",
        args,
      ),
    onSuccess: async (r) => {
      setPairModalOpen(false);
      setRepairSeed(null);
      connect.reset();
      showNotice(
        "ok",
        r.readOnlyAfterSync
          ? "已配对，首次同步完成后将自动设为只读模式。"
          : r.syncPending
            ? "已连接，正在后台同步用量数据…"
            : "设备已连接。",
      );
      void invalidateAll();
      scheduleUsageRefresh();
    },
  });

  const generateCode = useMutation({
    mutationFn: () => usageCall<ActivePairCode>("lan_pair_code"),
    onSuccess: (r) => {
      setPairCode(r);
      setNowSec(Math.floor(Date.now() / 1000));
      setPairOpen(true);
      setCopiedCode(false);
      void invalidateDevices();
    },
    onError: (err) => {
      showNotice("err", `生成配对码失败：${friendlyError(err)}`);
    },
  });

  const changeMode = useMutation({
    mutationFn: (args: { deviceId: string; mode: DeviceMode }) =>
      usageCall("lan_device_mode", args),
    onMutate: async ({ deviceId, mode }) => {
      setPendingModeIds((prev) => new Set(prev).add(deviceId));
      await qc.cancelQueries({ queryKey: ["usage", "lan"] });
      const previous = qc.getQueryData<LanStatus>(["usage", "lan"]);
      qc.setQueryData<LanStatus>(["usage", "lan"], (old) => {
        if (!old) return old;
        return {
          ...old,
          devices: old.devices.map((d) => {
            if (d.deviceId !== deviceId) return d;
            if (mode === "sync") {
              return { ...d, enabled: true, syncEnabled: true };
            }
            if (mode === "readonly") {
              return {
                ...d,
                enabled: true,
                syncEnabled: false,
                lastError: undefined,
              };
            }
            return { ...d, enabled: false, lastError: undefined };
          }),
        };
      });
      return { previous, deviceId };
    },
    onSuccess: (_res, { mode }) => {
      if (mode === "readonly") {
        showNotice(
          "info",
          "已切换为只读模式：保留用于查询，后续同步将跳过该设备。",
        );
      } else if (mode === "sync") {
        showNotice("info", "已切换为同步模式：将参与查询与自动/手动同步。");
      } else {
        showNotice(
          "info",
          "已停用该设备：暂不参与查询与同步，本地缓存已保留。",
        );
      }
    },
    onError: (err, _vars, ctx) => {
      const previousDevice = ctx?.previous?.devices.find(
        (d) => d.deviceId === ctx.deviceId,
      );
      if (previousDevice) {
        qc.setQueryData<LanStatus>(["usage", "lan"], (old) =>
          old
            ? {
                ...old,
                devices: old.devices.map((d) =>
                  d.deviceId === previousDevice.deviceId ? previousDevice : d,
                ),
              }
            : old,
        );
      }
      showNotice("err", `切换模式失败：${friendlyError(err)}`);
    },
    onSettled: async (_data, _err, { deviceId }) => {
      setPendingModeIds((prev) => {
        const next = new Set(prev);
        next.delete(deviceId);
        return next;
      });
      await invalidateAll();
    },
  });

  const syncSingle = useMutation({
    mutationFn: (deviceId: string) =>
      usageCall<{ imported: number }>("scan_remote_sync", { deviceId }),
    onMutate: (deviceId) => {
      setSyncingIds((prev) => new Set(prev).add(deviceId));
    },
    onSuccess: async (r, deviceId) => {
      const name =
        devices.find((d) => d.deviceId === deviceId)?.deviceName ?? "设备";
      showNotice(
        "ok",
        r.imported > 0
          ? `「${name}」同步完成，更新 ${COUNT_FORMAT.format(r.imported)} 条记录。`
          : `「${name}」已是最新，无需更新。`,
      );
      await invalidateAll();
    },
    onError: async (err, deviceId) => {
      const name =
        devices.find((d) => d.deviceId === deviceId)?.deviceName ?? "设备";
      showNotice("err", `「${name}」同步失败：${friendlyError(err)}`);
      await invalidateDevices();
    },
    onSettled: (_data, _err, deviceId) => {
      setSyncingIds((prev) => {
        const next = new Set(prev);
        next.delete(deviceId);
        return next;
      });
    },
  });

  const syncAll = useMutation({
    mutationFn: () => usageCall<SyncResult>("sync"),
    onSuccess: async (r) => {
      const failures = countSyncFailures(r);
      const skipped = r.skippedReadOnly ?? 0;
      const skippedNote = skipped > 0 ? `（已跳过 ${skipped} 台只读设备）` : "";
      if (failures > 0) {
        showNotice("err", `同步未全部完成：${failures} 项失败${skippedNote}。`);
      } else {
        showNotice("ok", `已完成同步${skippedNote}。`);
      }
      await invalidateAll();
    },
    onError: (err) => {
      showNotice("err", `同步失败：${friendlyError(err)}`);
    },
  });

  const disconnect = useMutation({
    mutationFn: (deviceId: string) =>
      usageCall<{ remoteRevoked: boolean }>("lan_disconnect", { deviceId }),
    onMutate: (deviceId) => {
      setRemovingIds((prev) => new Set(prev).add(deviceId));
    },
    onSuccess: async (r) => {
      setConfirmRemoveId(null);
      showNotice(
        "info",
        r.remoteRevoked
          ? "已移除设备并撤销远端授权。"
          : "已从本机移除；若对方列表中仍显示本机，可在对方端移除。",
      );
      await invalidateAll();
    },
    onError: (err) => {
      showNotice("err", `移除设备失败：${friendlyError(err)}`);
    },
    onSettled: (_data, _err, deviceId) => {
      setRemovingIds((prev) => {
        const next = new Set(prev);
        next.delete(deviceId);
        return next;
      });
    },
  });

  const revokeIncoming = useMutation({
    mutationFn: (deviceId: string) =>
      usageCall("lan_incoming_revoke", { deviceId }),
    onMutate: (deviceId) => {
      setRevokingIncomingIds((prev) => new Set(prev).add(deviceId));
    },
    onSuccess: async () => {
      showNotice("info", "已撤销对方的入站访问授权。");
      await invalidateDevices();
    },
    onError: (err) => {
      showNotice("err", `撤销授权失败：${friendlyError(err)}`);
    },
    onSettled: (_data, _err, deviceId) => {
      setRevokingIncomingIds((prev) => {
        const next = new Set(prev);
        next.delete(deviceId);
        return next;
      });
    },
  });

  const generateApiKey = useMutation({
    mutationFn: () => usageCall<{ key: string }>("usage_api_key_rotate"),
    onSuccess: (r) => {
      setApiKey(r.key);
      setConfirmApiAction(null);
      setCopiedApiKey(false);
      showNotice("ok", "已生成新的只读 API 密钥，请立即复制保存。");
      void qc.invalidateQueries({ queryKey: ["usage", "api-key-status"] });
    },
    onError: (err) => {
      showNotice("err", `生成 API 密钥失败：${friendlyError(err)}`);
    },
  });

  const revokeApiKey = useMutation({
    mutationFn: () => usageCall("usage_api_key_revoke"),
    onSuccess: () => {
      setApiKey(null);
      setConfirmApiAction(null);
      showNotice("info", "只读 API 密钥已停用。");
      void qc.invalidateQueries({ queryKey: ["usage", "api-key-status"] });
    },
    onError: (err) => {
      showNotice("err", `停用 API 密钥失败：${friendlyError(err)}`);
    },
  });

  // Partition devices into Sync / Read-only / Disabled
  const { syncDevices, readOnlyDevices, disabledDevices, pairedIds } =
    useMemo(() => {
      const syncList: Peer[] = [];
      const readOnlyList: Peer[] = [];
      const disabledList: Peer[] = [];
      const pairedSet = new Set<string>();
      for (const d of devices) {
        if (d.paired) pairedSet.add(d.deviceId);
        const m = deviceMode(d);
        if (m === "sync") syncList.push(d);
        else if (m === "readonly") readOnlyList.push(d);
        else disabledList.push(d);
      }
      return {
        syncDevices: syncList,
        readOnlyDevices: readOnlyList,
        disabledDevices: disabledList,
        pairedIds: pairedSet,
      };
    }, [devices]);

  const syncableCount = syncDevices.filter((d) => d.paired).length;
  const displayDeviceName =
    config?.deviceName?.trim() || state.data?.local.deviceName || "本机";
  const activePort = config?.port ?? 17891;
  const incomingList = incoming.data ?? [];

  const copyText = async (text: string, onDone: (v: boolean) => void) => {
    try {
      await navigator.clipboard.writeText(text);
      onDone(true);
      window.setTimeout(() => onDone(false), 1800);
    } catch {
      showNotice("err", "无法访问剪贴板，请手动选择复制。");
    }
  };

  const openAddModal = () => {
    setRepairSeed(null);
    connect.reset();
    setPairModalOpen(true);
    discovery.mutate();
  };

  const openRepairModal = (device: Peer) => {
    setRepairSeed({
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      host: device.host,
      port: device.port,
    });
    connect.reset();
    setPairModalOpen(true);
  };

  const togglePairDrawer = () => {
    if (pairOpen) {
      setPairOpen(false);
      return;
    }
    if (pairCode && !pairExpired) {
      setPairOpen(true);
    } else {
      generateCode.mutate();
    }
  };

  const startEditingName = () => {
    setNameDraft(config?.deviceName ?? state.data?.local.deviceName ?? "");
    setEditingName(true);
  };

  const commitName = () => {
    const trimmed = nameDraft.trim();
    setEditingName(false);
    if (!config) return;
    if (trimmed !== config.deviceName) {
      updateSettings({ deviceName: trimmed }, "本机显示名称已更新。");
    }
  };

  const applyPort = () => {
    if (!config || portDraft === null) return;
    const parsed = Number(portDraft.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setPortError("请输入 1024 – 65535 之间的整数端口。");
      return;
    }
    setPortError(null);
    setPortDraft(null);
    if (parsed !== config.port) {
      updateSettings({ port: parsed }, `监听端口已更新为 ${parsed}。`);
    }
  };

  const effectivePortValue = portDraft ?? String(activePort);
  const portDirty =
    portDraft !== null && portDraft.trim() !== String(activePort);

  const apiUrlSample = `http://127.0.0.1:${activePort}/api/v1/usage/summary?days=7&groupBy=day`;
  const curlSample = `curl -H "X-API-Key: <API_KEY>" "${apiUrlSample}"`;

  const renderDeviceRow = (d: Peer) => {
    const m = deviceMode(d);
    return (
      <DeviceRow
        key={d.deviceId}
        device={d}
        mode={m}
        isSyncing={syncingIds.has(d.deviceId)}
        isModePending={pendingModeIds.has(d.deviceId)}
        isRemoving={removingIds.has(d.deviceId)}
        confirmingRemove={confirmRemoveId === d.deviceId}
        onChangeMode={(next) =>
          changeMode.mutate({ deviceId: d.deviceId, mode: next })
        }
        onSyncOne={() => syncSingle.mutate(d.deviceId)}
        onRepair={() => openRepairModal(d)}
        onRequestRemove={() => setConfirmRemoveId(d.deviceId)}
        onCancelRemove={() => setConfirmRemoveId(null)}
        onConfirmRemove={() => disconnect.mutate(d.deviceId)}
      />
    );
  };

  return (
    <div className="native-devices dm-root">
      {/* Initial load error only */}
      {state.error && (
        <div className="dm-banner err" role="alert">
          <span>无法读取局域网状态：{friendlyError(state.error)}</span>
          <button
            type="button"
            className="button dm-compact-btn"
            onClick={() => void state.refetch()}
          >
            重试
          </button>
        </div>
      )}

      {/* Scoped dismissable feedback notice */}
      {notice && (
        <div
          className={`dm-banner ${notice.tone}`}
          role={notice.tone === "err" ? "alert" : "status"}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="dm-banner-close"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 1. Local Node Hero Card */}
      <section className="dm-card dm-hero-card">
        <div className="dm-hero-top">
          <div className="dm-hero-identity">
            <span className="dm-hero-avatar" aria-hidden="true">
              {isAndroid ? <Smartphone size={18} /> : <Laptop size={18} />}
            </span>
            <div className="dm-hero-info">
              <div className="dm-hero-name-row">
                {editingName ? (
                  <div className="dm-inline-edit">
                    <input
                      className="usage-input dm-name-input"
                      aria-label="本机显示名称"
                      autoFocus
                      value={nameDraft}
                      placeholder={state.data?.local.deviceName ?? "本机"}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitName();
                        if (e.key === "Escape") setEditingName(false);
                      }}
                    />
                    <button
                      type="button"
                      className="button primary dm-compact-btn"
                      onClick={commitName}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      className="button dm-compact-btn"
                      onClick={() => setEditingName(false)}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <>
                    <h2>{displayDeviceName}</h2>
                    {config && (
                      <button
                        type="button"
                        className="dm-icon-ghost"
                        title="修改本机显示名称"
                        aria-label="修改本机显示名称"
                        onClick={startEditingName}
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                    {!isAndroid && config && (
                      <span
                        className={`dm-status-pill ${config.enabled ? "online" : "offline"}`}
                      >
                        {config.enabled ? (
                          <Wifi size={12} aria-hidden="true" />
                        ) : (
                          <WifiOff size={12} aria-hidden="true" />
                        )}
                        {config.enabled ? "局域网共享运行中" : "共享已关闭"}
                      </span>
                    )}
                  </>
                )}
              </div>

              <div className="dm-hero-subrow">
                {primaryLanIp ? (
                  <button
                    type="button"
                    className="dm-ip-chip"
                    title={
                      localAddresses.length > 1
                        ? `点击复制主地址（检测到本机地址：${localAddresses.join("、")}）`
                        : "点击复制局域网地址"
                    }
                    onClick={() =>
                      void copyText(
                        `${primaryLanIp}:${activePort}`,
                        setCopiedIp,
                      )
                    }
                  >
                    <span className="dm-mono">
                      {primaryLanIp}:{activePort}
                    </span>
                    {copiedIp ? (
                      <span className="dm-copied-tag">
                        <Check size={12} /> 已复制
                      </span>
                    ) : (
                      <Copy size={12} />
                    )}
                  </button>
                ) : (
                  <span className="dm-hero-port">端口 {activePort}</span>
                )}

                {!isAndroid && config && (
                  <label className="dm-hero-switch">
                    <input
                      className="toggle"
                      type="checkbox"
                      aria-label="开启本机用量共享"
                      checked={config.enabled}
                      onChange={(e) =>
                        updateSettings({ enabled: e.target.checked })
                      }
                    />
                    <span>允许局域网发现与拉取</span>
                  </label>
                )}
              </div>
            </div>
          </div>

          <div className="dm-hero-actions">
            <button
              type="button"
              className={`button dm-compact-btn ${pairOpen ? "dm-btn-active" : ""}`}
              disabled={generateCode.isPending}
              onClick={togglePairDrawer}
            >
              <KeyRound size={14} />
              {generateCode.isPending
                ? "生成中…"
                : pairOpen
                  ? "收起配对码"
                  : "被其他设备连接"}
            </button>
            <button
              type="button"
              className="button primary dm-compact-btn"
              onClick={openAddModal}
            >
              <Plus size={14} />
              添加设备
            </button>
          </div>
        </div>

        {/* Expandable Live-Countdown Pairing Code Drawer */}
        {pairOpen && pairCode && (
          <div className={`dm-pair-drawer ${pairExpired ? "expired" : ""}`}>
            <div className="dm-pair-drawer-main">
              <div className="dm-pair-code-block">
                <span className="dm-pair-code-label">本机一次性配对码</span>
                <strong className="dm-pair-code-digits">
                  {formatPairCode(pairCode.code)}
                </strong>
                <small className="dm-pair-code-meta">
                  {pairExpired ? (
                    <span className="dm-status-err">
                      配对码已失效，请重新生成
                    </span>
                  ) : (
                    <>
                      <span>
                        剩余{" "}
                        <strong
                          className={
                            pairRemainingSecs < 60 ? "dm-status-err" : "dm-mono"
                          }
                        >
                          {formatCountdown(pairRemainingSecs)}
                        </strong>
                      </span>
                      <span className="dm-dot">·</span>
                      <span>对方输入后自动完成双向配对并失效</span>
                    </>
                  )}
                </small>
              </div>

              <div className="dm-pair-drawer-actions">
                <button
                  type="button"
                  className="button dm-compact-btn"
                  disabled={pairExpired}
                  onClick={() => void copyText(pairCode.code, setCopiedCode)}
                >
                  {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                  {copiedCode ? "已复制" : "复制配对码"}
                </button>
                <button
                  type="button"
                  className="button dm-compact-btn"
                  disabled={generateCode.isPending}
                  onClick={() => generateCode.mutate()}
                >
                  <RefreshCw
                    size={13}
                    className={generateCode.isPending ? "dm-spin" : undefined}
                  />
                  刷新
                </button>
              </div>
            </div>

            <div className="dm-pair-progress" aria-hidden="true">
              <div
                className={`dm-pair-progress-bar ${pairRemainingSecs < 60 ? "warn" : ""}`}
                style={{
                  width: `${Math.min(100, (pairRemainingSecs / 300) * 100)}%`,
                }}
              />
            </div>

            {primaryLanIp && (
              <p className="dm-pair-drawer-tip">
                若对方未自动发现本机，可在手动连接中输入{" "}
                <code className="dm-mono">
                  {primaryLanIp}:{activePort}
                </code>
              </p>
            )}
          </div>
        )}
      </section>

      {/* 2. Devices Workspace Card (Grouped: Sync / Read-only / Disabled) */}
      <section className="dm-card">
        <div className="dm-card-head">
          <div>
            <h2>
              我的设备
              {devices.length > 0 && (
                <span className="dm-head-count">（{devices.length}）</span>
              )}
            </h2>
          </div>
          {devices.length > 0 && (
            <button
              type="button"
              className="button dm-compact-btn"
              disabled={syncAll.isPending || syncableCount === 0}
              title={
                syncableCount === 0
                  ? "当前没有可同步的设备"
                  : readOnlyDevices.length > 0
                    ? `仅同步 ${syncableCount} 台同步设备，自动跳过 ${readOnlyDevices.length} 台只读设备`
                    : `同步全部 ${syncableCount} 台同步设备`
              }
              onClick={() => syncAll.mutate()}
            >
              <RefreshCw
                size={14}
                className={syncAll.isPending ? "dm-spin" : undefined}
              />
              {syncAll.isPending ? "同步中…" : `同步全部 (${syncableCount})`}
            </button>
          )}
        </div>

        {devices.length === 0 ? (
          <div className="dm-empty-state">
            <span className="dm-empty-icon" aria-hidden="true">
              <Laptop size={22} />
            </span>
            <strong>尚未配对</strong>
            <div className="dm-empty-actions">
              <button
                type="button"
                className="button primary dm-compact-btn"
                onClick={openAddModal}
              >
                <Plus size={14} />
                扫描并添加设备
              </button>
              <button
                type="button"
                className="button dm-compact-btn"
                disabled={generateCode.isPending}
                onClick={togglePairDrawer}
              >
                <KeyRound size={14} />
                生成本机配对码
              </button>
            </div>
          </div>
        ) : (
          <div className="dm-groups">
            {/* Sync Group */}
            <div className="dm-group">
              <div className="dm-group-head">
                <span className="dm-group-title">
                  <span className="dm-group-dot sync" aria-hidden="true" />
                  同步设备
                  <span className="dm-group-count">{syncDevices.length}</span>
                </span>
                <span className="dm-group-desc">
                  参与查询 · 参与自动与手动同步
                </span>
              </div>
              {syncDevices.length > 0 ? (
                <div className="dm-list">
                  {syncDevices.map(renderDeviceRow)}
                </div>
              ) : (
                <p className="dm-group-empty">
                  暂无同步设备。可将下方只读设备切换为「同步」，或添加新设备。
                </p>
              )}
            </div>

            {/* Read-only Group */}
            <div className="dm-group">
              <div className="dm-group-head">
                <span className="dm-group-title">
                  <span className="dm-group-dot readonly" aria-hidden="true" />
                  只读设备 · 仅用于查询
                  <span className="dm-group-count">
                    {readOnlyDevices.length}
                  </span>
                </span>
                <span className="dm-group-desc">
                  使用本地快照参与统计查询 · 同步数据时跳过
                </span>
              </div>
              {readOnlyDevices.length > 0 ? (
                <div className="dm-list">
                  {readOnlyDevices.map(renderDeviceRow)}
                </div>
              ) : (
                <p className="dm-group-empty">
                  暂无只读设备。对历史归档或暂时离线的设备可切换为「只读」，保留查询且不再触发同步。
                </p>
              )}
            </div>

            {/* Disabled Group (shown only when present) */}
            {disabledDevices.length > 0 && (
              <div className="dm-group">
                <div className="dm-group-head">
                  <span className="dm-group-title">
                    <span
                      className="dm-group-dot disabled"
                      aria-hidden="true"
                    />
                    已停用
                    <span className="dm-group-count">
                      {disabledDevices.length}
                    </span>
                  </span>
                  <span className="dm-group-desc">
                    不参与查询也不同步 · 保留本地缓存
                  </span>
                </div>
                <div className="dm-list">
                  {disabledDevices.map(renderDeviceRow)}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3. Settings & Access Card (Clean Tabs) */}
      {config && (
        <section className="dm-card dm-settings-card">
          <div
            className="dm-settings-tabs"
            role="tablist"
            aria-label="局域网设置"
          >
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "sharing"}
              className={`dm-settings-tab ${settingsTab === "sharing" ? "active" : ""}`}
              onClick={() => setSettingsTab("sharing")}
            >
              共享范围与网络
            </button>
            {!isAndroid && (
              <button
                type="button"
                role="tab"
                aria-selected={settingsTab === "api"}
                className={`dm-settings-tab ${settingsTab === "api" ? "active" : ""}`}
                onClick={() => setSettingsTab("api")}
              >
                只读 HTTP API
                {apiKeyStatus.data?.configured && (
                  <span className="dm-tab-dot" aria-label="已启用" />
                )}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "incoming"}
              className={`dm-settings-tab ${settingsTab === "incoming" ? "active" : ""}`}
              onClick={() => setSettingsTab("incoming")}
            >
              入站访问权限
              {incomingList.length > 0 && (
                <span className="dm-tab-badge">{incomingList.length}</span>
              )}
            </button>
          </div>

          {settingsTab === "sharing" && (
            <div className="dm-settings-body">
              <div className="dm-setting-row">
                <div>
                  <strong>定时同步</strong>
                  <small>仅同步设为「同步」的设备</small>
                </div>
                <input
                  className="toggle"
                  type="checkbox"
                  aria-label="后台自动同步"
                  checked={config.autoSync}
                  onChange={(e) =>
                    updateSettings({ autoSync: e.target.checked })
                  }
                />
              </div>

              {!isAndroid && (
                <>
                  <div className="dm-setting-block">
                    <div className="dm-setting-block-head">
                      <div>
                        <strong>允许共享的应用范围</strong>
                        <small>
                          已选 {config.sharedAppTypes.length} /{" "}
                          {status.data?.sources.length ??
                            config.sharedAppTypes.length}{" "}
                          个工具（仅共享统计指标，不含对话内容与密钥）
                        </small>
                      </div>
                      <div className="dm-chip-actions">
                        <button
                          type="button"
                          className="text-button"
                          onClick={() =>
                            updateSettings({
                              sharedAppTypes: (status.data?.sources ?? []).map(
                                (a) => a.id,
                              ),
                            })
                          }
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => updateSettings({ sharedAppTypes: [] })}
                        >
                          清空
                        </button>
                      </div>
                    </div>

                    <div className="dm-app-chips">
                      {(status.data?.sources ?? []).map((a) => {
                        const checked = config.sharedAppTypes.includes(a.id);
                        return (
                          <button
                            key={a.id}
                            type="button"
                            aria-pressed={checked}
                            className={`dm-app-chip ${checked ? "active" : ""}`}
                            onClick={() => {
                              updateSettings((current) => ({
                                sharedAppTypes: checked
                                  ? current.sharedAppTypes.filter(
                                      (id) => id !== a.id,
                                    )
                                  : [
                                      ...current.sharedAppTypes.filter(
                                        (id) => id !== a.id,
                                      ),
                                      a.id,
                                    ],
                              }));
                            }}
                          >
                            {checked && <Check size={12} aria-hidden="true" />}
                            <span>{a.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="dm-setting-block">
                    <div className="dm-port-row">
                      <div>
                        <strong>局域网监听端口</strong>
                        <small>默认 17891，修改后需确保其他设备更新端口</small>
                      </div>
                      <div className="dm-port-controls">
                        <input
                          type="number"
                          className="usage-input dm-port-input"
                          aria-label="监听端口"
                          min={1024}
                          max={65535}
                          value={effectivePortValue}
                          onChange={(e) => {
                            setPortError(null);
                            setPortDraft(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && portDirty) applyPort();
                          }}
                        />
                        <button
                          type="button"
                          className={`button dm-compact-btn ${portDirty ? "primary" : ""}`}
                          disabled={!portDirty || saveSettings.isPending}
                          onClick={applyPort}
                        >
                          应用端口
                        </button>
                      </div>
                    </div>
                    {portError && (
                      <p className="dm-inline-error" role="alert">
                        {portError}
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {settingsTab === "api" && !isAndroid && (
            <div className="dm-settings-body">
              <div className="dm-setting-row">
                <div>
                  <strong>只读用量 HTTP 接口（TinyPane 等组件）</strong>
                  <small>
                    随局域网共享服务在 0.0.0.0:{activePort} 监听，支持 X-API-Key
                    或 Bearer Token 鉴权；包含本机及已启用的同步/只读设备数据
                    {!config?.enabled && "（需先开启局域网共享才可访问）"}
                  </small>
                </div>
                <span
                  className={`dm-status-pill ${
                    apiKeyStatus.data?.configured && config?.enabled
                      ? "online"
                      : "offline"
                  }`}
                >
                  <ShieldCheck size={12} aria-hidden="true" />
                  {!apiKeyStatus.data?.configured
                    ? "未启用"
                    : config?.enabled
                      ? "已配置密钥"
                      : "共享未开启"}
                </span>
              </div>

              <div className="dm-api-actions">
                <button
                  type="button"
                  className="button dm-compact-btn"
                  disabled={generateApiKey.isPending}
                  onClick={() => {
                    if (apiKeyStatus.data?.configured) {
                      setConfirmApiAction("rotate");
                    } else {
                      generateApiKey.mutate();
                    }
                  }}
                >
                  <KeyRound size={13} />
                  {apiKeyStatus.data?.configured
                    ? "重置 API 密钥"
                    : "生成 API 密钥"}
                </button>
                {apiKeyStatus.data?.configured && (
                  <button
                    type="button"
                    className="button dm-compact-btn"
                    disabled={revokeApiKey.isPending}
                    onClick={() => setConfirmApiAction("revoke")}
                  >
                    停用密钥
                  </button>
                )}
              </div>

              {confirmApiAction && (
                <div className="dm-confirm-bar" role="alert">
                  <span>
                    {confirmApiAction === "rotate"
                      ? "重置后原 API 密钥将立即失效，已接入的组件需要更新密钥，确认继续？"
                      : "停用后外部组件将无法再通过 HTTP API 读取用量，确认停用？"}
                  </span>
                  <div className="dm-confirm-actions">
                    <button
                      type="button"
                      className="button dm-compact-btn"
                      onClick={() => setConfirmApiAction(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="button dm-danger-btn dm-compact-btn"
                      disabled={
                        generateApiKey.isPending || revokeApiKey.isPending
                      }
                      onClick={() => {
                        if (confirmApiAction === "rotate") {
                          generateApiKey.mutate();
                        } else {
                          revokeApiKey.mutate();
                        }
                      }}
                    >
                      {confirmApiAction === "rotate" ? "确认重置" : "确认停用"}
                    </button>
                  </div>
                </div>
              )}

              {apiKey && (
                <div className="dm-apikey-box">
                  <div className="dm-apikey-head">
                    <span>新 API 密钥（仅显示本次，请妥善保存）</span>
                    <button
                      type="button"
                      className="button dm-compact-btn"
                      onClick={() => void copyText(apiKey, setCopiedApiKey)}
                    >
                      {copiedApiKey ? <Check size={13} /> : <Copy size={13} />}
                      {copiedApiKey ? "已复制" : "复制密钥"}
                    </button>
                  </div>
                  <input
                    className="usage-input dm-mono"
                    aria-label="新 API 密钥"
                    readOnly
                    value={apiKey}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                </div>
              )}

              <div className="dm-code-box">
                <code className="dm-mono">{curlSample}</code>
                <button
                  type="button"
                  className="button dm-compact-btn"
                  onClick={() => void copyText(curlSample, setCopiedCurl)}
                >
                  {copiedCurl ? <Check size={13} /> : <Copy size={13} />}
                  {copiedCurl ? "已复制" : "复制命令"}
                </button>
              </div>
            </div>
          )}

          {settingsTab === "incoming" && (
            <div className="dm-settings-body">
              {incomingList.length > 0 ? (
                <div className="dm-incoming-list">
                  {incomingList.map((id) => {
                    const matched = devices.find((d) => d.deviceId === id);
                    const revoking = revokingIncomingIds.has(id);
                    return (
                      <div className="dm-incoming-row" key={id}>
                        <div className="dm-item-info">
                          <strong>{matched?.deviceName ?? id}</strong>
                          <small className="dm-mono">
                            {matched
                              ? `${matched.host}:${matched.port} · ${id}`
                              : id}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="button dm-compact-btn"
                          disabled={revoking}
                          onClick={() => revokeIncoming.mutate(id)}
                        >
                          {revoking ? "撤销中…" : "撤销授权"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="dm-group-empty">
                  当前没有其他设备被授权拉取本机用量。
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {/* Unified Add Device / Re-pair Modal */}
      {pairModalOpen && (
        <DevicePairModal
          repairTarget={repairSeed}
          found={found}
          discovering={discovery.isPending}
          hasScanned={hasScanned}
          pairedIds={pairedIds}
          connecting={connect.isPending}
          connectError={connect.error}
          onClearError={() => connect.reset()}
          onDiscover={() => discovery.mutate()}
          onConnect={(args) => connect.mutate(args)}
          onClose={() => {
            if (connect.isPending) return;
            setPairModalOpen(false);
            setRepairSeed(null);
            connect.reset();
          }}
        />
      )}
    </div>
  );
}

export const DeviceManager = memo(DeviceManagerImpl);
