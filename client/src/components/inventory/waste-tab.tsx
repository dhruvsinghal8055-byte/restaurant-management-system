import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { formatPrice } from "@/lib/currency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { Trash2, Plus, Loader2, AlertOctagon } from "lucide-react";

export interface WasteInventoryItemRef {
  id: string;
  name: string;
  unit: string;
  currentStock: string;
  costPerUnit: string;
}

interface WasteLogRecord {
  id: string;
  inventoryItemId: string;
  itemName: string;
  reason: "expired" | "damaged" | "preparation_waste" | "spoilage" | "other";
  quantity: string;
  unit: string;
  unitCost: string;
  totalCostImpact: string;
  notes: string | null;
  recordedByName: string | null;
  wastedAt: string;
}

interface WasteSummary {
  totalEvents: number;
  totalQuantity: string;
  totalCostImpact: string;
  byReason: Array<{
    reason: string;
    count: number;
    totalQuantity: string;
    totalCostImpact: string;
  }>;
}

const REASON_LABELS: Record<string, { label: string; className: string }> = {
  expired: { label: "Expired", className: "bg-red-100 text-red-800 border-red-300" },
  damaged: { label: "Damaged", className: "bg-orange-100 text-orange-800 border-orange-300" },
  preparation_waste: { label: "Prep Waste", className: "bg-amber-100 text-amber-800 border-amber-300" },
  spoilage: { label: "Spoilage", className: "bg-purple-100 text-purple-800 border-purple-300" },
  other: { label: "Other", className: "bg-slate-100 text-slate-800 border-slate-300" },
};

interface WasteTabProps {
  restaurantId: string;
  accessToken: string | null;
  currency: string;
  inventoryItems: WasteInventoryItemRef[];
}

