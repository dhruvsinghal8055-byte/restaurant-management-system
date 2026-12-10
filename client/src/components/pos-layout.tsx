import { Link, useLocation } from "wouter";
import { useAuth } from "@/lib/auth";
import { useSocket } from "@/lib/socket";
import { hasPermission } from "@/components/protected-route";
import { ThemeToggle } from "@/components/theme-toggle";
import { StatusDot } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  ClipboardList,
  ChefHat,
  CreditCard,
  Grid3X3,
  ArrowLeft,
  Utensils,
  LogOut,
  Bell,
} from "lucide-react";

const navItems = [
  { title: "Waiter", url: "/pos/waiter", icon: Bell, feature: null, permission: "orders:read", roles: ["admin", "manager", "server"] },
  { title: "Tables", url: "/pos/tables", icon: Grid3X3, feature: "table_management", permission: "orders:read", roles: null },
  { title: "Orders", url: "/pos/orders", icon: ClipboardList, feature: null, permission: "orders:read", roles: null },
  { title: "Kitchen", url: "/pos/kitchen", icon: ChefHat, feature: "kitchen_display", permission: "orders:read", roles: ["admin", "manager", "kitchen"] },
  { title: "Payments", url: "/pos/payments", icon: CreditCard, feature: null, permission: "payments:read", roles: null },
];

export function POSLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { user, logout } = useAuth();
  const { isConnected } = useSocket();

  const isFeatureEnabled = (featureKey: string | null) => {
    if (!featureKey) return true;
    if (!user?.features) return false;
    return user.features[featureKey] === true;
  };

  const perms = user?.permissions || [];
  const userRole = user?.role?.toLowerCase() || "";
  const isAdminOrManager = ["admin", "manager"].includes(userRole) || perms.includes("*");
  const backUrl = isAdminOrManager ? "/dashboard" : "/pos/orders";

  const visibleNavItems = navItems.filter(
    (item) =>
      isFeatureEnabled(item.feature) &&
      hasPermission(perms, item.permission) &&
      (!item.roles || item.roles.includes(userRole) || perms.includes("*"))
  );

  const isItemActive = (url: string) => {
    if (url === "/pos/orders") {
      return location === "/pos/orders" || location === "/pos";
    }
    return location === url;
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center justify-between gap-2 sm:gap-4 border-b border-border/80 bg-background/90 backdrop-blur-md px-3 sm:px-5">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {isAdminOrManager && (
            <Link href={backUrl}>
              <Button
                variant="ghost"
                size="icon"
                className="h-10 w-10 shrink-0 rounded-lg"
                title="Back to Dashboard"
                data-testid="button-back-dashboard"
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </Link>
          )}
          <Link href={visibleNavItems[0]?.url || "/pos/orders"}>
            <div className="flex items-center gap-2.5 min-w-0 cursor-pointer">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-primary/85 shadow-xs ring-1 ring-primary/20">
                <Utensils className="h-4 w-4 text-primary-foreground" />
              </div>
              <div className="min-w-0 hidden lg:block max-w-[180px]">
                <p className="font-semibold text-sm leading-tight truncate">
                  {user?.restaurantName || "POS Terminal"}
                </p>
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <StatusDot tone={isConnected ? "success" : "warning"} pulse={isConnected} />
                  <span>
                    {isConnected ? "Live Sync" : "Offline"}
                  </span>
                </div>
              </div>
            </div>
          </Link>
        </div>

        {/* Desktop / Tablet Touch-Friendly Segmented Navigation */}
        <nav
          aria-label="POS Navigation"
          className="hidden md:flex items-center gap-1 rounded-xl bg-muted/70 p-1 border border-border/60"
        >
          {visibleNavItems.map((item) => {
            const active = isItemActive(item.url);
            return (
              <Link key={item.url} href={item.url}>
                <Button
                  variant={active ? "default" : "ghost"}
                  size="sm"
                  className={
                    active
                      ? "min-h-10 rounded-lg px-2.5 lg:px-3.5 text-sm font-semibold shadow-xs"
                      : "min-h-10 rounded-lg px-2.5 lg:px-3.5 text-sm text-muted-foreground hover:text-foreground"
                  }
                  data-testid={`nav-${item.title.toLowerCase()}`}
                >
                  <item.icon className="h-4 w-4" />
                  <span>{item.title}</span>
                </Button>
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <div className="hidden lg:flex items-center gap-2 pr-1">
            <span className="text-sm font-medium text-foreground">
              {user?.firstName} {user?.lastName}
            </span>
            {user?.role && (
              <Badge variant="secondary" className="text-[11px] capitalize no-default-active-elevate">
                {user.role}
              </Badge>
            )}
          </div>
          <ThemeToggle />
          <Button
            variant="ghost"
            size="icon"
            className="h-10 w-10 rounded-lg"
            onClick={logout}
            title="Logout"
            data-testid="button-logout"
          >
            <LogOut className="h-4 w-4" />
          </Button>
        </div>
      </header>

      <main className="flex-1 overflow-auto pb-20 md:pb-0">{children}</main>

      {/* Mobile / Small Tablet Bottom Navigation (Touch-Friendly >= 44px) */}
      {visibleNavItems.length > 1 && (
        <nav
          aria-label="Mobile POS Navigation"
          className="md:hidden fixed bottom-0 inset-x-0 z-30 flex items-center justify-around gap-1 border-t border-border/80 bg-background/95 backdrop-blur-md px-2 py-1.5 shadow-lg"
        >
          {visibleNavItems.map((item) => {
            const active = isItemActive(item.url);
            return (
              <Link key={item.url} href={item.url} className="flex-1 min-w-0">
                <button
                  type="button"
                  className={`flex min-h-11 w-full flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1.5 text-[11px] font-medium transition-colors ${
                    active
                      ? "bg-primary/12 text-primary font-semibold"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  data-testid={`mobile-nav-${item.title.toLowerCase()}`}
                >
                  <item.icon className="h-4 w-4 shrink-0" />
                  <span className="truncate max-w-full">{item.title}</span>
                </button>
              </Link>
            );
          })}
        </nav>
      )}
    </div>
  );
}
