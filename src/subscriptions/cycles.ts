export type WeeklyRule = {
  startDay: number;
  startTime: string;
  endDay: number;
  endTime: string;
};
function parseWallTime(time: string): [number, number, number] {
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(time)) throw new Error("周期时间无效");
  const [hour, minute, second = 0] = time.split(":").map(Number);
  if (
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59
  )
    throw new Error("周期时间无效");
  return [hour, minute, second];
}

function resolveWallDateTime(
  noonDate: Date,
  hour: number,
  minute: number,
  second: number,
): Date | null {
  const result = new Date(
    noonDate.getFullYear(),
    noonDate.getMonth(),
    noonDate.getDate(),
    12,
    0,
    0,
    0,
  );
  const expected = result.getDate();
  result.setHours(hour, minute, second, 0);
  if (
    result.getDate() !== expected ||
    result.getHours() !== hour ||
    result.getMinutes() !== minute ||
    result.getSeconds() !== second
  )
    return null;
  return result;
}

function shiftCalendarDate(noonDate: Date, days: number): Date {
  return new Date(
    noonDate.getFullYear(),
    noonDate.getMonth(),
    noonDate.getDate() + days,
    12,
    0,
    0,
    0,
  );
}

export function weeklyCycle(rule: WeeklyRule, now = new Date(), offset = 0) {
  if (
    !Number.isInteger(rule.startDay) ||
    rule.startDay < 0 ||
    rule.startDay > 6 ||
    !Number.isInteger(rule.endDay) ||
    rule.endDay < 0 ||
    rule.endDay > 6 ||
    !Number.isInteger(offset)
  )
    throw new Error("周期时间无效");
  const [sh, sm, ss] = parseWallTime(rule.startTime);
  const [eh, em, es] = parseWallTime(rule.endTime);

  // Shift calendar dates before resolving local wall-clock time so a DST gap
  // in the current week does not break historical or future cycle offsets.
  const back = (now.getDay() - rule.startDay + 7) % 7;
  let baseDay = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - back,
    12,
    0,
    0,
    0,
  );
  if (back === 0) {
    const resolvedToday = resolveWallDateTime(baseDay, sh, sm, ss);
    const startSec = sh * 3600 + sm * 60 + ss;
    const nowSec =
      now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const notStartedYet = resolvedToday
      ? resolvedToday.getTime() > now.getTime()
      : startSec > nowSec;
    if (notStartedYet) {
      baseDay = shiftCalendarDate(baseDay, -7);
    }
  }
  const startDayDate = offset
    ? shiftCalendarDate(baseDay, offset * 7)
    : baseDay;
  const start = resolveWallDateTime(startDayDate, sh, sm, ss);
  if (!start) throw new Error("该周期时间在本机时区不存在，请调整设置");

  const span = (rule.endDay - rule.startDay + 7) % 7;
  let endDayDate = shiftCalendarDate(startDayDate, span);
  const startSec = sh * 3600 + sm * 60 + ss;
  const endSec = eh * 3600 + em * 60 + es;
  if (span === 0 && endSec <= startSec) {
    endDayDate = shiftCalendarDate(endDayDate, 7);
  }
  let end = resolveWallDateTime(endDayDate, eh, em, es);
  if (!end) throw new Error("该周期时间在本机时区不存在，请调整设置");
  if (end <= start) {
    endDayDate = shiftCalendarDate(endDayDate, 7);
    end = resolveWallDateTime(endDayDate, eh, em, es);
    if (!end) throw new Error("该周期时间在本机时区不存在，请调整设置");
  }
  return { start, end };
}
export function localDate(value = new Date()) {
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, "0"),
    String(value.getDate()).padStart(2, "0"),
  ].join("-");
}
/** Calendar dates touched by a left-closed, right-open interval. */
export function coveringLocalDates(start: Date, endExclusive: Date) {
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(endExclusive.getTime()) ||
    endExclusive <= start
  )
    throw new Error("查询时间范围无效");
  return {
    startDate: localDate(start),
    endDate: localDate(new Date(endExclusive.getTime() - 1)),
  };
}
export function activeSubscription(
  item: { enabled: boolean; startDate: string; endDate: string },
  now = new Date(),
) {
  const today = localDate(now);
  return item.enabled && item.startDate <= today && today < item.endDate;
}

