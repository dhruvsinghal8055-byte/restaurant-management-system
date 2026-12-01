import { useState } from "react";
import { Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { getCurrencySymbol } from "@/lib/currency";
import { getCurrencyMinorUnitDecimals } from "@shared/currency";
import { parseMonetaryInput, fromMinorUnits } from "@shared/math";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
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
import { useToast } from "@/hooks/use-toast";
import {
  CreditCard,
  DollarSign,
  Banknote,
  Loader2,
  CheckCircle,
  AlertTriangle,
  Clock,
  ClipboardList,
  History,
  Receipt,
  User,
  ArrowRight,
  TrendingUp,
} from "lucide-react";

interface Order {
  id: string;
  orderNumber: string;
  displayNumber?: number | null;
  status: string;
  total: string;
  paidAmount: string;
  source: string;
  createdAt: string;
  customerName?: string | null;
  tableId?: string | null;
  tableName?: string | null;
}

interface PaymentTransaction {
  id: string;
  orderId: string;
  orderNumber: string;
  customerName?: string | null;
  amount: string;
  tipAmount?: string | null;
  method: string;
  status: string;
  processedAt?: string | null;
  createdAt: string;
  metadata?: {
    collectedByUserId?: string;
    collectedByUserEmail?: string;
    notes?: string;
  } | null;
}

interface PaymentsOverviewData {
  payments: PaymentTransaction[];
  stats: {
    pendingCollectionsCount: number;
    pendingBalanceTotal: string;
    collectedToday: string;
    cashCollectedToday: string;
    cardCollectedToday: string;
    paypalCollectedToday: string;
  };
}

const STATUS_COLORS: Record<string, string> = {
  pending: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400",
  confirmed: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  preparing: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  ready: "bg-green-500/10 text-green-600 dark:text-green-400",
  served: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  completed: "bg-teal-500/10 text-teal-600 dark:text-teal-400",
};

export default function ManagerPaymentsPage() {
  const { accessToken, user } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;
  const currencyCode = user?.currency || "INR";
  const decimals = getCurrencyMinorUnitDecimals(currencyCode);
  const sym = getCurrencySymbol(currencyCode);

  const safeMinor = (value: unknown, cur?: string): bigint => {
    const d = getCurrencyMinorUnitDecimals(cur || currencyCode);
    const parsed = parseMonetaryInput(value ?? "0", { maxDecimals: d, allowNegative: false, rounding: "roundHalfUp" });
    return parsed.valid && parsed.minorUnits !== undefined ? parsed.minorUnits : BigInt(0);
  };

  const [activeTab, setActiveTab] = useState<string>("unpaid");
  const [payDialogOpen, setPayDialogOpen] = useState(false);
  const [receiptDialogOpen, setReceiptDialogOpen] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [paymentMethod, setPaymentMethod] = useState("cash");
  const [amountReceived, setAmountReceived] = useState("");
  const [tipAmount, setTipAmount] = useState("0");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [lastReceipt, setLastReceipt] = useState<{
    orderNumber: string;
    customerName: string;
    amount: string;
    method: string;
    remainingBalance: string;
    date: string;
    staffEmail: string;
  } | null>(null);

  // Fetch unpaid active orders
  const { data: unpaidOrders, isLoading: isLoadingOrders } = useQuery<Order[]>({
    queryKey: ["/api/restaurants", restaurantId, "orders", "unpaid"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/live`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      return (data.orders || []).filter((o: Order) =>
        ["pending", "ready", "served"].includes(o.status)
      );
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 5000,
  });

  // Fetch restaurant payments overview & transaction history
  const { data: overview, isLoading: isLoadingOverview } = useQuery<PaymentsOverviewData>({
    queryKey: ["/api/restaurants", restaurantId, "payments"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/payments`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) {
        return {
          payments: [],
          stats: {
            pendingCollectionsCount: 0,
            pendingBalanceTotal: "0.00",
            collectedToday: "0.00",
            cashCollectedToday: "0.00",
            cardCollectedToday: "0.00",
            paypalCollectedToday: "0.00",
          },
        };
      }
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 5000,
  });

  const getRemainingBalance = (order: Order) => {
    const orderCurrency = (order as any).currency || currencyCode;
    const d = getCurrencyMinorUnitDecimals(orderCurrency);
    const totalMinor = safeMinor(order.total || "0", orderCurrency);
    const paidMinor = safeMinor(order.paidAmount || "0", orderCurrency);
    const remainingMinor = totalMinor > paidMinor ? totalMinor - paidMinor : BigInt(0);
    return fromMinorUnits(remainingMinor, d);
  };

  const openCashCollection = (order: Order) => {
    setSelectedOrder(order);
    setPaymentMethod("cash");
    setAmountReceived(getRemainingBalance(order));
    setTipAmount("0");
    setPaymentNotes("");
    setPayDialogOpen(true);
  };

  const recordPaymentMutation = useMutation({
    mutationFn: async ({
      orderId,
      amount,
      method,
      tip,
      notes,
      autoConfirm,
    }: {
      orderId: string;
      amount: string;
      method: string;
      tip: string;
      notes?: string;
      autoConfirm?: boolean;
    }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/${orderId}/payments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          amount: typeof amount === "string" ? amount.trim() : String(amount),
          method,
          tipAmount: tip ? (typeof tip === "string" ? tip.trim() : String(tip)) : "0.00",
          notes: notes || undefined,
          autoConfirm: autoConfirm || false,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || err.error || "Failed to record payment");
      }
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "payments"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "stats"] });

      const selectedCurrency = (selectedOrder as any)?.currency || currencyCode;
      const d = getCurrencyMinorUnitDecimals(selectedCurrency);
      const collectedAmount = fromMinorUnits(safeMinor(amountReceived || "0", selectedCurrency), d);
      const remaining = data.order?.remainingBalance || fromMinorUnits(BigInt(0), d);

      setLastReceipt({
        orderNumber: selectedOrder?.orderNumber || data.order?.orderNumber || "",
        customerName: selectedOrder?.customerName || "Guest",
        amount: collectedAmount,
        method: paymentMethod.toUpperCase(),
        remainingBalance: remaining,
        date: new Date().toLocaleString(),
        staffEmail: user?.email || "Manager",
      });

      setPayDialogOpen(false);
      setReceiptDialogOpen(true);
      toast({ title: "Payment recorded successfully!" });
    },
    onError: (error) => {
      toast({ title: "Payment Error", description: error.message, variant: "destructive" });
    },
  });

  const stats = overview?.stats || {
    pendingCollectionsCount: 0,
    pendingBalanceTotal: "0.00",
    collectedToday: "0.00",
    cashCollectedToday: "0.00",
    cardCollectedToday: "0.00",
    paypalCollectedToday: "0.00",
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-3xl font-semibold" data-testid="text-manager-payments-title">
            Collections & Payments
          </h1>
          <p className="text-muted-foreground">
            Operational cash collection, outstanding balances, and transaction history
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm" data-testid="button-open-pos">
            <Link href="/pos/orders">
              <ClipboardList className="mr-2 h-4 w-4" />
              Open POS
            </Link>
          </Button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <Card data-testid="card-pending-collections">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Pending Collections</CardTitle>
            <Clock className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold" data-testid="text-pending-balance-total">
              {sym}{stats.pendingBalanceTotal}
            </div>
            <p className="text-xs text-muted-foreground">
              {stats.pendingCollectionsCount} unpaid order{stats.pendingCollectionsCount === 1 ? "" : "s"}
            </p>
          </CardContent>
        </Card>

        <Card data-testid="card-collected-today">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Collected Today</CardTitle>
            <TrendingUp className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold" data-testid="text-collected-today">
              {sym}{stats.collectedToday}
            </div>
            <p className="text-xs text-muted-foreground">All payment methods today</p>
          </CardContent>
        </Card>

        <Card data-testid="card-cash-collected-today">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Cash Collected</CardTitle>
            <Banknote className="h-4 w-4 text-green-600 dark:text-green-400" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold" data-testid="text-cash-collected-today">
              {sym}{stats.cashCollectedToday}
            </div>
            <p className="text-xs text-muted-foreground">Direct cash in register</p>
          </CardContent>
        </Card>

        <Card data-testid="card-online-collected-today">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Card & Online</CardTitle>
            <CreditCard className="h-4 w-4 text-blue-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold" data-testid="text-card-collected-today">
              {sym}{fromMinorUnits(safeMinor(stats.cardCollectedToday || "0") + safeMinor(stats.paypalCollectedToday || "0"), decimals)}
            </div>
            <p className="text-xs text-muted-foreground">Card & PayPal transactions</p>
          </CardContent>
        </Card>
      </div>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <TabsList data-testid="tabs-payments">
          <TabsTrigger value="unpaid" data-testid="tab-unpaid-orders">
            Unpaid Orders ({unpaidOrders?.length || 0})
          </TabsTrigger>
          <TabsTrigger value="history" data-testid="tab-payment-history">
            Transaction History
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Unpaid Orders */}
        <TabsContent value="unpaid" className="space-y-4">
          {isLoadingOrders ? (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-48 w-full" />
              ))}
            </div>
          ) : unpaidOrders && unpaidOrders.length > 0 ? (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {unpaidOrders.map((order) => {
                const bal = getRemainingBalance(order);
                const isPending = order.status === "pending";
                const statusColor = STATUS_COLORS[order.status] || "bg-muted text-muted-foreground";

                return (
                  <Card key={order.id} data-testid={`card-unpaid-order-${order.id}`}>
                    <CardHeader className="flex flex-row items-start justify-between gap-2 pb-2">
                      <div>
                        <CardTitle className="text-lg">#{order.orderNumber}</CardTitle>
                        <CardDescription>
                          {order.customerName || "Guest"} • {new Date(order.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </CardDescription>
                      </div>
                      <Badge className={`${statusColor} capitalize no-default-active-elevate`}>
                        {order.status}
                      </Badge>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="space-y-1 text-sm">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Order Total:</span>
                          <span className="font-medium">{sym}{parseFloat(order.total).toFixed(2)}</span>
                        </div>
                        {parseFloat(order.paidAmount || "0") > 0 && (
                          <div className="flex justify-between text-green-600 dark:text-green-400">
                            <span>Paid to Date:</span>
                            <span>{sym}{parseFloat(order.paidAmount).toFixed(2)}</span>
                          </div>
                        )}
                        <div className="flex justify-between border-t pt-2 font-bold text-base">
                          <span>Outstanding Balance:</span>
                          <span className="text-primary" data-testid={`text-balance-${order.id}`}>
                            {sym}{bal}
                          </span>
                        </div>
                      </div>

                      <div className="flex gap-2 pt-2">
                        <Button
                          className="w-full"
                          onClick={() => openCashCollection(order)}
                          data-testid={`button-collect-cash-${order.id}`}
                        >
                          <Banknote className="mr-2 h-4 w-4" />
                          Collect Cash
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          ) : (
            <Card>
              <CardContent className="flex flex-col items-center justify-center py-12 text-center">
                <CheckCircle className="h-12 w-12 text-green-500" />
                <h3 className="mt-4 text-lg font-medium" data-testid="text-all-caught-up">
                  All caught up!
                </h3>
                <p className="text-muted-foreground mb-4">
                  No orders currently require payment collection.
                </p>
                <Button asChild variant="outline" size="sm">
                  <Link href="/pos/orders">
                    <ClipboardList className="mr-2 h-4 w-4" />
                    View Active Orders
                  </Link>
                </Button>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        {/* Tab 2: Transaction History */}
        <TabsContent value="history" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Recent Payment Transactions</CardTitle>
              <CardDescription>
                Audited record of completed and processed payments for this restaurant
              </CardDescription>
            </CardHeader>
            <CardContent>
              {isLoadingOverview ? (
                <div className="space-y-2">
                  {[1, 2, 3, 4].map((i) => (
                    <Skeleton key={i} className="h-12 w-full" />
                  ))}
                </div>
              ) : overview?.payments && overview.payments.length > 0 ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date / Time</TableHead>
                      <TableHead>Order #</TableHead>
                      <TableHead>Customer</TableHead>
                      <TableHead>Method</TableHead>
                      <TableHead>Amount</TableHead>
                      <TableHead>Collected By</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {overview.payments.map((p) => (
                      <TableRow key={p.id} data-testid={`row-payment-${p.id}`}>
                        <TableCell className="text-sm text-muted-foreground">
                          {new Date(p.processedAt || p.createdAt).toLocaleString()}
                        </TableCell>
                        <TableCell className="font-medium">#{p.orderNumber}</TableCell>
                        <TableCell>{p.customerName || "Guest"}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className="capitalize">
                            {p.method}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-semibold text-emerald-600 dark:text-emerald-400">
                          {sym}{parseFloat(p.amount).toFixed(2)}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {p.metadata?.collectedByUserEmail || "Staff"}
                        </TableCell>
                        <TableCell>
                          <Badge className="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 capitalize">
                            {p.status}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                <p className="text-center text-muted-foreground py-8">
                  No payment transactions recorded yet today.
                </p>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Collect Cash / Payment Dialog */}
      <Dialog open={payDialogOpen} onOpenChange={setPayDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Collect Cash — Order #{selectedOrder?.orderNumber}
            </DialogTitle>
            <DialogDescription>
              Confirm receipt of cash payment from customer or table.
            </DialogDescription>
          </DialogHeader>

          {selectedOrder && (
            <div className="space-y-4">
              <div className="p-4 rounded-lg bg-muted space-y-2">
                <div className="flex justify-between text-sm">
                  <span>Customer:</span>
                  <span className="font-medium">{selectedOrder.customerName || "Guest"}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span>Order Total:</span>
                  <span className="font-medium">{sym}{parseFloat(selectedOrder.total).toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span>Amount Paid So Far:</span>
                  <span className="font-medium text-green-600 dark:text-green-400">
                    {sym}{parseFloat(selectedOrder.paidAmount || "0").toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between border-t pt-2 font-bold text-base">
                  <span>Outstanding Balance:</span>
                  <span className="text-primary">{sym}{getRemainingBalance(selectedOrder)}</span>
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">Payment Method</label>
                <Select value={paymentMethod} onValueChange={setPaymentMethod}>
                  <SelectTrigger data-testid="select-collection-method">
                    <SelectValue placeholder="Select method" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cash" data-testid="option-method-cash">
                      <div className="flex items-center gap-2">
                        <Banknote className="h-4 w-4 text-green-600" />
                        <span>Cash</span>
                      </div>
                    </SelectItem>
                    <SelectItem value="card" data-testid="option-method-card">
                      <div className="flex items-center gap-2">
                        <CreditCard className="h-4 w-4 text-blue-600" />
                        <span>Card (Terminal)</span>
                      </div>
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">Amount Received ({sym})</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={getRemainingBalance(selectedOrder)}
                  value={amountReceived}
                  onChange={(e) => setAmountReceived(e.target.value)}
                  placeholder="0.00"
                  data-testid="input-amount-received"
                />
                <p className="text-xs text-muted-foreground">
                  Default: full balance ({sym} {getRemainingBalance(selectedOrder)}). Enter lesser amount for partial payment.
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">Tip Amount (optional)</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={tipAmount}
                  onChange={(e) => setTipAmount(e.target.value)}
                  placeholder="0.00"
                  data-testid="input-tip-amount"
                />
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">Notes (optional)</label>
                <Input
                  type="text"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  placeholder="e.g. Paid in cash at counter"
                  data-testid="input-payment-notes"
                />
              </div>
            </div>
          )}

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setPayDialogOpen(false)}
              data-testid="button-cancel-collection"
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (selectedOrder && amountReceived) {
                  recordPaymentMutation.mutate({
                    orderId: selectedOrder.id,
                    amount: amountReceived,
                    method: paymentMethod,
                    tip: tipAmount,
                    notes: paymentNotes,
                    autoConfirm: selectedOrder.status === "pending",
                  });
                }
              }}
              disabled={
                recordPaymentMutation.isPending ||
                !amountReceived ||
                (() => {
                  const orderCurrency = (selectedOrder as any)?.currency || currencyCode;
                  const d = getCurrencyMinorUnitDecimals(orderCurrency);
                  const entered = parseMonetaryInput(amountReceived, { maxDecimals: d, allowNegative: false, rounding: "reject" });
                  if (!entered.valid || entered.minorUnits === undefined || entered.minorUnits <= BigInt(0)) return true;
                  const remainingMinor = safeMinor(getRemainingBalance(selectedOrder || { total: "0", paidAmount: "0" } as any), orderCurrency);
                  return entered.minorUnits > remainingMinor;
                })()
              }
              data-testid="button-confirm-cash-received"
            >
              {recordPaymentMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <CheckCircle className="mr-2 h-4 w-4" />
                  Confirm Cash Received
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Receipt Modal */}
      <Dialog open={receiptDialogOpen} onOpenChange={setReceiptDialogOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-green-100 dark:bg-green-900/30 mb-2">
              <CheckCircle className="h-6 w-6 text-green-600 dark:text-green-400" />
            </div>
            <DialogTitle className="text-center">Payment Receipt</DialogTitle>
            <DialogDescription className="text-center">
              Transaction recorded and verified
            </DialogDescription>
          </DialogHeader>

          {lastReceipt && (
            <div className="space-y-3 py-2 text-sm border-t border-b my-2">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Order:</span>
                <span className="font-semibold" data-testid="receipt-order-number">#{lastReceipt.orderNumber}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Customer:</span>
                <span>{lastReceipt.customerName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Amount Paid:</span>
                <span className="font-bold text-green-600 dark:text-green-400" data-testid="receipt-amount-paid">
                  {sym}{lastReceipt.amount}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Payment Method:</span>
                <span className="font-medium" data-testid="receipt-method">{lastReceipt.method}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Remaining Balance:</span>
                <span className="font-medium" data-testid="receipt-remaining-balance">{sym}{lastReceipt.remainingBalance}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Staff Member:</span>
                <span className="text-xs">{lastReceipt.staffEmail}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Timestamp:</span>
                <span className="text-xs text-muted-foreground">{lastReceipt.date}</span>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button
              className="w-full"
              onClick={() => setReceiptDialogOpen(false)}
              data-testid="button-done-receipt"
            >
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
