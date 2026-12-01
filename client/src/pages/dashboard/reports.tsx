import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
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
  PieChart,
  ArrowUpRight,
} from "lucide-react";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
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

export default function ReportsPage() {
  const { user, accessToken } = useAuth();
  const restaurantId = user?.restaurantId;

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

  const currencyCode = report?.restaurant?.currency || "INR";

  const fmt = (amount: string | number) => {
    return formatCurrency(amount, { currency: currencyCode });
  };

  return (
    <div className="space-y-6">
      {/* Header and Controls */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight" data-testid="text-reports-title">
            Revenue & Reports
          </h1>
          <p className="text-sm text-muted-foreground">
            Financial reconciliation and sales performance for {report?.restaurant?.name || "your restaurant"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => refetch()}
            disabled={isFetching}
            data-testid="button-refresh-reports"
          >
            <RefreshCw className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Date Filters */}
      <Card>
        <CardContent className="pt-6">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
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

      {/* Summary Cards */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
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
                <CardTitle className="text-sm font-medium">Revenue Today</CardTitle>
                <DollarSign className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold" data-testid="text-revenue-today">
                  {fmt(report?.summary.revenueToday || "0.00")}
                </div>
                <p className="text-xs text-muted-foreground">Orders placed today</p>
              </CardContent>
            </Card>

            <Card data-testid="card-revenue-week">
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">Revenue This Week</CardTitle>
                <Calendar className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold" data-testid="text-revenue-week">
                  {fmt(report?.summary.revenueThisWeek || "0.00")}
                </div>
                <p className="text-xs text-muted-foreground">Rolling 7-day orders</p>
              </CardContent>
            </Card>

            <Card data-testid="card-revenue-month">
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">Revenue This Month</CardTitle>
                <TrendingUp className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold" data-testid="text-revenue-month">
                  {fmt(report?.summary.revenueThisMonth || "0.00")}
                </div>
                <p className="text-xs text-muted-foreground">Current calendar month</p>
              </CardContent>
            </Card>

            <Card data-testid="card-collected-payments">
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">Collected Payments</CardTitle>
                <CreditCard className="h-4 w-4 text-primary" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold text-primary" data-testid="text-collected-payments">
                  {fmt(report?.summary.periodCollectedRevenue || "0.00")}
                </div>
                <p className="text-xs text-muted-foreground">Net settled in period</p>
              </CardContent>
            </Card>

            <Card data-testid="card-average-order">
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium">Avg Order Value</CardTitle>
                <Receipt className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold" data-testid="text-avg-order-value">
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
                Comparison of net collected payments vs order value over time ({report?.restaurant?.timezone || "UTC"})
              </CardDescription>
            </div>
            {report?.summary && (
              <div className="flex items-center gap-4 text-xs text-muted-foreground">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                  <span>Collected: {fmt(report.summary.periodCollectedRevenue)}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-blue-500" />
                  <span>Gross Orders: {fmt(report.summary.periodGrossOrderValue)}</span>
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
        {/* Order Lifecycle Reconciliation */}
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
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                    <span className="text-sm">Completed Orders</span>
                  </div>
                  <div className="text-right">
                    <span className="text-sm font-semibold">{report?.summary.periodCompletedOrders ?? 0}</span>
                    <span className="text-xs text-muted-foreground ml-2">
                      ({fmt(report?.summary.periodCompletedOrderValue || "0.00")})
                    </span>
                  </div>
                </div>

                <div className="flex items-center justify-between border-b pb-2">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 text-yellow-500" />
                    <span className="text-sm">Pending / Active Orders</span>
                  </div>
                  <span className="text-sm font-semibold">{report?.summary.periodPendingOrders ?? 0}</span>
                </div>

                <div className="flex items-center justify-between border-b pb-2">
                  <div className="flex items-center gap-2">
                    <XCircle className="h-4 w-4 text-destructive" />
                    <span className="text-sm">Cancelled Orders</span>
                  </div>
                  <span className="text-sm font-semibold">{report?.summary.periodCancelledOrders ?? 0}</span>
                </div>

                <div className="flex items-center justify-between border-b pb-2">
                  <div className="flex items-center gap-2">
                    <RotateCcw className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm">Refunds Issued</span>
                  </div>
                  <span className="text-sm font-semibold text-destructive">
                    {fmt(report?.summary.periodRefundedAmount || "0.00")}
                  </span>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertCircle className="h-4 w-4 text-amber-500" />
                    <span className="text-sm">Unpaid Order Balance</span>
                  </div>
                  <span className="text-sm font-bold text-amber-600 dark:text-amber-400">
                    {fmt(report?.summary.periodUnpaidAmount || "0.00")}
                  </span>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Payment Methods Breakdown */}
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
                    className="flex items-center justify-between rounded-md border p-3 hover:bg-muted/50 transition-colors"
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10">
                        <CreditCard className="h-4 w-4 text-primary" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-medium">{pm.label}</p>
                          {pm.method === "manual_card" && (
                            <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400 border border-amber-500/20">
                              Unverified External
                            </span>
                          )}
                          {pm.method === "card" && (
                            <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                              Gateway Verified
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">{pm.transactionCount} transactions</p>
                      </div>
                    </div>
                    <div className="text-right">
                      <span className="text-sm font-semibold">{fmt(pm.collectedAmount)}</span>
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
    </div>
  );
}
