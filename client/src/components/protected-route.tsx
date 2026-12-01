import { useAuth } from "@/lib/auth";
import { Redirect } from "wouter";
import { Loader2 } from "lucide-react";

interface ProtectedRouteProps {
  children: React.ReactNode;
  requireSuperAdmin?: boolean;
  requireRestaurantAccess?: boolean;
  requiredPermissions?: string[];
  allowedRoles?: string[];
}

export function hasPermission(userPermissions: string[], required: string): boolean {
  if (!userPermissions || !Array.isArray(userPermissions)) return false;
  if (userPermissions.includes("*")) return true;
  if (userPermissions.includes(required)) return true;
  const explicitOnly = ["payments:manual_reconcile"];
  if (explicitOnly.includes(required)) return false;
  const [resource] = required.split(":");
  if (resource && userPermissions.includes(`${resource}:*`)) return true;
  return false;
}

export function hasAnyPermission(userPermissions: string[], required: string[]): boolean {
  if (!userPermissions || !Array.isArray(userPermissions)) return false;
  if (userPermissions.includes("*")) return true;
  return required.some((perm) => hasPermission(userPermissions, perm));
}

export function ProtectedRoute({
  children,
  requireSuperAdmin = false,
  requireRestaurantAccess = false,
  requiredPermissions = [],
  allowedRoles,
}: ProtectedRouteProps) {
  const { user, isLoading, isAuthenticated } = useAuth();

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!isAuthenticated || !user) {
    return <Redirect to="/login" />;
  }

  if (requireSuperAdmin && !user.isSuperAdmin) {
    return <Redirect to="/unauthorized" />;
  }

  if (requireRestaurantAccess && !user.restaurantId && !user.isSuperAdmin) {
    return <Redirect to="/unauthorized" />;
  }

  if (requiredPermissions.length > 0) {
    const hasAll = requiredPermissions.every(
      (perm) => hasPermission(user.permissions, perm) || user.isSuperAdmin
    );
    if (!hasAll) {
      return <Redirect to="/unauthorized" />;
    }
  }

  if (allowedRoles && allowedRoles.length > 0) {
    const userRole = user.role?.toLowerCase() || "";
    const hasWildcard = user.permissions.includes("*");
    if (!hasWildcard && !user.isSuperAdmin && !allowedRoles.includes(userRole)) {
      return <Redirect to="/unauthorized" />;
    }
  }

  return <>{children}</>;
}
