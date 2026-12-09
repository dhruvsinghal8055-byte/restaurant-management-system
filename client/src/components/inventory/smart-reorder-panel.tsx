import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { formatPrice } from "@/lib/currency";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { Loader2, Plus, ShoppingCart, Sparkles, Trash2 } from "lucide-react";
import type { InventoryItemRef, SupplierRecord } from "./purchasing-tabs";

interface SupplierCatalogEntry {
  id: string;
  supplierId: string;
  inventoryItemId: string;
  vendorSku: string | null;
  unitPrice: string;
  minOrderQty: string;
  leadTimeDays: number;
  isPreferred: boolean;
  isActive: boolean;
  supplierName: string;
  inventoryItemName: string;
  inventoryUnit: string;
}

interface ReorderSuggestionItem {
  inventoryItemId: string;
  itemName: string;
  unit: string;
  vendorSku: string | null;
  supplierSource: string;
  currentStock: string;
  minStockLevel: string;
  maxStockLevel: string;
  outstandingQty: string;
  minOrderQty: string;
  suggestedQty: string;
  moqApplied: boolean;
  unitCost: string;
  estimatedLineTotal: string;
}

interface ReorderSuggestionGroup {
  supplier: SupplierRecord;
  itemCount: number;
  maxLeadTimeDays: number;
  totalEstimatedCost: string;
  items: ReorderSuggestionItem[];
}

interface SmartReorderPanelProps {
  restaurantId: string;
  accessToken: string | null;
  currency: string;
  suppliers: SupplierRecord[];
  inventoryItems: InventoryItemRef[];
}

