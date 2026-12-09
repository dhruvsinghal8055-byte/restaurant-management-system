import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/ui/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
  Users,
  Megaphone,
  Plus,
  Send,
  History,
  Loader2,
  Mail,
  MessageCircle,
  Eye,
} from "lucide-react";

interface SegmentRow {
  id: string;
  name: string;
  description: string | null;
  rules: {
    minVisits?: number;
    minLifetimeSpend?: number;
    loyaltyTier?: string;
    minInactiveDays?: number;
  };
  createdAt: string;
}

interface CampaignRow {
  id: string;
  segmentId: string | null;
  name: string;
  channel: "email" | "whatsapp";
  status: "draft" | "scheduled" | "completed";
  subject: string | null;
  messageBody: string;
  scheduledAt: string | null;
  completedAt: string | null;
  recipientCount: number;
  sentCount: number;
  skippedOptOutCount: number;
  createdAt: string;
}

interface DeliveryRow {
  id: string;
  customerId: string;
  customerName: string;
  channel: string;
  recipientAddress: string | null;
  status: string;
  providerName: string | null;
  providerMessageId: string | null;
  createdAt: string;
}

interface EngagementPanelProps {
  restaurantId?: string;
  accessToken?: string | null;
  canCreate: boolean;
  canUpdate: boolean;
}