/** Validity period of a subscription. `endDate` excludes that day, so midnight of the end date is the expiry moment. */
export type SubscriptionWindow = { startDate: string; endDate: string };

/** Midnight of the given day in the local timezone. Returns null for an invalid date string. */
function startOfDay(date: string): Date | null {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!matched) return null;
  const value = new Date(
    Number(matched[1]),
    Number(matched[2]) - 1,
    Number(matched[3]),
    0,
    0,
    0,
    0,
  );
  return Number.isNaN(value.getTime()) ? null : value;
}

/**
 * Clamp a cycle to the subscription validity period.
 *
 * The start takes the later of "subscription start" and "cycle start", the end
 * takes the earlier of "cycle end" and "subscription expiry" — that is, their
 * intersection. When the subscription starts or expires mid-cycle, only the
 * covered portion is counted.
 */
export function clampCycleToWindow(
  cycle: { start: Date; end: Date },
  window: SubscriptionWindow,
): { start: Date; end: Date } {
  const start = startOfDay(window.startDate);
  const end = startOfDay(window.endDate);
  if (!start || !end || end.getTime() <= start.getTime()) return cycle;
  return {
    start: new Date(Math.max(cycle.start.getTime(), start.getTime())),
    end: new Date(Math.min(cycle.end.getTime(), end.getTime())),
  };
}

/** Whether a cycle intersects the validity period. A cycle without intersection covers no subscription quota. */
export function cycleOverlapsWindow(
  cycle: { start: Date; end: Date },
  window: SubscriptionWindow,
): boolean {
  const start = startOfDay(window.startDate);
  const end = startOfDay(window.endDate);
  if (!start || !end || end.getTime() <= start.getTime()) return true;
  return (
    cycle.end.getTime() > start.getTime() &&
    cycle.start.getTime() < end.getTime()
  );
}

/**
 * Navigable range of cycle offsets.
 *
 * Every cycle that intersects the validity period is navigable: the usage
 * inside the intersection is covered by this subscription. Cycles that lie
 * entirely before the start date or entirely after the expiry have no
 * intersection, so navigation stops there.
 *
 * The returned `[min, max]` are offsets relative to the current cycle: the
 * larger the offset, the later the cycle. No restriction is applied when the
 * validity period is invalid.
 */
export function cycleOffsetRange(
  rule: WeeklyRule,
  window: SubscriptionWindow,
  now = new Date(),
): { min: number; max: number } {
  const start = startOfDay(window.startDate);
  const end = startOfDay(window.endDate);
  if (!start || !end || end.getTime() <= start.getTime())
    return { min: 0, max: 0 };
  const cycleAt = (offset: number) => {
    try {
      return weeklyCycle(rule, now, offset);
    } catch {
      // DST makes this cycle uncomputable: it must not count as overlapping
      // the validity period.
      return null;
    }
  };

  const startMs = start.getTime();
  const endMs = end.getTime();
  const weekMs = 7 * 86_400_000;
  // Bracket the window directly so expired subscriptions allow negative `max`
  // and future subscriptions allow positive `min` instead of pinning to 0.
  const lowBound = Math.max(
    -400,
    Math.floor((startMs - now.getTime()) / weekMs) - 3,
  );
  const highBound = Math.min(
    400,
    Math.ceil((endMs - now.getTime()) / weekMs) + 3,
  );
  let min: number | null = null;
  let max: number | null = null;
  for (let offset = lowBound; offset <= highBound; offset++) {
    const cycle = cycleAt(offset);
    if (!cycle) continue;
    if (cycle.end.getTime() > startMs && cycle.start.getTime() < endMs) {
      if (min === null) min = offset;
      max = offset;
    }
  }
  if (min === null || max === null) return { min: 0, max: 0 };
  return { min, max };
}

