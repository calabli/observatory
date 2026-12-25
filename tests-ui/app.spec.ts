import { expect, test, type Page } from "@playwright/test";
import type { BenchmarkModel } from "../src/benchmarks/benchmarksShared";

// Fail a test on any uncaught error in the page.
test.beforeEach(async ({ page }) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

/** Open a Markets pool, allowing for a cold engine (first run, no cache yet). */
const openPool = async (page: Page, name: RegExp) => {
  const button = page.getByRole("button", { name });
  await expect(button).toBeVisible({ timeout: 30_000 });
  await button.click();
};

const openPage = async (page: Page, label: string) => {
  await page
    .locator(".app-sidebar")
    .getByRole("button", { name: label, exact: true })
    .click();
};

const mockBenchmarkModels = (page: Page, models: BenchmarkModel[]) =>
  page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op !== "benchmarks_get") return route.fallback();
    await route.fulfill({
      json: {
        result: {
          keyConfigured: true,
          tier: "free",
          snapshot: {
            provider: "Artificial Analysis",
            tier: "free",
            fetchedAt: Date.now(),
            totalPages: 1,
            models,
          },
        },
      },
    });
  });

test("every page in the sidebar opens with its title", async ({ page }) => {
  const pages: [string, string][] = [
    ["AI 用量", "AI 用量"],
    ["洞察", "洞察"],
    ["订阅与额度", "订阅与额度"],
    ["模型榜单", "模型榜单"],
    ["市场行情", "市场行情"],
    ["多设备", "多设备"],
    ["网络诊断", "网络诊断"],
    ["活动日志", "活动日志"],
    ["总览", "运行总览"],
  ];
  for (const [nav, title] of pages) {
    await openPage(page, nav);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  }
});

test("AI usage offers the shared time ranges and remembers the choice", async ({
  page,
}) => {
  await openPage(page, "AI 用量");
  const range = page.getByLabel("统计时间");
  await expect(range.locator("option")).toHaveText([
    "今天",
    "昨天",
    "近 3 天",
    "近 7 天",
    "近 30 天",
    "全部时间",
    "自定义时间",
    "按周期查询",
  ]);
  await range.selectOption("cycle");
  await expect(page.locator("[data-cycle-navigator]")).toBeVisible();
  await range.selectOption("3d");
  await page.reload();
  await openPage(page, "AI 用量");
  await expect(page.getByLabel("统计时间")).toHaveValue("3d");
});

test("Insights switches between its time ranges", async ({ page }) => {
  await openPage(page, "洞察");
  const group = page.getByRole("group", { name: "时间范围" });
  await expect(group.getByRole("button")).toHaveText([
    "今天",
    "昨天",
    "近 3 天",
    "近 7 天",
    "近 14 天",
    "近 30 天",
    "本月",
    "全部时间",
  ]);
  await group.getByRole("button", { name: "昨天" }).click();
  await expect(group.getByRole("button", { name: "昨天" })).toHaveClass(
    /active/,
  );
  await group.getByRole("button", { name: "全部时间" }).click();
  await expect(group.getByRole("button", { name: "全部时间" })).toHaveClass(
    /active/,
  );
});

test("Markets lists the built-in pools and switches views", async ({
  page,
}) => {
  await openPage(page, "市场行情");
  await expect(
    page.getByRole("button", { name: /中概股 \(53\)/ }),
  ).toBeVisible();
  await openPool(page, /中概股 \(53\)/);
  // The heat map fits in the window: its bottom edge is visible without scrolling.
  const canvas = page.locator(".markets-hm-canvas");
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  const viewport = page.viewportSize();
  expect(box && viewport && box.y + box.height <= viewport.height).toBe(true);
  // In list view the pool description is shown (in heat-map view it is a tooltip).
  await page.getByRole("button", { name: /列表/ }).click();
  await expect(page.getByText("美股上市的中国公司 53 家")).toBeVisible();
  await expect(page.locator("table")).toBeVisible();
});

