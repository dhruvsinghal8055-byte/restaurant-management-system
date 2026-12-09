import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAuth } from "@/lib/auth";
import { DEFAULT_CURRENCY_CODE, formatPrice, getCurrencySymbol } from "@/lib/currency";
import { INVENTORY_UNIT_OPTIONS } from "@shared/inventory-units";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { PurchasingTabs, type ReorderPrefillRequest, type SupplierRecord } from "@/components/inventory/purchasing-tabs";
import { WasteTab } from "@/components/inventory/waste-tab";
import { StocktakeTab } from "@/components/inventory/stocktake-tab";
import { InventoryReportsTab } from "@/components/inventory/reports-tab";
import {
  Package,
  Plus,
  Pencil,
  Trash2,
  Loader2,
  AlertTriangle,
  TrendingDown,
  DollarSign,
  CheckCircle2,
  ArrowUpCircle,
  ArrowDownCircle,
  Search,
  ShoppingCart,
  FlaskConical,
  Boxes,
  ClipboardList,
  BarChart3,
} from "lucide-react";
import { BatchesTab } from "@/components/inventory/batches-tab";
import { ProcurementAnalyticsTab } from "@/components/inventory/procurement-analytics-tab";

// ─── Types ───────────────────────────────────────────────────────────────────

interface InventoryItem {
  id: string;
  name: string;
  description: string | null;
  sku: string | null;
  unit: string;
  currentStock: string;
  minStockLevel: string;
  maxStockLevel: string | null;
  costPerUnit: string;
  supplier: string | null;
  supplierId?: string | null;
  storageLocation: string | null;
  isActive: boolean;
}

interface InventoryTransaction {
  id: string;
  inventoryItemId: string;
  type: string;
  quantity: string;
  costPerUnit: string | null;
  // totalCost: string | null;
  notes: string | null;
  createdAt: string;
}

interface InventoryAlert {
  id: string;
  inventoryItemId: string;
  alertType: string;
  isResolved: boolean;
  createdAt: string;
}

interface Summary {
  totalItems: number;
  lowStockCount: number;
  outOfStockCount: number;
  activeAlertsCount: number;
  totalStockValue: string;
}

// ─── Zod Schemas ────────────────────────────────────────────────────────────��

const itemSchema = z.object({
  name: z.string().min(1, "Name is required"),
  description: z.string().optional(),
  sku: z.string().optional(),
  unit: z.string().min(1, "Unit is required"),
  currentStock: z.string().min(1, "Current stock is required"),
  minStockLevel: z.string().min(1, "Min stock level is required"),
  maxStockLevel: z.string().optional(),
  costPerUnit: z.string().min(1, "Cost per unit is required"),
  supplier: z.string().optional(),
  supplierId: z.string().optional(),
  storageLocation: z.string().optional(),
});

const transactionSchema = z.object({
  inventoryItemId: z.string().min(1, "Please select an item"),
  type: z.enum(["purchase", "usage", "waste", "adjustment", "return"]),
  quantity: z.string().min(1, "Quantity is required"),
  costPerUnit: z.string().optional(),
  notes: z.string().optional(),
});

// ─── Helper ───────────────────────────────────────────────────────────────────

