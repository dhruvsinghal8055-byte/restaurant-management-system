import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { formatPrice } from "@/lib/currency";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  Search,
  UserPlus,
  UserCheck,
  X,
  History,
  Loader2,
  Phone,
  Mail,
  Cake,
  Award,
} from "lucide-react";

export interface PosCustomerSummary {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  birthday?: string | null;
  visitCount?: number;
  lifetimeSpend?: string;
  loyaltyPointsBalance?: number;
  loyaltyTier?: string;
}

interface CustomerLoyaltyResponse {
  enabled: boolean;
  settings: {
    enabled: boolean;
    redemptionValuePerPoint: string;
    minRedeemPoints: number;
    maxRedeemPercent: number;
  };
  summary: {
    balance: number;
    lifetimeEarned: number;
    tier: string;
    nextTier: string | null;
    pointsToNextTier: number;
  };
  transactions: Array<{
    id: string;
    type: string;
    pointsDelta: number;
    balanceAfter: number;
    currencyAmount: string | null;
    notes: string | null;
    createdAt: string;
  }>;
}

interface CustomerDetailResponse {
  customer: PosCustomerSummary & { notes?: string | null };
  metrics: {
    visitCount: number;
    lifetimeSpend: string;
    lastVisitAt: string | null;
  };
  orders: Array<{
    id: string;
    orderNumber: string;
    displayNumber: number | null;
    status: string;
    orderType: string;
    source: string;
    total: string;
    createdAt: string;
  }>;
}

interface PosCustomerPickerProps {
  restaurantId?: string;
  accessToken?: string | null;
  currencySymbol?: string;
  orderSubtotal?: number;
  canReadCustomers: boolean;
  canCreateCustomers: boolean;
  selectedCustomer: PosCustomerSummary | null;
  onSelectCustomer: (customer: PosCustomerSummary | null) => void;
  redeemPoints?: number;
  onRedeemPointsChange?: (points: number) => void;
  onViewHistory?: (customerId: string) => void;
}

