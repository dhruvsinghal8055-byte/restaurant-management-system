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
} from "lucide-react";

const navItems = [
  { title: "Overview", url: "/dashboard", icon: LayoutDashboard, feature: null, permission: "staff:read" },
  { title: "Reports", url: "/dashboard/reports", icon: BarChart3, feature: null, permission: "reports:read" },
  { title: "Payments", url: "/dashboard/payments", icon: CreditCard, feature: null, permission: "payments:read" },
  { title: "Menu", url: "/dashboard/menu", icon: UtensilsCrossed, feature: null, permission: "menu:read" },
  { title: "Tables", url: "/dashboard/tables", icon: Grid3X3, feature: null, permission: "tables:read" },
  { title: "Staff", url: "/dashboard/staff", icon: Users, feature: null, permission: "staff:read" },
  { title: "Customers", url: "/dashboard/customers", icon: Users, feature: null, permission: "customers:read" },
  { title: "Inventory", url: "/dashboard/inventory", icon: Package, feature: "inventory_management", permission: "menu:read" },
  { title: "Recipe Costing", url: "/dashboard/recipe-costing", icon: FlaskConical, feature: "inventory_management", permission: "menu:read" },
  { title: "Settings", url: "/dashboard/settings", icon: Settings, feature: null, permission: "settings:read" },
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

  const activeNav = navItems.find((item) => item.url === location);

  const style = {
    "--sidebar-width": "16rem",
    "--sidebar-width-icon": "3.25rem",
  };

  const showPosShortcut = isFeatureEnabled("pos") && hasPerm("orders:read");
  const showKdsShortcut = isFeatureEnabled("kitchen_display") && hasPerm("orders:read");

  return (
    <SidebarProvider style={style as React.CSSProperties}>
      <div className="flex h-screen w-full bg-background">
        <Sidebar className="border-r border-sidebar-border">
          <SidebarHeader className="border-b border-sidebar-border/60 px-4 py-3.5">
            <Link href="/dashboard">
              <div className="flex items-center gap-2.5 cursor-pointer">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary shadow-xs">
                  <Utensils className="h-4 w-4 text-primary-foreground" />
                </div>
                <div className="min-w-0">
                  <p className="font-semibold text-sm leading-tight truncate">
                    {user?.restaurantName || "Restaurant"}
                  </p>
                  <p className="text-[11px] font-medium text-muted-foreground capitalize truncate">
                    {user?.role || "Management"} Portal
                  </p>
                </div>
              </div>
            </Link>
          </SidebarHeader>

          <SidebarContent className="px-2 py-3">
            <SidebarGroup>
              <SidebarGroupLabel className="px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">
                Management
              </SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu className="gap-1">
                  {navItems
                    .filter(
                      (item) =>
                        isFeatureEnabled(item.feature) &&
                        (!item.permission || hasPermission(user?.permissions || [], item.permission))
                    )
                    .map((item) => {
                      const isTablesWithQr =
                        item.url === "/dashboard/tables" && isFeatureEnabled("qr_ordering");
                      const label = isTablesWithQr ? "Tables & QR" : item.title;
                      const Icon = isTablesWithQr ? QrCode : item.icon;
                      const isTablesItem = item.url === "/dashboard/tables";
                      const isActive = location === item.url;
                      return (
                        <SidebarMenuItem key={item.title}>
                          <SidebarMenuButton
                            asChild
                            isActive={isActive}
                            className="h-9 rounded-lg px-2.5 font-medium transition-colors data-[active=true]:bg-primary/10 data-[active=true]:text-primary data-[active=true]:font-semibold"
                          >
                            <Link href={item.url}>
                              <Icon className="h-4 w-4 shrink-0" />
                              <span className="truncate">{label}</span>
                              {isTablesItem && tableOccupiedCount > 0 && (
                                <Badge
                                  variant="secondary"
                                  className="ml-auto text-xs h-5 min-w-[1.25rem] flex items-center justify-center px-1.5 tabular-nums no-default-active-elevate"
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

            {(isFeatureEnabled("pos") || isFeatureEnabled("kitchen_display")) &&
              hasAnyPerm(["orders:read", "payments:read"]) && (
                <SidebarGroup>
                  <SidebarGroupLabel className="px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">
                    Floor & Kitchen
                  </SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu className="gap-1">
                      {showPosShortcut && (
                        <SidebarMenuItem>
                          <SidebarMenuButton
                            asChild
                            isActive={location === "/pos" || location === "/pos/orders"}
                            className="h-9 rounded-lg px-2.5 font-medium transition-colors data-[active=true]:bg-primary/10 data-[active=true]:text-primary data-[active=true]:font-semibold"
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
                            className="h-9 rounded-lg px-2.5 font-medium transition-colors data-[active=true]:bg-primary/10 data-[active=true]:text-primary data-[active=true]:font-semibold"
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

          <SidebarFooter className="border-t border-sidebar-border/60 p-3">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  className="w-full justify-between gap-2 px-2 h-11 rounded-lg hover:bg-sidebar-accent"
                  data-testid="button-user-menu"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Avatar className="h-7 w-7 shrink-0 border border-border">
                      <AvatarFallback className="bg-primary/10 text-primary text-xs font-semibold">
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

        <div className="flex flex-1 flex-col overflow-hidden">
          <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b bg-background/85 backdrop-blur-md px-4 sm:px-6">
            <div className="flex items-center gap-3 min-w-0">
              <SidebarTrigger data-testid="button-sidebar-toggle" />
              <div className="flex items-center gap-2 text-sm min-w-0">
                <span className="hidden md:inline font-medium text-muted-foreground truncate">
                  {user?.restaurantName || "Dashboard"}
                </span>
                {activeNav && (
                  <>
                    <span className="hidden md:inline text-muted-foreground">/</span>
                    <span className="font-semibold text-foreground truncate">
                      {activeNav.title}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <StatusBadge
                tone={isConnected ? "success" : "warning"}
                pulse={isConnected}
                className="hidden sm:inline-flex"
              >
                {isConnected ? "Live Sync" : "Reconnecting"}
              </StatusBadge>

              {showPosShortcut && (
                <Link href="/pos/tables">
                  <Button variant="outline" size="sm" className="hidden sm:inline-flex h-8">
                    <Monitor className="h-3.5 w-3.5" />
                    <span>POS</span>
                  </Button>
                </Link>
              )}
              {showKdsShortcut && (
                <Link href="/pos/kitchen">
                  <Button variant="outline" size="sm" className="hidden lg:inline-flex h-8">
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
