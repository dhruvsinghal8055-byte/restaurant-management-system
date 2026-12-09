import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { formatPrice } from "@/lib/currency";
import { hasPermission } from "@/components/protected-route";
import { Link } from "wouter";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ClipboardList,
  DollarSign,
  Users,
  TrendingUp,
  Monitor,
  UtensilsCrossed,
  Grid3X3,
  ChefHat,
  ArrowRight,
  CreditCard,
  AlertTriangle,
  Package,
  BarChart3,
  Receipt,
} from "lucide-react";

interface RecentOrder {
  id: string;
  orderNumber: string;
  displayNumber: number | null;
  status: string;
  total: string;
  source: string;
  orderType: string;
  customerName: string | null;
  createdAt: string;
}

interface DashboardStats {
  ordersToday: number;
  revenueToday: number;
  activeOrders: number;
  tablesOccupied: number;
  recentOrders: RecentOrder[];
}

interface TodayRevenueSummary {
  summary: {
    periodCollectedRevenue: string;
    periodAverageOrderValue: string;
    periodCompletedOrders: number;
  };
  paymentMethods: Array<{
    method: string;
    label: string;
    collectedAmount: string;
    transactionCount: number;
  }>;
}

interface InventorySummary {
  totalItems: number;
  lowStockCount: number;
  outOfStockCount: number;
  activeAlertsCount: number;
}

const ACTIVE_STATUSES = ["pending", "confirmed", "preparing", "ready", "served"];

function isActiveOrder(status: string) {
  return ACTIVE_STATUSES.includes(status);
}

function getOrderLink(order: RecentOrder) {
  if (isActiveOrder(order.status)) {
    return `/pos/orders?tab=active&highlight=${order.id}`;
  }
  return `/pos/orders?tab=history&highlight=${order.id}`;
}

function getStatusBadge(status: string) {
  const toneMap: Record<string, "warning" | "info" | "success" | "danger" | "neutral"> = {
    pending: "warning",
    confirmed: "info",
    preparing: "warning",
    ready: "success",
    served: "info",
    completed: "success",
    cancelled: "danger",
  };
  return (
    <StatusBadge tone={toneMap[status] || "neutral"} className="capitalize" data-testid={`badge-status-${status}`}>
      {status}
    </StatusBadge>
  );
}

function parseUTCDate(dateString: string): Date {
  if (!dateString) return new Date();
  let s = dateString.trim();
  if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
    s = s.replace(" ", "T") + "Z";
  }
  return new Date(s);
}

