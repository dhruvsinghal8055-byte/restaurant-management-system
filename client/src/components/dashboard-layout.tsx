import { Link, useLocation } from "wouter";
import { useAuth } from "@/lib/auth";
import { useSocket } from "@/lib/socket";
import { hasPermission, hasAnyPermission } from "@/components/protected-route";
import { useQuery } from "@tanstack/react-query";
import { ThemeToggle } from "@/components/theme-toggle";
import { StatusBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import {
  LayoutDashboard,
  UtensilsCrossed,
  Grid3X3,
  Users,
  Settings,
  LogOut,
  Utensils,
  Monitor,
  ChefHat,
  QrCode,
  CreditCard,
  Package,
  FlaskConical,
  BarChart3,
  ChevronsUpDown,
  CalendarClock,
  Clock,
  UserRound,
  Tag,
  Building2,
  ChevronRight,
  type LucideIcon,
} from "lucide-react";

interface NavItem {
  title: string;
  url: string;
  icon: LucideIcon;
  feature: string | null;
  permission: string | null;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const navGroups: NavGroup[] = [
  {
    label: "Operations",
    items: [
      { title: "Overview", url: "/dashboard", icon: LayoutDashboard, feature: null, permission: "staff:read" },
      { title: "Reports", url: "/dashboard/reports", icon: BarChart3, feature: null, permission: "reports:read" },
      { title: "Payments", url: "/dashboard/payments", icon: CreditCard, feature: null, permission: "payments:read" },
      { title: "Tables", url: "/dashboard/tables", icon: Grid3X3, feature: null, permission: "tables:read" },
      { title: "Reservations", url: "/dashboard/reservations", icon: CalendarClock, feature: null, permission: "tables:read" },
    ],
  },
  {
    label: "Menu & Inventory",
    items: [
      { title: "Menu", url: "/dashboard/menu", icon: UtensilsCrossed, feature: null, permission: "menu:read" },
      { title: "Inventory", url: "/dashboard/inventory", icon: Package, feature: "inventory_management", permission: "menu:read" },
      { title: "Recipe Costing", url: "/dashboard/recipe-costing", icon: FlaskConical, feature: "inventory_management", permission: "menu:read" },
    ],
  },
  {
    label: "Team & Guests",
    items: [
      { title: "Staff", url: "/dashboard/staff", icon: Users, feature: null, permission: "staff:read" },
      { title: "Scheduling", url: "/dashboard/scheduling", icon: Clock, feature: null, permission: "staff:read" },
      { title: "Customers", url: "/dashboard/customers", icon: UserRound, feature: null, permission: "customers:read" },
    ],
  },
  {
    label: "Growth & Enterprise",
    items: [
      { title: "Promotions", url: "/dashboard/promotions", icon: Tag, feature: null, permission: "menu:read" },
      { title: "Organization", url: "/dashboard/organization", icon: Building2, feature: null, permission: "reports:read" },
    ],
  },
  {
    label: "System",
    items: [
      { title: "Settings", url: "/dashboard/settings", icon: Settings, feature: null, permission: "settings:read" },
    ],
  },
];

export function DashboardLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { user, logout } = useAuth();
  const { isConnected } = useSocket();

  const isFeatureEnabled = (featureKey: string | null) => {
    if (!featureKey) return true;
    if (!user?.features) return false;
    return user.features[featureKey] === true;
  };

  const perms = user?.permissions || [];
  const hasPerm = (p: string) => hasPermission(perms, p);
  const hasAnyPerm = (ps: string[]) => hasAnyPermission(perms, ps);

  const { data: tables } = useQuery<any[]>({
    queryKey: ["/api/restaurants", user?.restaurantId, "tables"],
    enabled: !!user?.restaurantId && hasPerm("tables:read"),
  });

  const tableOccupiedCount =
    tables?.filter((t: any) => t.status === "occupied" || t.status === "reserved").length || 0;

  const handleLogout = async () => {
    await logout();
  };

  const visibleGroups = navGroups
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          isFeatureEnabled(item.feature) &&
          (!item.permission || hasPerm(item.permission))
      ),
    }))
    .filter((group) => group.items.length > 0);

  let activeGroupLabel: string | null = null;
  let activeNavTitle: string | null = null;
  for (const group of visibleGroups) {
    const match = group.items.find((item) => item.url === location);
    if (match) {
      activeGroupLabel = group.label;
      activeNavTitle =
        match.url === "/dashboard/tables" && isFeatureEnabled("qr_ordering")
          ? "Tables & QR"
          : match.title;
      break;
    }
  }

  const style = {
    "--sidebar-width": "16.25rem",
    "--sidebar-width-icon": "3.25rem",
  };

  const showPosShortcut = isFeatureEnabled("pos") && hasPerm("orders:read");
  const showKdsShortcut = isFeatureEnabled("kitchen_display") && hasPerm("orders:read");

  return (
    <SidebarProvider style={style as React.CSSProperties}>
      <div className="flex h-screen w-full overflow-hidden bg-background">
        <Sidebar className="border-r border-sidebar-border bg-sidebar">
          <SidebarHeader className="border-b border-sidebar-border/70 px-4 py-3.5">
            <Link href="/dashboard">
              <div className="flex items-center gap-3 cursor-pointer group">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-primary/85 shadow-xs ring-1 ring-primary/20">
                  <Utensils className="h-4 w-4 text-primary-foreground" />
                </div>
                <div className="min-w-0">
                  <p className="font-semibold text-sm leading-tight truncate text-sidebar-foreground group-hover:text-primary transition-colors">
                    {user?.restaurantName || "Restaurant"}
                  </p>
                  <p className="text-[11px] font-medium text-muted-foreground capitalize truncate">
                    {user?.role || "Management"} Workspace
                  </p>
                </div>
              </div>
            </Link>
          </SidebarHeader>

          <SidebarContent className="px-2.5 py-3 space-y-1">
            {visibleGroups.map((group) => (
              <SidebarGroup key={group.label} className="py-1.5">
                <SidebarGroupLabel className="px-2.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/75">
                  {group.label}
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu className="gap-0.5">
                    {group.items.map((item) => {
                      const isTablesWithQr =
                        item.url === "/dashboard/tables" && isFeatureEnabled("qr_ordering");
                      const label = isTablesWithQr ? "Tables & QR" : item.title;
                      const Icon = isTablesWithQr ? QrCode : item.icon;
                      const isTablesItem = item.url === "/dashboard/tables";
                      const isActive = location === item.url;
                      return (
                        <SidebarMenuItem key={item.url}>
                          <SidebarMenuButton
                            asChild
                            isActive={isActive}
                            className="h-9 rounded-lg px-2.5 text-[13px] font-medium text-sidebar-foreground/85 transition-all hover:bg-sidebar-accent/70 hover:text-sidebar-foreground data-[active=true]:bg-primary/12 data-[active=true]:text-primary data-[active=true]:font-semibold data-[active=true]:shadow-2xs"
                          >
                            <Link href={item.url}>
                              <Icon className="h-4 w-4 shrink-0" />
                              <span className="truncate">{label}</span>
                              {isTablesItem && tableOccupiedCount > 0 && (
                                <Badge
                                  variant="secondary"
                                  className="ml-auto text-[11px] h-5 min-w-[1.25rem] flex items-center justify-center px-1.5 tabular-nums no-default-active-elevate"
                                  data-testid="badge-tables-occupied-count"
                                >
                                  {tableOccupiedCount}
                                </Badge>
                              )}
                            </Link>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            ))}

            {(isFeatureEnabled("pos") || isFeatureEnabled("kitchen_display")) &&
              hasAnyPerm(["orders:read", "payments:read"]) && (
                <SidebarGroup className="py-1.5 pt-2 border-t border-sidebar-border/60">
                  <SidebarGroupLabel className="px-2.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/75">
                    Floor & Kitchen
                  </SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu className="gap-0.5">
                      {showPosShortcut && (
                        <SidebarMenuItem>
                          <SidebarMenuButton
                            asChild
                            isActive={location === "/pos" || location === "/pos/orders"}
                            className="h-9 rounded-lg px-2.5 text-[13px] font-medium text-sidebar-foreground/85 transition-all hover:bg-sidebar-accent/70 hover:text-sidebar-foreground data-[active=true]:bg-primary/12 data-[active=true]:text-primary data-[active=true]:font-semibold"
                          >
                            <Link href="/pos/tables">
                              <Monitor className="h-4 w-4 shrink-0" />
                              <span>Open POS</span>
                            </Link>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      )}
                      {showKdsShortcut && (
                        <SidebarMenuItem>
                          <SidebarMenuButton
                            asChild
                            isActive={location === "/pos/kitchen"}
                            className="h-9 rounded-lg px-2.5 text-[13px] font-medium text-sidebar-foreground/85 transition-all hover:bg-sidebar-accent/70 hover:text-sidebar-foreground data-[active=true]:bg-primary/12 data-[active=true]:text-primary data-[active=true]:font-semibold"
                          >
                            <Link href="/pos/kitchen">
                              <ChefHat className="h-4 w-4 shrink-0" />
                              <span>Kitchen Display</span>
                            </Link>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      )}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              )}
          </SidebarContent>

          <SidebarFooter className="border-t border-sidebar-border/70 p-2.5">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  className="w-full justify-between gap-2 px-2 h-11 rounded-lg hover:bg-sidebar-accent/80"
                  data-testid="button-user-menu"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Avatar className="h-7 w-7 shrink-0 border border-border">
                      <AvatarFallback className="bg-primary/12 text-primary text-xs font-semibold">
                        {user?.firstName?.charAt(0)}
                        {user?.lastName?.charAt(0)}
                      </AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 text-left">
                      <p className="text-sm font-medium leading-tight truncate">
                        {user?.firstName} {user?.lastName}
                      </p>
                      <p className="text-[11px] text-muted-foreground capitalize truncate">
                        {user?.role || "Staff"}
                      </p>
                    </div>
                  </div>
                  <ChevronsUpDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56">
                <DropdownMenuLabel>
                  <p className="font-medium">
                    {user?.firstName} {user?.lastName}
                  </p>
                  <p className="text-xs font-normal text-muted-foreground truncate">
                    {user?.email}
                  </p>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={handleLogout} data-testid="menu-item-logout">
                  <LogOut className="mr-2 h-4 w-4" />
                  Log out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarFooter>
        </Sidebar>

        <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
          <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border/80 bg-background/85 backdrop-blur-md px-4 sm:px-6">
            <div className="flex items-center gap-2.5 min-w-0">
              <SidebarTrigger data-testid="button-sidebar-toggle" className="h-9 w-9 shrink-0" />
              <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm min-w-0">
                <span className="hidden md:inline font-medium text-muted-foreground truncate max-w-[180px]">
                  {user?.restaurantName || "Dashboard"}
                </span>
                {activeGroupLabel && (
                  <>
                    <ChevronRight className="hidden lg:inline h-3.5 w-3.5 text-muted-foreground/70 shrink-0" />
                    <span className="hidden lg:inline text-muted-foreground truncate">
                      {activeGroupLabel}
                    </span>
                  </>
                )}
                {activeNavTitle && (
                  <>
                    <ChevronRight className="hidden md:inline h-3.5 w-3.5 text-muted-foreground/70 shrink-0" />
                    <span className="font-semibold text-foreground truncate">
                      {activeNavTitle}
                    </span>
                  </>
                )}
              </nav>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <StatusBadge
                tone={isConnected ? "success" : "warning"}
                pulse={isConnected}
                className="hidden sm:inline-flex"
              >
                {isConnected ? "Live Sync" : "Reconnecting"}
              </StatusBadge>

              {showPosShortcut && (
                <Link href="/pos/tables">
                  <Button variant="outline" size="sm" className="hidden sm:inline-flex h-8 gap-1.5">
                    <Monitor className="h-3.5 w-3.5" />
                    <span>POS</span>
                  </Button>
                </Link>
              )}
              {showKdsShortcut && (
                <Link href="/pos/kitchen">
                  <Button variant="outline" size="sm" className="hidden lg:inline-flex h-8 gap-1.5">
                    <ChefHat className="h-3.5 w-3.5" />
                    <span>KDS</span>
                  </Button>
                </Link>
              )}
              <ThemeToggle />
            </div>
          </header>

          <main className="flex-1 overflow-auto p-4 sm:p-6">
            <div className="mx-auto w-full max-w-[1600px]">{children}</div>
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
