import { useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { formatCurrency } from "@shared/currency";
import {
  ShoppingBag,
  Truck,
  Plus,
  Minus,
  Trash2,
  Loader2,
  Store,
  MapPin,
} from "lucide-react";

interface StoreMenuItem {
  id: string;
  name: string;
  description: string | null;
  price: string;
  imageUrl: string | null;
  preparationTime: number | null;
}

interface StoreCategory {
  id: string;
  name: string;
  items: StoreMenuItem[];
}

interface StoreMenu {
  id: string;
  name: string;
  categories: StoreCategory[];
}

interface StorefrontResponse {
  restaurant: {
    id: string;
    name: string;
    slug: string;
    currency: string;
    taxRate: string;
    taxRateBasis?: string;
    phone?: string | null;
    address?: string | null;
  };
  onlineConfig: {
    enabled: boolean;
    pickupEnabled: boolean;
    deliveryEnabled: boolean;
    deliveryFee: string;
    minDeliveryOrder: string;
    estimatedPrepMinutes: number;
    operatingHoursEnabled?: boolean;
    openTime?: string;
    closeTime?: string;
    cutoffMinutesBeforeClose?: number;
    schedulingEnabled?: boolean;
  };
  storeStatus?: { open: boolean; reason?: string };
  paymentMethods: Record<string, boolean>;
  menus: StoreMenu[];
}

interface CartEntry {
  item: StoreMenuItem;
  quantity: number;
}

export default function OnlineStorefront({ tenantSlug }: { tenantSlug: string }) {
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  const [orderType, setOrderType] = useState<"pickup" | "delivery">("pickup");
  const [cart, setCart] = useState<CartEntry[]>([]);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [street, setStreet] = useState("");
  const [apartment, setApartment] = useState("");
  const [city, setCity] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [instructions, setInstructions] = useState("");
  const [notes, setNotes] = useState("");
  const [promoCode, setPromoCode] = useState("");
  const [giftCardCode, setGiftCardCode] = useState("");
  const [orderTiming, setOrderTiming] = useState<"asap" | "scheduled">("asap");
  const [scheduledFor, setScheduledFor] = useState("");
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<string>("");

  const { data, isLoading, error } = useQuery<StorefrontResponse>({
    queryKey: ["/api/online", tenantSlug, "menu"],
    queryFn: async () => {
      const res = await fetch(`/api/online/${encodeURIComponent(tenantSlug)}/menu`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Storefront unavailable");
      }
      return res.json();
    },
    enabled: !!tenantSlug,
  });

  const enabledPaymentOptions = useMemo(() => {
    const pm = data?.paymentMethods || {};
    const options: Array<{ key: string; label: string }> = [];
    if (pm.cash || pm.counter) options.push({ key: "cash", label: "Pay at Pickup / Cash" });
    if (pm.card || pm.stripe) options.push({ key: "card", label: "Card" });
    if (pm.upi) options.push({ key: "upi", label: "UPI" });
    if (pm.paypal) options.push({ key: "paypal", label: "PayPal" });
    if (pm.razorpay) options.push({ key: "razorpay", label: "Razorpay" });
    return options;
  }, [data?.paymentMethods]);

  const effectivePaymentMethod =
    selectedPaymentMethod || enabledPaymentOptions[0]?.key || "";

  const subtotalNum = useMemo(
    () =>
      cart.reduce(
        (sum, entry) => sum + Number(entry.item.price || 0) * entry.quantity,
        0
      ),
    [cart]
  );

  const deliveryFeeNum =
    orderType === "delivery" ? Number(data?.onlineConfig?.deliveryFee || 0) : 0;
  const taxRateNum = Number(data?.restaurant?.taxRate || 0);
  const taxNum = (subtotalNum * taxRateNum) / 100;
  const estimatedTotalNum = subtotalNum + taxNum + deliveryFeeNum;
  const currency = data?.restaurant?.currency || "USD";

  const addToCart = (item: StoreMenuItem) => {
    setCart((prev) => {
      const existing = prev.find((e) => e.item.id === item.id);
      if (existing) {
        return prev.map((e) =>
          e.item.id === item.id ? { ...e, quantity: e.quantity + 1 } : e
        );
      }
      return [...prev, { item, quantity: 1 }];
    });
  };

  const updateQty = (itemId: string, delta: number) => {
    setCart((prev) =>
      prev
        .map((e) =>
          e.item.id === itemId ? { ...e, quantity: e.quantity + delta } : e
        )
        .filter((e) => e.quantity > 0)
    );
  };

  const placeOrderMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(
        `/api/online/${encodeURIComponent(tenantSlug)}/orders`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderType,
            customerName: customerName.trim(),
            customerPhone: customerPhone.trim() || undefined,
            customerEmail: customerEmail.trim() || undefined,
            paymentMethod: effectivePaymentMethod || undefined,
            scheduledFor:
              orderTiming === "scheduled" && scheduledFor
                ? new Date(scheduledFor).toISOString()
                : undefined,
            notes: notes.trim() || undefined,
            promoCode: promoCode.trim() || undefined,
            giftCardCode: giftCardCode.trim() || undefined,
            deliveryAddress:
              orderType === "delivery"
                ? {
                    street: street.trim(),
                    apartment: apartment.trim() || undefined,
                    city: city.trim(),
                    postalCode: postalCode.trim(),
                    instructions: instructions.trim() || undefined,
                  }
                : undefined,
            items: cart.map((entry) => ({
              menuItemId: entry.item.id,
              name: entry.item.name,
              quantity: entry.quantity,
            })),
          }),
        }
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to place order");
      }
      return res.json();
    },
    onSuccess: (result) => {
      toast({ title: "Order placed!", description: `Order #${result.order.displayNumber || result.order.orderNumber}` });
      setLocation(`/order/status/${result.order.id}`);
    },
    onError: (err: Error) => {
      toast({
        title: "Checkout failed",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  if (isLoading) {
    return (
      <div className="max-w-5xl mx-auto p-6 space-y-4">
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-96 w-full rounded-xl" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="max-w-lg mx-auto p-8 text-center space-y-3">
        <Store className="h-10 w-10 mx-auto text-muted-foreground" />
        <h1 className="text-xl font-semibold">Storefront Unavailable</h1>
        <p className="text-sm text-muted-foreground">
          {error instanceof Error ? error.message : "Restaurant could not be found."}
        </p>
      </div>
    );
  }

  const allCategories = data.menus.flatMap((m) => m.categories || []);

  return (
    <div className="min-h-screen bg-gradient-to-b from-muted/35 to-background">
      <header className="sticky top-0 z-20 border-b border-border/80 bg-card/90 backdrop-blur-md px-4 sm:px-6 py-3.5">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-primary/85 text-primary-foreground shadow-xs">
              <Store className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-bold tracking-tight truncate" data-testid="text-storefront-title">
                {data.restaurant.name}
              </h1>
              <p className="text-xs text-muted-foreground truncate">
                Online Ordering · Est. prep {data.onlineConfig.estimatedPrepMinutes} mins
                {data.restaurant.address ? ` · ${data.restaurant.address}` : ""}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 rounded-xl bg-muted/70 p-1 border border-border/60">
            {data.onlineConfig.pickupEnabled && (
              <Button
                type="button"
                size="sm"
                className="min-h-9 px-3.5 rounded-lg"
                variant={orderType === "pickup" ? "default" : "ghost"}
                onClick={() => setOrderType("pickup")}
                data-testid="button-store-pickup"
              >
                <ShoppingBag className="h-4 w-4" />
                Pickup
              </Button>
            )}
            {data.onlineConfig.deliveryEnabled && (
              <Button
                type="button"
                size="sm"
                className="min-h-9 px-3.5 rounded-lg"
                variant={orderType === "delivery" ? "default" : "ghost"}
                onClick={() => setOrderType("delivery")}
                data-testid="button-store-delivery"
              >
                <Truck className="h-4 w-4" />
                Delivery
              </Button>
            )}
          </div>
        </div>
      </header>

      {data.storeStatus && !data.storeStatus.open && (
        <div
          className="max-w-6xl mx-auto px-4 sm:px-6 pt-4"
          data-testid="banner-storefront-closed"
        >
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive font-medium">
            {data.storeStatus.reason || "Storefront is currently closed for immediate orders."}
            {data.onlineConfig.schedulingEnabled !== false &&
              " You can still schedule an order for an upcoming open time slot."}
          </div>
        </div>
      )}

      <main className="max-w-6xl mx-auto p-4 sm:p-6 grid gap-6 lg:grid-cols-3">
        {/* Menu Columns */}
        <div className="lg:col-span-2 space-y-6">
          {allCategories.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center text-muted-foreground text-sm">
                No menu items are currently available for online ordering.
              </CardContent>
            </Card>
          ) : (
            allCategories.map((cat) => (
              <section key={cat.id} className="space-y-3">
                <div className="flex items-center justify-between border-b border-border/60 pb-2">
                  <h2 className="text-base font-semibold tracking-tight">{cat.name}</h2>
                  <span className="text-xs text-muted-foreground tabular-nums">{cat.items.length} items</span>
                </div>
                <div className="grid gap-3.5 sm:grid-cols-2">
                  {cat.items.map((item) => (
                    <Card key={item.id} className="flex flex-col justify-between overflow-hidden hover:border-primary/40 transition-colors">
                      {item.imageUrl && (
                        <div className="aspect-[16/9] w-full overflow-hidden bg-muted">
                          <img
                            src={item.imageUrl}
                            alt={item.name}
                            className="h-full w-full object-cover transition-transform duration-300 hover:scale-[1.03]"
                            loading="lazy"
                          />
                        </div>
                      )}
                      <CardContent className="p-4 flex-1 flex flex-col justify-between gap-3">
                        <div className="space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <h3 className="font-semibold text-sm leading-snug">{item.name}</h3>
                            <Badge variant="secondary" className="shrink-0 tabular-nums font-semibold">
                              {formatCurrency(item.price, { currency })}
                            </Badge>
                          </div>
                          {item.description && (
                            <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
                              {item.description}
                            </p>
                          )}
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="w-full min-h-10"
                          onClick={() => addToCart(item)}
                          data-testid={`button-add-item-${item.id}`}
                        >
                          <Plus className="h-4 w-4" />
                          Add to Cart
                        </Button>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              </section>
            ))
          )}
        </div>

        {/* Cart & Checkout */}
        <div className="space-y-4">
          <Card className="lg:sticky lg:top-20 shadow-sm">
            <CardHeader className="pb-3 border-b border-border/60">
              <CardTitle className="text-base font-semibold">
                Your {orderType === "delivery" ? "Delivery" : "Pickup"} Order
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {cart.length === 0 ? (
                <p className="text-xs text-muted-foreground py-4 text-center">
                  Add items from the menu to start your order.
                </p>
              ) : (
                <div className="space-y-2">
                  {cart.map((entry) => (
                    <div
                      key={entry.item.id}
                      className="flex items-center justify-between gap-2 text-sm border-b pb-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium truncate">{entry.item.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {formatCurrency(entry.item.price, { currency })} × {entry.quantity}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="icon"
                          variant="outline"
                          className="h-9 w-9"
                          onClick={() => updateQty(entry.item.id, -1)}
                        >
                          {entry.quantity === 1 ? (
                            <Trash2 className="h-3.5 w-3.5" />
                          ) : (
                            <Minus className="h-3.5 w-3.5" />
                          )}
                        </Button>
                        <span className="w-6 text-center text-xs font-semibold tabular-nums">
                          {entry.quantity}
                        </span>
                        <Button
                          type="button"
                          size="icon"
                          variant="outline"
                          className="h-9 w-9"
                          onClick={() => updateQty(entry.item.id, 1)}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-2.5 pt-2">
                <div>
                  <Label className="text-xs">Name *</Label>
                  <Input
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Your name"
                    data-testid="input-store-name"
                  />
                </div>
                <div>
                  <Label className="text-xs">Promo Code (optional)</Label>
                  <Input
                    value={promoCode}
                    onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                    placeholder="SAVE15"
                    className="font-mono"
                    data-testid="input-store-promo-code"
                  />
                </div>
                <div>
                  <Label className="text-xs">Gift Card Code (optional)</Label>
                  <Input
                    value={giftCardCode}
                    onChange={(e) => setGiftCardCode(e.target.value.toUpperCase())}
                    placeholder="GC-XXXX-XXXX"
                    className="font-mono"
                    data-testid="input-store-gift-card-code"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <Label className="text-xs">Phone (optional)</Label>
                    <Input
                      value={customerPhone}
                      onChange={(e) => setCustomerPhone(e.target.value)}
                      placeholder="Phone"
                      data-testid="input-store-phone"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Email (optional)</Label>
                    <Input
                      value={customerEmail}
                      onChange={(e) => setCustomerEmail(e.target.value)}
                      placeholder="Email"
                      data-testid="input-store-email"
                    />
                  </div>
                </div>

                {orderType === "delivery" && (
                  <div className="space-y-2 rounded-lg border p-3 bg-muted/20">
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <MapPin className="h-3.5 w-3.5 text-primary" />
                      Delivery Address
                    </div>
                    <Input
                      value={street}
                      onChange={(e) => setStreet(e.target.value)}
                      placeholder="Street address *"
                      data-testid="input-store-street"
                    />
                    <Input
                      value={apartment}
                      onChange={(e) => setApartment(e.target.value)}
                      placeholder="Apt / Suite (optional)"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <Input
                        value={city}
                        onChange={(e) => setCity(e.target.value)}
                        placeholder="City *"
                        data-testid="input-store-city"
                      />
                      <Input
                        value={postalCode}
                        onChange={(e) => setPostalCode(e.target.value)}
                        placeholder="Postal Code *"
                        data-testid="input-store-postal"
                      />
                    </div>
                    <Input
                      value={instructions}
                      onChange={(e) => setInstructions(e.target.value)}
                      placeholder="Drop-off instructions"
                    />
                  </div>
                )}

                {enabledPaymentOptions.length > 0 && (
                  <div>
                    <Label className="text-xs">Payment Method</Label>
                    <div className="flex flex-wrap gap-1.5 mt-1">
                      {enabledPaymentOptions.map((opt) => (
                        <Button
                          key={opt.key}
                          type="button"
                          size="sm"
                          variant={effectivePaymentMethod === opt.key ? "default" : "outline"}
                          className="h-7 text-xs"
                          onClick={() => setSelectedPaymentMethod(opt.key)}
                        >
                          {opt.label}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}

                {data.onlineConfig.schedulingEnabled !== false && (
                  <div className="space-y-1.5">
                    <Label className="text-xs">When</Label>
                    <div className="flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant={orderTiming === "asap" ? "default" : "outline"}
                        className="h-7 text-xs flex-1"
                        onClick={() => setOrderTiming("asap")}
                        data-testid="button-store-timing-asap"
                      >
                        ASAP ({data.onlineConfig.estimatedPrepMinutes}m)
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={orderTiming === "scheduled" ? "default" : "outline"}
                        className="h-7 text-xs flex-1"
                        onClick={() => setOrderTiming("scheduled")}
                        data-testid="button-store-timing-scheduled"
                      >
                        Schedule
                      </Button>
                    </div>
                    {orderTiming === "scheduled" && (
                      <Input
                        type="datetime-local"
                        value={scheduledFor}
                        onChange={(e) => setScheduledFor(e.target.value)}
                        data-testid="input-store-scheduled-for"
                      />
                    )}
                  </div>
                )}

                <div>
                  <Label className="text-xs">Order Notes</Label>
                  <Input
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Allergies or special requests"
                  />
                </div>
              </div>

              {cart.length > 0 && (
                <div className="space-y-1 border-t pt-3 text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Subtotal</span>
                    <span className="tabular-nums">{formatCurrency(subtotalNum, { currency })}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Tax ({taxRateNum}%)</span>
                    <span className="tabular-nums">{formatCurrency(taxNum, { currency })}</span>
                  </div>
                  {orderType === "delivery" && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Delivery Fee</span>
                      <span className="tabular-nums">
                        {formatCurrency(deliveryFeeNum, { currency })}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-sm pt-1">
                    <span>Total</span>
                    <span className="tabular-nums">
                      {formatCurrency(estimatedTotalNum, { currency })}
                    </span>
                  </div>
                </div>
              )}

              <Button
                type="button"
                className="w-full min-h-11 font-semibold"
                disabled={
                  cart.length === 0 ||
                  !customerName.trim() ||
                  placeOrderMutation.isPending
                }
                onClick={() => placeOrderMutation.mutate()}
                data-testid="button-place-online-order"
              >
                {placeOrderMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Placing Order...
                  </>
                ) : (
                  `Place ${orderType === "delivery" ? "Delivery" : "Pickup"} Order`
                )}
              </Button>
            </CardContent>
          </Card>
        </div>
      </main>
    </div>
  );
}