test("Activity Log hides routine polls by default", async ({ page }) => {
  await openPage(page, "活动日志");
  const toggle = page.getByLabel("隐藏例行同步与行情轮询");
  await expect(toggle).toBeChecked();
  await page
    .getByRole("group", { name: "按类型筛选" })
    .getByRole("button", { name: "接口请求" })
    .click();
  await expect(
    page
      .getByRole("group", { name: "按类型筛选" })
      .getByRole("button", { name: "接口请求" }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("Benchmarks without a key offers setup and does not fetch", async ({
  page,
}) => {
  const fetches: string[] = [];
  page.on("request", (req) => {
    const body = req.postData() ?? "";
    if (body.includes("benchmarks_fetch")) fetches.push(body);
  });
  await openPage(page, "模型榜单");
  const setup = page.getByRole("button", { name: "配置 API Key" });
  await expect(setup).toBeVisible();
  await setup.click();
  await expect(
    page.getByPlaceholder(/输入 Artificial Analysis API Key/),
  ).toBeVisible();
  expect(fetches).toEqual([]);
});

test("Benchmarks shows every loaded vendor, including vendors without the selected score", async ({
  page,
}) => {
  const models = Array.from({ length: 14 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      id: `fixture-${suffix}`,
      name: `Fixture Model ${suffix}`,
      slug: `fixture-${suffix}`,
      creatorName: `Fixture Vendor ${suffix}`,
      intelligenceIndex: index === 13 ? null : 60 - index,
    };
  });
  await mockBenchmarkModels(page, models);

  await openPage(page, "模型榜单");
  const vendors = page.getByRole("group", { name: "厂商多选筛选" });
  await expect(vendors.getByRole("button")).toHaveCount(15);
  await vendors.getByRole("button", { name: /Fixture Vendor 13/ }).click();
  await expect(page.locator(".bm-table-panel")).toContainText(
    "Fixture Model 13",
  );
  await expect(
    vendors.getByRole("button", { name: /Fixture Vendor 14/ }),
  ).toBeVisible();
  await vendors.getByRole("button", { name: "全部厂商" }).click();

  const unscored = vendors.getByRole("button", { name: /Fixture Vendor 14/ });
  await expect(unscored).toContainText("0");
  await unscored.click();
  await page.getByLabel("仅看有评分").uncheck();
  await expect(page.locator(".bm-table-panel")).toContainText(
    "Fixture Model 14",
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(vendors).toHaveCSS("flex-wrap", "wrap");
  await expect
    .poll(() => vendors.evaluate((row) => row.scrollWidth - row.clientWidth))
    .toBe(0);
  await vendors.getByRole("button", { name: /Fixture Vendor 13/ }).click();
  await expect(
    vendors.getByRole("button", { name: /Fixture Vendor 13/ }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("Benchmarks combines multiple countries with vendor selection in both table modes", async ({
  page,
}) => {
  await mockBenchmarkModels(page, [
    {
      id: "gpt",
      slug: "gpt-fixture",
      name: "GPT Fixture",
      creatorName: "OpenAI",
      intelligenceIndex: 63,
    },
    {
      id: "glm",
      slug: "glm-fixture",
      name: "GLM Fixture",
      creatorName: "Z.ai",
      intelligenceIndex: 56,
    },
    {
      id: "cohere",
      slug: "command-fixture",
      name: "Command Fixture",
      creatorName: "Cohere",
      intelligenceIndex: 46,
    },
    {
      id: "unknown",
      slug: "unknown-fixture",
      name: "Unknown Fixture",
      creatorName: "OpenAI Example Lab",
      intelligenceIndex: 40,
    },
    {
      id: "mistral",
      slug: "mistral-fixture",
      name: "Mistral Fixture",
      creatorName: "Mistral",
      intelligenceIndex: null,
    },
  ]);

  await openPage(page, "模型榜单");
  const countries = page.getByRole("group", { name: "国家 / 地区多选筛选" });
  const vendors = page.getByRole("group", { name: "厂商多选筛选" });
  const table = page.locator(".bm-table-panel").getByRole("table");
  const all = countries.getByRole("button", { name: "全部国家 / 地区" });
  const us = countries.getByRole("button", { name: /^美国/ });
  const china = countries.getByRole("button", { name: /^中国/ });
  const canada = countries.getByRole("button", { name: /^加拿大/ });
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(table).toContainText("OpenAI · 美国");
  await expect(table).toContainText("Z.ai · 中国");
  await expect(countries.getByRole("button", { name: "法国 0" })).toBeVisible();

  await us.click();
  await china.press("Space");
  await expect(us).toHaveAttribute("aria-pressed", "true");
  await expect(china).toHaveAttribute("aria-pressed", "true");
  await expect(canada).toBeVisible();
  const names = table.locator("tbody .bm-model-name");
  await expect(names).toHaveText(["GPT Fixture", "GLM Fixture"]);
  await expect(page.locator(".bm-chart-panel")).not.toContainText(
    "Command Fixture",
  );

  await page.getByRole("button", { name: "逐条平铺" }).click();
  await expect(names).toHaveText(["GPT Fixture", "GLM Fixture"]);
  await vendors.getByRole("button", { name: /^Z\.ai/ }).click();
  await expect(names).toHaveText(["GLM Fixture"]);
  await china.click();
  await expect(table).toContainText("没有符合当前筛选条件的模型");
  await all.click();
  await expect(names).toHaveText(["GLM Fixture"]);

  await vendors.getByRole("button", { name: "全部厂商" }).click();
  await countries.getByRole("button", { name: /^未识别/ }).click();
  await expect(names).toHaveText(["Unknown Fixture"]);
  await expect(table).toContainText("OpenAI Example Lab · 未识别");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(countries).toHaveCSS("flex-wrap", "wrap");
  await expect
    .poll(() => countries.evaluate((row) => row.scrollWidth - row.clientWidth))
    .toBe(0);
});

test("Benchmarks highlights synced usage across devices and filters the chart", async ({
  page,
}) => {
  await mockBenchmarkModels(
    page,
    ["alpha", "beta"].map((id) => ({
      id,
      name: id,
      slug: id,
      creatorName: id === "alpha" ? "Anthropic" : "OpenAI",
      intelligenceIndex: 50,
      medianTps: 40,
    })),
  );
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op !== "dashboard" || !args.multiDevice || args.pageSize !== 1)
      return route.fallback();
    await route.fulfill({
      json: {
        result: {
          models: [
            {
              model: "beta",
              requestCount: 3,
              totalTokens: 90,
              totalCost: "0.1",
            },
          ],
          modelEfforts: [],
        },
      },
    });
  });
  await openPage(page, "模型榜单");
  const used = page.locator('.bm-bar-col[data-used="true"]');
  await expect(used.locator(".bm-bar-xlabel")).toHaveText("beta");
  await expect(used.locator(".bm-bar-used")).toBeVisible();
  await expect(used.locator(".bm-used-rim")).toBeVisible();
  const legend = page.locator(".bm-chart-status");
  const colors = await page
    .locator(".bm-bar-col")
    .evaluateAll((columns) =>
      columns.map(
        (column) => getComputedStyle(column.querySelectorAll("rect")[1]).fill,
      ),
    );
  expect(new Set(colors).size).toBe(2);
  for (const [index, vendor] of ["Anthropic", "OpenAI"].entries()) {
    await expect(
      legend
        .locator(".bm-legend-item")
        .filter({ hasText: vendor })
        .locator("i"),
    ).toHaveCSS("background-color", colors[index]);
  }
  await page.getByRole("button", { name: "速度散点" }).click();
  await expect(
    page.locator('.bm-dot-group circle[stroke="var(--bm-used)"]'),
  ).toHaveCount(1);
  for (const color of colors) {
    await expect(
      page
        .locator(".bm-dot-group circle:last-child")
        .evaluateAll((dots) => dots.map((dot) => getComputedStyle(dot).fill)),
    ).resolves.toContain(color);
  }
  await page.getByRole("button", { name: "排行柱形图" }).click();
  await expect(page.locator(".bm-bar-used")).toHaveCount(1);
  await page.getByRole("button", { name: /仅看我用过的/ }).click();
  await expect(page.locator(".bm-bar-col")).toHaveCount(1);
  await expect(used).toBeVisible();
});

test("Benchmarks lists usage without a recorded effort apart from the tiers", async ({
  page,
}) => {
  await mockBenchmarkModels(
    page,
    ["Max", "Low"].map((tier, index) => ({
      id: tier,
      name: `GPT-6.2 Astra (${tier})`,
      slug: `gpt-6-2-astra-${tier.toLowerCase()}`,
      creatorName: "OpenAI",
      intelligenceIndex: 60 - index,
    })),
  );
  const usage = (requestCount: number, reasoningEffort: string | null) => ({
    model: "gpt-6.2-astra",
    reasoningEffort,
    requestCount,
    totalTokens: 1000,
    totalCost: "2",
  });
  let modelEfforts = [usage(40, null), usage(3, "low")];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op !== "dashboard" || !args.multiDevice || args.pageSize !== 1)
      return route.fallback();
    await route.fulfill({ json: { result: { models: [], modelEfforts } } });
  });
  await openPage(page, "模型榜单");
  const rows = page.locator(".bm-chart-panel tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator("td").nth(3)).toHaveText("—");
  await expect(rows.nth(1).locator("td").nth(3)).toHaveText("3");
  await expect(rows.nth(2)).toContainText("GPT-6.2 Astra（等级未知）");
  await expect(rows.nth(2).locator("td").nth(3)).toHaveText("40");
  await expect(page.locator(".bm-bar-used")).toHaveCount(1);

  // Only unknown usage: the model still counts as used, no tier is marked.
  modelEfforts = [usage(40, null)];
  await page.getByLabel("全部设备用量周期").selectOption("7d");
  await expect(page.locator(".bm-bar-used")).toHaveCount(0);
  await page.getByRole("button", { name: "仅看我用过的 (1)" }).click();
  await expect(page.locator(".bm-bar-col")).toHaveCount(2);
});

test("Benchmarks links scores to usage metrics and date ranges", async ({
  page,
}) => {
  await mockBenchmarkModels(
    page,
    ["alpha", "beta"].map((id, index) => ({
      id,
      name: id,
      slug: id,
      creatorName: "OpenAI",
      intelligenceIndex: 60 - index,
    })),
  );
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op !== "dashboard" || !args.multiDevice || args.pageSize !== 1)
      return route.fallback();
    const models = [
      {
        model: "alpha",
        requestCount: args.startDate ? 3 : 13,
        totalTokens: 1_234_567_890,
        totalCost: "2",
      },
      {
        model: "beta",
        requestCount: 7,
        totalTokens: 98_765_432,
        totalCost: "8",
      },
    ];
    await route.fulfill({ json: { result: { models } } });
  });
  await openPage(page, "模型榜单");
  const chart = page.locator(".bm-chart-panel");
  const row = chart.locator("tbody tr").first();
  const rank = row.locator("td").nth(2);
  const period = page.getByLabel("全部设备用量周期");
  await expect(period).toHaveValue("all");
  await expect(row.locator("td").nth(3)).toHaveText("13");
  await expect(rank).toHaveText("#1");
  await period.selectOption("7d");
  await expect(rank).toHaveText("#2");
  await expect(chart.locator(".bm-usage-line circle")).toHaveCount(2);
  const point = chart.locator(".bm-usage-point").first();
  await point.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip.locator("dd")).toHaveText(["3", "1.23B", "$2.00"]);
  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  await chart.getByRole("button", { name: "Token", exact: true }).click();
  await expect(rank).toHaveText("#1");
  await expect(chart.locator("tbody tr td:nth-child(5)")).toHaveText([
    "1.23B",
    "98.77M",
  ]);
  await expect(chart.locator(".bm-usage-line text").last()).toHaveText("1.60B");
  await chart.locator(".bm-bar-col").first().hover();
  await expect(chart.locator(".bm-hover-readout")).toContainText("1.23B");
  await chart.getByRole("button", { name: "费用", exact: true }).click();
  await expect(rank).toHaveText("#2");
  await row.getByRole("button").click();
  await expect(chart.locator(".bm-hover-readout")).toContainText("20.0%");
  await period.selectOption("all");
  await expect(row.locator("td").nth(3)).toHaveText("13");
  await chart.getByRole("button", { name: "请求次数", exact: true }).click();
  await expect(rank).toHaveText("#1");
});

test("Benchmarks marks model countries consistently across chart modes", async ({
  page,
}) => {
  const creators = ["OpenAI", "Anthropic", "DeepSeek", "Example Lab"];
  await mockBenchmarkModels(page, [
    ...creators.map((creatorName, index) => ({
      id: `country-fixture-${index}`,
      slug: `country-fixture-${index}`,
      name: `${creatorName} Fixture`,
      creatorName,
      intelligenceIndex: 60 - index * 5,
      priceInput1m: index === 2 ? 15 : 4 - index,
      priceOutput1m: index === 2 ? 30 : 8 - index * 2,
      medianTps: index === 2 ? 12 : 40 + index * 20,
    })),
    {
      id: "short-flag-fixture",
      slug: "short-flag-fixture",
      name: "Short Flag Fixture",
      creatorName: "Multiverse Computing",
      intelligenceIndex: 1,
    },
  ]);
  await openPage(page, "模型榜单");
  const chart = page.locator(".bm-chart-panel");
  const legend = chart.getByRole("list", { name: "国家 / 地区图例" });
  await expect(legend.getByRole("listitem")).toHaveText([
    "美国",
    "中国",
    /\?\s*未识别/,
    "西班牙",
  ]);
  const legendFlags = legend.locator("img.bm-country-flag");
  await expect(legendFlags).toHaveCount(3);
  await legendFlags.evaluateAll((images) =>
    Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
  );
  const columns = chart.locator(".bm-bar-col");
  await expect(chart.locator(".bm-bar-country")).toHaveText([
    "US",
    "US",
    "CN",
    "?",
    "ES",
  ]);
  await expect(columns.locator(".bm-bar-flag")).toHaveCount(4);
  await expect(columns.nth(3).locator(".bm-bar-flag")).toHaveCount(0);
  // Every flag sits above its bar, tall or short, so bar height is only the score.
  for (const column of [columns.first(), columns.last()]) {
    const top = Number(await column.locator("rect").nth(1).getAttribute("y"));
    const flag = column.locator(".bm-bar-flag");
    const flagBottom =
      Number(await flag.getAttribute("y")) +
      Number(await flag.getAttribute("height"));
    expect(flagBottom).toBeLessThan(top);
  }
  // Colour still tells vendors apart; the flag and code tell the country.
  const usBar = columns.first().locator("rect").nth(1);
  const openAiColor = await usBar.getAttribute("fill");
  await expect(columns.nth(1).locator("rect").nth(1)).not.toHaveAttribute(
    "fill",
    openAiColor!,
  );
  const vendorSwatch = chart
    .locator(".bm-chart-status .bm-legend-item")
    .filter({ hasText: /^OpenAI$/ })
    .locator("i");
  await expect(vendorSwatch).toHaveCSS(
    "background-color",
    await usBar.evaluate((el) => {
      const probe = document.createElement("i");
      probe.style.background = el.getAttribute("fill")!;
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    }),
  );
  await usBar.hover();
  await expect(chart.locator(".bm-hover-readout")).toContainText(
    "OpenAI · 美国",
  );

  for (const mode of ["性价比散点", "速度散点"]) {
    await chart.getByRole("button", { name: mode }).click();
    await expect(legend.getByRole("listitem")).toHaveText([
      "美国",
      "中国",
      /\?\s*未识别/,
    ]);
    await expect(
      chart
        .locator(".bm-pareto-label")
        .filter({ hasText: /CN · DeepSeek Fixture/ }),
    ).toBeVisible();
    await expect(
      chart.locator(`.bm-dot-group circle[fill='${openAiColor}']`),
    ).toHaveCount(1);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const plot = chart.locator(".bm-scatter-scroll");
  await expect
    .poll(() => plot.evaluate((el) => el.scrollWidth > el.clientWidth))
    .toBe(true);
  await expect
    .poll(() => legend.evaluate((el) => el.scrollWidth === el.clientWidth))
    .toBe(true);
});

test("The pool editor removes a company and restores the default", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await openPage(page, "市场行情");
  await openPool(page, /中概股 \(53\)/);
  const edit = page.getByRole("button", { name: "编辑板块", exact: true });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: /编辑板块：/ });
  const close = dialog
    .getByRole("button", { name: "关闭", exact: true })
    .first();
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(edit).not.toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(edit).toBeFocused();
  await edit.press("Enter");
  await expect(dialog.getByText("共 53 家")).toBeVisible();
  await dialog.getByRole("button", { name: "移除 BABA" }).click();
  await expect(dialog.getByText("共 52 家")).toBeVisible();
  await expect(dialog.getByText("已自定义")).toBeVisible();
  await dialog.getByRole("button", { name: /恢复默认/ }).click();
  await expect(dialog.getByText("共 53 家")).toBeVisible();
  await expect(dialog.getByText("正在保存行情配置…")).toBeHidden();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "关闭" }).first().click();
  await expect(dialog).toBeHidden();
});

