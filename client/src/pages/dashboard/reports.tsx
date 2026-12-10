import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, getCurrencySymbol } from "@shared/currency";
import {
  DollarSign,
  TrendingUp,
  Receipt,
  CreditCard,
  Calendar,
  CheckCircle2,
  Clock,
  XCircle,
  RotateCcw,
  RefreshCw,
  AlertCircle,
  QrCode,
  Monitor,
  UtensilsCrossed,
  Package,
} from "lucide-react";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from "recharts";

type PeriodType = "today" | "7days" | "30days" | "custom";

interface RevenueReportData {
  restaurant: {
    id: string;
    name: string;
    currency: string;
    timezone: string;
  };
  period: {
    key: string;
    startDate: string;
    endDate: string;
  };
  summary: {
    revenueToday: string;
    revenueThisWeek: string;
    revenueThisMonth: string;
    periodCollectedRevenue: string;
    periodGrossOrderValue: string;
    periodCompletedOrderValue: string;
    periodTotalOrders: number;
    periodCompletedOrders: number;
    periodAverageOrderValue: string;
    periodPendingOrders: number;
    periodCancelledOrders: number;
    periodUnpaidAmount: string;
    periodRefundedAmount: string;
  };
  paymentMethods: Array<{
    method: string;
    label: string;
    collectedAmount: string;
    transactionCount: number;
  }>;
  trend: Array<{
    date: string;
    label: string;
    collectedRevenue: number;
    orderTotal: number;
    orderCount: number;
  }>;
}

interface OrderRecord {
  id: string;
  source: string;
  orderType: string;
  status: string;
  total: string;
  createdAt: string;
}

interface CategoryRecord {
  id: string;
  name: string;
}

interface MenuItemRecord {
  id: string;
  categoryId: string;
  name: string;
  price: string;
  isAvailable: boolean;
}

function parseUTCDate(dateString: string): Date {
  if (!dateString) return new Date();
  let s = dateString.trim();
  if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
    s = s.replace(" ", "T") + "Z";
  }
  return new Date(s);
}

