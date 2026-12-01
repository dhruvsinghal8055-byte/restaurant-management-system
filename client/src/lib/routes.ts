import { hasAnyPermission } from "@/components/protected-route";

export function getDefaultRoute(user: { isSuperAdmin: boolean; permissions: string[]; role: string }): string {
  if (user.isSuperAdmin) return "/admin";

  const perms = user.permissions;
  const role = user.role?.toLowerCase();

  if (role === "kitchen") return "/pos/kitchen";
  if (role === "cashier") return "/pos/orders";
  if (role === "server") return "/pos/orders";

  if (hasAnyPermission(perms, ["staff:read", "settings:read"])) return "/dashboard";
  if (hasAnyPermission(perms, ["orders:read"])) return "/pos/orders";
  if (hasAnyPermission(perms, ["payments:read"])) return "/pos/payments";

  return "/dashboard";
}