test("The heat map swaps in a complete snapshot", async ({ page }) => {
  test.setTimeout(60_000);
  await openPage(page, "市场行情");
  await openPool(page, /中概股 \(53\)/);
  const canvas = page.locator(".markets-hm-canvas");
  // While quotes load the canvas is busy (shimmer or dimmed previous map);
  // once they arrive every stock of the pool is drawn at once.
  await expect(canvas).toHaveAttribute("aria-busy", "false", {
    timeout: 30_000,
  });
  await expect(canvas.locator(".markets-hm-tile")).toHaveCount(53);
  await expect(canvas.locator(".markets-hm-skeleton")).toHaveCount(0);
});

test("A failed Markets save keeps the last confirmed pool across navigation", async ({
  page,
}) => {
  let saveFailed = false;
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "markets_config_save") {
      saveFailed = true;
      await route.fulfill({ status: 500, json: { error: "Save failed" } });
    } else if (op === "markets_config_get" && saveFailed) {
      await route.fulfill({ status: 500, json: { error: "Reload failed" } });
    } else if (op.startsWith("markets_") && op !== "markets_config_get") {
      await route.fulfill({ json: { result: [] } });
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "市场行情");
  await openPool(page, /中概股 \(53\)/);
  await page.getByRole("button", { name: "编辑板块" }).click();
  const dialog = page.getByRole("dialog", { name: /编辑板块：/ });
  await dialog.getByRole("button", { name: "移除 BABA" }).click();
  await expect(dialog.getByRole("alert")).toContainText("保存失败");
  await expect(dialog.getByText("共 53 家")).toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).first().click();
  await openPage(page, "总览");
  await openPage(page, "市场行情");
  await expect(
    page.getByRole("button", { name: /中概股 \(53\)/ }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("保存失败");
});

test("Markets displays the cryptocurrency pool with 24h details and sub-cent precision", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "markets_quotes") {
      const items = (args?.items ?? []) as Array<{
        symbol: string;
        name: string;
        market: string;
      }>;
      const nowSec = Math.floor(Date.now() / 1000);
      const quotes = items.map((it, idx) => {
        const isPepe = it.symbol === "PEPE-USD";
        const isBtc = it.symbol === "BTC-USD";
        const price = isBtc ? 96500.25 : isPepe ? 0.0000132 : 100 + idx;
        const change = isBtc ? 1850.5 : isPepe ? 0.0000012 : 2.5;
        return {
          symbol: it.symbol,
          name: it.name,
          market: it.market,
          currency: "USD",
          exchange: it.market === "CRYPTO" ? "Binance" : "US",
          price,
          prevClose: price - change,
          change,
          changePercent: isPepe ? 10.0 : 1.95,
          open: price - change,
          high: price * 1.02,
          low: price * 0.98,
          volume: isPepe ? 15_000_000_000_000 : 25_000,
          marketCap: isBtc ? 1.92e12 : isPepe ? 5.5e9 : 2e10,
          turnover: isBtc ? 4.2e10 : 1.8e8,
          extendedPrice: null,
          extendedChangePercent: null,
          extendedLabel: null,
          marketState: it.market === "CRYPTO" ? "24h 交易中" : "交易中",
          source: it.market === "CRYPTO" ? "Binance 实时" : "Yahoo 实时",
          quoteTime: nowSec,
          sparkline: [],
          error: null,
        };
      });
      await route.fulfill({ json: { result: quotes } });
    } else if (op === "markets_chart") {
      const nowSec = Math.floor(Date.now() / 1000);
      await route.fulfill({
        json: {
          result: {
            symbol: args?.symbol ?? "BTC-USD",
            range: args?.range ?? "1y",
            currency: "USD",
            prevClose: 94649.75,
            source: args?.range === "2y" ? "CoinGecko" : "Binance K线",
            coverageLimitDays: args?.range === "2y" ? 365 : undefined,
            points: [
              {
                ts: nowSec - 86400,
                price: 94649.75,
                open: 94000,
                high: 95200,
                low: 93800,
                volume: 21000,
              },
              {
                ts: nowSec,
                price: 96500.25,
                open: 94649.75,
                high: 97000,
                low: 94400,
                volume: 25000,
              },
            ],
          },
        },
      });
    } else if (
      op === "markets_extremes" ||
      op === "markets_sparklines" ||
      op === "markets_fx"
    ) {
      await route.fulfill({
        json: {
          result:
            op === "markets_fx"
              ? { rates: { CNY: 7.2 }, updatedAt: null, source: "test" }
              : { items: {}, remaining: 0, attempted: 0, fetched: 0 },
        },
      });
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "市场行情");
  await expect(
    page.locator(".markets-indices-grid").getByText("比特币"),
  ).toBeVisible();
  await openPool(page, /虚拟货币 \(60\)/);
  const canvas = page.locator(".markets-hm-canvas");
  await expect(canvas).toHaveAttribute("aria-busy", "false");
  await expect(canvas.locator(".markets-hm-tile")).toHaveCount(60);
  await page.getByRole("button", { name: /列表/ }).click();
  const pepeRow = page.locator("tr.markets-row", { hasText: "PEPE-USD" });
  await expect(pepeRow).toContainText("$0.00001320");
  await pepeRow.click();
  await expect(page.locator(".markets-ohlc-grid")).toContainText("24H 成交额");
  await expect(page.getByRole("tab", { name: "财报图" })).toHaveCount(0);
  await page.getByRole("button", { name: "2年", exact: true }).click();
  await expect(page.getByText("CoinGecko · 仅提供近 365 天")).toBeVisible();
});

test("Subscription date fallback expires on rollover and subscription switch", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-11-29T12:00:00Z"));
  const rule = {
    startDay: 4,
    startTime: "19:00:00",
    endDay: 4,
    endTime: "19:00:00",
  };
  const plan = {
    id: "claude",
    name: "Claude plan",
    appType: "claude",
    enabled: true,
    price: 20,
    currency: "USD",
    billing: "月",
    startDate: "2026-01-01",
    endDate: "2027-01-01",
    rule,
  };
  const requests: {
    appType: string;
    startDate?: string;
    startTime?: string;
  }[] = [];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "subscriptions_get") {
      const other = {
        ...plan,
        id: "codex",
        name: "Codex plan",
        appType: "codex",
        rule: { ...rule, startDay: 1, endDay: 1 },
      };
      await route.fulfill({ json: { result: [plan, other] } });
    } else if (op === "subscription_usage") {
      requests.push(args);
      if (args.appType === "claude" && !args.startDate) {
        await route.fulfill({
          status: 500,
          json: {
            error: JSON.stringify({
              observatoryError: {
                code: "RANGE_PRECISION_UNAVAILABLE",
                error: "Only daily rollups are available",
                details: { dates: ["2026-11-29"] },
              },
            }),
          },
        });
      } else {
        await route.fulfill({
          json: {
            result: { requests: 52, totalTokens: 7000, costUsd: 12, daily: [] },
          },
        });
      }
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "订阅与额度");
  const useFullDates = page.getByRole("button", {
    name: "改用完整日期范围查询",
  });
  const fallbackNote = page.getByText(/已改用完整日期范围/);
  await useFullDates.click();
  await expect(fallbackNote).toBeVisible();
  await expect
    .poll(() => requests.some((request) => request.startDate))
    .toBe(true);

  const beforeRollover = requests.length;
  await page.clock.setFixedTime(new Date("2026-12-06T12:00:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(fallbackNote).toBeHidden();
  await expect(useFullDates).toBeVisible();
  expect(
    requests.slice(beforeRollover).every((request) => request.startTime),
  ).toBe(true);

  await useFullDates.click();
  await expect(fallbackNote).toBeVisible();
  await page.getByRole("button", { name: /Codex plan/ }).click();
  await expect
    .poll(() => requests.some((request) => request.appType === "codex"))
    .toBe(true);
  expect(
    requests
      .filter((request) => request.appType === "codex")
      .every((request) => request.startTime),
  ).toBe(true);
});

