import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Check,
  RefreshCw,
  Tags,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import { usageCall } from "../native/usageClient";
import type { HistoryRepairResult } from "../types/usage";
import { IS_ANDROID } from "../mobile";
import { UsageDialog, friendlyError } from "./ui";

export function HistoryRepairDialog({
  close,
  openPricing,
  openGuide,
}: {
  close: () => void;
  openPricing?: () => void;
  openGuide?: () => void;
}) {
  const qc = useQueryClient();
  const [repairProviders, setRepairProviders] = useState(!IS_ANDROID);
  const [repairEfforts, setRepairEfforts] = useState(!IS_ANDROID);
  const [recalculateCosts, setRecalculateCosts] = useState(true);
  const [overwriteExistingCosts, setOverwriteExistingCosts] = useState(false);
  const [lastResult, setLastResult] = useState<HistoryRepairResult | null>(
    null,
  );

  const nothingSelected =
    !repairProviders && !repairEfforts && !recalculateCosts;

  const options = {
    repairProviders,
    repairEfforts,
    recalculateCosts,
    overwriteExistingCosts,
  };
  type RepairOptions = typeof options;
  const sameOptions = (a: RepairOptions, b: RepairOptions) =>
    a.repairProviders === b.repairProviders &&
    a.repairEfforts === b.repairEfforts &&
    a.recalculateCosts === b.recalculateCosts &&
    a.overwriteExistingCosts === b.overwriteExistingCosts;

  // Detection scans every local log source, so it runs once when the dialog opens and
  // then only on an explicit 重新检测: toggling options marks the result as outdated
  // instead of starting another full scan.
  const detect = useMutation({
    mutationFn: (opts: RepairOptions) =>
      usageCall<HistoryRepairResult>("history_repair", {
        preview: true,
        ...opts,
      }),
  });
  const runDetect = () => {
    if (!nothingSelected) detect.mutate(options);
  };
  const detectedOnOpen = useRef(false);
  useEffect(() => {
    if (detectedOnOpen.current) return;
    detectedOnOpen.current = true;
    runDetect();
  });
  const detectionCurrent =
    detect.variables != null && sameOptions(detect.variables, options);
  const detecting = detect.isPending;

  const runRepair = useMutation({
    mutationFn: () =>
      usageCall<HistoryRepairResult>("history_repair", {
        preview: false,
        repairProviders,
        repairEfforts,
        recalculateCosts,
        overwriteExistingCosts,
      }),
    onSuccess: async (res) => {
      setLastResult(res);
      // The counts shown were for the data before the repair.
      detect.reset();
      await qc.invalidateQueries({ queryKey: ["usage"] });
    },
  });

  const previewData = detectionCurrent ? detect.data : undefined;
  const totalChanges =
    (previewData?.providers.total ?? 0) +
    (previewData?.efforts?.total ?? 0) +
    (previewData?.costs.total ?? 0);

  const providerBreakdown = previewData
    ? [
        ["OpenCode", previewData.providers.opencode],
        ["Codex", previewData.providers.codex],
        ["Kimi Code", previewData.providers.kimi],
        ["MiniMax Code", previewData.providers.mcode],
        ["30 天前日汇总", previewData.providers.rollups ?? 0],
      ]
    : [];

  const effortBreakdown = previewData?.efforts
    ? [
        ["Claude", previewData.efforts.claude],
        ["Codex", previewData.efforts.codex],
        ["OpenCode", previewData.efforts.opencode],
        ["Pi", previewData.efforts.pi],
        ...(previewData.efforts.agy != null
          ? [["Antigravity/Gemini", previewData.efforts.agy]]
          : []),
      ]
    : [];

  const isBusy = runRepair.isPending;

  const changeOption = (updater: () => void) => {
    if (isBusy) return;
    updater();
    setLastResult(null);
    runRepair.reset();
  };

  return (
    <UsageDialog title="一键修复历史数据" close={close} wide canClose={!isBusy}>
      <div className="usage-note">
        升级版本或配置完各平台独立单价后，可在每台电脑点击一次本功能，自动补回历史记录的真实平台（
        <code>provider_id</code>
        ）并重算历史费用。局域网已配对的其他电脑与手机会在下次同步时自动获取修复后的结果。
      </div>

      {IS_ANDROID && (
        <div className="usage-note">
          Android 端不存放电脑本机 CLI 原始日志；请在各台 Mac / Windows
          电脑端执行一键修复，局域网同步后手机端会自动刷新。本机仍可对已保存的数据执行费用重算。
        </div>
      )}

      <section className="usage-editor repair-options">
        <h3>选择修复范围</h3>
        <label className="repair-option-row">
          <input
            type="checkbox"
            checked={repairProviders}
            disabled={isBusy || IS_ANDROID}
            onChange={(e) =>
              changeOption(() => setRepairProviders(e.target.checked))
            }
          />
          <span>
            <strong>回刷历史平台（provider_id）</strong>
            <small>
              扫描本机 OpenCode / Codex / Kimi Code / MiniMax Code
              原始日志，把旧占位符（如 <code>_opencode_session</code>、
              <code>_codex_session</code>、<code>_kimi_session</code>、
              <code>_mcode_session</code>）还原为真实云平台或供应商标识。
            </small>
          </span>
        </label>

        <label className="repair-option-row">
          <input
            type="checkbox"
            checked={repairEfforts}
            disabled={isBusy || IS_ANDROID}
            onChange={(e) =>
              changeOption(() => setRepairEfforts(e.target.checked))
            }
          />
          <span>
            <strong>补齐历史模型等级（reasoning_effort）</strong>
            <small>
              扫描本机 Claude Code / Codex / OpenCode / Pi / Antigravity /
              Gemini 原始日志与旧记录，统一拆分并补全思考/推理档位（如{" "}
              <code>medium</code>、<code>high</code>、<code>xhigh</code>
              ），用于精细统计和模型榜单按档位对照。
            </small>
          </span>
        </label>

        <label className="repair-option-row">
          <input
            type="checkbox"
            checked={recalculateCosts}
            disabled={isBusy}
            onChange={(e) =>
              changeOption(() => setRecalculateCosts(e.target.checked))
            }
          />
          <span>
            <strong>重算历史费用（明细 + 30 天前日汇总）</strong>
            <small>
              按当前定价表（优先 <code>(平台, 模型)</code> 专属价 →
              全局默认价）重算历史记录的美元费用。
            </small>
          </span>
        </label>

        {recalculateCosts && (
          <div
            className="repair-sub-options"
            role="radiogroup"
            aria-label="费用重算方式"
          >
            <label className="repair-radio-row">
              <input
                type="radio"
                name="repair-cost-mode"
                disabled={isBusy}
                checked={!overwriteExistingCosts}
                onChange={() =>
                  changeOption(() => setOverwriteExistingCosts(false))
                }
              />
              <span>
                <strong>仅补算未计价记录（费用为 0）</strong>
                <small>
                  保留已有费用，仅补算以前缺少单价的 0 费用明细与日汇总。
                </small>
              </span>
            </label>
            <label className="repair-radio-row">
              <input
                type="radio"
                name="repair-cost-mode"
                disabled={isBusy}
                checked={overwriteExistingCosts}
                onChange={() =>
                  changeOption(() => setOverwriteExistingCosts(true))
                }
              />
              <span>
                <strong>按当前价格覆盖重算全部历史费用</strong>
                <small>
                  适合刚为不同云平台配好独立单价后，把过去所有历史记录统一按新单价重新校准。
                </small>
              </span>
            </label>
          </div>
        )}
      </section>

      <section className="repair-preview-card" aria-live="polite">
        <div className="usage-section-title">
          <h3>待修复数据检测结果</h3>
          <button
            type="button"
            className="text-button"
            disabled={nothingSelected || detecting || isBusy}
            onClick={() => {
              runRepair.reset();
              runDetect();
            }}
          >
            <RefreshCw size={12} className={detecting ? "refreshing" : ""} />{" "}
            重新检测
          </button>
        </div>

        {nothingSelected ? (
          <p className="hint">请至少勾选一项修复内容。</p>
        ) : detecting ? (
          <p className="hint">正在扫描本机数据库与原始日志，请稍候…</p>
        ) : detect.isError && detectionCurrent ? (
          <p className="usage-error" role="alert">
            检测失败：{friendlyError(detect.error)}
          </p>
        ) : !previewData ? (
          <p className="hint">
            {lastResult
              ? "修复已完成；如需确认剩余数量，可点击“重新检测”。"
              : "修复范围已变化，请点击“重新检测”查看待修复数量。"}
          </p>
        ) : previewData ? (
          <>
            <div className="repair-summary-grid">
              <div className="repair-metric">
                <span>待回刷平台</span>
                <strong>
                  {previewData.providers.total.toLocaleString()} 条
                </strong>
                <div className="repair-pill-row">
                  {providerBreakdown.map(([name, count]) => (
                    <span
                      key={String(name)}
                      className={`repair-pill ${Number(count) > 0 ? "is-active" : ""}`}
                    >
                      {name}: {Number(count).toLocaleString()}
                    </span>
                  ))}
                </div>
              </div>
              <div className="repair-metric">
                <span>待补齐等级</span>
                <strong>
                  {(previewData.efforts?.total ?? 0).toLocaleString()} 条
                </strong>
                <div className="repair-pill-row">
                  {effortBreakdown.map(([name, count]) => (
                    <span
                      key={String(name)}
                      className={`repair-pill ${Number(count) > 0 ? "is-active" : ""}`}
                    >
                      {name}: {Number(count).toLocaleString()}
                    </span>
                  ))}
                </div>
              </div>
              <div className="repair-metric">
                <span>待重算费用</span>
                <strong>{previewData.costs.total.toLocaleString()} 条</strong>
                <div className="repair-pill-row">
                  <span
                    className={`repair-pill ${previewData.costs.detailRows > 0 ? "is-active" : ""}`}
                  >
                    明细: {previewData.costs.detailRows.toLocaleString()}
                  </span>
                  <span
                    className={`repair-pill ${previewData.costs.rollupRows > 0 ? "is-active" : ""}`}
                  >
                    日汇总: {previewData.costs.rollupRows.toLocaleString()}
                  </span>
                </div>
              </div>
            </div>
            {totalChanges === 0 && !lastResult && (
              <p className="hint" style={{ marginTop: 8 }}>
                当前未发现需要修改的历史记录，数据已是最新状态。
              </p>
            )}
            {previewData.warnings.length > 0 && (
              <div className="usage-note" style={{ marginTop: 8 }}>
                <TriangleAlert size={13} /> 部分数据源跳过：
                {previewData.warnings.join("；")}
              </div>
            )}
          </>
        ) : null}
      </section>

      {lastResult && (
        <div className="usage-success" role="status">
          <Check size={14} />
          <span>
            修复完成：已回刷平台{" "}
            <strong>{lastResult.providers.total.toLocaleString()}</strong>{" "}
            条（OpenCode {lastResult.providers.opencode} · Codex{" "}
            {lastResult.providers.codex} · Kimi {lastResult.providers.kimi} ·
            MCode {lastResult.providers.mcode}
            {(lastResult.providers.rollups ?? 0) > 0
              ? ` · 日汇总 ${lastResult.providers.rollups}`
              : ""}
            ），补齐等级{" "}
            <strong>{(lastResult.efforts?.total ?? 0).toLocaleString()}</strong>{" "}
            条（Claude {lastResult.efforts?.claude ?? 0} · Codex{" "}
            {lastResult.efforts?.codex ?? 0} · OpenCode{" "}
            {lastResult.efforts?.opencode ?? 0} · Pi{" "}
            {lastResult.efforts?.pi ?? 0}
            {(lastResult.efforts?.agy ?? 0) > 0
              ? ` · Antigravity/Gemini ${lastResult.efforts?.agy}`
              : ""}
            ），重算费用{" "}
            <strong>{lastResult.costs.total.toLocaleString()}</strong> 条（明细{" "}
            {lastResult.costs.detailRows} · 日汇总 {lastResult.costs.rollupRows}
            ）。已配对设备会在下次同步时自动更新。
          </span>
        </div>
      )}

      {lastResult && lastResult.warnings.length > 0 && (
        <div className="usage-note">
          <TriangleAlert size={13} /> 执行期间部分数据源跳过：
          {lastResult.warnings.join("；")}
        </div>
      )}

      {runRepair.error && (
        <p className="usage-error" role="alert">
          {friendlyError(runRepair.error)}
        </p>
      )}

      <div className="dialog-actions repair-footer-actions">
        <div className="inline">
          {openPricing && (
            <button
              type="button"
              className="button"
              disabled={isBusy}
              onClick={openPricing}
            >
              <Tags size={13} />
              去配置价格
            </button>
          )}
          {openGuide && (
            <button
              type="button"
              className="button"
              disabled={isBusy}
              onClick={openGuide}
            >
              <BookOpen size={13} />
              配置说明
            </button>
          )}
        </div>
        <div className="inline">
          <button
            type="button"
            className="button"
            disabled={isBusy}
            onClick={close}
          >
            关闭
          </button>
          <button
            type="button"
            className="button primary"
            disabled={
              nothingSelected ||
              detecting ||
              !previewData ||
              isBusy ||
              totalChanges === 0
            }
            onClick={() => runRepair.mutate()}
          >
            <Wrench size={13} />
            {isBusy
              ? "正在修复…"
              : detecting
                ? "检测中…"
                : !previewData
                  ? "请先检测"
                  : totalChanges > 0
                    ? `一键修复（共 ${totalChanges.toLocaleString()} 条）`
                    : "无需修复"}
          </button>
        </div>
      </div>
    </UsageDialog>
  );
}