export function WasteTab({
  restaurantId,
  accessToken,
  currency,
  inventoryItems,
}: WasteTabProps) {
  const { toast } = useToast();
  const authHeaders: Record<string, string> = {
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    "Content-Type": "application/json",
  };

  // Filters
  const [filterItemId, setFilterItemId] = useState<string>("all");
  const [filterReason, setFilterReason] = useState<string>("all");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");

  // Record dialog
  const [dialogOpen, setDialogOpen] = useState(false);
  const [itemId, setItemId] = useState<string>("");
  const [batchId, setBatchId] = useState<string>("auto");
  const [quantity, setQuantity] = useState<string>("");
  const [reason, setReason] = useState<string>("expired");
  const [notes, setNotes] = useState<string>("");

  const { data: itemBatchesData } = useQuery<{
    batches: Array<{ id: string; batchNumber: string; remainingQuantity: string; expiryDate: string | null; isExpired: boolean }>;
  }>({
    queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`, "waste-picker", itemId],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/inventory-batches?inventoryItemId=${encodeURIComponent(itemId)}`,
        { headers: authHeaders, credentials: "include" }
      );
      if (!res.ok) return { batches: [] };
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId && !!itemId && dialogOpen,
  });
  const availableBatches = (itemBatchesData?.batches ?? []).filter((b) => Number(b.remainingQuantity) > 0);

  const buildFilterQuery = () => {
    const qs = new URLSearchParams();
    if (filterItemId !== "all") qs.set("inventoryItemId", filterItemId);
    if (filterReason !== "all") qs.set("reason", filterReason);
    if (startDate) qs.set("startDate", new Date(`${startDate}T00:00:00.000Z`).toISOString());
    if (endDate) qs.set("endDate", new Date(`${endDate}T23:59:59.999Z`).toISOString());
    const str = qs.toString();
    return str ? `?${str}` : "";
  };

  const querySuffix = buildFilterQuery();

  const { data: logs = [], isLoading: loadingLogs } = useQuery<WasteLogRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "inventory-waste", querySuffix],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-waste${querySuffix}`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch waste logs");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: summary } = useQuery<WasteSummary>({
    queryKey: ["/api/restaurants", restaurantId, "inventory-waste", "summary", querySuffix],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-waste/summary${querySuffix}`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch waste summary");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const recordWasteMutation = useMutation({
    mutationFn: async () => {
      const selectedItem = inventoryItems.find((i) => i.id === itemId);
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-waste`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Idempotency-Key": `ui-waste-${itemId}-${Date.now()}`,
        },
        credentials: "include",
        body: JSON.stringify({
          inventoryItemId: itemId,
          quantity,
          unit: selectedItem?.unit,
          reason,
          notes: notes.trim() || undefined,
          ...(batchId && batchId !== "auto" ? { batchId } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to record waste");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-waste"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-transactions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-alerts"] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`] });
      setDialogOpen(false);
      setBatchId("auto");
      setQuantity("");
      setNotes("");
      toast({ title: "Waste recorded and stock deducted" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const selectedItem = inventoryItems.find((i) => i.id === itemId);

  return (
    <>
      <TabsContent value="waste" className="mt-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Waste & Spoilage</h2>
            <p className="text-sm text-muted-foreground">Track expired, damaged, and prep waste with exact cost impact.</p>
          </div>
          <Button
            onClick={() => {
              setItemId(inventoryItems[0]?.id ?? "");
              setQuantity("");
              setReason("expired");
              setNotes("");
              setDialogOpen(true);
            }}
            disabled={inventoryItems.length === 0}
            data-testid="button-record-waste"
          >
            <Plus className="mr-2 h-4 w-4" />
            Record Waste
          </Button>
        </div>

        {/* Summary Cards */}
        <div className="grid gap-4 sm:grid-cols-3">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Waste Events</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{summary?.totalEvents ?? 0}</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Total Cost Impact</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-red-600">{formatPrice(summary?.totalCostImpact ?? "0.00", currency)}</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">By Reason</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-1.5">
              {(summary?.byReason ?? []).length > 0 ? (
                summary!.byReason.map((b) => (
                  <Badge key={b.reason} variant="outline" className={REASON_LABELS[b.reason]?.className ?? ""}>
                    {REASON_LABELS[b.reason]?.label ?? b.reason}: {formatPrice(b.totalCostImpact, currency)}
                  </Badge>
                ))
              ) : (
                <span className="text-sm text-muted-foreground">No recorded waste</span>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Filters */}
        <div className="grid gap-3 sm:grid-cols-4">
          <Select value={filterItemId} onValueChange={setFilterItemId}>
            <SelectTrigger><SelectValue placeholder="All items" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Items</SelectItem>
              {inventoryItems.map((i) => (
                <SelectItem key={i.id} value={i.id}>{i.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={filterReason} onValueChange={setFilterReason}>
            <SelectTrigger><SelectValue placeholder="All reasons" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Reasons</SelectItem>
              {Object.entries(REASON_LABELS).map(([k, v]) => (
                <SelectItem key={k} value={k}>{v.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} aria-label="Start date" />
          <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} aria-label="End date" />
        </div>

        {/* History Table */}
        {loadingLogs ? (
          <Skeleton className="h-48 w-full" />
        ) : logs.length > 0 ? (
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Item</TableHead>
                  <TableHead>Quantity</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Cost Impact</TableHead>
                  <TableHead>Staff</TableHead>
                  <TableHead>Notes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logs.map((log) => {
                  const badge = REASON_LABELS[log.reason] ?? { label: log.reason, className: "" };
                  return (
                    <TableRow key={log.id} data-testid={`row-waste-${log.id}`}>
                      <TableCell className="text-sm">{new Date(log.wastedAt).toLocaleString()}</TableCell>
                      <TableCell className="font-medium">{log.itemName}</TableCell>
                      <TableCell>{log.quantity} {log.unit}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={badge.className}>{badge.label}</Badge>
                      </TableCell>
                      <TableCell className="font-medium text-red-600">{formatPrice(log.totalCostImpact, currency)}</TableCell>
                      <TableCell className="text-sm">{log.recordedByName || "—"}</TableCell>
                      <TableCell className="text-sm text-muted-foreground">{log.notes || "—"}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed p-12 text-center">
            <AlertOctagon className="mb-4 h-12 w-12 text-muted-foreground" />
            <p className="text-lg font-medium">No waste records</p>
            <p className="text-sm text-muted-foreground">Recorded waste and spoilage events will appear here.</p>
          </div>
        )}
      </TabsContent>

      {/* Record Waste Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Trash2 className="h-4 w-4 text-red-600" />
              Record Waste & Spoilage
            </DialogTitle>
            <DialogDescription>Deduct wasted stock atomically and log cost impact.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div>
              <label className="text-sm font-medium">Inventory Item *</label>
              <Select value={itemId} onValueChange={(v) => { setItemId(v); setBatchId("auto"); }}>
                <SelectTrigger><SelectValue placeholder="Select item" /></SelectTrigger>
                <SelectContent>
                  {inventoryItems.map((i) => (
                    <SelectItem key={i.id} value={i.id}>
                      {i.name} ({i.currentStock} {i.unit} available)
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {availableBatches.length > 0 && (
              <div>
                <label className="text-sm font-medium">Batch / Lot (optional)</label>
                <Select value={batchId} onValueChange={setBatchId}>
                  <SelectTrigger><SelectValue placeholder="Auto (FEFO / Expired first)" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto (FEFO / Expired first)</SelectItem>
                    {availableBatches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.batchNumber} ({b.remainingQuantity} rem{b.expiryDate ? ` · exp ${new Date(b.expiryDate).toLocaleDateString()}` : ""}{b.isExpired ? " · EXPIRED" : ""})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-sm font-medium">
                  Quantity {selectedItem ? `(${selectedItem.unit})` : ""} *
                </label>
                <Input value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="1.00" />
              </div>
              <div>
                <label className="text-sm font-medium">Reason *</label>
                <Select value={reason} onValueChange={setReason}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(REASON_LABELS).map(([k, v]) => (
                      <SelectItem key={k} value={k}>{v.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div>
              <label className="text-sm font-medium">Notes</label>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional details" rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={!itemId || !quantity.trim() || recordWasteMutation.isPending}
              onClick={() => recordWasteMutation.mutate()}
              data-testid="button-submit-waste"
            >
              {recordWasteMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Record Waste
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