test("Report export and close work at phone width", async ({ page }) => {
  await openPage(page, "洞察");
  await page.getByRole("button", { name: "导出报告", exact: true }).click();
  const report = page.getByRole("dialog", { name: /AI 编程复盘报告/ });
  await page.setViewportSize({ width: 390, height: 844 });
  await report.getByRole("button", { name: "Markdown", exact: true }).click();
  const download = page.waitForEvent("download");
  await report.getByRole("button", { name: "导出 .md" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.md$/);
  await report.getByRole("button", { name: "关闭报告预览" }).click();
  await expect(report).toBeHidden();
});

test("An Insights session opens from the keyboard and returns focus", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "insights") {
      const response = await route.fetch();
      const { result } = await response.json();
      await route.fulfill({
        json: {
          result: {
            ...result,
            sessions: [
              {
                sessionId: "review-session",
                appType: "codex",
                title: "Keyboard session",
                projectDir: null,
                turns: 2,
                costUsd: 1,
                avgContextTokens: 1000,
                totalTokens: 2000,
                outputTokens: 500,
                lastAt: Math.floor(Date.now() / 1000),
              },
            ],
          },
        },
      });
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "洞察");
  const trigger = page.getByRole("button", { name: "Keyboard session" });
  await trigger.press("Space");
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("button", { name: "关闭会话明细" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("Usage quota distinguishes a failed read from a zero balance", async ({
  page,
}) => {
  let fail = true;
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "usage_cycles_get") {
      await route.fulfill({
        json: {
          result: [
            {
              id: "monthly-limit",
              name: "Monthly limit",
              type: "monthly",
              quotaMetric: "cost",
              quotaLimit: 100,
            },
          ],
        },
      });
    } else if (op === "dashboard" && fail) {
      await route.fulfill({
        status: 500,
        json: { error: "Failed quota read" },
      });
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "AI 用量");
  await page.getByLabel("统计时间").selectOption("cycle");
  const quota = page.locator(".usage-cycle-pace");
  await expect(quota).toContainText("额度数据暂不可用");
  await expect(quota).not.toContainText("节奏健康");
  const retry = await page
    .getByRole("alert")
    .getByRole("button", { name: "重试" })
    .elementHandle();
  fail = false;
  await retry.evaluate((button) => {
    if (button.isConnected) button.click();
  });
  await expect(quota).toContainText("$0.00 / $100.00 (0.0%)");
});

test("Usage never shows the previous range's figures under a new range", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let firstStart: number | undefined;
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op !== "dashboard" || args.pageSize === 1) return route.fallback();
    firstStart ??= args.startDate;
    const changed = args.startDate !== firstStart;
    const response = await route.fetch();
    const body = await response.json();
    body.result.summary.totalCost = changed ? "77" : "11";
    if (changed) await held;
    await route.fulfill({ response, json: body });
  });
  await openPage(page, "AI 用量");
  const cost = page.locator(".usage-metric-strip");
  await page.getByLabel("统计时间").selectOption("today");
  await expect(cost).toContainText("$11.00");
  await page.getByLabel("统计时间").selectOption("7d");
  await expect(cost).not.toContainText("$11.00");
  await expect(cost).toContainText("—");
  release();
  await expect(cost).toContainText("$77.00");
});

test("Overview ranks exact model IDs for the chosen time and device scope", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-04T12:00:00+08:00"));
  const bounds = await page.evaluate(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const week = new Date(today);
    week.setDate(week.getDate() - 6);
    return { today: today.getTime() / 1000, week: week.getTime() / 1000 };
  });
  const scopes: Array<{ startDate?: number; multiDevice: boolean }> = [];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op !== "overview_model_usage") return route.fallback();
    scopes.push(args);
    const models =
      args.startDate === undefined && args.multiDevice
        ? [
            {
              modelId: "fixture/all-time-model-v1",
              requestCount: 99,
              totalTokens: 9000,
              totalCost: "128.00",
            },
          ]
        : args.startDate === bounds.week && args.multiDevice
          ? [
              {
                modelId: "fixture/remote-model-v1",
                requestCount: 10,
                totalTokens: 200,
                totalCost: "42.00",
              },
            ]
          : [
              {
                modelId: "fixture/model-v1",
                requestCount: 20,
                totalTokens: 4000,
                totalCost: "9.00",
              },
              {
                modelId: "fixture/model-v2",
                requestCount: 1,
                totalTokens: 120,
                totalCost: "1.00",
              },
              ...Array.from({ length: 5 }, (_, index) => ({
                modelId: `fixture/alternate-${index + 1}`,
                requestCount: index + 2,
                totalTokens: 100,
                totalCost: "0",
              })),
            ];
    await route.fulfill({
      json: {
        result: {
          models,
          totalRequests: models.reduce(
            (sum, model) => sum + model.requestCount,
            0,
          ),
          totalTokens: models.reduce(
            (sum, model) => sum + model.totalTokens,
            0,
          ),
          totalCost: models
            .reduce((sum, model) => sum + Number(model.totalCost), 0)
            .toFixed(2),
        },
      },
    });
  });
  await page.reload();
  const panel = page.getByRole("region", { name: "模型用量" });
  const firstModel = panel.locator("tbody tr").first().getByRole("rowheader");
  await expect(firstModel).toHaveText("fixture/model-v1");
  await expect(panel.locator("tfoot")).toContainText("$10.00");
  await expect(panel.locator("tbody tr")).toHaveCount(6);
  await panel.getByRole("button", { name: "显示全部 7 项" }).click();
  await expect(panel.locator("tbody tr")).toHaveCount(7);
  await panel.getByRole("button", { name: "收起", exact: true }).click();
  expect(scopes[0]).toEqual({ startDate: bounds.today, multiDevice: false });

  const requests = panel.getByRole("button", { name: "请求数" });
  await requests.press("Space");
  await expect(firstModel).toHaveText("fixture/model-v2");
  await expect(requests).toBeFocused();
  await expect(
    panel.getByRole("columnheader", { name: "请求数" }),
  ).toHaveAttribute("aria-sort", "ascending");

  await panel.getByRole("button", { name: "近 7 天" }).click();
  await panel.getByLabel("模型统计设备").selectOption("all");
  await expect(firstModel).toHaveText("fixture/remote-model-v1");
  await expect(panel.locator("tfoot")).toContainText("$42.00");
  expect(scopes).toContainEqual({ startDate: bounds.week, multiDevice: true });

  await panel.getByRole("button", { name: "全部时间" }).click();
  await expect(firstModel).toHaveText("fixture/all-time-model-v1");
  await expect(panel.locator("tfoot")).toContainText("$128.00");
  expect(scopes).toContainEqual({ multiDevice: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      panel
        .locator("table")
        .evaluate((table) => table.scrollWidth <= table.clientWidth + 1),
    )
    .toBe(true);
});

test("Overview includes cached tokens and the tray offers only paired devices", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "lan_status") {
      await route.fulfill({
        json: {
          result: {
            local: { deviceId: "self", deviceName: "本机" },
            devices: [
              {
                deviceId: "peer",
                deviceName: "已配对",
                enabled: true,
                paired: true,
              },
              {
                deviceId: "pending",
                deviceName: "等待配对",
                enabled: true,
                paired: false,
              },
              {
                deviceId: "disabled",
                deviceName: "未启用",
                enabled: false,
                paired: true,
              },
            ],
          },
        },
      });
    } else if (op === "tray_dashboard") {
      await route.fulfill({
        json: {
          result: {
            summary: {
              totalCost: "1",
              totalRequests: 1,
              realTotalTokens: 930,
              successRate: 100,
            },
            byApp: ["claude", "codex", "gemini", "pi"].map(
              (appType, index) => ({
                appType,
                summary: { totalCost: String(4 - index), totalRequests: 1 },
              }),
            ),
            trends: [
              {
                date: "2026-12-01",
                requestCount: 1,
                totalCost: "1",
                totalTokens: 30,
                totalInputTokens: 10,
                totalOutputTokens: 20,
                totalCacheReadTokens: 800,
                totalCacheCreationTokens: 100,
              },
            ],
          },
        },
      });
    } else {
      await route.fallback();
    }
  });
  await page.reload();
  await expect(page.locator(".week-bars i")).toHaveAttribute(
    "title",
    "12-01 · 930",
  );
  await page.evaluate(() =>
    localStorage.setItem("observatory.color-scheme", "dark"),
  );
  await page.goto("/?surface=tray");
  const options = page.getByLabel("统计设备").locator("option");
  await expect(options).toHaveCount(3);
  await expect(options.first()).toHaveText("全部设备 · 2 台");
  await expect(options.last()).toContainText("已配对");
  await expect(page.getByText("等待配对")).toHaveCount(0);
  await page.getByRole("tab", { name: "应用用量" }).click();
  await expect(page.getByText("费用前三 · USD")).toBeVisible();
  const open = page.getByRole("button", { name: "打开观测台" });
  await expect(open).toHaveCSS("background-color", "rgb(245, 245, 247)");
  await expect(open).toHaveCSS("color", "rgb(0, 0, 0)");
});