export function EngagementPanel({
  restaurantId,
  accessToken,
  canCreate,
  canUpdate,
}: EngagementPanelProps) {
  const { toast } = useToast();

  // Segment modal state
  const [segmentOpen, setSegmentOpen] = useState(false);
  const [segName, setSegName] = useState("");
  const [segDesc, setSegDesc] = useState("");
  const [segMinVisits, setSegMinVisits] = useState("");
  const [segMinSpend, setSegMinSpend] = useState("");
  const [segTier, setSegTier] = useState("");
  const [previewSegmentId, setPreviewSegmentId] = useState<string | null>(null);

  // Campaign modal state
  const [campaignOpen, setCampaignOpen] = useState(false);
  const [campName, setCampName] = useState("");
  const [campChannel, setCampChannel] = useState<"email" | "whatsapp">("email");
  const [campSegmentId, setCampSegmentId] = useState<string>("__all__");
  const [campStatus, setCampStatus] = useState<"draft" | "scheduled">("draft");
  const [campScheduledAt, setCampScheduledAt] = useState("");
  const [campSubject, setCampSubject] = useState("");
  const [campBody, setCampBody] = useState("");
  const [deliveriesCampaignId, setDeliveriesCampaignId] = useState<string | null>(null);

  const { data: segmentsData, isLoading: loadingSegments } = useQuery<{ segments: SegmentRow[] }>({
    queryKey: ["/api/restaurants", restaurantId, "segments"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/segments`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { segments: [] };
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: campaignsData, isLoading: loadingCampaigns } = useQuery<{ campaigns: CampaignRow[] }>({
    queryKey: ["/api/restaurants", restaurantId, "campaigns"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/campaigns`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { campaigns: [] };
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: previewData, isLoading: loadingPreview } = useQuery<{
    totalMatched: number;
    eligibleCount: number;
    optedOutCount: number;
    customers: Array<{ id: string; name: string; visitCount: number; lifetimeSpend: number }>;
  }>({
    queryKey: ["/api/restaurants", restaurantId, "segments", previewSegmentId, "preview"],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/segments/${previewSegmentId}/preview`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to preview segment");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken && !!previewSegmentId,
  });

  const { data: deliveriesData, isLoading: loadingDeliveries } = useQuery<{
    deliveries: DeliveryRow[];
  }>({
    queryKey: ["/api/restaurants", restaurantId, "campaigns", deliveriesCampaignId, "deliveries"],
    queryFn: async () => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/campaigns/${deliveriesCampaignId}/deliveries`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to load deliveries");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken && !!deliveriesCampaignId,
  });

  const createSegmentMutation = useMutation({
    mutationFn: async () => {
      const rules: Record<string, unknown> = {};
      if (segMinVisits.trim()) rules.minVisits = Number(segMinVisits);
      if (segMinSpend.trim()) rules.minLifetimeSpend = Number(segMinSpend);
      if (segTier.trim()) rules.loyaltyTier = segTier.trim();

      const res = await fetch(`/api/restaurants/${restaurantId}/segments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          name: segName.trim(),
          description: segDesc.trim() || null,
          rules,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Failed to create segment");
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "segments"] });
      setSegmentOpen(false);
      setSegName("");
      setSegDesc("");
      setSegMinVisits("");
      setSegMinSpend("");
      setSegTier("");
      toast({ title: "Customer segment created" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const createCampaignMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/campaigns`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({
          name: campName.trim(),
          channel: campChannel,
          segmentId: campSegmentId === "__all__" ? null : campSegmentId,
          status: campStatus,
          scheduledAt: campStatus === "scheduled" && campScheduledAt ? campScheduledAt : null,
          subject: campChannel === "email" ? campSubject.trim() || null : null,
          messageBody: campBody.trim(),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Failed to create campaign");
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "campaigns"] });
      setCampaignOpen(false);
      setCampName("");
      setCampSubject("");
      setCampBody("");
      setCampScheduledAt("");
      toast({ title: "Campaign saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const dispatchCampaignMutation = useMutation({
    mutationFn: async (campaignId: string) => {
      const res = await fetch(
        `/api/restaurants/${restaurantId}/campaigns/${campaignId}/dispatch`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          credentials: "include",
        }
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Failed to dispatch campaign");
      return body;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "campaigns"] });
      toast({
        title: "Campaign simulated (Dry-Run)",
        description: `Sent: ${data.summary?.sentCount ?? 0}, Opted-out/Skipped: ${data.summary?.skippedOptOutCount ?? 0}`,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Dispatch failed", description: err.message, variant: "destructive" });
    },
  });

  const segments = segmentsData?.segments ?? [];
  const campaigns = campaignsData?.campaigns ?? [];

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Customer Segments */}
      <Card data-testid="crm-segments-card">
        <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            Customer Segments ({segments.length})
          </CardTitle>
          {canCreate && (
            <Button size="sm" onClick={() => setSegmentOpen(true)} data-testid="button-create-segment">
              <Plus className="h-3.5 w-3.5 mr-1" />
              New Segment
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {loadingSegments ? (
            <p className="text-xs text-muted-foreground">Loading segments...</p>
          ) : segments.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">
              No segments yet. Create a segment to target repeat visitors or high-spend guests.
            </p>
          ) : (
            <div className="space-y-2.5">
              {segments.map((seg) => (
                <div
                  key={seg.id}
                  className="flex items-center justify-between gap-2 rounded-lg border p-3"
                  data-testid={`segment-row-${seg.id}`}
                >
                  <div className="min-w-0">
                    <p className="font-medium text-sm truncate">{seg.name}</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {seg.description || JSON.stringify(seg.rules)}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setPreviewSegmentId(seg.id)}
                    data-testid={`button-preview-segment-${seg.id}`}
                  >
                    <Eye className="h-3.5 w-3.5 mr-1" />
                    Preview
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Campaigns */}
      <Card data-testid="crm-campaigns-card">
        <CardHeader className="pb-3 flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base flex items-center gap-2">
            <Megaphone className="h-4 w-4 text-primary" />
            Campaigns ({campaigns.length})
          </CardTitle>
          {canCreate && (
            <Button size="sm" onClick={() => setCampaignOpen(true)} data-testid="button-create-campaign">
              <Plus className="h-3.5 w-3.5 mr-1" />
              New Campaign
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {loadingCampaigns ? (
            <p className="text-xs text-muted-foreground">Loading campaigns...</p>
          ) : campaigns.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">
              No campaigns yet. Draft an email or WhatsApp campaign (dry-run provider).
            </p>
          ) : (
            <div className="space-y-2.5">
              {campaigns.map((camp) => (
                <div
                  key={camp.id}
                  className="rounded-lg border p-3 space-y-2"
                  data-testid={`campaign-row-${camp.id}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {camp.channel === "whatsapp" ? (
                        <MessageCircle className="h-4 w-4 text-emerald-600 shrink-0" />
                      ) : (
                        <Mail className="h-4 w-4 text-blue-600 shrink-0" />
                      )}
                      <p className="font-medium text-sm truncate">{camp.name}</p>
                    </div>
                    <StatusBadge
                      tone={
                        camp.status === "completed"
                          ? "success"
                          : camp.status === "scheduled"
                            ? "info"
                            : "neutral"
                      }
                      className="capitalize"
                    >
                      {camp.status}
                    </StatusBadge>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {camp.status === "completed"
                        ? `Recipients: ${camp.recipientCount} · Sent: ${camp.sentCount} · Skipped: ${camp.skippedOptOutCount}`
                        : camp.scheduledAt
                          ? `Scheduled: ${new Date(camp.scheduledAt).toLocaleString()}`
                          : "Draft"}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {camp.status !== "completed" && canUpdate && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() => dispatchCampaignMutation.mutate(camp.id)}
                          disabled={dispatchCampaignMutation.isPending}
                          data-testid={`button-dispatch-campaign-${camp.id}`}
                        >
                          <Send className="h-3 w-3 mr-1" />
                          Dry-Run Send
                        </Button>
                      )}
                      {camp.status === "completed" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 text-xs"
                          onClick={() => setDeliveriesCampaignId(camp.id)}
                          data-testid={`button-deliveries-campaign-${camp.id}`}
                        >
                          <History className="h-3 w-3 mr-1" />
                          Deliveries
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Create Segment Dialog */}
      <Dialog open={segmentOpen} onOpenChange={setSegmentOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New Customer Segment</DialogTitle>
            <DialogDescription>
              Filter customers using completed-order visit and spend metrics.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Segment name (e.g., VIP Regulars)"
              value={segName}
              onChange={(e) => setSegName(e.target.value)}
              data-testid="input-segment-name"
            />
            <Input
              placeholder="Description (optional)"
              value={segDesc}
              onChange={(e) => setSegDesc(e.target.value)}
            />
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="number"
                min="0"
                placeholder="Min completed visits"
                value={segMinVisits}
                onChange={(e) => setSegMinVisits(e.target.value)}
                data-testid="input-segment-min-visits"
              />
              <Input
                type="number"
                min="0"
                step="0.01"
                placeholder="Min lifetime spend"
                value={segMinSpend}
                onChange={(e) => setSegMinSpend(e.target.value)}
                data-testid="input-segment-min-spend"
              />
            </div>
            <Input
              placeholder="Loyalty tier (optional, e.g., Gold)"
              value={segTier}
              onChange={(e) => setSegTier(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSegmentOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => createSegmentMutation.mutate()}
              disabled={!segName.trim() || createSegmentMutation.isPending}
              data-testid="button-save-segment"
            >
              {createSegmentMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
              Create Segment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Segment Preview Dialog */}
      <Dialog open={!!previewSegmentId} onOpenChange={(o) => !o && setPreviewSegmentId(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Segment Audience Preview</DialogTitle>
            <DialogDescription>
              Opted-out customers are automatically excluded from campaign sends.
            </DialogDescription>
          </DialogHeader>
          {loadingPreview ? (
            <div className="py-6 flex justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
            </div>
          ) : previewData ? (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded border p-2">
                  <p className="text-xs text-muted-foreground">Matched</p>
                  <p className="text-lg font-bold">{previewData.totalMatched}</p>
                </div>
                <div className="rounded border p-2">
                  <p className="text-xs text-muted-foreground">Opted-In</p>
                  <p className="text-lg font-bold text-emerald-600">{previewData.eligibleCount}</p>
                </div>
                <div className="rounded border p-2">
                  <p className="text-xs text-muted-foreground">Opted-Out</p>
                  <p className="text-lg font-bold text-amber-600">{previewData.optedOutCount}</p>
                </div>
              </div>
              <div className="max-h-48 overflow-y-auto space-y-1.5">
                {previewData.customers.map((c) => (
                  <div key={c.id} className="flex justify-between rounded border px-2.5 py-1.5 text-xs">
                    <span className="font-medium">{c.name}</span>
                    <span className="text-muted-foreground">{c.visitCount} visits</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Create Campaign Dialog */}
      <Dialog open={campaignOpen} onOpenChange={setCampaignOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New Campaign</DialogTitle>
            <DialogDescription>
              Uses dry-run provider interfaces; no external messages are sent without live credentials.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Campaign name *"
              value={campName}
              onChange={(e) => setCampName(e.target.value)}
              data-testid="input-campaign-name"
            />
            <div className="grid grid-cols-2 gap-2">
              <Select value={campChannel} onValueChange={(v: "email" | "whatsapp") => setCampChannel(v)}>
                <SelectTrigger data-testid="select-campaign-channel">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="email">Email</SelectItem>
                  <SelectItem value="whatsapp">WhatsApp</SelectItem>
                </SelectContent>
              </Select>
              <Select value={campStatus} onValueChange={(v: "draft" | "scheduled") => setCampStatus(v)}>
                <SelectTrigger data-testid="select-campaign-status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="draft">Draft</SelectItem>
                  <SelectItem value="scheduled">Scheduled</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Select value={campSegmentId} onValueChange={setCampSegmentId}>
              <SelectTrigger data-testid="select-campaign-segment">
                <SelectValue placeholder="Target audience" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">All Opted-In Customers</SelectItem>
                {segments.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {campStatus === "scheduled" && (
              <Input
                type="datetime-local"
                value={campScheduledAt}
                onChange={(e) => setCampScheduledAt(e.target.value)}
                data-testid="input-campaign-scheduled-at"
              />
            )}
            {campChannel === "email" && (
              <Input
                placeholder="Email subject"
                value={campSubject}
                onChange={(e) => setCampSubject(e.target.value)}
                data-testid="input-campaign-subject"
              />
            )}
            <Input
              placeholder="Message body *"
              value={campBody}
              onChange={(e) => setCampBody(e.target.value)}
              data-testid="input-campaign-body"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCampaignOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => createCampaignMutation.mutate()}
              disabled={!campName.trim() || !campBody.trim() || createCampaignMutation.isPending}
              data-testid="button-save-campaign"
            >
              {createCampaignMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
              Save Campaign
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Campaign Deliveries Dialog */}
      <Dialog
        open={!!deliveriesCampaignId}
        onOpenChange={(o) => !o && setDeliveriesCampaignId(null)}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Campaign Delivery History</DialogTitle>
            <DialogDescription>
              Simulated dry-run delivery log showing sent and opted-out/skipped recipients.
            </DialogDescription>
          </DialogHeader>
          {loadingDeliveries ? (
            <div className="py-6 flex justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
            </div>
          ) : (
            <div className="max-h-64 overflow-y-auto space-y-2">
              {(deliveriesData?.deliveries ?? []).map((d) => (
                <div
                  key={d.id}
                  className="flex items-center justify-between rounded border px-3 py-2 text-xs"
                >
                  <div>
                    <p className="font-medium">{d.customerName}</p>
                    <p className="text-muted-foreground">{d.recipientAddress || "No address / opted out"}</p>
                  </div>
                  <Badge variant={d.status === "sent" ? "default" : "secondary"}>
                    {d.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