export function PosCustomerPicker({
  restaurantId,
  accessToken,
  currencySymbol = "₹",
  orderSubtotal = 0,
  canReadCustomers,
  canCreateCustomers,
  selectedCustomer,
  onSelectCustomer,
  redeemPoints = 0,
  onRedeemPointsChange,
  onViewHistory,
}: PosCustomerPickerProps) {
  const { toast } = useToast();
  const [search, setSearch] = useState("");
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newBirthday, setNewBirthday] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  const trimmedSearch = search.trim();

  const { data: searchData, isFetching } = useQuery<{ customers: PosCustomerSummary[] }>({
    queryKey: ["/api/restaurants", restaurantId, "customers", "pos-search", trimmedSearch],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/customers?search=${encodeURIComponent(trimmedSearch)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) return { customers: [] };
      return res.json();
    },
    enabled:
      !!restaurantId &&
      !!accessToken &&
      canReadCustomers &&
      !selectedCustomer &&
      trimmedSearch.length >= 1,
  });

  const quickCreateMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/customers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          name: newName.trim(),
          phone: newPhone.trim() || null,
          email: newEmail.trim() || null,
          birthday: newBirthday || null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || body.message || "Failed to create customer");
      }
      return body as PosCustomerSummary;
    },
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "customers"] });
      onSelectCustomer(created);
      setQuickCreateOpen(false);
      setNewName("");
      setNewPhone("");
      setNewEmail("");
      setNewBirthday("");
      setCreateError(null);
      setSearch("");
      toast({ title: `Customer "${created.name}" linked` });
    },
    onError: (err: Error) => {
      setCreateError(err.message);
    },
  });

  const { data: selectedLoyalty } = useQuery<CustomerLoyaltyResponse>({
    queryKey: ["/api/restaurants", restaurantId, "customers", selectedCustomer?.id, "loyalty"],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/customers/${selectedCustomer!.id}/loyalty`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) return null as any;
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken && canReadCustomers && !!selectedCustomer?.id,
  });

  if (!canReadCustomers && !canCreateCustomers) {
    return null;
  }

  if (selectedCustomer) {
    const loyaltyEnabled = Boolean(selectedLoyalty?.enabled);
    const availablePts = selectedLoyalty?.summary?.balance ?? selectedCustomer.loyaltyPointsBalance ?? 0;
    const minRedeemPts = selectedLoyalty?.settings?.minRedeemPoints ?? 1;
    const valPerPoint = Number.parseFloat(selectedLoyalty?.settings?.redemptionValuePerPoint || "0");
    const maxPct = selectedLoyalty?.settings?.maxRedeemPercent ?? 50;
    const maxDiscount = (orderSubtotal * maxPct) / 100;
    const rawDiscount = redeemPoints * valPerPoint;
    const previewDiscount = Math.min(rawDiscount, maxDiscount, orderSubtotal);

    return (
      <div className="space-y-1.5">
        <div
          className="flex items-center justify-between gap-2 rounded-lg border bg-primary/5 border-primary/25 px-2.5 py-1.5"
          data-testid="pos-selected-customer"
        >
          <div className="flex items-center gap-2 min-w-0">
            <UserCheck className="h-3.5 w-3.5 text-primary shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-semibold truncate">{selectedCustomer.name}</span>
                {typeof selectedCustomer.visitCount === "number" && (
                  <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                    {selectedCustomer.visitCount} visits
                  </Badge>
                )}
                {loyaltyEnabled && (
                  <Badge variant="outline" className="h-4 px-1 text-[10px]" data-testid="badge-pos-loyalty-balance">
                    <Award className="h-2.5 w-2.5 mr-0.5 text-amber-500" />
                    {availablePts} pts ({selectedLoyalty?.summary?.tier || "Bronze"})
                  </Badge>
                )}
              </div>
              {(selectedCustomer.phone || selectedCustomer.email) && (
                <p className="text-[11px] text-muted-foreground truncate">
                  {selectedCustomer.phone || selectedCustomer.email}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {canReadCustomers && onViewHistory && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => onViewHistory(selectedCustomer.id)}
                title="Customer history"
                data-testid="button-pos-customer-history"
              >
                <History className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-muted-foreground hover:text-destructive"
              onClick={() => {
                onRedeemPointsChange?.(0);
                onSelectCustomer(null);
              }}
              title="Clear linked customer"
              data-testid="button-pos-clear-customer"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {loyaltyEnabled && availablePts >= minRedeemPts && onRedeemPointsChange && (
          <div
            className="rounded-lg border bg-amber-500/5 border-amber-500/25 px-2.5 py-1.5 space-y-1"
            data-testid="pos-loyalty-redemption-box"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium flex items-center gap-1">
                <Award className="h-3 w-3 text-amber-600" />
                Redeem Points (avail: {availablePts})
              </span>
              {redeemPoints > 0 && (
                <span className="text-[11px] font-semibold text-emerald-600" data-testid="text-pos-loyalty-discount">
                  -{currencySymbol}
                  {previewDiscount.toFixed(2)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={0}
                max={availablePts}
                value={redeemPoints || ""}
                onChange={(e) => {
                  const val = Math.max(0, Math.min(availablePts, Math.floor(Number(e.target.value) || 0)));
                  onRedeemPointsChange(val);
                }}
                placeholder={`Points (min ${minRedeemPts})`}
                className="h-7 text-xs bg-background"
                data-testid="input-pos-redeem-points"
              />
              {redeemPoints > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  onClick={() => onRedeemPointsChange(0)}
                >
                  Clear
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs shrink-0"
                  onClick={() => onRedeemPointsChange(availablePts)}
                  data-testid="button-pos-redeem-max"
                >
                  Use Max
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  const results = searchData?.customers ?? [];

  return (
    <div className="relative space-y-1">
      <div className="flex items-center gap-1.5">
        {canReadCustomers && (
          <div className="relative flex-1">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Find customer (name, phone, email)..."
              className="h-8 pl-8 text-xs bg-background"
              data-testid="input-pos-customer-search"
            />
          </div>
        )}
        {canCreateCustomers && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 px-2.5 text-xs shrink-0"
            onClick={() => {
              setCreateError(null);
              setQuickCreateOpen(true);
            }}
            data-testid="button-pos-quick-create-customer"
          >
            <UserPlus className="h-3.5 w-3.5 mr-1" />
            New
          </Button>
        )}
      </div>

      {canReadCustomers && trimmedSearch.length >= 1 && (
        <div
          className="absolute left-0 right-0 top-9 z-30 rounded-lg border bg-popover shadow-md max-h-48 overflow-y-auto"
          data-testid="pos-customer-search-results"
        >
          {isFetching ? (
            <div className="p-2.5 text-xs text-muted-foreground flex items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Searching...
            </div>
          ) : results.length === 0 ? (
            <div className="p-2.5 text-xs text-muted-foreground">
              No matching customer. Continue as guest or click New.
            </div>
          ) : (
            results.slice(0, 6).map((c) => (
              <button
                key={c.id}
                type="button"
                className="w-full text-left px-3 py-2 text-xs hover:bg-muted/60 flex items-center justify-between gap-2 border-b last:border-b-0"
                onClick={() => {
                  onSelectCustomer(c);
                  setSearch("");
                }}
                data-testid={`pos-customer-option-${c.id}`}
              >
                <div className="min-w-0">
                  <p className="font-medium truncate">{c.name}</p>
                  <p className="text-[11px] text-muted-foreground truncate">
                    {[c.phone, c.email].filter(Boolean).join(" · ") || "No contact info"}
                  </p>
                </div>
                <Badge variant="outline" className="text-[10px] shrink-0">
                  {c.visitCount ?? 0} visits
                </Badge>
              </button>
            ))
          )}
        </div>
      )}

      <Dialog open={quickCreateOpen} onOpenChange={setQuickCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Quick Add Customer</DialogTitle>
            <DialogDescription>
              Create a customer profile and link it to the current order.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!newName.trim()) {
                setCreateError("Customer name is required");
                return;
              }
              setCreateError(null);
              quickCreateMutation.mutate();
            }}
            className="space-y-3"
          >
            {createError && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                {createError}
              </div>
            )}
            <Input
              placeholder="Customer name *"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              data-testid="input-pos-quick-customer-name"
            />
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="tel"
                placeholder="Phone"
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                data-testid="input-pos-quick-customer-phone"
              />
              <Input
                type="email"
                placeholder="Email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                data-testid="input-pos-quick-customer-email"
              />
            </div>
            <Input
              type="date"
              value={newBirthday}
              onChange={(e) => setNewBirthday(e.target.value)}
              data-testid="input-pos-quick-customer-birthday"
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setQuickCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={quickCreateMutation.isPending}
                data-testid="button-pos-quick-customer-save"
              >
                {quickCreateMutation.isPending && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                )}
                Save & Link
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

interface PosCustomerHistoryDialogProps {
  restaurantId?: string;
  accessToken?: string | null;
  currency: string;
  customerId: string | null;
  onClose: () => void;
}

export function PosCustomerHistoryDialog({
  restaurantId,
  accessToken,
  currency,
  customerId,
  onClose,
}: PosCustomerHistoryDialogProps) {
  const { data, isLoading } = useQuery<CustomerDetailResponse>({
    queryKey: ["/api/restaurants", restaurantId, "customers", "detail", customerId],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/customers/${customerId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch customer details");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken && !!customerId,
  });

  return (
    <Dialog open={!!customerId} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{data?.customer?.name || "Customer Profile"}</DialogTitle>
          <DialogDescription>
            Completed visits and lifetime spend across this restaurant.
          </DialogDescription>
        </DialogHeader>
        {isLoading ? (
          <div className="py-8 flex justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-primary" />
          </div>
        ) : data ? (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
              {data.customer.phone && (
                <span className="inline-flex items-center gap-1">
                  <Phone className="h-3.5 w-3.5" />
                  {data.customer.phone}
                </span>
              )}
              {data.customer.email && (
                <span className="inline-flex items-center gap-1">
                  <Mail className="h-3.5 w-3.5" />
                  {data.customer.email}
                </span>
              )}
              {data.customer.birthday && (
                <span className="inline-flex items-center gap-1">
                  <Cake className="h-3.5 w-3.5" />
                  {data.customer.birthday}
                </span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div className="rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">Completed Visits</p>
                <p className="text-lg font-bold tabular-nums">{data.metrics.visitCount}</p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">Lifetime Spend</p>
                <p className="text-lg font-bold tabular-nums">
                  {formatPrice(parseFloat(data.metrics.lifetimeSpend || "0"), currency)}
                </p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">Last Visit</p>
                <p className="text-sm font-semibold">
                  {data.metrics.lastVisitAt
                    ? new Date(data.metrics.lastVisitAt).toLocaleDateString()
                    : "—"}
                </p>
              </div>
            </div>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              <p className="text-xs font-medium text-muted-foreground">Order History</p>
              {data.orders.length === 0 ? (
                <p className="text-sm text-muted-foreground py-4 text-center">No orders yet.</p>
              ) : (
                data.orders.map((ord) => (
                  <div
                    key={ord.id}
                    className="flex items-center justify-between rounded-lg border p-2.5 text-sm"
                  >
                    <div>
                      <p className="font-mono font-semibold text-xs">
                        #{ord.displayNumber || ord.orderNumber}
                      </p>
                      <p className="text-xs text-muted-foreground capitalize">
                        {ord.source} · {ord.orderType.replace("_", " ")} ·{" "}
                        {new Date(ord.createdAt).toLocaleDateString()}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge
                        tone={
                          ord.status === "completed"
                            ? "success"
                            : ord.status === "cancelled"
                              ? "danger"
                              : "info"
                        }
                        className="capitalize"
                      >
                        {ord.status}
                      </StatusBadge>
                      <span className="font-semibold tabular-nums">
                        {formatPrice(parseFloat(ord.total || "0"), currency)}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