test("History repair detects once and again only on request", async ({
  page,
}) => {
  let previews = 0;
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "history_repair" && args?.preview) {
      previews += 1;
      await route.fulfill({
        json: {
          result: {
            preview: true,
            providers: {
              total: 2,
              opencode: 2,
              codex: 0,
              kimi: 0,
              mcode: 0,
              rollups: 0,
            },
            efforts: {
              total: 0,
              claude: 0,
              codex: 0,
              opencode: 0,
              pi: 0,
              agy: 0,
            },
            costs: { detailRows: 1, rollupRows: 0, total: 1 },
            warnings: [],
          },
        },
      });
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "AI 用量");
  await page.getByRole("button", { name: "修复历史" }).click();
  const run = page.getByRole("button", { name: /一键修复（共 3 条）/ });
  await expect(run).toBeEnabled();
  expect(previews).toBe(1);

  // Changing the scope marks the result as outdated instead of scanning again.
  await page.getByRole("checkbox", { name: /补齐历史模型等级/ }).uncheck();
  await expect(page.getByText(/修复范围已变化/)).toBeVisible();
  await expect(page.getByRole("button", { name: "请先检测" })).toBeDisabled();
  expect(previews).toBe(1);

  await page.getByRole("button", { name: "重新检测" }).click();
  await expect(run).toBeEnabled();
  expect(previews).toBe(2);
});

test("Editing a provider price under a new key removes the original row", async ({
  page,
}) => {
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  const rows = [
    {
      providerId: "openrouter",
      modelId: "ui-test-model",
      displayName: "UI Test Model",
      inputCostPerMillion: "1",
      outputCostPerMillion: "2",
      cacheReadCostPerMillion: "0",
      cacheCreationCostPerMillion: "0",
    },
  ];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "pricing_list") {
      await route.fulfill({ json: { result: rows } });
    } else if (op === "pricing_update" || op === "pricing_delete") {
      calls.push({ op, args });
      await route.fulfill({ json: { result: true } });
    } else {
      await route.fallback();
    }
  });
  await openPage(page, "AI 用量");
  await page.getByRole("button", { name: "价格管理" }).click();
  await page.getByRole("button", { name: "编辑 ui-test-model" }).click();
  await page.getByLabel("平台价格字段").fill("deepseek");
  await page.getByRole("button", { name: "保存价格" }).click();
  await expect
    .poll(() => calls.map((call) => call.op))
    .toEqual(["pricing_update"]);
  expect(calls[0].args.providerId).toBe("deepseek");
  expect(calls[0].args.previousModelId).toBe("ui-test-model");
  expect(calls[0].args.previousProviderId).toBe("openrouter");
});

test("The effort filter says when older daily totals are left out", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op !== "dashboard") {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    const body = await response.json();
    if (body.result) {
      body.result.options.efforts = ["high", "medium"];
      body.result.effortSkipsRollups = Boolean(args?.reasoningEffort);
    }
    await route.fulfill({ response, json: body });
  });
  await openPage(page, "AI 用量");
  const effort = page.getByLabel("统计等级");
  await expect(effort.locator("option")).toHaveText([
    "全部等级",
    "High",
    "Medium",
  ]);
  await expect(page.getByText(/没有记录推理等级/)).toHaveCount(0);
  await effort.selectOption("high");
  await expect(page.getByText(/没有记录推理等级/)).toBeVisible();
});

test("The auto-hiding top bar tucks into a strip and slides out on hover", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op !== "top_bar_config_get") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      json: {
        result: { enabled: true, mode: "floating", autoHide: true },
      },
    });
  });
  await page.goto("/?surface=top-bar");
  const strip = page.getByLabel("显示用量信息栏");
  await expect(strip).toBeVisible();
  await expect(page.locator(".tb-pill")).toHaveCount(0);

  await strip.hover();
  const bar = page.locator(".tb-pill");
  await expect(bar).toBeVisible();

  // Leaving the bar tucks it away again.
  await page.mouse.move(5, 400);
  await expect(strip).toBeVisible({ timeout: 3_000 });
  await expect(bar).toHaveCount(0);

  await strip.focus();
  await strip.press("Enter");
  const expand = page.getByRole("button", { name: "展开详情" });
  await expect(expand).toBeFocused();
  await expand.press("Space");
  await expect(page.getByRole("button", { name: "收起详情" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

test("The top bar shows the hourly spend and what ran last", async ({
  page,
}) => {
  const now = Math.floor(Date.now() / 1000);
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: { result: { enabled: true, mode: "floating", density: "full" } },
      });
      return;
    }
    if (op !== "tray_dashboard" || !args?.includeLive) {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    const body = await response.json();
    if (body.result) {
      body.result.live = {
        lastHour: { totalCost: "4.2", totalRequests: 23 },
        latest: {
          appType: "claude",
          model: "claude-opus-4-7",
          createdAt: now - 30,
        },
        now,
      };
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto("/?surface=top-bar");
  const bar = page.locator(".tb-pill");
  await expect(bar.getByTitle("近 1 小时花费")).toContainText("4.20/h");
  const live = bar.locator(".tb-live-text");
  await expect(live).toHaveClass(/is-active/);
  await expect(live).toContainText("opus-4-7");
  await expect(live).toContainText("刚刚");
});

test("The top bar switches quota cycles at an intraday reset", async ({
  page,
}) => {
  const reset = await page.evaluate(() => new Date(2026, 11, 1, 12).getTime());
  await page.clock.install({ time: new Date(reset - 5000) });
  const ranges: { startDate: number; endDate: number; appType?: string }[] = [];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: {
          result: {
            enabled: true,
            mode: "floating",
            range: "cycle",
            modules: { quota: true },
          },
        },
      });
    } else if (op === "usage_cycles_get") {
      await route.fulfill({
        json: {
          result: [
            {
              id: "monthly",
              type: "monthly",
              monthDay: 1,
              time: "12:00",
              appType: "claude",
            },
          ],
        },
      });
    } else {
      if (op === "tray_dashboard") ranges.push(args);
      await route.fallback();
    }
  });
  await page.goto("/?surface=top-bar");
  await expect
    .poll(() => ranges.some((r) => r.appType === "claude"))
    .toBe(true);
  expect(ranges.every((r) => r.endDate < reset / 1000)).toBe(true);
  expect(ranges.every((r) => r.appType === "claude")).toBe(true);
  const beforeReset = ranges.length;
  await page.clock.runFor(6000);
  await expect
    .poll(() =>
      ranges
        .slice(beforeReset)
        .some((r) => r.startDate === reset / 1000 && r.appType === "claude"),
    )
    .toBe(true);
  const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
  expect(ranges.slice(beforeReset).every((r) => r.endDate <= now)).toBe(true);
});

test("The top bar keeps its quota figure across clock ticks", async ({
  page,
}) => {
  await page.clock.install();
  const summary = {
    totalCost: "84.32",
    totalRequests: 412,
    realTotalTokens: 52000000,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
  };
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: {
          result: { enabled: true, mode: "floating", modules: { quota: true } },
        },
      });
    } else if (op === "usage_cycles_get") {
      await route.fulfill({
        json: {
          result: [
            {
              id: "w",
              type: "weekly",
              appType: "claude",
              quotaMetric: "cost",
              quotaLimit: 200,
            },
          ],
        },
      });
    } else if (op === "tray_dashboard") {
      // A slow reply, so an emptied query would be visible while it loads.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.fulfill({
        json: { result: { summary, byApp: [], trends: [] } },
      });
    } else {
      await route.fallback();
    }
  });
  await page.goto("/?surface=top-bar");
  const quota = page.locator(".tb-quota-inline > span").nth(1);
  await expect(quota).toHaveText("42%");
  const seen = new Set<string>();
  for (let tick = 0; tick < 2; tick++) {
    await page.clock.runFor(31_000);
    for (let i = 0; i < 10; i++) {
      seen.add((await quota.textContent()) ?? "");
      await page.waitForTimeout(80);
    }
  }
  expect([...seen]).toEqual(["42%"]);
});

test("The top bar recovers from a failed first configuration read", async ({
  page,
}) => {
  let configReads = 0;
  await page.clock.install();
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op !== "top_bar_config_get") {
      await route.fallback();
      return;
    }
    configReads++;
    if (configReads === 1) {
      await route.fulfill({ status: 500, json: { error: "Temporary error" } });
    } else {
      await route.fulfill({
        json: { result: { enabled: true, mode: "floating", range: "7d" } },
      });
    }
  });
  await page.goto("/?surface=top-bar");
  await expect(page.getByText("设置读取失败，正在重试")).toBeVisible();
  const usage = page.waitForRequest(
    (request) =>
      request.url().endsWith("/__observatory/usage") &&
      request.postDataJSON()?.op === "tray_dashboard",
  );
  await page.clock.runFor(3000);
  await usage;
  await expect(page.getByTitle("点击切换时间范围")).toHaveText("7天");
  await expect(page.getByText("设置读取失败，正在重试")).toHaveCount(0);
});

