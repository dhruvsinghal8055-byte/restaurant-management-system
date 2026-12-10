import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatCurrency } from "@shared/currency";

interface GiftCardRecord {
  id: string;
  code: string;
  currency: string;
  initialBalance: string;
  currentBalance: string;
  status: string;
  activatedAt: string | null;
  createdAt: string;
}

interface GiftCardTxRecord {
  id: string;
  txType: string;
  amount: string;
  balanceAfter: string;
  notes: string | null;
  createdAt: string;
}

interface PromotionRecord {
  id: string;
  name: string;
  description: string | null;
  promoType: "coupon" | "happy_hour" | "auto";
  code: string | null;
  discountType: "percentage" | "fixed";
  discountValue: string;
  maxDiscountAmount: string | null;
  minOrderAmount: string;
  scope: "order" | "item" | "category";
  eligibleChannels: string[];
  daysOfWeek: number[];
  happyHourStart: string | null;
  happyHourEnd: string | null;
  maxUses: number | null;
  usedCount: number;
  isActive: boolean;
}

interface RedemptionRecord {
  id: string;
  promotionId: string;
  promotionName: string;
  promoType: string;
  orderId: string;
  code: string | null;
  channel: string;
  discountAmount: string;
  createdAt: string;
}

const WEEKDAYS = [
  { value: 0, label: "Sun" },
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
];

