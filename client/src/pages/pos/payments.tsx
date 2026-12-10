import { useState } from "react";
import { Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { getCurrencySymbol } from "@/lib/currency";
import { getCurrencyMinorUnitDecimals } from "@shared/currency";
import { parseMonetaryInput, fromMinorUnits } from "@shared/math";
import { queryClient } from "@/lib/queryClient";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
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
  SplitSquareVertical,
  Clock,
  ClipboardList,
  History,
} from "lucide-react";
import { SplitBillingDialog } from "@/components/split-billing-dialog";

const STATUS_COLORS: Record<string, string> = {
  pending: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400",
  confirmed: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  preparing: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  ready: "bg-green-500/10 text-green-600 dark:text-green-400",
  served: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
};

interface Order {
  id: string;
  orderNumber: string;
  status: string;
  total: string;
  paidAmount: string;
  tableId?: string | null;
  tableNumber?: string | null;
  customerName?: string | null;
  source?: string;
  createdAt?: string;
}

interface PaymentMethodConfig {
  id: string;
  label: string;
  icon: "cash" | "card";
  method: string;
}

function buildAvailableMethods(
  paymentMethods?: { cash?: boolean; counter?: boolean; card?: boolean; stripe?: boolean; paypal?: boolean } | null,
  features?: Record<string, boolean> | null,
): PaymentMethodConfig[] {
  const methods: PaymentMethodConfig[] = [];

  const cashEnabled = paymentMethods
    ? (paymentMethods.cash === true || paymentMethods.counter === true)
    : (features?.counter_payments !== false);

  const cardEnabled = paymentMethods
    ? (paymentMethods.card === true || paymentMethods.stripe === true)
    : (features?.stripe_payments === true);

  const paypalEnabled = paymentMethods
    ? (paymentMethods.paypal === true)
    : (features?.paypal_payments === true);

  if (cashEnabled) {
    methods.push({ id: "counter", label: "Cash / Counter", icon: "cash", method: "counter" });
  }
  methods.push({ id: "manual_card", label: "External Terminal Card (Manual)", icon: "card", method: "manual_card" });
  if (cardEnabled) {
    methods.push({ id: "card", label: "Card (Stripe)", icon: "card", method: "card" });
  }
  if (paypalEnabled) {
    methods.push({ id: "paypal", label: "PayPal", icon: "card", method: "paypal" });
  }

  return methods;
}

