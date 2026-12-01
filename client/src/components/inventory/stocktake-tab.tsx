import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { formatPrice } from "@/lib/currency";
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import {
  ClipboardCheck,
  Plus,
  Send,
  CheckCircle2,
  XCircle,
  Loader2,
  Pencil,
} from "lucide-react";

export interface StocktakeInventoryItemRef {
  id: string;
  name: string;
  unit: string;
  currentStock: string;
  costPerUnit: string;
}

interface StocktakeItemRecord {
  id: string;
  inventoryItemId: string;
  itemName: string;
  unit: string;
  systemQuantity: string;
  countedQuantity: string;
  varianceQuantity: string;
  unitCost: string;
  varianceCost: string;
  notes: string | null;
}

interface StocktakeSessionRecord {
  id: string;
  sessionNumber: string;
  title: string;
  status: "draft" | "in_progress" | "submitted" | "approved" | "cancelled";
  notes: string | null;
  totalItemsCounted: number;
  totalVarianceCost: string;
  createdAt: string;
  submittedAt: string | null;
  approvedAt: string | null;
  items?: StocktakeItemRecord[];
}

const STATUS_BADGE: Record<string, { label: string; className: string }> = {
  draft: { label: "Draft", className: "bg-slate-100 text-slate-800 border-slate-300" },
  in_progress: { label: "In Progress", className: "bg-blue-100 text-blue-800 border-blue-300" },
  submitted: { label: "Submitted", className: "bg-amber-100 text-amber-800 border-amber-300" },
  approved: { label: "Approved", className: "bg-green-100 text-green-800 border-green-300" },
  cancelled: { label: "Cancelled", className: "bg-red-100 text-red-800 border-red-300" },
};

interface StocktakeTabProps {
  restaurantId: string;
  accessToken: string | null;
  currency: string;
  inventoryItems: StocktakeInventoryItemRef[];
}