export default function PromotionsPage() {
  const { accessToken, user } = useAuth();
  const activeRestaurantId = user?.restaurantId;
  const currency = "USD";
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [name, setName] = useState("");
  const [promoType, setPromoType] = useState<"coupon" | "happy_hour" | "auto">("coupon");
  const [code, setCode] = useState("");
  const [discountType, setDiscountType] = useState<"percentage" | "fixed">("percentage");
  const [discountValue, setDiscountValue] = useState("10");
  const [maxDiscountAmount, setMaxDiscountAmount] = useState("");
  const [minOrderAmount, setMinOrderAmount] = useState("0");
  const [maxUses, setMaxUses] = useState("");
  const [channels, setChannels] = useState<Array<"pos" | "qr" | "online">>(["pos", "qr", "online"]);
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 2, 3, 4, 5]);
  const [happyHourStart, setHappyHourStart] = useState("15:00");
  const [happyHourEnd, setHappyHourEnd] = useState("18:00");

  // Gift Cards state
  const [gcAmount, setGcAmount] = useState("50.00");
  const [gcCode, setGcCode] = useState("");
  const [gcActivateNow, setGcActivateNow] = useState(true);
  const [selectedGiftCardId, setSelectedGiftCardId] = useState<string>("");

  // Advanced Billing settings state
  const [serviceChargeEnabled, setServiceChargeEnabled] = useState(false);
  const [serviceChargePercent, setServiceChargePercent] = useState("0.00");
  const [serviceChargeLabel, setServiceChargeLabel] = useState("Service Charge");
  const [autoGratuityEnabled, setAutoGratuityEnabled] = useState(false);
  const [autoGratuityMinGuests, setAutoGratuityMinGuests] = useState("6");
  const [autoGratuityPercent, setAutoGratuityPercent] = useState("18.00");

  const { data: promosData } = useQuery<{ promotions: PromotionRecord[] }>({
    queryKey: ["/api/restaurants", activeRestaurantId, "promotions"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/promotions`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { promotions: [] };
      return res.json();
    },
    enabled: !!activeRestaurantId && !!accessToken,
  });

  const { data: redemptionsData } = useQuery<{ redemptions: RedemptionRecord[] }>({
    queryKey: ["/api/restaurants", activeRestaurantId, "promotions", "redemptions"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/promotions/redemptions`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { redemptions: [] };
      return res.json();
    },
    enabled: !!activeRestaurantId && !!accessToken,
  });

  const { data: giftCardsData } = useQuery<{ giftCards: GiftCardRecord[] }>({
    queryKey: ["/api/restaurants", activeRestaurantId, "gift-cards"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/gift-cards`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { giftCards: [] };
      return res.json();
    },
    enabled: !!activeRestaurantId && !!accessToken,
  });

  const { data: gcTxData } = useQuery<{ transactions: GiftCardTxRecord[] }>({
    queryKey: ["/api/restaurants", activeRestaurantId, "gift-cards", selectedGiftCardId, "transactions"],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${activeRestaurantId}/gift-cards/${selectedGiftCardId}/transactions`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) return { transactions: [] };
      return res.json();
    },
    enabled: !!activeRestaurantId && !!accessToken && !!selectedGiftCardId,
  });

  const issueGiftCardMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/gift-cards`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        credentials: "include",
        body: JSON.stringify({
          amount: gcAmount.trim(),
          code: gcCode.trim() || undefined,
          activateImmediately: gcActivateNow,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to issue gift card");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Gift card issued" });
      setGcCode("");
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", activeRestaurantId, "gift-cards"] });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const { data: billingData } = useQuery<{
    config: {
      serviceChargeEnabled: boolean;
      serviceChargePercent: string;
      serviceChargeLabel: string;
      autoGratuityEnabled: boolean;
      autoGratuityMinGuests: number;
      autoGratuityPercent: string;
    };
  }>({
    queryKey: ["/api/restaurants", activeRestaurantId, "billing", "settings"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/billing/settings`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load billing settings");
      const data = await res.json();
      if (data?.config) {
        setServiceChargeEnabled(Boolean(data.config.serviceChargeEnabled));
        setServiceChargePercent(String(data.config.serviceChargePercent ?? "0.00"));
        setServiceChargeLabel(String(data.config.serviceChargeLabel ?? "Service Charge"));
        setAutoGratuityEnabled(Boolean(data.config.autoGratuityEnabled));
        setAutoGratuityMinGuests(String(data.config.autoGratuityMinGuests ?? 6));
        setAutoGratuityPercent(String(data.config.autoGratuityPercent ?? "18.00"));
      }
      return data;
    },
    enabled: !!activeRestaurantId && !!accessToken,
  });

  const saveBillingMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/billing/settings`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        credentials: "include",
        body: JSON.stringify({
          serviceChargeEnabled,
          serviceChargePercent: serviceChargePercent.trim() || "0.00",
          serviceChargeLabel: serviceChargeLabel.trim() || "Service Charge",
          autoGratuityEnabled,
          autoGratuityMinGuests: Math.max(1, Number(autoGratuityMinGuests) || 6),
          autoGratuityPercent: autoGratuityPercent.trim() || "18.00",
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to save billing settings");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Billing settings saved" });
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", activeRestaurantId, "billing", "settings"],
      });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const activateGiftCardMutation = useMutation({
    mutationFn: async (cardId: string) => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/gift-cards/${cardId}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to activate gift card");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Gift card activated" });
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", activeRestaurantId, "gift-cards"] });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", activeRestaurantId, "promotions"] });
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/promotions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        credentials: "include",
        body: JSON.stringify({
          name: name.trim(),
          promoType,
          code: promoType === "coupon" ? code.trim().toUpperCase() : null,
          discountType,
          discountValue: discountValue.trim(),
          maxDiscountAmount: maxDiscountAmount.trim() || null,
          minOrderAmount: minOrderAmount.trim() || "0.00",
          eligibleChannels: channels,
          daysOfWeek: promoType === "happy_hour" ? daysOfWeek : [],
          happyHourStart: promoType === "happy_hour" ? happyHourStart : null,
          happyHourEnd: promoType === "happy_hour" ? happyHourEnd : null,
          maxUses: maxUses.trim() ? Number(maxUses.trim()) : null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to create promotion");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Promotion created" });
      setName("");
      setCode("");
      invalidate();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const toggleMutation = useMutation({
    mutationFn: async ({ id, isActive }: { id: string; isActive: boolean }) => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/promotions/${id}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        credentials: "include",
        body: JSON.stringify({ isActive }),
      });
      if (!res.ok) throw new Error("Failed to update promotion");
      return res.json();
    },
    onSuccess: invalidate,
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/restaurants/${activeRestaurantId}/promotions/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to delete promotion");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Promotion deleted" });
      invalidate();
    },
  });

  const toggleChannel = (ch: "pos" | "qr" | "online") => {
    setChannels((prev) =>
      prev.includes(ch) ? (prev.length > 1 ? prev.filter((x) => x !== ch) : prev) : [...prev, ch]
    );
  };

  const toggleDay = (d: number) => {
    setDaysOfWeek((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));
  };

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Growth & Enterprise" }, { label: "Promotions" }]}
        title="Promotions, Happy Hour & Gift Cards"
        description="Configure tenant-scoped coupon codes, happy hour pricing, and store credit gift cards."
      />

      <Tabs defaultValue="promotions" className="space-y-4">
        <TabsList className="max-w-full overflow-x-auto justify-start flex-nowrap h-auto p-1">
          <TabsTrigger value="promotions" data-testid="tab-promotions">
            Promotions & Happy Hour
          </TabsTrigger>
          <TabsTrigger value="gift-cards" data-testid="tab-gift-cards">
            Gift Cards
          </TabsTrigger>
          <TabsTrigger value="billing" data-testid="tab-advanced-billing">
            Advanced Billing
          </TabsTrigger>
        </TabsList>

        <TabsContent value="promotions" className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Create Promotion</CardTitle>
          <CardDescription className="text-xs">
            Only one promotion applies per order to prevent stacking abuse.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-4">
            <div>
              <Label className="text-xs">Name</Label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Afternoon Happy Hour"
                className="h-8 text-xs mt-1"
                data-testid="input-promo-name"
              />
            </div>
            <div>
              <Label className="text-xs">Type</Label>
              <Select value={promoType} onValueChange={(v) => setPromoType(v as any)}>
                <SelectTrigger className="h-8 text-xs mt-1" data-testid="select-promo-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="coupon">Coupon Code</SelectItem>
                  <SelectItem value="happy_hour">Happy Hour (Auto)</SelectItem>
                  <SelectItem value="auto">Automatic Promo</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {promoType === "coupon" && (
              <div>
                <Label className="text-xs">Coupon Code</Label>
                <Input
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="SAVE15"
                  className="h-8 text-xs mt-1"
                  data-testid="input-promo-code"
                />
              </div>
            )}
            <div>
              <Label className="text-xs">Discount Type</Label>
              <Select value={discountType} onValueChange={(v) => setDiscountType(v as any)}>
                <SelectTrigger className="h-8 text-xs mt-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="percentage">Percentage (%)</SelectItem>
                  <SelectItem value="fixed">Fixed Amount ({currency})</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs">Discount Value</Label>
              <Input
                value={discountValue}
                onChange={(e) => setDiscountValue(e.target.value)}
                className="h-8 text-xs mt-1"
                data-testid="input-promo-value"
              />
            </div>
            <div>
              <Label className="text-xs">Min Order Subtotal</Label>
              <Input
                value={minOrderAmount}
                onChange={(e) => setMinOrderAmount(e.target.value)}
                className="h-8 text-xs mt-1"
              />
            </div>
            <div>
              <Label className="text-xs">Max Discount Cap (Optional)</Label>
              <Input
                value={maxDiscountAmount}
                onChange={(e) => setMaxDiscountAmount(e.target.value)}
                placeholder="No cap"
                className="h-8 text-xs mt-1"
              />
            </div>
            <div>
              <Label className="text-xs">Max Uses (Optional)</Label>
              <Input
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                placeholder="Unlimited"
                className="h-8 text-xs mt-1"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <span className="font-medium">Channels:</span>
            {(["pos", "qr", "online"] as const).map((ch) => (
              <label key={ch} className="flex items-center gap-1.5 cursor-pointer uppercase">
                <Checkbox checked={channels.includes(ch)} onCheckedChange={() => toggleChannel(ch)} />
                {ch}
              </label>
            ))}
          </div>

          {promoType === "happy_hour" && (
            <div className="flex flex-wrap items-center gap-4 text-xs border-t pt-3">
              <div className="flex items-center gap-2">
                <Label className="text-xs">Start</Label>
                <Input
                  type="time"
                  value={happyHourStart}
                  onChange={(e) => setHappyHourStart(e.target.value)}
                  className="h-8 text-xs w-28"
                />
                <Label className="text-xs">End</Label>
                <Input
                  type="time"
                  value={happyHourEnd}
                  onChange={(e) => setHappyHourEnd(e.target.value)}
                  className="h-8 text-xs w-28"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {WEEKDAYS.map((d) => (
                  <label key={d.value} className="flex items-center gap-1 cursor-pointer">
                    <Checkbox
                      checked={daysOfWeek.includes(d.value)}
                      onCheckedChange={() => toggleDay(d.value)}
                    />
                    {d.label}
                  </label>
                ))}
              </div>
            </div>
          )}

          <Button
            size="sm"
            className="h-8 text-xs"
            disabled={createMutation.isPending || !name.trim() || (promoType === "coupon" && !code.trim())}
            onClick={() => createMutation.mutate()}
            data-testid="btn-create-promotion"
          >
            Create Promotion
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Configured Promotions</CardTitle>
        </CardHeader>
        <CardContent>
          {(promosData?.promotions || []).length === 0 ? (
            <p className="text-xs text-muted-foreground">No promotions configured yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type / Code</TableHead>
                  <TableHead>Discount</TableHead>
                  <TableHead>Channels</TableHead>
                  <TableHead className="text-right">Uses</TableHead>
                  <TableHead>Active</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {promosData!.promotions.map((p) => (
                  <TableRow key={p.id} data-testid={`promo-row-${p.id}`}>
                    <TableCell className="text-xs font-medium">{p.name}</TableCell>
                    <TableCell className="text-xs">
                      <Badge variant="outline" className="text-[10px] mr-1.5">
                        {p.promoType}
                      </Badge>
                      {p.code && <span className="font-mono">{p.code}</span>}
                    </TableCell>
                    <TableCell className="text-xs tabular-nums">
                      {p.discountType === "percentage"
                        ? `${p.discountValue}%`
                        : formatCurrency(p.discountValue, { currency })}
                    </TableCell>
                    <TableCell className="text-xs uppercase">
                      {(p.eligibleChannels || []).join(", ")}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {p.usedCount}
                      {p.maxUses ? ` / ${p.maxUses}` : ""}
                    </TableCell>
                    <TableCell>
                      <Switch
                        checked={p.isActive}
                        onCheckedChange={(checked) =>
                          toggleMutation.mutate({ id: p.id, isActive: checked })
                        }
                      />
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs text-destructive"
                        onClick={() => deleteMutation.mutate(p.id)}
                      >
                        Delete
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent Discount Redemptions</CardTitle>
        </CardHeader>
        <CardContent>
          {(redemptionsData?.redemptions || []).length === 0 ? (
            <p className="text-xs text-muted-foreground">No promotion redemptions recorded yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Promotion</TableHead>
                  <TableHead>Code</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead className="text-right">Discount</TableHead>
                  <TableHead>Date</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {redemptionsData!.redemptions.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs font-medium">{r.promotionName}</TableCell>
                    <TableCell className="text-xs font-mono">{r.code || "AUTO"}</TableCell>
                    <TableCell className="text-xs uppercase">{r.channel}</TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {formatCurrency(r.discountAmount, { currency })}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {new Date(r.createdAt).toLocaleString()}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
        </TabsContent>

        <TabsContent value="gift-cards" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Issue Gift Card</CardTitle>
              <CardDescription className="text-xs">
                Generate a unique tenant-scoped gift card with an immutable transaction ledger.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap items-end gap-3">
              <div className="w-36">
                <Label className="text-xs">Initial Balance ({currency})</Label>
                <Input
                  value={gcAmount}
                  onChange={(e) => setGcAmount(e.target.value)}
                  className="h-8 text-xs mt-1"
                  data-testid="input-gc-amount"
                />
              </div>
              <div className="w-48">
                <Label className="text-xs">Custom Code (optional)</Label>
                <Input
                  value={gcCode}
                  onChange={(e) => setGcCode(e.target.value.toUpperCase())}
                  placeholder="Auto-generated"
                  className="h-8 text-xs font-mono mt-1"
                />
              </div>
              <label className="flex items-center gap-2 text-xs h-8 cursor-pointer">
                <Checkbox
                  checked={gcActivateNow}
                  onCheckedChange={(v) => setGcActivateNow(Boolean(v))}
                />
                Activate immediately
              </label>
              <Button
                size="sm"
                className="h-8 text-xs"
                disabled={issueGiftCardMutation.isPending || !gcAmount.trim()}
                onClick={() => issueGiftCardMutation.mutate()}
                data-testid="btn-issue-gift-card"
              >
                Issue Gift Card
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Gift Cards</CardTitle>
            </CardHeader>
            <CardContent>
              {(giftCardsData?.giftCards || []).length === 0 ? (
                <p className="text-xs text-muted-foreground">No gift cards issued yet.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Code</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Initial</TableHead>
                      <TableHead className="text-right">Remaining</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {giftCardsData!.giftCards.map((gc) => (
                      <TableRow key={gc.id} data-testid={`gc-row-${gc.id}`}>
                        <TableCell className="text-xs font-mono font-medium">{gc.code}</TableCell>
                        <TableCell className="text-xs">
                          <Badge variant="outline" className="capitalize text-[10px]">
                            {gc.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums">
                          {formatCurrency(gc.initialBalance, { currency: gc.currency })}
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums font-semibold">
                          {formatCurrency(gc.currentBalance, { currency: gc.currency })}
                        </TableCell>
                        <TableCell className="text-right space-x-2">
                          {gc.status === "issued" && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => activateGiftCardMutation.mutate(gc.id)}
                            >
                              Activate
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 text-xs"
                            onClick={() => setSelectedGiftCardId(gc.id)}
                          >
                            Ledger
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          {selectedGiftCardId && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Gift Card Transaction Ledger</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Type</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead className="text-right">Balance After</TableHead>
                      <TableHead>Notes</TableHead>
                      <TableHead>Timestamp</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(gcTxData?.transactions || []).map((tx) => (
                      <TableRow key={tx.id}>
                        <TableCell className="text-xs capitalize">{tx.txType}</TableCell>
                        <TableCell className="text-right text-xs tabular-nums">{tx.amount}</TableCell>
                        <TableCell className="text-right text-xs tabular-nums">{tx.balanceAfter}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{tx.notes || "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {new Date(tx.createdAt).toLocaleString()}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="billing" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Service Charge & Auto-Gratuity Rules</CardTitle>
              <CardDescription className="text-xs">
                Configure optional service charges and large-party auto-gratuity. Cash payments remain enabled and online payment gateways remain off by default.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3 border-b pb-4">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <Switch
                    checked={serviceChargeEnabled}
                    onCheckedChange={setServiceChargeEnabled}
                    data-testid="switch-service-charge"
                  />
                  Enable Service Charge
                </label>
                <div>
                  <Label className="text-xs">Service Charge (%)</Label>
                  <Input
                    value={serviceChargePercent}
                    onChange={(e) => setServiceChargePercent(e.target.value)}
                    className="h-8 text-xs mt-1"
                  />
                </div>
                <div>
                  <Label className="text-xs">Charge Label</Label>
                  <Input
                    value={serviceChargeLabel}
                    onChange={(e) => setServiceChargeLabel(e.target.value)}
                    className="h-8 text-xs mt-1"
                  />
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-3">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <Switch
                    checked={autoGratuityEnabled}
                    onCheckedChange={setAutoGratuityEnabled}
                    data-testid="switch-auto-gratuity"
                  />
                  Enable Auto-Gratuity
                </label>
                <div>
                  <Label className="text-xs">Minimum Party Size</Label>
                  <Input
                    type="number"
                    min={1}
                    value={autoGratuityMinGuests}
                    onChange={(e) => setAutoGratuityMinGuests(e.target.value)}
                    className="h-8 text-xs mt-1"
                  />
                </div>
                <div>
                  <Label className="text-xs">Auto-Gratuity (%)</Label>
                  <Input
                    value={autoGratuityPercent}
                    onChange={(e) => setAutoGratuityPercent(e.target.value)}
                    className="h-8 text-xs mt-1"
                  />
                </div>
              </div>
              <Button
                size="sm"
                className="h-8 text-xs"
                disabled={saveBillingMutation.isPending || !billingData && false}
                onClick={() => saveBillingMutation.mutate()}
                data-testid="btn-save-billing-settings"
              >
                Save Billing Rules
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
