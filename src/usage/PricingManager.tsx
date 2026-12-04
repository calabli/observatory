import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Download,
  Plus,
  RefreshCw,
  Search,
  Check,
  Pencil,
  Trash2,
  Wrench,
} from "lucide-react";
import { usageCall } from "../native/usageClient";
import type { KnownProvider, ModelPricing } from "../types/usage";
import { isNonNegativeDecimalString } from "../types/usage";
import { usageApi } from "../lib/api/usage";
import { syncModelsDevPricing } from "../lib/modelsDevAutoSync";
import { fetchModelsDev } from "../lib/modelsDev";
import {
  flattenModels,
  toModelPricing,
  toProviderModelPricing,
} from "../lib/modelsDevPricing";
import { UsageDialog, friendlyError } from "./ui";

const COMMON_CLOUD_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "minimax-cn",
  "openrouter",
  "amazon-bedrock",
  "google-vertex",
  "alibaba",
  "volcengine",
  "moonshotai",
  "zai",
  "xai",
];

const blank: ModelPricing = {
  providerId: "",
  modelId: "",
  displayName: "",
  inputCostPerMillion: "0",
  outputCostPerMillion: "0",
  cacheReadCostPerMillion: "0",
  cacheCreationCostPerMillion: "0",
};

type BackfillScope = {
  count: number;
  providerId?: string;
  modelId?: string;
  includePriced: boolean;
  label: string;
};

type PriceKey = { providerId: string; modelId: string };

/** The key a price is stored under: provider and model id, both case-insensitive. */
function priceKeyOf(p: Pick<ModelPricing, "providerId" | "modelId">): PriceKey {
  return {
    providerId: (p.providerId ?? "").trim().toLowerCase(),
    modelId: p.modelId.trim().toLowerCase(),
  };
}

function samePriceKey(a: PriceKey, b: PriceKey): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

