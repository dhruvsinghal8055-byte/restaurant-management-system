import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { queryClient } from "@/lib/queryClient";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { Calendar, Clock, Users, Bell, Check, X, Armchair } from "lucide-react";

interface ReservationRow {
  id: string;
  tableId: string | null;
  tableNumber: string | null;
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  partySize: number;
  reservedFor: string;
  durationMinutes: number;
  status: string;
  notes: string | null;
}

interface WaitlistRow {
  id: string;
  customerName: string;
  customerPhone: string | null;
  partySize: number;
  estimatedWaitMinutes: number;
  status: string;
  assignedTableId: string | null;
  notes: string | null;
}

interface DiningTableRow {
  id: string;
  number: string;
  capacity: number;
  status: string;
  isActive: boolean;
}

export default function ReservationsPage() {
  const { accessToken, user } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;

  const [dateFilter, setDateFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [analyticsStart, setAnalyticsStart] = useState("");
  const [analyticsEnd, setAnalyticsEnd] = useState("");
  const [resForm, setResForm] = useState({
    customerName: "",
    customerPhone: "",
    partySize: "2",
    reservedFor: "",
    tableId: "",
  });
  const [waitForm, setWaitForm] = useState({
    customerName: "",
    customerPhone: "",
    partySize: "2",
    estimatedWaitMinutes: "15",
  });

  const { data: resData } = useQuery<{ reservations: ReservationRow[] }>({
    queryKey: ["/api/restaurants", restaurantId, "reservations", dateFilter, statusFilter],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (dateFilter) qs.set("date", dateFilter);
      if (statusFilter !== "all") qs.set("status", statusFilter);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reservations?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load reservations");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: waitData } = useQuery<{ waitlist: WaitlistRow[] }>({
    queryKey: ["/api/restaurants", restaurantId, "waitlist"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/waitlist`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load waitlist");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: tablesData } = useQuery<{ tables: DiningTableRow[] }>({
    queryKey: ["/api/restaurants", restaurantId, "tables"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/tables`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load tables");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: analyticsData } = useQuery<{
    summary: {
      totalReservations: number;
      seatedOrCompletedCount: number;
      cancelledCount: number;
      noShowCount: number;
      totalCovers: number;
      seatingConversionRate: string;
      cancellationRate: string;
      noShowRate: string;
    };
    tableUtilization: {
      activeTablesCount: number;
      utilizedTablesCount: number;
      utilizationRate: string;
    };
    peakHours: Array<{ hour: number; label: string; reservationsCount: number; coversCount: number }>;
    waitlistPerformance: {
      totalWaitlist: number;
      waitlistSeatedCount: number;
      waitlistConversionRate: string;
      avgQuotedWaitMinutes: number;
      avgActualWaitMinutes: number;
    };
  }>({
    queryKey: ["/api/restaurants", restaurantId, "reservations", "analytics", analyticsStart, analyticsEnd],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (analyticsStart) qs.set("startDate", analyticsStart);
      if (analyticsEnd) qs.set("endDate", analyticsEnd);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reservations/analytics?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load analytics");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const handleExportCsv = async () => {
    if (!restaurantId || !accessToken) return;
    try {
      const qs = new URLSearchParams();
      if (statusFilter !== "all") qs.set("status", statusFilter);
      if (analyticsStart) qs.set("startDate", analyticsStart);
      if (analyticsEnd) qs.set("endDate", analyticsEnd);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reservations/export.csv?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Export failed");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "reservations.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast({ title: "CSV export failed", variant: "destructive" });
    }
  };

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "reservations"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "waitlist"] });
    queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "tables"] });
  };

  const createReservationMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reservations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          customerName: resForm.customerName.trim(),
          customerPhone: resForm.customerPhone.trim() || undefined,
          partySize: Number(resForm.partySize) || 2,
          reservedFor: new Date(resForm.reservedFor).toISOString(),
          tableId: resForm.tableId || null,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to book reservation");
      }
      return res.json();
    },
    onSuccess: () => {
      setResForm({ customerName: "", customerPhone: "", partySize: "2", reservedFor: "", tableId: "" });
      invalidateAll();
      toast({ title: "Reservation created" });
    },
    onError: (err: Error) => toast({ title: "Booking failed", description: err.message, variant: "destructive" }),
  });

  const updateStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: string }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reservations/${id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to update reservation");
      }
      return res.json();
    },
    onSuccess: () => {
      invalidateAll();
      toast({ title: "Reservation updated" });
    },
    onError: (err: Error) => toast({ title: "Error", description: err.message, variant: "destructive" }),
  });

  const remindMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reservations/${id}/remind`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to send reminder");
      return res.json();
    },
    onSuccess: (data) => toast({ title: "Reminder Logged (Dry-Run)", description: data.message }),
  });

  const seatMutation = useMutation({
    mutationFn: async ({ id, tableId }: { id: string; tableId?: string }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/reservations/${id}/seat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ tableId }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to seat reservation");
      }
      return res.json();
    },
    onSuccess: (data) => {
      invalidateAll();
      toast({ title: data.message || "Seated" });
    },
    onError: (err: Error) => toast({ title: "Seating failed", description: err.message, variant: "destructive" }),
  });

  const addWaitlistMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/waitlist`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          customerName: waitForm.customerName.trim(),
          customerPhone: waitForm.customerPhone.trim() || undefined,
          partySize: Number(waitForm.partySize) || 2,
          estimatedWaitMinutes: Number(waitForm.estimatedWaitMinutes) || 15,
        }),
      });
      if (!res.ok) throw new Error("Failed to add to waitlist");
      return res.json();
    },
    onSuccess: () => {
      setWaitForm({ customerName: "", customerPhone: "", partySize: "2", estimatedWaitMinutes: "15" });
      invalidateAll();
      toast({ title: "Added to waitlist" });
    },
  });

  const notifyWaitlistMutation = useMutation({
    mutationFn: async (entryId: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/waitlist/${entryId}/notify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to notify guest");
      return res.json();
    },
    onSuccess: (data) => {
      invalidateAll();
      toast({ title: "Guest Notified (Dry-Run)", description: data.message });
    },
  });

  const promoteWaitlistMutation = useMutation({
    mutationFn: async ({ entryId, tableId }: { entryId: string; tableId: string }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/waitlist/promote`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ entryId, tableId, seatImmediately: true }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to seat waitlist party");
      }
      return res.json();
    },
    onSuccess: (data) => {
      invalidateAll();
      toast({ title: data.message || "Seated from waitlist" });
    },
    onError: (err: Error) => toast({ title: "Error", description: err.message, variant: "destructive" }),
  });

  const availableTables = (tablesData?.tables || []).filter(
    (t) => t.isActive && t.status !== "occupied"
  );

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Operations" }, { label: "Reservations" }]}
        title="Reservations & Waitlist"
        description="Manage table bookings, dry-run guest reminders, waitlist queue, and floor-plan seating."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="date"
              value={analyticsStart}
              onChange={(e) => setAnalyticsStart(e.target.value)}
              className="h-8 text-xs w-36"
              aria-label="Analytics start date"
            />
            <Input
              type="date"
              value={analyticsEnd}
              onChange={(e) => setAnalyticsEnd(e.target.value)}
              className="h-8 text-xs w-36"
              aria-label="Analytics end date"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleExportCsv}
              data-testid="button-export-reservations-csv"
            >
              Export CSV
            </Button>
          </div>
        }
      />

      {analyticsData && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="card-reservation-analytics">
          <Card>
            <CardHeader className="pb-2">
              <p className="text-xs text-muted-foreground">Reservations & Conversion</p>
              <CardTitle className="text-lg tabular-nums">
                {analyticsData.summary.totalReservations} ({analyticsData.summary.seatingConversionRate}% seated)
              </CardTitle>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <p className="text-xs text-muted-foreground">Cancel / No-Show</p>
              <CardTitle className="text-lg tabular-nums">
                {analyticsData.summary.cancellationRate}% / {analyticsData.summary.noShowRate}%
              </CardTitle>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <p className="text-xs text-muted-foreground">Table Utilization</p>
              <CardTitle className="text-lg tabular-nums">
                {analyticsData.tableUtilization.utilizedTablesCount}/{analyticsData.tableUtilization.activeTablesCount} ({analyticsData.tableUtilization.utilizationRate}%)
              </CardTitle>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <p className="text-xs text-muted-foreground">Waitlist & Peak Hour</p>
              <CardTitle className="text-lg tabular-nums">
                {analyticsData.waitlistPerformance.waitlistConversionRate}% conv ·{" "}
                {analyticsData.peakHours[0]?.label || "--"}
              </CardTitle>
            </CardHeader>
          </Card>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Reservation Calendar & List */}
        <div className="lg:col-span-2 space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <Calendar className="h-4 w-4 text-primary" />
                  Reservation Schedule
                </CardTitle>
                <div className="flex items-center gap-2">
                  <Input
                    type="date"
                    value={dateFilter}
                    onChange={(e) => setDateFilter(e.target.value)}
                    className="h-8 text-xs w-36"
                    data-testid="input-reservation-date-filter"
                  />
                  <Select value={statusFilter} onValueChange={setStatusFilter}>
                    <SelectTrigger className="h-8 text-xs w-32" data-testid="select-reservation-status-filter">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Status</SelectItem>
                      <SelectItem value="pending">Pending</SelectItem>
                      <SelectItem value="confirmed">Confirmed</SelectItem>
                      <SelectItem value="seated">Seated</SelectItem>
                      <SelectItem value="cancelled">Cancelled</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              {(resData?.reservations || []).length === 0 ? (
                <p className="text-xs text-muted-foreground py-6 text-center">
                  No reservations match the selected filters.
                </p>
              ) : (
                (resData?.reservations || []).map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-sm"
                    data-testid={`reservation-row-${r.id}`}
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{r.customerName}</span>
                        <Badge variant="secondary" className="text-xs">
                          <Users className="h-3 w-3 mr-1" />
                          {r.partySize}
                        </Badge>
                        {r.tableNumber && (
                          <Badge variant="outline" className="text-xs">
                            Table {r.tableNumber}
                          </Badge>
                        )}
                        <StatusBadge
                          tone={
                            r.status === "seated" || r.status === "confirmed"
                              ? "success"
                              : r.status === "cancelled"
                                ? "danger"
                                : "warning"
                          }
                        >
                          {r.status}
                        </StatusBadge>
                      </div>
                      <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                        <Clock className="h-3 w-3" />
                        {new Date(r.reservedFor).toLocaleString()}
                        {r.customerPhone && ` · ${r.customerPhone}`}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {r.status === "pending" && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() => updateStatusMutation.mutate({ id: r.id, status: "confirmed" })}
                        >
                          <Check className="h-3 w-3" />
                          Confirm
                        </Button>
                      )}
                      {["pending", "confirmed"].includes(r.status) && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() => remindMutation.mutate(r.id)}
                            data-testid={`button-remind-${r.id}`}
                          >
                            <Bell className="h-3 w-3" />
                            Remind
                          </Button>
                          <Button
                            size="sm"
                            className="h-7 text-xs"
                            disabled={!r.tableId && availableTables.length === 0}
                            onClick={() =>
                              seatMutation.mutate({
                                id: r.id,
                                tableId: r.tableId || availableTables[0]?.id,
                              })
                            }
                            data-testid={`button-seat-${r.id}`}
                          >
                            <Armchair className="h-3 w-3" />
                            Seat
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 text-xs text-destructive"
                            onClick={() => updateStatusMutation.mutate({ id: r.id, status: "cancelled" })}
                          >
                            <X className="h-3 w-3" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">New Reservation</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-5 items-end">
              <div>
                <Label className="text-xs">Guest Name *</Label>
                <Input
                  value={resForm.customerName}
                  onChange={(e) => setResForm((f) => ({ ...f, customerName: e.target.value }))}
                  placeholder="Name"
                />
              </div>
              <div>
                <Label className="text-xs">Phone</Label>
                <Input
                  value={resForm.customerPhone}
                  onChange={(e) => setResForm((f) => ({ ...f, customerPhone: e.target.value }))}
                  placeholder="Optional"
                />
              </div>
              <div>
                <Label className="text-xs">Party</Label>
                <Input
                  type="number"
                  min={1}
                  value={resForm.partySize}
                  onChange={(e) => setResForm((f) => ({ ...f, partySize: e.target.value }))}
                />
              </div>
              <div>
                <Label className="text-xs">Date & Time *</Label>
                <Input
                  type="datetime-local"
                  value={resForm.reservedFor}
                  onChange={(e) => setResForm((f) => ({ ...f, reservedFor: e.target.value }))}
                />
              </div>
              <Button
                type="button"
                disabled={!resForm.customerName.trim() || !resForm.reservedFor || createReservationMutation.isPending}
                onClick={() => createReservationMutation.mutate()}
                data-testid="button-create-reservation"
              >
                Book
              </Button>
            </CardContent>
          </Card>
        </div>

        {/* Waitlist Queue */}
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Waitlist Queue</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {(waitData?.waitlist || []).filter((w) => ["waiting", "notified"].includes(w.status)).length === 0 ? (
                <p className="text-xs text-muted-foreground text-center py-4">
                  Waitlist is currently empty.
                </p>
              ) : (
                (waitData?.waitlist || [])
                  .filter((w) => ["waiting", "notified"].includes(w.status))
                  .map((w) => (
                    <div key={w.id} className="rounded-lg border p-3 space-y-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-sm">{w.customerName}</span>
                        <StatusBadge tone={w.status === "notified" ? "info" : "warning"}>
                          {w.status}
                        </StatusBadge>
                      </div>
                      <p className="text-muted-foreground">
                        Party of {w.partySize} · Est. {w.estimatedWaitMinutes}m
                      </p>
                      <div className="flex gap-1.5 flex-wrap">
                        {w.status === "waiting" && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() => notifyWaitlistMutation.mutate(w.id)}
                          >
                            Notify (Dry-Run)
                          </Button>
                        )}
                        {availableTables.find((t) => t.capacity >= w.partySize) && (
                          <Button
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => {
                              const match = availableTables.find((t) => t.capacity >= w.partySize);
                              if (match) promoteWaitlistMutation.mutate({ entryId: w.id, tableId: match.id });
                            }}
                          >
                            Seat Now
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
              )}

              <div className="border-t pt-3 space-y-2">
                <p className="text-xs font-medium">Add Walk-in to Waitlist</p>
                <Input
                  value={waitForm.customerName}
                  onChange={(e) => setWaitForm((f) => ({ ...f, customerName: e.target.value }))}
                  placeholder="Guest name *"
                  className="h-8 text-xs"
                />
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    type="number"
                    min={1}
                    value={waitForm.partySize}
                    onChange={(e) => setWaitForm((f) => ({ ...f, partySize: e.target.value }))}
                    placeholder="Party"
                    className="h-8 text-xs"
                  />
                  <Input
                    type="number"
                    min={0}
                    value={waitForm.estimatedWaitMinutes}
                    onChange={(e) =>
                      setWaitForm((f) => ({ ...f, estimatedWaitMinutes: e.target.value }))
                    }
                    placeholder="Wait mins"
                    className="h-8 text-xs"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="w-full h-8 text-xs"
                  disabled={!waitForm.customerName.trim() || addWaitlistMutation.isPending}
                  onClick={() => addWaitlistMutation.mutate()}
                  data-testid="button-add-waitlist"
                >
                  Add to Waitlist
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
