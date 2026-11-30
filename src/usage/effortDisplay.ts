export function effortLabel(effort?: string | null): string {
  const key = effort?.trim().toLowerCase();
  if (!key) return "未记录";
  switch (key) {
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
    case "xhigh":
      return "Xhigh";
    case "high":
      return "High";
    case "medium":
      return "Medium";
    case "low":
      return "Low";
    case "minimal":
      return "Minimal";
    case "adaptive":
      return "Adaptive";
    case "reasoning":
      return "Reasoning";
    case "none":
      return "关闭思考";
    default:
      return key.slice(0, 1).toUpperCase() + key.slice(1);
  }
}

export function effortToneClass(effort?: string | null): string {
  const key = effort?.trim().toLowerCase();
  switch (key) {
    case "max":
    case "ultra":
      return "tier-max";
    case "xhigh":
      return "tier-xhigh";
    case "high":
      return "tier-high";
    case "medium":
      return "tier-medium";
    case "low":
      return "tier-low";
    case "minimal":
      return "tier-minimal";
    case "none":
      return "tier-none";
    default:
      return "tier-default";
  }
}
