import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { getCurrencySymbol } from "@/lib/currency";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { StatusBadge } from "@/components/ui/status-badge";
import { QrServiceRequestButton } from "@/components/qr-service-request-button";
import {
  Clock,
  CheckCircle,
  ChefHat,
  Utensils,
  Package,
  Loader2,
  Plus,
  Receipt,
  MapPin,
  XCircle,
} from "lucide-react";

interface OrderStatusResponse {
  order: {
    id: string;
    orderNumber: string;
    displayNumber: number | null;
    status: string;
    orderType?: string;
    source?: string;
    notes?: string | null;
    deliveryFee?: string | null;
    total: string;
    paidAmount?: string;
    paymentMethod?: string;
    paymentStatus?: string;
    currency?: string;
    table: string | null;
    estimatedReadyAt: string | null;
    createdAt: string;
  };
  items: OrderItem[];
  statusHistory: StatusHistory[];
}

interface OrderItem {
  id: string;
  name: string;
  quantity: number;
  totalPrice: string;
  status: string;
  modifiers: Array<{ id: string; name: string; price: string }>;
}

interface StatusHistory {
  fromStatus: string | null;
  toStatus: string;
  notes: string | null;
  createdAt: string;
}

const STATUS_STEPS = [
  { key: "pending", label: "Received", icon: Clock, description: "Order received by restaurant" },
  { key: "confirmed", label: "Confirmed", icon: CheckCircle, description: "Sent to kitchen" },
  { key: "preparing", label: "Preparing", icon: ChefHat, description: "Your food is being prepared" },
  { key: "ready", label: "Ready", icon: Package, description: "Ready for serving / pickup" },
  { key: "served", label: "Served", icon: Utensils, description: "Enjoy your meal!" },
];

