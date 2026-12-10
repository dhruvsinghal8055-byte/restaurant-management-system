import { useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { useAuth } from "@/lib/auth";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator 
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import {
  Building2,
  Plus,
  Search,
  MoreVertical,
  Settings,
  Ban,
  RotateCcw,
  ChevronRight,
  Trash2
} from "lucide-react";

interface Restaurant {
  id: string;
  name: string;
  slug: string;
  status: string;
  timezone: string;
  createdAt: string;
  subscriptionStartAt: string | null;
  subscriptionEndAt: string | null;
  isSuspended: boolean;
  daysRemaining: number | null;
}

export default function AdminDashboard() {
  const { accessToken } = useAuth();
  const { toast } = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [suspendDialogOpen, setSuspendDialogOpen] = useState(false);
  const [selectedRestaurant, setSelectedRestaurant] = useState<Restaurant | null>(null);
const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const { data: restaurants, isLoading } = useQuery<Restaurant[]>({
    queryKey: ["/api/admin/restaurants"],
    queryFn: async () => {
      const res = await fetch("/api/admin/restaurants", {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch restaurants");
      const data = await res.json();
      return data.restaurants;
    },
    enabled: !!accessToken,
  });

  const suspendMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiRequest("POST", `/api/admin/restaurants/${id}/suspend`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/restaurants"] });
      toast({ title: "Restaurant suspended", description: "The restaurant has been suspended." });
      setSuspendDialogOpen(false);
    },
    onError: (error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiRequest("POST", `/api/admin/restaurants/${id}/restore`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/restaurants"] });
      toast({ title: "Restaurant restored", description: "The restaurant has been restored." });
    },
    onError: (error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const urlStatus = new URLSearchParams(window.location.search).get("status");
  const initialStatusFilter =
    urlStatus === "active" || urlStatus === "expiring" || urlStatus === "suspended" || urlStatus === "expired"
      ? urlStatus
      : "all";
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "expiring" | "suspended" | "expired">(initialStatusFilter);

  const isExpiringSoon = (r: Restaurant) =>
    r.status === "active" && r.daysRemaining !== null && r.daysRemaining <= 30;

  const statusCounts = useMemo(() => {
    const list = restaurants || [];
    return {
      all: list.length,
      active: list.filter((r) => r.status === "active").length,
      expiring: list.filter(isExpiringSoon).length,
      suspended: list.filter((r) => r.status === "suspended").length,
      expired: list.filter((r) => r.status === "expired").length,
    };
  }, [restaurants]);

  const filteredRestaurants = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (restaurants || []).filter((r) => {
      if (statusFilter === "active" && r.status !== "active") return false;
      if (statusFilter === "expiring" && !isExpiringSoon(r)) return false;
      if (statusFilter === "suspended" && r.status !== "suspended") return false;
      if (statusFilter === "expired" && r.status !== "expired") return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.slug.toLowerCase().includes(q) ||
        r.timezone.toLowerCase().includes(q)
      );
    });
  }, [restaurants, searchQuery, statusFilter]);

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "active":
        return <StatusBadge tone="success">Active</StatusBadge>;
      case "suspended":
        return <StatusBadge tone="danger">Suspended (Manual)</StatusBadge>;
      case "expired":
        return <StatusBadge tone="warning">Expired</StatusBadge>;
      case "inactive":
        return <StatusBadge tone="neutral">Inactive</StatusBadge>;
      default:
        return <Badge variant="outline">{status}</Badge>;
    }
  };

  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return "N/A";
    let s = dateStr.trim();
    if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
      s = s.replace(" ", "T") + "Z";
    }
    return new Date(s).toLocaleDateString();
  };

  const deleteMutation = useMutation({
  mutationFn: async (id: string) => {
    const res = await fetch(`/api/admin/restaurants/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
      credentials: "include",
    });
    if (!res.ok) {
      const error = await res.json();
      throw new Error(error.message || "Failed to delete restaurant");
    }
    return res.json();
  },
  onSuccess: (data) => {
    queryClient.invalidateQueries({ queryKey: ["/api/admin/restaurants"] });
    toast({
      title: "Restaurant deleted",
      description: `${data.restaurantName} has been permanently deleted.`,
    });
    setDeleteDialogOpen(false);
    setSelectedRestaurant(null);
  },
  onError: (error) => {
    toast({
      title: "Error",
      description: error.message,
      variant: "destructive",
    });
  },
});

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Platform Admin", href: "/admin" }, { label: "Restaurants" }]}
        title={<span data-testid="text-page-title">Restaurants</span>}
        description="Search, filter, and manage all restaurant tenants on the platform"
        actions={
          <Link href="/admin/restaurants/new">
            <Button data-testid="button-create-restaurant">
              <Plus className="h-4 w-4" />
              Add Restaurant
            </Button>
          </Link>
        }
      />

      <div className="flex flex-col gap-3 rounded-xl border bg-card p-3 shadow-2xs">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search restaurants by name, slug, or timezone..."
            className="pl-10 bg-background"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            data-testid="input-search-restaurants"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { key: "all", label: "All", count: statusCounts.all },
              { key: "active", label: "Active", count: statusCounts.active },
              { key: "expiring", label: "Expiring Soon", count: statusCounts.expiring },
              { key: "suspended", label: "Suspended", count: statusCounts.suspended },
              { key: "expired", label: "Expired", count: statusCounts.expired },
            ] as const
          ).map((tab) => (
            <Button
              key={tab.key}
              type="button"
              size="sm"
              variant={statusFilter === tab.key ? "default" : "outline"}
              className="h-8 text-xs"
              onClick={() => setStatusFilter(tab.key)}
              data-testid={`filter-admin-status-${tab.key}`}
            >
              <span>{tab.label}</span>
              <Badge
                variant={statusFilter === tab.key ? "secondary" : "outline"}
                className="ml-1.5 h-5 px-1.5 text-[11px] tabular-nums no-default-active-elevate"
              >
                {tab.count}
              </Badge>
            </Button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-2">
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </div>
      ) : filteredRestaurants && filteredRestaurants.length > 0 ? (
        <>
          {/* Desktop / Tablet Data Table */}
          <div className="hidden md:block rounded-xl border bg-card overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Restaurant</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Subscription Ends</TableHead>
                  <TableHead>Days Left</TableHead>
                  <TableHead>Timezone</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRestaurants.map((restaurant) => (
                  <TableRow key={restaurant.id} data-testid={`card-restaurant-${restaurant.id}`}>
                    <TableCell>
                      <div className="flex items-center gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                          <Building2 className="h-4 w-4 text-primary" />
                        </div>
                        <div>
                          <Link href={`/admin/restaurants/${restaurant.id}`}>
                            <span className="font-semibold hover:text-primary cursor-pointer">
                              {restaurant.name}
                            </span>
                          </Link>
                          <p className="text-xs text-muted-foreground font-mono">/{restaurant.slug}</p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>{getStatusBadge(restaurant.status)}</TableCell>
                    <TableCell className="tabular-nums text-sm">
                      <span className={restaurant.status === "expired" ? "text-destructive font-medium" : ""}>
                        {formatDate(restaurant.subscriptionEndAt)}
                      </span>
                    </TableCell>
                    <TableCell className="tabular-nums text-sm">
                      {restaurant.daysRemaining !== null && restaurant.status !== "expired" ? (
                        <span className={restaurant.daysRemaining < 30 ? "text-status-warning font-semibold" : ""}>
                          {restaurant.daysRemaining}d
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{restaurant.timezone}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        <Link href={`/admin/restaurants/${restaurant.id}`}>
                          <Button variant="outline" size="sm" className="h-8 text-xs" data-testid={`button-view-${restaurant.id}`}>
                            Manage
                            <ChevronRight className="h-3.5 w-3.5" />
                          </Button>
                        </Link>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="icon" variant="ghost" className="h-8 w-8" data-testid={`button-menu-${restaurant.id}`}>
                              <MoreVertical className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <Link href={`/admin/restaurants/${restaurant.id}`}>
                              <DropdownMenuItem data-testid={`menu-item-settings-${restaurant.id}`}>
                                <Settings className="mr-2 h-4 w-4" />
                                Settings
                              </DropdownMenuItem>
                            </Link>
                            {restaurant.status === "active" ? (
                              <DropdownMenuItem
                                onClick={() => {
                                  setSelectedRestaurant(restaurant);
                                  setSuspendDialogOpen(true);
                                }}
                                className="text-destructive"
                                data-testid={`menu-item-suspend-${restaurant.id}`}
                              >
                                <Ban className="mr-2 h-4 w-4" />
                                Suspend
                              </DropdownMenuItem>
                            ) : (
                              <DropdownMenuItem
                                onClick={() => restoreMutation.mutate(restaurant.id)}
                                data-testid={`menu-item-restore-${restaurant.id}`}
                              >
                                <RotateCcw className="mr-2 h-4 w-4" />
                                Restore
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onClick={() => {
                                setSelectedRestaurant(restaurant);
                                setDeleteDialogOpen(true);
                              }}
                              className="text-destructive focus:text-destructive"
                              data-testid={`menu-item-delete-${restaurant.id}`}
                            >
                              <Trash2 className="mr-2 h-4 w-4" />
                              Delete Restaurant
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          {/* Mobile Card Fallback */}
          <div className="grid gap-3 md:hidden">
            {filteredRestaurants.map((restaurant) => (
              <Card key={restaurant.id}>
                <CardHeader className="flex flex-row items-start justify-between gap-2 pb-2">
                  <div className="flex items-start gap-3">
                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10">
                      <Building2 className="h-4 w-4 text-primary" />
                    </div>
                    <div>
                      <CardTitle className="text-base">{restaurant.name}</CardTitle>
                      <CardDescription className="font-mono text-xs">/{restaurant.slug}</CardDescription>
                    </div>
                  </div>
                  {getStatusBadge(restaurant.status)}
                </CardHeader>
                <CardContent className="space-y-2.5">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Ends: {formatDate(restaurant.subscriptionEndAt)}</span>
                    {restaurant.daysRemaining !== null && restaurant.status !== "expired" && (
                      <span>{restaurant.daysRemaining}d left</span>
                    )}
                  </div>
                  <Link href={`/admin/restaurants/${restaurant.id}`}>
                    <Button variant="outline" size="sm" className="w-full">
                      Manage Tenant
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </Link>
                </CardContent>
              </Card>
            ))}
          </div>
        </>
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <Building2 className="h-12 w-12 text-muted-foreground" />
            <h3 className="mt-4 text-lg font-medium">No restaurants found</h3>
            <p className="text-muted-foreground text-sm mt-1">
              {restaurants && restaurants.length > 0
                ? "Try adjusting your search or status filter."
                : "Get started by adding your first restaurant."}
            </p>
            {(!restaurants || restaurants.length === 0) && (
              <Link href="/admin/restaurants/new">
                <Button className="mt-4" data-testid="button-create-first-restaurant">
                  <Plus className="h-4 w-4" />
                  Add Restaurant
                </Button>
              </Link>
            )}
          </CardContent>
        </Card>
      )}

      <Dialog open={suspendDialogOpen} onOpenChange={setSuspendDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Suspend Restaurant</DialogTitle>
            <DialogDescription>
              Are you sure you want to suspend {selectedRestaurant?.name}? This will prevent staff
              and customers from accessing the restaurant.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSuspendDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => selectedRestaurant && suspendMutation.mutate(selectedRestaurant.id)}
              disabled={suspendMutation.isPending}
              data-testid="button-confirm-suspend"
            >
              {suspendMutation.isPending ? "Suspending..." : "Suspend"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle className="text-destructive">
              🗑️ Delete Restaurant Permanently?
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-4">
              <p className="font-semibold text-foreground">
                You are about to permanently delete:{" "}
                <span className="text-destructive">{selectedRestaurant?.name}</span>
              </p>
              
              <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4">
                <p className="font-semibold text-destructive mb-2">⚠️ This will delete:</p>
                <ul className="space-y-1 text-sm text-muted-foreground">
                  <li>✗ All staff accounts and roles</li>
                  <li>✗ All menus, categories, and menu items</li>
                  <li>✗ All orders and payments</li>
                  <li>✗ All tables and QR codes</li>
                  <li>✗ All settings and configurations</li>
                </ul>
              </div>

              <p className="text-destructive font-bold text-center pt-2">
                ⚠️ THIS ACTION CANNOT BE UNDONE!
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() => {
                setDeleteDialogOpen(false);
                setSelectedRestaurant(null);
              }}
              disabled={deleteMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => selectedRestaurant && deleteMutation.mutate(selectedRestaurant.id)}
              disabled={deleteMutation.isPending}
              data-testid="button-confirm-delete"
            >
              {deleteMutation.isPending ? (
                <>
                  <span className="animate-spin mr-2">⏳</span>
                  Deleting...
                </>
              ) : (
                <>
                  <Trash2 className="mr-2 h-4 w-4" />
                  Delete Permanently
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
