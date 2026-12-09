import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/status-badge";
import { useToast } from "@/hooks/use-toast";
import { Calendar, Clock, Users, Loader2 } from "lucide-react";

export function GuestReservationBooking({ tenantSlug }: { tenantSlug: string }) {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [partySize, setPartySize] = useState("2");
  const [reservedFor, setReservedFor] = useState("");
  const [notes, setNotes] = useState("");

  const { data: infoData, isLoading } = useQuery<{
    restaurant: { id: string; name: string; slug: string; address?: string | null };
  }>({
    queryKey: ["/api/public/reservations", tenantSlug, "info"],
    queryFn: async () => {
      const res = await fetch(`/api/public/reservations/${encodeURIComponent(tenantSlug)}/info`);
      if (!res.ok) throw new Error("Restaurant not found");
      return res.json();
    },
  });

  const bookMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/public/reservations/${encodeURIComponent(tenantSlug)}/book`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerName: customerName.trim(),
          customerPhone: customerPhone.trim() || undefined,
          customerEmail: customerEmail.trim() || undefined,
          partySize: Number(partySize) || 2,
          reservedFor: new Date(reservedFor).toISOString(),
          notes: notes.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to book reservation");
      }
      return res.json();
    },
    onSuccess: (data) => {
      toast({ title: "Reservation requested!" });
      setLocation(`/reserve/status/${data.reservation.id}`);
    },
    onError: (err: Error) => {
      toast({ title: "Booking failed", description: err.message, variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <div className="max-w-md mx-auto p-8 text-center">
        <Loader2 className="h-6 w-6 animate-spin mx-auto" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-muted/25 p-4 sm:p-8">
      <Card className="max-w-md mx-auto">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Calendar className="h-5 w-5 text-primary" />
            Reserve a Table{infoData?.restaurant?.name ? ` · ${infoData.restaurant.name}` : ""}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <Label className="text-xs">Name *</Label>
            <Input
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              placeholder="Your full name"
              data-testid="input-guest-reserve-name"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label className="text-xs">Phone</Label>
              <Input
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                placeholder="Phone"
              />
            </div>
            <div>
              <Label className="text-xs">Email</Label>
              <Input
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
                placeholder="Email"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label className="text-xs">Party Size *</Label>
              <Input
                type="number"
                min={1}
                max={20}
                value={partySize}
                onChange={(e) => setPartySize(e.target.value)}
              />
            </div>
            <div>
              <Label className="text-xs">Date & Time *</Label>
              <Input
                type="datetime-local"
                value={reservedFor}
                onChange={(e) => setReservedFor(e.target.value)}
                data-testid="input-guest-reserve-time"
              />
            </div>
          </div>
          <div>
            <Label className="text-xs">Notes</Label>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Dietary or seating requests"
            />
          </div>
          <Button
            type="button"
            className="w-full"
            disabled={!customerName.trim() || !reservedFor || bookMutation.isPending}
            onClick={() => bookMutation.mutate()}
            data-testid="button-guest-reserve-submit"
          >
            {bookMutation.isPending ? "Submitting..." : "Request Reservation"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export function GuestReservationStatus({ reservationId }: { reservationId: string }) {
  const { toast } = useToast();

  const { data, refetch, isLoading } = useQuery<{
    reservation: {
      id: string;
      restaurantName: string;
      customerName: string;
      partySize: number;
      reservedFor: string;
      status: string;
      tableNumber: string | null;
      notes: string | null;
    };
  }>({
    queryKey: ["/api/public/reservations", reservationId, "status"],
    queryFn: async () => {
      const res = await fetch(`/api/public/reservations/${reservationId}/status`);
      if (!res.ok) throw new Error("Reservation not found");
      return res.json();
    },
    refetchInterval: 10000,
  });

  const cancelMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/public/reservations/${reservationId}/cancel`, {
        method: "POST",
      });
      if (!res.ok) throw new Error("Failed to cancel reservation");
      return res.json();
    },
    onSuccess: () => {
      refetch();
      toast({ title: "Reservation cancelled" });
    },
  });

  if (isLoading || !data?.reservation) {
    return (
      <div className="max-w-md mx-auto p-8 text-center text-sm text-muted-foreground">
        {isLoading ? "Loading reservation..." : "Reservation not found."}
      </div>
    );
  }

  const r = data.reservation;

  return (
    <div className="min-h-screen bg-muted/25 p-4 sm:p-8">
      <Card className="max-w-md mx-auto">
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg">{r.restaurantName}</CardTitle>
            <StatusBadge
              tone={
                r.status === "confirmed" || r.status === "seated"
                  ? "success"
                  : r.status === "cancelled"
                    ? "danger"
                    : "warning"
              }
              data-testid="badge-guest-reservation-status"
            >
              {r.status}
            </StatusBadge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="font-medium">{r.customerName}</p>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <Users className="h-3.5 w-3.5" /> Party of {r.partySize}
            </span>
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5" /> {new Date(r.reservedFor).toLocaleString()}
            </span>
          </div>
          {r.tableNumber && <p className="text-xs">Assigned Table: {r.tableNumber}</p>}
          {["pending", "confirmed"].includes(r.status) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full text-destructive"
              onClick={() => cancelMutation.mutate()}
              disabled={cancelMutation.isPending}
              data-testid="button-guest-cancel-reservation"
            >
              Cancel Reservation
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
