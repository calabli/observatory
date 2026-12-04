import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { Check, Globe, Laptop, Radar, RefreshCw, X } from "lucide-react";
import { ModalDialog } from "../components/ModalDialog";
import type { Discovered } from "./types";
import { friendlyError } from "./ui";

export type PairModalSeed = {
  deviceId?: string;
  deviceName?: string;
  host: string;
  port?: number;
};

type PairTab = "discover" | "manual";

function normalizeHostDisplay(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function OtpCodeInput({
  value,
  onChange,
  onSubmit,
  disabled,
  autoFocus,
  label,
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  label: string;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = Array.from({ length: 6 }, (_, i) => value[i] ?? "");

  useEffect(() => {
    if (!autoFocus) return;
    const idx = Math.min(value.length, 5);
    const timer = window.setTimeout(() => refs.current[idx]?.focus(), 40);
    return () => window.clearTimeout(timer);
    // Focus only on mount / autoFocus toggle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus]);

  const setDigit = (index: number, raw: string) => {
    const clean = raw.replace(/\D/g, "");
    if (!clean) {
      const next = digits.slice();
      next[index] = "";
      onChange(next.join(""));
      return;
    }
    if (clean.length > 1) {
      const merged = clean.slice(0, 6);
      onChange(merged);
      refs.current[Math.min(merged.length, 5)]?.focus();
      return;
    }
    const next = digits.slice();
    next[index] = clean;
    onChange(next.join(""));
    if (index < 5) {
      refs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      if (!digits[index] && index > 0) {
        e.preventDefault();
        const next = digits.slice();
        next[index - 1] = "";
        onChange(next.join(""));
        refs.current[index - 1]?.focus();
      }
      return;
    }
    if (e.key === "ArrowLeft" && index > 0) {
      e.preventDefault();
      refs.current[index - 1]?.focus();
      return;
    }
    if (e.key === "ArrowRight" && index < 5) {
      e.preventDefault();
      refs.current[index + 1]?.focus();
      return;
    }
    if (e.key === "Enter" && value.length === 6) {
      e.preventDefault();
      onSubmit();
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData
      .getData("text")
      .replace(/\D/g, "")
      .slice(0, 6);
    if (!pasted) return;
    e.preventDefault();
    onChange(pasted);
    refs.current[Math.min(pasted.length, 5)]?.focus();
  };

  return (
    <div className="dm-otp-group" role="group" aria-label={label}>
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(el) => {
            refs.current[index] = el;
          }}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          disabled={disabled}
          aria-label={`${label} 第 ${index + 1} 位`}
          className={`dm-otp-box ${digit ? "filled" : ""}`}
          value={digit}
          onChange={(e) => setDigit(index, e.target.value)}
          onKeyDown={(e) => handleKeyDown(index, e)}
          onPaste={handlePaste}
          onFocus={(e) => e.currentTarget.select()}
        />
      ))}
    </div>
  );
}

export function DevicePairModal({
  repairTarget,
  found,
  discovering,
  hasScanned,
  pairedIds,
  connecting,
  connectError,
  onClearError,
  onDiscover,
  onConnect,
  onClose,
}: {
  repairTarget: PairModalSeed | null;
  found: Discovered[];
  discovering: boolean;
  hasScanned: boolean;
  pairedIds: Set<string>;
  connecting: boolean;
  connectError: unknown;
  onClearError: () => void;
  onDiscover: () => void;
  onConnect: (args: {
    host: string;
    port?: number;
    code: string;
    readOnlyAfterSync: boolean;
  }) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const isRepair = repairTarget !== null;
  const [tab, setTab] = useState<PairTab>(isRepair ? "manual" : "discover");
  const [selectedDiscovered, setSelectedDiscovered] =
    useState<Discovered | null>(null);
  const [manualHost, setManualHost] = useState(
    repairTarget
      ? `${repairTarget.host}${repairTarget.port ? `:${repairTarget.port}` : ""}`
      : "",
  );
  const [code, setCode] = useState("");
  const [readOnlyAfterSync, setReadOnlyAfterSync] = useState(false);

  const normalizedManual = normalizeHostDisplay(manualHost);
  const canSubmitDiscovered =
    selectedDiscovered !== null && code.length === 6 && !connecting;
  const canSubmitManual =
    normalizedManual.length > 0 && code.length === 6 && !connecting;

  const submitDiscovered = () => {
    if (!selectedDiscovered || code.length !== 6 || connecting) return;
    onConnect({
      host: selectedDiscovered.host,
      port: selectedDiscovered.port,
      code,
      readOnlyAfterSync,
    });
  };

  const submitManual = () => {
    if (!normalizedManual || code.length !== 6 || connecting) return;
    // Let any user-edited `:port` in the input win; only fall back to the saved repair port
    // when the user entered a bare host without a port suffix.
    const withoutScheme = normalizedManual.replace(/^https?:\/\//i, "");
    const hasPortInInput = /:\d+\/?$/.test(withoutScheme);
    onConnect({
      host: normalizedManual,
      port: isRepair && !hasPortInInput ? repairTarget?.port : undefined,
      code,
      readOnlyAfterSync,
    });
  };

  const switchTab = (next: PairTab) => {
    setTab(next);
    setCode("");
    onClearError();
  };

  return (
    <ModalDialog
      labelledBy={titleId}
      className="dialog usage-dialog dm-pair-modal"
      canClose={!connecting}
      onClose={onClose}
    >
      <div className="dialog-head">
        <div>
          <h2 id={titleId}>
            {isRepair
              ? `重新配对「${repairTarget.deviceName ?? repairTarget.host}」`
              : "添加局域网设备"}
          </h2>
          <p className="dm-modal-subtitle">
            {isRepair
              ? "输入对方当前生成的 6 位配对码即可恢复同步授权"
              : "仅同步用量统计指标，绝不传输对话内容或 API 密钥"}
          </p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭"
          disabled={connecting}
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </div>

      {!isRepair && (
        <div className="dm-modal-tabs" role="tablist" aria-label="添加方式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "discover"}
            className={`dm-modal-tab ${tab === "discover" ? "active" : ""}`}
            onClick={() => switchTab("discover")}
          >
            <Radar size={14} aria-hidden="true" />
            附近自动发现
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "manual"}
            className={`dm-modal-tab ${tab === "manual" ? "active" : ""}`}
            onClick={() => switchTab("manual")}
          >
            <Globe size={14} aria-hidden="true" />
            手动输入 IP
          </button>
        </div>
      )}

      {!isRepair && tab === "discover" ? (
        <div className="dm-modal-body">
          <div className="dm-discover-bar">
            <span className="dm-discover-status">
              {discovering
                ? "正在扫描同一局域网下的观测台设备…"
                : hasScanned
                  ? `发现 ${found.length} 台附近设备`
                  : "准备扫描局域网设备…"}
            </span>
            <button
              type="button"
              className="button dm-compact-btn"
              disabled={discovering}
              onClick={() => {
                onClearError();
                onDiscover();
              }}
            >
              <RefreshCw
                size={13}
                className={discovering ? "dm-spin" : undefined}
              />
              {discovering ? "扫描中…" : "重新扫描"}
            </button>
          </div>

          {found.length > 0 ? (
            <div className="dm-discover-list">
              {found.map((d) => {
                const isPaired = pairedIds.has(d.deviceId);
                const isSelected = selectedDiscovered?.deviceId === d.deviceId;
                return (
                  <div
                    key={d.deviceId}
                    className={`dm-discover-item ${isSelected ? "selected" : ""}`}
                  >
                    <div className="dm-discover-row">
                      <span className="dm-item-icon">
                        <Laptop size={16} />
                      </span>
                      <div className="dm-item-info">
                        <strong>{d.deviceName}</strong>
                        <small>
                          {d.host}:{d.port}
                        </small>
                      </div>
                      {isPaired ? (
                        <span className="dm-badge-connected">
                          <Check size={12} />
                          已连接
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`button dm-compact-btn ${isSelected ? "" : "primary"}`}
                          onClick={() => {
                            onClearError();
                            setCode("");
                            setSelectedDiscovered(isSelected ? null : d);
                          }}
                        >
                          {isSelected ? "收起" : "连接"}
                        </button>
                      )}
                    </div>

                    {isSelected && (
                      <div className="dm-pair-step">
                        <p className="dm-pair-tip">
                          请在「{d.deviceName}
                          」的观测台点击「被其他设备连接」获取 6 位配对码：
                        </p>
                        <OtpCodeInput
                          value={code}
                          onChange={(next) => {
                            onClearError();
                            setCode(next);
                          }}
                          onSubmit={submitDiscovered}
                          disabled={connecting}
                          autoFocus
                          label={`${d.deviceName} 的配对码`}
                        />
                        <label className="dm-readonly-option">
                          <input
                            type="checkbox"
                            checked={readOnlyAfterSync}
                            disabled={connecting}
                            onChange={(e) =>
                              setReadOnlyAfterSync(e.target.checked)
                            }
                          />
                          <span>
                            首次同步完成后自动设为<strong>只读</strong>
                            （仅用于查询，后续不同步）
                          </span>
                        </label>
                        {connectError != null && (
                          <p className="dm-inline-error" role="alert">
                            {friendlyError(connectError)}
                          </p>
                        )}
                        <div className="dm-pair-step-actions">
                          <button
                            type="button"
                            className="button primary dm-compact-btn"
                            disabled={!canSubmitDiscovered}
                            onClick={submitDiscovered}
                          >
                            {connecting ? "配对连接中…" : "确认连接"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="dm-discover-empty">
              <p>
                {discovering
                  ? "正在广播探测局域网设备，请稍候…"
                  : "暂未自动发现设备。请确认对方已打开观测台、开启局域网发现并位于同一子网。"}
              </p>
              {!discovering && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => switchTab("manual")}
                >
                  跨网段或未发现？改用手动输入 IP →
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="dm-modal-body">
          <div className="dm-field">
            <label htmlFor="dm-manual-host">对方局域网地址</label>
            <input
              id="dm-manual-host"
              className="usage-input"
              placeholder="例如 192.168.1.10:17891"
              disabled={connecting}
              value={manualHost}
              onChange={(e) => {
                onClearError();
                setManualHost(e.target.value);
              }}
              data-dialog-autofocus={!isRepair ? "" : undefined}
            />
            {/^https?:\/\//i.test(manualHost.trim()) && (
              <small className="dm-field-hint">
                已自动识别并清理 http:// 前缀 → {normalizedManual}
              </small>
            )}
          </div>

          <div className="dm-field">
            <label>对方 6 位配对码</label>
            <OtpCodeInput
              value={code}
              onChange={(next) => {
                onClearError();
                setCode(next);
              }}
              onSubmit={submitManual}
              disabled={connecting}
              autoFocus={isRepair}
              label="对方的配对码"
            />
          </div>

          {!isRepair && (
            <label className="dm-readonly-option">
              <input
                type="checkbox"
                checked={readOnlyAfterSync}
                disabled={connecting}
                onChange={(e) => setReadOnlyAfterSync(e.target.checked)}
              />
              <span>
                首次同步完成后自动设为<strong>只读</strong>
                （仅用于查询，后续不同步）
              </span>
            </label>
          )}

          {connectError != null && (
            <p className="dm-inline-error" role="alert">
              {friendlyError(connectError)}
            </p>
          )}

          <div className="dm-modal-footer">
            <button
              type="button"
              className="button dm-compact-btn"
              disabled={connecting}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="button primary dm-compact-btn"
              disabled={!canSubmitManual}
              onClick={submitManual}
            >
              {connecting ? "连接中…" : isRepair ? "重新配对" : "确认连接"}
            </button>
          </div>
        </div>
      )}
    </ModalDialog>
  );
}
