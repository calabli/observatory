import type {
  FocusEventHandler,
  MouseEventHandler,
  PointerEventHandler,
  ReactNode,
  Ref,
  RefObject,
} from "react";
import { ChevronDown } from "lucide-react";
import observatoryMark from "../assets/observatory-mark.svg";
import {
  nextTopBarRange,
  shouldShowTopBarModule,
  TOP_BAR_RANGE_LABELS,
  type TopBarConfig,
  type TopBarDisplayInfo,
} from "./topBarConfig";
import {
  AppShareMetric,
  CacheMetric,
  CostMetric,
  LiveMetric,
  PaceMetric,
  QuotaMetric,
  SpeedMetric,
  TokensMetric,
  WaveMetric,
  withSeps,
} from "./TopBarMetrics";
import type { TopBarModel } from "./useTopBarData";

export type DrawerButtonProps = {
  ref: Ref<HTMLButtonElement>;
  type: "button";
  "aria-label": string;
  "aria-controls": string;
  "aria-expanded": boolean;
  title: string;
  onClick: () => void;
};

/** What every mode receives from the shell in `TopBar`. */
export type TopBarViewProps = {
  model: TopBarModel;
  config: TopBarConfig;
  displayInfo: TopBarDisplayInfo;
  updateConfig: (patch: Partial<TopBarConfig>) => void;
  rootRef: RefObject<HTMLDivElement>;
  primaryBarRef: RefObject<HTMLDivElement>;
  rootHandlers: {
    onMouseEnter: MouseEventHandler<HTMLDivElement>;
    onMouseLeave: MouseEventHandler<HTMLDivElement>;
    onBlur: FocusEventHandler<HTMLDivElement>;
  };
  /** Open, fade, pulse and reveal classes of the bar surface. */
  stateClass: string;
  drawerOpen: boolean;
  drawerButtonProps: DrawerButtonProps;
  renderDrawer: (innerClass: string) => ReactNode;
  saveNotice: ReactNode;
};

const Chevron = ({ open, size = 12 }: { open: boolean; size?: number }) => (
  <span className={`tb-chevron${open ? " is-open" : ""}`}>
    <ChevronDown size={size} />
  </span>
);

const Logo = () => <img className="tb-logo" src={observatoryMark} alt="" />;

const LiveDot = ({ model }: { model: TopBarModel }) => (
  <span className={`tb-live-dot${model.stats.isError ? " is-offline" : ""}`} />
);

function ScopeRangeChips({
  model,
  config,
  updateConfig,
}: Pick<TopBarViewProps, "model" | "config" | "updateConfig">) {
  return (
    <>
      <button
        type="button"
        className="tb-chip"
        title="点击切换全部设备 / 仅本机"
        onClick={() =>
          updateConfig({ scope: config.scope === "all" ? "local" : "all" })
        }
      >
        {model.scopeLabel}
      </button>
      <button
        type="button"
        className="tb-chip"
        title="点击切换时间范围"
        onClick={() => updateConfig({ range: nextTopBarRange(config.range) })}
      >
        {TOP_BAR_RANGE_LABELS[config.range]}
      </button>
    </>
  );
}

/** The metrics in their shared order: cost, spend rate, tokens, chart, tools, cache, quota, speed, live. */
function metricItems(
  model: TopBarModel,
  config: TopBarConfig,
  sizes: { wave: number; apps: number },
) {
  const show = (key: Parameters<typeof shouldShowTopBarModule>[1]) =>
    shouldShowTopBarModule(config, key);
  const full = config.density === "full";
  return {
    primary: [
      show("cost") && <CostMetric model={model} />,
      show("pace") && <PaceMetric model={model} withProjection={full} />,
      show("tokens") && <TokensMetric model={model} />,
      show("wave") && <WaveMetric model={model} barCount={sizes.wave} />,
      show("apps") && model.apps.length > 0 && (
        <AppShareMetric model={model} widthPx={sizes.apps} withTopApp={full} />
      ),
    ],
    secondary: [
      show("cache") && <CacheMetric model={model} withRequests={full} />,
      show("quota") && <QuotaMetric model={model} />,
      show("speed") && <SpeedMetric model={model} />,
      show("live") && model.latest && (
        <LiveMetric model={model} withModel={full} />
      ),
    ],
  };
}

