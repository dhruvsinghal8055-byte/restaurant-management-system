import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { useAuth } from "@/lib/auth";
import { useSocket } from "@/lib/socket";
import { formatPrice, getCurrencySymbol } from "@/lib/currency";
import { getCurrencyMinorUnitDecimals } from "@shared/currency";
import { parseMonetaryInput } from "@shared/math";
import { queryClient } from "@/lib/queryClient";
import { hasPermission } from "@/components/protected-route";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { SplitBillingDialog } from "@/components/split-billing-dialog";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  UtensilsCrossed,
  Users,
  Plus,
  CheckCircle2,
  ClipboardList,
  SplitSquareVertical,
  DoorOpen,
  ChefHat,
  TrendingUp,
  Bell,
  Loader2,
  Receipt,
  UserCheck,
  Check,
  X,
  Droplets,
  HandHelping,
} from "lucide-react";

interface DiningTable {
  id: string;
  number: string;
  name: string | null;
  capacity: number;
  section: string | null;
  status: string;
  assignedServerId: string | null;
  assignedServerName?: string | null;
  isAssignedToMe?: boolean;
}

interface ServiceRequestItem {
  id: string;
  restaurantId: string;
  tableId: string | null;
  orderId: string | null;
  requestType: "waiter_call" | "bill_request" | "water_cutlery" | "assistance";
  status: "open" | "acknowledged" | "resolved" | "cancelled";
  source: "qr" | "pos";
  customerName: string | null;
  notes: string | null;
  assignedTo: string | null;
  assignedToName?: string | null;
  tableNumber?: string | null;
  tableName?: string | null;
  tableSection?: string | null;
  createdAt: string;
}

interface FloorStaffMember {
  userId: string;
  restaurantUserId: string;
  name: string | null;
  roleName: string;
}

interface LiveOrder {
  id: string;
  orderNumber: string;
  displayNumber: number | null;
  status: string;
  orderType: string;
  source: string;
  tableId: string | null;
  serverId: string | null;
  total: string;
  paidAmount: string;
  customerName: string | null;
  createdAt: string;
  items?: Array<{ id: string; name: string; quantity: number }>;
}

interface WaiterDashboardResponse {
  tables: DiningTable[];
  assignedTables: DiningTable[];
  serviceRequests: ServiceRequestItem[];
  liveOrders: LiveOrder[];
  summary: {
    assignedTablesCount: number;
    openRequestsCount: number;
    acknowledgedRequestsCount: number;
    myActiveRequestsCount: number;
    readyOrdersCount: number;
  };
}

function buildAvailableMethods(
  paymentMethods?: { cash?: boolean; counter?: boolean; card?: boolean; stripe?: boolean; paypal?: boolean } | null,
  features?: Record<string, boolean> | null
) {
  const methods: Array<{ id: string; label: string; icon: "cash" | "card"; method: string }> = [];
  const cashEnabled = paymentMethods
    ? paymentMethods.cash === true || paymentMethods.counter === true
    : features?.counter_payments !== false;
  const cardEnabled = paymentMethods
    ? paymentMethods.card === true || paymentMethods.stripe === true
    : features?.stripe_payments === true;
  const paypalEnabled = paymentMethods
    ? paymentMethods.paypal === true
    : features?.paypal_payments === true;

  if (cashEnabled) methods.push({ id: "counter", label: "Cash / Counter", icon: "cash", method: "counter" });
  methods.push({ id: "manual_card", label: "External Terminal Card (Manual)", icon: "card", method: "manual_card" });
  if (cardEnabled) methods.push({ id: "card", label: "Card (Stripe)", icon: "card", method: "card" });
  if (paypalEnabled) methods.push({ id: "paypal", label: "PayPal", icon: "card", method: "paypal" });
  return methods;
}

const REQUEST_TYPE_LABELS: Record<ServiceRequestItem["requestType"], string> = {
  waiter_call: "Call Waiter",
  bill_request: "Bill Request",
  water_cutlery: "Water & Cutlery",
  assistance: "Assistance",
};

