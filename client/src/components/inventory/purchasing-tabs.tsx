import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { formatPrice, getCurrencySymbol } from "@/lib/currency";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { TabsContent } from "@/components/ui/tabs";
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
import { useToast } from "@/hooks/use-toast";
import {
  Building2,
  ClipboardList,
  Plus,
  Pencil,
  Send,
  PackageCheck,
  XCircle,
  Loader2,
  Trash2,
  Printer,
} from "lucide-react";
import { PrintablePoDialog } from "./printable-po-dialog";
import { SmartReorderSuggestionsCard, SupplierCatalogSection } from "./smart-reorder-panel";

export interface SupplierRecord {
  id: string;
  restaurantId: string;
  name: string;
  contactName: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  paymentTerms: string | null;
  notes: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface InventoryItemRef {
  id: string;
  name: string;
  unit: string;
  costPerUnit: string;
  supplierId?: string | null;
}

export interface PurchaseOrderItemRecord {
  id: string;
  purchaseOrderId: string;
  inventoryItemId: string;
  itemName: string;
  unit: string;
  quantityOrdered: string;
  quantityReceived: string;
  unitCost: string;
  totalCost: string;
  notes: string | null;
}

export interface PurchaseOrderRecord {
  id: string;
  restaurantId: string;
  supplierId: string;
  poNumber: string;
  status: "draft" | "submitted" | "partially_received" | "received" | "cancelled";
  currency: string;
  subtotal: string;
  taxAmount: string;
  total: string;
  expectedDeliveryDate: string | null;
  notes: string | null;
  createdAt: string;
  supplier?: SupplierRecord | null;
  items?: PurchaseOrderItemRecord[];
}

export interface ReorderPrefillRequest {
  inventoryItemId: string;
  quantityOrdered: string;
  unitCost: string;
  supplierId?: string | null;
  nonce: number;
}

interface PurchasingTabsProps {
  restaurantId: string;
  accessToken: string | null;
  currency: string;
  inventoryItems: InventoryItemRef[];
  reorderRequest?: ReorderPrefillRequest | null;
}

interface PoDraftLine {
  inventoryItemId: string;
  quantityOrdered: string;
  unitCost: string;
}

const PO_STATUS_BADGE: Record<string, { label: string; className: string }> = {
  draft: { label: "Draft", className: "bg-slate-100 text-slate-800 border-slate-300" },
  submitted: { label: "Submitted", className: "bg-blue-100 text-blue-800 border-blue-300" },
  partially_received: { label: "Partially Received", className: "bg-amber-100 text-amber-800 border-amber-300" },
  received: { label: "Received", className: "bg-green-100 text-green-800 border-green-300" },
  cancelled: { label: "Cancelled", className: "bg-red-100 text-red-800 border-red-300" },
};

export function PurchasingTabs({
  restaurantId,
  accessToken,
  currency,
  inventoryItems,
  reorderRequest,
}: PurchasingTabsProps) {
  const { toast } = useToast();
  const sym = getCurrencySymbol(currency);
  const authHeaders: Record<string, string> = {
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    "Content-Type": "application/json",
  };

  // Supplier dialog state
  const [supplierDialogOpen, setSupplierDialogOpen] = useState(false);
  const [printPo, setPrintPo] = useState<PurchaseOrderRecord | null>(null);
  const [editingSupplier, setEditingSupplier] = useState<SupplierRecord | null>(null);
  const [supName, setSupName] = useState("");
  const [supContact, setSupContact] = useState("");
  const [supEmail, setSupEmail] = useState("");
  const [supPhone, setSupPhone] = useState("");
  const [supAddress, setSupAddress] = useState("");
  const [supTerms, setSupTerms] = useState("");
  const [supNotes, setSupNotes] = useState("");

  // PO create/edit dialog state
  const [poDialogOpen, setPoDialogOpen] = useState(false);
  const [editingPo, setEditingPo] = useState<PurchaseOrderRecord | null>(null);
  const [poSupplierId, setPoSupplierId] = useState("");
  const [poTaxAmount, setPoTaxAmount] = useState("0.00");
  const [poExpectedDate, setPoExpectedDate] = useState("");
  const [poNotes, setPoNotes] = useState("");
  const [poLines, setPoLines] = useState<PoDraftLine[]>([
    { inventoryItemId: "", quantityOrdered: "1.00", unitCost: "0.00" },
  ]);

  // Receive goods dialog state
  const [receivePo, setReceivePo] = useState<PurchaseOrderRecord | null>(null);
  const [receiveQtyMap, setReceiveQtyMap] = useState<Record<string, string>>({});
  const [receiveBatchMap, setReceiveBatchMap] = useState<Record<string, { batchNumber: string; expiryDate: string }>>({});
  const [receiveNotes, setReceiveNotes] = useState("");

  // Queries
  const { data: suppliers = [], isLoading: loadingSuppliers } = useQuery<SupplierRecord[]>({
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

  const { data: purchaseOrders = [], isLoading: loadingPos } = useQuery<PurchaseOrderRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "purchase-orders"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/purchase-orders`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch purchase orders");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "suppliers"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "purchase-orders"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-transactions"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-alerts"] });
  };

  // Supplier mutations
  const saveSupplierMutation = useMutation({
    mutationFn: async () => {
      const url = editingSupplier
        ? `/api/restaurants/${restaurantId}/suppliers/${editingSupplier.id}`
        : `/api/restaurants/${restaurantId}/suppliers`;
      const res = await fetch(url, {
        method: editingSupplier ? "PATCH" : "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({
          name: supName,
          contactName: supContact || undefined,
          email: supEmail || undefined,
          phone: supPhone || undefined,
          address: supAddress || undefined,
          paymentTerms: supTerms || undefined,
          notes: supNotes || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to save supplier");
      }
      return res.json();
    },
    onSuccess: () => {
      invalidateAll();
      setSupplierDialogOpen(false);
      setEditingSupplier(null);
      toast({ title: editingSupplier ? "Supplier updated" : "Supplier added" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const toggleSupplierActiveMutation = useMutation({
    mutationFn: async (sup: SupplierRecord) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/suppliers/${sup.id}`, {
        method: "PATCH",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ isActive: !sup.isActive }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to update supplier status");
      }
      return res.json();
    },
    onSuccess: () => {
      invalidateAll();
      toast({ title: "Supplier status updated" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // PO mutations
  const savePoMutation = useMutation({
    mutationFn: async () => {
      const url = editingPo
        ? `/api/restaurants/${restaurantId}/purchase-orders/${editingPo.id}`
        : `/api/restaurants/${restaurantId}/purchase-orders`;
      const res = await fetch(url, {
        method: editingPo ? "PATCH" : "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({
          supplierId: poSupplierId,
          taxAmount: poTaxAmount || "0.00",
          expectedDeliveryDate: poExpectedDate || null,
          notes: poNotes || null,
          items: poLines.map((l) => ({
            inventoryItemId: l.inventoryItemId,
            quantityOrdered: l.quantityOrdered,
            unitCost: l.unitCost,
          })),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to save purchase order");
      }
      return res.json();
    },
    onSuccess: () => {
      invalidateAll();
      setPoDialogOpen(false);
      setEditingPo(null);
      toast({ title: editingPo ? "Purchase order updated" : "Purchase order created" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const transitionPoMutation = useMutation({
    mutationFn: async ({ poId, action }: { poId: string; action: "submit" | "cancel" }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/purchase-orders/${poId}/${action}`, {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to ${action} purchase order`);
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      invalidateAll();
      toast({ title: vars.action === "submit" ? "Purchase order submitted" : "Purchase order cancelled" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const receivePoMutation = useMutation({
    mutationFn: async (receiveAll: boolean) => {
      if (!receivePo) return;
      const lines = receiveAll
        ? undefined
        : Object.entries(receiveQtyMap)
            .filter(([, q]) => {
              const p = parseMonetaryInput(q, { maxDecimals: 2, allowNegative: false });
              return p.valid && p.minorUnits !== undefined && p.minorUnits > BigInt(0);
            })
            .map(([purchaseOrderItemId, quantity]) => ({
              purchaseOrderItemId,
              quantity,
              batchNumber: receiveBatchMap[purchaseOrderItemId]?.batchNumber || undefined,
              expiryDate: receiveBatchMap[purchaseOrderItemId]?.expiryDate || undefined,
            }));

      const res = await fetch(`/api/restaurants/${restaurantId}/purchase-orders/${receivePo.id}/receive`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Idempotency-Key": `ui-receive-${receivePo.id}-${Date.now()}`,
        },
        credentials: "include",
        body: JSON.stringify({
          receiveAll,
          lines,
          notes: receiveNotes || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to receive goods");
      }
      return res.json();
    },
    onSuccess: () => {
      invalidateAll();
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`] });
      setReceivePo(null);
      setReceiveQtyMap({});
      setReceiveBatchMap({});
      setReceiveNotes("");
      toast({ title: "Goods received and inventory updated" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // Helpers
  const openNewSupplier = () => {
    setEditingSupplier(null);
    setSupName("");
    setSupContact("");
    setSupEmail("");
    setSupPhone("");
    setSupAddress("");
    setSupTerms("");
    setSupNotes("");
    setSupplierDialogOpen(true);
  };

  const openEditSupplier = (s: SupplierRecord) => {
    setEditingSupplier(s);
    setSupName(s.name);
    setSupContact(s.contactName ?? "");
    setSupEmail(s.email ?? "");
    setSupPhone(s.phone ?? "");
    setSupAddress(s.address ?? "");
    setSupTerms(s.paymentTerms ?? "");
    setSupNotes(s.notes ?? "");
    setSupplierDialogOpen(true);
  };

  useEffect(() => {
    if (!reorderRequest) return;
    setEditingPo(null);
    const preferredSup =
      (reorderRequest.supplierId &&
        suppliers.find((s) => s.id === reorderRequest.supplierId && s.isActive)) ||
      suppliers.find((s) => s.isActive);
    setPoSupplierId(preferredSup?.id ?? "");
    setPoTaxAmount("0.00");
    setPoExpectedDate("");
    setPoNotes("Reorder from low-stock alert");
    setPoLines([
      {
        inventoryItemId: reorderRequest.inventoryItemId,
        quantityOrdered: reorderRequest.quantityOrdered,
        unitCost: reorderRequest.unitCost,
      },
    ]);
    setPoDialogOpen(true);
  }, [reorderRequest, suppliers]);

  const openNewPo = () => {
    setEditingPo(null);
    const activeSup = suppliers.find((s) => s.isActive);
    setPoSupplierId(activeSup?.id ?? "");
    setPoTaxAmount("0.00");
    setPoExpectedDate("");
    setPoNotes("");
    const firstItem = inventoryItems[0];
    setPoLines([
      {
        inventoryItemId: firstItem?.id ?? "",
        quantityOrdered: "1.00",
        unitCost: firstItem?.costPerUnit ?? "0.00",
      },
    ]);
    setPoDialogOpen(true);
  };

  const openEditPo = (po: PurchaseOrderRecord) => {
    setEditingPo(po);
    setPoSupplierId(po.supplierId);
    setPoTaxAmount(po.taxAmount ?? "0.00");
    setPoExpectedDate(po.expectedDeliveryDate ? po.expectedDeliveryDate.slice(0, 10) : "");
    setPoNotes(po.notes ?? "");
    setPoLines(
      (po.items ?? []).map((i) => ({
        inventoryItemId: i.inventoryItemId,
        quantityOrdered: i.quantityOrdered,
        unitCost: i.unitCost,
      }))
    );
    setPoDialogOpen(true);
  };

  const openReceiveDialog = (po: PurchaseOrderRecord) => {
    setReceivePo(po);
    const initial: Record<string, string> = {};
    for (const item of po.items ?? []) {
      const ord = parseMonetaryInput(item.quantityOrdered, { maxDecimals: 2, allowNegative: false }).minorUnits ?? BigInt(0);
      const rec = parseMonetaryInput(item.quantityReceived, { maxDecimals: 2, allowNegative: false }).minorUnits ?? BigInt(0);
      const rem = ord - rec;
      initial[item.id] = rem > BigInt(0) ? fromMinorUnits(rem, 2) : "0.00";
    }
    setReceiveQtyMap(initial);
    setReceiveNotes("");
  };

  const computeDraftPreview = () => {
    let sub = BigInt(0);
    for (const l of poLines) {
      const q = parseMonetaryInput(l.quantityOrdered, { maxDecimals: 2, allowNegative: false }).minorUnits ?? BigInt(0);
      const c = parseMonetaryInput(l.unitCost, { maxDecimals: 2, allowNegative: false }).minorUnits ?? BigInt(0);
      sub += (q * c + BigInt(50)) / BigInt(100);
    }
    const tax = parseMonetaryInput(poTaxAmount || "0", { maxDecimals: 2, allowNegative: false }).minorUnits ?? BigInt(0);
    return {
      subtotal: fromMinorUnits(sub, 2),
      total: fromMinorUnits(sub + tax, 2),
    };
  };

  const draftPreview = computeDraftPreview();

  return (
    <>
      {/* ── Suppliers Tab ───────────────────────────────────────────────── */}
      <TabsContent value="suppliers" className="mt-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">Suppliers</h2>
            <p className="text-sm text-muted-foreground">Manage vendor contacts and active status.</p>
          </div>
          <Button onClick={openNewSupplier} data-testid="button-add-supplier">
            <Plus className="mr-2 h-4 w-4" />
            Add Supplier
          </Button>
        </div>

        {loadingSuppliers ? (
          <Skeleton className="h-48 w-full" />
        ) : suppliers.length > 0 ? (
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Email / Phone</TableHead>
                  <TableHead>Terms</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {suppliers.map((s) => (
                  <TableRow key={s.id} data-testid={`row-supplier-${s.id}`}>
                    <TableCell className="font-medium">{s.name}</TableCell>
                    <TableCell>{s.contactName || "—"}</TableCell>
                    <TableCell className="text-sm">
                      <div>{s.email || "—"}</div>
                      <div className="text-muted-foreground">{s.phone || ""}</div>
                    </TableCell>
                    <TableCell>{s.paymentTerms || "—"}</TableCell>
                    <TableCell>
                      <Badge variant={s.isActive ? "default" : "secondary"}>
                        {s.isActive ? "Active" : "Inactive"}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right space-x-2">
                      <Button variant="ghost" size="sm" onClick={() => openEditSupplier(s)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => toggleSupplierActiveMutation.mutate(s)}
                      >
                        {s.isActive ? "Deactivate" : "Activate"}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-12 text-center">
            <Building2 className="mb-4 h-12 w-12 text-muted-foreground" />
            <p className="text-lg font-medium">No suppliers yet</p>
            <p className="mb-4 text-sm text-muted-foreground">Add suppliers to link inventory items and create purchase orders.</p>
            <Button onClick={openNewSupplier}>
              <Plus className="mr-2 h-4 w-4" />
              Add Supplier
            </Button>
          </div>
        )}

        <SupplierCatalogSection
          restaurantId={restaurantId}
          accessToken={accessToken}
          currency={currency}
          suppliers={suppliers}
          inventoryItems={inventoryItems}
        />
      </TabsContent>

      {/* ── Purchase Orders Tab ─────────────────────────────────────────── */}
      <TabsContent value="purchase-orders" className="mt-4 space-y-4">
        <SmartReorderSuggestionsCard
          restaurantId={restaurantId}
          accessToken={accessToken}
          currency={currency}
        />

        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">Purchase Orders</h2>
            <p className="text-sm text-muted-foreground">Create POs, submit to suppliers, and receive stock atomically.</p>
          </div>
          <Button
            onClick={openNewPo}
            disabled={suppliers.filter((s) => s.isActive).length === 0 || inventoryItems.length === 0}
            data-testid="button-create-po"
          >
            <Plus className="mr-2 h-4 w-4" />
            New Purchase Order
          </Button>
        </div>

        {loadingPos ? (
          <Skeleton className="h-48 w-full" />
        ) : purchaseOrders.length > 0 ? (
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>PO #</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Items</TableHead>
                  <TableHead>Total</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {purchaseOrders.map((po) => {
                  const badge = PO_STATUS_BADGE[po.status] ?? { label: po.status, className: "" };
                  return (
                    <TableRow key={po.id} data-testid={`row-po-${po.id}`}>
                      <TableCell className="font-mono font-medium">{po.poNumber}</TableCell>
                      <TableCell>{po.supplier?.name || "—"}</TableCell>
                      <TableCell>{po.items?.length ?? 0} line(s)</TableCell>
                      <TableCell>{formatPrice(po.total, currency)}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={badge.className}>
                          {badge.label}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right space-x-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setPrintPo(po)}
                          data-testid={`button-print-po-${po.id}`}
                          title="View / Print PO"
                        >
                          <Printer className="h-4 w-4" />
                        </Button>
                        {po.status === "draft" && (
                          <>
                            <Button variant="ghost" size="sm" onClick={() => openEditPo(po)}>
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => transitionPoMutation.mutate({ poId: po.id, action: "submit" })}
                            >
                              <Send className="mr-1 h-3 w-3" />
                              Submit
                            </Button>
                          </>
                        )}
                        {(po.status === "submitted" || po.status === "partially_received") && (
                          <Button variant="default" size="sm" onClick={() => openReceiveDialog(po)}>
                            <PackageCheck className="mr-1 h-3 w-3" />
                            Receive
                          </Button>
                        )}
                        {["draft", "submitted", "partially_received"].includes(po.status) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => transitionPoMutation.mutate({ poId: po.id, action: "cancel" })}
                          >
                            <XCircle className="h-4 w-4 text-destructive" />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-12 text-center">
            <ClipboardList className="mb-4 h-12 w-12 text-muted-foreground" />
            <p className="text-lg font-medium">No purchase orders yet</p>
            <p className="mb-4 text-sm text-muted-foreground">Create a draft purchase order to restock from a supplier.</p>
          </div>
        )}
      </TabsContent>

      {/* ── Supplier Dialog ─────────────────────────────────────────────── */}
      <Dialog open={supplierDialogOpen} onOpenChange={setSupplierDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingSupplier ? "Edit Supplier" : "Add Supplier"}</DialogTitle>
            <DialogDescription>Vendor contact details and payment terms.</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 py-2">
            <div className="col-span-2">
              <label className="text-sm font-medium">Supplier Name *</label>
              <Input value={supName} onChange={(e) => setSupName(e.target.value)} placeholder="Fresh Farms Supply" />
            </div>
            <div>
              <label className="text-sm font-medium">Contact Name</label>
              <Input value={supContact} onChange={(e) => setSupContact(e.target.value)} placeholder="Jane Doe" />
            </div>
            <div>
              <label className="text-sm font-medium">Payment Terms</label>
              <Input value={supTerms} onChange={(e) => setSupTerms(e.target.value)} placeholder="Net 30" />
            </div>
            <div>
              <label className="text-sm font-medium">Email</label>
              <Input value={supEmail} onChange={(e) => setSupEmail(e.target.value)} placeholder="orders@supplier.com" />
            </div>
            <div>
              <label className="text-sm font-medium">Phone</label>
              <Input value={supPhone} onChange={(e) => setSupPhone(e.target.value)} placeholder="+1 555-0100" />
            </div>
            <div className="col-span-2">
              <label className="text-sm font-medium">Address</label>
              <Input value={supAddress} onChange={(e) => setSupAddress(e.target.value)} placeholder="123 Market St" />
            </div>
            <div className="col-span-2">
              <label className="text-sm font-medium">Notes</label>
              <Textarea value={supNotes} onChange={(e) => setSupNotes(e.target.value)} rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSupplierDialogOpen(false)}>Cancel</Button>
            <Button
              disabled={!supName.trim() || saveSupplierMutation.isPending}
              onClick={() => saveSupplierMutation.mutate()}
            >
              {saveSupplierMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save Supplier
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Purchase Order Dialog ───────────────────────────────────────── */}
      <Dialog open={poDialogOpen} onOpenChange={setPoDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editingPo ? `Edit ${editingPo.poNumber}` : "New Purchase Order"}</DialogTitle>
            <DialogDescription>Select supplier and line items with exact quantities and unit costs.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 max-h-[65vh] overflow-y-auto pr-1">
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="text-sm font-medium">Supplier *</label>
                <Select value={poSupplierId} onValueChange={setPoSupplierId}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select supplier" />
                  </SelectTrigger>
                  <SelectContent>
                    {suppliers.filter((s) => s.isActive).map((s) => (
                      <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-sm font-medium">Tax ({sym})</label>
                <Input value={poTaxAmount} onChange={(e) => setPoTaxAmount(e.target.value)} placeholder="0.00" />
              </div>
              <div>
                <label className="text-sm font-medium">Expected Delivery</label>
                <Input type="date" value={poExpectedDate} onChange={(e) => setPoExpectedDate(e.target.value)} />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">Line Items</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setPoLines((prev) => [
                      ...prev,
                      {
                        inventoryItemId: inventoryItems[0]?.id ?? "",
                        quantityOrdered: "1.00",
                        unitCost: inventoryItems[0]?.costPerUnit ?? "0.00",
                      },
                    ])
                  }
                >
                  <Plus className="mr-1 h-3 w-3" /> Add Line
                </Button>
              </div>
              {poLines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-5">
                    <Select
                      value={line.inventoryItemId}
                      onValueChange={(val) => {
                        const inv = inventoryItems.find((i) => i.id === val);
                        setPoLines((prev) =>
                          prev.map((p, i) =>
                            i === idx
                              ? { ...p, inventoryItemId: val, unitCost: inv?.costPerUnit ?? p.unitCost }
                              : p
                          )
                        );
                      }}
                    >
                      <SelectTrigger><SelectValue placeholder="Item" /></SelectTrigger>
                      <SelectContent>
                        {inventoryItems.map((i) => (
                          <SelectItem key={i.id} value={i.id}>{i.name} ({i.unit})</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="col-span-3">
                    <Input
                      value={line.quantityOrdered}
                      onChange={(e) =>
                        setPoLines((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, quantityOrdered: e.target.value } : p))
                        )
                      }
                      placeholder="Qty"
                    />
                  </div>
                  <div className="col-span-3">
                    <Input
                      value={line.unitCost}
                      onChange={(e) =>
                        setPoLines((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, unitCost: e.target.value } : p))
                        )
                      }
                      placeholder="Unit Cost"
                    />
                  </div>
                  <div className="col-span-1 text-right">
                    {poLines.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setPoLines((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div>
              <label className="text-sm font-medium">Notes</label>
              <Textarea value={poNotes} onChange={(e) => setPoNotes(e.target.value)} rows={2} />
            </div>

            <div className="flex justify-end gap-6 rounded-md bg-muted p-3 text-sm">
              <span>Subtotal: <strong>{formatPrice(draftPreview.subtotal, currency)}</strong></span>
              <span>Total: <strong>{formatPrice(draftPreview.total, currency)}</strong></span>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPoDialogOpen(false)}>Cancel</Button>
            <Button
              disabled={!poSupplierId || poLines.some((l) => !l.inventoryItemId) || savePoMutation.isPending}
              onClick={() => savePoMutation.mutate()}
            >
              {savePoMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save Draft PO
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Receive Goods Dialog ────────────────────────────────────────── */}
      <Dialog open={!!receivePo} onOpenChange={(open) => { if (!open) setReceivePo(null); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Receive Goods — {receivePo?.poNumber}</DialogTitle>
            <DialogDescription>Enter quantities received per item or receive all remaining quantities.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 max-h-[60vh] overflow-y-auto">
            {(receivePo?.items ?? []).map((item) => (
              <div key={item.id} className="space-y-2 border-b pb-3">
                <div className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-5">
                    <div className="font-medium text-sm">{item.itemName}</div>
                    <div className="text-xs text-muted-foreground">
                      Ordered: {item.quantityOrdered} {item.unit} · Received: {item.quantityReceived} · Cost: {formatPrice(item.unitCost, currency)}
                    </div>
                  </div>
                  <div className="col-span-4">
                    <Input
                      value={receiveQtyMap[item.id] ?? "0.00"}
                      onChange={(e) => setReceiveQtyMap((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder="Qty to receive"
                    />
                  </div>
                  <div className="col-span-3 text-xs text-muted-foreground">{item.unit}</div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    value={receiveBatchMap[item.id]?.batchNumber ?? ""}
                    onChange={(e) =>
                      setReceiveBatchMap((prev) => ({
                        ...prev,
                        [item.id]: {
                          batchNumber: e.target.value,
                          expiryDate: prev[item.id]?.expiryDate ?? "",
                        },
                      }))
                    }
                    placeholder="Lot / Batch # (optional)"
                    className="h-8 text-xs"
                  />
                  <Input
                    type="date"
                    value={receiveBatchMap[item.id]?.expiryDate ?? ""}
                    onChange={(e) =>
                      setReceiveBatchMap((prev) => ({
                        ...prev,
                        [item.id]: {
                          batchNumber: prev[item.id]?.batchNumber ?? "",
                          expiryDate: e.target.value,
                        },
                      }))
                    }
                    className="h-8 text-xs"
                  />
                </div>
              </div>
            ))}
            <div>
              <label className="text-sm font-medium">Receiving Notes</label>
              <Input value={receiveNotes} onChange={(e) => setReceiveNotes(e.target.value)} placeholder="Delivery note / invoice #" />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setReceivePo(null)}>Cancel</Button>
            <Button
              variant="secondary"
              disabled={receivePoMutation.isPending}
              onClick={() => receivePoMutation.mutate(false)}
            >
              Receive Entered
            </Button>
            <Button
              disabled={receivePoMutation.isPending}
              onClick={() => receivePoMutation.mutate(true)}
            >
              {receivePoMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Receive All Remaining
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <PrintablePoDialog po={printPo} currency={currency} onClose={() => setPrintPo(null)} />
    </>
  );
}
