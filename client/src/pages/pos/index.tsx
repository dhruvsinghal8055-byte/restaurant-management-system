import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { useAuth } from "@/lib/auth";
import { getCurrencySymbol } from "@/lib/currency";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Grid3X3,
  Users,
  Plus,
  ClipboardList,
  Clock,
  Receipt,
  QrCode,
  Monitor,
  UtensilsCrossed,
} from "lucide-react";

interface Table {
  id: string;
  number: string;
  capacity: number;
  status: string;
}

interface Order {
  id: string;
  orderNumber: string;
  displayNumber?: number | null;
  status: string;
  total: string;
  paidAmount?: string;
  tableId: string | null;
  source?: string;
  customerName?: string | null;
  createdAt?: string;
}

function parseUTCDate(dateString?: string): Date {
  if (!dateString) return new Date();
  let s = dateString.trim();
  if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
    s = s.replace(" ", "T") + "Z";
  }
  return new Date(s);
}

function formatElapsed(dateString?: string): string {
  if (!dateString) return "";
  const diffMs = Date.now() - parseUTCDate(dateString).getTime();
  const mins = Math.max(0, Math.floor(diffMs / 60000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export default function POSHome() {
  const { accessToken, user } = useAuth();
  const restaurantId = user?.restaurantId;
  const sym = getCurrencySymbol(user?.currency || "INR");

  const [selectedTable, setSelectedTable] = useState<Table | null>(null);
  const [orderDialogOpen, setOrderDialogOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<"all" | "available" | "occupied" | "reserved">("all");

  const { data: tables, isLoading: loadingTables } = useQuery<Table[]>({
    queryKey: ["/api/restaurants", restaurantId, "tables"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/tables`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch tables");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 10000,
  });

  const { data: activeOrders } = useQuery<Order[]>({
    queryKey: ["/api/restaurants", restaurantId, "orders", "live", "tables-view"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/live`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data.orders) ? data.orders : Array.isArray(data) ? data : [];
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 10000,
  });

  const getTableOrder = (tableId: string) => {
    return activeOrders?.find((o) => o.tableId === tableId);
  };

  const getTableStatus = (table: Table): "available" | "occupied" | "reserved" => {
    const orders = Array.isArray(activeOrders) ? activeOrders : [];
    const hasOrder = orders.some((o) => o.tableId === table.id);
    if (hasOrder) return "occupied";
    if (table.status === "occupied" || table.status === "reserved") return table.status;
    return "available";
  };

  const counts = useMemo(() => {
    const list = tables || [];
    return {
      all: list.length,
      available: list.filter((t) => getTableStatus(t) === "available").length,
      occupied: list.filter((t) => getTableStatus(t) === "occupied").length,
      reserved: list.filter((t) => getTableStatus(t) === "reserved").length,
    };
  }, [tables, activeOrders]);

  const filteredTables = useMemo(() => {
    if (!tables) return [];
    if (statusFilter === "all") return tables;
    return tables.filter((t) => getTableStatus(t) === statusFilter);
  }, [tables, activeOrders, statusFilter]);

  const getStatusCardStyle = (status: "available" | "occupied" | "reserved") => {
    switch (status) {
      case "available":
        return "border-status-success/35 bg-card hover:border-status-success hover:shadow-md";
      case "occupied":
        return "border-status-warning/50 bg-status-warning-subtle/40 hover:border-status-warning hover:shadow-md";
      case "reserved":
        return "border-status-info/45 bg-status-info-subtle/40 hover:border-status-info hover:shadow-md";
    }
  };

  const getStatusTone = (status: "available" | "occupied" | "reserved") => {
    switch (status) {
      case "available":
        return "success" as const;
      case "occupied":
        return "warning" as const;
      case "reserved":
        return "info" as const;
    }
  };

  const handleTableClick = (table: Table) => {
    setSelectedTable(table);
    setOrderDialogOpen(true);
  };

  const selectedOrder = selectedTable ? getTableOrder(selectedTable.id) : undefined;

  return (
    <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto">
      <PageHeader
        breadcrumbs={[{ label: "POS" }, { label: "Floor & Tables" }]}
        title="Floor & Tables"
        description="Tap any table to start an order, add items, or settle the bill"
        actions={
          <Link href="/pos/orders?new=true&type=takeaway">
            <Button className="min-h-11 px-5" data-testid="button-quick-new-order">
              <Plus className="h-4 w-4" />
              New Takeaway / Counter
            </Button>
          </Link>
        }
      />

      {/* Filter & Occupancy Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-2.5 shadow-2xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { key: "all", label: "All Tables", count: counts.all },
              { key: "available", label: "Available", count: counts.available },
              { key: "occupied", label: "Occupied", count: counts.occupied },
              { key: "reserved", label: "Reserved", count: counts.reserved },
            ] as const
          ).map((tab) => (
            <Button
              key={tab.key}
              variant={statusFilter === tab.key ? "default" : "ghost"}
              size="sm"
              className="min-h-11 rounded-lg px-3.5"
              onClick={() => setStatusFilter(tab.key)}
              data-testid={`filter-tables-${tab.key}`}
            >
              <span>{tab.label}</span>
              <Badge
                variant={statusFilter === tab.key ? "secondary" : "outline"}
                className="ml-1.5 h-5 px-1.5 text-[11px] tabular-nums no-default-active-elevate"
              >
                {tab.count}
              </Badge>
            </Button>
          ))}
        </div>

        <div className="hidden sm:flex items-center gap-3 px-2 text-xs text-muted-foreground">
          <StatusBadge tone="success">Available</StatusBadge>
          <StatusBadge tone="warning">Occupied</StatusBadge>
          <StatusBadge tone="info">Reserved</StatusBadge>
        </div>
      </div>

      {/* Table Grid */}
      {loadingTables ? (
        <div className="grid gap-3.5 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <Skeleton key={i} className="h-36 w-full rounded-xl" />
          ))}
        </div>
      ) : filteredTables.length > 0 ? (
        <div className="grid gap-3.5 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {filteredTables.map((table) => {
            const status = getTableStatus(table);
            const order = getTableOrder(table.id);
            const elapsed = order?.createdAt ? formatElapsed(order.createdAt) : "";
            return (
              <button
                type="button"
                key={table.id}
                onClick={() => handleTableClick(table)}
                data-testid={`table-${table.id}`}
                className={`group relative flex flex-col justify-between rounded-xl border-2 p-4 text-left transition-all duration-150 active:scale-[0.98] min-h-[144px] ${getStatusCardStyle(
                  status
                )}`}
              >
                <div className="flex items-start justify-between gap-2 w-full">
                  <div>
                    <p className="text-base font-bold tracking-tight text-foreground">
                      Table {table.number}
                    </p>
                    <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                      <Users className="h-3 w-3" />
                      {table.capacity} seats
                    </p>
                  </div>
                  <StatusBadge tone={getStatusTone(status)} className="capitalize text-[11px] px-2 py-0.5">
                    {status}
                  </StatusBadge>
                </div>

                {order ? (
                  <div className="mt-3 pt-2.5 border-t border-border/60 w-full space-y-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-mono font-medium text-muted-foreground">
                        #{order.displayNumber || order.orderNumber}
                      </span>
                      {elapsed && (
                        <span className="flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
                          <Clock className="h-3 w-3" />
                          {elapsed}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-base font-bold text-foreground tabular-nums">
                        {sym}
                        {parseFloat(order.total || "0").toFixed(2)}
                      </span>
                      <Badge
                        variant="secondary"
                        className="text-[10px] capitalize px-1.5 py-0 h-5 no-default-active-elevate"
                      >
                        {order.status}
                      </Badge>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 pt-2.5 border-t border-border/40 w-full flex items-center justify-between text-xs text-muted-foreground">
                    <span>Tap to seat</span>
                    <Plus className="h-3.5 w-3.5 opacity-60 group-hover:opacity-100 transition-opacity" />
                  </div>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted mb-3">
              <Grid3X3 className="h-6 w-6 text-muted-foreground" />
            </div>
            <h3 className="text-lg font-semibold">
              {tables && tables.length > 0 ? "No tables match this filter" : "No tables configured"}
            </h3>
            <p className="text-sm text-muted-foreground mt-1 max-w-sm">
              {tables && tables.length > 0
                ? "Switch the status filter above to see all tables."
                : "Add dining tables in the Restaurant Dashboard first."}
            </p>
            {(!tables || tables.length === 0) && (
              <Link href="/dashboard/tables">
                <Button className="mt-4">
                  <Plus className="h-4 w-4" />
                  Add Tables
                </Button>
              </Link>
            )}
          </CardContent>
        </Card>
      )}

      {/* Table Action Dialog */}
      <Dialog open={orderDialogOpen} onOpenChange={setOrderDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span>Table {selectedTable?.number}</span>
              {selectedTable && (
                <StatusBadge tone={getStatusTone(getTableStatus(selectedTable))} className="capitalize">
                  {getTableStatus(selectedTable)}
                </StatusBadge>
              )}
            </DialogTitle>
            <DialogDescription>
              {selectedTable ? `${selectedTable.capacity} seats capacity` : ""}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {selectedTable && selectedOrder ? (
              <div className="space-y-4">
                <div className="rounded-xl border bg-muted/40 p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                      Running Order
                    </span>
                    <div className="flex items-center gap-1.5">
                      {selectedOrder.source === "qr" ? (
                        <Badge variant="outline" className="text-[11px] gap-1 no-default-active-elevate">
                          <QrCode className="h-3 w-3" /> QR
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[11px] gap-1 no-default-active-elevate">
                          <Monitor className="h-3 w-3" /> POS
                        </Badge>
                      )}
                      <Badge variant="secondary" className="capitalize text-[11px] no-default-active-elevate">
                        {selectedOrder.status}
                      </Badge>
                    </div>
                  </div>

                  <div className="flex items-baseline justify-between">
                    <p className="text-lg font-bold font-mono">
                      #{selectedOrder.displayNumber || selectedOrder.orderNumber}
                    </p>
                    <p className="text-2xl font-bold tabular-nums text-primary">
                      {sym}
                      {parseFloat(selectedOrder.total || "0").toFixed(2)}
                    </p>
                  </div>

                  {selectedOrder.createdAt && (
                    <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                      <Clock className="h-3.5 w-3.5" />
                      Seated {formatElapsed(selectedOrder.createdAt)} ago
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <Link href={`/pos/orders?order=${selectedOrder.id}`} className="w-full">
                    <Button className="w-full" data-testid="button-view-order">
                      <ClipboardList className="h-4 w-4" />
                      Manage Order
                    </Button>
                  </Link>
                  <Link href={`/pos/orders?table=${selectedTable.id}&new=true`} className="w-full">
                    <Button variant="outline" className="w-full" data-testid="button-new-table-order">
                      <UtensilsCrossed className="h-4 w-4" />
                      New Order
                    </Button>
                  </Link>
                </div>
                <Link href="/pos/payments" className="block">
                  <Button variant="secondary" className="w-full" data-testid="button-table-settle">
                    <Receipt className="h-4 w-4" />
                    Go to Billing & Payments
                  </Button>
                </Link>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="rounded-xl border border-dashed bg-muted/20 py-8 text-center">
                  <UtensilsCrossed className="h-8 w-8 mx-auto text-muted-foreground/60 mb-2" />
                  <p className="text-sm font-medium">Table is available</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Start a dine-in ticket for Table {selectedTable?.number}
                  </p>
                </div>
                <Link href={`/pos/orders?table=${selectedTable?.id}&new=true&type=dine_in`}>
                  <Button className="w-full" size="lg" data-testid="button-new-order">
                    <Plus className="h-4 w-4" />
                    Start Dine-In Order
                  </Button>
                </Link>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