function formatTimeAgo(dateString: string) {
  const now = new Date();
  const date = parseUTCDate(dateString);
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

export default function DashboardHome() {
  const { accessToken, user } = useAuth();
  const restaurantId = user?.restaurantId;
  const currency = user?.currency || "INR";

  const isFeatureEnabled = (key: string) => {
    if (!user?.features) return true;
    return user.features[key] !== false;
  };

  const perms = user?.permissions || [];
  const canAccessReports = hasPermission(perms, "reports:read") || !!user?.isSuperAdmin;
  const canReadOrders = hasPermission(perms, "orders:read") || !!user?.isSuperAdmin;
  const canReadInventory =
    isFeatureEnabled("inventory_management") &&
    (hasPermission(perms, "menu:read") || !!user?.isSuperAdmin);

  const { data: stats, isLoading } = useQuery<DashboardStats>({
    queryKey: ["/api/restaurants", restaurantId, "stats"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/stats`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) {
        return { ordersToday: 0, revenueToday: 0, activeOrders: 0, tablesOccupied: 0, recentOrders: [] };
      }
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 5000,
  });

  const { data: todayReport } = useQuery<TodayRevenueSummary>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "revenue", "today", "overview"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reports/revenue?period=today`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId && canAccessReports,
    refetchInterval: 30000,
  });

  const { data: liveOrders = [] } = useQuery<Array<{ id: string; status: string }>>({
    queryKey: ["/api/restaurants", restaurantId, "orders", "live", "dashboard-kds"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/live`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data.orders) ? data.orders : [];
    },
    enabled: !!accessToken && !!restaurantId && isFeatureEnabled("pos") && canReadOrders,
    refetchInterval: 10000,
  });

  const { data: inventorySummary } = useQuery<InventorySummary>({
    queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory/summary`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId && canReadInventory,
    refetchInterval: 30000,
  });

  const kitchenCounts = useMemo(() => {
    return {
      confirmed: liveOrders.filter((o) => o.status === "confirmed").length,
      preparing: liveOrders.filter((o) => o.status === "preparing").length,
      ready: liveOrders.filter((o) => o.status === "ready").length,
    };
  }, [liveOrders]);

  const computedAov = useMemo(() => {
    if (todayReport?.summary?.periodAverageOrderValue) {
      return parseFloat(todayReport.summary.periodAverageOrderValue);
    }
    if (stats && stats.ordersToday > 0) {
      return stats.revenueToday / stats.ordersToday;
    }
    return 0;
  }, [todayReport, stats]);

  const statCards: Array<{
    title: string;
    value: string | number;
    icon: typeof ClipboardList;
    description: string;
    href?: string;
  }> = [
    {
      title: "Orders Today",
      value: stats?.ordersToday ?? 0,
      icon: ClipboardList,
      description: `${stats?.activeOrders ?? 0} currently active`,
      href: "/pos/orders",
    },
    {
      title: "Revenue Today",
      value: formatPrice(stats?.revenueToday ?? 0, currency),
      icon: DollarSign,
      description: "Total order value today",
      href: canAccessReports ? "/dashboard/reports" : undefined,
    },
    {
      title: "Avg Order Value",
      value: formatPrice(computedAov, currency),
      icon: Receipt,
      description: "Average ticket today",
      href: canAccessReports ? "/dashboard/reports" : undefined,
    },
    {
      title: "Tables Occupied",
      value: stats?.tablesOccupied ?? 0,
      icon: Users,
      description: "Currently seated",
      href: "/dashboard/tables",
    },
  ];

  const quickActions = [
    ...(isFeatureEnabled("pos")
      ? [{ title: "Open POS Floor", description: "Tables & counter billing", icon: Monitor, href: "/pos/tables" }]
      : []),
    ...(isFeatureEnabled("kitchen_display")
      ? [{ title: "Kitchen Display", description: "Live KDS ticket queue", icon: ChefHat, href: "/pos/kitchen" }]
      : []),
    { title: "Manage Menu", description: "Categories, items & modifiers", icon: UtensilsCrossed, href: "/dashboard/menu" },
    { title: "Manage Tables", description: "Seating & QR codes", icon: Grid3X3, href: "/dashboard/tables" },
    ...(canAccessReports
      ? [{ title: "Sales Reports", description: "Reconciliation & trends", icon: BarChart3, href: "/dashboard/reports" }]
      : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title={<span data-testid="text-page-title">Operations Overview</span>}
        description={`Live snapshot for ${user?.restaurantName || "your restaurant"}`}
        actions={
          <>
            {isFeatureEnabled("pos") && canReadOrders && (
              <Link href="/pos/tables">
                <Button size="sm">
                  <Monitor className="h-4 w-4" />
                  Open POS
                </Button>
              </Link>
            )}
            {isFeatureEnabled("kitchen_display") && canReadOrders && (
              <Link href="/pos/kitchen">
                <Button variant="outline" size="sm">
                  <ChefHat className="h-4 w-4" />
                  Kitchen Display
                </Button>
              </Link>
            )}
          </>
        }
      />

      {/* Primary KPI Row */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {isLoading
          ? [1, 2, 3, 4].map((i) => (
              <Card key={i}>
                <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-4 w-4" />
                </CardHeader>
                <CardContent>
                  <Skeleton className="h-8 w-20" />
                </CardContent>
              </Card>
            ))
          : statCards.map((stat) => {
              const cardContent = (
                <Card
                  className={stat.href ? "hover:border-primary/40 hover:shadow-md transition-all cursor-pointer" : "cursor-default"}
                  data-testid={`card-stat-${stat.title.toLowerCase().replace(/\s+/g, "-")}`}
                >
                  <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
                    <CardTitle className="text-sm font-medium text-muted-foreground">{stat.title}</CardTitle>
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      <stat.icon className="h-4 w-4" />
                    </div>
                  </CardHeader>
                  <CardContent>
                    <p
                      className="text-2xl font-bold tabular-nums tracking-tight"
                      data-testid={`text-stat-value-${stat.title.toLowerCase().replace(/\s+/g, "-")}`}
                    >
                      {stat.value}
                    </p>
                    <p className="text-xs text-muted-foreground mt-1">{stat.description}</p>
                  </CardContent>
                </Card>
              );

              return stat.href ? (
                <Link key={stat.title} href={stat.href}>
                  {cardContent}
                </Link>
              ) : (
                <div key={stat.title}>{cardContent}</div>
              );
            })}
      </div>

      {/* Live Operational Health Row */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {/* Payment Breakdown Today */}
        {canAccessReports && (
          <Card>
            <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
              <div>
                <CardTitle className="text-base">Today's Collections</CardTitle>
                <CardDescription>Settled payments by channel</CardDescription>
              </div>
              <CreditCard className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent className="space-y-2.5">
              {todayReport?.paymentMethods && todayReport.paymentMethods.length > 0 ? (
                todayReport.paymentMethods.map((pm) => (
                  <div key={pm.method} className="flex items-center justify-between text-sm py-1 border-b last:border-b-0">
                    <div>
                      <span className="font-medium capitalize">{pm.label}</span>
                      <span className="text-xs text-muted-foreground ml-1.5">
                        ({pm.transactionCount})
                      </span>
                    </div>
                    <span className="font-semibold tabular-nums">
                      {formatPrice(pm.collectedAmount, currency)}
                    </span>
                  </div>
                ))
              ) : (
                <p className="text-xs text-muted-foreground py-4 text-center">
                  No settled payments recorded today
                </p>
              )}
            </CardContent>
          </Card>
        )}

        {/* Kitchen Queue Health */}
        {isFeatureEnabled("kitchen_display") && canReadOrders && (
          <Card>
            <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
              <div>
                <CardTitle className="text-base">Kitchen Queue</CardTitle>
                <CardDescription>Live ticket pipeline</CardDescription>
              </div>
              <Link href="/pos/kitchen">
                <Button variant="ghost" size="sm" className="h-7 text-xs">
                  Open KDS
                  <ArrowRight className="h-3 w-3" />
                </Button>
              </Link>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg border bg-status-warning-subtle/40 p-2.5">
                  <p className="text-xl font-bold tabular-nums text-status-warning">
                    {kitchenCounts.confirmed}
                  </p>
                  <p className="text-[11px] font-medium text-muted-foreground">New</p>
                </div>
                <div className="rounded-lg border bg-accent/50 p-2.5">
                  <p className="text-xl font-bold tabular-nums text-primary">
                    {kitchenCounts.preparing}
                  </p>
                  <p className="text-[11px] font-medium text-muted-foreground">Preparing</p>
                </div>
                <div className="rounded-lg border bg-status-success-subtle/40 p-2.5">
                  <p className="text-xl font-bold tabular-nums text-status-success">
                    {kitchenCounts.ready}
                  </p>
                  <p className="text-[11px] font-medium text-muted-foreground">Ready</p>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Low-Stock Alerts */}
        {canReadInventory && (
          <Card>
            <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
              <div>
                <CardTitle className="text-base">Inventory Health</CardTitle>
                <CardDescription>Stock & reorder alerts</CardDescription>
              </div>
              <Link href="/dashboard/inventory">
                <Button variant="ghost" size="sm" className="h-7 text-xs">
                  Manage
                  <ArrowRight className="h-3 w-3" />
                </Button>
              </Link>
            </CardHeader>
            <CardContent className="space-y-2.5">
              <div className="flex items-center justify-between rounded-lg border p-2.5">
                <div className="flex items-center gap-2 text-sm">
                  <Package className="h-4 w-4 text-muted-foreground" />
                  <span>Low Stock Items</span>
                </div>
                <StatusBadge tone={(inventorySummary?.lowStockCount ?? 0) > 0 ? "warning" : "success"}>
                  {inventorySummary?.lowStockCount ?? 0}
                </StatusBadge>
              </div>
              <div className="flex items-center justify-between rounded-lg border p-2.5">
                <div className="flex items-center gap-2 text-sm">
                  <AlertTriangle className="h-4 w-4 text-muted-foreground" />
                  <span>Active Alerts</span>
                </div>
                <StatusBadge tone={(inventorySummary?.activeAlertsCount ?? 0) > 0 ? "danger" : "success"}>
                  {inventorySummary?.activeAlertsCount ?? 0}
                </StatusBadge>
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Recent Orders & Quick Actions */}
      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle>Recent Orders</CardTitle>
              <CardDescription>Latest tickets across POS and QR</CardDescription>
            </div>
            <Link href="/pos/orders">
              <Button variant="ghost" size="sm" className="h-8 text-xs">
                View All
                <ArrowRight className="h-3 w-3" />
              </Button>
            </Link>
          </CardHeader>
          <CardContent className="space-y-2.5 flex flex-col">
            {isLoading ? (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-12 w-full" />
                ))}
              </div>
            ) : stats?.recentOrders && stats.recentOrders.length > 0 ? (
              stats.recentOrders.slice(0, 6).map((order) => (
                <Link key={order.id} href={getOrderLink(order)}>
                  <div
                    className="flex items-center justify-between gap-2 rounded-xl border p-3 hover:border-primary/40 transition-colors cursor-pointer"
                    data-testid={`row-order-${order.id}`}
                  >
                    <div className="flex flex-col gap-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold font-mono text-sm">
                          #{order.displayNumber || order.orderNumber}
                        </span>
                        {getStatusBadge(order.status)}
                        <Badge variant="outline" className="text-[11px] no-default-active-elevate">
                          {order.source.toUpperCase()}
                        </Badge>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {order.customerName || "Walk-in"} · {formatTimeAgo(order.createdAt)}
                      </span>
                    </div>
                    <span
                      className="font-bold text-sm tabular-nums whitespace-nowrap"
                      data-testid={`text-order-total-${order.id}`}
                    >
                      {formatPrice(order.total, currency)}
                    </span>
                  </div>
                </Link>
              ))
            ) : (
              <p className="text-muted-foreground text-sm py-4 text-center" data-testid="text-no-orders">
                No recent orders to display.
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Quick Actions</CardTitle>
            <CardDescription>Jump directly to daily workflows</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5 flex flex-col">
            {quickActions.map((action) => (
              <Link key={action.href} href={action.href}>
                <div
                  className="flex items-center gap-3 rounded-xl border p-3 hover:border-primary/40 transition-colors cursor-pointer"
                  data-testid={`link-action-${action.title.toLowerCase().replace(/\s+/g, "-")}`}
                >
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                    <action.icon className="h-4 w-4 text-primary" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">{action.title}</p>
                    <p className="text-xs text-muted-foreground">{action.description}</p>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0" />
                </div>
              </Link>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