test("The floating and strip top bars keep details reachable at narrow widths", async ({
  page,
}) => {
  let mode = "floating";
  const summary = {
    totalCost: "6529.45",
    totalRequests: 2411,
    realTotalTokens: 52000000,
    totalInputTokens: 12000,
    totalCacheReadTokens: 4,
    totalCacheCreationTokens: 0,
  };
  const now = Math.floor(Date.now() / 1000);
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: {
          result: {
            enabled: true,
            mode,
            density: "full",
            hoverExpand: false,
            modules: { quota: true, speed: true },
          },
        },
      });
    } else if (op === "tray_dashboard") {
      await route.fulfill({
        json: {
          result: {
            summary,
            byApp: [{ appType: "claude", summary }],
            trends: [],
            live: {
              lastHour: { totalCost: "123.45", totalRequests: 42 },
              latest: {
                appType: "claude",
                model: "claude-opus-4-7-extended-context",
                createdAt: now - 20,
              },
              now,
            },
          },
        },
      });
    } else {
      await route.fallback();
    }
  });
  await page.setViewportSize({ width: 640, height: 500 });
  await page.goto("/?surface=top-bar");
  await expect(page.locator(".tb-pill")).toContainText("$6,529.45");
  const metrics = page.locator(".tb-floating-metrics");
  await expect
    .poll(() =>
      metrics.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBeGreaterThan(0);
  const expand = page.getByRole("button", { name: "展开详情" });
  await expect(expand).toBeInViewport({ ratio: 1 });
  await expand.click();
  await expect(page.getByRole("button", { name: "收起详情" })).toBeInViewport({
    ratio: 1,
  });

  mode = "strip";
  await page.setViewportSize({ width: 800, height: 500 });
  await page.reload();
  await expect(page.locator(".tb-strip")).toContainText("$6,529.45");
  await expect(expand).toBeInViewport({ ratio: 1 });
  await expand.click();
  await expect(page.getByRole("button", { name: "收起详情" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

test("The notch top bar has a keyboard-operable details button", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    if (route.request().postDataJSON().op !== "top_bar_config_get") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      json: { result: { enabled: true, mode: "notch", hoverExpand: false } },
    });
  });
  await page.goto("/?surface=top-bar");
  const expand = page.getByRole("button", { name: "展开详情" });
  await expect(expand).toHaveClass("tb-notch-head");
  await page.keyboard.press("Tab");
  await expect(expand).toBeFocused();
  await expand.press("Space");
  await expect(page.getByRole("button", { name: "收起详情" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

test("The top bar keeps details open while the keyboard focus is inside", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op !== "top_bar_config_get") return route.fallback();
    await route.fulfill({
      json: { result: { enabled: true, mode: "floating", hoverExpand: true } },
    });
  });
  await page.goto("/?surface=top-bar");
  await page.locator(".tb-pill").hover();
  const refresh = page.getByRole("button", { name: "刷新", exact: true });
  await expect(refresh).toBeVisible();
  await refresh.focus();
  await page.keyboard.press("Tab");
  const settings = page.getByRole("button", { name: "设置", exact: true });
  await expect(settings).toBeFocused();
  await page.mouse.move(10, 600);
  await page.waitForTimeout(600);
  await expect(settings).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "展开详情" })).toBeFocused();
  await expect(settings).toBeHidden();
});

test("Top bar settings restore failed edits and explain notch module limits", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: { result: { enabled: true, mode: "notch", autoHide: false } },
      });
    } else if (op === "top_bar_config_save") {
      await route.fulfill({ status: 500, json: { error: "保存不可用" } });
    } else {
      await route.fallback();
    }
  });
  await page.getByRole("button", { name: "顶部用量信息栏设置" }).click();
  const dialog = page.getByRole("dialog", { name: "顶部用量信息栏" });
  await expect(
    dialog.getByRole("checkbox", { name: /工具占比彩条/ }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("checkbox", { name: /估算费用/ }),
  ).toBeEnabled();
  const autoHide = dialog.getByRole("checkbox", { name: /自动隐藏/ });
  await autoHide.check();
  await expect(dialog.getByRole("status")).toContainText("保存失败");
  await expect(autoHide).not.toBeChecked();
});

test("The top bar saves quick range changes in order", async ({ page }) => {
  let saved = { enabled: true, mode: "floating", range: "today" };
  let finishFirst = () => {};
  const firstSave = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const saves: string[] = [];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "top_bar_config_save") {
      saves.push(args.range);
      if (args.range === "7d") await firstSave;
      saved = args;
      await route.fulfill({ json: { result: saved } });
    } else if (op === "top_bar_config_get") {
      await route.fulfill({ json: { result: saved } });
    } else {
      await route.fallback();
    }
  });
  try {
    await page.goto("/?surface=top-bar");
    const range = page.getByTitle("点击切换时间范围");
    await expect(range).toHaveText("今日");
    await range.click();
    await expect.poll(() => saves).toEqual(["7d"]);
    await range.click();
    await expect(range).toHaveText("30天");
    expect(saves).toEqual(["7d"]);
    finishFirst();
    await expect.poll(() => saved.range).toBe("30d");
    await page.reload();
    await expect(range).toHaveText("30天");
  } finally {
    finishFirst();
  }
});

test("The top bar labels a rolling quota by its window length", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: {
          result: { enabled: true, mode: "floating", modules: { quota: true } },
        },
      });
    } else if (op === "usage_cycles_get") {
      await route.fulfill({
        json: {
          result: [
            {
              id: "rolling",
              type: "rolling",
              rollingHours: 5,
              quotaMetric: "cost",
              quotaLimit: 10,
            },
          ],
        },
      });
    } else {
      await route.fallback();
    }
  });
  await page.goto("/?surface=top-bar");
  await expect(
    page.locator(".tb-pill").getByTitle("滚动 5 小时"),
  ).toBeVisible();
  await expect(page.locator(".tb-pill").getByTitle("距离周期重置")).toHaveCount(
    0,
  );
});

test("The top bar reloads quotas after a desktop cycle-change event", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let limit = 10;
    const callbacks = new Map<number, () => void>();
    let nextId = 0;
    window.addEventListener("change-test-quota", () => {
      limit = 20;
      window.dispatchEvent(new Event("usage-cycles-changed"));
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        transformCallback(callback: () => void) {
          const id = ++nextId;
          callbacks.set(id, callback);
          return id;
        },
        async invoke(
          command: string,
          args: { event: string; handler: number; operation: string },
        ) {
          if (command === "plugin:event|listen") {
            const callback = callbacks.get(args.handler);
            if (callback) window.addEventListener(args.event, callback);
            return args.handler;
          }
          if (command === "top_bar_display_info")
            return { hasNotch: false, monitors: [] };
          if (command !== "usage_call") return;
          switch (args.operation) {
            case "top_bar_config_get":
              return {
                enabled: true,
                mode: "floating",
                modules: { quota: true },
              };
            case "usage_cycles_get":
              return [
                {
                  id: "monthly",
                  type: "monthly",
                  quotaMetric: "cost",
                  quotaLimit: limit,
                },
              ];
            case "tray_dashboard":
              return {
                summary: {
                  totalCost: "4",
                  totalRequests: 1,
                  realTotalTokens: 100,
                },
                byApp: [],
                trends: [],
              };
            case "lan_status":
              return { devices: [] };
            default:
              return { sources: [] };
          }
        },
      },
    });
  });
  await page.goto("/?surface=top-bar");
  const quota = page.locator(".tb-pill .tb-quota-inline");
  await expect(quota).toContainText("40%");
  await page.evaluate(() =>
    window.dispatchEvent(new Event("change-test-quota")),
  );
  await expect(quota).toContainText("20%");
});

test("The top bar finishes slow reads and coalesces usage pushes", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const callbacks = new Map<number, () => void>();
    let nextId = 0;
    let revision = 0;
    let reads = 0;
    const waiting: Array<() => void> = [];
    const announce = () =>
      window.dispatchEvent(new Event("usage-data-changed"));
    window.addEventListener("test-usage-write", () => {
      revision++;
      announce();
    });
    window.addEventListener("test-complete-usage-read", () =>
      waiting.shift()?.(),
    );

    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        transformCallback(callback: () => void) {
          callbacks.set(++nextId, callback);
          return nextId;
        },
        async invoke(
          command: string,
          args: { event: string; handler: number; operation: string },
        ) {
          if (command === "plugin:event|listen") {
            const callback = callbacks.get(args.handler);
            if (callback) window.addEventListener(args.event, callback);
            return args.handler;
          }
          if (command !== "usage_call") return;
          switch (args.operation) {
            case "top_bar_config_get":
              return {
                enabled: true,
                mode: "floating",
                range: "today",
                modules: { quota: false },
              };
            case "lan_status":
              return { devices: [] };
            case "tray_dashboard": {
              const current = revision;
              if (current > 0) {
                document.documentElement.dataset.usageReads = String(++reads);
                await new Promise<void>((resolve) => waiting.push(resolve));
              }
              return {
                summary: {
                  totalCost: String(current + 1),
                  totalRequests: current + 1,
                  realTotalTokens: 100,
                },
                byApp: [],
                trends: [],
              };
            }
            default:
              return { sources: [] };
          }
        },
      },
    });
  });
  await page.goto("/?surface=top-bar");
  const bar = page.locator(".tb-pill");
  const reads = page.locator("html");
  await expect(bar.getByText("$1.00", { exact: true })).toBeVisible();
  const write = () =>
    page.evaluate(() => window.dispatchEvent(new Event("test-usage-write")));
  const completeRead = () =>
    page.evaluate(() =>
      window.dispatchEvent(new Event("test-complete-usage-read")),
    );
  await write();
  await expect(reads).toHaveAttribute("data-usage-reads", "1");
  await write();
  await write();
  await completeRead();
  await expect(bar.getByText("$2.00", { exact: true })).toBeVisible();
  await expect(reads).toHaveAttribute("data-usage-reads", "2");
  await completeRead();
  await expect(bar.getByText("$4.00", { exact: true })).toBeVisible();
});

test("The top bar shows unknown quota usage when the quota request fails", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: {
          result: {
            enabled: true,
            mode: "floating",
            hoverExpand: false,
            modules: { quota: true },
          },
        },
      });
    } else if (op === "usage_cycles_get") {
      await route.fulfill({
        json: {
          result: [
            {
              id: "claude",
              type: "monthly",
              appType: "claude",
              quotaMetric: "cost",
              quotaLimit: 10,
            },
          ],
        },
      });
    } else if (op === "tray_dashboard" && args.appType === "claude") {
      await route.fulfill({
        status: 500,
        json: { error: "Quota unavailable" },
      });
    } else {
      await route.fallback();
    }
  });
  await page.goto("/?surface=top-bar");
  const quota = page.locator(".tb-pill .tb-quota-inline");
  await expect(quota).toHaveAttribute("title", "额度数据暂不可用");
  await expect(quota).toContainText("额度不可用");
  await page.getByRole("button", { name: "展开详情" }).click();
  await expect(page.locator(".tb-quota-box")).toContainText("额度数据暂不可用");
  await expect(page.getByText("节奏正常")).toHaveCount(0);
});

