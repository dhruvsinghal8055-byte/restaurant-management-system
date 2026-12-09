import { useMutation, useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { formatPrice } from "@/lib/currency";
import { useToast } from "@/hooks/use-toast";
import { TabsContent } from "@/components/ui/tabs";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ShieldAlert, TrendingUp } from "lucide-react";

interface ControlsState {
  lowStockWarningEnabled: boolean;
  outOfStockBlockingEnabled: boolean;
  auto86Enabled: boolean;
}

interface AnalyticsResponse {
  totalPriceVariance: string;
  priceVarianceItems: Array<{
    purchaseOrderId: string;
    poNumber: string;
    supplierName: string;
    itemName: string;
    quantityOrdered: string;
    contractedUnitPrice: string;
    actualUnitCost: string;
    unitVariance: string;
    totalSpendVariance: string;
  }>;
  leadTimePerformance: Array<{
    supplierId: string;
    supplierName: string;
    completedCount: number;
    onTimeCount: number;
    onTimeRatePct: number;
    avgLeadTimeDays: number;
  }>;
  purchaseHistory: Array<{
    id: string;
    poNumber: string;
    supplierName: string;
    status: string;
    currency: string;
    total: string;
    receiptCount: number;
    createdAt: string;
  }>;
}

export function ProcurementAnalyticsTab({
  restaurantId,
  accessToken,
  currency,
}: {
  restaurantId: string;
  accessToken: string | null;
  currency: string;
}) {
  const { toast } = useToast();

  const { data: controls } = useQuery<ControlsState>({
    queryKey: [`/api/restaurants/${restaurantId}/inventory-controls`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-controls`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to load inventory controls");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: analytics } = useQuery<AnalyticsResponse>({
    queryKey: [`/api/restaurants/${restaurantId}/procurement-analytics`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/procurement-analytics`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to load procurement analytics");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const updateControlsMutation = useMutation({
    mutationFn: async (patch: Partial<ControlsState>) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-controls`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to update inventory controls");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-controls`] });
      toast({ title: "Stock Guard Settings Updated" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <TabsContent value="controls-analytics" className="mt-4 space-y-6">
      <Card data-testid="card-inventory-controls">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <ShieldAlert className="h-4 w-4" />
            POS &amp; QR Stock Guards &amp; Auto-86 Controls
          </CardTitle>
          <CardDescription>
            Independently enable low-stock warnings, out-of-stock order blocking, and automatic menu 86ing.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <div className="font-medium text-sm">Low-Stock Warnings</div>
              <div className="text-xs text-muted-foreground">
                Return stock warnings on POS and QR order creation when an ingredient drops to/below min level.
              </div>
            </div>
            <Switch
              checked={Boolean(controls?.lowStockWarningEnabled)}
              onCheckedChange={(v) => updateControlsMutation.mutate({ lowStockWarningEnabled: v })}
              data-testid="switch-low-stock-warning"
            />
          </div>

          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <div className="font-medium text-sm">Out-of-Stock Order Blocking</div>
              <div className="text-xs text-muted-foreground">
                Atomically block POS and QR orders (409) when required recipe inventory is insufficient.
              </div>
            </div>
            <Switch
              checked={Boolean(controls?.outOfStockBlockingEnabled)}
              onCheckedChange={(v) => updateControlsMutation.mutate({ outOfStockBlockingEnabled: v })}
              data-testid="switch-oos-blocking"
            />
          </div>

          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <div className="font-medium text-sm">Automatic 86 (Menu Availability Sync)</div>
              <div className="text-xs text-muted-foreground">
                Automatically disable menu items when recipe stock runs out and restore them on restock (respects manual overrides).
              </div>
            </div>
            <Switch
              checked={Boolean(controls?.auto86Enabled)}
              onCheckedChange={(v) => updateControlsMutation.mutate({ auto86Enabled: v })}
              data-testid="switch-auto-86"
            />
          </div>
        </CardContent>
      </Card>

      <Card data-testid="card-procurement-analytics">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <TrendingUp className="h-4 w-4" />
            Procurement Analytics &amp; Price Variance
          </CardTitle>
          <CardDescription>
            Contracted catalog vs. actual PO unit prices, supplier lead-time performance, and purchase history.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="text-sm">
            Total Price Variance vs. Contract:{" "}
            <Badge variant={Number(analytics?.totalPriceVariance ?? 0) > 0 ? "destructive" : "secondary"}>
              {formatPrice(analytics?.totalPriceVariance ?? "0.00", currency)}
            </Badge>
          </div>

          {(analytics?.priceVarianceItems ?? []).length > 0 && (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>PO #</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead>Item</TableHead>
                    <TableHead className="text-right">Contracted</TableHead>
                    <TableHead className="text-right">Actual</TableHead>
                    <TableHead className="text-right">Spend Variance</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {analytics!.priceVarianceItems.map((row, idx) => (
                    <TableRow key={`${row.purchaseOrderId}-${idx}`}>
                      <TableCell className="font-mono text-xs">{row.poNumber}</TableCell>
                      <TableCell>{row.supplierName}</TableCell>
                      <TableCell>{row.itemName}</TableCell>
                      <TableCell className="text-right">{formatPrice(row.contractedUnitPrice, currency)}</TableCell>
                      <TableCell className="text-right">{formatPrice(row.actualUnitCost, currency)}</TableCell>
                      <TableCell className="text-right font-medium">
                        {formatPrice(row.totalSpendVariance, currency)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {(analytics?.leadTimePerformance ?? []).length > 0 && (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Supplier</TableHead>
                    <TableHead className="text-right">Completed POs</TableHead>
                    <TableHead className="text-right">On-Time Rate</TableHead>
                    <TableHead className="text-right">Avg Lead Time</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {analytics!.leadTimePerformance.map((s) => (
                    <TableRow key={s.supplierId}>
                      <TableCell className="font-medium">{s.supplierName}</TableCell>
                      <TableCell className="text-right">{s.completedCount}</TableCell>
                      <TableCell className="text-right">{s.onTimeRatePct}%</TableCell>
                      <TableCell className="text-right">{s.avgLeadTimeDays}d</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </TabsContent>
  );
}
