import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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

interface OrgSummary {
  id: string;
  name: string;
  slug: string;
  ownerUserId?: string;
}

interface RollupLocationItem {
  rank?: number;
  restaurantId: string;
  restaurantName: string;
  slug: string;
  locationCode: string | null;
  currency: string;
  ordersCount: number;
  cancelledCount: number;
  grossSales: string;
  netSales: string;
  averageOrderValue: string;
  cogs: string;
  grossMargin: string;
  grossMarginPercent: string;
  workedHours: string;
  laborCost: string;
  laborCostPercent: string;
}

interface RollupResponse {
  organization: OrgSummary;
  multiCurrency?: boolean;
  sortBy?: string;
  availableLocationFilters?: Array<{
    id: string;
    name: string;
    locationCode: string | null;
    currency: string | null;
  }>;
  locations: RollupLocationItem[];
  totalsByCurrency: Array<{
    currency: string;
    locationCount: number;
    ordersCount: number;
    grossSales: string;
    netSales: string;
    cogs: string;
    grossMargin: string;
    grossMarginPercent: string;
    workedHours: string;
    laborCost: string;
    laborCostPercent: string;
  }>;
  rankingsByCurrency?: Array<{
    currency: string;
    topSalesLocation: RollupLocationItem | null;
    topMarginLocation: RollupLocationItem | null;
    lowestLaborPercentLocation: RollupLocationItem | null;
  }>;
}

interface OrgMember {
  id: string;
  organizationId: string;
  userId: string;
  role: "owner" | "admin" | "viewer";
  email: string;
  firstName: string | null;
  lastName: string | null;
  isPrimaryOwner: boolean;
}

interface OrgLocationsResponse {
  locations: Array<{
    id: string;
    restaurantId: string;
    name: string;
    slug: string;
    currency: string | null;
    locationCode: string | null;
  }>;
  availableRestaurants: Array<{
    id: string;
    name: string;
    slug: string;
    currency: string | null;
  }>;
}

interface OrgSettingsResponse {
  organization: OrgSummary;
  actorRole: "owner" | "admin" | "viewer";
  linkedLocationsCount: number;
  branding: {
    logoUrl: string | null;
    primaryColor: string | null;
    supportEmail: string | null;
    supportPhone: string | null;
    timezone: string | null;
    brandTagline: string | null;
  };
}

