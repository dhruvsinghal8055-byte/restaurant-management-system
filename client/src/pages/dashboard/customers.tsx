import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { formatPrice } from "@/lib/currency";
import { queryClient } from "@/lib/queryClient";
import { hasPermission } from "@/components/protected-route";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { useToast } from "@/hooks/use-toast";
import {
  Users,
  Plus,
  Search,
  Pencil,
  History,
  Phone,
  Mail,
  Cake,
  Loader2,
  Receipt,
  Repeat,
  Award,
  Settings2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { EngagementPanel } from "@/components/crm/engagement-panel";

interface CustomerRow {
  id: string;
  restaurantId: string;
  name: string;
  phone: string | null;
  email: string | null;
  birthday: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  visitCount: number;
  lifetimeSpend: string;
  lastVisitAt: string | null;
  loyaltyPointsBalance?: number;
  loyaltyTier?: string;
  emailOptIn?: boolean;
  whatsappOptIn?: boolean;
  preferredChannel?: string;
  unsubscribedAt?: string | null;
}

interface LoyaltySettingsDto {
  enabled: boolean;
  pointsPerUnit: string;
  minQualifyingSpend: string;
  redemptionValuePerPoint: string;
  minRedeemPoints: number;
  maxRedeemPercent: number;
  expiryDays: number | null;
}

interface CustomerLoyaltyDto {
  enabled: boolean;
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
    notes: string | null;
    createdAt: string;
  }>;
}

interface CustomerDetailResponse {
  customer: CustomerRow;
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
    completedAt: string | null;
  }>;
}

