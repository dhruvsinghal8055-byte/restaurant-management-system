export const KDS_STATIONS = [
  "all",
  "main",
  "grill",
  "fry",
  "salad",
  "bar",
  "dessert",
  "pastry",
  "expedite",
] as const;

export type KdsStationFilter = (typeof KDS_STATIONS)[number] | string;

export const KDS_STATION_LABELS: Record<string, string> = {
  all: "All Stations",
  main: "Main Kitchen",
  grill: "Grill",
  fry: "Fry",
  salad: "Salad & Cold",
  bar: "Bar / Drinks",
  dessert: "Dessert",
  pastry: "Pastry",
  expedite: "Expedite",
};

export const ORDER_PRIORITIES = ["normal", "high", "rush"] as const;
export type OrderPriority = (typeof ORDER_PRIORITIES)[number];

export const ORDER_PRIORITY_WEIGHTS: Record<OrderPriority, number> = {
  rush: 3,
  high: 2,
  normal: 1,
};

export const ITEM_PREP_STATUSES = [
  "held",
  "pending",
  "preparing",
  "ready",
  "served",
  "cancelled",
] as const;
export type ItemPrepStatus = (typeof ITEM_PREP_STATUSES)[number];

export const KDS_COURSES = ["starter", "main", "dessert", "beverage"] as const;
export type KdsCourse = (typeof KDS_COURSES)[number];

export const KDS_COURSE_LABELS: Record<KdsCourse, string> = {
  starter: "Starters",
  main: "Mains",
  dessert: "Desserts",
  beverage: "Beverages",
};

export function normalizeCourse(course?: string | null): KdsCourse {
  const value = (course || "").trim().toLowerCase();
  if (value === "starter" || value === "starters" || value === "appetizer" || value === "appetizers") {
    return "starter";
  }
  if (value === "dessert" || value === "desserts" || value === "sweet" || value === "sweets") {
    return "dessert";
  }
  if (value === "beverage" || value === "beverages" || value === "drink" || value === "drinks" || value === "bar") {
    return "beverage";
  }
  return "main";
}

export function inferItemCourse(input: {
  course?: string | null;
  categoryName?: string | null;
  tags?: string[] | null;
  notes?: string | null;
}): KdsCourse {
  if (input.course) return normalizeCourse(input.course);
  const tagMatch = (input.tags || []).find((t) =>
    ["starter", "starters", "appetizer", "dessert", "desserts", "beverage", "drink", "main"].includes(
      t.trim().toLowerCase()
    )
  );
  if (tagMatch) return normalizeCourse(tagMatch);

  const cat = (input.categoryName || "").toLowerCase();
  if (/(starter|appetizer|soup|salad|small plate|entree)/i.test(cat)) return "starter";
  if (/(dessert|sweet|pastry|cake|ice cream)/i.test(cat)) return "dessert";
  if (/(drink|beverage|coffee|tea|cocktail|bar|juice|soda)/i.test(cat)) return "beverage";
  return "main";
}

export const DEFAULT_KDS_TARGET_PREP_MINUTES = 15;
export const KDS_WARNING_AGE_MINUTES = 10;
export const KDS_DELAYED_AGE_MINUTES = 20;

export function normalizeKitchenStation(station?: string | null): string {
  const trimmed = (station || "").trim().toLowerCase();
  if (!trimmed) return "main";
  return trimmed.replace(/[^a-z0-9_-]/g, "_");
}