export function PricingManager({
  close,
  openGuide,
  openRepair,
}: {
  close: () => void;
  openGuide?: () => void;
  openRepair?: () => void;
}) {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [scopeFilter, setScopeFilter] = useState<string>("__all__");
  const [catalogSearch, setCatalogSearch] = useState("");
  // The models.dev catalog holds thousands of entries and is filtered key by
  // key: keep the input responsive and filter with a low-priority value.
  const deferredCatalogSearch = useDeferredValue(catalogSearch);
  const [editing, setEditing] = useState<ModelPricing | null>(null);
  /** The (provider, model) key of the row being edited; null while adding a new price. */
  const [editingOrigin, setEditingOrigin] = useState<PriceKey | null>(null);
  const [formError, setFormError] = useState("");
  const [catalog, setCatalog] = useState(false);
  const [includePricedBackfill, setIncludePricedBackfill] = useState(false);
  const [message, setMessage] = useState("");
  const editorRef = useRef<HTMLElement>(null);
  const backfillRef = useRef<HTMLDivElement>(null);

  const prices = useQuery({
    queryKey: ["usage", "prices"],
    queryFn: () => usageCall<ModelPricing[]>("pricing_list"),
  });
  const knownProviders = useQuery({
    queryKey: ["usage", "known-providers"],
    queryFn: () => usageCall<KnownProvider[]>("known_providers"),
    staleTime: 30000,
  });
  const config = useQuery({
    queryKey: ["usage", "price-config"],
    queryFn: usageApi.getModelsDevSyncConfig,
  });
  const remote = useQuery({
    queryKey: ["usage", "models-dev-catalog"],
    queryFn: fetchModelsDev,
    enabled: catalog,
    staleTime: 3600000,
  });

  const providerLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of knownProviders.data ?? []) {
      map.set(p.providerId.toLowerCase(), p.providerName || p.providerId);
    }
    return map;
  }, [knownProviders.data]);

  const providerSuggestions = useMemo(() => {
    const seen = new Set<string>();
    const list: { id: string; label: string }[] = [];
    for (const p of knownProviders.data ?? []) {
      const id = p.providerId.trim();
      const key = id.toLowerCase();
      if (!id || seen.has(key)) continue;
      seen.add(key);
      list.push({
        id,
        label:
          p.providerName && p.providerName !== id
            ? `${id} (${p.providerName})`
            : id,
      });
    }
    for (const id of COMMON_CLOUD_PROVIDERS) {
      if (seen.has(id)) continue;
      seen.add(id);
      list.push({ id, label: id });
    }
    return list;
  }, [knownProviders.data]);

  const scopeFilterOptions = useMemo(() => {
    const set = new Set<string>();
    for (const p of prices.data ?? []) {
      if (p.providerId) set.add(p.providerId.toLowerCase());
    }
    for (const kp of knownProviders.data ?? []) {
      if (kp.providerId) set.add(kp.providerId.toLowerCase());
    }
    return Array.from(set).sort();
  }, [prices.data, knownProviders.data]);

  const entries = useMemo(
    () =>
      remote.data
        ? flattenModels(remote.data).filter((x) =>
            (
              x.modelName +
              " " +
              x.modelId +
              " " +
              x.providerName +
              " " +
              x.providerId
            )
              .toLowerCase()
              .includes(deferredCatalogSearch.toLowerCase()),
          )
        : [],
    [remote.data, deferredCatalogSearch],
  );

  const changed = async () => {
    await qc.invalidateQueries({ queryKey: ["usage"] });
  };

  const save = useMutation({
    mutationFn: async ({
      value,
      origin,
    }: {
      value: ModelPricing;
      origin: PriceKey | null;
    }) => {
      // Editing a row's provider or model id saves it under a new key and removes the
      // previous key atomically in a single backend transaction. The exception is giving
      // a global price a provider: that adds a provider-specific override and keeps the
      // global default.
      const target = priceKeyOf(value);
      const addsOverride =
        origin?.providerId === "" && target.providerId !== "";
      const shouldReplaceOrigin =
        origin != null && !samePriceKey(origin, target) && !addsOverride;
      await usageCall("pricing_update", {
        ...value,
        providerId: value.providerId?.trim() || undefined,
        ...(shouldReplaceOrigin
          ? {
              previousModelId: origin.modelId,
              previousProviderId: origin.providerId || undefined,
            }
          : {}),
      });
    },
    onSuccess: async (_r, { value }) => {
      const scoped = value.providerId?.trim();
      setEditing(null);
      setEditingOrigin(null);
      setMessage(
        scoped
          ? `已保存平台「${scoped}」下 ${value.modelId} 的专属单价；如需更新已有历史费用，请点该行的重算按钮。`
          : "模型价格已保存；缺失费用的历史记录已尝试补算。",
      );
      await changed();
    },
  });

  const updateConfig = useMutation({
    mutationFn: usageApi.saveModelsDevSyncConfig,
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["usage", "price-config"] });
    },
  });

  const sync = useMutation({
    mutationFn: () => syncModelsDevPricing(config.data, true),
    onSuccess: async (r) => {
      setMessage(`已同步 ${r.imported} 个模型，更新 ${r.changed} 项价格。`);
      await changed();
    },
  });

  const importPrice = useMutation({
    mutationFn: async ({
      key,
      byProvider,
    }: {
      key: string;
      byProvider: boolean;
    }) => {
      const entry =
        remote.data && flattenModels(remote.data).find((x) => x.key === key);
      if (!entry) throw new Error("未找到所选模型");
      const batch = byProvider
        ? toProviderModelPricing([entry])
        : toModelPricing([entry]);
      await usageApi.updateModelPricingBatch(batch);
      if (!byProvider && config.data) {
        await usageApi.saveModelsDevSyncConfig({
          ...config.data.config,
          selectedModelKeys: [
            ...new Set([...config.data.config.selectedModelKeys, key]),
          ],
        });
      }
      return { entry, byProvider };
    },
    onSuccess: async ({ entry, byProvider }) => {
      setMessage(
        byProvider
          ? `已导入平台「${entry.providerId}」专属定价：${entry.normalizedId}。`
          : "已导入全局定价并加入后续同步范围。",
      );
      setCatalog(false);
      await changed();
    },
  });

  const remove = useMutation({
    mutationFn: async (target: { modelId: string; providerId?: string }) => {
      await usageCall("pricing_delete", {
        modelId: target.modelId,
        providerId: target.providerId || undefined,
      });
      if (!target.providerId && config.data) {
        const deletedId = target.modelId.trim().toLowerCase();
        const prev = config.data.config;
        const catalogEntries = remote.data ? flattenModels(remote.data) : [];
        const matchingKeys = new Set(
          catalogEntries
            .filter((e) => e.normalizedId.toLowerCase() === deletedId)
            .map((e) => e.key),
        );
        const nextSelected = prev.selectedModelKeys.filter((key) => {
          if (matchingKeys.has(key)) return false;
          const suffix = key.includes("/")
            ? key.slice(key.indexOf("/") + 1)
            : key;
          return suffix.toLowerCase() !== deletedId;
        });
        const nextExcluded = [
          ...new Set([...prev.excludedCommonModelKeys, ...matchingKeys]),
        ];
        if (
          nextSelected.length !== prev.selectedModelKeys.length ||
          nextExcluded.length !== prev.excludedCommonModelKeys.length
        ) {
          await usageApi.saveModelsDevSyncConfig({
            ...prev,
            selectedModelKeys: nextSelected,
            excludedCommonModelKeys: nextExcluded,
          });
        }
      }
    },
    onSuccess: changed,
  });

  const [backfillScope, setBackfillScope] = useState<BackfillScope | null>(
    null,
  );
  const backfill = useMutation({
    mutationFn: (req: {
      preview: boolean;
      providerId?: string;
      modelId?: string;
      includePriced: boolean;
      label: string;
    }) =>
      usageCall<number>("pricing_backfill", {
        preview: req.preview,
        providerId: req.providerId || undefined,
        modelId: req.modelId || undefined,
        includePriced: req.includePriced,
      }),
    onSuccess: async (result, req) => {
      if (req.preview) {
        if (result > 0) {
          setBackfillScope({
            count: result,
            providerId: req.providerId,
            modelId: req.modelId,
            includePriced: req.includePriced,
            label: req.label,
          });
        } else {
          setBackfillScope(null);
          setMessage(`${req.label}：没有需要变更的历史记录。`);
        }
        return;
      }
      setBackfillScope(null);
      setMessage(
        result > 0
          ? `${req.label}：已重新计算 ${result} 条历史记录的费用。`
          : `${req.label}：没有需要变更的历史记录。`,
      );
      await changed();
    },
  });

  const error =
    prices.error ||
    config.error ||
    remote.error ||
    save.error ||
    updateConfig.error ||
    sync.error ||
    importPrice.error ||
    backfill.error ||
    remove.error;

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (prices.data ?? []).filter((p) => {
      if (scopeFilter === "__global__" && p.providerId) return false;
      if (
        scopeFilter !== "__all__" &&
        scopeFilter !== "__global__" &&
        (p.providerId ?? "").toLowerCase() !== scopeFilter
      ) {
        return false;
      }
      if (!q) return true;
      const providerLabel = p.providerId
        ? `${p.providerId} ${providerLabelMap.get(p.providerId.toLowerCase()) ?? ""}`
        : "全局 默认";
      return `${p.modelId} ${p.displayName} ${providerLabel}`
        .toLowerCase()
        .includes(q);
    });
  }, [prices.data, scopeFilter, search, providerLabelMap]);

  useEffect(() => {
    if (editing) {
      editorRef.current?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    }
  }, [editing]);

  useEffect(() => {
    if (backfillScope) {
      backfillRef.current?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    }
  }, [backfillScope]);

  const overrideCount = useMemo(
    () => (prices.data ?? []).filter((p) => Boolean(p.providerId)).length,
    [prices.data],
  );

  return (
    <UsageDialog title="模型价格管理" close={close} wide>
      <div className="price-sync-header">
        <div>
          <strong>models.dev 自动同步</strong>
          <p>
            启动时检查，满 6 小时拉取全局默认价；平台专属单价优先于全局默认价。
          </p>
        </div>
        <div className="price-sync-actions">
          <button
            className="button"
            onClick={() => {
              if (
                backfillScope &&
                !backfillScope.providerId &&
                !backfillScope.modelId &&
                backfillScope.includePriced === includePricedBackfill
              ) {
                backfill.mutate({
                  preview: false,
                  includePriced: includePricedBackfill,
                  label: includePricedBackfill
                    ? "全量覆盖重算"
                    : "补算未计价记录",
                });
              } else {
                backfill.mutate({
                  preview: true,
                  includePriced: includePricedBackfill,
                  label: includePricedBackfill
                    ? "全量覆盖重算"
                    : "补算未计价记录",
                });
              }
            }}
            disabled={backfill.isPending}
          >
            <RefreshCw size={13} />
            {backfill.isPending
              ? "计算中…"
              : backfillScope &&
                  !backfillScope.providerId &&
                  !backfillScope.modelId
                ? `确认重算 ${backfillScope.count} 条`
                : "重新计算历史费用"}
          </button>
          <button
            className="button"
            onClick={() => sync.mutate()}
            disabled={sync.isPending || !config.data}
          >
            <RefreshCw size={13} />
            {sync.isPending ? "同步中…" : "立即同步"}
          </button>
          {openRepair && (
            <button type="button" className="button" onClick={openRepair}>
              <Wrench size={13} />
              修复历史
            </button>
          )}
          {openGuide && (
            <button type="button" className="button" onClick={openGuide}>
              <BookOpen size={13} />
              配置说明
            </button>
          )}
        </div>
      </div>

      {backfillScope !== null && (
        <div className="usage-note" ref={backfillRef}>
          <strong>{backfillScope.label}</strong>：将按当前（含平台专属）定价重算{" "}
          {backfillScope.count} 条历史记录
          {backfillScope.includePriced
            ? "（含已有费用的明细与日汇总）。"
            : "（仅补算费用为 0 的记录）。"}
          <button
            className="button primary"
            style={{ marginLeft: 8 }}
            disabled={backfill.isPending}
            onClick={() =>
              backfill.mutate({
                preview: false,
                providerId: backfillScope.providerId,
                modelId: backfillScope.modelId,
                includePriced: backfillScope.includePriced,
                label: backfillScope.label,
              })
            }
          >
            确认执行
          </button>
          <button
            className="text-button"
            onClick={() => setBackfillScope(null)}
          >
            取消
          </button>
        </div>
      )}

      {config.data && (
        <div className="usage-switches">
          <label>
            <input
              type="checkbox"
              checked={config.data.config.autoSyncEnabled}
              disabled={updateConfig.isPending}
              onChange={(e) =>
                updateConfig.mutate({
                  ...config.data!.config,
                  autoSyncEnabled: e.target.checked,
                })
              }
            />
            自动同步价格
          </label>
          <label>
            <input
              type="checkbox"
              checked={config.data.config.includeCommonModels}
              disabled={updateConfig.isPending}
              onChange={(e) =>
                updateConfig.mutate({
                  ...config.data!.config,
                  includeCommonModels: e.target.checked,
                })
              }
            />
            包括常用模型
          </label>
          <label title="开启后「重新计算历史费用」会按最新（含平台专属）单价覆盖已有费用，并同步更新日汇总">
            <input
              type="checkbox"
              checked={includePricedBackfill}
              onChange={(e) => {
                setIncludePricedBackfill(e.target.checked);
                setBackfillScope(null);
              }}
            />
            重算时覆盖已有费用
          </label>
          <span className="muted">
            {config.data.config.lastSyncAt
              ? "最近同步 " +
                new Date(config.data.config.lastSyncAt).toLocaleString()
              : "尚未自动同步"}
          </span>
        </div>
      )}

      {config.data?.config.lastSyncError && (
        <p className="usage-error">
          上次同步失败：{config.data.config.lastSyncError}
        </p>
      )}
      <div className="usage-note">
        单位：USD / 百万 Token。查价优先级：
        <strong>(平台 provider_id, 模型)</strong> 专属价 →{" "}
        <strong>全局默认价</strong>。当前已配置 {overrideCount} 条平台专属定价。
      </div>
      {message && (
        <div className="usage-success" role="status">
          <Check size={14} />
          {message}
        </div>
      )}
      {error && (
        <p className="usage-error" role="alert">
          {friendlyError(error)}
        </p>
      )}

      <div className="filter-row">
        <label className="search">
          <Search size={13} />
          <input
            placeholder="搜索模型或平台"
            aria-label="搜索模型定价"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="filters">
          <select
            aria-label="按平台筛选定价"
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value)}
          >
            <option value="__all__">全部范围</option>
            <option value="__global__">仅全局默认</option>
            {scopeFilterOptions.map((pid) => {
              const label = providerLabelMap.get(pid);
              return (
                <option key={pid} value={pid}>
                  {label && label !== pid ? `${pid} · ${label}` : pid}
                </option>
              );
            })}
          </select>
          <button
            type="button"
            className="button"
            onClick={() => {
              setEditing(null);
              setFormError("");
              setCatalog((c) => !c);
            }}
          >
            <Download size={13} />从 models.dev 导入
          </button>
          <button
            type="button"
            className="button primary"
            onClick={() => {
              setCatalog(false);
              setFormError("");
              setEditingOrigin(null);
              setEditing({
                ...blank,
                providerId:
                  scopeFilter !== "__all__" && scopeFilter !== "__global__"
                    ? scopeFilter
                    : "",
              });
            }}
          >
            <Plus size={13} />
            新增价格
          </button>
        </div>
      </div>

      {catalog && (
        <section className="usage-editor">
          <h3>选择模型与云平台价格来源</h3>
          <input
            className="usage-input"
            placeholder="搜索模型、云厂商（如 openrouter、deepseek、minimax-cn、bedrock）"
            aria-label="搜索 models.dev 模型"
            value={catalogSearch}
            onChange={(e) => setCatalogSearch(e.target.value)}
          />
          {remote.isLoading ? (
            <p className="muted">加载模型目录…</p>
          ) : (
            <div className="usage-catalog">
              {entries.slice(0, 40).map((e) => (
                <div key={e.key}>
                  <span>
                    <strong>{e.modelName}</strong>
                    <small>
                      {e.providerId} ({e.providerName}) · {e.modelId}
                    </small>
                  </span>
                  <code>
                    {e.input} / {e.output}
                  </code>
                  <span className="usage-catalog-actions">
                    <button
                      className="button primary"
                      disabled={importPrice.isPending}
                      title={`仅作用于平台 ${e.providerId}`}
                      onClick={() =>
                        importPrice.mutate({ key: e.key, byProvider: true })
                      }
                    >
                      按平台导入
                    </button>
                    <button
                      className="button"
                      disabled={importPrice.isPending}
                      title="设为所有平台共用的全局默认价"
                      onClick={() =>
                        importPrice.mutate({ key: e.key, byProvider: false })
                      }
                    >
                      全局导入
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {editing && (
        <section className="usage-editor" ref={editorRef}>
          <h3>
            {editing.providerId?.trim()
              ? `编辑平台专属价格（${editing.providerId.trim()}）`
              : "编辑全局默认价格"}
          </h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setFormError("");
              if (!editing.modelId.trim() || !editing.displayName.trim()) {
                setFormError("请填写模型 ID 和显示名称。");
                return;
              }
              if (
                ![
                  editing.inputCostPerMillion,
                  editing.outputCostPerMillion,
                  editing.cacheReadCostPerMillion,
                  editing.cacheCreationCostPerMillion,
                ].every(isNonNegativeDecimalString)
              ) {
                setFormError("价格必须是非负十进制数。");
                return;
              }
              const target = priceKeyOf(editing);
              const overwrites =
                !(editingOrigin && samePriceKey(editingOrigin, target)) &&
                (prices.data ?? []).some((p) =>
                  samePriceKey(priceKeyOf(p), target),
                );
              if (
                overwrites &&
                !window.confirm(
                  `${target.providerId ? `平台 ${target.providerId} 下` : "全局默认价格中"}已有 ${target.modelId} 的价格，保存会覆盖它。继续？`,
                )
              ) {
                return;
              }
              save.reset();
              save.mutate({ value: editing, origin: editingOrigin });
            }}
          >
            <div className="usage-price-fields">
              <label>
                平台 / 供应商（可选，留空 = 全局默认）
                <input
                  list="observatory-provider-options"
                  aria-label="平台价格字段"
                  placeholder="例如 deepseek / openrouter / minimax-cn"
                  value={editing.providerId ?? ""}
                  onChange={(e) => {
                    setFormError("");
                    setEditing({ ...editing, providerId: e.target.value });
                  }}
                />
                <datalist id="observatory-provider-options">
                  {providerSuggestions.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </datalist>
              </label>
              {(
                [
                  ["modelId", "模型 ID"],
                  ["displayName", "显示名称"],
                  ["inputCostPerMillion", "输入"],
                  ["outputCostPerMillion", "输出"],
                  ["cacheReadCostPerMillion", "缓存读取"],
                  ["cacheCreationCostPerMillion", "缓存写入"],
                ] as [keyof ModelPricing, string][]
              ).map(([key, label]) => (
                <label key={key}>
                  {label}
                  <input
                    aria-label={label + "价格字段"}
                    value={editing[key] ?? ""}
                    onChange={(e) => {
                      setFormError("");
                      setEditing({ ...editing, [key]: e.target.value });
                    }}
                  />
                </label>
              ))}
            </div>
            {formError && (
              <p className="usage-error" role="alert">
                {formError}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  setFormError("");
                  setEditing(null);
                  setEditingOrigin(null);
                }}
              >
                取消编辑
              </button>
              <button
                type="submit"
                className="button primary"
                disabled={save.isPending}
              >
                {save.isPending ? "保存中…" : "保存价格"}
              </button>
            </div>
          </form>
        </section>
      )}

      <div className="table-wrap usage-price-table">
        <table>
          <thead>
            <tr>
              <th>平台</th>
              <th>模型</th>
              <th className="numeric">输入</th>
              <th className="numeric">输出</th>
              <th className="numeric">缓存读取</th>
              <th className="numeric">缓存写入</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 100).map((p) => {
              const rowKey = `${p.providerId ?? "__global__"}::${p.modelId}`;
              const scopeName = p.providerId
                ? providerLabelMap.get(p.providerId.toLowerCase()) ||
                  p.providerId
                : "全局默认";
              return (
                <tr key={rowKey}>
                  <td>
                    <span
                      className={`usage-price-scope-badge ${p.providerId ? "is-provider" : ""}`}
                      title={p.providerId ?? "全局默认"}
                    >
                      {scopeName}
                    </span>
                    {p.providerId && scopeName !== p.providerId && (
                      <small className="cell-sub">{p.providerId}</small>
                    )}
                  </td>
                  <td>
                    {p.displayName}
                    <small className="cell-sub">{p.modelId}</small>
                  </td>
                  <td className="numeric">{p.inputCostPerMillion}</td>
                  <td className="numeric">{p.outputCostPerMillion}</td>
                  <td className="numeric">{p.cacheReadCostPerMillion}</td>
                  <td className="numeric">{p.cacheCreationCostPerMillion}</td>
                  <td>
                    <span className="inline">
                      <button
                        className="icon-button"
                        title="按当前单价覆盖重算该模型历史费用"
                        aria-label={`重算 ${p.providerId ? p.providerId + " " : ""}${p.modelId}`}
                        disabled={backfill.isPending}
                        onClick={() =>
                          backfill.mutate({
                            preview: true,
                            providerId: p.providerId,
                            modelId: p.modelId,
                            includePriced: true,
                            label: p.providerId
                              ? `重算 ${p.providerId} / ${p.modelId}`
                              : `重算 ${p.modelId}`,
                          })
                        }
                      >
                        <RefreshCw size={12} />
                      </button>
                      <button
                        className="icon-button"
                        aria-label={"编辑 " + p.modelId}
                        onClick={() => {
                          setCatalog(false);
                          setFormError("");
                          setEditing({ ...p, providerId: p.providerId ?? "" });
                          setEditingOrigin(priceKeyOf(p));
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className="icon-button"
                        aria-label={"删除 " + p.modelId}
                        disabled={remove.isPending}
                        onClick={() => {
                          const targetDesc = p.providerId
                            ? `平台 ${p.providerId} 下 ${p.modelId}`
                            : p.modelId;
                          if (
                            window.confirm(
                              `删除 ${targetDesc} 的定价？已有请求与费用会保留。`,
                            )
                          ) {
                            remove.mutate({
                              modelId: p.modelId,
                              providerId: p.providerId,
                            });
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="hint">
        共 {rows.length} 条定价
        {rows.length > 100 ? "，显示前 100 条，请搜索缩小范围" : ""}
        。价格配置独立保存于 {config.data?.configPath ?? "观测台数据目录"}。
      </p>
    </UsageDialog>
  );
}
