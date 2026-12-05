// The language model API supplies creator names without country metadata.
// Use the creator's published base of operations or research affiliation. The
// lookup is local so it also applies to previously cached benchmark snapshots.
// See https://artificialanalysis.ai/trends#country-analysis for benchmark origin.
const CREATORS_BY_COUNTRY = {
  AE: [
    "Institute of Foundation Models",
    "MBZUAI",
    "TII UAE",
    "Technology Innovation Institute",
  ],
  CA: ["Cohere"],
  CH: ["Swiss AI Initiative"],
  CN: [
    "AI9Stars",
    "Alibaba",
    "Alibaba Cloud",
    "Qwen",
    "Baidu",
    "ByteDance",
    "ByteDance Seed",
    "China Mobile",
    "DeepSeek",
    "InclusionAI",
    "Joy Future Academy",
    "Kimi",
    "KwaiKAT",
    "LongCat",
    "Meituan",
    "MiniMax",
    "Moonshot AI",
    "Nanbeige",
    "Nex AGI",
    "OpenBMB",
    "StepFun",
    "Tencent",
    "Xiaomi",
    "Z AI",
    "Zhipu AI",
  ],
  ES: ["Multiverse Computing"],
  FR: ["Mistral", "Mistral AI"],
  IL: ["AI21 Labs"],
  IN: ["Sarvam", "Sarvam AI"],
  KR: [
    "Korea Telecom",
    "LG AI Research",
    "Motif Technologies",
    "Naver",
    "SK Telecom",
    "Trillion Labs",
    "Upstage",
  ],
  SG: ["Sapiens AI"],
  US: [
    "Allen Institute for AI",
    "Ai2",
    "Amazon",
    "Anthropic",
    "Apodex",
    "Arcee AI",
    "Celeris",
    "Databricks",
    "Deep Cogito",
    "Google",
    "IBM",
    "Inception",
    "Liquid AI",
    "Meta",
    "Microsoft",
    "Microsoft AI",
    "Nous Research",
    "NVIDIA",
    "OpenAI",
    "Perplexity",
    "Prime Intellect",
    "Reflection",
    "Reflection AI",
    "Reka AI",
    "ServiceNow",
    "Snowflake",
    "SpaceXAI",
    "Thinking Machines",
    "Thinking Machines Lab",
    "xAI",
  ],
};

export type BenchmarkCountryCode = keyof typeof CREATORS_BY_COUNTRY | "ZZ";

function normalizeCreatorName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

const countryByCreator = new Map<string, BenchmarkCountryCode>();
for (const code of Object.keys(CREATORS_BY_COUNTRY) as Array<
  keyof typeof CREATORS_BY_COUNTRY
>) {
  for (const name of CREATORS_BY_COUNTRY[code]) {
    countryByCreator.set(normalizeCreatorName(name), code);
  }
}

export function benchmarkCreatorCountry(name: string): BenchmarkCountryCode {
  return countryByCreator.get(normalizeCreatorName(name)) ?? "ZZ";
}

const regionNames = new Intl.DisplayNames("zh-CN", { type: "region" });

export function benchmarkCountryLabel(code: BenchmarkCountryCode): string {
  return code === "ZZ" ? "未识别" : (regionNames.of(code) ?? code);
}

export function benchmarkCreatorLabel(name: string): string {
  return `${name} · ${benchmarkCountryLabel(benchmarkCreatorCountry(name))}`;
}
