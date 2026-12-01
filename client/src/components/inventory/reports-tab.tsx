/**
 * Inventory Valuation & Reports Dashboard Tab
 *
 * Renders multi-section valuation, purchasing, consumption, waste, stocktake,
 * and movement reports with restaurant-aware currency formatting (INR / en-IN
 * by default) and formula-safe CSV export.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DEFAULT_CURRENCY_CODE, formatPrice } from "@/lib/currency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { Download } from "lucide-react";

interface ReportTabProps {
  restaurantId: string;
  accessToken: string | null;
  inventoryItems: Array<{ id: string; name: string }>;
  suppliers: Array<{ id: string; name: string }>;
}

export function InventoryReportsTab({
  restaurantId,
  accessToken,
  inventoryItems,
  suppliers,
}: ReportTabProps) {
  const { toast } = useToast();
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [itemId, setItemId] = useState("all");
  const [supplierId, setSupplierId] = useState("all");
  const [txType, setTxType] = useState("all");
  const [activeSection, setActiveSection] = useState("valuation");

  const authHeaders: Record<string, string> = {
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };

  const buildQuery = () => {
    const qs = new URLSearchParams();
    if (startDate) qs.set("startDate", new Date(`${startDate}T00:00:00.000Z`).toISOString());
    if (endDate) qs.set("endDate", new Date(`${endDate}T23:59:59.999Z`).toISOString());
    if (itemId !== "all") qs.set("inventoryItemId", itemId);
    if (supplierId !== "all") qs.set("supplierId", supplierId);
    if (txType !== "all") qs.set("transactionType", txType);
    const s = qs.toString();
    return s ? `?${s}` : "";
  };

  const querySuffix = buildQuery();

  const { data: report, isLoading } = useQuery<any>({
    queryKey: ["/api/restaurants", restaurantId, "inventory-reports", querySuffix],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory-reports${querySuffix}`, {
        headers: authHeaders,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load inventory valuation report");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const handleExportCsv = async () => {
    try {
      const sep = querySuffix ? "&" : "?";
      const res = await fetch(
        `/api/restaurants/${restaurantId}/inventory-reports/export${querySuffix}${sep}section=${activeSection}`,
        { headers: authHeaders, credentials: "include" }
      );
      if (!res.ok) throw new Error("Failed to export CSV");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `inventory-${activeSection}-report.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      toast({ title: "Export failed", description: e.message, variant: "destructive" });
    }
  };

  const reportCurrency = report?.currency || DEFAULT_CURRENCY_CODE;
  const fmt = (val: string | number | null | undefined) => formatPrice(val, reportCurrency);

  return (
    <TabsContent value="reports" className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Inventory Valuation & Reports</h2>
          <p className="text-sm text-muted-foreground">
            Current stock valuation, purchasing spend, consumption, waste, stocktake variances, and movement history.
          </p>
        </div>
        <Button variant="outline" onClick={handleExportCsv} data-testid="button-export-inventory-csv">
          <Download className="mr-2 h-4 w-4" />
          Export CSV ({activeSection})
        </Button>
      </div>

      {/* Filters */}
      <div className="grid gap-3 sm:grid-cols-5">
        <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} aria-label="Start date" />
        <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} aria-label="End date" />
        <Select value={itemId} onValueChange={setItemId}>
          <SelectTrigger><SelectValue placeholder="All Items" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Items</SelectItem>
            {inventoryItems.map((i) => (
              <SelectItem key={i.id} value={i.id}>{i.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={supplierId} onValueChange={setSupplierId}>
          <SelectTrigger><SelectValue placeholder="All Suppliers" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Suppliers</SelectItem>
            {suppliers.map((s) => (
              <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={txType} onValueChange={setTxType}>
          <SelectTrigger><SelectValue placeholder="All Types" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Tx Types</SelectItem>
            <SelectItem value="restock">Restock</SelectItem>
            <SelectItem value="sale">Sale</SelectItem>
            <SelectItem value="return">Return</SelectItem>
            <SelectItem value="waste">Waste</SelectItem>
            <SelectItem value="adjustment">Adjustment</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {isLoading || !report ? (
        <Skeleton className="h-48 w-full" />
      ) : (
        <>
          {/* Summary Cards */}
          <div className="grid gap-3 sm:grid-cols-5">
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-xs text-muted-foreground">Current Stock Value</CardTitle></CardHeader>
              <CardContent>
                <div className="text-xl font-bold">{fmt(report.summary.totalStockValue)}</div>
                <p className="text-xs text-muted-foreground">
                  {report.summary.valuedItemCount} valued · {report.summary.unvaluedItemCount} missing cost
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-xs text-muted-foreground">Purchasing Received</CardTitle></CardHeader>
              <CardContent><div className="text-xl font-bold">{fmt(report.summary.totalPurchasingSpend)}</div></CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-xs text-muted-foreground">Net Consumption Cost</CardTitle></CardHeader>
              <CardContent><div className="text-xl font-bold">{fmt(report.summary.totalNetConsumptionCost)}</div></CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-xs text-muted-foreground">Waste Cost Impact</CardTitle></CardHeader>
              <CardContent><div className="text-xl font-bold text-red-600">{fmt(report.summary.totalWasteCost)}</div></CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-xs text-muted-foreground">Stocktake Variance</CardTitle></CardHeader>
              <CardContent><div className="text-xl font-bold">{fmt(report.summary.totalApprovedStocktakeVarianceCost)}</div></CardContent>
            </Card>
          </div>

          <Tabs value={activeSection} onValueChange={setActiveSection}>
            <TabsList>
              <TabsTrigger value="valuation">Valuation</TabsTrigger>
              <TabsTrigger value="purchasing">Purchasing</TabsTrigger>
              <TabsTrigger value="consumption">Consumption</TabsTrigger>
              <TabsTrigger value="waste">Waste</TabsTrigger>
              <TabsTrigger value="stocktake">Stocktake</TabsTrigger>
              <TabsTrigger value="movements">Movements</TabsTrigger>
            </TabsList>

            <TabsContent value="valuation" className="mt-3 rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead>Stock</TableHead>
                    <TableHead>Recorded Unit Cost</TableHead>
                    <TableHead>Current Stock Value</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.valuationByItem.map((v: any) => (
                    <TableRow key={v.inventoryItemId}>
                      <TableCell className="font-medium">{v.name}</TableCell>
                      <TableCell>{v.supplierName || "—"}</TableCell>
                      <TableCell>{v.currentStock} {v.unit}</TableCell>
                      <TableCell>{v.hasRecordedCost ? fmt(v.recordedUnitCost) : <Badge variant="secondary">Missing</Badge>}</TableCell>
                      <TableCell className="font-medium">{v.hasRecordedCost ? fmt(v.currentStockValue) : "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TabsContent>

            <TabsContent value="purchasing" className="mt-3 space-y-4">
              <div className="rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Supplier</TableHead>
                      <TableHead>POs</TableHead>
                      <TableHead>Received POs</TableHead>
                      <TableHead>Ordered Total</TableHead>
                      <TableHead>Received Total</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {report.supplierSummary.map((s: any) => (
                      <TableRow key={s.supplierId}>
                        <TableCell className="font-medium">{s.supplierName}</TableCell>
                        <TableCell>{s.poCount}</TableCell>
                        <TableCell>{s.receivedPoCount}</TableCell>
                        <TableCell>{fmt(s.totalOrderedCost)}</TableCell>
                        <TableCell className="font-medium">{fmt(s.totalReceivedCost)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </TabsContent>

            <TabsContent value="consumption" className="mt-3 rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead>Deducted</TableHead>
                    <TableHead>Restored</TableHead>
                    <TableHead>Net Consumed</TableHead>
                    <TableHead>Net Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.consumptionByItem.map((c: any) => (
                    <TableRow key={c.inventoryItemId}>
                      <TableCell className="font-medium">{c.itemName}</TableCell>
                      <TableCell>{c.deductedQuantity} {c.unit}</TableCell>
                      <TableCell>{c.restoredQuantity} {c.unit}</TableCell>
                      <TableCell>{c.netConsumedQuantity} {c.unit}</TableCell>
                      <TableCell className="font-medium">{fmt(c.netConsumptionCost)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TabsContent>

            <TabsContent value="waste" className="mt-3 rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Reason</TableHead>
                    <TableHead>Events</TableHead>
                    <TableHead>Total Qty</TableHead>
                    <TableHead>Cost Impact</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.wasteReport.summary.byReason.map((r: any) => (
                    <TableRow key={r.reason}>
                      <TableCell className="font-medium">{r.reason}</TableCell>
                      <TableCell>{r.count}</TableCell>
                      <TableCell>{r.totalQuantity}</TableCell>
                      <TableCell className="text-red-600 font-medium">{fmt(r.totalCostImpact)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TabsContent>

            <TabsContent value="stocktake" className="mt-3 rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Session #</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Item</TableHead>
                    <TableHead>System</TableHead>
                    <TableHead>Counted</TableHead>
                    <TableHead>Variance</TableHead>
                    <TableHead>Variance Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.stocktakeReport.variances.map((v: any, i: number) => (
                    <TableRow key={`${v.stocktakeSessionId}-${v.inventoryItemId}-${i}`}>
                      <TableCell className="font-mono">{v.sessionNumber}</TableCell>
                      <TableCell><Badge variant="outline">{v.sessionStatus}</Badge></TableCell>
                      <TableCell className="font-medium">{v.itemName}</TableCell>
                      <TableCell>{v.systemQuantity} {v.unit}</TableCell>
                      <TableCell>{v.countedQuantity} {v.unit}</TableCell>
                      <TableCell>{v.varianceQuantity} {v.unit}</TableCell>
                      <TableCell className="font-medium">{fmt(v.varianceCost)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TabsContent>

            <TabsContent value="movements" className="mt-3 rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Item</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Qty</TableHead>
                    <TableHead>Historical Cost</TableHead>
                    <TableHead>Notes</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.movements.map((m: any) => (
                    <TableRow key={m.id}>
                      <TableCell className="text-xs">{new Date(m.createdAt).toLocaleString()}</TableCell>
                      <TableCell className="font-medium">{m.itemName}</TableCell>
                      <TableCell><Badge variant="outline">{m.type}</Badge></TableCell>
                      <TableCell>{m.quantity} {m.unit}</TableCell>
                      <TableCell>{m.historicalCostImpact !== null ? fmt(m.historicalCostImpact) : "—"}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{m.notes || "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TabsContent>
          </Tabs>
        </>
      )}
    </TabsContent>
  );
}
