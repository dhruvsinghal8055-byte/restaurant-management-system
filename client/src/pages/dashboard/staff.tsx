import { useState, useEffect, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAuth } from "@/lib/auth";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  FormDescription,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Plus,
  Users,
  Mail,
  Loader2,
  Trash2,
  Shield,
  Pencil,
  Search,
  KeyRound,
} from "lucide-react";

interface StaffMember {
  id: string;
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  roleId: string;
  roleName: string;
  isActive: boolean;
  isDefault: boolean;
  hiredAt: string;
}

interface Role {
  id: string;
  name: string;
  description: string;
  permissions: string[];
  isSystemRole: boolean;
}

const staffSchema = z.object({
  email: z.string().email("Valid email required"),
  firstName: z.string().min(1, "First name required"),
  lastName: z.string().min(1, "Last name required"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  roleId: z.string().min(1, "Role is required"),
});

const editStaffSchema = z.object({
  email: z.string().email("Valid email required"),
  firstName: z.string().min(1, "First name required"),
  lastName: z.string().min(1, "Last name required"),
  password: z.string().optional().refine((val) => !val || val.length >= 8, {
    message: "Password must be at least 8 characters",
  }),
  roleId: z.string().min(1, "Role is required"),
});

const ROLE_COLORS: Record<string, string> = {
  admin: "bg-purple-500/10 text-purple-600 dark:text-purple-400",
  manager: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  server: "bg-green-500/10 text-green-600 dark:text-green-400",
  kitchen: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  cashier: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400",
};

export default function StaffManager() {
  const { accessToken, user } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<StaffMember | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StaffMember | null>(null);
  const [rolesDialogOpen, setRolesDialogOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">("all");

  const { data: staff, isLoading } = useQuery<StaffMember[]>({
    queryKey: ["/api/restaurants", restaurantId, "staff"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/staff`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch staff");
      const data = await res.json();
      return data.staff;
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const { data: rolesData } = useQuery<Role[]>({
    queryKey: ["/api/restaurants", restaurantId, "roles"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/roles`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) return [];
      const data = await res.json();
      return data.roles;
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const isCurrentUserDefault = staff?.find(s => s.userId === user?.id)?.isDefault ?? false;

  const form = useForm({
    resolver: zodResolver(staffSchema),
    defaultValues: {
      email: "",
      firstName: "",
      lastName: "",
      password: "",
      roleId: "",
    },
  });

  const editForm = useForm({
    resolver: zodResolver(editStaffSchema),
    defaultValues: {
      email: "",
      firstName: "",
      lastName: "",
      password: "",
      roleId: "",
    },
  });

  useEffect(() => {
    if (editTarget) {
      editForm.reset({
        email: editTarget.email,
        firstName: editTarget.firstName,
        lastName: editTarget.lastName,
        password: "",
        roleId: editTarget.roleId,
      });
    }
  }, [editTarget]);

  const createStaffMutation = useMutation({
    mutationFn: async (data: z.infer<typeof staffSchema>) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/staff`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: "Failed to create staff member" }));
        throw new Error(err.message || "Failed to create staff member");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "staff"] });
      setDialogOpen(false);
      form.reset();
      toast({ title: "Staff member added successfully" });
    },
    onError: (error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const updateStaffMutation = useMutation({
    mutationFn: async ({ staffId, data }: { staffId: string; data: z.infer<typeof editStaffSchema> }) => {
      const payload: Record<string, any> = {
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email,
        roleId: data.roleId,
      };
      if (data.password && data.password.length > 0) {
        payload.password = data.password;
      }
      const res = await fetch(`/api/restaurants/${restaurantId}/staff/${staffId}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: "Failed to update staff member" }));
        throw new Error(err.message || "Failed to update staff member");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "staff"] });
      setEditTarget(null);
      editForm.reset();
      toast({ title: "Staff member updated successfully" });
    },
    onError: (error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const deleteStaffMutation = useMutation({
    mutationFn: async (staffId: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/staff/${staffId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: "Failed to delete staff member" }));
        throw new Error(err.message || "Failed to delete staff member");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "staff"] });
      setDeleteTarget(null);
      toast({ title: "Staff member removed successfully" });
    },
    onError: (error) => {
      setDeleteTarget(null);
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const getRoleBadge = (roleName: string) => {
    const colorClass = ROLE_COLORS[roleName.toLowerCase()] || "";
    if (colorClass) {
      return <Badge className={colorClass}>{roleName.charAt(0).toUpperCase() + roleName.slice(1)}</Badge>;
    }
    return <Badge variant="outline">{roleName}</Badge>;
  };

  const availableRoleNames = useMemo(() => {
    const names = new Set<string>();
    staff?.forEach((s) => s.roleName && names.add(s.roleName.toLowerCase()));
    rolesData?.forEach((r) => r.name && names.add(r.name.toLowerCase()));
    return Array.from(names);
  }, [staff, rolesData]);

  const filteredStaff = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (staff || []).filter((m) => {
      if (roleFilter !== "all" && m.roleName.toLowerCase() !== roleFilter) return false;
      if (statusFilter === "active" && !m.isActive) return false;
      if (statusFilter === "inactive" && m.isActive) return false;
      if (!q) return true;
      const fullName = `${m.firstName} ${m.lastName}`.toLowerCase();
      return fullName.includes(q) || m.email.toLowerCase().includes(q);
    });
  }, [staff, searchQuery, roleFilter, statusFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "Team & Guests" }, { label: "Staff" }]}
        title={<span data-testid="text-page-title">Staff Directory</span>}
        description="Manage team members, roles, and access permissions"
        badge={
          staff ? (
            <Badge variant="secondary" className="tabular-nums no-default-active-elevate">
              {staff.length} {staff.length === 1 ? "member" : "members"}
            </Badge>
          ) : undefined
        }
        actions={
          <>
            {rolesData && rolesData.length > 0 && (
              <Button variant="outline" onClick={() => setRolesDialogOpen(true)} data-testid="button-view-roles">
                <KeyRound className="h-4 w-4" />
                Role Permissions
              </Button>
            )}
            <Button onClick={() => setDialogOpen(true)} data-testid="button-add-staff">
              <Plus className="h-4 w-4" />
              Add Staff
            </Button>
          </>
        }
      />

      {/* Search & Filters */}
      {staff && staff.length > 0 && (
        <div className="flex flex-col gap-3 rounded-xl border bg-card p-3 shadow-2xs">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                type="search"
                placeholder="Search staff by name or email..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 h-9 bg-background"
                data-testid="input-search-staff"
              />
            </div>
            <div className="flex items-center gap-1.5">
              {(["all", "active", "inactive"] as const).map((st) => (
                <Button
                  key={st}
                  type="button"
                  size="sm"
                  variant={statusFilter === st ? "default" : "outline"}
                  className="h-8 capitalize text-xs"
                  onClick={() => setStatusFilter(st)}
                >
                  {st}
                </Button>
              ))}
            </div>
          </div>

          {availableRoleNames.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={roleFilter === "all" ? "secondary" : "ghost"}
                className="h-7 text-xs"
                onClick={() => setRoleFilter("all")}
              >
                All Roles
              </Button>
              {availableRoleNames.map((roleName) => (
                <Button
                  key={roleName}
                  type="button"
                  size="sm"
                  variant={roleFilter === roleName ? "secondary" : "ghost"}
                  className="h-7 text-xs capitalize"
                  onClick={() => setRoleFilter(roleName)}
                >
                  {roleName}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}

      {isLoading ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Card key={i}>
              <CardHeader>
                <Skeleton className="h-12 w-12 rounded-full" />
                <Skeleton className="h-4 w-24 mt-2" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-4 w-full" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : filteredStaff.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filteredStaff.map((member) => (
            <Card key={member.id} data-testid={`card-staff-${member.id}`}>
              <CardHeader className="flex flex-row items-start gap-4">
                <Avatar className="h-12 w-12">
                  <AvatarFallback>
                    {member.firstName?.charAt(0)}
                    {member.lastName?.charAt(0)}
                  </AvatarFallback>
                </Avatar>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <CardTitle className="text-lg">
                      {member.firstName} {member.lastName}
                    </CardTitle>
                    {member.isDefault && (
                      <Badge variant="secondary" className="text-xs" data-testid={`badge-default-${member.id}`}>
                        <Shield className="h-3 w-3 mr-1" />
                        Default
                      </Badge>
                    )}
                    {member.userId === user?.id && (
                      <Badge variant="outline" className="text-xs" data-testid={`badge-you-${member.id}`}>
                        You
                      </Badge>
                    )}
                  </div>
                  <CardDescription className="flex items-center gap-1 mt-1">
                    <Mail className="h-3 w-3 shrink-0" />
                    <span className="truncate">{member.email}</span>
                  </CardDescription>
                </div>
              </CardHeader>
              <CardContent>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    {getRoleBadge(member.roleName)}
                    {!member.isActive && (
                      <Badge variant="secondary">Inactive</Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    {isCurrentUserDefault && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setEditTarget(member)}
                        data-testid={`button-edit-staff-${member.id}`}
                      >
                        <Pencil className="h-4 w-4 text-muted-foreground" />
                      </Button>
                    )}
                    {!member.isDefault && member.userId !== user?.id && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setDeleteTarget(member)}
                        data-testid={`button-delete-staff-${member.id}`}
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : staff && staff.length > 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12 text-center">
            <Search className="h-10 w-10 text-muted-foreground/50" />
            <h3 className="mt-3 text-base font-medium">No matching staff members</h3>
            <p className="text-sm text-muted-foreground mt-1">Try adjusting your search or role/status filters.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <Users className="h-12 w-12 text-muted-foreground" />
            <h3 className="mt-4 text-lg font-medium">No staff members yet</h3>
            <p className="text-muted-foreground">Add your first staff member to get started.</p>
            <Button className="mt-4" onClick={() => setDialogOpen(true)} data-testid="button-add-first-staff">
              <Plus className="mr-2 h-4 w-4" />
              Add Staff
            </Button>
          </CardContent>
        </Card>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Staff Member</DialogTitle>
            <DialogDescription>Create a new staff account for your restaurant.</DialogDescription>
          </DialogHeader>
          <Form {...form}>
            <form onSubmit={form.handleSubmit((data) => createStaffMutation.mutate(data))} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField
                  control={form.control}
                  name="firstName"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>First Name</FormLabel>
                      <FormControl>
                        <Input placeholder="John" data-testid="input-staff-firstname" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="lastName"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Last Name</FormLabel>
                      <FormControl>
                        <Input placeholder="Doe" data-testid="input-staff-lastname" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={form.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Email</FormLabel>
                    <FormControl>
                      <Input type="email" placeholder="john@restaurant.com" data-testid="input-staff-email" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Password</FormLabel>
                    <FormControl>
                      <PasswordInput placeholder="Min 8 characters" data-testid="input-staff-password" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="roleId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Role</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger data-testid="select-staff-role">
                          <SelectValue placeholder="Select role" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {(rolesData || []).map((role) => (
                          <SelectItem key={role.id} value={role.id}>
                            <span className="font-medium capitalize">{role.name}</span>
                            {role.description && (
                              <span className="text-xs text-muted-foreground ml-2">- {role.description}</span>
                            )}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={createStaffMutation.isPending} data-testid="button-save-staff">
                  {createStaffMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Add Staff
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editTarget} onOpenChange={(open) => { if (!open) { setEditTarget(null); editForm.reset(); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Staff Member</DialogTitle>
            <DialogDescription>
              Update {editTarget?.firstName} {editTarget?.lastName}'s account details.
            </DialogDescription>
          </DialogHeader>
          <Form {...editForm}>
            <form onSubmit={editForm.handleSubmit((data) => editTarget && updateStaffMutation.mutate({ staffId: editTarget.id, data }))} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField
                  control={editForm.control}
                  name="firstName"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>First Name</FormLabel>
                      <FormControl>
                        <Input placeholder="John" data-testid="input-edit-firstname" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={editForm.control}
                  name="lastName"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Last Name</FormLabel>
                      <FormControl>
                        <Input placeholder="Doe" data-testid="input-edit-lastname" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <FormField
                control={editForm.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Email</FormLabel>
                    <FormControl>
                      <Input type="email" placeholder="john@restaurant.com" data-testid="input-edit-email" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={editForm.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>New Password</FormLabel>
                    <FormControl>
                      <PasswordInput placeholder="Leave blank to keep current" data-testid="input-edit-password" {...field} />
                    </FormControl>
                    <FormDescription>Leave empty to keep the current password.</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={editForm.control}
                name="roleId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Role</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger data-testid="select-edit-role">
                          <SelectValue placeholder="Select role" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {(rolesData || []).map((role) => (
                          <SelectItem key={role.id} value={role.id}>
                            <span className="font-medium capitalize">{role.name}</span>
                            {role.description && (
                              <span className="text-xs text-muted-foreground ml-2">- {role.description}</span>
                            )}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => { setEditTarget(null); editForm.reset(); }}>
                  Cancel
                </Button>
                <Button type="submit" disabled={updateStaffMutation.isPending} data-testid="button-update-staff">
                  {updateStaffMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Save Changes
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      <Dialog open={rolesDialogOpen} onOpenChange={setRolesDialogOpen}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Role Permissions Reference</DialogTitle>
            <DialogDescription>
              Read-only overview of capabilities assigned to each restaurant role.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {rolesData?.map((role) => (
              <div key={role.id} className="rounded-xl border p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {getRoleBadge(role.name)}
                    {role.isSystemRole && (
                      <StatusBadge tone="neutral" dot={false}>System Role</StatusBadge>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {role.permissions?.includes("*")
                      ? "Full Access (*)"
                      : `${role.permissions?.length || 0} permissions`}
                  </span>
                </div>
                {role.description && (
                  <p className="text-xs text-muted-foreground">{role.description}</p>
                )}
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {role.permissions?.map((perm) => (
                    <Badge key={perm} variant="outline" className="text-[11px] font-mono no-default-active-elevate">
                      {perm}
                    </Badge>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRolesDialogOpen(false)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Staff Member</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to remove {deleteTarget?.firstName} {deleteTarget?.lastName} from your restaurant? This will revoke their access. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-delete">Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && deleteStaffMutation.mutate(deleteTarget.id)}
              className="bg-destructive text-destructive-foreground"
              data-testid="button-confirm-delete"
            >
              {deleteStaffMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
              ) : (
                <Trash2 className="h-4 w-4 mr-2" />
              )}
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
