export type ModelAvailabilityLevel =
  | "excellent"
  | "good"
  | "warning"
  | "critical"
  | "unknown";

export interface ModelHourlySuccessPoint {
  ts: number;
  successRate: number;
}

export interface PaperChatModelHealth {
  modelName: string;
  successRate: number;
  status: Exclude<ModelAvailabilityLevel, "unknown">;
  avgLatencyMs: number | null;
  avgTps: number | null;
  windowStart: number | null;
  windowEnd: number | null;
  hourlySeries: ModelHourlySuccessPoint[];
}

export interface RawPerfMetricsModelEntry {
  model_name?: unknown;
  success_rate?: unknown;
  avg_latency_ms?: unknown;
  avg_tps?: unknown;
  recent_success_series?: unknown;
}

export interface RawPerfMetricsSummaryData {
  window_start?: unknown;
  window_end?: unknown;
  models?: unknown;
}

export interface PerfMetricsSummaryResult {
  success: boolean;
  message?: string;
  data?: RawPerfMetricsSummaryData;
}

export function classifyModelAvailabilityStatus(
  successRate: number | undefined | null,
): ModelAvailabilityLevel {
  if (
    typeof successRate !== "number" ||
    !Number.isFinite(successRate) ||
    successRate < 0
  ) {
    return "unknown";
  }
  if (successRate >= 100) {
    return "excellent";
  }
  if (successRate >= 90) {
    return "good";
  }
  if (successRate >= 70) {
    return "warning";
  }
  return "critical";
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeHourlySeries(value: unknown): ModelHourlySuccessPoint[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const points: ModelHourlySuccessPoint[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const ts = toFiniteNumber(record.ts);
    const successRate = toFiniteNumber(record.success_rate);
    if (
      ts === null ||
      ts <= 0 ||
      successRate === null ||
      successRate < 0 ||
      successRate > 100
    ) {
      continue;
    }
    points.push({ ts, successRate });
  }
  return points.sort((a, b) => a.ts - b.ts);
}

export function parsePerfMetricsSummary(
  data: RawPerfMetricsSummaryData | undefined | null,
): Record<string, PaperChatModelHealth> {
  if (!data || !Array.isArray(data.models)) {
    return {};
  }

  const windowStart = toFiniteNumber(data.window_start);
  const windowEnd = toFiniteNumber(data.window_end);
  const healthMap: Record<string, PaperChatModelHealth> = {};

  for (const rawItem of data.models) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      continue;
    }
    const item = rawItem as RawPerfMetricsModelEntry;
    const modelName =
      typeof item.model_name === "string" ? item.model_name.trim() : "";
    const successRate = toFiniteNumber(item.success_rate);
    if (!modelName || successRate === null) {
      continue;
    }
    const status = classifyModelAvailabilityStatus(successRate);
    if (status === "unknown") {
      continue;
    }

    const avgLatencyMs = toFiniteNumber(item.avg_latency_ms);
    const avgTps = toFiniteNumber(item.avg_tps);

    healthMap[modelName] = {
      modelName,
      successRate: Math.min(100, Math.max(0, successRate)),
      status,
      avgLatencyMs:
        avgLatencyMs !== null && avgLatencyMs > 0 ? avgLatencyMs : null,
      avgTps: avgTps !== null && avgTps > 0 ? avgTps : null,
      windowStart,
      windowEnd,
      hourlySeries: normalizeHourlySeries(item.recent_success_series),
    };
  }

  return healthMap;
}

export interface HourlyHealthBarSlot {
  ts: number | null;
  status: ModelAvailabilityLevel;
  successRate: number | null;
}

const HOUR_SECONDS = 3600;
const HOURS_IN_DAY = 24;

/**
 * Aligns `hourlySeries` onto a fixed 24-slot hourly strip so the tooltip always
 * renders a consistent 24h bar with neutral gaps for idle hours.
 */
export function buildHourlyHealthBarSlots(
  health: Pick<
    PaperChatModelHealth,
    "windowStart" | "windowEnd" | "hourlySeries"
  >,
): HourlyHealthBarSlot[] {
  const bucketTotals = new Map<number, { sum: number; count: number }>();
  for (const point of health.hourlySeries) {
    const bucket = Math.floor(point.ts / HOUR_SECONDS) * HOUR_SECONDS;
    const prev = bucketTotals.get(bucket);
    if (prev) {
      prev.sum += point.successRate;
      prev.count += 1;
    } else {
      bucketTotals.set(bucket, { sum: point.successRate, count: 1 });
    }
  }
  const byBucket = new Map<number, number>();
  for (const [bucket, { sum, count }] of bucketTotals) {
    byBucket.set(bucket, sum / count);
  }

  let startBucket: number | null = null;
  if (health.windowEnd !== null && health.windowEnd > 0) {
    startBucket =
      Math.floor(health.windowEnd / HOUR_SECONDS) * HOUR_SECONDS -
      (HOURS_IN_DAY - 1) * HOUR_SECONDS;
  } else if (health.windowStart !== null && health.windowStart > 0) {
    startBucket = Math.floor(health.windowStart / HOUR_SECONDS) * HOUR_SECONDS;
  } else if (byBucket.size > 0) {
    const maxBucket = Math.max(...byBucket.keys());
    startBucket = maxBucket - (HOURS_IN_DAY - 1) * HOUR_SECONDS;
  }

  if (startBucket === null) {
    return Array.from({ length: HOURS_IN_DAY }, () => ({
      ts: null,
      status: "unknown" as const,
      successRate: null,
    }));
  }

  const slots: HourlyHealthBarSlot[] = [];
  for (let i = 0; i < HOURS_IN_DAY; i++) {
    const ts = startBucket + i * HOUR_SECONDS;
    const rate = byBucket.get(ts);
    slots.push({
      ts,
      status:
        rate !== undefined ? classifyModelAvailabilityStatus(rate) : "unknown",
      successRate: rate ?? null,
    });
  }
  return slots;
}

export function formatHealthLatency(
  avgLatencyMs: number | null,
): string | null {
  if (
    avgLatencyMs === null ||
    !Number.isFinite(avgLatencyMs) ||
    avgLatencyMs <= 0
  ) {
    return null;
  }
  return avgLatencyMs >= 1000
    ? `${(avgLatencyMs / 1000).toFixed(2)}s`
    : `${Math.round(avgLatencyMs)}ms`;
}

export function formatAvailabilityRate(successRate: number): string {
  return Number.isInteger(successRate)
    ? `${successRate}%`
    : `${successRate.toFixed(2).replace(/\.?0+$/, "")}%`;
}