function getStockStatus(item: InventoryItem) {
  const current = parseFloat(item.currentStock ?? "0");
  const min = parseFloat(item.minStockLevel ?? "0");
  if (current <= 0) return { label: "Out of Stock", color: "bg-red-500/10 text-red-600 dark:text-red-400" };
  if (current <= min) return { label: "Low Stock", color: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400" };
  return { label: "In Stock", color: "bg-green-500/10 text-green-600 dark:text-green-400" };
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function InventoryPage() {
  const { accessToken, user } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;
  const sym = getCurrencySymbol(user?.currency || "INR");

  const [itemDialogOpen, setItemDialogOpen] = useState(false);
  const [txDialogOpen, setTxDialogOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [deleteConfirmItem, setDeleteConfirmItem] = useState<InventoryItem | null>(null);

  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  // ── Queries ────────────────────────────────────────────────────────────────

  const { data: items, isLoading: loadingItems } = useQuery<InventoryItem[]>({
    queryKey: ["/api/restaurants", restaurantId, "inventory"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch inventory");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: summary } = useQuery<Summary>({
    queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory/summary`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch summary");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: transactions, isLoading: loadingTx } = useQuery<InventoryTransaction[]>({
    queryKey: ["/api/restaurants", restaurantId, "inventory-transactions"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-transactions`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch transactions");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: alerts, isLoading: loadingAlerts } = useQuery<InventoryAlert[]>({
    queryKey: ["/api/restaurants", restaurantId, "inventory-alerts"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-alerts?unresolved=true`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch alerts");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: suppliersList = [] } = useQuery<SupplierRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "suppliers"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/suppliers`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch suppliers");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  // ── Mutations ──────────────────────────────────────────────────────────────

  const saveItemMutation = useMutation({
    mutationFn: async (data: z.infer<typeof itemSchema>) => {
      const url = editingItem
        ? `/api/restaurants/${restaurantId}/inventory/${editingItem.id}`
        : `/api/restaurants/${restaurantId}/inventory`;
      const res = await fetch(url, {
        method: editingItem ? "PATCH" : "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error("Failed to save item");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
      setItemDialogOpen(false);
      setEditingItem(null);
      itemForm.reset();
      toast({ title: editingItem ? "Item updated" : "Item created" });
    },
    onError: (e) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const deleteItemMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory/${id}`, {
        method: "DELETE",
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to delete item");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
      setDeleteConfirmItem(null);
      toast({ title: "Item deleted" });
    },
    onError: (e) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const logTransactionMutation = useMutation({
    mutationFn: async (data: z.infer<typeof transactionSchema>) => {
      // For usage/waste, store as negative quantity
      const isOutgoing = data.type === "usage" || data.type === "waste";
      const quantity = isOutgoing
        ? (-Math.abs(parseFloat(data.quantity))).toString()
        : Math.abs(parseFloat(data.quantity)).toString();

      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-transactions`, {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ ...data, quantity }),
      });
      if (!res.ok) throw new Error("Failed to log transaction");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-transactions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-alerts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
      setTxDialogOpen(false);
      txForm.reset();
      toast({ title: "Transaction logged" });
    },
    onError: (e) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const resolveAlertMutation = useMutation({
    mutationFn: async (alertId: string) => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/inventory-alerts/${alertId}/resolve`,
        { method: "PATCH", headers: authHeaders, credentials: "include" }
      );
      if (!res.ok) throw new Error("Failed to resolve alert");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-alerts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
      toast({ title: "Alert resolved" });
    },
    onError: (e) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // ── Forms ──────────────────────────────────────────────────────────────────

  const itemForm = useForm<z.infer<typeof itemSchema>>({
    resolver: zodResolver(itemSchema),
    defaultValues: {
      name: "", description: "", sku: "", unit: "pcs",
      currentStock: "0", minStockLevel: "0", maxStockLevel: "",
      costPerUnit: "0.00", supplier: "", supplierId: "", storageLocation: "",
    },
  });

  const txForm = useForm<z.infer<typeof transactionSchema>>({
    resolver: zodResolver(transactionSchema),
    defaultValues: {
      inventoryItemId: "", type: "purchase", quantity: "", costPerUnit: "", notes: "",
    },
  });

  const openEditDialog = (item: InventoryItem) => {
    setEditingItem(item);
    itemForm.reset({
      name: item.name,
      description: item.description ?? "",
      sku: item.sku ?? "",
      unit: item.unit,
      currentStock: item.currentStock,
      minStockLevel: item.minStockLevel,
      maxStockLevel: item.maxStockLevel ?? "",
      costPerUnit: item.costPerUnit,
      supplier: item.supplier ?? "",
      supplierId: item.supplierId ?? "",
      storageLocation: item.storageLocation ?? "",
    });
    setItemDialogOpen(true);
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  const [activeTab, setActiveTab] = useState<string>("items");
  const [itemSearch, setItemSearch] = useState("");
  const [stockFilter, setStockFilter] = useState<"all" | "low" | "out" | "healthy">("all");
  const [reorderRequest, setReorderRequest] = useState<ReorderPrefillRequest | null>(null);

  const inventoryGroups = [
    {
      id: "stock",
      label: "Stock & Alerts",
      icon: Boxes,
      tabs: ["items", "alerts"],
    },
    {
      id: "purchasing",
      label: "Purchasing",
      icon: ShoppingCart,
      tabs: ["purchase-orders", "suppliers"],
    },
    {
      id: "operations",
      label: "Operations",
      icon: ClipboardList,
      tabs: ["stocktake", "waste"],
    },
    {
      id: "insights",
      label: "Valuation & Ledger",
      icon: BarChart3,
      tabs: ["reports", "transactions"],
    },
  ] as const;

  const activeGroup =
    inventoryGroups.find((g) => (g.tabs as readonly string[]).includes(activeTab)) ||
    inventoryGroups[0];

  const triggerReorder = (item: InventoryItem) => {
    const curr = parseFloat(item.currentStock);
    const min = parseFloat(item.minStockLevel);
    const suggestedQty = Math.max(1, min > 0 ? Math.ceil(min * 2 - curr) : 10);
    setReorderRequest({
      inventoryItemId: item.id,
      quantityOrdered: suggestedQty.toFixed(2),
      unitCost: parseFloat(item.costPerUnit || "0").toFixed(2),
      supplierId: item.supplierId ?? null,
      nonce: Date.now(),
    });
    setActiveTab("purchase-orders");
  };

  const filteredItems = useMemo(() => {
    const list = items || [];
    const q = itemSearch.trim().toLowerCase();
    return list.filter((item) => {
      const curr = parseFloat(item.currentStock);
      const min = parseFloat(item.minStockLevel);
      const isOut = curr <= 0;
      const isLow = curr > 0 && curr <= min;
      if (stockFilter === "out" && !isOut) return false;
      if (stockFilter === "low" && !isLow) return false;
      if (stockFilter === "healthy" && (isOut || isLow)) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.sku && item.sku.toLowerCase().includes(q)) ||
        (item.supplier && item.supplier.toLowerCase().includes(q)) ||
        (item.storageLocation && item.storageLocation.toLowerCase().includes(q))
      );
    });
  }, [items, itemSearch, stockFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        title={<span data-testid="text-page-title">Inventory & Purchasing</span>}
        description="Track stock levels, manage suppliers & POs, log waste, and reconcile stocktakes"
        actions={
          <>
            <Link href="/dashboard/recipe-costing">
              <Button variant="outline" size="sm">
                <FlaskConical className="h-4 w-4" />
                Recipe Costing
              </Button>
            </Link>
            <Button variant="outline" onClick={() => setTxDialogOpen(true)}>
              <ArrowUpCircle className="h-4 w-4" />
              Log Transaction
            </Button>
            <Button onClick={() => { setEditingItem(null); itemForm.reset(); setItemDialogOpen(true); }}>
              <Plus className="h-4 w-4" />
              Add Item
            </Button>
          </>
        }
      />

      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Total Items</CardTitle>
            <Package className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums">{summary?.totalItems ?? "—"}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Low Stock</CardTitle>
            <TrendingDown className="h-4 w-4 text-status-warning" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums text-status-warning">{summary?.lowStockCount ?? "—"}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Active Alerts</CardTitle>
            <AlertTriangle className="h-4 w-4 text-status-danger" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums text-status-danger">{summary?.activeAlertsCount ?? "—"}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Stock Value</CardTitle>
            <DollarSign className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums">{formatPrice(summary?.totalStockValue ?? "0.00", user?.currency || DEFAULT_CURRENCY_CODE)}</p>
          </CardContent>
        </Card>
      </div>

      {/* Grouped Navigation + Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <div className="flex flex-col gap-3 rounded-xl border bg-card p-3 shadow-2xs">
          {/* Primary Section Group Pills */}
          <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-1.5">
            {inventoryGroups.map((group) => {
              const isGroupActive = activeGroup.id === group.id;
              return (
                <Button
                  key={group.id}
                  type="button"
                  size="sm"
                  variant={isGroupActive ? "default" : "ghost"}
                  className="justify-start sm:justify-center h-9"
                  onClick={() => setActiveTab(group.tabs[0])}
                  data-testid={`inventory-group-${group.id}`}
                >
                  <group.icon className="h-4 w-4" />
                  <span>{group.label}</span>
                  {group.id === "stock" && (summary?.activeAlertsCount ?? 0) > 0 && (
                    <Badge
                      variant={isGroupActive ? "secondary" : "destructive"}
                      className="ml-1 h-5 px-1.5 text-[10px] tabular-nums no-default-active-elevate"
                    >
                      {summary?.activeAlertsCount}
                    </Badge>
                  )}
                </Button>
              );
            })}
          </div>

          {/* Sub-tabs for active group */}
          <TabsList className="w-fit">
            {activeGroup.id === "stock" && (
              <>
                <TabsTrigger value="items">Stock Items</TabsTrigger>
                <TabsTrigger value="batches" data-testid="tab-batches">Batches &amp; Expiry</TabsTrigger>
                <TabsTrigger value="alerts">
                  Alerts
                  {(summary?.activeAlertsCount ?? 0) > 0 && (
                    <span className="ml-1.5 flex h-5 min-w-[1.25rem] px-1 items-center justify-center rounded-full bg-status-danger text-[10px] text-white tabular-nums">
                      {summary?.activeAlertsCount}
                    </span>
                  )}
                </TabsTrigger>
              </>
            )}
            {activeGroup.id === "purchasing" && (
              <>
                <TabsTrigger value="purchase-orders" data-testid="tab-purchase-orders">Purchase Orders</TabsTrigger>
                <TabsTrigger value="suppliers" data-testid="tab-suppliers">Suppliers</TabsTrigger>
              </>
            )}
            {activeGroup.id === "operations" && (
              <>
                <TabsTrigger value="stocktake" data-testid="tab-stocktake">Stocktake</TabsTrigger>
                <TabsTrigger value="waste" data-testid="tab-waste">Waste & Spoilage</TabsTrigger>
              </>
            )}
            {activeGroup.id === "insights" && (
              <>
                <TabsTrigger value="reports" data-testid="tab-reports">Valuation & Reports</TabsTrigger>
                <TabsTrigger value="controls-analytics" data-testid="tab-controls-analytics">Controls &amp; Analytics</TabsTrigger>
                <TabsTrigger value="transactions">Transactions</TabsTrigger>
              </>
            )}
          </TabsList>
        </div>

        {/* ── Items Tab ─────────────────────────────────────────────────── */}
        <TabsContent value="items" className="mt-0 space-y-4">
          {items && items.length > 0 && (
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="relative flex-1 max-w-md">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  type="search"
                  placeholder="Search by name, SKU, supplier, location..."
                  value={itemSearch}
                  onChange={(e) => setItemSearch(e.target.value)}
                  className="pl-9 h-9 bg-card"
                  data-testid="input-search-inventory"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { key: "all", label: "All" },
                    { key: "low", label: "Low Stock" },
                    { key: "out", label: "Out of Stock" },
                    { key: "healthy", label: "In Stock" },
                  ] as const
                ).map((f) => (
                  <Button
                    key={f.key}
                    type="button"
                    size="sm"
                    variant={stockFilter === f.key ? "default" : "outline"}
                    className="h-8 text-xs"
                    onClick={() => setStockFilter(f.key)}
                    data-testid={`filter-stock-${f.key}`}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {loadingItems ? (
            <div className="space-y-2">
              {[1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
            </div>
          ) : filteredItems.length > 0 ? (
            <div className="rounded-xl border bg-card overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>SKU</TableHead>
                    <TableHead>Stock Level</TableHead>
                    <TableHead>Min Level</TableHead>
                    <TableHead>Cost/Unit</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredItems.map((item) => {
                    const status = getStockStatus(item);
                    const curr = parseFloat(item.currentStock);
                    const min = parseFloat(item.minStockLevel);
                    const isNeedsReorder = curr <= min;
                    const ratio = min > 0 ? Math.min(100, Math.max(0, (curr / (min * 2)) * 100)) : curr > 0 ? 100 : 0;
                    const tone = curr <= 0 ? "danger" : curr <= min ? "warning" : "success";
                    return (
                      <TableRow key={item.id} data-testid={`inventory-row-${item.id}`}>
                        <TableCell>
                          <div className="font-medium">{item.name}</div>
                          {item.storageLocation && (
                            <div className="text-xs text-muted-foreground">{item.storageLocation}</div>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground font-mono text-xs">{item.sku ?? "—"}</TableCell>
                        <TableCell>
                          <div className="space-y-1 min-w-[110px]">
                            <span className="font-semibold tabular-nums">
                              {curr.toFixed(2)} {item.unit}
                            </span>
                            <div className="h-1.5 w-24 rounded-full bg-muted overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  tone === "danger"
                                    ? "bg-status-danger"
                                    : tone === "warning"
                                      ? "bg-status-warning"
                                      : "bg-status-success"
                                }`}
                                style={{ width: `${ratio}%` }}
                              />
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {min.toFixed(2)} {item.unit}
                        </TableCell>
                        <TableCell className="tabular-nums">{formatPrice(item.costPerUnit, user?.currency || DEFAULT_CURRENCY_CODE)}</TableCell>
                        <TableCell>{item.supplier ?? "—"}</TableCell>
                        <TableCell>
                          <StatusBadge tone={tone}>{status.label}</StatusBadge>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end items-center gap-1">
                            {isNeedsReorder && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 text-xs"
                                onClick={() => triggerReorder(item)}
                                data-testid={`button-reorder-inventory-${item.id}`}
                              >
                                <ShoppingCart className="h-3.5 w-3.5" />
                                Reorder
                              </Button>
                            )}
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-8 w-8"
                              onClick={() => openEditDialog(item)}
                              data-testid={`button-edit-inventory-${item.id}`}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-8 w-8 text-destructive hover:text-destructive"
                              onClick={() => setDeleteConfirmItem(item)}
                              data-testid={`button-delete-inventory-${item.id}`}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : items && items.length > 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed p-10 text-center">
              <Search className="mb-3 h-8 w-8 text-muted-foreground/50" />
              <p className="font-medium">No inventory items match your filters</p>
              <p className="text-sm text-muted-foreground mt-1">Clear the search or status filter to view all items.</p>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed p-12 text-center">
              <Package className="mb-4 h-12 w-12 text-muted-foreground" />
              <p className="text-lg font-medium">No inventory items yet</p>
              <p className="text-sm text-muted-foreground">Add your first item to start tracking stock</p>
              <Button className="mt-4" onClick={() => setItemDialogOpen(true)}>
                <Plus className="h-4 w-4" />
                Add Item
              </Button>
            </div>
          )}
        </TabsContent>

        <BatchesTab restaurantId={restaurantId || ""} accessToken={accessToken} />

        <ProcurementAnalyticsTab
          restaurantId={restaurantId || ""}
          accessToken={accessToken}
          currency={user?.currency || "INR"}
        />

        {/* ── Transactions Tab ───────────────────────────────────────────── */}
        <TabsContent value="transactions" className="mt-4">
          {loadingTx ? (
            <div className="space-y-2">
              {[1, 2, 3].map((i) => <Skeleton key={i} className="h-14 w-full" />)}
            </div>
          ) : transactions && transactions.length > 0 ? (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Quantity</TableHead>
                    <TableHead>Total Cost</TableHead>
                    <TableHead>Notes</TableHead>
                    <TableHead>Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {transactions.map((tx) => {
                    const item = items?.find((i) => i.id === tx.inventoryItemId);
                    const qty = parseFloat(tx.quantity);
                    const isOutgoing = qty < 0;
                    return (
                      <TableRow key={tx.id}>
                        <TableCell className="font-medium">{item?.name ?? "Unknown"}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className="capitalize">{tx.type}</Badge>
                        </TableCell>
                        <TableCell>
                          <span className={isOutgoing ? "text-red-600" : "text-green-600"}>
                            {isOutgoing ? (
                              <ArrowDownCircle className="mr-1 inline h-3 w-3" />
                            ) : (
                              <ArrowUpCircle className="mr-1 inline h-3 w-3" />
                            )}
                            {Math.abs(qty).toFixed(3)} {item?.unit}
                          </span>
                        </TableCell>
                      <TableCell>
  {tx.costPerUnit
    ? formatPrice((Math.abs(parseFloat(tx.quantity)) * parseFloat(tx.costPerUnit)).toFixed(2), user?.currency || DEFAULT_CURRENCY_CODE)
    : "—"}
</TableCell>
                        <TableCell className="text-muted-foreground">{tx.notes ?? "—"}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {new Date(tx.createdAt).toLocaleDateString()}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-12 text-center">
              <p className="text-muted-foreground">No transactions logged yet</p>
              <Button className="mt-4" variant="outline" onClick={() => setTxDialogOpen(true)}>
                <Plus className="mr-2 h-4 w-4" />
                Log Transaction
              </Button>
            </div>
          )}
        </TabsContent>

        {/* ── Alerts Tab ────────────────────────────────────────────────── */}
        <TabsContent value="alerts" className="mt-4">
          {loadingAlerts ? (
            <div className="space-y-2">
              {[1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}
            </div>
          ) : alerts && alerts.length > 0 ? (
            <div className="space-y-3">
              {alerts.map((alert) => {
                const item = items?.find((i) => i.id === alert.inventoryItemId);
                const isOutOfStock = alert.alertType === "out_of_stock";
                return (
                  <div
                    key={alert.id}
                    className="flex items-center justify-between rounded-lg border p-4"
                    data-testid={`alert-row-${alert.id}`}
                  >
                    <div className="flex items-center gap-3">
                      <AlertTriangle className={`h-5 w-5 ${isOutOfStock ? "text-red-500" : "text-yellow-500"}`} />
                      <div>
                        <p className="font-medium">{item?.name ?? "Unknown Item"}</p>
                        <p className="text-sm text-muted-foreground">
                          {isOutOfStock ? "Out of stock" : "Stock below minimum level"} ·{" "}
                          {new Date(alert.createdAt).toLocaleDateString()}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {item && (
                        <Button
                          size="sm"
                          variant="default"
                          onClick={() => triggerReorder(item)}
                          data-testid={`button-reorder-alert-${alert.id}`}
                        >
                          <ShoppingCart className="h-3.5 w-3.5" />
                          Reorder
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => resolveAlertMutation.mutate(alert.id)}
                        disabled={resolveAlertMutation.isPending}
                        data-testid={`button-resolve-alert-${alert.id}`}
                      >
                        {resolveAlertMutation.isPending ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3 w-3" />
                        )}
                        Resolve
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-12 text-center">
              <CheckCircle2 className="mb-4 h-12 w-12 text-green-500" />
              <p className="text-lg font-medium">All clear!</p>
              <p className="text-sm text-muted-foreground">No active inventory alerts</p>
            </div>
          )}
        </TabsContent>

        <PurchasingTabs
          restaurantId={restaurantId || ""}
          accessToken={accessToken}
          currency={user?.currency || "INR"}
          inventoryItems={items ?? []}
          reorderRequest={reorderRequest}
        />
        <WasteTab
          restaurantId={restaurantId || ""}
          accessToken={accessToken}
          currency={user?.currency || "INR"}
          inventoryItems={items ?? []}
        />
        <StocktakeTab
          restaurantId={restaurantId || ""}
          accessToken={accessToken}
          currency={user?.currency || "INR"}
          inventoryItems={items ?? []}
        />
        <InventoryReportsTab
          restaurantId={restaurantId || ""}
          accessToken={accessToken}
          inventoryItems={items ?? []}
          suppliers={suppliersList}
        />
      </Tabs>

      {/* ── Add / Edit Item Dialog ─────��────────────────────────────────── */}
      <Dialog open={itemDialogOpen} onOpenChange={(open) => { setItemDialogOpen(open); if (!open) setEditingItem(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingItem ? "Edit Inventory Item" : "Add Inventory Item"}</DialogTitle>
            <DialogDescription>
              {editingItem ? "Update the item details below." : "Fill in the details for the new inventory item."}
            </DialogDescription>
          </DialogHeader>
          <Form {...itemForm}>
            <form onSubmit={itemForm.handleSubmit((d) => saveItemMutation.mutate(d))} className="space-y-4">
              <div className="grid grid-cols-2 gap-4 overflow-y-auto overflow-x-hidden h-[60vh] p-2">
                <FormField control={itemForm.control} name="name" render={({ field }) => (
                  <FormItem className="col-span-2">
                    <FormLabel>Name *</FormLabel>
                    <FormControl><Input placeholder="All-Purpose Flour" data-testid="input-inventory-name" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="sku" render={({ field }) => (
                  <FormItem>
                    <FormLabel>SKU</FormLabel>
                    <FormControl><Input placeholder="FLOUR-001" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="unit" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Unit *</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger data-testid="select-inventory-unit">
                          <SelectValue placeholder="Select unit" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {INVENTORY_UNIT_OPTIONS.map((u) => (
                          <SelectItem key={u} value={u}>{u}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="currentStock" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Current Stock *</FormLabel>
                    <FormControl><Input type="number" step="0.001" placeholder="100" data-testid="input-current-stock" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="minStockLevel" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Min Stock Level *</FormLabel>
                    <FormControl><Input type="number" step="0.001" placeholder="20" data-testid="input-min-stock" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="maxStockLevel" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Max Stock Level</FormLabel>
                    <FormControl><Input type="number" step="0.001" placeholder="500" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="costPerUnit" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Cost per Unit ({sym}) *</FormLabel>
                    <FormControl><Input type="number" step="0.01" placeholder="2.50" data-testid="input-cost-per-unit" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="supplierId" render={({ field }) => (
                  <FormItem className="col-span-2">
                    <FormLabel>Linked Supplier</FormLabel>
                    <Select
                      onValueChange={(v) => field.onChange(v === "__none__" ? "" : v)}
                      value={field.value || "__none__"}
                    >
                      <FormControl>
                        <SelectTrigger data-testid="select-item-supplier">
                          <SelectValue placeholder="Select a supplier (optional)" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="__none__">None</SelectItem>
                        {suppliersList.filter((s) => s.isActive).map((s) => (
                          <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="supplier" render={({ field }) => (
                  <FormItem className="col-span-2">
                    <FormLabel>Supplier Name (Legacy / Override)</FormLabel>
                    <FormControl><Input placeholder="Local Farm Co." {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="storageLocation" render={({ field }) => (
                  <FormItem className="col-span-2">
                    <FormLabel>Storage Location</FormLabel>
                    <FormControl><Input placeholder="Dry Store Shelf A3" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={itemForm.control} name="description" render={({ field }) => (
                  <FormItem className="col-span-2">
                    <FormLabel>Description</FormLabel>
                    <FormControl><Textarea placeholder="Optional notes about this item" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setItemDialogOpen(false)}>Cancel</Button>
                <Button type="submit" disabled={saveItemMutation.isPending} data-testid="button-save-inventory-item">
                  {saveItemMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {editingItem ? "Update Item" : "Add Item"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      {/* ── Log Transaction Dialog ──────────────────────────────────────── */}
      <Dialog open={txDialogOpen} onOpenChange={setTxDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Log Inventory Transaction</DialogTitle>
            <DialogDescription>Record stock movement for an inventory item.</DialogDescription>
          </DialogHeader>
          <Form {...txForm}>
            <form onSubmit={txForm.handleSubmit((d) => logTransactionMutation.mutate(d))}>
              <div className="space-y-4 h-[60vh] overflow-x-hidden overflow-y-auto p-2">
              <FormField control={txForm.control} name="inventoryItemId" render={({ field }) => (
                <FormItem>
                  <FormLabel>Item *</FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger data-testid="select-tx-item">
                        <SelectValue placeholder="Select an item" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {(items ?? []).map((item) => (
                        <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={txForm.control} name="type" render={({ field }) => (
                <FormItem>
                  <FormLabel>Transaction Type *</FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger data-testid="select-tx-type">
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="purchase">📦 Purchase (stock in)</SelectItem>
                      <SelectItem value="return">↩️ Return (stock in)</SelectItem>
                      <SelectItem value="usage">🍳 Usage (stock out)</SelectItem>
                      <SelectItem value="waste">🗑️ Waste (stock out)</SelectItem>
                      <SelectItem value="adjustment">✏️ Adjustment</SelectItem>
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={txForm.control} name="quantity" render={({ field }) => (
                <FormItem>
                  <FormLabel>Quantity *</FormLabel>
                  <FormControl><Input type="number" step="0.001" placeholder="10" data-testid="input-tx-quantity" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={txForm.control} name="costPerUnit" render={({ field }) => (
                <FormItem>
                  <FormLabel>Cost per Unit ({sym})</FormLabel>
                  <FormControl><Input type="number" step="0.01" placeholder="2.50" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={txForm.control} name="notes" render={({ field }) => (
                <FormItem>
                  <FormLabel>Notes</FormLabel>
                  <FormControl><Textarea placeholder="e.g. Weekly supplier delivery" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setTxDialogOpen(false)}>Cancel</Button>
                <Button type="submit" disabled={logTransactionMutation.isPending} data-testid="button-save-transaction">
                  {logTransactionMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Log Transaction
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      {/* ── Delete Confirm Dialog ───────────────────────────────────────── */}
      <Dialog open={!!deleteConfirmItem} onOpenChange={(open) => { if (!open) setDeleteConfirmItem(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Inventory Item</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete <strong>{deleteConfirmItem?.name}</strong>? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteConfirmItem(null)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={deleteItemMutation.isPending}
              onClick={() => deleteConfirmItem && deleteItemMutation.mutate(deleteConfirmItem.id)}
              data-testid="button-confirm-delete"
            >
              {deleteItemMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}