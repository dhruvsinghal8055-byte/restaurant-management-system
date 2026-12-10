import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { queryClient } from "@/lib/queryClient";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Dialog,
  DialogContent,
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
import { Clock, AlertTriangle, Calendar, KeyRound } from "lucide-react";

interface StaffMember {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  roleName: string;
  isActive: boolean;
}

interface ShiftRow {
  id: string;
  userId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  station: string | null;
  startsAt: string;
  endsAt: string;
  hourlyRate: string;
  status: string;
}

interface TimeClockRow {
  id: string;
  userId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  clockInAt: string;
  clockOutAt: string | null;
  breakMinutes: number;
  hourlyRate: string;
  workedMinutes: number;
  laborCost: string;
  status: string;
}

export default function SchedulingPage() {
  const { accessToken, user } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;

  const [pin, setPin] = useState("");
  const [groupBy, setGroupBy] = useState<"day" | "week">("day");
  const [analyticsStart, setAnalyticsStart] = useState("");
  const [analyticsEnd, setAnalyticsEnd] = useState("");
  const [shiftForm, setShiftForm] = useState({
    userId: "",
    station: "main",
    startsAt: "",
    endsAt: "",
    hourlyRate: "15.00",
  });
  const [editingClock, setEditingClock] = useState<TimeClockRow | null>(null);
  const [correctionForm, setCorrectionForm] = useState({
    breakMinutes: "0",
    hourlyRate: "0.00",
    reason: "",
  });

  const { data: staffList = [] } = useQuery<StaffMember[]>({
    queryKey: ["/api/restaurants", restaurantId, "staff"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/staff`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const body = await res.json();
      return Array.isArray(body.staff) ? body.staff : [];
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: attendance } = useQuery<{
    overview: {
      activeCount: number;
      onBreakCount: number;
      missedClockOutCount: number;
      overtimeAlertCount: number;
      missedClockOuts: Array<{ clockId: string; staffName: string; openHours: number }>;
      overtimeAlerts: Array<{ clockId: string; staffName: string; overtimeMinutes: number }>;
    };
    shifts: ShiftRow[];
    timeClocks: TimeClockRow[];
  }>({
    queryKey: ["/api/restaurants", restaurantId, "attendance", "overview"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/attendance/overview`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load attendance overview");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: laborData } = useQuery<{
    restaurant: { currency: string };
    summary: {
      totalScheduledHours: string;
      totalActualHours: string;
      totalOvertimeHours: string;
      totalLaborCost: string;
      totalNetSales: string;
      overallLaborCostPercent: string;
    };
    staffBreakdown: Array<{
      userId: string;
      staffName: string;
      scheduledHours: string;
      actualWorkedHours: string;
      overtimeHours: string;
      breakMinutes: number;
      laborCost: string;
    }>;
    periodBreakdown: Array<{
      periodKey: string;
      workedHours: string;
      laborCost: string;
      netSales: string;
      laborCostPercent: string;
    }>;
  }>({
    queryKey: ["/api/restaurants", restaurantId, "reports", "labor-analytics", groupBy, analyticsStart, analyticsEnd],
    queryFn: async () => {
      const qs = new URLSearchParams({ groupBy });
      if (analyticsStart) qs.set("startDate", analyticsStart);
      if (analyticsEnd) qs.set("endDate", analyticsEnd);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reports/labor-analytics?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load labor analytics");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const handleExportPayrollCsv = async () => {
    if (!restaurantId || !accessToken) return;
    try {
      const qs = new URLSearchParams();
      if (analyticsStart) qs.set("startDate", analyticsStart);
      if (analyticsEnd) qs.set("endDate", analyticsEnd);
      const res = await fetch(
        `/api/restaurants/${restaurantId}/reports/payroll.csv?${qs.toString()}`,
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
      a.download = "payroll.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast({ title: "Payroll export failed", variant: "destructive" });
    }
  };

  const invalidateAttendance = () => {
    queryClient.invalidateQueries({
      queryKey: ["/api/restaurants", restaurantId, "attendance"],
    });
  };

  const pinActionMutation = useMutation({
    mutationFn: async (action: "clock_in" | "break_start" | "break_end" | "clock_out") => {
      const res = await fetch(`/api/restaurants/${restaurantId}/time-clock/pin`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ pin: pin.trim(), action }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Clock action failed");
      }
      return res.json();
    },
    onSuccess: (data) => {
      setPin("");
      invalidateAttendance();
      toast({ title: data.staffName || "Staff", description: data.message });
    },
    onError: (err: Error) => {
      toast({ title: "Time clock error", description: err.message, variant: "destructive" });
    },
  });

  const createShiftMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/shifts`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          userId: shiftForm.userId,
          station: shiftForm.station,
          startsAt: new Date(shiftForm.startsAt).toISOString(),
          endsAt: new Date(shiftForm.endsAt).toISOString(),
          hourlyRate: shiftForm.hourlyRate,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to create shift");
      }
      return res.json();
    },
    onSuccess: () => {
      setShiftForm((f) => ({ ...f, startsAt: "", endsAt: "" }));
      invalidateAttendance();
      toast({ title: "Shift scheduled" });
    },
    onError: (err: Error) => toast({ title: "Error", description: err.message, variant: "destructive" }),
  });

  const correctClockMutation = useMutation({
    mutationFn: async () => {
      if (!editingClock) return;
      const res = await fetch(`/api/restaurants/${restaurantId}/time-clock/${editingClock.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          breakMinutes: Number(correctionForm.breakMinutes) || 0,
          hourlyRate: correctionForm.hourlyRate,
          reason: correctionForm.reason.trim(),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to save correction");
      }
      return res.json();
    },
    onSuccess: () => {
      setEditingClock(null);
      setCorrectionForm({ breakMinutes: "0", hourlyRate: "0.00", reason: "" });
      invalidateAttendance();
      toast({ title: "Time-clock correction recorded" });
    },
    onError: (err: Error) => toast({ title: "Error", description: err.message, variant: "destructive" }),
  });

  const overview = attendance?.overview;

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Team & Guests" }, { label: "Scheduling" }]}
        title="Staff Scheduling & Attendance"
        description="Manage shift rosters, PIN time clock, missed clock-outs, overtime alerts, and audited corrections."
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="card-attendance-overview">
        <Card>
          <CardHeader className="pb-2">
            <p className="text-xs text-muted-foreground">Active Clock-Ins</p>
            <CardTitle className="text-xl tabular-nums">{overview?.activeCount ?? 0}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <p className="text-xs text-muted-foreground">On Break</p>
            <CardTitle className="text-xl tabular-nums">{overview?.onBreakCount ?? 0}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <p className="text-xs text-muted-foreground">Missed Clock-Outs</p>
            <CardTitle className="text-xl tabular-nums text-destructive">
              {overview?.missedClockOutCount ?? 0}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <p className="text-xs text-muted-foreground">Overtime Alerts</p>
            <CardTitle className="text-xl tabular-nums text-status-warning">
              {overview?.overtimeAlertCount ?? 0}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* PIN Kiosk & Shift Form */}
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-primary" />
                PIN Time-Clock Kiosk
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div>
                <Label className="text-xs">Staff PIN (4–6 digits)</Label>
                <Input
                  type="password"
                  maxLength={6}
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Enter PIN"
                  data-testid="input-timeclock-pin"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={pin.trim().length < 4 || pinActionMutation.isPending}
                  onClick={() => pinActionMutation.mutate("clock_in")}
                  data-testid="button-pin-clock-in"
                >
                  Clock In
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={pin.trim().length < 4 || pinActionMutation.isPending}
                  onClick={() => pinActionMutation.mutate("clock_out")}
                  data-testid="button-pin-clock-out"
                >
                  Clock Out
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pin.trim().length < 4 || pinActionMutation.isPending}
                  onClick={() => pinActionMutation.mutate("break_start")}
                >
                  Start Break
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pin.trim().length < 4 || pinActionMutation.isPending}
                  onClick={() => pinActionMutation.mutate("break_end")}
                >
                  End Break
                </Button>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Calendar className="h-4 w-4 text-primary" />
                Schedule Shift
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2.5">
              <div>
                <Label className="text-xs">Staff Member</Label>
                <Select
                  value={shiftForm.userId}
                  onValueChange={(v) => setShiftForm((f) => ({ ...f, userId: v }))}
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder="Select staff" />
                  </SelectTrigger>
                  <SelectContent>
                    {staffList
                      .filter((s) => s.isActive)
                      .map((s) => (
                        <SelectItem key={s.userId} value={s.userId}>
                          {[s.firstName, s.lastName].filter(Boolean).join(" ") || s.email} ({s.roleName})
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label className="text-xs">Station</Label>
                  <Input
                    value={shiftForm.station}
                    onChange={(e) => setShiftForm((f) => ({ ...f, station: e.target.value }))}
                    className="h-8 text-xs"
                  />
                </div>
                <div>
                  <Label className="text-xs">Hourly Rate</Label>
                  <Input
                    value={shiftForm.hourlyRate}
                    onChange={(e) => setShiftForm((f) => ({ ...f, hourlyRate: e.target.value }))}
                    className="h-8 text-xs"
                  />
                </div>
              </div>
              <div>
                <Label className="text-xs">Starts At</Label>
                <Input
                  type="datetime-local"
                  value={shiftForm.startsAt}
                  onChange={(e) => setShiftForm((f) => ({ ...f, startsAt: e.target.value }))}
                  className="h-8 text-xs"
                />
              </div>
              <div>
                <Label className="text-xs">Ends At</Label>
                <Input
                  type="datetime-local"
                  value={shiftForm.endsAt}
                  onChange={(e) => setShiftForm((f) => ({ ...f, endsAt: e.target.value }))}
                  className="h-8 text-xs"
                />
              </div>
              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={
                  !shiftForm.userId ||
                  !shiftForm.startsAt ||
                  !shiftForm.endsAt ||
                  createShiftMutation.isPending
                }
                onClick={() => createShiftMutation.mutate()}
                data-testid="button-create-shift"
              >
                Create Shift
              </Button>
            </CardContent>
          </Card>
        </div>

        {/* Shift Roster & Time Clocks */}
        <div className="lg:col-span-2 space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Scheduled Shifts</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {(attendance?.shifts || []).length === 0 ? (
                <p className="text-xs text-muted-foreground">No shifts scheduled in this window.</p>
              ) : (
                (attendance?.shifts || []).map((s) => (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5 text-xs"
                  >
                    <div>
                      <p className="font-semibold">
                        {[s.firstName, s.lastName].filter(Boolean).join(" ") || s.email || "Staff"}
                        {s.station && ` · ${s.station}`}
                      </p>
                      <p className="text-muted-foreground">
                        {new Date(s.startsAt).toLocaleString()} – {new Date(s.endsAt).toLocaleTimeString()}
                      </p>
                    </div>
                    <StatusBadge tone={s.status === "completed" ? "success" : "info"}>
                      {s.status}
                    </StatusBadge>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Clock className="h-4 w-4 text-primary" />
                Time-Clock Records & Audited Corrections
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {(attendance?.timeClocks || []).length === 0 ? (
                <p className="text-xs text-muted-foreground">No time-clock records in this window.</p>
              ) : (
                (attendance?.timeClocks || []).map((c) => (
                  <div
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5 text-xs"
                  >
                    <div>
                      <p className="font-semibold">
                        {[c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Staff"}
                      </p>
                      <p className="text-muted-foreground">
                        In: {new Date(c.clockInAt).toLocaleString()}
                        {c.clockOutAt && ` · Out: ${new Date(c.clockOutAt).toLocaleTimeString()}`}
                        {` · Worked: ${c.workedMinutes}m · Labor: ${c.laborCost}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge
                        tone={
                          c.status === "clocked_out"
                            ? "success"
                            : c.status === "on_break"
                              ? "warning"
                              : "info"
                        }
                      >
                        {c.status}
                      </StatusBadge>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => {
                          setEditingClock(c);
                          setCorrectionForm({
                            breakMinutes: String(c.breakMinutes || 0),
                            hourlyRate: c.hourlyRate || "0.00",
                            reason: "",
                          });
                        }}
                        data-testid={`button-correct-clock-${c.id}`}
                      >
                        Correct
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          {(overview?.missedClockOutCount || 0) > 0 && (
            <Card className="border-destructive/40">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-1.5 text-destructive">
                  <AlertTriangle className="h-4 w-4" />
                  Missed Clock-Out Alerts
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs space-y-1">
                {overview!.missedClockOuts.map((m) => (
                  <p key={m.clockId}>
                    {m.staffName} — open for {m.openHours}h
                  </p>
                ))}
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <Dialog open={!!editingClock} onOpenChange={(open) => !open && setEditingClock(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Audited Time-Clock Correction</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label className="text-xs">Break Minutes</Label>
                <Input
                  type="number"
                  min={0}
                  value={correctionForm.breakMinutes}
                  onChange={(e) =>
                    setCorrectionForm((f) => ({ ...f, breakMinutes: e.target.value }))
                  }
                />
              </div>
              <div>
                <Label className="text-xs">Hourly Rate</Label>
                <Input
                  value={correctionForm.hourlyRate}
                  onChange={(e) =>
                    setCorrectionForm((f) => ({ ...f, hourlyRate: e.target.value }))
                  }
                />
              </div>
            </div>
            <div>
              <Label className="text-xs">Audit Reason *</Label>
              <Input
                value={correctionForm.reason}
                onChange={(e) => setCorrectionForm((f) => ({ ...f, reason: e.target.value }))}
                placeholder="Reason for time-clock adjustment"
                data-testid="input-clock-correction-reason"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              disabled={!correctionForm.reason.trim() || correctClockMutation.isPending}
              onClick={() => correctClockMutation.mutate()}
              data-testid="button-save-clock-correction"
            >
              Save Audited Correction
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Labor Analytics & Payroll Export */}
      <Card data-testid="card-labor-analytics">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">Labor Analytics & Payroll Export</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="date"
                value={analyticsStart}
                onChange={(e) => setAnalyticsStart(e.target.value)}
                className="h-8 text-xs w-36"
              />
              <Input
                type="date"
                value={analyticsEnd}
                onChange={(e) => setAnalyticsEnd(e.target.value)}
                className="h-8 text-xs w-36"
              />
              <Button
                type="button"
                size="sm"
                variant={groupBy === "day" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setGroupBy("day")}
              >
                Daily
              </Button>
              <Button
                type="button"
                size="sm"
                variant={groupBy === "week" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setGroupBy("week")}
              >
                Weekly
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={handleExportPayrollCsv}
                data-testid="button-export-payroll-csv"
              >
                Export Payroll CSV
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          {laborData?.summary && (
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="rounded-lg border p-3">
                <p className="text-muted-foreground">Scheduled vs Actual</p>
                <p className="text-sm font-bold tabular-nums">
                  {laborData.summary.totalScheduledHours}h / {laborData.summary.totalActualHours}h
                </p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-muted-foreground">Overtime Hours</p>
                <p className="text-sm font-bold tabular-nums">{laborData.summary.totalOvertimeHours}h</p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-muted-foreground">Total Labor Cost</p>
                <p className="text-sm font-bold tabular-nums">
                  {laborData.restaurant.currency} {laborData.summary.totalLaborCost}
                </p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-muted-foreground">Labor % of Net Sales</p>
                <p className="text-sm font-bold tabular-nums">
                  {laborData.summary.overallLaborCostPercent}%
                </p>
              </div>
            </div>
          )}

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-1.5">
              <p className="font-semibold text-muted-foreground uppercase">Staff Breakdown</p>
              {(laborData?.staffBreakdown || []).length === 0 ? (
                <p className="text-muted-foreground">No staff labor data in period.</p>
              ) : (
                laborData!.staffBreakdown.map((s) => (
                  <div key={s.userId} className="flex justify-between border-b pb-1">
                    <span>
                      {s.staffName} ({s.actualWorkedHours}h · OT {s.overtimeHours}h · Brk {s.breakMinutes}m)
                    </span>
                    <span className="font-semibold tabular-nums">{s.laborCost}</span>
                  </div>
                ))
              )}
            </div>
            <div className="space-y-1.5">
              <p className="font-semibold text-muted-foreground uppercase">
                {groupBy === "week" ? "Weekly" : "Daily"} Labor % of Sales
              </p>
              {(laborData?.periodBreakdown || []).length === 0 ? (
                <p className="text-muted-foreground">No period data available.</p>
              ) : (
                laborData!.periodBreakdown.map((p) => (
                  <div key={p.periodKey} className="flex justify-between border-b pb-1">
                    <span>
                      {p.periodKey} ({p.workedHours}h)
                    </span>
                    <span className="font-semibold tabular-nums">
                      {p.laborCost} / {p.netSales} ({p.laborCostPercent}%)
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