export function StocktakeTab({
  restaurantId,
  accessToken,
  currency,
  inventoryItems,
}: StocktakeTabProps) {
  const { toast } = useToast();
  const authHeaders: Record<string, string> = {
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    "Content-Type": "application/json",
  };

  // New session dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");

  // Count dialog
  const [countSession, setCountSession] = useState<StocktakeSessionRecord | null>(null);
  const [countMap, setCountMap] = useState<Record<string, string>>({});

  const { data: sessions = [], isLoading } = useQuery<StocktakeSessionRecord[]>({
    queryKey: ["/api/restaurants", restaurantId, "stocktakes"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/stocktakes`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch stocktake sessions");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "stocktakes"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory", "summary"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-transactions"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "inventory-alerts"] });
  };

  const createSessionMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/stocktakes`, {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ title: title.trim(), notes: notes.trim() || undefined }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to create stocktake session");
      }
      return res.json();
    },
    onSuccess: (created) => {
      invalidateAll();
      setCreateOpen(false);
      setTitle("");
      setNotes("");
      openCountDialog(created);
      toast({ title: "Stocktake session created" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const saveCountsMutation = useMutation({
    mutationFn: async () => {
      if (!countSession) return;
      const items = Object.entries(countMap)
        .filter(([, val]) => val.trim() !== "")
        .map(([inventoryItemId, countedQuantity]) => ({ inventoryItemId, countedQuantity }));
      const res = await fetch(`/api/restaurants/${restaurantId}/stocktakes/${countSession.id}/counts`, {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ items }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to save counts");
      }
      return res.json();
    },
    onSuccess: () => {
      invalidateAll();
      setCountSession(null);
      toast({ title: "Physical counts saved" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const actionMutation = useMutation({
    mutationFn: async ({ sessionId, action }: { sessionId: string; action: "submit" | "approve" | "cancel" }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/stocktakes/${sessionId}/${action}`, {
        method: "POST",
        headers: {
          ...authHeaders,
          ...(action === "approve" ? { "Idempotency-Key": `ui-st-approve-${sessionId}-${Date.now()}` } : {}),
        },
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to ${action} stocktake`);
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      invalidateAll();
      toast({
        title:
          vars.action === "submit"
            ? "Stocktake submitted for approval"
            : vars.action === "approve"
            ? "Stocktake approved and inventory reconciled"
            : "Stocktake cancelled",
      });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const openCountDialog = (s: StocktakeSessionRecord) => {
    setCountSession(s);
    const map: Record<string, string> = {};
    for (const inv of inventoryItems) {
      const existing = (s.items ?? []).find((i) => i.inventoryItemId === inv.id);
      map[inv.id] = existing ? existing.countedQuantity : inv.currentStock;
    }
    setCountMap(map);
  };

  return (
    <>
      <TabsContent value="stocktake" className="mt-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">Stocktake & Reconciliation</h2>
            <p className="text-sm text-muted-foreground">Count physical stock, review system variances, and approve adjustments.</p>
          </div>
          <Button
            onClick={() => {
              setTitle(`Stocktake ${new Date().toISOString().slice(0, 10)}`);
              setNotes("");
              setCreateOpen(true);
            }}
            disabled={inventoryItems.length === 0}
            data-testid="button-new-stocktake"
          >
            <Plus className="mr-2 h-4 w-4" />
            New Stocktake
          </Button>
        </div>

        {isLoading ? (
          <Skeleton className="h-48 w-full" />
        ) : sessions.length > 0 ? (
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Session #</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Counted Items</TableHead>
                  <TableHead>Variance Cost</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sessions.map((s) => {
                  const badge = STATUS_BADGE[s.status] ?? { label: s.status, className: "" };
                  return (
                    <TableRow key={s.id} data-testid={`row-stocktake-${s.id}`}>
                      <TableCell className="font-mono font-medium">{s.sessionNumber}</TableCell>
                      <TableCell>{s.title}</TableCell>
                      <TableCell>{s.totalItemsCounted}</TableCell>
                      <TableCell className="font-medium">{formatPrice(s.totalVarianceCost, currency)}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={badge.className}>{badge.label}</Badge>
                      </TableCell>
                      <TableCell className="text-right space-x-2">
                        {["draft", "in_progress"].includes(s.status) && (
                          <>
                            <Button variant="outline" size="sm" onClick={() => openCountDialog(s)}>
                              <Pencil className="mr-1 h-3 w-3" /> Count
                            </Button>
                            <Button
                              variant="default"
                              size="sm"
                              disabled={s.totalItemsCounted === 0 || actionMutation.isPending}
                              onClick={() => actionMutation.mutate({ sessionId: s.id, action: "submit" })}
                            >
                              <Send className="mr-1 h-3 w-3" /> Submit
                            </Button>
                          </>
                        )}
                        {s.status === "submitted" && (
                          <Button
                            variant="default"
                            size="sm"
                            disabled={actionMutation.isPending}
                            onClick={() => actionMutation.mutate({ sessionId: s.id, action: "approve" })}
                          >
                            <CheckCircle2 className="mr-1 h-3 w-3" /> Approve
                          </Button>
                        )}
                        {["draft", "in_progress", "submitted"].includes(s.status) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={actionMutation.isPending}
                            onClick={() => actionMutation.mutate({ sessionId: s.id, action: "cancel" })}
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
            <ClipboardCheck className="mb-4 h-12 w-12 text-muted-foreground" />
            <p className="text-lg font-medium">No stocktake sessions yet</p>
            <p className="mb-4 text-sm text-muted-foreground">Start a stocktake session to count physical inventory and reconcile variances.</p>
          </div>
        )}
      </TabsContent>

      {/* Create Stocktake Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New Stocktake Session</DialogTitle>
            <DialogDescription>Create a count session to record physical stock quantities.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div>
              <label className="text-sm font-medium">Title *</label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Weekly Kitchen Count" />
            </div>
            <div>
              <label className="text-sm font-medium">Notes</label>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              disabled={!title.trim() || createSessionMutation.isPending}
              onClick={() => createSessionMutation.mutate()}
            >
              {createSessionMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Create Session
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Record Counts Dialog */}
      <Dialog open={!!countSession} onOpenChange={(open) => { if (!open) setCountSession(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Count Items — {countSession?.sessionNumber}</DialogTitle>
            <DialogDescription>Enter physical quantities for each item. Variances are calculated against current system stock.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 max-h-[60vh] overflow-y-auto pr-1">
            {inventoryItems.map((inv) => {
              const sysMinor = parseMonetaryInput(inv.currentStock, { maxDecimals: 2, allowNegative: true }).minorUnits ?? BigInt(0);
              const cntParsed = parseMonetaryInput(countMap[inv.id] ?? "", { maxDecimals: 2, allowNegative: false });
              const varStr = cntParsed.valid && cntParsed.minorUnits !== undefined
                ? fromMinorUnits(cntParsed.minorUnits - sysMinor, 2)
                : "—";
              return (
                <div key={inv.id} className="grid grid-cols-12 gap-2 items-center border-b pb-2">
                  <div className="col-span-5">
                    <div className="font-medium text-sm">{inv.name}</div>
                    <div className="text-xs text-muted-foreground">System: {inv.currentStock} {inv.unit}</div>
                  </div>
                  <div className="col-span-4">
                    <Input
                      value={countMap[inv.id] ?? ""}
                      onChange={(e) => setCountMap((prev) => ({ ...prev, [inv.id]: e.target.value }))}
                      placeholder={`Count (${inv.unit})`}
                    />
                  </div>
                  <div className="col-span-3 text-right text-sm font-mono">
                    Var: {varStr}
                  </div>
                </div>
              );
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCountSession(null)}>Cancel</Button>
            <Button disabled={saveCountsMutation.isPending} onClick={() => saveCountsMutation.mutate()}>
              {saveCountsMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save Counts
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