export function getKitchenStationLabel(station?: string | null): string {
  const normalized = normalizeKitchenStation(station);
  if (KDS_STATION_LABELS[normalized]) {
    return KDS_STATION_LABELS[normalized];
  }
  return normalized
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function normalizeOrderPriority(priority?: string | null): OrderPriority {
  const normalized = (priority || "").trim().toLowerCase();
  if (normalized === "rush") return "rush";
  if (normalized === "high") return "high";
  return "normal";
}

export function getNextOrderPriority(priority?: string | null): OrderPriority {
  const current = normalizeOrderPriority(priority);
  if (current === "normal") return "high";
  if (current === "high") return "rush";
  return "normal";
}

export type KdsTimerState = "on_track" | "warning" | "delayed" | "completed";

export interface KdsTicketMetricInput {
  createdAt: string | Date;
  priority?: string | null;
  status?: string | null;
  items?: Array<{
    preparationTime?: number | null;
    status?: string | null;
    kitchenStation?: string | null;
  }>;
}

export interface KdsTicketPrepMetrics {
  ageMinutes: number;
  targetPrepMinutes: number;
  isWarning: boolean;
  isDelayed: boolean;
  overdueMinutes: number;
  timerState: KdsTimerState;
  progressPercent: number;
  priority: OrderPriority;
  priorityWeight: number;
}

export function computeTicketPrepMetrics(
  order: KdsTicketMetricInput,
  now: Date = new Date()
): KdsTicketPrepMetrics {
  const createdTime =
    order.createdAt instanceof Date
      ? order.createdAt.getTime()
      : new Date(order.createdAt).getTime();
  const ageMinutes = Number.isFinite(createdTime)
    ? Math.max(0, Math.floor((now.getTime() - createdTime) / 60000))
    : 0;

  const prepTimes = (order.items || [])
    .map((item) => Number(item.preparationTime))
    .filter((mins) => Number.isFinite(mins) && mins > 0);
  const targetPrepMinutes =
    prepTimes.length > 0 ? Math.max(...prepTimes) : DEFAULT_KDS_TARGET_PREP_MINUTES;

  const priority = normalizeOrderPriority(order.priority);
  const priorityWeight = ORDER_PRIORITY_WEIGHTS[priority];

  const isActiveKitchenTicket = !["ready", "served", "completed", "cancelled"].includes(
    order.status || ""
  );
  const delayThreshold = Math.max(KDS_DELAYED_AGE_MINUTES, targetPrepMinutes);
  const warningThreshold = Math.min(
    KDS_WARNING_AGE_MINUTES,
    Math.max(1, Math.floor(targetPrepMinutes * 0.75))
  );

  const isDelayed = isActiveKitchenTicket && ageMinutes >= delayThreshold;
  const isWarning = isActiveKitchenTicket && !isDelayed && ageMinutes >= warningThreshold;
  const overdueMinutes = isDelayed ? Math.max(0, ageMinutes - delayThreshold) : 0;
  const timerState: KdsTimerState = !isActiveKitchenTicket
    ? "completed"
    : isDelayed
      ? "delayed"
      : isWarning
        ? "warning"
        : "on_track";
  const progressPercent = Math.min(
    100,
    Math.max(0, Math.round((ageMinutes / Math.max(1, delayThreshold)) * 100))
  );

  return {
    ageMinutes,
    targetPrepMinutes,
    isWarning,
    isDelayed,
    overdueMinutes,
    timerState,
    progressPercent,
    priority,
    priorityWeight,
  };
}

export interface KdsStationSummary {
  totalStationItems: number;
  readyStationItems: number;
  pendingStationItems: number;
  allStationItemsReady: boolean;
}

export function getStationTicketSummary(
  items: Array<{ status?: string | null; kitchenStation?: string | null }>,
  station: string
): KdsStationSummary {
  const normalized = (station || "all").trim().toLowerCase();
  const scoped =
    !normalized || normalized === "all"
      ? items
      : items.filter((item) => normalizeKitchenStation(item.kitchenStation) === normalized);
  const active = scoped.filter((item) => item.status !== "cancelled" && item.status !== "held");
  const ready = active.filter((item) => item.status === "ready" || item.status === "served");
  const pending = Math.max(0, active.length - ready.length);
  return {
    totalStationItems: active.length,
    readyStationItems: ready.length,
    pendingStationItems: pending,
    allStationItemsReady: active.length > 0 && pending === 0,
  };
}

export function sortKdsTickets<T extends KdsTicketMetricInput>(orders: T[]): T[] {
  return [...orders].sort((a, b) => {
    const aWeight = ORDER_PRIORITY_WEIGHTS[normalizeOrderPriority(a.priority)];
    const bWeight = ORDER_PRIORITY_WEIGHTS[normalizeOrderPriority(b.priority)];
    if (bWeight !== aWeight) {
      return bWeight - aWeight;
    }
    const aTime = new Date(a.createdAt).getTime();
    const bTime = new Date(b.createdAt).getTime();
    return aTime - bTime;
  });
}

export function filterKdsTicketsByStation<
  T extends { items?: Array<{ kitchenStation?: string | null }> }
>(orders: T[], station: string): T[] {
  const normalizedStation = (station || "all").trim().toLowerCase();
  if (!normalizedStation || normalizedStation === "all") {
    return orders;
  }
  return orders.filter((order) =>
    (order.items || []).some(
      (item) => normalizeKitchenStation(item.kitchenStation) === normalizedStation
    )
  );
}

export interface KdsMetricItemRecord {
  status?: string | null;
  quantity: number;
  kitchenStation?: string | null;
  createdAt: string | Date;
  sentToKitchenAt?: string | Date | null;
  preparedAt?: string | Date | null;
  servedAt?: string | Date | null;
}

export interface KdsMetricOrderRecord {
  status?: string | null;
  createdAt: string | Date;
  completedAt?: string | Date | null;
}

export interface KdsPerformanceMetrics {
  windowHours: number;
  avgPrepMinutes: number;
  avgHandoffMinutes: number;
  itemsPreparedCount: number;
  itemsServedCount: number;
  completedTicketsCount: number;
  activeTicketsCount: number;
  throughputPerHour: number;
  stationBreakdown: Array<{
    station: string;
    itemsPrepared: number;
    avgPrepMinutes: number;
  }>;
}

export function computeKdsPerformanceMetrics(
  ordersList: KdsMetricOrderRecord[],
  itemsList: KdsMetricItemRecord[],
  windowHours: number = 24
): KdsPerformanceMetrics {
  const safeHours = Math.max(1, windowHours);
  let prepSumMins = 0;
  let prepCount = 0;
  let handoffSumMins = 0;
  let handoffCount = 0;
  let itemsPreparedCount = 0;
  let itemsServedCount = 0;

  const stationMap = new Map<string, { prepSumMins: number; prepCount: number; itemsPrepared: number }>();

  for (const item of itemsList) {
    if (item.status === "cancelled") continue;
    const qty = Math.max(1, Number(item.quantity || 1));
    const station = normalizeKitchenStation(item.kitchenStation);

    if (item.preparedAt) {
      itemsPreparedCount += qty;
      const startMs = new Date(item.sentToKitchenAt || item.createdAt).getTime();
      const prepMs = new Date(item.preparedAt).getTime();
      if (Number.isFinite(startMs) && Number.isFinite(prepMs) && prepMs >= startMs) {
        const mins = (prepMs - startMs) / 60000;
        prepSumMins += mins;
        prepCount += 1;
        const entry = stationMap.get(station) || { prepSumMins: 0, prepCount: 0, itemsPrepared: 0 };
        entry.prepSumMins += mins;
        entry.prepCount += 1;
        entry.itemsPrepared += qty;
        stationMap.set(station, entry);
      }
    }

    if (item.servedAt) {
      itemsServedCount += qty;
      if (item.preparedAt) {
        const prepMs = new Date(item.preparedAt).getTime();
        const servedMs = new Date(item.servedAt).getTime();
        if (Number.isFinite(prepMs) && Number.isFinite(servedMs) && servedMs >= prepMs) {
          handoffSumMins += (servedMs - prepMs) / 60000;
          handoffCount += 1;
        }
      }
    }
  }

  const completedTicketsCount = ordersList.filter((o) =>
    ["served", "completed"].includes(o.status || "")
  ).length;
  const activeTicketsCount = ordersList.filter((o) =>
    ["confirmed", "preparing", "ready"].includes(o.status || "")
  ).length;

  const avgPrepMinutes = prepCount > 0 ? Math.round((prepSumMins / prepCount) * 10) / 10 : 0;
  const avgHandoffMinutes = handoffCount > 0 ? Math.round((handoffSumMins / handoffCount) * 10) / 10 : 0;
  const throughputPerHour = Math.round((itemsPreparedCount / safeHours) * 10) / 10;

  const stationBreakdown = Array.from(stationMap.entries())
    .map(([station, stats]) => ({
      station,
      itemsPrepared: stats.itemsPrepared,
      avgPrepMinutes:
        stats.prepCount > 0 ? Math.round((stats.prepSumMins / stats.prepCount) * 10) / 10 : 0,
    }))
    .sort((a, b) => b.itemsPrepared - a.itemsPrepared);

  return {
    windowHours: safeHours,
    avgPrepMinutes,
    avgHandoffMinutes,
    itemsPreparedCount,
    itemsServedCount,
    completedTicketsCount,
    activeTicketsCount,
    throughputPerHour,
    stationBreakdown,
  };
}
