import { useState } from "react";
import { BookOpen, Layers3, RefreshCw, Tags, Wrench } from "lucide-react";
import { UsageDialog } from "../usage/ui";

export type ConfigGuideTab = "pricing" | "providers" | "sync";

export function ConfigGuideDialog({
  close,
  initialTab = "pricing",
  openPricing,
  openRepair,
}: {
  close: () => void;
  initialTab?: ConfigGuideTab;
  openPricing?: () => void;
  openRepair?: () => void;
}) {
  const [tab, setTab] = useState<ConfigGuideTab>(initialTab);

  return (
    <UsageDialog title="观测台配置说明" close={close} wide>
      <div className="guide-tabs" role="tablist" aria-label="配置说明目录">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "pricing"}
          aria-pressed={tab === "pricing"}
          onClick={() => setTab("pricing")}
        >
          <Tags size={13} />
          价格怎么配置
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "providers"}
          aria-pressed={tab === "providers"}
          onClick={() => setTab("providers")}
        >
          <Layers3 size={13} />
          平台维度说明
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "sync"}
          aria-pressed={tab === "sync"}
          onClick={() => setTab("sync")}
        >
          <RefreshCw size={13} />
          历史修复与多设备
        </button>
      </div>

      {tab === "pricing" && (
        <div className="guide-body">
          <section className="guide-section">
            <h3>
              <BookOpen size={14} /> 1. 计价单位与两层查价优先级
            </h3>
            <p className="guide-desc">
              所有单价单位统一为 <strong>USD / 百万 Token</strong>，包含 4 项：
              <strong>输入</strong>、<strong>输出</strong>、
              <strong>缓存读取</strong>、<strong>缓存写入</strong>
              。计算每条调用费用时按以下顺序查价：
            </p>
            <div className="guide-flow">
              <div className="guide-step">
                <span className="guide-step-num">1</span>
                <div>
                  <strong>平台专属价（最高优先级）</strong>
                  <small>
                    先按 <code>(provider_id, model_id)</code> 精确或前缀匹配（如{" "}
                    <code>claude-sonnet-4</code> 匹配{" "}
                    <code>claude-sonnet-4-20250514</code>
                    ）。只要配置了平台专属价，就会<strong>优先覆盖</strong>{" "}
                    OpenCode / MCode / Pi 日志自带的估算费用。
                  </small>
                </div>
              </div>
              <div className="guide-step">
                <span className="guide-step-num">2</span>
                <div>
                  <strong>全局默认价（未配置平台价时回退）</strong>
                  <small>
                    平台栏留空即为全局默认价，适用于所有未单独配置专属价的平台。支持通过{" "}
                    <code>models.dev</code> 每 6
                    小时自动同步，不会覆盖你手动配置的平台专属价。
                  </small>
                </div>
              </div>
            </div>
          </section>

          <section className="guide-section">
            <h3>2. 多平台同模型不同价格怎么配？（常见示例）</h3>
            <div className="guide-example-box">
              <strong>
                例：同一模型 <code>MiniMax-M3.1-Flash</code> 或{" "}
                <code>claude-sonnet-4-5</code> 在不同平台价格不同
              </strong>
              <ol>
                <li>
                  打开「AI 用量」→ 点击顶部「<strong>价格管理</strong>」。
                </li>
                <li>
                  <strong>方式 A（推荐，直接导入）</strong>：点击「
                  <strong>
                    从 models.dev 导入
                  </strong>」，搜索模型或云厂商（如 <code>deepseek</code>、
                  <code>minimax-cn</code>、<code>openrouter</code>、
                  <code>amazon-bedrock</code>），点击「
                  <strong>按平台导入</strong>」，自动带入该云平台的{" "}
                  <code>provider_id</code> 与 4 项单价。
                </li>
                <li>
                  <strong>方式 B（手动自定义折扣/专属价）</strong>：点击「
                  <strong>新增价格</strong>」，在「平台 /
                  供应商」下拉框选择或输入准确的 <code>provider_id</code>
                  （留空则为全局默认），填入模型 ID 和 4 项 USD/百万 Token
                  单价后保存。
                </li>
                <li>
                  <strong>让新单价同步更新历史记录</strong>
                  ：保存价格默认只补算费用为 0
                  的新记录；如需按新单价覆盖过去已算过的费用，点击该行左侧的「
                  <strong>刷新图标</strong>」单模型重算，或打开「
                  <strong>修复历史</strong>
                  」勾选「覆盖重算全部历史费用」一键更新。
                </li>
              </ol>
            </div>
          </section>

          <section className="guide-section">
            <h3>3. 价格配置文件保存在哪？如何跨电脑复用？</h3>
            <p className="guide-desc">
              全局价与平台专属价都会持久化在独立 JSON
              文件中，不受卸载或同步影响：
            </p>
            <ul className="guide-list">
              <li>
                macOS / Linux：<code>~/.observatory/model-pricing.json</code>
              </li>
              <li>
                Windows：
                <code>%USERPROFILE%\.observatory\model-pricing.json</code>
              </li>
              <li>
                <strong>多电脑同步同一套单价</strong>：把配置好的{" "}
                <code>model-pricing.json</code>{" "}
                直接复制到另一台电脑的同名目录并重启观测台，再点一次「修复历史」即可统一所有设备的计费口径。
              </li>
            </ul>
          </section>
        </div>
      )}

      {tab === "providers" && (
        <div className="guide-body">
          <section className="guide-section">
            <h3>1. 三个维度的区别</h3>
            <ul className="guide-list">
              <li>
                <strong>应用（app_type）</strong>：你使用的客户端工具，如
                OpenCode、Claude Code、Codex、Kimi Code、MiniMax Code。
              </li>
              <li>
                <strong>平台（provider_id）</strong>
                ：实际承接请求的云厂商或中转平台，如 <code>deepseek</code>、
                <code>minimax-cn</code>、<code>openrouter</code>、
                <code>openai</code>、<code>amazon-bedrock</code>。
              </li>
              <li>
                <strong>模型（model_id）</strong>：具体调用的模型名，如{" "}
                <code>MiniMax-M3.1-Flash</code>、<code>deepseek-v4-flash</code>
                、<code>gpt-5.4</code>。
              </li>
            </ul>
          </section>

          <section className="guide-section">
            <h3>2. 各工具如何提取 provider_id</h3>
            <div className="table-wrap">
              <table className="guide-table">
                <thead>
                  <tr>
                    <th>工具</th>
                    <th>提取来源</th>
                    <th>典型 provider_id 示例</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>OpenCode</td>
                    <td>
                      V1 <code>providerID</code> / V2{" "}
                      <code>model.providerID</code>
                    </td>
                    <td>
                      <code>deepseek</code>、<code>minimax-cn</code>、
                      <code>opencode</code>、<code>openrouter</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Kimi Code</td>
                    <td>
                      <code>/model/provider</code>
                    </td>
                    <td>
                      <code>moonshotai</code> 等自定义 provider
                    </td>
                  </tr>
                  <tr>
                    <td>MiniMax Code</td>
                    <td>
                      <code>provider/model</code> 前缀（无前缀回退占位符）
                    </td>
                    <td>
                      <code>minimax-cn</code> 或 <code>_mcode_session</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Codex</td>
                    <td>
                      模型前缀或 <code>session_meta.model_provider</code>
                    </td>
                    <td>
                      <code>openai</code>、<code>azure</code> 或{" "}
                      <code>_codex_session</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Pi</td>
                    <td>日志原生 provider 字段</td>
                    <td>
                      <code>anthropic</code>、<code>openai</code> 等
                    </td>
                  </tr>
                  <tr>
                    <td>Claude / Gemini / 其他</td>
                    <td>官方单一通道默认标识（也可配置专属价）</td>
                    <td>
                      <code>_session</code>、<code>_gemini_session</code>、
                      <code>_agy_session</code> 等
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="hint" style={{ marginTop: 8 }}>
              小技巧：在「AI 用量」页面切换到「<strong>模型 × 平台</strong>
              」标签，可以直观对比同一模型在不同平台的费用与速度，也能直接看到每个平台的准确{" "}
              <code>provider_id</code>。
            </p>
          </section>
        </div>
      )}

      {tab === "sync" && (
        <div className="guide-body">
          <section className="guide-section">
            <h3>1. 升级后如何在每台机器一键修复历史数据</h3>
            <div className="guide-example-box">
              <ol>
                <li>
                  在每台安装了观测台的 Mac / Windows
                  电脑上更新到最新版后，进入「AI 用量」→ 点击「
                  <strong>修复历史</strong>」。
                </li>
                <li>
                  弹窗会自动检测本机可回刷的平台记录数（OpenCode / Codex / Kimi
                  / MCode）以及可重算的费用记录数（明细 + 30 天前日汇总）。
                </li>
                <li>
                  若刚调整过各平台单价，勾选「
                  <strong>按当前价格覆盖重算全部历史费用</strong>
                  」，点击「<strong>一键修复</strong>」即可完成。
                </li>
                <li>
                  <strong>自动同步到其他设备</strong>：由于各 AI
                  工具的原始日志只保存在对应电脑本地，在每台电脑上点一次修复后，局域网配对的另一台电脑和
                  Android 手机会在下次同步时自动拿到最新平台与费用数据。
                </li>
              </ol>
            </div>
          </section>

          <section className="guide-section">
            <h3>2. 多设备局域网汇总配置</h3>
            <ul className="guide-list">
              <li>确保电脑和手机处于同一局域网（同一 Wi-Fi / 网段）。</li>
              <li>
                打开「<strong>多设备</strong>
                」页面，系统会自动扫描局域网内已运行的观测台。
              </li>
              <li>
                在发现的设备上点击「<strong>配对</strong>
                」，输入对方页面显示的 6 位配对码即可完成连接并自动开启共享。
              </li>
              <li>
                回到「AI 用量」顶部切换到「<strong>多设备汇总</strong>
                」，即可按设备、应用、供应商、模型和「模型 × 平台」联合统计。
              </li>
            </ul>
          </section>
        </div>
      )}

      <div className="dialog-actions repair-footer-actions">
        <div className="inline">
          {openPricing && (
            <button type="button" className="button" onClick={openPricing}>
              <Tags size={13} />
              打开价格管理
            </button>
          )}
          {openRepair && (
            <button type="button" className="button" onClick={openRepair}>
              <Wrench size={13} />
              一键修复历史数据
            </button>
          )}
        </div>
        <button type="button" className="button primary" onClick={close}>
          知道了
        </button>
      </div>
    </UsageDialog>
  );
}