/** Current billing interval anchored to the subscription start date. */
export function currentBillingPeriod(
  item: {
    enabled: boolean;
    startDate: string;
    endDate: string;
    billing: string;
    customIntervalDays?: number | null;
  },
  now = new Date(),
): { start: Date; end: Date } | null {
  const start = startOfDay(item.startDate);
  const end = startOfDay(item.endDate);
  if (
    !start ||
    !end ||
    end <= start ||
    localDate(start) !== item.startDate ||
    localDate(end) !== item.endDate
  )
    return null;
  if (now < start) return null;
  // For expired subscriptions use the final instant of the validity window.
  const effectiveNow = new Date(Math.min(now.getTime(), end.getTime() - 1));
  const anchorYear = start.getFullYear(),
    anchorMonth = start.getMonth(),
    anchorDay = start.getDate();
  const boundary = (index: number): Date => {
    if (item.billing === "期") {
      const days = item.customIntervalDays;
      if (!days || !Number.isInteger(days) || days < 1 || days > 366)
        throw new Error("自定义账期无效");
      return new Date(anchorYear, anchorMonth, anchorDay + index * days);
    }
    if (item.billing !== "月" && item.billing !== "年")
      throw new Error("账期设置无效");
    const month = anchorMonth + index * (item.billing === "年" ? 12 : 1);
    const lastDay = new Date(anchorYear, month + 1, 0).getDate();
    return new Date(anchorYear, month, Math.min(anchorDay, lastDay));
  };
  let index = 0;
  while (boundary(index + 1) <= effectiveNow) {
    if (++index > 12000) throw new Error("账期超出可查询范围");
  }
  return {
    start: boundary(index),
    end: new Date(Math.min(boundary(index + 1).getTime(), end.getTime())),
  };
}

/** Exact weekly quota windows intersecting the elapsed part of a billing period. */
export function billingQuotaWindows(
  rule: WeeklyRule,
  billing: { start: Date; end: Date },
  now = new Date(),
) {
  const end = new Date(
    Math.min(billing.end.getTime(), Math.floor(now.getTime() / 1000) * 1000),
  );
  if (end <= billing.start) return [];
  const windows: {
    cycleStart: Date;
    cycleEnd: Date;
    start: Date;
    end: Date;
  }[] = [];
  // Use the last instant of the interval as anchor so a historical boundary
  // does not include the following quota cycle.
  const anchor = new Date(end.getTime() - 1);
  for (let offset = 0; offset >= -54; offset--) {
    const cycle = weeklyCycle(rule, anchor, offset);
    if (cycle.end <= billing.start) break;
    const start = new Date(
      Math.max(cycle.start.getTime(), billing.start.getTime()),
    );
    const clippedEnd = new Date(Math.min(cycle.end.getTime(), end.getTime()));
    if (start < clippedEnd)
      windows.push({
        cycleStart: cycle.start,
        cycleEnd: cycle.end,
        start,
        end: clippedEnd,
      });
    if (offset === -54) throw new Error("账期内的额度周期过多");
  }
  return windows.reverse();
}

/** Whole local dates whose midnight lies in [start, end), for day-attribution fallback. */
export function quotaWholeDates(
  start: Date,
  end: Date,
): { startDate: string; endDate: string } | null {
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    end <= start
  )
    throw new Error("查询时间范围无效");
  const ceil = (value: Date) => {
    const day = new Date(value);
    day.setHours(0, 0, 0, 0);
    if (day < value) day.setDate(day.getDate() + 1);
    return day;
  };
  const first = ceil(start),
    endExclusive = ceil(end);
  return first < endExclusive
    ? {
        startDate: localDate(first),
        endDate: localDate(new Date(endExclusive.getTime() - 1)),
      }
    : null;
}