export default function OrganizationDashboard() {
  const { accessToken } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [selectedOrgId, setSelectedOrgId] = useState<string>("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [locationFilter, setLocationFilter] = useState("all");
  const [sortBy, setSortBy] = useState<"netSales" | "ordersCount" | "grossMargin" | "laborCostPercent">("netSales");

  // Create organization dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newOrgName, setNewOrgName] = useState("");
  const [newOrgSlug, setNewOrgSlug] = useState("");

  // Invite member form
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"owner" | "admin" | "viewer">("viewer");

  // Link location form
  const [linkRestaurantId, setLinkRestaurantId] = useState("");
  const [linkLocationCode, setLinkLocationCode] = useState("");

  // Settings/branding form
  const [orgName, setOrgName] = useState("");
  const [orgSlug, setOrgSlug] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [primaryColor, setPrimaryColor] = useState("");
  const [supportEmail, setSupportEmail] = useState("");
  const [supportPhone, setSupportPhone] = useState("");
  const [timezone, setTimezone] = useState("");
  const [brandTagline, setBrandTagline] = useState("");

  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  const { data: orgsData } = useQuery<{ organizations: OrgSummary[] }>({
    queryKey: ["/api/organizations"],
    queryFn: async () => {
      const res = await fetch("/api/organizations", {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return { organizations: [] };
      return res.json();
    },
    enabled: !!accessToken,
  });

  const activeOrgId = selectedOrgId || orgsData?.organizations?.[0]?.id || "";

  const { data: rollup } = useQuery<RollupResponse>({
    queryKey: ["/api/organizations", activeOrgId, "rollup", startDate, endDate, locationFilter, sortBy],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (startDate) qs.set("startDate", startDate);
      if (endDate) qs.set("endDate", endDate);
      if (locationFilter && locationFilter !== "all") qs.set("restaurantId", locationFilter);
      if (sortBy) qs.set("sortBy", sortBy);
      const res = await fetch(`/api/organizations/${activeOrgId}/rollup?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load rollup");
      return res.json();
    },
    enabled: !!accessToken && !!activeOrgId,
  });

  const handleExportCsv = async () => {
    if (!activeOrgId || !accessToken) return;
    try {
      const qs = new URLSearchParams();
      if (startDate) qs.set("startDate", startDate);
      if (endDate) qs.set("endDate", endDate);
      if (locationFilter && locationFilter !== "all") qs.set("restaurantId", locationFilter);
      if (sortBy) qs.set("sortBy", sortBy);
      const res = await fetch(
        `/api/organizations/${activeOrgId}/analytics/export.csv?${qs.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "include",
        }
      );
      if (!res.ok) throw new Error("Failed to export CSV");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `enterprise-analytics-${activeOrgId.slice(0, 8)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      toast({
        title: "Export failed",
        description: err?.message || "Unable to export analytics CSV",
        variant: "destructive",
      });
    }
  };

  const { data: membersData } = useQuery<{
    actorRole: "owner" | "admin" | "viewer";
    members: OrgMember[];
  }>({
    queryKey: ["/api/organizations", activeOrgId, "members"],
    queryFn: async () => {
      const res = await fetch(`/api/organizations/${activeOrgId}/members`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load members");
      return res.json();
    },
    enabled: !!accessToken && !!activeOrgId,
  });

  const { data: locationsData } = useQuery<OrgLocationsResponse>({
    queryKey: ["/api/organizations", activeOrgId, "locations"],
    queryFn: async () => {
      const res = await fetch(`/api/organizations/${activeOrgId}/locations`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load locations");
      return res.json();
    },
    enabled: !!accessToken && !!activeOrgId,
  });

  const { data: settingsData } = useQuery<OrgSettingsResponse>({
    queryKey: ["/api/organizations", activeOrgId, "settings"],
    queryFn: async () => {
      const res = await fetch(`/api/organizations/${activeOrgId}/settings`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load settings");
      return res.json();
    },
    enabled: !!accessToken && !!activeOrgId,
  });

  useEffect(() => {
    if (!settingsData) return;
    setOrgName(settingsData.organization.name || "");
    setOrgSlug(settingsData.organization.slug || "");
    setLogoUrl(settingsData.branding.logoUrl || "");
    setPrimaryColor(settingsData.branding.primaryColor || "");
    setSupportEmail(settingsData.branding.supportEmail || "");
    setSupportPhone(settingsData.branding.supportPhone || "");
    setTimezone(settingsData.branding.timezone || "");
    setBrandTagline(settingsData.branding.brandTagline || "");
  }, [settingsData]);

  const actorRole = settingsData?.actorRole || membersData?.actorRole || "viewer";
  const canManage = actorRole === "owner" || actorRole === "admin";
  const activeOwnerCount = (membersData?.members || []).filter((m) => m.role === "owner").length;

  const invalidateOrg = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/organizations"] });
  };

  const createOrgMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/organizations", {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ name: newOrgName.trim(), slug: newOrgSlug.trim() }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to create organization");
      return json;
    },
    onSuccess: (data) => {
      toast({ title: "Organization created" });
      setCreateOpen(false);
      setNewOrgName("");
      setNewOrgSlug("");
      setSelectedOrgId(data.organization.id);
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const inviteMemberMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/organizations/${activeOrgId}/members`, {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to invite member");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Member added to organization" });
      setInviteEmail("");
      setInviteRole("viewer");
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const updateMemberRoleMutation = useMutation({
    mutationFn: async ({ memberId, role }: { memberId: string; role: string }) => {
      const res = await fetch(`/api/organizations/${activeOrgId}/members/${memberId}`, {
        method: "PATCH",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({ role }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to update role");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Member role updated" });
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const removeMemberMutation = useMutation({
    mutationFn: async (memberId: string) => {
      const res = await fetch(`/api/organizations/${activeOrgId}/members/${memberId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to remove member");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Member removed" });
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const linkLocationMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/organizations/${activeOrgId}/locations`, {
        method: "POST",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({
          restaurantId: linkRestaurantId,
          locationCode: linkLocationCode.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to link location");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Location linked" });
      setLinkRestaurantId("");
      setLinkLocationCode("");
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const unlinkLocationMutation = useMutation({
    mutationFn: async (restaurantId: string) => {
      const res = await fetch(`/api/organizations/${activeOrgId}/locations/${restaurantId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to unlink location");
      return json;
    },
    onSuccess: () => {
      toast({ title: "Location removed" });
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const saveSettingsMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/organizations/${activeOrgId}/settings`, {
        method: "PATCH",
        headers: authHeaders,
        credentials: "include",
        body: JSON.stringify({
          name: orgName.trim(),
          slug: orgSlug.trim(),
          logoUrl: logoUrl.trim() || null,
          primaryColor: primaryColor.trim() || null,
          supportEmail: supportEmail.trim() || null,
          supportPhone: supportPhone.trim() || null,
          timezone: timezone.trim() || null,
          brandTagline: brandTagline.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to save organization settings");
      return json;
    },
    onSuccess: (data) => {
      toast({
        title: "Settings saved",
        description: `Updated organization and ${data.updatedLocationsCount ?? 0} linked location(s).`,
      });
      invalidateOrg();
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Growth & Enterprise" }, { label: "Organization" }]}
        title="Multi-Location & Organization Admin"
        description="Cross-location performance rollup, member roles, location assignment, and brand settings."
        actions={
          <div className="flex flex-wrap items-end gap-2">
            {(orgsData?.organizations || []).length > 0 && (
              <Select value={activeOrgId} onValueChange={setSelectedOrgId}>
                <SelectTrigger className="h-8 text-xs w-48" data-testid="select-organization">
                  <SelectValue placeholder="Select organization" />
                </SelectTrigger>
                <SelectContent>
                  {(orgsData?.organizations || []).map((org) => (
                    <SelectItem key={org.id} value={org.id}>
                      {org.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Dialog open={createOpen} onOpenChange={setCreateOpen}>
              <DialogTrigger asChild>
                <Button size="sm" variant="outline" className="h-8 text-xs" data-testid="btn-new-org">
                  New Organization
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Create Organization</DialogTitle>
                </DialogHeader>
                <div className="space-y-3 py-2">
                  <div>
                    <Label className="text-xs">Organization Name</Label>
                    <Input
                      value={newOrgName}
                      onChange={(e) => setNewOrgName(e.target.value)}
                      placeholder="Acme Hospitality Group"
                      className="text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Slug (lowercase, hyphens)</Label>
                    <Input
                      value={newOrgSlug}
                      onChange={(e) => setNewOrgSlug(e.target.value)}
                      placeholder="acme-hospitality"
                      className="text-xs mt-1"
                    />
                  </div>
                </div>
                <DialogFooter>
                  <Button
                    size="sm"
                    disabled={createOrgMutation.isPending || !newOrgName.trim() || !newOrgSlug.trim()}
                    onClick={() => createOrgMutation.mutate()}
                  >
                    Create
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            <div>
              <Label className="text-[10px]">From</Label>
              <Input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="h-8 text-xs w-36"
              />
            </div>
            <div>
              <Label className="text-[10px]">To</Label>
              <Input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="h-8 text-xs w-36"
              />
            </div>
          </div>
        }
      />

      {!activeOrgId ? (
        <Card>
          <CardContent className="py-8 text-center text-xs text-muted-foreground">
            No organizations found. Create an organization to manage locations and view rollups.
          </CardContent>
        </Card>
      ) : (
        <Tabs defaultValue="performance" className="space-y-4">
          <TabsList className="max-w-full overflow-x-auto justify-start flex-nowrap h-auto p-1">
            <TabsTrigger value="performance" data-testid="tab-org-performance">
              Performance
            </TabsTrigger>
            <TabsTrigger value="members" data-testid="tab-org-members">
              Members & Roles
            </TabsTrigger>
            <TabsTrigger value="locations" data-testid="tab-org-locations">
              Locations
            </TabsTrigger>
            <TabsTrigger value="settings" data-testid="tab-org-settings">
              Settings & Branding
            </TabsTrigger>
          </TabsList>

          <TabsContent value="performance" className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <Label className="text-[10px]">Location Filter</Label>
                  <Select value={locationFilter} onValueChange={setLocationFilter}>
                    <SelectTrigger className="h-8 text-xs w-48" data-testid="select-location-filter">
                      <SelectValue placeholder="All locations" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Locations</SelectItem>
                      {(rollup?.availableLocationFilters || []).map((loc) => (
                        <SelectItem key={loc.id} value={loc.id}>
                          {loc.name}
                          {loc.locationCode ? ` (${loc.locationCode})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-[10px]">Rank / Sort By</Label>
                  <Select
                    value={sortBy}
                    onValueChange={(v) =>
                      setSortBy(
                        v as "netSales" | "ordersCount" | "grossMargin" | "laborCostPercent"
                      )
                    }
                  >
                    <SelectTrigger className="h-8 text-xs w-44" data-testid="select-sort-by">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="netSales">Net Sales (High to Low)</SelectItem>
                      <SelectItem value="ordersCount">Orders (High to Low)</SelectItem>
                      <SelectItem value="grossMargin">Gross Margin (High to Low)</SelectItem>
                      <SelectItem value="laborCostPercent">Labor % (Low to High)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={handleExportCsv}
                data-testid="btn-export-org-csv"
              >
                Export CSV
              </Button>
            </div>

            {rollup?.multiCurrency && (
              <p className="text-xs text-muted-foreground" data-testid="multi-currency-notice">
                Multi-currency organization: totals and monetary rankings are grouped separately per
                currency to prevent invalid cross-currency aggregation.
              </p>
            )}

            {rollup?.totalsByCurrency && rollup.totalsByCurrency.length > 0 && (
              <div className="grid gap-4 md:grid-cols-3" data-testid="card-org-totals">
                {rollup.totalsByCurrency.map((tot) => (
                  <Card key={tot.currency}>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm text-muted-foreground">
                        Brand Total ({tot.currency}) · {tot.locationCount} location(s)
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-1 text-xs">
                      <p className="text-lg font-bold tabular-nums">
                        {formatCurrency(tot.netSales, { currency: tot.currency })}
                      </p>
                      <p className="text-muted-foreground tabular-nums">
                        {tot.ordersCount} orders · Margin{" "}
                        {formatCurrency(tot.grossMargin, { currency: tot.currency })} (
                        {tot.grossMarginPercent}%)
                      </p>
                      <p className="text-muted-foreground tabular-nums">
                        Labor {formatCurrency(tot.laborCost, { currency: tot.currency })} (
                        {tot.laborCostPercent}%)
                      </p>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}

            {rollup?.rankingsByCurrency && rollup.rankingsByCurrency.length > 0 && (
              <div className="grid gap-4 md:grid-cols-2" data-testid="card-org-rankings">
                {rollup.rankingsByCurrency.map((group) => (
                  <Card key={group.currency}>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm">
                        Performance Leaders ({group.currency})
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-1.5 text-xs">
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Top Net Sales</span>
                        <span className="font-medium tabular-nums">
                          {group.topSalesLocation
                            ? `${group.topSalesLocation.restaurantName} (${formatCurrency(
                                group.topSalesLocation.netSales,
                                { currency: group.currency }
                              )})`
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Top Gross Margin</span>
                        <span className="font-medium tabular-nums">
                          {group.topMarginLocation
                            ? `${group.topMarginLocation.restaurantName} (${formatCurrency(
                                group.topMarginLocation.grossMargin,
                                { currency: group.currency }
                              )} · ${group.topMarginLocation.grossMarginPercent}%)`
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Lowest Labor %</span>
                        <span className="font-medium tabular-nums">
                          {group.lowestLaborPercentLocation
                            ? `${group.lowestLaborPercentLocation.restaurantName} (${group.lowestLaborPercentLocation.laborCostPercent}%)`
                            : "—"}
                        </span>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Location Comparison & Ranking</CardTitle>
              </CardHeader>
              <CardContent>
                {(rollup?.locations || []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No linked locations found for this organization.
                  </p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-14">Rank</TableHead>
                        <TableHead>Location</TableHead>
                        <TableHead className="text-right">Orders</TableHead>
                        <TableHead className="text-right">Gross Sales</TableHead>
                        <TableHead className="text-right">Net Sales</TableHead>
                        <TableHead className="text-right">AOV</TableHead>
                        <TableHead className="text-right">COGS</TableHead>
                        <TableHead className="text-right">Gross Margin</TableHead>
                        <TableHead className="text-right">Hours</TableHead>
                        <TableHead className="text-right">Labor Cost</TableHead>
                        <TableHead className="text-right">Labor %</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rollup!.locations.map((loc, idx) => (
                        <TableRow key={loc.restaurantId} data-testid={`org-location-${loc.restaurantId}`}>
                          <TableCell className="text-xs tabular-nums font-medium">
                            #{loc.rank ?? idx + 1}
                          </TableCell>
                          <TableCell className="text-xs font-medium">
                            {loc.restaurantName}
                            {loc.locationCode && ` (${loc.locationCode})`}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {loc.ordersCount}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {formatCurrency(loc.grossSales, { currency: loc.currency })}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs font-semibold">
                            {formatCurrency(loc.netSales, { currency: loc.currency })}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {formatCurrency(loc.averageOrderValue, { currency: loc.currency })}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {formatCurrency(loc.cogs, { currency: loc.currency })}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {formatCurrency(loc.grossMargin, { currency: loc.currency })} (
                            {loc.grossMarginPercent}%)
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {loc.workedHours}h
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {formatCurrency(loc.laborCost, { currency: loc.currency })}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-xs">
                            {loc.laborCostPercent}%
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="members" className="space-y-4">
            {canManage && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Invite Member</CardTitle>
                  <CardDescription className="text-xs">
                    Add an existing Restaurant-OS user by email and assign their organization role.
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <Label className="text-xs">User Email</Label>
                    <Input
                      type="email"
                      value={inviteEmail}
                      onChange={(e) => setInviteEmail(e.target.value)}
                      placeholder="manager@example.com"
                      className="h-8 text-xs mt-1"
                      data-testid="input-invite-email"
                    />
                  </div>
                  <div className="w-36">
                    <Label className="text-xs">Role</Label>
                    <Select
                      value={inviteRole}
                      onValueChange={(v) => setInviteRole(v as "owner" | "admin" | "viewer")}
                    >
                      <SelectTrigger className="h-8 text-xs mt-1" data-testid="select-invite-role">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="viewer">Viewer</SelectItem>
                        <SelectItem value="admin">Admin</SelectItem>
                        {actorRole === "owner" && <SelectItem value="owner">Owner</SelectItem>}
                      </SelectContent>
                    </Select>
                  </div>
                  <Button
                    size="sm"
                    className="h-8 text-xs"
                    disabled={!inviteEmail.trim() || inviteMemberMutation.isPending}
                    onClick={() => inviteMemberMutation.mutate()}
                    data-testid="btn-invite-member"
                  >
                    Invite Member
                  </Button>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Organization Members</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Member</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>Role</TableHead>
                      {canManage && <TableHead className="text-right">Actions</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(membersData?.members || []).map((m) => {
                      const isLastOwner = m.role === "owner" && activeOwnerCount <= 1;
                      const canEditThisMember =
                        canManage && (actorRole === "owner" || m.role !== "owner") && !isLastOwner;
                      return (
                        <TableRow key={m.id} data-testid={`org-member-${m.id}`}>
                          <TableCell className="text-xs font-medium">
                            {[m.firstName, m.lastName].filter(Boolean).join(" ") || m.email}
                            {m.isPrimaryOwner && (
                              <Badge variant="secondary" className="ml-2 text-[10px]">
                                Primary Owner
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">{m.email}</TableCell>
                          <TableCell className="text-xs">
                            {canManage && (actorRole === "owner" || m.role !== "owner") ? (
                              <Select
                                value={m.role}
                                disabled={isLastOwner || updateMemberRoleMutation.isPending}
                                onValueChange={(role) =>
                                  updateMemberRoleMutation.mutate({ memberId: m.id, role })
                                }
                              >
                                <SelectTrigger className="h-7 text-xs w-28">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="viewer">Viewer</SelectItem>
                                  <SelectItem value="admin">Admin</SelectItem>
                                  {actorRole === "owner" && (
                                    <SelectItem value="owner">Owner</SelectItem>
                                  )}
                                </SelectContent>
                              </Select>
                            ) : (
                              <Badge variant="outline" className="capitalize text-[11px]">
                                {m.role}
                              </Badge>
                            )}
                          </TableCell>
                          {canManage && (
                            <TableCell className="text-right">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs text-destructive"
                                disabled={!canEditThisMember || removeMemberMutation.isPending}
                                onClick={() => removeMemberMutation.mutate(m.id)}
                                data-testid={`btn-remove-member-${m.id}`}
                              >
                                Remove
                              </Button>
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="locations" className="space-y-4">
            {canManage && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Assign Restaurant Location</CardTitle>
                  <CardDescription className="text-xs">
                    Link restaurants where you hold active staff or owner access.
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <Label className="text-xs">Available Restaurant</Label>
                    <Select value={linkRestaurantId} onValueChange={setLinkRestaurantId}>
                      <SelectTrigger className="h-8 text-xs mt-1" data-testid="select-link-restaurant">
                        <SelectValue placeholder="Choose a restaurant" />
                      </SelectTrigger>
                      <SelectContent>
                        {(locationsData?.availableRestaurants || []).map((r) => (
                          <SelectItem key={r.id} value={r.id}>
                            {r.name} ({r.slug})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="w-40">
                    <Label className="text-xs">Location Code</Label>
                    <Input
                      value={linkLocationCode}
                      onChange={(e) => setLinkLocationCode(e.target.value)}
                      placeholder="NYC-01"
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <Button
                    size="sm"
                    className="h-8 text-xs"
                    disabled={!linkRestaurantId || linkLocationMutation.isPending}
                    onClick={() => linkLocationMutation.mutate()}
                    data-testid="btn-link-location"
                  >
                    Assign Location
                  </Button>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Linked Locations</CardTitle>
              </CardHeader>
              <CardContent>
                {(locationsData?.locations || []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">No locations assigned yet.</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Restaurant</TableHead>
                        <TableHead>Slug</TableHead>
                        <TableHead>Code</TableHead>
                        <TableHead>Currency</TableHead>
                        {canManage && <TableHead className="text-right">Actions</TableHead>}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {locationsData!.locations.map((loc) => (
                        <TableRow key={loc.restaurantId} data-testid={`linked-loc-${loc.restaurantId}`}>
                          <TableCell className="text-xs font-medium">{loc.name}</TableCell>
                          <TableCell className="text-xs text-muted-foreground">{loc.slug}</TableCell>
                          <TableCell className="text-xs">{loc.locationCode || "—"}</TableCell>
                          <TableCell className="text-xs">{loc.currency || "USD"}</TableCell>
                          {canManage && (
                            <TableCell className="text-right">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs text-destructive"
                                disabled={unlinkLocationMutation.isPending}
                                onClick={() => unlinkLocationMutation.mutate(loc.restaurantId)}
                                data-testid={`btn-unlink-loc-${loc.restaurantId}`}
                              >
                                Unlink
                              </Button>
                            </TableCell>
                          )}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="settings">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Organization Settings & Branding</CardTitle>
                <CardDescription className="text-xs">
                  Branding updates propagate to all {settingsData?.linkedLocationsCount ?? 0} linked
                  location(s).
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <Label className="text-xs">Organization Name</Label>
                    <Input
                      value={orgName}
                      onChange={(e) => setOrgName(e.target.value)}
                      disabled={!canManage}
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Organization Slug</Label>
                    <Input
                      value={orgSlug}
                      onChange={(e) => setOrgSlug(e.target.value)}
                      disabled={!canManage}
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Brand Tagline</Label>
                    <Input
                      value={brandTagline}
                      onChange={(e) => setBrandTagline(e.target.value)}
                      disabled={!canManage}
                      placeholder="Fresh ingredients across every neighborhood"
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Brand Logo URL</Label>
                    <Input
                      value={logoUrl}
                      onChange={(e) => setLogoUrl(e.target.value)}
                      disabled={!canManage}
                      placeholder="https://..."
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Primary Brand Color (Hex)</Label>
                    <Input
                      value={primaryColor}
                      onChange={(e) => setPrimaryColor(e.target.value)}
                      disabled={!canManage}
                      placeholder="#1F2937"
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Default Timezone</Label>
                    <Input
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                      disabled={!canManage}
                      placeholder="Asia/Kolkata"
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Support Email</Label>
                    <Input
                      type="email"
                      value={supportEmail}
                      onChange={(e) => setSupportEmail(e.target.value)}
                      disabled={!canManage}
                      placeholder="support@brand.com"
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs">Support Phone</Label>
                    <Input
                      value={supportPhone}
                      onChange={(e) => setSupportPhone(e.target.value)}
                      disabled={!canManage}
                      placeholder="+1 555 0100"
                      className="h-8 text-xs mt-1"
                    />
                  </div>
                </div>
                {canManage && (
                  <Button
                    size="sm"
                    className="h-8 text-xs"
                    disabled={saveSettingsMutation.isPending || !orgName.trim() || !orgSlug.trim()}
                    onClick={() => saveSettingsMutation.mutate()}
                    data-testid="btn-save-org-settings"
                  >
                    Save & Apply to Locations
                  </Button>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