export default function OrderStatusPage({ orderId }: { orderId: string }) {
  const [, setTrackingToken] = useState<string | null>(null);
  const [qrToken, setQrToken] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setTrackingToken(params.get("token"));
    const qrFromUrl = params.get("qr");
    if (qrFromUrl) {
      setQrToken(qrFromUrl);
      try {
        sessionStorage.setItem(`qr_order_token_${orderId}`, qrFromUrl);
      } catch {
        // ignore
      }
    } else {
      try {
        const stored = sessionStorage.getItem(`qr_order_token_${orderId}`);
        if (stored) setQrToken(stored);
      } catch {
        // ignore
      }
    }
  }, [orderId]);

  const { data, isLoading, error } = useQuery<OrderStatusResponse>({
    queryKey: ["/api/order", orderId, "status"],
    queryFn: async () => {
      const res = await fetch(`/api/order/${orderId}/status`);
      if (!res.ok) throw new Error("Failed to fetch order status");
      return res.json();
    },
    refetchInterval: 5000,
  });

  const order = data?.order;
  const orderItems = data?.items || [];
  const statusHistory = data?.statusHistory || [];
  const sym = getCurrencySymbol(order?.currency || "INR");

  const formatTime = (dateString: string) => {
    let s = dateString.trim();
    if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
      s = s.replace(" ", "T") + "Z";
    }
    const date = new Date(s);
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !data || !order) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <Card className="max-w-md w-full text-center">
          <CardContent className="py-12">
            <Utensils className="h-12 w-12 mx-auto text-muted-foreground" />
            <h2 className="mt-4 text-xl font-semibold">Order Not Found</h2>
            <p className="text-muted-foreground mt-2 text-sm">
              We couldn't find this order. It may have been cancelled or the link is invalid.
            </p>
            {qrToken && (
              <Link href={`/order/${qrToken}`}>
                <Button className="mt-5">Back to Menu</Button>
              </Link>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  const isCompletedOrder = order.status === "completed";
  const isCancelledOrder = order.status === "cancelled";

  const getCurrentStepIndex = () => {
    if (isCompletedOrder) return STATUS_STEPS.length - 1;
    const index = STATUS_STEPS.findIndex((s) => s.key === order.status);
    return index >= 0 ? index : 0;
  };

  const getProgress = () => {
    if (isCompletedOrder) return 100;
    if (isCancelledOrder) return 0;
    const currentIndex = getCurrentStepIndex();
    return ((currentIndex + 1) / STATUS_STEPS.length) * 100;
  };

  const currentStep = STATUS_STEPS[getCurrentStepIndex()];
  const heroTitle = isCompletedOrder
    ? "Order Completed"
    : isCancelledOrder
      ? "Order Cancelled"
      : currentStep.description;
  const HeroIcon = isCompletedOrder
    ? CheckCircle
    : isCancelledOrder
      ? XCircle
      : currentStep.icon;
  const totalNum = parseFloat(order.total || "0");
  const paidNum = parseFloat(order.paidAmount || "0");
  const balanceDue = Math.max(0, totalNum - paidNum);
  const isPaid = balanceDue <= 0.001;

  return (
    <div className="min-h-screen bg-gradient-to-b from-muted/35 to-background pb-24">
      <div className="max-w-md mx-auto px-4 py-6 space-y-5">
        {/* Status Hero Card */}
        <Card className={`overflow-hidden ${isCancelledOrder ? "border-destructive/40" : "border-primary/20"}`}>
          <CardContent className="pt-6 pb-5 text-center space-y-3">
            <div
              className={`inline-flex items-center justify-center w-14 h-14 rounded-2xl ${
                isCancelledOrder
                  ? "bg-status-danger-subtle text-status-danger"
                  : isCompletedOrder
                    ? "bg-status-success-subtle text-status-success"
                    : "bg-primary/10 text-primary"
              }`}
            >
              <HeroIcon className="h-7 w-7" />
            </div>
            <div>
              <div className="flex items-center justify-center gap-2">
                <h1 className="text-2xl font-bold font-mono tracking-tight" data-testid="text-order-number">
                  Order #{order.displayNumber || order.orderNumber}
                </h1>
              </div>
              <p
                className={`text-sm font-medium mt-1 ${
                  isCancelledOrder ? "text-status-danger" : "text-muted-foreground"
                }`}
                data-testid="text-order-status-summary"
              >
                {heroTitle}
              </p>
            </div>

            <div className="flex items-center justify-center gap-2 flex-wrap pt-1">
              {order.table && (
                <Badge variant="secondary" className="gap-1 no-default-active-elevate" data-testid="text-table-number">
                  <MapPin className="h-3 w-3" />
                  {order.table}
                </Badge>
              )}
              {order.source === "online" && order.orderType && (
                <Badge variant="secondary" className="gap-1 uppercase no-default-active-elevate" data-testid="badge-online-order-type">
                  <Package className="h-3 w-3" />
                  {order.orderType}
                </Badge>
              )}
              {order.estimatedReadyAt && !isCancelledOrder && !isCompletedOrder && (
                <Badge variant="outline" className="gap-1 no-default-active-elevate" data-testid="text-estimated-ready">
                  <Clock className="h-3 w-3" />
                  Est. {formatTime(order.estimatedReadyAt)}
                </Badge>
              )}
              {isCancelledOrder ? (
                <StatusBadge tone="danger" data-testid="badge-order-cancelled">Cancelled</StatusBadge>
              ) : isCompletedOrder ? (
                <StatusBadge tone="success" data-testid="badge-order-completed">Completed</StatusBadge>
              ) : (
                <StatusBadge tone={isPaid ? "success" : "warning"}>
                  {isPaid ? "Paid" : "Pay Cash / Counter"}
                </StatusBadge>
              )}
            </div>
            {order.source === "online" && (order.notes || order.deliveryFee) && (
              <div className="mt-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-left space-y-0.5" data-testid="card-online-delivery-details">
                {order.notes && <p className="text-foreground">{order.notes}</p>}
                {order.deliveryFee && Number(order.deliveryFee) > 0 && (
                  <p className="text-muted-foreground tabular-nums">
                    Delivery Fee: {sym}{order.deliveryFee}
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Cash payment instruction banner */}
        {!isPaid && !isCancelledOrder && (
          <Card className="border-status-warning/40 bg-status-warning-subtle/40" data-testid="card-cash-pending-banner">
            <CardContent className="p-4">
              <div className="flex items-start gap-3">
                <Clock className="h-5 w-5 text-status-warning mt-0.5 shrink-0" />
                <div className="space-y-0.5">
                  <p className="font-semibold text-sm text-foreground">
                    Order placed. Please pay cash to restaurant staff.
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    Amount due: {sym}
                    {balanceDue.toFixed(2)}
                    {order.table ? ` at ${order.table}` : ""}.
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Progress Timeline or Cancelled Notice */}
        {isCancelledOrder ? (
          <Card className="border-destructive/40 bg-status-danger-subtle/30" data-testid="card-order-cancelled">
            <CardContent className="p-4 flex items-start gap-3">
              <XCircle className="h-5 w-5 text-status-danger mt-0.5 shrink-0" />
              <div className="space-y-1">
                <p className="font-semibold text-sm text-foreground">This order was cancelled</p>
                <p className="text-xs text-muted-foreground">
                  If you need assistance or want to place a new order, please use the menu below or speak with staff.
                </p>
              </div>
            </CardContent>
          </Card>
        ) : (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Live Order Progress</CardTitle>
          </CardHeader>
          <CardContent className="pt-2">
            <Progress value={getProgress()} className="h-2 mb-5" />
            <div className="space-y-3.5">
              {STATUS_STEPS.map((step, index) => {
                const currentIndex = getCurrentStepIndex();
                const isCompleted = isCompletedOrder || index <= currentIndex;
                const isCurrent = !isCompletedOrder && index === currentIndex;
                const historyEntry = statusHistory.find((h) => h.toStatus === step.key);

                return (
                  <div
                    key={step.key}
                    className={`flex items-center gap-3 ${
                      isCompleted ? "text-foreground" : "text-muted-foreground"
                    }`}
                    data-testid={`status-step-${step.key}`}
                  >
                    <div
                      className={`flex items-center justify-center w-8 h-8 rounded-full shrink-0 text-xs font-semibold ${
                        isCompleted
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {isCompleted ? <CheckCircle className="h-4 w-4" /> : index + 1}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className={`text-sm font-medium ${isCurrent ? "text-primary font-semibold" : ""}`}>
                        {step.label}
                      </p>
                      {historyEntry && (
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {formatTime(historyEntry.createdAt)}
                        </p>
                      )}
                    </div>
                    {isCurrent && (
                      <Badge className="bg-primary/10 text-primary text-[11px] no-default-active-elevate">
                        Current
                      </Badge>
                    )}
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
        )}

        {/* Order Details */}
        <Card>
          <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base flex items-center gap-2">
              <Receipt className="h-4 w-4 text-muted-foreground" />
              Order Summary
            </CardTitle>
            <span className="text-xs text-muted-foreground tabular-nums">
              Placed at {formatTime(order.createdAt)}
            </span>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2.5">
              {orderItems.map((item) => (
                <div key={item.id} className="space-y-1" data-testid={`order-item-${item.id}`}>
                  <div className="flex justify-between text-sm">
                    <span className="font-medium">
                      {item.quantity}x {item.name}
                    </span>
                    <span className="font-semibold tabular-nums">
                      {sym}
                      {parseFloat(item.totalPrice).toFixed(2)}
                    </span>
                  </div>
                  {item.modifiers && item.modifiers.length > 0 && (
                    <div className="pl-4 space-y-0.5">
                      {item.modifiers.map((mod, idx) => (
                        <p key={idx} className="text-xs text-muted-foreground">
                          + {mod.name}
                          {parseFloat(mod.price) > 0 ? ` (+${sym}${parseFloat(mod.price).toFixed(2)})` : ""}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="border-t pt-3 space-y-1">
              <div className="flex justify-between font-bold text-base">
                <span>Total</span>
                <span className="tabular-nums">
                  {sym}
                  {totalNum.toFixed(2)}
                </span>
              </div>
              {!isPaid && (
                <div className="flex justify-between text-xs text-status-warning font-medium">
                  <span>Balance Due</span>
                  <span className="tabular-nums">
                    {sym}
                    {balanceDue.toFixed(2)}
                  </span>
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Persistent Order More Items Action */}
      {qrToken && (
        <>
          <QrServiceRequestButton
            token={qrToken}
            orderId={orderId}
            tableLabel={order?.table ? `Table ${order.table}` : null}
            buttonClassName="fixed bottom-20 left-4 z-40 shadow-lg border bg-background/95 backdrop-blur hover:bg-background"
          />
          <div className="fixed bottom-0 inset-x-0 z-30 border-t bg-background/95 backdrop-blur-md p-3.5 shadow-lg">
            <div className="max-w-md mx-auto">
              <Link href={`/order/${qrToken}`}>
                <Button className="w-full h-11" size="lg" data-testid="button-order-more">
                  <Plus className="h-4 w-4" />
                  Order More Items
                </Button>
              </Link>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