export function NotchView(props: TopBarViewProps) {
  const { model, config, displayInfo } = props;
  const show = (key: Parameters<typeof shouldShowTopBarModule>[1]) =>
    shouldShowTopBarModule(config, key);
  // The grid gaps (8px each side) plus this width leave a small margin
  // around the hardware notch so no text touches its edges.
  const notchGapWidth = displayInfo.hasNotch
    ? Math.max(132, Math.round(displayInfo.notchWidth)) + 4
    : 0;
  const notchBarHeight = displayInfo.hasNotch
    ? Math.max(32, Math.round(displayInfo.menuBarHeight))
    : 30;
  return (
    <div
      ref={props.rootRef}
      className="tb-root is-notch"
      {...props.rootHandlers}
    >
      <div ref={props.primaryBarRef} className={`tb-notch${props.stateClass}`}>
        <button
          {...props.drawerButtonProps}
          className="tb-notch-head"
          style={{ height: `${notchBarHeight}px` }}
        >
          <span className="tb-notch-wing">
            <Logo />
            {props.saveNotice}
            {show("cost") && <CostMetric model={model} />}
            {show("pace") && (
              <PaceMetric model={model} withProjection={false} />
            )}
            {config.density === "full" && (
              <span className="tb-muted">
                {TOP_BAR_RANGE_LABELS[config.range]}
              </span>
            )}
          </span>

          {notchGapWidth > 0 ? (
            <span
              className="tb-notch-gap"
              style={{ width: `${notchGapWidth}px` }}
            />
          ) : (
            <span className="tb-sep" style={{ margin: "0 9px" }} />
          )}

          <span className="tb-notch-wing">
            {show("tokens") && <TokensMetric model={model} unit={false} />}
            {show("wave") && <WaveMetric model={model} barCount={5} />}
            {show("quota") && <QuotaMetric model={model} compact />}
            <span className="tb-muted">
              <Chevron open={props.drawerOpen} />
            </span>
          </span>
        </button>
        {props.renderDrawer("tb-drawer-inline")}
      </div>
    </div>
  );
}

export function StripView(props: TopBarViewProps) {
  const { model, config } = props;
  const items = metricItems(model, config, { wave: 10, apps: 66 });
  return (
    <div
      ref={props.rootRef}
      className={`tb-root is-strip tb-mat-${config.material}`}
      {...props.rootHandlers}
    >
      <div
        ref={props.primaryBarRef}
        className={`tb-surface tb-strip-shell${props.stateClass}`}
      >
        <div className="tb-strip">
          <div className="tb-strip-group tb-strip-controls">
            <Logo />
            <LiveDot model={model} />
            {props.saveNotice}
            <ScopeRangeChips {...props} />
          </div>
          <div className="tb-strip-group">{withSeps(items.primary)}</div>
          <div className="tb-strip-group">{withSeps(items.secondary)}</div>
          <button {...props.drawerButtonProps} className="tb-chip">
            {props.drawerOpen ? "收起" : "详情"}
            <Chevron open={props.drawerOpen} />
          </button>
        </div>
        {props.renderDrawer("tb-drawer-inline tb-strip-drawer")}
      </div>
    </div>
  );
}

export function FloatingView(
  props: TopBarViewProps & {
    metricsRef: RefObject<HTMLDivElement>;
    onDragStart: PointerEventHandler<HTMLElement>;
  },
) {
  const { model, config, displayInfo } = props;
  const compact = config.density === "compact";
  const full = config.density === "full";
  const items = metricItems(model, config, {
    wave: compact ? 6 : 8,
    apps: full ? 60 : 44,
  });
  const dockedAtTop =
    config.topPosition === "screen-top" && !displayInfo.hasNotch;
  return (
    <div
      ref={props.rootRef}
      className={`tb-root is-floating${dockedAtTop ? "" : " is-below-bar"} tb-mat-${config.material}`}
      {...props.rootHandlers}
    >
      <div
        ref={props.primaryBarRef}
        className={`tb-surface tb-pill${dockedAtTop ? " is-top-docked" : ""}${props.stateClass}`}
      >
        <div className="tb-floating-head">
          <div className="tb-floating-head-items">
            <span
              className="tb-drag-handle"
              onPointerDown={props.onDragStart}
              title="按住可左右拖动信息栏位置"
            >
              <Logo />
              <LiveDot model={model} />
            </span>
            {props.saveNotice}
            <ScopeRangeChips {...props} />
            <div className="tb-floating-metrics" ref={props.metricsRef}>
              {withSeps([...items.primary, ...items.secondary], true)}
            </div>
          </div>
          <button {...props.drawerButtonProps} className="tb-icon-btn">
            <Chevron open={props.drawerOpen} size={13} />
          </button>
        </div>
        {props.renderDrawer("tb-drawer-inline")}
      </div>
    </div>
  );
}
