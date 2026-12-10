import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useSocket } from "@/lib/socket";
import { hasPermission } from "@/components/protected-route";
import {
  computeTicketPrepMetrics,
  filterKdsTicketsByStation,
  getKitchenStationLabel,
  KDS_COURSE_LABELS,
  normalizeKitchenStation,
  sortKdsTickets,
  type KdsCourse,
  type KdsPerformanceMetrics,
  type OrderPriority,
} from "@shared/kds";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useToast } from "@/hooks/use-toast";
import { KdsTicketCard } from "@/components/kds/kds-ticket-card";
import { KdsAllDaySummary } from "@/components/kds/kds-all-day-summary";
import { useKitchenAudio } from "@/components/kds/use-kitchen-audio";
import type { KdsOrder, KdsOrderItem } from "@/components/kds/types";
import {
  ChefHat,
  CheckCircle2,
  AlertCircle,
  Volume2,
  VolumeX,
  Flame,
  RotateCcw,
  RefreshCw,
  Wifi,
  WifiOff,
  AlertTriangle,
} from "lucide-react";

type KdsColumnKey = "confirmed" | "preparing" | "ready";

export default function KitchenDisplay() {
  const { accessToken, user } = useAuth();
  const { isConnected } = useSocket();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;
  const canUpdateOrders =
    hasPermission(user?.permissions || [], "orders:update") ||
    hasPermission(user?.permissions || [], "orders:update:status");

  const { soundEnabled, toggleSound, playChime } = useKitchenAudio();

  const [showAllDay, setShowAllDay] = useState(true);
  const [mobileAllDayOpen, setMobileAllDayOpen] = useState(false);
  const [recallSheetOpen, setRecallSheetOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<KdsColumnKey>("confirmed");
  const [stationFilter, setStationFilter] = useState<string>(() => {
    if (typeof window === "undefined" || !restaurantId) return "all";
    return window.localStorage.getItem(`kds_station_${restaurantId}`) || "all";
  });
  const [delayedOnly, setDelayedOnly] = useState(false);
  const [updatingOrderId, setUpdatingOrderId] = useState<string | null>(null);
  const [updatingItemId, setUpdatingItemId] = useState<string | null>(null);
  const [newOrderFlashIds, setNewOrderFlashIds] = useState<Set<string>>(new Set());
  const [, setTick] = useState(0);

  const seenConfirmedIdsRef = useRef<Set<string> | null>(null);
  const wasConnectedRef = useRef<boolean>(isConnected);

  useEffect(() => {
    if (typeof window !== "undefined" && restaurantId) {
      window.localStorage.setItem(`kds_station_${restaurantId}`, stationFilter);
    }
  }, [restaurantId, stationFilter]);

  // Keep elapsed timers fresh every 15s
  useEffect(() => {
    const interval = setInterval(() => setTick((t) => t + 1), 15000);
    return () => clearInterval(interval);
  }, []);

  const {
    data: orders = [],
    isLoading,
    isFetching,
    refetch,
  } = useQuery<KdsOrder[]>({
    queryKey: ["/api/restaurants", restaurantId, "orders", "kitchen"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/live`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      const list: KdsOrder[] = Array.isArray(data.orders) ? data.orders : [];
      return list.filter((o) =>
        ["confirmed", "preparing", "ready", "served"].includes(o.status)
      );
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 3000,
  });

  const { data: kdsMetrics } = useQuery<KdsPerformanceMetrics | null>({
    queryKey: ["/api/restaurants", restaurantId, "kds", "metrics"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/kds/metrics?windowHours=24`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.metrics ?? null;
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 30000,
  });

  // Immediately resync live queue when Socket.IO reconnects after a disconnect
  useEffect(() => {
    if (!wasConnectedRef.current && isConnected && restaurantId && accessToken) {
      refetch();
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected, restaurantId, accessToken, refetch]);

  // Detect newly arrived confirmed orders for audio + visual alert
  useEffect(() => {
    const confirmedIds = orders
      .filter((o) => o.status === "confirmed")
      .map((o) => o.id);

    if (seenConfirmedIdsRef.current === null) {
      seenConfirmedIdsRef.current = new Set(confirmedIds);
      return;
    }

    const newlyArrived = confirmedIds.filter(
      (id) => !seenConfirmedIdsRef.current!.has(id)
    );

    if (newlyArrived.length > 0) {
      newlyArrived.forEach((id) => seenConfirmedIdsRef.current!.add(id));
      playChime();
      setNewOrderFlashIds((prev) => {
        const next = new Set(prev);
        newlyArrived.forEach((id) => next.add(id));
        return next;
      });
      const timer = setTimeout(() => {
        setNewOrderFlashIds((prev) => {
          const next = new Set(prev);
          newlyArrived.forEach((id) => next.delete(id));
          return next;
        });
      }, 4500);
      return () => clearTimeout(timer);
    }
  }, [orders, playChime]);

  const updateStatusMutation = useMutation({
    mutationFn: async ({
      orderId,
      status,
      notes,
    }: {
      orderId: string;
      status: string;
      notes?: string;
    }) => {
      setUpdatingOrderId(orderId);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
          body: JSON.stringify({ status, notes }),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to update status");
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "orders"],
      });
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "stats"],
      });
      toast({
        title:
          vars.status === "preparing" && vars.notes
            ? "Ticket recalled to Preparing"
            : `Order marked ${vars.status}`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Update failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      setUpdatingOrderId(null);
    },
  });

  const toggleItemMutation = useMutation({
    mutationFn: async ({
      orderId,
      item,
    }: {
      orderId: string;
      item: KdsOrderItem;
    }) => {
      setUpdatingItemId(item.id);
      const nextStatus = item.status === "ready" ? "pending" : "ready";
      const res = await fetch(
        `/api/restaurants/${restaurantId}/orders/${orderId}/items/${item.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
          body: JSON.stringify({ status: nextStatus }),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to update item");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "orders"],
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Item update failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      setUpdatingItemId(null);
    },
  });

  const updatePriorityMutation = useMutation({
    mutationFn: async ({
      orderId,
      priority,
    }: {
      orderId: string;
      priority: OrderPriority;
    }) => {
      setUpdatingOrderId(orderId);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/orders/${orderId}/priority`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
          body: JSON.stringify({ priority }),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to update priority");
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "orders"],
      });
      toast({
        title: vars.priority === "rush" ? "Ticket marked as Rush" : "Ticket priority updated",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Priority update failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      setUpdatingOrderId(null);
    },
  });

  const bumpStationMutation = useMutation({
    mutationFn: async ({
      orderId,
      station,
    }: {
      orderId: string;
      station: string;
    }) => {
      setUpdatingOrderId(orderId);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/orders/${orderId}/stations/${encodeURIComponent(station)}/ready`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to bump station items");
      }
      return res.json();
    },
    onSuccess: (data, vars) => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "orders"],
      });
      toast({
        title: `${getKitchenStationLabel(vars.station)} ready`,
        description: `${data.updatedCount || 0} item(s) marked ready`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Station update failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      setUpdatingOrderId(null);
    },
  });

  const courseActionMutation = useMutation({
    mutationFn: async ({
      orderId,
      course,
      action,
    }: {
      orderId: string;
      course: KdsCourse;
      action: "hold" | "fire";
    }) => {
      setUpdatingOrderId(orderId);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/orders/${orderId}/courses/${course}/${action}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || `Failed to ${action} course`);
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "orders"],
      });
      toast({
        title:
          vars.action === "fire"
            ? `${KDS_COURSE_LABELS[vars.course]} fired to kitchen`
            : `${KDS_COURSE_LABELS[vars.course]} placed on hold`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Course update failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      setUpdatingOrderId(null);
    },
  });

  const handoffMutation = useMutation({
    mutationFn: async (orderId: string) => {
      setUpdatingOrderId(orderId);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/orders/${orderId}/handoff`,
        {
          method: "POST",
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
        throw new Error(err.error || err.message || "Failed to hand off order");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "orders"],
      });
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "kds", "metrics"],
      });
      toast({ title: "Ticket handed off to runner" });
    },
    onError: (error: Error) => {
      toast({
        title: "Runner handoff failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      setUpdatingOrderId(null);
    },
  });

  const availableStations = useMemo(() => {
    const stations = new Set<string>(["all"]);
    for (const order of orders) {
      for (const item of order.items || []) {
        stations.add(normalizeKitchenStation(item.kitchenStation));
      }
    }
    if (stationFilter !== "all") {
      stations.add(stationFilter);
    }
    return Array.from(stations);
  }, [orders, stationFilter]);

  const delayedOrders = useMemo(
    () =>
      orders
        .filter(
          (o) =>
            ["confirmed", "preparing"].includes(o.status) &&
            computeTicketPrepMetrics(o).isDelayed
        )
        .sort(
          (a, b) =>
            computeTicketPrepMetrics(b).overdueMinutes -
            computeTicketPrepMetrics(a).overdueMinutes
        ),
    [orders]
  );
  const delayedOrdersCount = delayedOrders.length;
  const mostDelayedTicket = delayedOrders[0] || null;

  const visibleOrders = useMemo(() => {
    const stationScoped = filterKdsTicketsByStation(orders, stationFilter);
    const delayScoped = delayedOnly
      ? stationScoped.filter((o) => computeTicketPrepMetrics(o).isDelayed)
      : stationScoped;
    return sortKdsTickets(delayScoped);
  }, [orders, stationFilter, delayedOnly]);

  const confirmedOrders = useMemo(
    () => visibleOrders.filter((o) => o.status === "confirmed"),
    [visibleOrders]
  );
  const preparingOrders = useMemo(
    () => visibleOrders.filter((o) => o.status === "preparing"),
    [visibleOrders]
  );
  const readyOrders = useMemo(
    () => visibleOrders.filter((o) => o.status === "ready"),
    [visibleOrders]
  );
  const servedOrders = useMemo(
    () => orders.filter((o) => o.status === "served"),
    [orders]
  );

  const columns: Array<{
    key: KdsColumnKey;
    title: string;
    orders: KdsOrder[];
    icon: typeof AlertCircle;
    iconClass: string;
    emptyText: string;
  }> = [
    {
      key: "confirmed",
      title: "New Orders",
      orders: confirmedOrders,
      icon: AlertCircle,
      iconClass: "text-status-warning",
      emptyText: "No new tickets waiting",
    },
    {
      key: "preparing",
      title: "Preparing",
      orders: preparingOrders,
      icon: ChefHat,
      iconClass: "text-primary",
      emptyText: "No tickets in preparation",
    },
    {
      key: "ready",
      title: "Ready for Pickup",
      orders: readyOrders,
      icon: CheckCircle2,
      iconClass: "text-status-success",
      emptyText: "No completed tickets waiting",
    },
  ];

  const handleUpdateOrderStatus = (
    orderId: string,
    status: string,
    notes?: string
  ) => {
    if (updatingOrderId === orderId) return;
    updateStatusMutation.mutate({ orderId, status, notes });
  };

  const handleToggleItemReady = (orderId: string, item: KdsOrderItem) => {
    if (updatingItemId === item.id) return;
    toggleItemMutation.mutate({ orderId, item });
  };

  return (
    <div className="h-full flex flex-col bg-muted/25">
      {/* KDS Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-4 sm:px-6 py-3 shrink-0">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <ChefHat className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg sm:text-xl font-semibold tracking-tight" data-testid="text-page-title">
                Kitchen Display
              </h1>
              <StatusBadge tone="warning" className="tabular-nums">
                {confirmedOrders.length} New
              </StatusBadge>
              <StatusBadge tone="info" className="hidden sm:inline-flex tabular-nums">
                {preparingOrders.length} Prep
              </StatusBadge>
              <StatusBadge tone="success" className="hidden sm:inline-flex tabular-nums">
                {readyOrders.length} Ready
              </StatusBadge>
            </div>
            <p className="text-xs text-muted-foreground hidden sm:block">
              Tap items to check off prep progress · Live POS & QR queue
              {kdsMetrics && (
                <span className="ml-2 font-mono" data-testid="kds-metrics-summary">
                  · Avg Prep {kdsMetrics.avgPrepMinutes}m · Handoff {kdsMetrics.avgHandoffMinutes}m · {kdsMetrics.throughputPerHour}/hr
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <StatusBadge
            tone={isConnected ? "success" : "warning"}
            className="h-8 px-2.5 text-xs"
            data-testid="kds-connection-status"
          >
            {isConnected ? (
              <>
                <Wifi className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Live</span>
              </>
            ) : (
              <>
                <WifiOff className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Reconnecting</span>
              </>
            )}
          </StatusBadge>

          {delayedOrdersCount > 0 && (
            <Button
              type="button"
              variant={delayedOnly ? "destructive" : "outline"}
              size="sm"
              className="min-h-10 px-3 text-xs border-destructive/40 text-destructive hover:text-destructive"
              onClick={() => setDelayedOnly((v) => !v)}
              data-testid="button-kds-delayed-filter"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              <span>Delayed ({delayedOrdersCount})</span>
            </Button>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-10 px-3 text-xs"
            onClick={() => refetch()}
            disabled={isFetching}
            title="Refresh tickets"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
            <span className="hidden sm:inline">Refresh</span>
          </Button>

          <Button
            type="button"
            variant={soundEnabled ? "secondary" : "outline"}
            size="sm"
            className="min-h-10 px-3 text-xs"
            onClick={toggleSound}
            data-testid="button-kds-sound-toggle"
          >
            {soundEnabled ? (
              <>
                <Volume2 className="h-3.5 w-3.5 text-primary" />
                <span className="hidden sm:inline">Sound On</span>
              </>
            ) : (
              <>
                <VolumeX className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="hidden sm:inline">Muted</span>
              </>
            )}
          </Button>

          {servedOrders.length > 0 && canUpdateOrders && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={() => setRecallSheetOpen(true)}
              data-testid="button-kds-recall-served"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Recall ({servedOrders.length})</span>
            </Button>
          )}

          {/* Desktop All-Day toggle */}
          <Button
            type="button"
            variant={showAllDay ? "default" : "outline"}
            size="sm"
            className="hidden xl:inline-flex h-8 text-xs"
            onClick={() => setShowAllDay((v) => !v)}
            data-testid="button-kds-all-day-desktop"
          >
            <Flame className="h-3.5 w-3.5" />
            <span>All-Day Prep</span>
          </Button>

          {/* Tablet/Mobile All-Day trigger */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="xl:hidden h-8 text-xs"
            onClick={() => setMobileAllDayOpen(true)}
            data-testid="button-kds-all-day-mobile"
          >
            <Flame className="h-3.5 w-3.5 text-primary" />
            <span>All-Day</span>
          </Button>
        </div>
      </div>

      {/* Station Filter Bar */}
      {availableStations.length > 2 && (
        <div className="flex items-center gap-1.5 overflow-x-auto border-b bg-background/80 px-4 sm:px-6 py-2 shrink-0">
          {availableStations.map((station) => {
            const active = stationFilter === station;
            return (
              <Button
                key={station}
                type="button"
                size="sm"
                variant={active ? "default" : "outline"}
                className="min-h-10 px-3.5 text-xs shrink-0"
                onClick={() => setStationFilter(station)}
                data-testid={`button-kds-station-${station}`}
              >
                {getKitchenStationLabel(station)}
              </Button>
            );
          })}
        </div>
      )}

      {/* Delayed Tickets Alert Banner */}
      {delayedOrdersCount > 0 && mostDelayedTicket && (
        <div
          className="flex items-center justify-between gap-3 border-b bg-destructive/10 px-4 sm:px-6 py-2 text-xs text-destructive shrink-0"
          data-testid="kds-delayed-banner"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="font-medium truncate">
              {delayedOrdersCount} delayed {delayedOrdersCount === 1 ? "ticket" : "tickets"} ·
              Oldest #{mostDelayedTicket.displayNumber || mostDelayedTicket.orderNumber} (
              {computeTicketPrepMetrics(mostDelayedTicket).ageMinutes}m elapsed)
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant={delayedOnly ? "destructive" : "outline"}
            className="h-7 text-xs shrink-0 border-destructive/40"
            onClick={() => setDelayedOnly((v) => !v)}
          >
            {delayedOnly ? "Show All" : "Focus Delayed"}
          </Button>
        </div>
      )}

      {/* Tablet / Mobile Column Switcher */}
      <div className="lg:hidden border-b bg-background px-4 py-2 shrink-0">
        <div className="grid grid-cols-3 gap-1.5 rounded-lg bg-muted p-1">
          {columns.map((col) => {
            const active = mobileTab === col.key;
            return (
              <button
                key={col.key}
                type="button"
                onClick={() => setMobileTab(col.key)}
                className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition-all ${
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground"
                }`}
              >
                <span className="truncate">{col.title.split(" ")[0]}</span>
                <Badge
                  variant={active ? "default" : "secondary"}
                  className="h-4 px-1 text-[10px] tabular-nums no-default-active-elevate"
                >
                  {col.orders.length}
                </Badge>
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Board + All-Day Sidebar */}
      {isLoading ? (
        <div className="flex-1 grid gap-4 p-4 sm:p-6 lg:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-full min-h-[300px] w-full rounded-xl" />
          ))}
        </div>
      ) : (
        <div className="flex-1 flex overflow-hidden p-4 sm:p-5 gap-4">
          {/* Desktop 3-column board / Mobile active column */}
          <div className="flex-1 grid gap-4 lg:grid-cols-3 overflow-hidden">
            {columns.map((col) => {
              const isVisibleMobile = mobileTab === col.key;
              return (
                <section
                  key={col.key}
                  className={`${
                    isVisibleMobile ? "flex" : "hidden lg:flex"
                  } flex-col rounded-xl border bg-background/70 overflow-hidden`}
                >
                  <div className="flex items-center justify-between gap-2 border-b bg-card px-4 py-3 shrink-0">
                    <div className="flex items-center gap-2">
                      <col.icon className={`h-4 w-4 ${col.iconClass}`} />
                      <h2 className="font-semibold text-sm">{col.title}</h2>
                    </div>
                    <Badge
                      variant="secondary"
                      className="tabular-nums text-xs no-default-active-elevate"
                    >
                      {col.orders.length}
                    </Badge>
                  </div>

                  <ScrollArea className="flex-1 min-w-0 p-3 [&>div>div]:!block">
                    {col.orders.length > 0 ? (
                      <div className="space-y-3 pb-4">
                        {col.orders.map((order) => (
                          <KdsTicketCard
                            key={order.id}
                            order={order}
                            canUpdate={canUpdateOrders}
                            isUpdatingOrder={updatingOrderId === order.id}
                            updatingItemId={updatingItemId}
                            isHighlighted={newOrderFlashIds.has(order.id)}
                            activeStation={stationFilter}
                            onUpdateStatus={handleUpdateOrderStatus}
                            onToggleItemReady={handleToggleItemReady}
                            onTogglePriority={(orderId, priority) =>
                              updatePriorityMutation.mutate({ orderId, priority })
                            }
                            onBumpStationReady={(orderId, station) =>
                              bumpStationMutation.mutate({ orderId, station })
                            }
                            onCourseAction={(orderId, course, action) =>
                              courseActionMutation.mutate({ orderId, course, action })
                            }
                            onRunnerHandoff={(orderId) => handoffMutation.mutate(orderId)}
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
                        <col.icon className="h-8 w-8 mb-2 opacity-25" />
                        <p className="text-sm">{col.emptyText}</p>
                      </div>
                    )}
                  </ScrollArea>
                </section>
              );
            })}
          </div>

          {/* Desktop All-Day Summary Sidebar */}
          {showAllDay && (
            <aside className="hidden xl:block w-72 shrink-0 h-full">
              <KdsAllDaySummary orders={orders} activeStation={stationFilter} />
            </aside>
          )}
        </div>
      )}

      {/* Tablet/Mobile All-Day Summary Sheet */}
      <Sheet open={mobileAllDayOpen} onOpenChange={setMobileAllDayOpen}>
        <SheetContent side="right" className="w-80 sm:w-96 p-0 flex flex-col">
          <SheetHeader className="sr-only">
            <SheetTitle>All-Day Prep Summary</SheetTitle>
          </SheetHeader>
          <KdsAllDaySummary orders={orders} activeStation={stationFilter} />
        </SheetContent>
      </Sheet>

      {/* Recall Served Orders Sheet */}
      <Sheet open={recallSheetOpen} onOpenChange={setRecallSheetOpen}>
        <SheetContent side="right" className="w-80 sm:w-96 flex flex-col">
          <SheetHeader>
            <SheetTitle>Recall Served Tickets</SheetTitle>
          </SheetHeader>
          <ScrollArea className="flex-1 mt-4">
            {servedOrders.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">
                No served tickets available to recall
              </p>
            ) : (
              <div className="space-y-3 pr-2">
                {servedOrders.map((order) => (
                  <div
                    key={order.id}
                    className="rounded-xl border bg-card p-3.5 space-y-2.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold">
                        #{order.displayNumber || order.orderNumber}
                      </span>
                      <Badge variant="secondary" className="text-xs">
                        {order.tableNumber ? `Table ${order.tableNumber}` : order.customerName || "Counter"}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {order.items?.length || 0} item(s) · {order.orderType.replace("_", "-")}
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full"
                      disabled={updatingOrderId === order.id}
                      onClick={() => {
                        handleUpdateOrderStatus(order.id, "preparing", "Recalled from Served");
                        setRecallSheetOpen(false);
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Recall to Preparing
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </SheetContent>
      </Sheet>
    </div>
  );
}
