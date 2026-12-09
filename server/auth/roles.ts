/**
 * Restaurant-OS Canonical System Role Permission Definitions & Resolver
 *
 * Defines the approved permissions for standard system roles and ensures
 * runtime authorization remains consistent across application upgrades.
 */

export const SYSTEM_ROLE_PERMISSIONS: Record<string, string[]> = {
  admin: ["*"],
  manager: [
    "orders:*",
    "menu:*",
    "tables:*",
    "payments:*",
    "payments:manual_reconcile",
    "staff:read",
    "reports:read",
    "customers:*",
  ],
  cashier: [
    "orders:read",
    "payments:*",
    "menu:read",
    "tables:read",
    "customers:read",
    "customers:create",
  ],
  server: [
    "orders:create",
    "orders:read",
    "orders:update",
    "tables:read",
    "payments:create",
    "customers:read",
    "customers:create",
  ],
  kitchen: [
    "orders:read",
    "orders:update:status",
  ],
};

/**
 * Resolves effective permissions for a role.
 * Merges stored database permissions with approved system role baselines
 * so that existing users receive updated operational capabilities without
 * requiring unsafe unreviewed direct database alterations.
 */
export function resolveEffectivePermissions(
  roleName?: string | null,
  dbPermissions?: string[] | null
): string[] {
  const permsSet = new Set<string>(dbPermissions || []);

  if (roleName) {
    const canonicalKey = roleName.trim().toLowerCase();
    const baseline = SYSTEM_ROLE_PERMISSIONS[canonicalKey];
    if (baseline) {
      for (const perm of baseline) {
        permsSet.add(perm);
      }
    }
  }

  return Array.from(permsSet);
}