export default function CustomersManager() {
  const { accessToken, user } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;
  const currency = user?.currency || "INR";

  const perms = user?.permissions || [];
  const canCreate = hasPermission(perms, "customers:create");
  const canUpdate = hasPermission(perms, "customers:update");
  const roleName = user?.role?.toLowerCase();
  const canConfigureLoyalty =
    Boolean(user?.isSuperAdmin) ||
    roleName === "manager" ||
    roleName === "admin" ||
    hasPermission(perms, "settings:update");

  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<CustomerRow | null>(null);
  const [detailCustomerId, setDetailCustomerId] = useState<string | null>(null);
  const [loyaltyDialogOpen, setLoyaltyDialogOpen] = useState(false);
  const [loyaltyEnabled, setLoyaltyEnabled] = useState(false);
  const [pointsPerUnit, setPointsPerUnit] = useState("1.0000");
  const [minQualifyingSpend, setMinQualifyingSpend] = useState("0.00");
  const [redemptionValuePerPoint, setRedemptionValuePerPoint] = useState("0.1000");
  const [minRedeemPoints, setMinRedeemPoints] = useState("1");
  const [maxRedeemPercent, setMaxRedeemPercent] = useState("50");
  const [expiryDays, setExpiryDays] = useState("");

  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [birthday, setBirthday] = useState("");
  const [notes, setNotes] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const listQueryKey = ["/api/restaurants", restaurantId, "customers", search];

  const { data, isLoading } = useQuery<{ customers: CustomerRow[] }>({
    queryKey: listQueryKey,
    queryFn: async () => {
      const qs = search.trim() ? `?search=${encodeURIComponent(search.trim())}` : "";
      const res = await fetch(`/api/restaurants/${restaurantId}/customers${qs}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load customers");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: detailData, isLoading: loadingDetail } = useQuery<CustomerDetailResponse>({
    queryKey: ["/api/restaurants", restaurantId, "customers", "detail", detailCustomerId],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/customers/${detailCustomerId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load customer history");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId && !!detailCustomerId,
  });

  const { data: loyaltySettingsData } = useQuery<{ settings: LoyaltySettingsDto }>({
    queryKey: ["/api/restaurants", restaurantId, "loyalty", "settings"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/loyalty/settings`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load loyalty settings");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: detailLoyaltyData } = useQuery<CustomerLoyaltyDto>({
    queryKey: ["/api/restaurants", restaurantId, "customers", detailCustomerId, "loyalty"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/customers/${detailCustomerId}/loyalty`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load loyalty history");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId && !!detailCustomerId,
  });

  const updateConsentMutation = useMutation({
    mutationFn: async ({
      customerId,
      emailOptIn,
      whatsappOptIn,
      unsubscribe,
    }: {
      customerId: string;
      emailOptIn?: boolean;
      whatsappOptIn?: boolean;
      unsubscribe?: boolean;
    }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/customers/${customerId}/consent`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ emailOptIn, whatsappOptIn, unsubscribe }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Failed to update consent");
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "customers"] });
      toast({ title: "Communication preferences updated" });
    },
    onError: (err: Error) => {
      toast({ title: "Consent update failed", description: err.message, variant: "destructive" });
    },
  });

  const saveLoyaltyMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/loyalty/settings`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          enabled: loyaltyEnabled,
          pointsPerUnit: Number(pointsPerUnit),
          minQualifyingSpend: Number(minQualifyingSpend),
          redemptionValuePerPoint: Number(redemptionValuePerPoint),
          minRedeemPoints: Number(minRedeemPoints),
          maxRedeemPercent: Number(maxRedeemPercent),
          expiryDays: expiryDays.trim() ? Number(expiryDays) : null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Failed to save loyalty settings");
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "loyalty"] });
      setLoyaltyDialogOpen(false);
      toast({ title: "Loyalty settings saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const openLoyaltyDialog = () => {
    const s = loyaltySettingsData?.settings;
    setLoyaltyEnabled(Boolean(s?.enabled));
    setPointsPerUnit(String(s?.pointsPerUnit ?? "1.0000"));
    setMinQualifyingSpend(String(s?.minQualifyingSpend ?? "0.00"));
    setRedemptionValuePerPoint(String(s?.redemptionValuePerPoint ?? "0.1000"));
    setMinRedeemPoints(String(s?.minRedeemPoints ?? 1));
    setMaxRedeemPercent(String(s?.maxRedeemPercent ?? 50));
    setExpiryDays(s?.expiryDays ? String(s.expiryDays) : "");
    setLoyaltyDialogOpen(true);
  };

  const customers = data?.customers ?? [];

  const summary = useMemo(() => {
    const totalCustomers = customers.length;
    const repeatVisitors = customers.filter((c) => c.visitCount >= 2).length;
    const totalSpend = customers.reduce(
      (sum, c) => sum + (Number.parseFloat(c.lifetimeSpend || "0") || 0),
      0
    );
    return { totalCustomers, repeatVisitors, totalSpend };
  }, [customers]);

  const openCreateDialog = () => {
    setEditingCustomer(null);
    setName("");
    setPhone("");
    setEmail("");
    setBirthday("");
    setNotes("");
    setFormError(null);
    setFormOpen(true);
  };

  const openEditDialog = (c: CustomerRow) => {
    setEditingCustomer(c);
    setName(c.name);
    setPhone(c.phone || "");
    setEmail(c.email || "");
    setBirthday(c.birthday || "");
    setNotes(c.notes || "");
    setFormError(null);
    setFormOpen(true);
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const url = editingCustomer
        ? `/api/restaurants/${restaurantId}/customers/${editingCustomer.id}`
        : `/api/restaurants/${restaurantId}/customers`;
      const method = editingCustomer ? "PATCH" : "POST";

      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          name: name.trim(),
          phone: phone.trim() || null,
          email: email.trim() || null,
          birthday: birthday || null,
          notes: notes.trim() || null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || body.message || "Failed to save customer");
      }
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "customers"] });
      setFormOpen(false);
      setFormError(null);
      toast({
        title: editingCustomer ? "Customer updated" : "Customer created",
      });
    },
    onError: (err: Error) => {
      setFormError(err.message);
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setFormError("Customer name is required");
      return;
    }
    setFormError(null);
    saveMutation.mutate();
  };

  return (
    <div className="p-4 sm:p-6 space-y-6 max-w-[1400px] mx-auto">
      <PageHeader
        breadcrumbs={[{ label: "Team & Guests" }, { label: "Customers" }]}
        title={<span data-testid="text-page-title">Customers</span>}
        description="Manage guest profiles, visit history, and completed-order lifetime spend"
        actions={
          <div className="flex items-center gap-2">
            {canConfigureLoyalty && (
              <Button
                variant="outline"
                onClick={openLoyaltyDialog}
                data-testid="button-loyalty-settings"
              >
                <Settings2 className="h-4 w-4 mr-1" />
                Loyalty {loyaltySettingsData?.settings?.enabled ? "(On)" : "(Off)"}
              </Button>
            )}
            {canCreate && (
              <Button onClick={openCreateDialog} data-testid="button-add-customer">
                <Plus className="h-4 w-4" />
                Add Customer
              </Button>
            )}
          </div>
        }
      />

      {/* Summary KPIs */}
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">Total Customers</CardTitle>
            <Users className="h-4 w-4 text-primary" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums" data-testid="metric-total-customers">
              {summary.totalCustomers}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">Repeat Visitors (2+)</CardTitle>
            <Repeat className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums" data-testid="metric-repeat-customers">
              {summary.repeatVisitors}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1.5 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">Completed Spend</CardTitle>
            <Receipt className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold tabular-nums" data-testid="metric-total-spend">
              {formatPrice(summary.totalSpend, currency)}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Search */}
      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          placeholder="Search by name, phone, or email..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-9"
          data-testid="input-search-customers"
        />
      </div>

      {/* Customer List */}
      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : customers.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">
              {search.trim()
                ? "No customers match your search."
                : "No customer profiles yet. Add your first customer or link guests at checkout."}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Birthday</TableHead>
                  <TableHead className="text-right">Loyalty</TableHead>
                  <TableHead className="text-right">Visits</TableHead>
                  <TableHead className="text-right">Lifetime Spend</TableHead>
                  <TableHead>Last Visit</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {customers.map((c) => (
                  <TableRow key={c.id} data-testid={`row-customer-${c.id}`}>
                    <TableCell className="font-medium">{c.name}</TableCell>
                    <TableCell>
                      <div className="space-y-0.5 text-xs text-muted-foreground">
                        {c.phone && (
                          <div className="flex items-center gap-1">
                            <Phone className="h-3 w-3" />
                            <span>{c.phone}</span>
                          </div>
                        )}
                        {c.email && (
                          <div className="flex items-center gap-1">
                            <Mail className="h-3 w-3" />
                            <span>{c.email}</span>
                          </div>
                        )}
                        {!c.phone && !c.email && <span>—</span>}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {c.birthday ? (
                        <span className="inline-flex items-center gap-1">
                          <Cake className="h-3 w-3" />
                          {c.birthday}
                        </span>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {loyaltySettingsData?.settings?.enabled ? (
                        <Badge variant="outline" className="text-xs tabular-nums">
                          <Award className="h-3 w-3 mr-1 text-amber-500" />
                          {c.loyaltyPointsBalance ?? 0} pts · {c.loyaltyTier || "Bronze"}
                        </Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums font-medium">
                      {c.visitCount}
                    </TableCell>
                    <TableCell className="text-right tabular-nums font-medium">
                      {formatPrice(parseFloat(c.lifetimeSpend || "0"), currency)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {c.lastVisitAt ? new Date(c.lastVisitAt).toLocaleDateString() : "—"}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDetailCustomerId(c.id)}
                          data-testid={`button-history-customer-${c.id}`}
                        >
                          <History className="h-3.5 w-3.5 mr-1" />
                          History
                        </Button>
                        {canUpdate && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => openEditDialog(c)}
                            data-testid={`button-edit-customer-${c.id}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Create / Edit Customer Dialog */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingCustomer ? "Edit Customer" : "Add Customer"}</DialogTitle>
            <DialogDescription>
              Customer profiles are scoped to your restaurant. Duplicate phone numbers or emails are
              prevented automatically.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            {formError && (
              <div
                className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
                data-testid="customer-form-error"
              >
                {formError}
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Name *</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Full name"
                data-testid="input-customer-name"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Phone</label>
                <Input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+1 555 0100"
                  data-testid="input-customer-phone"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Email</label>
                <Input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="guest@example.com"
                  data-testid="input-customer-email"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Birthday (optional)</label>
              <Input
                type="date"
                value={birthday}
                onChange={(e) => setBirthday(e.target.value)}
                data-testid="input-customer-birthday"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Notes (optional)</label>
              <Input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Dietary preferences or VIP notes"
                data-testid="input-customer-notes"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setFormOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saveMutation.isPending} data-testid="button-save-customer">
                {saveMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
                {editingCustomer ? "Save Changes" : "Create Customer"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Customer Visit History Dialog */}
      <Dialog open={!!detailCustomerId} onOpenChange={(open) => !open && setDetailCustomerId(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{detailData?.customer?.name || "Customer History"}</DialogTitle>
            <DialogDescription>
              Visit count and lifetime spend are calculated from completed orders.
            </DialogDescription>
          </DialogHeader>
          {loadingDetail ? (
            <div className="py-8 flex justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
            </div>
          ) : detailData ? (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-2.5">
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground">Completed Visits</p>
                  <p className="text-lg font-bold tabular-nums">{detailData.metrics.visitCount}</p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground">Lifetime Spend</p>
                  <p className="text-lg font-bold tabular-nums">
                    {formatPrice(parseFloat(detailData.metrics.lifetimeSpend || "0"), currency)}
                  </p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-xs text-muted-foreground">Last Visit</p>
                  <p className="text-sm font-semibold">
                    {detailData.metrics.lastVisitAt
                      ? new Date(detailData.metrics.lastVisitAt).toLocaleDateString()
                      : "—"}
                  </p>
                </div>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto">
                <p className="text-xs font-medium text-muted-foreground">Order History</p>
                {detailData.orders.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-4 text-center">
                    No linked orders yet.
                  </p>
                ) : (
                  detailData.orders.map((ord) => (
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

              {detailLoyaltyData?.enabled && (
                <div className="space-y-2 border-t pt-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                      <Award className="h-3.5 w-3.5 text-amber-500" />
                      Loyalty Rewards ({detailLoyaltyData.summary.tier})
                    </p>
                    <Badge variant="secondary" className="text-xs">
                      {detailLoyaltyData.summary.balance} pts available
                    </Badge>
                  </div>
                  {detailLoyaltyData.transactions.length > 0 && (
                    <div className="space-y-1.5 max-h-36 overflow-y-auto">
                      {detailLoyaltyData.transactions.slice(0, 10).map((tx) => (
                        <div
                          key={tx.id}
                          className="flex items-center justify-between rounded border px-2.5 py-1.5 text-xs"
                        >
                          <span className="capitalize">
                            {tx.type} {tx.notes ? `· ${tx.notes}` : ""}
                          </span>
                          <span
                            className={`font-semibold tabular-nums ${
                              tx.pointsDelta >= 0 ? "text-emerald-600" : "text-amber-600"
                            }`}
                          >
                            {tx.pointsDelta >= 0 ? `+${tx.pointsDelta}` : tx.pointsDelta} pts
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-2 border-t pt-3">
                <p className="text-xs font-medium text-muted-foreground">Communication Consent</p>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded border p-2.5 text-xs">
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5">
                      <Switch
                        checked={Boolean(detailData.customer.emailOptIn)}
                        disabled={!canUpdate || updateConsentMutation.isPending}
                        onCheckedChange={(checked) =>
                          updateConsentMutation.mutate({
                            customerId: detailData.customer.id,
                            emailOptIn: checked,
                          })
                        }
                        data-testid="switch-customer-email-optin"
                      />
                      Email Opt-In
                    </label>
                    <label className="flex items-center gap-1.5">
                      <Switch
                        checked={Boolean(detailData.customer.whatsappOptIn)}
                        disabled={!canUpdate || updateConsentMutation.isPending}
                        onCheckedChange={(checked) =>
                          updateConsentMutation.mutate({
                            customerId: detailData.customer.id,
                            whatsappOptIn: checked,
                          })
                        }
                        data-testid="switch-customer-whatsapp-optin"
                      />
                      WhatsApp Opt-In
                    </label>
                  </div>
                  {canUpdate && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs text-muted-foreground"
                      onClick={() =>
                        updateConsentMutation.mutate({
                          customerId: detailData.customer.id,
                          unsubscribe: true,
                        })
                      }
                      disabled={updateConsentMutation.isPending}
                      data-testid="button-customer-unsubscribe"
                    >
                      Opt Out All
                    </Button>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Loyalty Program Settings Dialog */}
      <Dialog open={loyaltyDialogOpen} onOpenChange={setLoyaltyDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Loyalty Program Settings</DialogTitle>
            <DialogDescription>
              Configure points earning, redemption value, and expiry for your restaurant.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded-lg border p-3">
              <div>
                <p className="text-sm font-medium">Enable Loyalty Program</p>
                <p className="text-xs text-muted-foreground">
                  Award points on completed, paid orders only
                </p>
              </div>
              <Switch
                checked={loyaltyEnabled}
                onCheckedChange={setLoyaltyEnabled}
                data-testid="switch-loyalty-enabled"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium">Points per 1.00 spend</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={pointsPerUnit}
                  onChange={(e) => setPointsPerUnit(e.target.value)}
                  data-testid="input-loyalty-points-per-unit"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">Min qualifying spend</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={minQualifyingSpend}
                  onChange={(e) => setMinQualifyingSpend(e.target.value)}
                  data-testid="input-loyalty-min-spend"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium">Value per point</label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={redemptionValuePerPoint}
                  onChange={(e) => setRedemptionValuePerPoint(e.target.value)}
                  data-testid="input-loyalty-redemption-value"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">Min redeem points</label>
                <Input
                  type="number"
                  min="1"
                  value={minRedeemPoints}
                  onChange={(e) => setMinRedeemPoints(e.target.value)}
                  data-testid="input-loyalty-min-redeem"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium">Max redeem % of order</label>
                <Input
                  type="number"
                  min="1"
                  max="100"
                  value={maxRedeemPercent}
                  onChange={(e) => setMaxRedeemPercent(e.target.value)}
                  data-testid="input-loyalty-max-percent"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">Expiry days (optional)</label>
                <Input
                  type="number"
                  min="1"
                  placeholder="Never"
                  value={expiryDays}
                  onChange={(e) => setExpiryDays(e.target.value)}
                  data-testid="input-loyalty-expiry-days"
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setLoyaltyDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => saveLoyaltyMutation.mutate()}
              disabled={saveLoyaltyMutation.isPending}
              data-testid="button-save-loyalty-settings"
            >
              {saveLoyaltyMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
              Save Settings
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <EngagementPanel
        restaurantId={restaurantId}
        accessToken={accessToken}
        canCreate={canCreate}
        canUpdate={canUpdate}
      />
    </div>
  );
}