export function SmartReorderSuggestionsCard({
  restaurantId,
  accessToken,
  currency,
}: {
  restaurantId: string;
  accessToken: string | null;
  currency: string;
}) {
  const { toast } = useToast();

  const { data, isLoading } = useQuery<{
    groups: ReorderSuggestionGroup[];
    unassignedItems: ReorderSuggestionItem[];
    totalSuggestedItems: number;
  }>({
    queryKey: [`/api/restaurants/${restaurantId}/reorder-suggestions`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reorder-suggestions`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to load reorder suggestions");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const createPosMutation = useMutation({
    mutationFn: async (supplierIds?: string[]) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reorder-suggestions/create-pos`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(supplierIds ? { supplierIds } : {}),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to generate draft POs");
      }
      return res.json();
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/purchase-orders`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/reorder-suggestions`] });
      const count = result.createdPurchaseOrders?.length ?? 0;
      toast({
        title: count > 0 ? "Draft POs Created" : "No New POs Needed",
        description:
          count > 0
            ? `Generated ${count} draft purchase order(s) from reorder suggestions.`
            : "All suggested items are already covered by outstanding purchase orders.",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Reorder Failed", description: err.message, variant: "destructive" });
    },
  });

  const groups = data?.groups ?? [];
  const unassigned = data?.unassignedItems ?? [];

  if (isLoading || (groups.length === 0 && unassigned.length === 0)) {
    return null;
  }

  return (
    <Card className="border-amber-200 bg-amber-50/40 dark:bg-amber-950/10" data-testid="card-smart-reorder">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-amber-600" />
              Smart Reorder Suggestions ({data?.totalSuggestedItems ?? 0} item(s))
            </CardTitle>
            <CardDescription>
              Par-level suggestions (Max Stock − Current Stock − Outstanding POs) grouped by supplier.
            </CardDescription>
          </div>
          {groups.length > 0 && (
            <Button
              size="sm"
              onClick={() => createPosMutation.mutate(undefined)}
              disabled={createPosMutation.isPending}
              data-testid="button-create-all-reorder-pos"
            >
              {createPosMutation.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <ShoppingCart className="mr-2 h-4 w-4" />
              )}
              Create All Draft POs ({groups.length})
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {groups.map((group) => (
          <div key={group.supplier.id} className="rounded-md border bg-background p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold">{group.supplier.name}</span>
                <Badge variant="secondary">{group.itemCount} item(s)</Badge>
                <span className="text-xs text-muted-foreground">
                  Lead time: up to {group.maxLeadTimeDays}d · Est. {formatPrice(group.totalEstimatedCost, currency)}
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => createPosMutation.mutate([group.supplier.id])}
                disabled={createPosMutation.isPending}
                data-testid={`button-create-reorder-po-${group.supplier.id}`}
              >
                Create Draft PO
              </Button>
            </div>
            <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-3">
              {group.items.map((item) => (
                <div key={item.inventoryItemId} className="rounded border px-2 py-1.5 bg-muted/20">
                  <div className="font-medium text-foreground">{item.itemName}</div>
                  <div>
                    Stock {item.currentStock} / Par {item.maxStockLevel} {item.unit}
                    {Number(item.outstandingQty) > 0 ? ` · On Order: ${item.outstandingQty}` : ""}
                  </div>
                  <div className="text-foreground font-medium">
                    Order: {item.suggestedQty} {item.unit} @ {formatPrice(item.unitCost, currency)}
                    {item.moqApplied ? " (MOQ)" : ""}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}

        {unassigned.length > 0 && (
          <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              {unassigned.length} low-stock item(s) have no active supplier assigned:{" "}
            </span>
            {unassigned.map((u) => `${u.itemName} (${u.suggestedQty} ${u.unit})`).join(", ")}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function SupplierCatalogSection({
  restaurantId,
  accessToken,
  currency,
  suppliers,
  inventoryItems,
}: SmartReorderPanelProps) {
  const { toast } = useToast();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [supplierId, setSupplierId] = useState("");
  const [inventoryItemId, setInventoryItemId] = useState("");
  const [vendorSku, setVendorSku] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  const [minOrderQty, setMinOrderQty] = useState("1.00");
  const [leadTimeDays, setLeadTimeDays] = useState("1");
  const [isPreferred, setIsPreferred] = useState(true);

  const { data } = useQuery<{ supplierItems: SupplierCatalogEntry[] }>({
    queryKey: [`/api/restaurants/${restaurantId}/supplier-items`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/supplier-items`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to load supplier catalog");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const saveCatalogMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/supplier-items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          supplierId,
          inventoryItemId,
          vendorSku: vendorSku || null,
          unitPrice,
          minOrderQty,
          leadTimeDays: Number(leadTimeDays),
          isPreferred,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to save catalog entry");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/supplier-items`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/reorder-suggestions`] });
      setDialogOpen(false);
      toast({ title: "Catalog Saved", description: "Supplier item pricing & MOQ updated." });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const deleteCatalogMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/supplier-items/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to delete catalog entry");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/supplier-items`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/reorder-suggestions`] });
    },
  });

  const entries = data?.supplierItems ?? [];

  return (
    <Card data-testid="card-supplier-catalog">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Multi-Supplier Item Catalog</CardTitle>
            <CardDescription>
              Configure contracted vendor pricing, SKUs, MOQ, and lead times per inventory item.
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setSupplierId(suppliers.find((s) => s.isActive)?.id ?? "");
              setInventoryItemId(inventoryItems[0]?.id ?? "");
              setVendorSku("");
              setUnitPrice(inventoryItems[0]?.costPerUnit ?? "0.00");
              setMinOrderQty("1.00");
              setLeadTimeDays("1");
              setIsPreferred(true);
              setDialogOpen(true);
            }}
            disabled={suppliers.length === 0 || inventoryItems.length === 0}
            data-testid="button-add-supplier-catalog"
          >
            <Plus className="mr-2 h-4 w-4" />
            Link Item & Price
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {entries.length > 0 ? (
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Inventory Item</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Vendor SKU</TableHead>
                  <TableHead className="text-right">Unit Price</TableHead>
                  <TableHead className="text-right">MOQ</TableHead>
                  <TableHead className="text-right">Lead Time</TableHead>
                  <TableHead>Preferred</TableHead>
                  <TableHead className="text-right">Remove</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell className="font-medium">{entry.inventoryItemName}</TableCell>
                    <TableCell>{entry.supplierName}</TableCell>
                    <TableCell className="font-mono text-xs">{entry.vendorSku || "—"}</TableCell>
                    <TableCell className="text-right">{formatPrice(entry.unitPrice, currency)}</TableCell>
                    <TableCell className="text-right">
                      {entry.minOrderQty} {entry.inventoryUnit}
                    </TableCell>
                    <TableCell className="text-right">{entry.leadTimeDays}d</TableCell>
                    <TableCell>
                      {entry.isPreferred ? <Badge>Preferred</Badge> : <Badge variant="outline">Alt</Badge>}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => deleteCatalogMutation.mutate(entry.id)}
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No supplier catalog entries yet. Link suppliers to items to track vendor SKUs, MOQ, and lead times.
          </p>
        )}
      </CardContent>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Link Supplier & Item Pricing</DialogTitle>
            <DialogDescription>Set contracted unit price, MOQ, and lead time.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="text-xs font-medium">Inventory Item</label>
              <Select value={inventoryItemId} onValueChange={setInventoryItemId}>
                <SelectTrigger>
                  <SelectValue placeholder="Select item" />
                </SelectTrigger>
                <SelectContent>
                  {inventoryItems.map((i) => (
                    <SelectItem key={i.id} value={i.id}>
                      {i.name} ({i.unit})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="text-xs font-medium">Supplier</label>
              <Select value={supplierId} onValueChange={setSupplierId}>
                <SelectTrigger>
                  <SelectValue placeholder="Select supplier" />
                </SelectTrigger>
                <SelectContent>
                  {suppliers.filter((s) => s.isActive).map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium">Vendor SKU</label>
                <Input value={vendorSku} onChange={(e) => setVendorSku(e.target.value)} placeholder="VND-001" />
              </div>
              <div>
                <label className="text-xs font-medium">Contracted Unit Price</label>
                <Input value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} placeholder="0.00" />
              </div>
              <div>
                <label className="text-xs font-medium">Min Order Qty (MOQ)</label>
                <Input value={minOrderQty} onChange={(e) => setMinOrderQty(e.target.value)} placeholder="1.00" />
              </div>
              <div>
                <label className="text-xs font-medium">Lead Time (Days)</label>
                <Input
                  type="number"
                  min={0}
                  value={leadTimeDays}
                  onChange={(e) => setLeadTimeDays(e.target.value)}
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={isPreferred} onCheckedChange={(v) => setIsPreferred(Boolean(v))} />
              Set as preferred supplier for this item
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => saveCatalogMutation.mutate()}
              disabled={saveCatalogMutation.isPending || !supplierId || !inventoryItemId}
            >
              {saveCatalogMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save Entry
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