export default function WaiterDashboard() {
  const { accessToken, user } = useAuth();
  const { socket } = useSocket();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;
  const currency = user?.currency || "INR";
  const decimals = getCurrencyMinorUnitDecimals(currency);
  const sym = getCurrencySymbol(currency);

  const perms = user?.permissions || [];
  const canCreateOrders = hasPermission(perms, "orders:create");
  const canUpdateOrders = hasPermission(perms, "orders:update");
  const canUpdateTables = hasPermission(perms, "tables:update");
  const canManageRequests = canUpdateOrders || canUpdateTables;
  const canProcessPayments = hasPermission(perms, "payments:create");
  const isSplitBillingEnabled = user?.features?.split_billing !== false;

  const availablePayMethods = useMemo(
    () => buildAvailableMethods(user?.paymentMethods, user?.features as Record<string, boolean> | undefined),
    [user?.paymentMethods, user?.features]
  );

  const [sectionFilter, setSectionFilter] = useState<string>("all");
  const [tableScope, setTableScope] = useState<"all" | "mine">("all");
  const [splitOrder, setSplitOrder] = useState<LiveOrder | null>(null);
  const [splitDialogOpen, setSplitDialogOpen] = useState(false);

  const safeMinor = (value: unknown): bigint => {
    const parsed = parseMonetaryInput(value ?? "0", {
      maxDecimals: decimals,
      allowNegative: false,
      rounding: "roundHalfUp",
    });
    return parsed.valid && parsed.minorUnits !== undefined ? parsed.minorUnits : BigInt(0);
  };

  const dashboardQueryKey = ["/api/restaurants", restaurantId, "waiter", "dashboard"];

  const { data: dashboard, isLoading: loadingDashboard } = useQuery<WaiterDashboardResponse>({
    queryKey: dashboardQueryKey,
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/waiter/dashboard`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load waiter dashboard");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 15000,
  });

  const { data: floorStaffData } = useQuery<{ staff: FloorStaffMember[] }>({
    queryKey: ["/api/restaurants", restaurantId, "waiter", "staff"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/waiter/staff`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { staff: [] };
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: completedOrders = [] } = useQuery<LiveOrder[]>({
    queryKey: ["/api/restaurants", restaurantId, "orders", "completed", "waiter-metrics"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders?status=completed`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data.orders) ? data.orders : [];
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 30000,
  });

  // Subscribe to restaurant-scoped Socket.IO events for incremental updates without full reload
  useEffect(() => {
    if (!socket || !restaurantId) return;

    const refreshDashboard = () => {
      queryClient.invalidateQueries({ queryKey: dashboardQueryKey });
    };

    const handleServiceRequestCreated = (created: ServiceRequestItem) => {
      if (created.restaurantId && created.restaurantId !== restaurantId) return;
      toast({
        title: REQUEST_TYPE_LABELS[created.requestType] || "Service Request",
        description: created.notes || "A guest has requested assistance",
      });
      refreshDashboard();
    };

    const handleServiceRequestUpdated = (updated: ServiceRequestItem) => {
      if (updated.restaurantId && updated.restaurantId !== restaurantId) return;
      queryClient.setQueryData<WaiterDashboardResponse>(dashboardQueryKey, (prev) => {
        if (!prev) return prev;
        const isStillActive = updated.status === "open" || updated.status === "acknowledged";
        const nextRequests = isStillActive
          ? prev.serviceRequests.map((r) => (r.id === updated.id ? { ...r, ...updated } : r))
          : prev.serviceRequests.filter((r) => r.id !== updated.id);
        return {
          ...prev,
          serviceRequests: nextRequests,
        };
      });
      refreshDashboard();
    };

    const handleTableAssigned = (payload: {
      tableId: string;
      restaurantId: string;
      assignedServerId: string | null;
      assignedServerName?: string | null;
    }) => {
      if (payload.restaurantId !== restaurantId) return;
      queryClient.setQueryData<WaiterDashboardResponse>(dashboardQueryKey, (prev) => {
        if (!prev) return prev;
        const nextTables = prev.tables.map((t) =>
          t.id === payload.tableId
            ? {
                ...t,
                assignedServerId: payload.assignedServerId,
                assignedServerName: payload.assignedServerName ?? null,
                isAssignedToMe: !!user?.id && payload.assignedServerId === user.id,
              }
            : t
        );
        return {
          ...prev,
          tables: nextTables,
          assignedTables: nextTables.filter((t) => t.isAssignedToMe),
        };
      });
      refreshDashboard();
    };

    socket.on("service-request:created", handleServiceRequestCreated);
    socket.on("service-request:updated", handleServiceRequestUpdated);
    socket.on("table:assigned", handleTableAssigned);
    socket.on("table:updated", refreshDashboard);
    socket.on("order:created", refreshDashboard);
    socket.on("order:status-changed", refreshDashboard);

    return () => {
      socket.off("service-request:created", handleServiceRequestCreated);
      socket.off("service-request:updated", handleServiceRequestUpdated);
      socket.off("table:assigned", handleTableAssigned);
      socket.off("table:updated", refreshDashboard);
      socket.off("order:created", refreshDashboard);
      socket.off("order:status-changed", refreshDashboard);
    };
  }, [socket, restaurantId, user?.id]);

  const tables = dashboard?.tables ?? [];
  const liveOrders = dashboard?.liveOrders ?? [];
  const serviceRequests = dashboard?.serviceRequests ?? [];
  const floorStaff = floorStaffData?.staff ?? [];

  const markServedMutation = useMutation({
    mutationFn: async (orderId: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/${orderId}/status`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ status: "served" }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to mark order served");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: dashboardQueryKey });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "stats"] });
      toast({ title: "Order marked as served" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const releaseTableMutation = useMutation({
    mutationFn: async (tableId: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/tables/${tableId}/release`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Cannot release table");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: dashboardQueryKey });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "stats"] });
      toast({ title: "Table released and marked available" });
    },
    onError: (err: Error) => {
      toast({ title: "Table cannot be released", description: err.message, variant: "destructive" });
    },
  });

  const requestActionMutation = useMutation({
    mutationFn: async ({
      requestId,
      action,
    }: {
      requestId: string;
      action: "acknowledge" | "resolve" | "cancel";
    }) => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/service-requests/${requestId}/${action}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
          body: JSON.stringify({}),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || `Failed to ${action} request`);
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: dashboardQueryKey });
      toast({
        title:
          vars.action === "acknowledge"
            ? "Request acknowledged"
            : vars.action === "resolve"
              ? "Request resolved"
              : "Request cancelled",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Action failed", description: err.message, variant: "destructive" });
    },
  });

  const assignRequestMutation = useMutation({
    mutationFn: async ({
      requestId,
      assignedTo,
    }: {
      requestId: string;
      assignedTo: string | null;
    }) => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/service-requests/${requestId}/assign`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
          body: JSON.stringify({ assignedTo }),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to assign request");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: dashboardQueryKey });
      toast({ title: "Service request assignment updated" });
    },
    onError: (err: Error) => {
      toast({ title: "Assignment failed", description: err.message, variant: "destructive" });
    },
  });

  const sections = useMemo(() => {
    const set = new Set<string>();
    tables.forEach((t) => {
      if (t.section && t.section.trim()) set.add(t.section.trim());
    });
    return Array.from(set);
  }, [tables]);

  const filteredTables = useMemo(() => {
    let list = tableScope === "mine" ? tables.filter((t) => t.isAssignedToMe) : tables;
    if (sectionFilter === "all") return list;
    if (sectionFilter === "unassigned") return list.filter((t) => !t.section || !t.section.trim());
    return list.filter((t) => (t.section || "").trim() === sectionFilter);
  }, [tables, sectionFilter, tableScope]);

  const readyToServeOrders = useMemo(
    () => liveOrders.filter((o) => o.status === "ready"),
    [liveOrders]
  );

  // Waiter activity & performance metrics for today
  const waiterMetrics = useMemo(() => {
    const todayKey = new Date().toISOString().slice(0, 10);
    const allMyOrders = [...liveOrders, ...completedOrders].filter(
      (o) => o.serverId === user?.id
    );
    const myOrdersToday = allMyOrders.filter((o) => (o.createdAt || "").slice(0, 10) === todayKey);
    const mySalesToday = myOrdersToday.reduce((sum, o) => sum + (parseFloat(o.total || "0") || 0), 0);
    const activeTableIds = new Set(liveOrders.map((o) => o.tableId).filter(Boolean));
    return {
      readyCount: readyToServeOrders.length,
      activeTablesCount: activeTableIds.size,
      myOrdersTodayCount: myOrdersToday.length,
      mySalesToday,
    };
  }, [liveOrders, completedOrders, readyToServeOrders.length, user?.id]);

  const getOrderForTable = (tableId: string) => liveOrders.find((o) => o.tableId === tableId);

  const getOrderTone = (status: string): "success" | "warning" | "info" | "neutral" => {
    if (status === "ready") return "success";
    if (status === "preparing" || status === "pending") return "warning";
    if (status === "confirmed" || status === "served") return "info";
    return "neutral";
  };

  const getRequestIcon = (type: ServiceRequestItem["requestType"]) => {
    if (type === "bill_request") return <Receipt className="h-4 w-4 text-primary" />;
    if (type === "water_cutlery") return <Droplets className="h-4 w-4 text-blue-500" />;
    if (type === "assistance") return <HandHelping className="h-4 w-4 text-amber-500" />;
    return <Bell className="h-4 w-4 text-orange-500" />;
  };

  return (
    <div className="p-4 sm:p-6 space-y-6 max-w-[1600px] mx-auto">
      <PageHeader
        title={<span data-testid="text-page-title">Waiter & Floor Operations</span>}
        description="Manage assigned tables, respond to guest service calls, serve ready dishes, and release cleared tables"
        actions={
          canCreateOrders ? (
            <Link href="/pos/orders?new=true&type=dine_in">
              <Button data-testid="button-waiter-new-order">
                <Plus className="h-4 w-4" />
                New Order
              </Button>
            </Link>
          ) : undefined
        }
      />

      {/* Waiter Activity & Performance KPIs */}
      <div className="grid gap-3.5 grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">Ready to Serve</CardTitle>
            <Bell className="h-4 w-4 text-status-success" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums text-status-success" data-testid="metric-ready-count">
              {waiterMetrics.readyCount}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">Active Tables</CardTitle>
            <Users className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums" data-testid="metric-active-tables">
              {waiterMetrics.activeTablesCount}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">My Orders Today</CardTitle>
            <ClipboardList className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums" data-testid="metric-my-orders">
              {waiterMetrics.myOrdersTodayCount}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">My Sales Today</CardTitle>
            <TrendingUp className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums" data-testid="metric-my-sales">
              {formatPrice(waiterMetrics.mySalesToday, currency)}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Guest & Floor Service Requests Queue */}
      <Card data-testid="waiter-service-requests-panel">
        <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base flex items-center gap-2">
            <Bell className="h-4 w-4 text-orange-500" />
            Service Requests ({serviceRequests.length})
          </CardTitle>
          {dashboard?.summary && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary">{dashboard.summary.openRequestsCount} open</Badge>
              <Badge variant="outline">{dashboard.summary.acknowledgedRequestsCount} acknowledged</Badge>
            </div>
          )}
        </CardHeader>
        <CardContent>
          {serviceRequests.length === 0 ? (
            <p className="text-sm text-muted-foreground py-3">
              No active waiter calls or guest service requests.
            </p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {serviceRequests.map((reqItem) => (
                <div
                  key={reqItem.id}
                  className="rounded-xl border bg-card p-3.5 space-y-3"
                  data-testid={`service-request-card-${reqItem.id}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {getRequestIcon(reqItem.requestType)}
                      <div className="min-w-0">
                        <p className="font-semibold text-sm truncate">
                          {REQUEST_TYPE_LABELS[reqItem.requestType] || reqItem.requestType}
                        </p>
                        <p className="text-xs text-muted-foreground truncate">
                          {reqItem.tableNumber ? `Table ${reqItem.tableNumber}` : "General"}
                          {reqItem.tableSection ? ` · ${reqItem.tableSection}` : ""}
                          {reqItem.customerName ? ` · ${reqItem.customerName}` : ""}
                        </p>
                      </div>
                    </div>
                    <StatusBadge
                      tone={reqItem.status === "open" ? "warning" : "info"}
                      className="capitalize shrink-0"
                    >
                      {reqItem.status}
                    </StatusBadge>
                  </div>

                  {reqItem.notes && (
                    <p className="text-xs text-muted-foreground bg-muted/40 rounded-md px-2.5 py-1.5">
                      {reqItem.notes}
                    </p>
                  )}

                  {canManageRequests && (
                    <div className="space-y-2">
                      <Select
                        value={reqItem.assignedTo || "__unassigned__"}
                        onValueChange={(val) =>
                          assignRequestMutation.mutate({
                            requestId: reqItem.id,
                            assignedTo: val === "__unassigned__" ? null : val,
                          })
                        }
                      >
                        <SelectTrigger
                          className="h-8 text-xs"
                          data-testid={`select-assign-request-${reqItem.id}`}
                        >
                          <SelectValue placeholder="Assign waiter..." />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__unassigned__">Unassigned</SelectItem>
                          {floorStaff.map((s) => (
                            <SelectItem key={s.userId} value={s.userId}>
                              {s.name || s.userId} ({s.roleName})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      <div className="flex items-center gap-1.5">
                        {reqItem.status === "open" && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="flex-1 h-8 text-xs"
                            onClick={() =>
                              requestActionMutation.mutate({
                                requestId: reqItem.id,
                                action: "acknowledge",
                              })
                            }
                            disabled={requestActionMutation.isPending}
                            data-testid={`button-ack-request-${reqItem.id}`}
                          >
                            <Check className="h-3.5 w-3.5" />
                            Acknowledge
                          </Button>
                        )}
                        <Button
                          size="sm"
                          className="flex-1 h-8 text-xs"
                          onClick={() =>
                            requestActionMutation.mutate({
                              requestId: reqItem.id,
                              action: "resolve",
                            })
                          }
                          disabled={requestActionMutation.isPending}
                          data-testid={`button-resolve-request-${reqItem.id}`}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Resolve
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2 text-xs text-muted-foreground"
                          onClick={() =>
                            requestActionMutation.mutate({
                              requestId: reqItem.id,
                              action: "cancel",
                            })
                          }
                          disabled={requestActionMutation.isPending}
                          data-testid={`button-cancel-request-${reqItem.id}`}
                          title="Cancel request"
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Ready to Serve Queue */}
      {readyToServeOrders.length > 0 && (
        <Card className="border-status-success/40 bg-status-success-subtle/30">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <ChefHat className="h-4 w-4 text-status-success" />
              Ready for Pickup & Serving ({readyToServeOrders.length})
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {readyToServeOrders.map((order) => {
                const tableObj = tables.find((t) => t.id === order.tableId);
                return (
                  <div
                    key={order.id}
                    className="flex items-center justify-between gap-3 rounded-xl border bg-card p-3"
                    data-testid={`waiter-ready-order-${order.id}`}
                  >
                    <div className="min-w-0">
                      <p className="font-mono font-bold text-sm">
                        #{order.displayNumber || order.orderNumber}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {tableObj ? `Table ${tableObj.number}` : order.customerName || "Counter"} ·{" "}
                        {order.items?.length || 0} item(s)
                      </p>
                    </div>
                    {canUpdateOrders && (
                      <Button
                        size="sm"
                        onClick={() => markServedMutation.mutate(order.id)}
                        disabled={markServedMutation.isPending}
                        data-testid={`button-waiter-serve-${order.id}`}
                      >
                        {markServedMutation.isPending ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <>
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Mark Served
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Table Scope & Section Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={tableScope === "all" ? "default" : "ghost"}
            className="h-8 text-xs"
            onClick={() => setTableScope("all")}
            data-testid="button-scope-all-tables"
          >
            All Tables ({tables.length})
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tableScope === "mine" ? "default" : "ghost"}
            className="h-8 text-xs"
            onClick={() => setTableScope("mine")}
            data-testid="button-scope-my-tables"
          >
            <UserCheck className="h-3.5 w-3.5" />
            My Assigned ({dashboard?.summary?.assignedTablesCount ?? 0})
          </Button>
        </div>

        {sections.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={sectionFilter === "all" ? "secondary" : "ghost"}
              className="h-8 text-xs"
              onClick={() => setSectionFilter("all")}
            >
              All Sections
            </Button>
            {sections.map((sec) => (
              <Button
                key={sec}
                type="button"
                size="sm"
                variant={sectionFilter === sec ? "secondary" : "ghost"}
                className="h-8 text-xs"
                onClick={() => setSectionFilter(sec)}
              >
                {sec}
              </Button>
            ))}
          </div>
        )}
      </div>

      {/* Floor Tables Grid */}
      {loadingDashboard ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-44 w-full rounded-xl" />
          ))}
        </div>
      ) : filteredTables.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {filteredTables.map((table) => {
            const order = getOrderForTable(table.id);
            const remainingMinor = order
              ? safeMinor(order.total) - safeMinor(order.paidAmount || "0")
              : BigInt(0);
            const isOccupied = Boolean(order) || table.status === "occupied";

            return (
              <Card
                key={table.id}
                className={`flex flex-col justify-between ${
                  order?.status === "ready"
                    ? "border-status-success ring-1 ring-status-success/40"
                    : isOccupied
                      ? "border-status-warning/50"
                      : ""
                }`}
                data-testid={`waiter-table-${table.id}`}
              >
                <CardHeader className="pb-2.5 flex flex-row items-start justify-between gap-2 space-y-0">
                  <div>
                    <CardTitle className="text-base font-bold">Table {table.number}</CardTitle>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {table.capacity} seats{table.section ? ` · ${table.section}` : ""}
                    </p>
                    {table.assignedServerName && (
                      <Badge variant="outline" className="mt-1.5 text-[11px] font-normal">
                        <UserCheck className="h-3 w-3 mr-1" />
                        {table.assignedServerName}
                      </Badge>
                    )}
                  </div>
                  {order ? (
                    <StatusBadge tone={getOrderTone(order.status)} className="capitalize">
                      {order.status}
                    </StatusBadge>
                  ) : (
                    <StatusBadge tone={table.status === "available" ? "success" : "warning"} className="capitalize">
                      {table.status}
                    </StatusBadge>
                  )}
                </CardHeader>

                <CardContent className="space-y-3">
                  {order ? (
                    <>
                      <div className="rounded-lg border bg-muted/30 p-2.5 flex items-center justify-between">
                        <div>
                          <p className="font-mono font-semibold text-xs text-muted-foreground">
                            #{order.displayNumber || order.orderNumber}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {remainingMinor > BigInt(0) ? "Unpaid balance" : "Paid"}
                          </p>
                        </div>
                        <p className="text-base font-bold tabular-nums">
                          {sym}
                          {parseFloat(order.total || "0").toFixed(2)}
                        </p>
                      </div>

                      <div className="grid grid-cols-2 gap-1.5">
                        <Link href={`/pos/orders?order=${order.id}`}>
                          <Button variant="outline" size="sm" className="w-full h-8 text-xs">
                            <ClipboardList className="h-3.5 w-3.5" />
                            Manage
                          </Button>
                        </Link>
                        {order.status === "ready" && canUpdateOrders ? (
                          <Button
                            size="sm"
                            className="w-full h-8 text-xs"
                            onClick={() => markServedMutation.mutate(order.id)}
                            disabled={markServedMutation.isPending}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Serve
                          </Button>
                        ) : isSplitBillingEnabled && remainingMinor > BigInt(0) && canProcessPayments ? (
                          <Button
                            variant="outline"
                            size="sm"
                            className="w-full h-8 text-xs"
                            onClick={() => {
                              setSplitOrder(order);
                              setSplitDialogOpen(true);
                            }}
                          >
                            <SplitSquareVertical className="h-3.5 w-3.5" />
                            Split Bill
                          </Button>
                        ) : (
                          <Link href={`/pos/orders?order=${order.id}`}>
                            <Button variant="secondary" size="sm" className="w-full h-8 text-xs">
                              <Receipt className="h-3.5 w-3.5" />
                              Bill
                            </Button>
                          </Link>
                        )}
                      </div>

                      {canUpdateOrders && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="w-full h-8 text-xs text-muted-foreground hover:text-foreground"
                          onClick={() => releaseTableMutation.mutate(table.id)}
                          disabled={releaseTableMutation.isPending}
                          data-testid={`button-release-table-${table.id}`}
                        >
                          <DoorOpen className="h-3.5 w-3.5" />
                          Release Table
                        </Button>
                      )}
                    </>
                  ) : (
                    <div className="space-y-2 pt-1">
                      {canCreateOrders && (
                        <Link href={`/pos/orders?table=${table.id}&new=true&type=dine_in`}>
                          <Button className="w-full h-9 text-xs" data-testid={`button-take-order-${table.id}`}>
                            <UtensilsCrossed className="h-3.5 w-3.5" />
                            Take Order
                          </Button>
                        </Link>
                      )}
                      {table.status !== "available" && canUpdateOrders && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="w-full h-8 text-xs"
                          onClick={() => releaseTableMutation.mutate(table.id)}
                          disabled={releaseTableMutation.isPending}
                          data-testid={`button-release-table-${table.id}`}
                        >
                          <DoorOpen className="h-3.5 w-3.5" />
                          Release Table
                        </Button>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      ) : (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            No tables found in this view.
          </CardContent>
        </Card>
      )}

      <SplitBillingDialog
        open={splitDialogOpen}
        onOpenChange={(open) => {
          setSplitDialogOpen(open);
          if (!open) {
            setSplitOrder(null);
            queryClient.invalidateQueries({ queryKey: dashboardQueryKey });
            queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "orders"] });
            queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "tables"] });
          }
        }}
        order={splitOrder as any}
        availableMethods={availablePayMethods}
      />
    </div>
  );
}
