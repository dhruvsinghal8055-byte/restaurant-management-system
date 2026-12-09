import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { TabsContent } from "@/components/ui/tabs";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { History, Layers, Loader2, RefreshCw } from "lucide-react";

interface BatchRecord {
  id: string;
  inventoryItemId: string;
  itemName: string;
  itemUnit: string;
  supplierName: string | null;
  poNumber: string | null;
  batchNumber: string;
  receivedQuantity: string;
  remainingQuantity: string;
  unitCost: string;
  receivedAt: string;
  expiryDate: string | null;
  isExpired: boolean;
  isExpiringSoon: boolean;
  isDepleted: boolean;
}

interface BatchMovementRecord {
  id: string;
  movementType: string;
  quantity: string;
  previousRemaining: string;
  newRemaining: string;
  notes: string | null;
  createdAt: string;
}

export function BatchesTab({
  restaurantId,
  accessToken,
}: {
  restaurantId: string;
  accessToken: string | null;
}) {
  const { toast } = useToast();
  const [statusFilter, setStatusFilter] = useState("all");
  const [warningDaysInput, setWarningDaysInput] = useState("");
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);

  const { data, isLoading } = useQuery<{ batches: BatchRecord[]; expiryWarningDays: number }>({
    queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`, statusFilter],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/inventory-batches?status=${encodeURIComponent(statusFilter)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error("Failed to load batches");
      const json = await res.json();
      if (!warningDaysInput && json.expiryWarningDays !== undefined) {
        setWarningDaysInput(String(json.expiryWarningDays));
      }
      return json;
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: movementsData, isLoading: loadingMovements } = useQuery<{
    batch: BatchRecord;
    movements: BatchMovementRecord[];
  }>({
    queryKey: [`/api/restaurants/${restaurantId}/inventory-batches/${selectedBatchId}/movements`],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/inventory-batches/${selectedBatchId}/movements`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error("Failed to load batch movements");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken && !!selectedBatchId,
  });

  const saveWarningMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-expiry-settings`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ expiryWarningDays: Number(warningDaysInput || 7) }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to update expiry warning window");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-alerts`] });
      toast({ title: "Expiry Window Updated", description: "Expiry alerts refreshed." });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const syncAlertsMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-alerts/sync-expiry`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to sync expiry alerts");
      return res.json();
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-alerts`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`] });
      toast({
        title: "Expiry Alerts Synced",
        description: `${res.activeAlerts ?? 0} item(s) currently have active expiry alerts.`,
      });
    },
  });

  const batches = data?.batches ?? [];

  return (
    <TabsContent value="batches" className="mt-4 space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Layers className="h-4 w-4" />
                Batches, Lots &amp; FEFO Expiry Tracking
              </CardTitle>
              <CardDescription>
                Orders consume valid stock First-Expired, First-Out (FEFO) and never consume expired batches.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">Warning (days):</span>
                <Input
                  type="number"
                  min={0}
                  max={365}
                  className="w-20 h-8"
                  value={warningDaysInput}
                  onChange={(e) => setWarningDaysInput(e.target.value)}
                  data-testid="input-expiry-warning-days"
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => saveWarningMutation.mutate()}
                  disabled={saveWarningMutation.isPending}
                >
                  Save
                </Button>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => syncAlertsMutation.mutate()}
                disabled={syncAlertsMutation.isPending}
              >
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                Sync Expiry Alerts
              </Button>
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger className="w-36 h-8" data-testid="select-batch-filter">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Batches</SelectItem>
                  <SelectItem value="active">Active (Valid)</SelectItem>
                  <SelectItem value="expiring">Expiring Soon</SelectItem>
                  <SelectItem value="expired">Expired</SelectItem>
                  <SelectItem value="depleted">Depleted</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : batches.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">
              No batches recorded yet. Receive a purchase order with optional lot &amp; expiry dates to create batches.
            </p>
          ) : (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead>Lot / Batch #</TableHead>
                    <TableHead>Supplier / PO</TableHead>
                    <TableHead className="text-right">Remaining / Received</TableHead>
                    <TableHead>Expiry Date</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Ledger</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {batches.map((b) => (
                    <TableRow key={b.id} data-testid={`row-batch-${b.id}`}>
                      <TableCell className="font-medium">{b.itemName}</TableCell>
                      <TableCell className="font-mono text-xs">{b.batchNumber}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <div>{b.supplierName || "—"}</div>
                        <div>{b.poNumber || ""}</div>
                      </TableCell>
                      <TableCell className="text-right">
                        {b.remainingQuantity} / {b.receivedQuantity} {b.itemUnit}
                      </TableCell>
                      <TableCell className="text-xs">
                        {b.expiryDate ? new Date(b.expiryDate).toLocaleDateString() : "No expiry"}
                      </TableCell>
                      <TableCell>
                        {b.isDepleted ? (
                          <Badge variant="secondary">Depleted</Badge>
                        ) : b.isExpired ? (
                          <Badge variant="destructive">Expired</Badge>
                        ) : b.isExpiringSoon ? (
                          <Badge variant="outline" className="border-amber-500 text-amber-700">
                            Expiring Soon
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="border-green-500 text-green-700">
                            Valid
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setSelectedBatchId(b.id)}
                          data-testid={`button-batch-movements-${b.id}`}
                        >
                          <History className="h-4 w-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!selectedBatchId} onOpenChange={(open) => !open && setSelectedBatchId(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Batch Movement Ledger</DialogTitle>
            <DialogDescription>
              Lot {movementsData?.batch?.batchNumber || ""} — FEFO deductions, restorations, and waste.
            </DialogDescription>
          </DialogHeader>
          {loadingMovements ? (
            <div className="flex justify-center py-6">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : (
            <div className="max-h-[55vh] overflow-y-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Type</TableHead>
                    <TableHead className="text-right">Delta</TableHead>
                    <TableHead className="text-right">Remaining</TableHead>
                    <TableHead>Notes</TableHead>
                    <TableHead>When</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(movementsData?.movements ?? []).map((m) => (
                    <TableRow key={m.id}>
                      <TableCell className="uppercase text-xs font-medium">{m.movementType}</TableCell>
                      <TableCell className="text-right font-mono">{m.quantity}</TableCell>
                      <TableCell className="text-right font-mono">{m.newRemaining}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{m.notes || "—"}</TableCell>
                      <TableCell className="text-xs">{new Date(m.createdAt).toLocaleString()}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </TabsContent>
  );
}