test("The top bar restores the last saved range when a shortcut save fails", async ({
  page,
}) => {
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: { result: { enabled: true, mode: "floating", range: "today" } },
      });
    } else if (op === "top_bar_config_save") {
      if (args.range === "30d")
        await route.fulfill({ status: 500, json: { error: "Save failed" } });
      else await route.fulfill({ json: { result: args } });
    } else {
      await route.fallback();
    }
  });
  await page.goto("/?surface=top-bar");
  const range = page.getByTitle("点击切换时间范围");
  await expect(range).toHaveText("今日");
  await range.click();
  await expect(range).toHaveText("7天");
  await range.click();
  await expect(page.locator(".tb-pill").getByRole("status")).toHaveText(
    "设置保存失败",
  );
  await expect(range).toHaveText("7天");
});

test("The top bar shows total expense shares and counts paired peers", async ({
  page,
}) => {
  const perApp = { totalRequests: 5, realTotalTokens: 500 };
  const summary = {
    totalCost: "100",
    totalRequests: 25,
    realTotalTokens: 2500,
  };
  const expenses = [
    ["codex", "40"],
    ["claude", "20"],
    ["gemini", "15"],
    ["pi", "15"],
    ["agy", "10"],
  ];
  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    let result: unknown;
    if (op === "top_bar_config_get") {
      result = {
        enabled: true,
        mode: "floating",
        scope: "all",
        density: "full",
        hoverExpand: false,
      };
    } else if (op === "tray_dashboard") {
      result = {
        summary: { ...summary, totalCost: args.multiDevice ? "100" : "90" },
        byApp: expenses.map(([appType, totalCost]) => ({
          appType,
          summary: {
            ...perApp,
            totalCost: !args.multiDevice && appType === "agy" ? "0" : totalCost,
          },
        })),
        trends: [],
      };
    } else if (op === "lan_status") {
      result = {
        local: { deviceId: "local" },
        devices: [
          { deviceId: "peer", enabled: true, paired: true },
          { deviceId: "unpaired", enabled: true, paired: false },
          { deviceId: "disabled", enabled: false, paired: true },
          { deviceId: "local", enabled: true, paired: true },
        ],
      };
    } else {
      await route.fallback();
      return;
    }
    await route.fulfill({ json: { result } });
  });
  await page.goto("/?surface=top-bar");
  const bar = page.locator(".tb-pill");
  await expect(bar.locator(".tb-appbar")).toHaveAttribute(
    "title",
    /其他 \$10\.00/,
  );
  await expect(bar.locator(".tb-appbar > span").last()).toHaveAttribute(
    "style",
    /width:\s*10(?:\.0)?%/,
  );
  await expect(bar).toContainText("40%");
  await bar.getByRole("button", { name: "展开详情" }).click();
  await expect(
    page.getByText("全部设备 · 2 台", { exact: true }).first(),
  ).toBeVisible();
  await page
    .getByRole("tablist", { name: "构成维度" })
    .getByRole("tab")
    .last()
    .click();
  const other = page.locator(".tb-app-row").filter({ hasText: "其他" });
  await expect(other).toContainText("10%");
  await expect(other).toContainText("$10.00");
  // Each tool lists its requests and tokens; "其他" adds up the folded tools.
  const otherEntry = page.locator(".tb-app-entry").filter({ hasText: "其他" });
  await expect(otherEntry.locator(".tb-app-detail")).toHaveText(
    "5 次 · 500 tok",
  );
  await expect(page.locator(".tb-app-total")).toHaveText(
    "合计$100.00 · 25 次 · 2.5K tok",
  );
  await bar.getByRole("button", { name: "全部设备 · 2 台" }).first().click();
  await expect(other).toContainText("$0.00");
  await expect(otherEntry.locator(".tb-app-detail")).toHaveText(
    "5 次 · 500 tok",
  );
  await expect(page.locator(".tb-app-total")).toHaveText(
    "合计$90.00 · 25 次 · 2.5K tok",
  );
});

test("The top bar reports partial, failed, and successful refreshes", async ({
  page,
}) => {
  let attempt = 0;
  await page.route("**/__observatory/usage", async (route) => {
    const { op } = route.request().postDataJSON();
    if (op === "top_bar_config_get") {
      await route.fulfill({
        json: {
          result: { enabled: true, mode: "floating", hoverExpand: false },
        },
      });
    } else if (op === "sync") {
      attempt++;
      if (attempt === 2) {
        await route.fulfill({ status: 500, json: { error: "引擎不可用" } });
      } else {
        await route.fulfill({
          json: {
            result: {
              scan: { errors: [] },
              peers: attempt === 1 ? [{ error: "远端设备超时" }] : [],
            },
          },
        });
      }
    } else {
      await route.fallback();
    }
  });
  await page.goto("/?surface=top-bar");
  await page.getByRole("button", { name: "展开详情" }).click();
  const refresh = page.getByRole("button", { name: "刷新", exact: true });
  const result = page.locator(".tb-sync-status");
  await refresh.click();
  await expect(result).toHaveText("同步未全部完成（1 项失败）");
  await refresh.click();
  await expect(result).toHaveText("刷新失败 · 引擎不可用");
  await refresh.click();
  await expect(result).toHaveText("同步完成");
});

test("Multi-device separates sync and read-only devices, skips read-only on sync, and pairs via modal", async ({
  page,
}) => {
  let devices = [
    {
      deviceId: "peer-sync",
      deviceName: "工作室 Mac mini",
      host: "192.168.1.30",
      port: 17891,
      enabled: true,
      syncEnabled: true,
      paired: true,
      hasSnapshot: true,
      lastSyncAt: 1764700000,
      lastImported: 120,
    },
    {
      deviceId: "peer-ro",
      deviceName: "旧工作站归档",
      host: "192.168.1.40",
      port: 17891,
      enabled: true,
      syncEnabled: false,
      paired: false,
      hasSnapshot: true,
      lastSyncAt: 1764600000,
      lastImported: 450,
    },
  ];
  const modeCalls: Array<{ deviceId: string; mode: string }> = [];
  const connectCalls: Array<Record<string, unknown>> = [];
  const disconnectCalls: string[] = [];

  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "lan_status") {
      await route.fulfill({
        json: {
          result: {
            settings: {
              sharedAppTypes: ["claude", "codex"],
              enabled: true,
              port: 17891,
              deviceName: "主力 MacBook",
              autoSync: true,
              autoSyncIntervalSecs: 300,
            },
            local: {
              deviceId: "local-dev",
              deviceName: "主力 MacBook",
              appVersion: "0.1.39",
              platform: "macos",
              startedAt: 1764700000,
            },
            devices,
            localAddresses: ["192.168.1.24"],
            pairCodeActive: false,
            pairCodeExpiresAt: null,
          },
        },
      });
    } else if (op === "lan_incoming_list") {
      await route.fulfill({ json: { result: [] } });
    } else if (op === "usage_api_key_status") {
      await route.fulfill({ json: { result: { configured: false } } });
    } else if (op === "lan_discover") {
      await route.fulfill({ json: { result: [] } });
    } else if (op === "lan_device_mode") {
      modeCalls.push({ deviceId: args.deviceId, mode: args.mode });
      devices = devices.map((d) =>
        d.deviceId === args.deviceId
          ? {
              ...d,
              enabled: args.mode !== "disabled",
              syncEnabled: args.mode === "sync",
            }
          : d,
      );
      await route.fulfill({ json: { result: true } });
    } else if (op === "sync") {
      const skippedReadOnly = devices.filter(
        (d) => d.enabled && !d.syncEnabled,
      ).length;
      await route.fulfill({
        json: {
          result: {
            scan: { imported: 0, errors: [] },
            peers: devices
              .filter((d) => d.enabled && d.syncEnabled && d.paired)
              .map((d) => ({ deviceId: d.deviceId, imported: 3 })),
            skippedReadOnly,
          },
        },
      });
    } else if (op === "lan_connect") {
      connectCalls.push(args);
      await route.fulfill({
        json: {
          result: {
            syncPending: true,
            readOnlyAfterSync: Boolean(args.readOnlyAfterSync),
          },
        },
      });
    } else if (op === "lan_disconnect") {
      disconnectCalls.push(args.deviceId);
      devices = devices.filter((d) => d.deviceId !== args.deviceId);
      await route.fulfill({ json: { result: { remoteRevoked: true } } });
    } else {
      await route.fallback();
    }
  });

  // Overview shares the LAN query key. Install the mock before its initial read.
  await page.reload();
  await openPage(page, "多设备");
  // Local LAN IP is visible and sync/read-only groups are distinct.
  await expect(page.getByText("192.168.1.24:17891")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "同步全部 (1)" }),
  ).toBeVisible();

  const syncCard = page.locator('[data-device-id="peer-sync"]');
  const roCard = page.locator('[data-device-id="peer-ro"]');
  await expect(syncCard).toHaveAttribute("data-device-mode", "sync");
  await expect(roCard).toHaveAttribute("data-device-mode", "readonly");
  // Sync card has an inline sync action button; read-only card has none.
  await expect(
    syncCard.getByRole("button", { name: "同步", exact: true }),
  ).toHaveCount(1);
  await expect(
    roCard.getByRole("button", { name: "同步", exact: true }),
  ).toHaveCount(0);

  // Sync All reports skipped read-only devices.
  await page.getByRole("button", { name: "同步全部 (1)" }).click();
  await expect(page.getByRole("status")).toContainText("已跳过 1 台只读设备");

  // Switching the sync device to read-only updates mode and disables Sync All (0).
  await syncCard.getByRole("radio", { name: "只读" }).click();
  await expect(syncCard).toHaveAttribute("data-device-mode", "readonly");
  await expect(
    page.getByRole("button", { name: "同步全部 (0)" }),
  ).toBeDisabled();
  await expect
    .poll(() => modeCalls)
    .toContainEqual({
      deviceId: "peer-sync",
      mode: "readonly",
    });

  // Inline 2-step removal works without native confirm().
  await roCard.getByRole("button", { name: "移除 旧工作站归档" }).click();
  await roCard.getByRole("button", { name: "确认移除" }).click();
  await expect(roCard).toHaveCount(0);
  expect(disconnectCalls).toEqual(["peer-ro"]);

  // Unified Add Device modal supports manual IP + 6-box OTP + readOnlyAfterSync.
  await page.getByRole("button", { name: "添加设备" }).click();
  await page.getByRole("tab", { name: "手动输入 IP" }).click();
  await page.getByLabel("对方局域网地址").fill("http://192.168.1.88:17891/");
  await expect(page.getByText("已自动识别并清理 http:// 前缀")).toBeVisible();
  const firstOtp = page.getByLabel("对方的配对码 第 1 位");
  await firstOtp.fill("482915");
  await page
    .getByRole("checkbox", { name: /首次同步完成后自动设为只读/ })
    .check();
  await page.getByRole("button", { name: "确认连接" }).click();
  await expect
    .poll(() => connectCalls)
    .toEqual([
      {
        host: "192.168.1.88:17891",
        code: "482915",
        readOnlyAfterSync: true,
      },
    ]);
});

