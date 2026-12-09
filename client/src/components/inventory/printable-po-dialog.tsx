import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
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
import { formatPrice } from "@/lib/currency";
import { Printer } from "lucide-react";
import type { PurchaseOrderRecord } from "./purchasing-tabs";

interface PrintablePoDialogProps {
  po: PurchaseOrderRecord | null;
  currency: string;
  onClose: () => void;
}

export function PrintablePoDialog({ po, currency, onClose }: PrintablePoDialogProps) {
  return (
    <Dialog open={!!po} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto print:shadow-none print:border-none">
        {po && (
          <>
            <DialogHeader className="print:mb-4">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <DialogTitle className="text-xl font-bold">
                    Purchase Order — {po.poNumber}
                  </DialogTitle>
                  <p className="text-sm text-muted-foreground mt-1">
                    Created {new Date(po.createdAt).toLocaleDateString()}
                    {po.expectedDeliveryDate
                      ? ` · Expected Delivery: ${new Date(po.expectedDeliveryDate).toLocaleDateString()}`
                      : ""}
                  </p>
                </div>
                <Badge variant="outline" className="uppercase">
                  {po.status.replace("_", " ")}
                </Badge>
              </div>
            </DialogHeader>

            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 gap-4 rounded-md border p-4 bg-muted/20">
                <div>
                  <div className="text-xs font-semibold uppercase text-muted-foreground">Supplier</div>
                  <div className="font-medium mt-1">{po.supplier?.name || "—"}</div>
                  {po.supplier?.contactName && <div>Attn: {po.supplier.contactName}</div>}
                  {po.supplier?.email && <div>{po.supplier.email}</div>}
                  {po.supplier?.phone && <div>{po.supplier.phone}</div>}
                  {po.supplier?.address && (
                    <div className="text-muted-foreground mt-1">{po.supplier.address}</div>
                  )}
                </div>
                <div className="text-right">
                  <div className="text-xs font-semibold uppercase text-muted-foreground">Terms & Summary</div>
                  <div className="mt-1">Payment Terms: {po.supplier?.paymentTerms || "Standard"}</div>
                  <div>Currency: {po.currency || currency}</div>
                  <div className="font-semibold text-base mt-2">
                    Total: {formatPrice(po.total, po.currency || currency)}
                  </div>
                </div>
              </div>

              <div className="rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Item</TableHead>
                      <TableHead>Unit</TableHead>
                      <TableHead className="text-right">Ordered</TableHead>
                      <TableHead className="text-right">Received</TableHead>
                      <TableHead className="text-right">Unit Cost</TableHead>
                      <TableHead className="text-right">Line Total</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(po.items || []).map((line) => (
                      <TableRow key={line.id}>
                        <TableCell>
                          <div className="font-medium">{line.itemName}</div>
                          {line.notes && (
                            <div className="text-xs text-muted-foreground">{line.notes}</div>
                          )}
                        </TableCell>
                        <TableCell>{line.unit}</TableCell>
                        <TableCell className="text-right">{line.quantityOrdered}</TableCell>
                        <TableCell className="text-right">{line.quantityReceived}</TableCell>
                        <TableCell className="text-right">
                          {formatPrice(line.unitCost, po.currency || currency)}
                        </TableCell>
                        <TableCell className="text-right font-medium">
                          {formatPrice(line.totalCost, po.currency || currency)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="flex flex-col items-end gap-1 rounded-md border p-3 bg-muted/20">
                <div>Subtotal: {formatPrice(po.subtotal, po.currency || currency)}</div>
                <div>Tax: {formatPrice(po.taxAmount, po.currency || currency)}</div>
                <div className="text-base font-bold">
                  Total: {formatPrice(po.total, po.currency || currency)}
                </div>
              </div>

              {po.notes && (
                <div className="rounded-md border p-3 text-muted-foreground">
                  <span className="font-medium text-foreground">Notes: </span>
                  {po.notes}
                </div>
              )}
            </div>

            <DialogFooter className="print:hidden">
              <Button variant="outline" onClick={onClose}>
                Close
              </Button>
              <Button onClick={() => window.print()} data-testid="button-print-po">
                <Printer className="mr-2 h-4 w-4" />
                Print PO
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