export default function ReportsPage() {
  const { user, accessToken } = useAuth();
  const restaurantId = user?.restaurantId;

  const [activeTab, setActiveTab] = useState<"revenue" | "channels" | "menu">("revenue");
  const [period, setPeriod] = useState<PeriodType>("today");
  const [customStart, setCustomStart] = useState<string>("");
  const [customEnd, setCustomEnd] = useState<string>("");

  const queryParams = new URLSearchParams();
  queryParams.set("period", period);
  if (period === "custom") {
    if (customStart) queryParams.set("startDate", customStart);
    if (customEnd) queryParams.set("endDate", customEnd);
  }

  const { data: report, isLoading, isError, error, refetch, isFetching } = useQuery<RevenueReportData>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "revenue", period, customStart, customEnd],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reports/revenue?${queryParams.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || `Failed to load revenue report (${res.status})`);
      }
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 30000,
  });

  // Real orders for Channels & Peak Hours tab
  const { data: channelOrders = [], isLoading: loadingChannels } = useQuery<OrderRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "orders-for-channels"],
    queryFn: async () => {
      const [compRes, liveRes] = await Promise.all([
        fetch(`/api/restaurants/${restaurantId}/orders?status=completed`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }),
        fetch(`/api/restaurants/${restaurantId}/orders/live`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }),
      ]);
      const comp = compRes.ok ? await compRes.json() : { orders: [] };
      const live = liveRes.ok ? await liveRes.json() : { orders: [] };
      const map = new Map<string, OrderRecord>();
      for (const o of [...(comp.orders || []), ...(live.orders || [])]) {
        if (o?.id) map.set(o.id, o);
      }
      return Array.from(map.values());
    },
    enabled: !!accessToken && !!restaurantId && activeTab === "channels",
  });

  // Real categories & menu items for Menu & Category Performance tab
  const { data: categories = [], isLoading: loadingCategories } = useQuery<CategoryRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "categories"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/categories`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      return res.ok ? res.json() : [];
    },
    enabled: !!accessToken && !!restaurantId && activeTab === "menu",
  });

  const { data: menuItems = [], isLoading: loadingMenuItems } = useQuery<MenuItemRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "menu-items"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/menu-items`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      return res.ok ? res.json() : [];
    },
    enabled: !!accessToken && !!restaurantId && activeTab === "menu",
  });

  const currencyCode = report?.restaurant?.currency || user?.currency || "INR";
  const timezone = report?.restaurant?.timezone || "Asia/Kolkata";

  const fmt = (amount: string | number) => {
    return formatCurrency(amount, { currency: currencyCode });
  };

  // Compute channel, order-type, and hourly distribution from real orders in the active period
  const channelAnalytics = useMemo(() => {
    const startMs = report?.period?.startDate ? new Date(report.period.startDate).getTime() : 0;
    const endMs = report?.period?.endDate ? new Date(report.period.endDate).getTime() + 86400000 : Infinity;

    const filtered = channelOrders.filter((o) => {
      const ts = parseUTCDate(o.createdAt).getTime();
      return ts >= startMs && ts <= endMs;
    });

    const sourceMap = new Map<string, { count: number; total: number }>();
    const typeMap = new Map<string, { count: number; total: number }>();
    const hourBuckets = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      label: `${h.toString().padStart(2, "0")}:00`,
      orders: 0,
      revenue: 0,
    }));

    const hourFormatter = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hour12: false,
      timeZone: timezone,
    });

    for (const o of filtered) {
      const totalNum = parseFloat(o.total || "0") || 0;
      const src = (o.source || "pos").toLowerCase();
      const sEntry = sourceMap.get(src) || { count: 0, total: 0 };
      sEntry.count += 1;
      sEntry.total += totalNum;
      sourceMap.set(src, sEntry);

      const typ = (o.orderType || "dine_in").toLowerCase();
      const tEntry = typeMap.get(typ) || { count: 0, total: 0 };
      tEntry.count += 1;
      tEntry.total += totalNum;
      typeMap.set(typ, tEntry);

      try {
        const hourStr = hourFormatter.format(parseUTCDate(o.createdAt));
        const h = parseInt(hourStr, 10) % 24;
        if (!isNaN(h) && hourBuckets[h]) {
          hourBuckets[h].orders += 1;
          hourBuckets[h].revenue += totalNum;
        }
      } catch {
        // fallback if timezone string is invalid
      }
    }

    return {
      totalCount: filtered.length,
      sources: Array.from(sourceMap.entries()).map(([source, data]) => ({ source, ...data })),
      types: Array.from(typeMap.entries()).map(([type, data]) => ({ type, ...data })),
      hourly: hourBuckets.filter((b) => b.orders > 0 || (b.hour >= 8 && b.hour <= 23)),
    };
  }, [channelOrders, report?.period?.startDate, report?.period?.endDate, timezone]);

  const categoryBreakdown = useMemo(() => {
    return categories.map((cat) => {
      const items = menuItems.filter((i) => i.categoryId === cat.id);
      const available = items.filter((i) => i.isAvailable).length;
      const avgPrice =
        items.length > 0
          ? items.reduce((sum, i) => sum + parseFloat(i.price || "0"), 0) / items.length
          : 0;
      return {
        id: cat.id,
        name: cat.name,
        totalItems: items.length,
        availableItems: available,
        unavailableItems: items.length - available,
        avgPrice,
      };
    });
  }, [categories, menuItems]);

  const inventoryEnabled = user?.features?.["inventory_management"] === true;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Operations" }, { label: "Reports" }]}
        title={<span data-testid="text-reports-title">Revenue & Reports</span>}
        description={`Financial reconciliation and operational analytics (${timezone})`}
        actions={
          <>
            {inventoryEnabled && (
              <Link href="/dashboard/inventory">
                <Button variant="outline" size="sm">
                  <Package className="h-4 w-4" />
                  Inventory Valuation & CSV
                </Button>
              </Link>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => refetch()}
              disabled={isFetching}
              data-testid="button-refresh-reports"
            >
              <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </>
        }
      />

      {/* Date Filters */}
      <Card>
        <CardContent className="pt-5 pb-5">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={period === "today" ? "default" : "outline"}
                size="sm"
                onClick={() => setPeriod("today")}
                data-testid="filter-period-today"
              >
                Today
              </Button>
              <Button
                variant={period === "7days" ? "default" : "outline"}
                size="sm"
                onClick={() => setPeriod("7days")}
                data-testid="filter-period-7days"
              >
                Last 7 Days
              </Button>
              <Button
                variant={period === "30days" ? "default" : "outline"}
                size="sm"
                onClick={() => setPeriod("30days")}
                data-testid="filter-period-30days"
              >
                Last 30 Days
              </Button>
              <Button
                variant={period === "custom" ? "default" : "outline"}
                size="sm"
                onClick={() => setPeriod("custom")}
                data-testid="filter-period-custom"
              >
                Custom Range
              </Button>
            </div>

            {period === "custom" && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">From:</span>
                  <Input
                    type="date"
                    value={customStart}
                    onChange={(e) => setCustomStart(e.target.value)}
                    className="h-8 text-xs w-36"
                    data-testid="input-custom-start"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">To:</span>
                  <Input
                    type="date"
                    value={customEnd}
                    onChange={(e) => setCustomEnd(e.target.value)}
                    className="h-8 text-xs w-36"
                    data-testid="input-custom-end"
                  />
                </div>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Error State */}
      {isError && (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardContent className="flex items-center gap-3 pt-6">
            <AlertCircle className="h-5 w-5 text-destructive shrink-0" />
            <div className="flex-1">
              <p className="text-sm font-medium text-destructive">Failed to load reports</p>
              <p className="text-xs text-muted-foreground">{error instanceof Error ? error.message : "Unknown error"}</p>
            </div>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Report Sections */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as "revenue" | "channels" | "menu")}>
        <TabsList className="w-full justify-start overflow-x-auto h-auto p-1 flex-nowrap">
          <TabsTrigger value="revenue" data-testid="tab-reports-revenue">
            Revenue & Reconciliation
          </TabsTrigger>
          <TabsTrigger value="channels" data-testid="tab-reports-channels">
            Channels & Peak Hours
          </TabsTrigger>
          <TabsTrigger value="menu" data-testid="tab-reports-menu">
            Category & Menu Mix
          </TabsTrigger>
          <TabsTrigger value="zreport" data-testid="tab-reports-zreport">
            Z-Report & Shift Close
          </TabsTrigger>
          <TabsTrigger value="cogs" data-testid="tab-reports-cogs">
            COGS & Margins
          </TabsTrigger>
          <TabsTrigger value="audit" data-testid="tab-reports-audit">
            Staff & Audit
          </TabsTrigger>
        </TabsList>

        {/* ── Tab 1: Revenue & Reconciliation ─────────────────────────────── */}
        <TabsContent value="revenue" className="mt-4 space-y-6">
          {/* Summary Cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {isLoading ? (
              [1, 2, 3, 4, 5].map((i) => (
                <Card key={i}>
                  <CardHeader className="pb-2">
                    <Skeleton className="h-4 w-20" />
                  </CardHeader>
                  <CardContent>
                    <Skeleton className="h-8 w-28 mb-1" />
                    <Skeleton className="h-3 w-36" />
                  </CardContent>
                </Card>
              ))
            ) : (
              <>
                <Card data-testid="card-revenue-today">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">Revenue Today</CardTitle>
                    <DollarSign className="h-4 w-4 text-muted-foreground" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold tabular-nums" data-testid="text-revenue-today">
                      {fmt(report?.summary.revenueToday || "0.00")}
                    </div>
                    <p className="text-xs text-muted-foreground">Orders placed today</p>
                  </CardContent>
                </Card>

                <Card data-testid="card-revenue-week">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">Revenue This Week</CardTitle>
                    <Calendar className="h-4 w-4 text-muted-foreground" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold tabular-nums" data-testid="text-revenue-week">
                      {fmt(report?.summary.revenueThisWeek || "0.00")}
                    </div>
                    <p className="text-xs text-muted-foreground">Rolling 7-day orders</p>
                  </CardContent>
                </Card>

                <Card data-testid="card-revenue-month">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">Revenue This Month</CardTitle>
                    <TrendingUp className="h-4 w-4 text-muted-foreground" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold tabular-nums" data-testid="text-revenue-month">
                      {fmt(report?.summary.revenueThisMonth || "0.00")}
                    </div>
                    <p className="text-xs text-muted-foreground">Current calendar month</p>
                  </CardContent>
                </Card>

                <Card data-testid="card-collected-payments">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">Collected Payments</CardTitle>
                    <CreditCard className="h-4 w-4 text-primary" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold tabular-nums text-primary" data-testid="text-collected-payments">
                      {fmt(report?.summary.periodCollectedRevenue || "0.00")}
                    </div>
                    <p className="text-xs text-muted-foreground">Net settled in period</p>
                  </CardContent>
                </Card>

                <Card data-testid="card-average-order">
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">Avg Order Value</CardTitle>
                    <Receipt className="h-4 w-4 text-muted-foreground" />
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold tabular-nums" data-testid="text-avg-order-value">
                      {fmt(report?.summary.periodAverageOrderValue || "0.00")}
                    </div>
                    <p className="text-xs text-muted-foreground">Completed orders ({report?.summary.periodCompletedOrders || 0})</p>
                  </CardContent>
                </Card>
              </>
            )}
          </div>

          {/* Revenue Trend Chart */}
          <Card data-testid="card-revenue-chart">
            <CardHeader>
              <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle>Revenue & Sales Trend</CardTitle>
                  <CardDescription>
                    Comparison of net collected payments vs order value over time ({timezone})
                  </CardDescription>
                </div>
                {report?.summary && (
                  <div className="flex items-center gap-4 text-xs text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                      <span className="tabular-nums">Collected: {fmt(report.summary.periodCollectedRevenue)}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-blue-500" />
                      <span className="tabular-nums">Gross Orders: {fmt(report.summary.periodGrossOrderValue)}</span>
                    </div>
                  </div>
                )}
              </div>
            </CardHeader>
            <CardContent>
              {isLoading ? (
                <Skeleton className="h-72 w-full" />
              ) : report?.trend && report.trend.length > 0 ? (
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={report.trend} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="colorCollected" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#10b981" stopOpacity={0.4} />
                          <stop offset="95%" stopColor="#10b981" stopOpacity={0.0} />
                        </linearGradient>
                        <linearGradient id="colorOrders" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="#3b82f6" stopOpacity={0.0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                      <XAxis dataKey="label" tickLine={false} tick={{ fontSize: 12 }} />
                      <YAxis
                        tickLine={false}
                        tick={{ fontSize: 12 }}
                        tickFormatter={(v) => `${getCurrencySymbol(currencyCode)}${v}`}
                      />
                      <Tooltip
                        formatter={(value: any, name: string) => [
                          fmt(value || 0),
                          name === "collectedRevenue" ? "Collected Payments" : "Gross Orders",
                        ]}
                        labelFormatter={(label) => `Date: ${label}`}
                        contentStyle={{ backgroundColor: "rgba(20, 20, 25, 0.95)", borderRadius: "8px", border: "1px solid rgba(255,255,255,0.1)" }}
                      />
                      <Legend
                        formatter={(val) => (val === "collectedRevenue" ? "Collected Payments" : "Gross Order Total")}
                      />
                      <Area
                        type="monotone"
                        dataKey="collectedRevenue"
                        stroke="#10b981"
                        strokeWidth={2}
                        fillOpacity={1}
                        fill="url(#colorCollected)"
                      />
                      <Area
                        type="monotone"
                        dataKey="orderTotal"
                        stroke="#3b82f6"
                        strokeWidth={2}
                        fillOpacity={1}
                        fill="url(#colorOrders)"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="flex h-72 items-center justify-center text-sm text-muted-foreground">
                  No sales activity recorded in this period.
                </div>
              )}
            </CardContent>
          </Card>

          {/* Breakdown Section: Order Summary & Payment Methods */}
          <div className="grid gap-6 md:grid-cols-2">
            <Card data-testid="card-order-reconciliation">
              <CardHeader>
                <CardTitle>Order & Balance Reconciliation</CardTitle>
                <CardDescription>Breakdown of order statuses and outstanding balances</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {isLoading ? (
                  <div className="space-y-3">
                    {[1, 2, 3, 4].map((i) => (
                      <Skeleton key={i} className="h-10 w-full" />
                    ))}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between border-b pb-2">
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 text-status-success" />
                        <span className="text-sm">Completed Orders</span>
                      </div>
                      <div className="text-right tabular-nums">
                        <span className="text-sm font-semibold">{report?.summary.periodCompletedOrders ?? 0}</span>
                        <span className="text-xs text-muted-foreground ml-2">
                          ({fmt(report?.summary.periodCompletedOrderValue || "0.00")})
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between border-b pb-2">
                      <div className="flex items-center gap-2">
                        <Clock className="h-4 w-4 text-status-warning" />
                        <span className="text-sm">Pending / Active Orders</span>
                      </div>
                      <span className="text-sm font-semibold tabular-nums">{report?.summary.periodPendingOrders ?? 0}</span>
                    </div>

                    <div className="flex items-center justify-between border-b pb-2">
                      <div className="flex items-center gap-2">
                        <XCircle className="h-4 w-4 text-destructive" />
                        <span className="text-sm">Cancelled Orders</span>
                      </div>
                      <span className="text-sm font-semibold tabular-nums">{report?.summary.periodCancelledOrders ?? 0}</span>
                    </div>

                    <div className="flex items-center justify-between border-b pb-2">
                      <div className="flex items-center gap-2">
                        <RotateCcw className="h-4 w-4 text-muted-foreground" />
                        <span className="text-sm">Refunds Issued</span>
                      </div>
                      <span className="text-sm font-semibold tabular-nums text-destructive">
                        {fmt(report?.summary.periodRefundedAmount || "0.00")}
                      </span>
                    </div>

                    <div className="flex items-center justify-between pt-1">
                      <div className="flex items-center gap-2 font-medium">
                        <AlertCircle className="h-4 w-4 text-status-warning" />
                        <span className="text-sm">Unpaid Order Balance</span>
                      </div>
                      <span className="text-sm font-bold tabular-nums text-status-warning">
                        {fmt(report?.summary.periodUnpaidAmount || "0.00")}
                      </span>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card data-testid="card-payment-breakdown">
              <CardHeader>
                <CardTitle>Settled Payment Methods</CardTitle>
                <CardDescription>Collected amounts grouped by payment channel</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <div className="space-y-3">
                    {[1, 2, 3].map((i) => (
                      <Skeleton key={i} className="h-10 w-full" />
                    ))}
                  </div>
                ) : report?.paymentMethods && report.paymentMethods.length > 0 ? (
                  <div className="space-y-3">
                    {report.paymentMethods.map((pm) => (
                      <div
                        key={pm.method}
                        className="flex items-center justify-between rounded-xl border p-3 hover:bg-muted/40 transition-colors"
                      >
                        <div className="flex items-center gap-3">
                          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10">
                            <CreditCard className="h-4 w-4 text-primary" />
                          </div>
                          <div>
                            <div className="flex items-center gap-2">
                              <p className="text-sm font-medium">{pm.label}</p>
                              {pm.method === "manual_card" && (
                                <span className="inline-flex items-center rounded-full bg-status-warning-subtle px-2 py-0.5 text-[10px] font-medium text-status-warning">
                                  Unverified External
                                </span>
                              )}
                              {pm.method === "card" && (
                                <span className="inline-flex items-center rounded-full bg-status-success-subtle px-2 py-0.5 text-[10px] font-medium text-status-success">
                                  Gateway Verified
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">{pm.transactionCount} transactions</p>
                          </div>
                        </div>
                        <div className="text-right">
                          <span className="text-sm font-semibold tabular-nums">{fmt(pm.collectedAmount)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex h-36 items-center justify-center text-sm text-muted-foreground">
                    No processed payments found for this period.
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ── Tab 2: Channels & Peak Hours ─────────────────────────────────── */}
        <TabsContent value="channels" className="mt-4 space-y-6">
          <div className="grid gap-6 md:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Order Source Mix</CardTitle>
                <CardDescription>POS vs QR ordering volume for selected period</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {loadingChannels ? (
                  <Skeleton className="h-28 w-full" />
                ) : channelAnalytics.sources.length > 0 ? (
                  channelAnalytics.sources.map((s) => (
                    <div key={s.source} className="flex items-center justify-between rounded-xl border p-3">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                          {s.source === "qr" ? <QrCode className="h-4 w-4" /> : <Monitor className="h-4 w-4" />}
                        </div>
                        <div>
                          <p className="text-sm font-semibold uppercase">{s.source}</p>
                          <p className="text-xs text-muted-foreground">{s.count} orders</p>
                        </div>
                      </div>
                      <span className="font-bold text-sm tabular-nums">{fmt(s.total)}</span>
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-muted-foreground text-center py-6">No order data in this period.</p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Order Type Breakdown</CardTitle>
                <CardDescription>Dine-In, Takeaway & Delivery distribution</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {loadingChannels ? (
                  <Skeleton className="h-28 w-full" />
                ) : channelAnalytics.types.length > 0 ? (
                  channelAnalytics.types.map((t) => (
                    <div key={t.type} className="flex items-center justify-between rounded-xl border p-3">
                      <div>
                        <p className="text-sm font-semibold capitalize">{t.type.replace("_", "-")}</p>
                        <p className="text-xs text-muted-foreground">{t.count} orders</p>
                      </div>
                      <span className="font-bold text-sm tabular-nums">{fmt(t.total)}</span>
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-muted-foreground text-center py-6">No order data in this period.</p>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Peak Hours Distribution ({timezone})</CardTitle>
              <CardDescription>Order volume by hour of day</CardDescription>
            </CardHeader>
            <CardContent>
              {loadingChannels ? (
                <Skeleton className="h-64 w-full" />
              ) : channelAnalytics.totalCount > 0 ? (
                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={channelAnalytics.hourly}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                      <XAxis dataKey="label" tickLine={false} tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tickLine={false} tick={{ fontSize: 12 }} />
                      <Tooltip
                        formatter={(val: any, name: string) => [
                          name === "revenue" ? fmt(val) : val,
                          name === "revenue" ? "Revenue" : "Orders",
                        ]}
                        contentStyle={{ backgroundColor: "rgba(20, 20, 25, 0.95)", borderRadius: "8px", border: "1px solid rgba(255,255,255,0.1)" }}
                      />
                      <Bar dataKey="orders" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
                  No orders recorded in this period.
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Tab 3: Category & Menu Mix ───────────────────────────────────── */}
        <TabsContent value="menu" className="mt-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0">
              <div>
                <CardTitle>Menu Catalog by Category</CardTitle>
                <CardDescription>Active items, availability, and average price per category</CardDescription>
              </div>
              <Link href="/dashboard/menu">
                <Button variant="outline" size="sm">
                  <UtensilsCrossed className="h-4 w-4" />
                  Open Menu Manager
                </Button>
              </Link>
            </CardHeader>
            <CardContent>
              {loadingCategories || loadingMenuItems ? (
                <Skeleton className="h-48 w-full" />
              ) : categoryBreakdown.length > 0 ? (
                <div className="rounded-xl border overflow-hidden">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Category</TableHead>
                        <TableHead className="text-right">Total Items</TableHead>
                        <TableHead className="text-right">Available</TableHead>
                        <TableHead className="text-right">Unavailable</TableHead>
                        <TableHead className="text-right">Avg Price</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {categoryBreakdown.map((row) => (
                        <TableRow key={row.id}>
                          <TableCell className="font-medium">{row.name}</TableCell>
                          <TableCell className="text-right tabular-nums">{row.totalItems}</TableCell>
                          <TableCell className="text-right tabular-nums text-status-success font-medium">
                            {row.availableItems}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-muted-foreground">
                            {row.unavailableItems}
                          </TableCell>
                          <TableCell className="text-right tabular-nums font-semibold">
                            {fmt(row.avgPrice)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-8">No menu categories found.</p>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="zreport" className="mt-4 space-y-6">
          <ZReportShiftClosePanel restaurantId={restaurantId} accessToken={accessToken} />
        </TabsContent>

        <TabsContent value="cogs" className="mt-4 space-y-6">
          <CogsMarginPanel restaurantId={restaurantId} accessToken={accessToken} />
        </TabsContent>

        <TabsContent value="audit" className="mt-4 space-y-6">
          <OperationsAuditPanel restaurantId={restaurantId} accessToken={accessToken} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

async function downloadReportCsv(params: {
  restaurantId: string;
  accessToken: string;
  type: "z-report" | "shift-closes" | "tax-discounts" | "cogs-margin";
  query?: Record<string, string>;
}) {
  const qs = new URLSearchParams({ type: params.type, ...(params.query || {}) });
  const res = await fetch(
    `/api/restaurants/${params.restaurantId}/reports/export.csv?${qs.toString()}`,
    {
      headers: { Authorization: `Bearer ${params.accessToken}` },
      credentials: "include",
    }
  );
  if (!res.ok) {
    throw new Error("Failed to export CSV");
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${params.type}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function ZReportShiftClosePanel({
  restaurantId,
  accessToken,
}: {
  restaurantId?: string | null;
  accessToken?: string | null;
}) {
  const { toast } = useToast();
  const [openingCash, setOpeningCash] = useState("0.00");
  const [countedCash, setCountedCash] = useState("");
  const [notes, setNotes] = useState("");

  const { data: zReport, isLoading } = useQuery<{
    restaurant: { id: string; name: string; currency: string };
    period: { startDate: string; endDate: string };
    summary: {
      totalOrders: number;
      cancelledOrders: number;
      grossSales: string;
      taxes: string;
      tips: string;
      discounts: string;
      refunds: string;
      netSales: string;
      totalCollected: string;
    };
    channels: Array<{ channel: string; ordersCount: number; grossSales: string; netSales: string }>;
    paymentMethods: Array<{ method: string; count: number; amount: string }>;
    cashDrawer: {
      openingCash: string;
      cashCollected: string;
      cashRefunds: string;
      expectedCash: string;
      countedCash: string | null;
      variance: string | null;
    };
  }>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "z-report", openingCash, countedCash],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (openingCash.trim()) qs.set("openingCash", openingCash.trim());
      if (countedCash.trim()) qs.set("countedCash", countedCash.trim());
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reports/z-report?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load Z-report");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: historyData } = useQuery<{
    shiftCloses: Array<{
      id: string;
      createdAt: string;
      metadata: {
        openingCash: string;
        expectedCash: string;
        countedCash: string;
        variance: string;
        currency: string;
        notes?: string | null;
      };
      closedByFirstName?: string | null;
      closedByLastName?: string | null;
      closedByEmail?: string | null;
    }>;
  }>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "shift-closes"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reports/shift-closes`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load shift close history");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const closeShiftMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reports/shift-close`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          openingCash: openingCash.trim() || "0.00",
          countedCash: countedCash.trim(),
          notes: notes.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to close shift");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "reports", "shift-closes"],
      });
      setNotes("");
      toast({ title: "Shift close recorded" });
    },
    onError: (err: Error) => {
      toast({ title: "Shift close failed", description: err.message, variant: "destructive" });
    },
  });

  const curr = zReport?.restaurant?.currency || "USD";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2 justify-end">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            restaurantId &&
            accessToken &&
            downloadReportCsv({ restaurantId, accessToken, type: "z-report" }).catch(() =>
              toast({ title: "CSV export failed", variant: "destructive" })
            )
          }
          data-testid="button-export-zreport-csv"
        >
          Export Z-Report CSV
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            restaurantId &&
            accessToken &&
            downloadReportCsv({ restaurantId, accessToken, type: "tax-discounts" }).catch(() =>
              toast({ title: "CSV export failed", variant: "destructive" })
            )
          }
          data-testid="button-export-tax-csv"
        >
          Export Tax & Discounts CSV
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            restaurantId &&
            accessToken &&
            downloadReportCsv({ restaurantId, accessToken, type: "shift-closes" }).catch(() =>
              toast({ title: "CSV export failed", variant: "destructive" })
            )
          }
          data-testid="button-export-shift-closes-csv"
        >
          Export Shift Closes CSV
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Gross Sales</CardDescription>
            <CardTitle className="text-xl tabular-nums" data-testid="zreport-gross-sales">
              {isLoading ? "..." : formatCurrency(zReport?.summary.grossSales || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Taxes & Tips</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading
                ? "..."
                : `${formatCurrency(zReport?.summary.taxes || "0.00", { currency: curr })} / ${formatCurrency(zReport?.summary.tips || "0.00", { currency: curr })}`}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Discounts & Refunds</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading
                ? "..."
                : `${formatCurrency(zReport?.summary.discounts || "0.00", { currency: curr })} / ${formatCurrency(zReport?.summary.refunds || "0.00", { currency: curr })}`}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Net Sales</CardDescription>
            <CardTitle className="text-xl tabular-nums" data-testid="zreport-net-sales">
              {isLoading ? "..." : formatCurrency(zReport?.summary.netSales || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Channel & Payment Breakdown</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 text-sm">
            <div className="space-y-1.5">
              {(zReport?.channels || []).map((c) => (
                <div key={c.channel} className="flex justify-between border-b pb-1.5">
                  <span className="uppercase font-medium">
                    {c.channel} ({c.ordersCount} orders)
                  </span>
                  <span className="tabular-nums font-semibold">
                    {formatCurrency(c.netSales, { currency: curr })}
                  </span>
                </div>
              ))}
            </div>
            <div className="space-y-1.5 pt-2">
              <p className="text-xs font-semibold text-muted-foreground uppercase">Payment Methods</p>
              {(zReport?.paymentMethods || []).length === 0 ? (
                <p className="text-xs text-muted-foreground">No completed payments in period.</p>
              ) : (
                (zReport?.paymentMethods || []).map((pm) => (
                  <div key={pm.method} className="flex justify-between">
                    <span className="capitalize">
                      {pm.method} ({pm.count})
                    </span>
                    <span className="tabular-nums">
                      {formatCurrency(pm.amount, { currency: curr })}
                    </span>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Cash Drawer Reconciliation</CardTitle>
            <CardDescription>Record shift close with opening, expected, and counted cash.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label className="text-xs">Opening Cash</Label>
                <Input
                  value={openingCash}
                  onChange={(e) => setOpeningCash(e.target.value)}
                  data-testid="input-zreport-opening-cash"
                />
              </div>
              <div>
                <Label className="text-xs">Counted Cash *</Label>
                <Input
                  value={countedCash}
                  onChange={(e) => setCountedCash(e.target.value)}
                  placeholder="0.00"
                  data-testid="input-zreport-counted-cash"
                />
              </div>
            </div>
            <div className="rounded-lg border bg-muted/20 p-3 text-xs space-y-1">
              <div className="flex justify-between">
                <span>Cash Collected</span>
                <span className="tabular-nums">
                  {formatCurrency(zReport?.cashDrawer.cashCollected || "0.00", { currency: curr })}
                </span>
              </div>
              <div className="flex justify-between font-medium">
                <span>Expected Cash in Drawer</span>
                <span className="tabular-nums" data-testid="zreport-expected-cash">
                  {formatCurrency(zReport?.cashDrawer.expectedCash || "0.00", { currency: curr })}
                </span>
              </div>
              {zReport?.cashDrawer.variance !== null && zReport?.cashDrawer.variance !== undefined && (
                <div className="flex justify-between font-bold">
                  <span>Variance</span>
                  <span className="tabular-nums" data-testid="zreport-variance">
                    {formatCurrency(zReport.cashDrawer.variance, { currency: curr })}
                  </span>
                </div>
              )}
            </div>
            <div>
              <Label className="text-xs">Shift Notes</Label>
              <Input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional handover notes"
              />
            </div>
            <Button
              type="button"
              onClick={() => closeShiftMutation.mutate()}
              disabled={!countedCash.trim() || closeShiftMutation.isPending}
              data-testid="button-record-shift-close"
            >
              {closeShiftMutation.isPending ? "Recording..." : "Record Shift Close"}
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Shift Close Audit History</CardTitle>
        </CardHeader>
        <CardContent>
          {(historyData?.shiftCloses || []).length === 0 ? (
            <p className="text-xs text-muted-foreground">No shift closes recorded yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Closed At</TableHead>
                  <TableHead>Closed By</TableHead>
                  <TableHead className="text-right">Expected</TableHead>
                  <TableHead className="text-right">Counted</TableHead>
                  <TableHead className="text-right">Variance</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(historyData?.shiftCloses || []).map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell className="text-xs">
                      {new Date(entry.createdAt).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-xs">
                      {entry.closedByFirstName || entry.closedByEmail || "Staff"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">
                      {entry.metadata?.expectedCash}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">
                      {entry.metadata?.countedCash}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs font-medium">
                      {entry.metadata?.variance}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function CogsMarginPanel({
  restaurantId,
  accessToken,
}: {
  restaurantId?: string | null;
  accessToken?: string | null;
}) {
  const { toast } = useToast();
  const [channel, setChannel] = useState<string>("all");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");

  const { data, isLoading } = useQuery<{
    restaurant: { id: string; name: string; currency: string };
    summary: {
      totalUnits: number;
      totalSales: string;
      totalCogs: string;
      refunds: string;
      grossMargin: string;
      netMarginAfterRefunds: string;
      marginPercent: string;
    };
    items: Array<{
      menuItemId: string | null;
      name: string;
      categoryName: string;
      unitsSold: number;
      sales: string;
      unitCost: string;
      cogs: string;
      grossMargin: string;
      marginPercent: string;
    }>;
  }>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "cogs-margin", channel, startDate, endDate],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (channel !== "all") qs.set("channel", channel);
      if (startDate) qs.set("startDate", startDate);
      if (endDate) qs.set("endDate", endDate);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reports/cogs-margin?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load COGS report");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const curr = data?.restaurant?.currency || "USD";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label className="text-xs">Start Date</Label>
            <Input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div>
            <Label className="text-xs">End Date</Label>
            <Input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div className="flex gap-1">
            {(["all", "pos", "qr", "online"] as const).map((ch) => (
              <Button
                key={ch}
                type="button"
                size="sm"
                variant={channel === ch ? "default" : "outline"}
                className="h-8 text-xs uppercase"
                onClick={() => setChannel(ch)}
                data-testid={`button-cogs-channel-${ch}`}
              >
                {ch}
              </Button>
            ))}
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            restaurantId &&
            accessToken &&
            downloadReportCsv({
              restaurantId,
              accessToken,
              type: "cogs-margin",
              query: {
                ...(channel !== "all" ? { channel } : {}),
                ...(startDate ? { startDate } : {}),
                ...(endDate ? { endDate } : {}),
              },
            }).catch(() => toast({ title: "CSV export failed", variant: "destructive" }))
          }
          data-testid="button-export-cogs-csv"
        >
          Export COGS CSV
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Item Sales</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading ? "..." : formatCurrency(data?.summary.totalSales || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Total COGS</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading ? "..." : formatCurrency(data?.summary.totalCogs || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Gross Margin ({data?.summary.marginPercent || "0.00"}%)</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading ? "..." : formatCurrency(data?.summary.grossMargin || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Net Margin (After Refunds)</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading
                ? "..."
                : formatCurrency(data?.summary.netMarginAfterRefunds || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Itemized COGS & Gross Margin</CardTitle>
        </CardHeader>
        <CardContent>
          {(data?.items || []).length === 0 ? (
            <p className="text-xs text-muted-foreground">No item sales found in this period.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead className="text-right">Units</TableHead>
                  <TableHead className="text-right">Sales</TableHead>
                  <TableHead className="text-right">COGS</TableHead>
                  <TableHead className="text-right">Margin</TableHead>
                  <TableHead className="text-right">Margin %</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(data?.items || []).map((row, idx) => (
                  <TableRow key={row.menuItemId || `${row.name}-${idx}`}>
                    <TableCell className="text-xs font-medium">{row.name}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{row.categoryName}</TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{row.unitsSold}</TableCell>
                    <TableCell className="text-right tabular-nums text-xs">
                      {formatCurrency(row.sales, { currency: curr })}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">
                      {formatCurrency(row.cogs, { currency: curr })}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs font-medium">
                      {formatCurrency(row.grossMargin, { currency: curr })}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{row.marginPercent}%</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function OperationsAuditPanel({
  restaurantId,
  accessToken,
}: {
  restaurantId?: string | null;
  accessToken?: string | null;
}) {
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");

  const { data, isLoading } = useQuery<{
    restaurant: { id: string; name: string; currency: string };
    staffPerformance: Array<{
      serverId: string | null;
      staffName: string;
      ordersCount: number;
      sales: string;
      tips: string;
      averageTicket: string;
    }>;
    exceptions: {
      cancelledCount: number;
      cancelledTotal: string;
      refundsCount: number;
      refundsTotal: string;
      events: Array<{
        id: string;
        type: "cancellation" | "refund";
        reference: string;
        reason: string;
        status: string;
        amount: string;
        timestamp: string;
      }>;
    };
    wasteAdjustedFoodCost: {
      totalSales: string;
      theoreticalCogs: string;
      wasteCost: string;
      actualFoodCost: string;
      wasteAdjustedMargin: string;
      theoreticalFoodCostPercent: string;
      actualFoodCostPercent: string;
    };
  }>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "operations-audit", startDate, endDate],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (startDate) qs.set("startDate", startDate);
      if (endDate) qs.set("endDate", endDate);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reports/operations-audit?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load operations audit");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const curr = data?.restaurant?.currency || "USD";
  const food = data?.wasteAdjustedFoodCost;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label className="text-xs">Start Date</Label>
          <Input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="h-8 text-xs"
          />
        </div>
        <div>
          <Label className="text-xs">End Date</Label>
          <Input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="h-8 text-xs"
          />
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Theoretical COGS ({food?.theoreticalFoodCostPercent || "0.00"}%)</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading ? "..." : formatCurrency(food?.theoreticalCogs || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Inventory Waste Cost</CardDescription>
            <CardTitle className="text-xl tabular-nums" data-testid="audit-waste-cost">
              {isLoading ? "..." : formatCurrency(food?.wasteCost || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Waste-Adjusted Food Cost ({food?.actualFoodCostPercent || "0.00"}%)</CardDescription>
            <CardTitle className="text-xl tabular-nums" data-testid="audit-actual-food-cost">
              {isLoading ? "..." : formatCurrency(food?.actualFoodCost || "0.00", { currency: curr })}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Cancellations / Refunds</CardDescription>
            <CardTitle className="text-xl tabular-nums">
              {isLoading
                ? "..."
                : `${data?.exceptions.cancelledCount || 0} / ${data?.exceptions.refundsCount || 0}`}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Staff Performance (Sales & Tips)</CardTitle>
          </CardHeader>
          <CardContent>
            {(data?.staffPerformance || []).length === 0 ? (
              <p className="text-xs text-muted-foreground">No staff orders found in this period.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Staff</TableHead>
                    <TableHead className="text-right">Orders</TableHead>
                    <TableHead className="text-right">Sales</TableHead>
                    <TableHead className="text-right">Tips</TableHead>
                    <TableHead className="text-right">Avg Ticket</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(data?.staffPerformance || []).map((row, idx) => (
                    <TableRow key={row.serverId || `unassigned-${idx}`}>
                      <TableCell className="text-xs font-medium">{row.staffName}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs">{row.ordersCount}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs">
                        {formatCurrency(row.sales, { currency: curr })}
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-xs">
                        {formatCurrency(row.tips, { currency: curr })}
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-xs">
                        {formatCurrency(row.averageTicket, { currency: curr })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Voids, Cancellations & Refunds Audit</CardTitle>
          </CardHeader>
          <CardContent>
            {(data?.exceptions.events || []).length === 0 ? (
              <p className="text-xs text-muted-foreground">No cancellations or refunds in this period.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Type</TableHead>
                    <TableHead>Ref</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(data?.exceptions.events || []).slice(0, 25).map((ev) => (
                    <TableRow key={ev.id}>
                      <TableCell className="text-xs capitalize">{ev.type}</TableCell>
                      <TableCell className="text-xs font-mono">{ev.reference}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{ev.reason}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs font-medium">
                        {formatCurrency(ev.amount, { currency: curr })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