test("Insights Token Audit displays all four bloat multipliers, saves scan dirs, and shows hygiene rules", async ({
  page,
}) => {
  let savedDirs: string[] = ["~/code"];
  const savedDirCalls: Array<{ dir: string; add: boolean }> = [];

  await page.route("**/__observatory/usage", async (route) => {
    const { op, args } = route.request().postDataJSON();
    if (op === "token_audit_config_get") {
      await route.fulfill({ json: { result: { scanDirs: savedDirs } } });
    } else if (op === "token_audit") {
      await route.fulfill({
        json: {
          result: {
            days: args.days ?? 7,
            scannedAt: 1764770000,
            scanDurationMs: 42,
            filesScanned: 18,
            scanDirs: savedDirs,
            healthScore: 48,
            totalTokens: 1_240_000_000,
            totalTurns: 6_200,
            avgContextTokens: 200_000,
            cacheHitRate: 96.4,
            largeToolCalls: 42,
            largeToolBytes: 18_500_000,
            staticMarkdownBytes: 120_000,
            automationMemoryBytes: 64_000,
            tools: [
              {
                appType: "claude",
                sourceKind: "raw_logs",
                filesScanned: 10,
                totalTokens: 800_000_000,
                turns: 3_600,
                avgContextTokens: 222_222,
                cacheReadTokens: 760_000_000,
                cacheWriteTokens: 28_000_000,
                uncachedInputTokens: 6_000_000,
                outputTokens: 6_000_000,
                largeToolCalls: 28,
                largeToolBytes: 12_000_000,
              },
              {
                appType: "codex",
                sourceKind: "raw_logs",
                filesScanned: 8,
                totalTokens: 440_000_000,
                turns: 2_600,
                avgContextTokens: 169_230,
                cacheReadTokens: 420_000_000,
                cacheWriteTokens: 0,
                uncachedInputTokens: 14_000_000,
                outputTokens: 6_000_000,
                largeToolCalls: 14,
                largeToolBytes: 6_500_000,
              },
              {
                appType: "gemini",
                sourceKind: "database",
                filesScanned: 0,
                totalTokens: 100,
                turns: 1,
                avgContextTokens: 100,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                uncachedInputTokens: 90,
                outputTokens: 10,
                largeToolCalls: 0,
                largeToolBytes: 0,
              },
            ].filter((tool) => !args.appType || tool.appType === args.appType),
            topSessions: [
              {
                sessionId: "sess-immortal-1",
                appType: "claude",
                displayPath: "~/.claude/projects/demo/sess-immortal-1.jsonl",
                projectLabel: "demo-repo",
                ageDays: 18,
                fileBytes: 210_000_000,
                turns: 3_200,
                totalTokens: 760_000_000,
                avgContextTokens: 237_500,
                cacheReadTokens: 730_000_000,
                cacheWriteTokens: 20_000_000,
                uncachedInputTokens: 5_000_000,
                outputTokens: 5_000_000,
                largeToolCalls: 25,
                largeToolBytes: 11_200_000,
                immortal: true,
                models: [
                  {
                    model: "claude-opus-4-6",
                    turns: 3_200,
                    tokens: 760_000_000,
                  },
                ],
              },
            ],
            largeTools: [
              {
                appType: "claude",
                toolName: "Bash",
                calls: 28,
                bytes: 12_000_000,
                estimatedTokens: 3_000_000,
                avgBytes: 428_571,
              },
            ],
            markdownFiles: [
              {
                path: "~/code/demo/BOARD.md",
                fileName: "BOARD.md",
                bytes: 120_000,
                lines: 2400,
                maxLineBytes: 80_000,
                estimatedTokens: 30_000,
                severity: "critical",
              },
            ],
            automations: [
              {
                source: "codex",
                name: "nightly-pr-triage",
                status: "active",
                bytes: 64_000,
                estimatedTokens: 16_000,
                path: "~/.codex/automations/nightly-pr-triage/memory.md",
                severity: "critical",
              },
            ],
            checks: [
              {
                id: "context_per_turn",
                status: "critical",
                metricValue: "200.0k / 轮",
                summary: "建议拆分为短会话",
              },
              {
                id: "markdown_size",
                status: "critical",
                metricValue: "1 个超 50 KB",
                summary: "禁止整文件读取",
              },
              {
                id: "automation_memory",
                status: "critical",
                metricValue: "1 个超 50 KB",
                summary: "建议滚动归档",
              },
              {
                id: "large_tool_outputs",
                status: "warning",
                metricValue: "42 次 · 18.5 MB",
                summary: "建议截断大输出",
              },
            ],
          },
        },
      });
    } else if (op === "token_audit_config_update") {
      savedDirs = args.add
        ? [...savedDirs, args.dir]
        : savedDirs.filter((dir) => dir !== args.dir);
      savedDirCalls.push(args);
      await route.fulfill({ json: { result: { scanDirs: savedDirs } } });
    } else {
      await route.fallback();
    }
  });

  await openPage(page, "洞察");
  await page.getByRole("tab", { name: "Token 审计" }).click();

  await expect(page.getByText("高膨胀风险")).toBeVisible();
  await expect(page.getByText("不朽会话 · 18天")).toBeVisible();

  const filters = page.getByRole("group", { name: "按工具筛选" });
  const toolRows = page.locator(".ta-tool-split-row");
  await expect(filters.getByRole("button")).toHaveCount(4);
  for (const name of ["Claude Code", "Codex", /Gemini/i]) {
    const tool = filters.getByRole("button", { name });
    await tool.press("Space");
    await expect(toolRows).toHaveCount(1);
    await expect(toolRows.first()).toContainText(name);
    await expect(tool).toHaveAttribute("aria-pressed", "true");
    await expect(filters.getByRole("button")).toHaveCount(4);
  }
  await filters.getByRole("button", { name: "全部工具" }).click();
  await expect(toolRows).toHaveCount(3);

  // Open session inspection modal.
  await page.getByText("demo-repo · sess-immorta").click();
  await expect(page.getByText("瘦身预估与操作建议")).toBeVisible();
  await page.getByRole("button", { name: "关闭" }).click();

  // Switch across Large Tools, Markdown, and Automations tabs.
  await page.getByRole("tab", { name: /工具大输出/ }).click();
  await expect(page.getByText("Bash", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /常驻 Markdown/ }).click();
  await expect(page.getByText("~/code/demo/BOARD.md")).toBeVisible();
  await expect(page.getByText("异常单行 80.0 KB")).toBeVisible();
  await page.getByRole("tab", { name: /自动化 \/ 项目记忆/ }).click();
  await expect(
    page.getByText("nightly-pr-triage", { exact: true }),
  ).toBeVisible();

  // Add a custom scan directory.
  await page.getByRole("button", { name: "添加目录" }).click();
  await page.getByLabel("新增扫描目录").fill("~/work");
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await expect
    .poll(() => savedDirCalls)
    .toEqual([{ dir: "~/work", add: true }]);
  await expect(
    page.getByRole("button", { name: "移除目录 ~/code" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移除目录 ~/work" }),
  ).toBeVisible();

  // Open CONTEXT-HYGIENE.md rules modal and switch language.
  await page.getByRole("button", { name: "瘦身规则模板" }).click();
  const rules = page.getByRole("dialog", { name: /上下文卫生规则/ });
  const preview = rules.getByRole("region", { name: "Markdown 预览" });
  await expect(
    preview.getByRole("heading", { name: /上下文卫生与按需读取/ }),
  ).toBeVisible();
  await expect(preview.getByRole("listitem")).toHaveCount(7);
  await expect(preview.locator("strong").first()).toHaveText(
    /禁止整文件读取大型任务板/,
  );
  await expect(preview.locator("code").first()).toHaveText(
    "rg -n '<ID>' <file>",
  );
  await rules.getByRole("tab", { name: "English 原版" }).click();
  await expect(
    preview.getByRole("heading", {
      name: "Context Hygiene & On-Demand Reading",
    }),
  ).toBeVisible();
  await expect(preview.getByRole("listitem")).toHaveCount(7);
  await expect(
    preview.locator("strong").getByText("No immortal threads."),
  ).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await rules.getByRole("button", { name: "复制到剪贴板" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("5. **No immortal threads.**");
});