export default function PaymentsPage() {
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
  const paymentMethods = user?.paymentMethods;
  const features = user?.features as Record<string, boolean> | undefined;

  const [payDialogOpen, setPayDialogOpen] = useState(false);
  const [receiptDialogOpen, setReceiptDialogOpen] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [paymentMethod, setPaymentMethod] = useState("");
  const [terminalId, setTerminalId] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [amountReceived, setAmountReceived] = useState("");
  const [tipAmount, setTipAmount] = useState("0");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [splitDialogOpen, setSplitDialogOpen] = useState(false);
  const [splitOrder, setSplitOrder] = useState<Order | null>(null);
  const [lastReceipt, setLastReceipt] = useState<{
    orderNumber: string;
    customerName: string;
    amount: string;
    method: string;
    remainingBalance: string;
    date: string;
    staffEmail: string;
  } | null>(null);

  const isSplitBillingEnabled = user?.features?.split_billing === true || features?.split_billing === true;

  const availableMethods = buildAvailableMethods(paymentMethods, features);
  const hasAnyMethod = availableMethods.length > 0;
  const defaultMethod = hasAnyMethod ? availableMethods[0].method : "";

  const { data: orders, isLoading } = useQuery<Order[]>({
    queryKey: ["/api/restaurants", restaurantId, "orders", "unpaid"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/orders/live`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      return data.orders.filter((o: Order) => 
        ["pending", "ready", "served"].includes(o.status)
      );
    },
    enabled: !!accessToken && !!restaurantId,
    refetchInterval: 5000,
  });

  const recordPaymentMutation = useMutation({
    mutationFn: async ({ orderId, amount, method, terminalId, authCode, tip, notes, autoConfirm }: { 
      orderId: string; 
      amount: string; 
      method: string;
      terminalId?: string;
      authCode?: string;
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
          terminalId: terminalId || undefined,
          authCode: authCode || undefined,
          tipAmount: tip ? (typeof tip === "string" ? tip.trim() : String(tip)) : "0",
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
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "tables"] });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "payments"] });
      
      const orderCurrency = (selectedOrder as any)?.currency || currencyCode;
      const d = getCurrencyMinorUnitDecimals(orderCurrency);
      const rawCollected = amountReceived || getRemainingBalance(selectedOrder || { total: "0", paidAmount: "0" } as any);
      const collected = fromMinorUnits(safeMinor(rawCollected, orderCurrency), d);
      const remaining = data.order?.remainingBalance || fromMinorUnits(BigInt(0), d);

      setLastReceipt({
        orderNumber: selectedOrder?.orderNumber || data.order?.orderNumber || "",
        customerName: selectedOrder?.customerName || "Guest",
        amount: collected,
        method: paymentMethod.toUpperCase(),
        remainingBalance: remaining,
        date: new Date().toLocaleString(),
        staffEmail: user?.email || "Staff",
      });

      toast({ title: selectedOrder?.status === "pending" ? "Payment recorded & order confirmed!" : "Payment recorded successfully" });
      setPayDialogOpen(false);
      setReceiptDialogOpen(true);
      setTipAmount("0");
      setPaymentNotes("");
    },
    onError: (error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const openPayDialog = (order: Order, preferredMethod?: string) => {
    setSelectedOrder(order);
    setPaymentMethod(preferredMethod || defaultMethod);
    setTerminalId("");
    setAuthCode("");
    setAmountReceived(getRemainingBalance(order));
    setTipAmount("0");
    setPaymentNotes("");
    setPayDialogOpen(true);
  };

  const getRemainingBalance = (order: Order) => {
    const orderCurrency = (order as any).currency || currencyCode;
    const d = getCurrencyMinorUnitDecimals(orderCurrency);
    const totalMinor = safeMinor(order.total || "0", orderCurrency);
    const paidMinor = safeMinor(order.paidAmount || "0", orderCurrency);
    const remainingMinor = totalMinor > paidMinor ? totalMinor - paidMinor : BigInt(0);
    return fromMinorUnits(remainingMinor, d);
  };

  return (
    <div className="h-full flex flex-col p-4 sm:p-6 space-y-6 max-w-[1600px] mx-auto w-full">
      <PageHeader
        breadcrumbs={[{ label: "POS" }, { label: "Payments" }]}
        title={<span data-testid="text-page-title">Payments & Settlement</span>}
        description="Process counter, card, split-tender, and gift-card settlements"
        actions={
          hasAnyMethod ? (
            <div className="flex items-center gap-2 flex-wrap">
            {availableMethods.map((m) => (
              <Badge key={m.id} variant="outline" className="no-default-active-elevate" data-testid={`badge-method-${m.id}`}>
                {m.icon === "cash" ? <Banknote className="mr-1 h-3 w-3" /> : <CreditCard className="mr-1 h-3 w-3" />}
                {m.label}
              </Badge>
            ))}
              </div>
            ) : undefined
          }
        />

      {!hasAnyMethod && (
        <Card className="mb-6" data-testid="card-no-methods">
          <CardContent className="flex items-center gap-3 py-4">
            <AlertTriangle className="h-5 w-5 text-destructive shrink-0" />
            <div>
              <p className="font-medium">No payment methods enabled</p>
              <p className="text-sm text-muted-foreground">Please contact admin to enable payment methods for this restaurant.</p>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="flex-1 overflow-hidden">
        {isLoading ? (
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-48 w-full" />
            ))}
          </div>
        ) : orders && orders.length > 0 ? (
          <ScrollArea className="h-full">
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3 pr-4">
              {orders.map((order) => {
                const isPending = order.status === "pending";
                const statusColor = STATUS_COLORS[order.status] || "bg-muted text-muted-foreground";
                return (
                  <Card key={order.id} data-testid={`payment-card-${order.id}`}>
                    <CardHeader className="flex flex-row items-start justify-between gap-2 pb-2">
                      <div className="min-w-0">
                        <CardTitle className="text-lg">#{order.orderNumber}</CardTitle>
                        <p className="text-sm text-muted-foreground">
                          {order.tableNumber ? `Table ${order.tableNumber}` : order.customerName || "Counter"}
                          {order.createdAt && (
                            <> - {new Date(order.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</>
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <Badge className={`${statusColor} no-default-active-elevate capitalize`}>
                          {order.status}
                        </Badge>
                        {order.source && (
                          <Badge variant="outline" className="no-default-active-elevate">{order.source.toUpperCase()}</Badge>
                        )}
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="space-y-2">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Total</span>
                          <span className="font-semibold">{sym}{parseFloat(order.total).toFixed(2)}</span>
                        </div>
                        {parseFloat(order.paidAmount || "0") > 0 && (
                          <div className="flex justify-between">
                            <span className="text-muted-foreground">Paid</span>
                            <span className="text-green-600 dark:text-green-400">{sym}{parseFloat(order.paidAmount || "0").toFixed(2)}</span>
                          </div>
                        )}
                        <div className="flex justify-between border-t pt-2">
                          <span className="font-medium">Balance Due</span>
                          <span className="font-bold text-lg">{sym}{getRemainingBalance(order)}</span>
                        </div>
                      </div>
                      {isPending && (
                        <div className="flex items-center gap-2 p-2 rounded-md bg-yellow-500/10 text-yellow-700 dark:text-yellow-400 text-sm">
                          <Clock className="h-4 w-4 shrink-0" />
                          Payment required to confirm order
                        </div>
                      )}
                      <div className="flex flex-col gap-2">
                        <Button
                          className="w-full"
                          onClick={() => openPayDialog(order, "cash")}
                          disabled={safeMinor(getRemainingBalance(order), (order as any).currency) <= BigInt(0)}
                          data-testid={`button-collect-cash-${order.id}`}
                        >
                          <Banknote className="mr-2 h-4 w-4" />
                          Collect Cash
                        </Button>
                        <div className="flex gap-2">
                          {isSplitBillingEnabled && !isPending && (
                            <Button
                              variant="outline"
                              className="flex-1"
                              onClick={() => {
                                setSplitOrder(order);
                                setSplitDialogOpen(true);
                              }}
                              disabled={safeMinor(getRemainingBalance(order), (order as any).currency) <= BigInt(0) || !hasAnyMethod}
                              data-testid={`button-split-${order.id}`}
                            >
                              <SplitSquareVertical className="mr-2 h-4 w-4" />
                              Split Bill
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            className={isSplitBillingEnabled && !isPending ? "flex-1" : "w-full"}
                            onClick={() => openPayDialog(order)}
                            disabled={safeMinor(getRemainingBalance(order), (order as any).currency) <= BigInt(0) || !hasAnyMethod}
                            data-testid={`button-pay-${order.id}`}
                          >
                            <CreditCard className="mr-2 h-4 w-4" />
                            {isPending ? "Other / Confirm" : "Other Method"}
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </ScrollArea>
        ) : (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-12 text-center">
              <CheckCircle className="h-12 w-12 text-green-500" />
              <h3 className="mt-4 text-lg font-medium" data-testid="text-all-caught-up">All caught up!</h3>
              <p className="text-muted-foreground max-w-sm mb-6">No pending payments at the moment.</p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <Button asChild data-testid="button-view-orders">
                  <Link href="/pos/orders">
                    <ClipboardList className="mr-2 h-4 w-4" />
                    View Active Orders
                  </Link>
                </Button>
                <Button variant="outline" asChild data-testid="button-view-order-history">
                  <Link href="/pos/orders?tab=history">
                    <History className="mr-2 h-4 w-4" />
                    Order History
                  </Link>
                </Button>
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      <Dialog open={payDialogOpen} onOpenChange={setPayDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {selectedOrder?.status === "pending" ? "Collect Payment" : "Process Payment"} - #{selectedOrder?.orderNumber}
            </DialogTitle>
            <DialogDescription>
              {selectedOrder?.status === "pending"
                ? "Payment is required to confirm this order"
                : "Select payment method and complete the transaction"}
            </DialogDescription>
          </DialogHeader>
          {selectedOrder && (
            <div className="space-y-4">
              <div className="p-4 rounded-lg bg-muted">
                <div className="flex justify-between mb-2">
                  <span>Order Total</span>
                  <span className="font-bold">{sym}{selectedOrder.total}</span>
                </div>
                <div className="flex justify-between">
                  <span>Balance Due</span>
                  <span className="font-bold text-lg">{sym}{getRemainingBalance(selectedOrder)}</span>
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">Payment Method</label>
                {availableMethods.length > 1 ? (
                  <Select value={paymentMethod} onValueChange={setPaymentMethod}>
                    <SelectTrigger data-testid="select-payment-method">
                      <SelectValue placeholder="Select method" />
                    </SelectTrigger>
                    <SelectContent>
                      {availableMethods.map((m) => (
                        <SelectItem key={m.id} value={m.method} data-testid={`option-method-${m.id}`}>
                          <div className="flex items-center gap-2">
                            {m.icon === "cash" ? <Banknote className="h-4 w-4" /> : <CreditCard className="h-4 w-4" />}
                            {m.label}
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : availableMethods.length === 1 ? (
                  <div className="flex items-center gap-2 p-2 rounded-md border bg-muted/50" data-testid="text-single-method">
                    {availableMethods[0].icon === "cash" ? <Banknote className="h-4 w-4" /> : <CreditCard className="h-4 w-4" />}
                    <span className="text-sm">{availableMethods[0].label}</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 p-3 rounded-md border border-destructive/50 bg-destructive/10" data-testid="text-no-methods-warning">
                    <AlertTriangle className="h-4 w-4 text-destructive" />
                    <span className="text-sm text-destructive">No payment methods enabled. Contact admin.</span>
                  </div>
                )}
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
                  data-testid="input-tip"
                />
              </div>

              {paymentMethod === "manual_card" && (
                <div className="space-y-3 p-3 rounded-md bg-muted/40 border border-muted">
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Terminal ID *</label>
                    <Input
                      value={terminalId}
                      onChange={(e) => setTerminalId(e.target.value)}
                      placeholder="e.g. TERM-01 or Register-1"
                      data-testid="input-terminal-id"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Authorization Code *</label>
                    <Input
                      value={authCode}
                      onChange={(e) => setAuthCode(e.target.value)}
                      placeholder="e.g. AUTH-123456 (from terminal receipt)"
                      data-testid="input-auth-code"
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Manual card entries are recorded as unverified external terminal transactions.
                  </p>
                </div>
              )}

              <div className="space-y-2">
                <label className="text-sm font-medium">Notes (optional)</label>
                <Input
                  type="text"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  placeholder="e.g. Received cash at register"
                  data-testid="input-payment-notes"
                />
              </div>

              <div className="p-4 rounded-lg bg-primary/10 border border-primary/20">
                <div className="flex justify-between text-lg font-bold">
                  <span>Total to Collect</span>
                  <span data-testid="text-total-to-collect">
                    {sym}{(() => {
                      const orderCurrency = (selectedOrder as any)?.currency || currencyCode;
                      const d = getCurrencyMinorUnitDecimals(orderCurrency);
                      return fromMinorUnits(safeMinor(amountReceived || "0", orderCurrency) + safeMinor(tipAmount || "0", orderCurrency), d);
                    })()}
                  </span>
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayDialogOpen(false)} data-testid="button-cancel-payment">
              Cancel
            </Button>
            <Button
              onClick={() => selectedOrder && paymentMethod && recordPaymentMutation.mutate({
                orderId: selectedOrder.id,
                amount: amountReceived || getRemainingBalance(selectedOrder),
                method: paymentMethod,
                terminalId: paymentMethod === "manual_card" ? terminalId : undefined,
                authCode: paymentMethod === "manual_card" ? authCode : undefined,
                tip: tipAmount,
                notes: paymentNotes,
                autoConfirm: selectedOrder.status === "pending",
              })}
              disabled={
                recordPaymentMutation.isPending ||
                !paymentMethod ||
                !amountReceived ||
                (() => {
                  const orderCurrency = (selectedOrder as any)?.currency || currencyCode;
                  const d = getCurrencyMinorUnitDecimals(orderCurrency);
                  const entered = parseMonetaryInput(amountReceived, { maxDecimals: d, allowNegative: false, rounding: "reject" });
                  if (!entered.valid || entered.minorUnits === undefined || entered.minorUnits <= BigInt(0)) return true;
                  const remainingMinor = safeMinor(getRemainingBalance(selectedOrder || { total: "0", paidAmount: "0" } as any), orderCurrency);
                  return entered.minorUnits > remainingMinor;
                })() ||
                (paymentMethod === "manual_card" && (!terminalId.trim() || !authCode.trim()))
              }
              data-testid={paymentMethod === "cash" ? "button-confirm-cash-received" : "button-confirm-payment"}
            >
              {recordPaymentMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <CheckCircle className="mr-2 h-4 w-4" />
                  {paymentMethod === "cash"
                    ? "Confirm Cash Received"
                    : selectedOrder?.status === "pending"
                    ? "Pay & Confirm Order"
                    : "Complete Payment"}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Receipt Dialog */}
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

      <SplitBillingDialog
        open={splitDialogOpen}
        onOpenChange={(open) => {
          setSplitDialogOpen(open);
          if (!open) {
            setSplitOrder(null);
            queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "orders"] });
            queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "stats"] });
          }
        }}
        order={splitOrder}
        availableMethods={availableMethods}
      />
    </div>
  );
}
