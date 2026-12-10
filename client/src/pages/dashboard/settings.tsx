import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { PageHeader } from "@/components/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  CreditCard,
  QrCode,
  Layers,
  Loader2,
  Settings2,
  CheckCircle,
  AlertCircle,
  Eye,
  EyeOff,
  Trash2,
  Palette,
  Store,
  Plus,
  X,
  Smartphone,
  Ban,
  Zap,
} from "lucide-react";
import { SiStripe, SiPaypal, SiRazorpay } from "react-icons/si";

interface CredentialInfo {
  configured?: boolean;
  secretKey?: string;
  publishableKey?: string;
  webhookSecret?: string;
  clientId?: string;
  clientSecret?: string;
  keyId?: string;
  keySecret?: string;
  mode?: string;
}

import QrThemePicker, { QrTemplate, ThemeColors } from "./qr-theme-picker";

interface RestaurantSettings {
  cashPaymentsEnabled: boolean;
  onlinePaymentsEnabled: boolean;
  stripeEnabled: boolean;
  razorpayEnabled: boolean;
  paypalEnabled: boolean;
  upiEnabled: boolean;
  splitBillingEnabled: boolean;
  qrOrderingMode: "AUTO" | "MANUAL";
  qrTemplate: QrTemplate;
  qrThemeColors: ThemeColors | null;
  defaultMenuId: string | null;
  stripeCredentials: CredentialInfo;
  paypalCredentials: CredentialInfo;
  razorpayCredentials: CredentialInfo;
  providerStatus: {
    stripe: "not_configured" | "credentials_configured" | "verification_required" | "active" | "disabled";
    razorpay: "not_configured" | "credentials_configured" | "verification_required" | "active" | "disabled";
    paypal: "not_configured" | "credentials_configured" | "verification_required" | "active" | "disabled";
    upi: "not_configured" | "credentials_configured" | "verification_required" | "active" | "disabled";
    cash: "active" | "disabled";
  };
}

export default function SettingsPage() {
  const { accessToken, user, refreshUser } = useAuth();
  const { toast } = useToast();
  const restaurantId = user?.restaurantId;

  const [stripeDialogOpen, setStripeDialogOpen] = useState(false);
  const [paypalDialogOpen, setPaypalDialogOpen] = useState(false);
  const [razorpayDialogOpen, setRazorpayDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState<"stripe" | "paypal" | "razorpay" | null>(null);

  const [stripeSecretKey, setStripeSecretKey] = useState("");
  const [stripePublishableKey, setStripePublishableKey] = useState("");
  const [stripeWebhookSecret, setStripeWebhookSecret] = useState("");
  const [showStripeSecret, setShowStripeSecret] = useState(false);

  const [paypalClientId, setPaypalClientId] = useState("");
  const [paypalClientSecret, setPaypalClientSecret] = useState("");
  const [paypalMode, setPaypalMode] = useState<"sandbox" | "live">("sandbox");
  const [showPaypalSecret, setShowPaypalSecret] = useState(false);

  const [razorpayKeyId, setRazorpayKeyId] = useState("");
  const [razorpayKeySecret, setRazorpayKeySecret] = useState("");
  const [showRazorpaySecret, setShowRazorpaySecret] = useState(false);

  // Restaurant info form state
  const [infoForm, setInfoForm] = useState({
    address: "",
    city: "",
    phone: "",
    email: "",
    description: "",
  });
  const [openingHours, setOpeningHours] = useState<{ day: string; hours: string }[]>([]);
  const [infoLoaded, setInfoLoaded] = useState(false);

  const { data: settingsData, isLoading } = useQuery<{
    settings: Record<string, unknown>;
    features: Record<string, boolean>;
    paymentConfig?: any;
  }>({
    queryKey: ["/api/restaurants", restaurantId, "settings"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/settings`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch settings");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  const pConfig = settingsData?.paymentConfig;

  const settings: RestaurantSettings = {
    cashPaymentsEnabled: pConfig?.cashPaymentsEnabled ?? (
      settingsData?.settings?.cash_payments_enabled !== undefined
        ? (settingsData?.settings?.cash_payments_enabled === "true" || settingsData?.settings?.cash_payments_enabled === true)
        : (settingsData?.settings?.counter_payments_enabled === "true" || settingsData?.settings?.counter_payments_enabled === true || true)
    ),
    onlinePaymentsEnabled: pConfig?.onlinePaymentsEnabled ?? (
      settingsData?.settings?.online_payments_enabled === "true" || settingsData?.settings?.online_payments_enabled === true
    ),
    stripeEnabled: pConfig?.stripeEnabled ?? (
      settingsData?.settings?.stripe_enabled === "true" || settingsData?.settings?.stripe_enabled === true
    ),
    razorpayEnabled: pConfig?.razorpayEnabled ?? (
      settingsData?.settings?.razorpay_enabled === "true" || settingsData?.settings?.razorpay_enabled === true
    ),
    paypalEnabled: pConfig?.paypalEnabled ?? (
      settingsData?.settings?.paypal_enabled === "true" || settingsData?.settings?.paypal_enabled === true
    ),
    upiEnabled: pConfig?.upiEnabled ?? (
      settingsData?.settings?.upi_enabled === "true" || settingsData?.settings?.upi_enabled === true
    ),
    splitBillingEnabled: settingsData?.settings?.split_billing_enabled === "true" || settingsData?.settings?.split_billing_enabled === true,
    qrOrderingMode: (settingsData?.settings?.qr_ordering_mode as "AUTO" | "MANUAL") || "AUTO",
    qrTemplate: ((settingsData?.settings?.qr_template as QrTemplate) || "luxe-dark"),
    qrThemeColors: (settingsData?.settings?.qr_theme_colors as ThemeColors) ?? null,
    defaultMenuId: settingsData?.settings?.default_menu_id as string | null,
    stripeCredentials: (settingsData?.settings?.stripe_credentials as CredentialInfo) || { configured: false },
    paypalCredentials: (settingsData?.settings?.paypal_credentials as CredentialInfo) || { configured: false },
    razorpayCredentials: (settingsData?.settings?.razorpay_credentials as CredentialInfo) || { configured: false },
    providerStatus: {
      stripe: pConfig?.providers?.stripe?.status || (settingsData?.settings?.stripe_credentials ? "credentials_configured" : "not_configured"),
      razorpay: pConfig?.providers?.razorpay?.status || (settingsData?.settings?.razorpay_credentials ? "credentials_configured" : "not_configured"),
      paypal: pConfig?.providers?.paypal?.status || (settingsData?.settings?.paypal_credentials ? "credentials_configured" : "not_configured"),
      upi: pConfig?.providers?.upi?.status || "not_configured",
      cash: pConfig?.providers?.cash?.status || "active",
    },
  };

  const updateSettingMutation = useMutation({
    mutationFn: async ({ key, value }: { key: string; value: string }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/settings/${key}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify({ value }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || errData.error || "Failed to update settings");
      }
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "settings"] });
      const paymentKeys = [
        "cash_payments_enabled",
        "counter_payments_enabled",
        "online_payments_enabled",
        "stripe_enabled",
        "razorpay_enabled",
        "paypal_enabled",
        "upi_enabled",
      ];
      if (paymentKeys.includes(variables.key)) {
        refreshUser();
      }
      toast({ title: "Settings updated successfully" });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const saveColorsMutation = useMutation({
    mutationFn: async ({ theme, colors }: { theme: QrTemplate; colors: ThemeColors }) => {
      // Save theme selection
      await fetch(`/api/restaurants/${restaurantId}/settings/qr_template`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        credentials: "include",
        body: JSON.stringify({ value: theme }),
      });
      // Save colors as JSON object (jsonb column accepts objects, not strings)
      const res = await fetch(`/api/restaurants/${restaurantId}/settings/qr_theme_colors`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        credentials: "include",
        body: JSON.stringify({ value: colors }),  // ✅ send the object directly
      });
      if (!res.ok) throw new Error("Failed to save theme colors");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "settings"] });
      toast({ title: "Theme colors saved", description: "Your QR ordering page has been updated." });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  // Fetch restaurant info
  const { data: infoData } = useQuery<{ restaurant: { address?: string; city?: string; phone?: string; email?: string; description?: string; openingHours?: { day: string; hours: string }[] } }>({
    queryKey: ["/api/restaurants", restaurantId, "info"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/info`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch restaurant info");
      return res.json();
    },
    enabled: !!accessToken && !!restaurantId,
  });

  // Populate form once data loads
  useEffect(() => {
    if (infoData && !infoLoaded) {
      const r = infoData.restaurant;
      setInfoForm({
        address: r.address || "",
        city: r.city || "",
        phone: r.phone || "",
        email: r.email || "",
        description: r.description || "",
      });
      setOpeningHours(r.openingHours || []);
      setInfoLoaded(true);
    }
  }, [infoData, infoLoaded]);

  const saveInfoMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/info`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        credentials: "include",
        body: JSON.stringify({ ...infoForm, openingHours }),
      });
      if (!res.ok) throw new Error("Failed to save restaurant info");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "info"] });
      toast({ title: "Restaurant info saved successfully" });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const saveCredentialsMutation = useMutation({
    mutationFn: async ({ provider, data }: { provider: string; data: Record<string, string> }) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/payment-credentials/${provider}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const error = await res.json().catch(() => ({}));
        throw new Error(error.message || error.error || "Failed to save credentials");
      }
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "settings"] });
      const provName = variables.provider === "stripe" ? "Stripe" : variables.provider === "paypal" ? "PayPal" : "Razorpay";
      toast({ title: `${provName} credentials saved successfully` });
      if (variables.provider === "stripe") {
        setStripeDialogOpen(false);
        resetStripeForm();
      } else if (variables.provider === "paypal") {
        setPaypalDialogOpen(false);
        resetPaypalForm();
      } else {
        setRazorpayDialogOpen(false);
        resetRazorpayForm();
      }
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const deleteCredentialsMutation = useMutation({
    mutationFn: async (provider: string) => {
      const res = await fetch(`/api/restaurants/${restaurantId}/payment-credentials/${provider}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) {
        const error = await res.json().catch(() => ({}));
        throw new Error(error.message || error.error || "Failed to remove credentials");
      }
      return res.json();
    },
    onSuccess: (_data, provider) => {
      queryClient.invalidateQueries({ queryKey: ["/api/restaurants", restaurantId, "settings"] });
      const provName = provider === "stripe" ? "Stripe" : provider === "paypal" ? "PayPal" : "Razorpay";
      toast({ title: `${provName} credentials removed` });
      setDeleteDialogOpen(null);
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const resetStripeForm = () => {
    setStripeSecretKey("");
    setStripePublishableKey("");
    setStripeWebhookSecret("");
    setShowStripeSecret(false);
  };

  const resetPaypalForm = () => {
    setPaypalClientId("");
    setPaypalClientSecret("");
    setPaypalMode("sandbox");
    setShowPaypalSecret(false);
  };

  const resetRazorpayForm = () => {
    setRazorpayKeyId("");
    setRazorpayKeySecret("");
    setShowRazorpaySecret(false);
  };

  const handleToggle = (key: string, value: boolean) => {
    updateSettingMutation.mutate({ key, value: value.toString() });
  };

  const handleQrModeChange = (value: "AUTO" | "MANUAL") => {
    updateSettingMutation.mutate({ key: "qr_ordering_mode", value });
  };


  const handleSaveStripe = () => {
    if (!stripeSecretKey.trim() || !stripePublishableKey.trim()) {
      toast({ title: "Error", description: "Secret Key and Publishable Key are required", variant: "destructive" });
      return;
    }
    saveCredentialsMutation.mutate({
      provider: "stripe",
      data: {
        secretKey: stripeSecretKey.trim(),
        publishableKey: stripePublishableKey.trim(),
        ...(stripeWebhookSecret.trim() ? { webhookSecret: stripeWebhookSecret.trim() } : {}),
      },
    });
  };

  const handleSavePaypal = () => {
    if (!paypalClientId.trim() || !paypalClientSecret.trim()) {
      toast({ title: "Error", description: "Client ID and Client Secret are required", variant: "destructive" });
      return;
    }
    saveCredentialsMutation.mutate({
      provider: "paypal",
      data: {
        clientId: paypalClientId.trim(),
        clientSecret: paypalClientSecret.trim(),
        mode: paypalMode,
      },
    });
  };

  const handleSaveRazorpay = () => {
    if (!razorpayKeyId.trim() || !razorpayKeySecret.trim()) {
      toast({ title: "Error", description: "Key ID and Key Secret are required", variant: "destructive" });
      return;
    }
    saveCredentialsMutation.mutate({
      provider: "razorpay",
      data: {
        keyId: razorpayKeyId.trim(),
        keySecret: razorpayKeySecret.trim(),
      },
    });
  };

  const isStripeFeatureEnabled = settingsData?.features?.stripe_payments === true;
  const isPaypalFeatureEnabled = settingsData?.features?.paypal_payments === true;

  if (isLoading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }


  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[{ label: "System" }, { label: "Settings" }]}
        title={<span data-testid="text-page-title">Settings</span>}
        description="Configure restaurant profile, payment gateways, QR branding, and floor operations"
      />

      <Tabs defaultValue="general" className="space-y-6">
        <TabsList className="max-w-full overflow-x-auto justify-start flex-nowrap h-auto p-1">
          <TabsTrigger value="general" data-testid="tab-settings-general">
            <Store className="mr-2 h-4 w-4" />
            General
          </TabsTrigger>
          <TabsTrigger value="payments" data-testid="tab-settings-payments">
            <CreditCard className="mr-2 h-4 w-4" />
            Payments & Gateways
          </TabsTrigger>
          <TabsTrigger value="qr" data-testid="tab-settings-qr">
            <QrCode className="mr-2 h-4 w-4" />
            QR & Branding
          </TabsTrigger>
          <TabsTrigger value="operations" data-testid="tab-settings-operations">
            <Layers className="mr-2 h-4 w-4" />
            Operations
          </TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="mt-0 space-y-6">
        {/* Restaurant Info Card */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Store className="h-5 w-5" />
              Restaurant Information
            </CardTitle>
            <CardDescription>
              This information appears on your QR ordering page for customers.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="info-address">Address</Label>
                <Input
                  id="info-address"
                  placeholder="123 Main Street"
                  value={infoForm.address}
                  onChange={(e) => setInfoForm({ ...infoForm, address: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="info-city">City</Label>
                <Input
                  id="info-city"
                  placeholder="Sydney"
                  value={infoForm.city}
                  onChange={(e) => setInfoForm({ ...infoForm, city: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="info-phone">Phone</Label>
                <Input
                  id="info-phone"
                  placeholder="+1 (555) 000-0000"
                  value={infoForm.phone}
                  onChange={(e) => setInfoForm({ ...infoForm, phone: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="info-email">Email</Label>
                <Input
                  id="info-email"
                  type="email"
                  placeholder="hello@restaurant.com"
                  value={infoForm.email}
                  onChange={(e) => setInfoForm({ ...infoForm, email: e.target.value })}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="info-description">About / Description</Label>
              <Textarea
                id="info-description"
                placeholder="Tell your customers about your restaurant..."
                value={infoForm.description}
                onChange={(e) => setInfoForm({ ...infoForm, description: e.target.value })}
                rows={3}
              />
              <p className="text-xs text-muted-foreground">Shown as "Our Story" on your QR ordering page.</p>
            </div>

            {/* Opening Hours */}
            <div className="space-y-2">
              <Label>Opening Hours</Label>
              <div className="space-y-2">
                {openingHours.map((row, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <Input
                      placeholder="e.g. Monday – Friday"
                      value={row.day}
                      onChange={(e) => {
                        const updated = [...openingHours];
                        updated[i] = { ...updated[i], day: e.target.value };
                        setOpeningHours(updated);
                      }}
                      className="flex-1"
                    />
                    <Input
                      placeholder="e.g. 9:00 AM – 10:00 PM"
                      value={row.hours}
                      onChange={(e) => {
                        const updated = [...openingHours];
                        updated[i] = { ...updated[i], hours: e.target.value };
                        setOpeningHours(updated);
                      }}
                      className="flex-1"
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="text-destructive shrink-0"
                      onClick={() => setOpeningHours(openingHours.filter((_, idx) => idx !== i))}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setOpeningHours([...openingHours, { day: "", hours: "" }])}
              >
                <Plus className="h-3.5 w-3.5 mr-1.5" />
                Add Hours
              </Button>
            </div>

            <div className="flex justify-end">
              <Button
                onClick={() => saveInfoMutation.mutate()}
                disabled={saveInfoMutation.isPending}
              >
                {saveInfoMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Save Info
              </Button>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        <TabsContent value="payments" className="mt-0 space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CreditCard className="h-5 w-5" />
              Payment Settings & Methods
            </CardTitle>
            <CardDescription>
              Configure cash and online payment options for your restaurant. Manage gateway credentials and control customer checkout options.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Main Controls */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold tracking-wide text-foreground uppercase">Main Payment Controls</h3>
              <div className="grid gap-3">
                <div className="flex items-center justify-between p-4 rounded-lg border bg-card">
                  <div className="space-y-0.5">
                    <p className="font-medium text-foreground">Cash Payments</p>
                    <p className="text-sm text-muted-foreground">Accept cash at the counter and staff collection during dining</p>
                  </div>
                  <Switch
                    checked={settings.cashPaymentsEnabled}
                    onCheckedChange={(v) => {
                      handleToggle("cash_payments_enabled", v);
                      handleToggle("counter_payments_enabled", v);
                    }}
                    disabled={updateSettingMutation.isPending}
                    data-testid="switch-cash"
                  />
                </div>

                <div className="flex items-center justify-between p-4 rounded-lg border bg-card">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <p className="font-medium text-foreground">Online Payments (Master Switch)</p>
                      {settings.onlinePaymentsEnabled ? (
                        <Badge className="bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30">Enabled</Badge>
                      ) : (
                        <Badge variant="outline" className="text-amber-600 dark:text-amber-400 border-amber-500/30">Cash-Only Mode</Badge>
                      )}
                    </div>
                    <p className="text-sm text-muted-foreground">
                      Master toggle for customer online/digital payment methods. When disabled, customers and QR orders only offer Cash.
                    </p>
                  </div>
                  <Switch
                    checked={settings.onlinePaymentsEnabled}
                    onCheckedChange={(v) => handleToggle("online_payments_enabled", v)}
                    disabled={updateSettingMutation.isPending}
                    data-testid="switch-online-master"
                  />
                </div>
              </div>

              {!settings.onlinePaymentsEnabled && (
                <div className="rounded-md bg-amber-500/10 border border-amber-500/20 p-3 text-sm text-amber-800 dark:text-amber-300 flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span><strong>Cash-Only Mode Active:</strong> Online payments are currently disabled. Customers placing QR orders will only see Cash. Staff can collect cash at counter/POS.</span>
                </div>
              )}
            </div>

            {/* Online Payment Providers */}
            <div className="space-y-3 pt-2 border-t">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold tracking-wide text-foreground uppercase">Online Payment Providers</h3>
                  <p className="text-xs text-muted-foreground">Configure payment gateways. Provider toggles require valid configuration before enabling.</p>
                </div>
              </div>

              {/* 1. Stripe */}
              <div className="rounded-lg border p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-md bg-[#635BFF]/10 shrink-0">
                      <SiStripe className="h-5 w-5 text-[#635BFF]" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-medium">Stripe Payments</p>
                        {settings.providerStatus.stripe === "active" && (
                          <Badge className="bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Active</Badge>
                        )}
                        {settings.providerStatus.stripe === "disabled" && (
                          <Badge variant="secondary" className="gap-1 text-xs"><Ban className="h-3 w-3" /> Disabled</Badge>
                        )}
                        {settings.providerStatus.stripe === "credentials_configured" && (
                          <Badge className="bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Credentials configured</Badge>
                        )}
                        {settings.providerStatus.stripe === "verification_required" && (
                          <Badge className="bg-yellow-500/15 text-yellow-700 dark:text-yellow-400 border-yellow-500/30 gap-1 text-xs"><AlertCircle className="h-3 w-3" /> Verification required</Badge>
                        )}
                        {settings.providerStatus.stripe === "not_configured" && (
                          <Badge variant="outline" className="text-muted-foreground gap-1 text-xs"><AlertCircle className="h-3 w-3" /> Not configured</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground">Accept credit/debit cards, Apple Pay, and Google Pay via Stripe</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      checked={settings.stripeEnabled && settings.onlinePaymentsEnabled}
                      onCheckedChange={(v) => handleToggle("stripe_enabled", v)}
                      disabled={updateSettingMutation.isPending || !settings.stripeCredentials.configured}
                      data-testid="switch-stripe"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t">
                  <div className="flex items-center gap-2">
                    {settings.stripeCredentials.configured ? (
                      <>
                        <CheckCircle className="h-4 w-4 text-green-500" />
                        <span className="text-sm text-green-600 dark:text-green-400" data-testid="text-stripe-configured">Credentials configured</span>
                        <Badge variant="outline" className="text-xs no-default-active-elevate">
                          {settings.stripeCredentials.publishableKey || ""}
                        </Badge>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-4 w-4 text-orange-500" />
                        <span className="text-sm text-orange-600 dark:text-orange-400" data-testid="text-stripe-not-configured">No credentials configured</span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {settings.stripeCredentials.configured && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        onClick={() => setDeleteDialogOpen("stripe")}
                        data-testid="button-delete-stripe"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        resetStripeForm();
                        setStripeDialogOpen(true);
                      }}
                      data-testid="button-configure-stripe"
                    >
                      <Settings2 className="mr-1.5 h-3.5 w-3.5" />
                      {settings.stripeCredentials.configured ? "Update" : "Configure"}
                    </Button>
                  </div>
                </div>
              </div>

              {/* 2. Razorpay */}
              <div className="rounded-lg border p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-md bg-[#0C2340]/10 shrink-0">
                      <SiRazorpay className="h-5 w-5 text-[#0C2340] dark:text-[#3399CC]" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-medium">Razorpay</p>
                        {settings.providerStatus.razorpay === "active" && (
                          <Badge className="bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Active</Badge>
                        )}
                        {settings.providerStatus.razorpay === "disabled" && (
                          <Badge variant="secondary" className="gap-1 text-xs"><Ban className="h-3 w-3" /> Disabled</Badge>
                        )}
                        {settings.providerStatus.razorpay === "credentials_configured" && (
                          <Badge className="bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Credentials configured</Badge>
                        )}
                        {settings.providerStatus.razorpay === "not_configured" && (
                          <Badge variant="outline" className="text-muted-foreground gap-1 text-xs"><AlertCircle className="h-3 w-3" /> Not configured</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground">Accept cards, NetBanking, and wallets via Razorpay</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      checked={settings.razorpayEnabled && settings.onlinePaymentsEnabled}
                      onCheckedChange={(v) => handleToggle("razorpay_enabled", v)}
                      disabled={updateSettingMutation.isPending || !settings.razorpayCredentials.configured}
                      data-testid="switch-razorpay"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t">
                  <div className="flex items-center gap-2">
                    {settings.razorpayCredentials.configured ? (
                      <>
                        <CheckCircle className="h-4 w-4 text-green-500" />
                        <span className="text-sm text-green-600 dark:text-green-400" data-testid="text-razorpay-configured">Credentials configured</span>
                        <Badge variant="outline" className="text-xs no-default-active-elevate">
                          {settings.razorpayCredentials.keyId || ""}
                        </Badge>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-4 w-4 text-orange-500" />
                        <span className="text-sm text-orange-600 dark:text-orange-400" data-testid="text-razorpay-not-configured">No credentials configured</span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {settings.razorpayCredentials.configured && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        onClick={() => setDeleteDialogOpen("razorpay")}
                        data-testid="button-delete-razorpay"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        resetRazorpayForm();
                        setRazorpayDialogOpen(true);
                      }}
                      data-testid="button-configure-razorpay"
                    >
                      <Settings2 className="mr-1.5 h-3.5 w-3.5" />
                      {settings.razorpayCredentials.configured ? "Update" : "Configure"}
                    </Button>
                  </div>
                </div>
              </div>

              {/* 3. UPI */}
              <div className="rounded-lg border p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-md bg-emerald-500/10 shrink-0">
                      <Zap className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-medium">UPI (Unified Payments Interface)</p>
                        {settings.providerStatus.upi === "active" && (
                          <Badge className="bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Active</Badge>
                        )}
                        {settings.providerStatus.upi === "disabled" && (
                          <Badge variant="secondary" className="gap-1 text-xs"><Ban className="h-3 w-3" /> Disabled</Badge>
                        )}
                        {settings.providerStatus.upi === "not_configured" && (
                          <Badge variant="outline" className="text-muted-foreground gap-1 text-xs"><AlertCircle className="h-3 w-3" /> Not configured</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground">
                        Instant UPI payment apps (GPay, PhonePe, Paytm). Supported automatically through your configured Razorpay or Stripe account.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      checked={settings.upiEnabled && settings.onlinePaymentsEnabled}
                      onCheckedChange={(v) => handleToggle("upi_enabled", v)}
                      disabled={updateSettingMutation.isPending || (!settings.razorpayCredentials.configured && !settings.stripeCredentials.configured)}
                      data-testid="switch-upi"
                    />
                  </div>
                </div>
                <div className="pt-2 border-t text-xs text-muted-foreground">
                  {settings.razorpayCredentials.configured || settings.stripeCredentials.configured ? (
                    <span className="text-green-600 dark:text-green-400 flex items-center gap-1.5">
                      <CheckCircle className="h-3.5 w-3.5 text-green-500" />
                      UPI enabled through {settings.razorpayCredentials.configured ? "Razorpay" : "Stripe"} gateway.
                    </span>
                  ) : (
                    <span>Configure Razorpay or Stripe credentials above to activate UPI checkout.</span>
                  )}
                </div>
              </div>

              {/* 4. PayPal */}
              <div className="rounded-lg border p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-md bg-[#003087]/10 shrink-0">
                      <SiPaypal className="h-5 w-5 text-[#003087]" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-medium">PayPal Payments</p>
                        {settings.providerStatus.paypal === "active" && (
                          <Badge className="bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Active</Badge>
                        )}
                        {settings.providerStatus.paypal === "disabled" && (
                          <Badge variant="secondary" className="gap-1 text-xs"><Ban className="h-3 w-3" /> Disabled</Badge>
                        )}
                        {settings.providerStatus.paypal === "credentials_configured" && (
                          <Badge className="bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-500/30 gap-1 text-xs"><CheckCircle className="h-3 w-3" /> Credentials configured</Badge>
                        )}
                        {settings.providerStatus.paypal === "not_configured" && (
                          <Badge variant="outline" className="text-muted-foreground gap-1 text-xs"><AlertCircle className="h-3 w-3" /> Not configured</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground">Accept payments internationally via PayPal</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      checked={settings.paypalEnabled && settings.onlinePaymentsEnabled}
                      onCheckedChange={(v) => handleToggle("paypal_enabled", v)}
                      disabled={updateSettingMutation.isPending || !settings.paypalCredentials.configured}
                      data-testid="switch-paypal"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t">
                  <div className="flex items-center gap-2">
                    {settings.paypalCredentials.configured ? (
                      <>
                        <CheckCircle className="h-4 w-4 text-green-500" />
                        <span className="text-sm text-green-600 dark:text-green-400" data-testid="text-paypal-configured">Credentials configured</span>
                        <Badge variant="outline" className="text-xs no-default-active-elevate">
                          {settings.paypalCredentials.mode === "live" ? "Live" : "Sandbox"}
                        </Badge>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-4 w-4 text-orange-500" />
                        <span className="text-sm text-orange-600 dark:text-orange-400" data-testid="text-paypal-not-configured">No credentials configured</span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {settings.paypalCredentials.configured && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        onClick={() => setDeleteDialogOpen("paypal")}
                        data-testid="button-delete-paypal"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        resetPaypalForm();
                        if (settings.paypalCredentials.configured && settings.paypalCredentials.mode) {
                          setPaypalMode(settings.paypalCredentials.mode as "sandbox" | "live");
                        }
                        setPaypalDialogOpen(true);
                      }}
                      data-testid="button-configure-paypal"
                    >
                      <Settings2 className="mr-1.5 h-3.5 w-3.5" />
                      {settings.paypalCredentials.configured ? "Update" : "Configure"}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
        </TabsContent>

        <TabsContent value="operations" className="mt-0 space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Layers className="h-5 w-5" />
              Split Billing
            </CardTitle>
            <CardDescription>
              Allow customers to split bills when paying.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between p-4 rounded-lg border">
              <div>
                <p className="font-medium">Enable Split Billing</p>
                <p className="text-sm text-muted-foreground">
                  Customers can split their bill by items, amount, or equally
                </p>
              </div>
              <Switch
                checked={settings?.splitBillingEnabled ?? false}
                onCheckedChange={(v) => handleToggle("split_billing_enabled", v)}
                disabled={updateSettingMutation.isPending}
                data-testid="switch-split-billing"
              />
            </div>
          </CardContent>
        </Card>

        <OnlineOrderingSettingsCard restaurantId={restaurantId} accessToken={accessToken} />
        </TabsContent>

        <TabsContent value="qr" className="mt-0 space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <QrCode className="h-5 w-5" />
              QR Ordering Mode
            </CardTitle>
            <CardDescription>
              Configure how customers select their table when ordering via QR code.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between p-4 rounded-lg border">
              <div className="flex-1">
                <p className="font-medium">Table Selection Mode</p>
                <p className="text-sm text-muted-foreground">
                  AUTO: Table is determined by QR code. MANUAL: Customer selects table.
                </p>
              </div>
              <Select
                value={settings?.qrOrderingMode ?? "AUTO"}
                onValueChange={handleQrModeChange}
                disabled={updateSettingMutation.isPending}
              >
                <SelectTrigger className="w-32" data-testid="select-qr-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="AUTO">AUTO</SelectItem>
                  <SelectItem value="MANUAL">MANUAL</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Palette className="h-5 w-5" />
              QR Ordering Theme
            </CardTitle>
            <CardDescription>
              Choose your QR ordering page theme and customize its colors.
              Click a theme to activate it and open the color editor.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <QrThemePicker
              currentTheme={settings.qrTemplate}
              currentColors={settings.qrThemeColors}
              onSelectTheme={(theme) =>
                updateSettingMutation.mutate({ key: "qr_template", value: theme })
              }
              onSaveColors={(theme, colors) =>
                saveColorsMutation.mutate({ theme, colors })
              }
              isSavingTheme={updateSettingMutation.isPending}
              isSavingColors={saveColorsMutation.isPending}
            />
          </CardContent>
        </Card>
        </TabsContent>
      </Tabs>

      {updateSettingMutation.isPending && (
        <div className="fixed bottom-4 right-4 flex items-center gap-2 rounded-lg bg-card border p-4 shadow-lg">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span className="text-sm">Saving...</span>
        </div>
      )}

      <Dialog open={stripeDialogOpen} onOpenChange={(open: boolean) => {
        setStripeDialogOpen(open);
        if (!open) resetStripeForm();
      }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <SiStripe className="h-5 w-5 text-[#635BFF]" />
              {settings.stripeCredentials.configured ? "Update Stripe Credentials" : "Configure Stripe"}
            </DialogTitle>
            <DialogDescription>
              Enter your Stripe API keys to accept card payments. You can find these in your
              Stripe Dashboard under Developers &gt; API keys.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {settings.stripeCredentials.configured && (
              <div className="rounded-md bg-muted p-3 text-sm space-y-1">
                <p className="font-medium">Current credentials:</p>
                <p className="text-muted-foreground">Publishable Key: {settings.stripeCredentials.publishableKey}</p>
                <p className="text-muted-foreground">Secret Key: {settings.stripeCredentials.secretKey}</p>
                {settings.stripeCredentials.webhookSecret && (
                  <p className="text-muted-foreground">Webhook Secret: {settings.stripeCredentials.webhookSecret}</p>
                )}
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="stripe-publishable-key">
                Publishable Key <span className="text-destructive">*</span>
              </label>
              <Input
                id="stripe-publishable-key"
                placeholder="pk_test_..."
                value={stripePublishableKey}
                onChange={(e) => setStripePublishableKey(e.target.value)}
                data-testid="input-stripe-publishable-key"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="stripe-secret-key">
                Secret Key <span className="text-destructive">*</span>
              </label>
              <div className="relative">
                <Input
                  id="stripe-secret-key"
                  type={showStripeSecret ? "text" : "password"}
                  placeholder="sk_test_..."
                  value={stripeSecretKey}
                  onChange={(e) => setStripeSecretKey(e.target.value)}
                  data-testid="input-stripe-secret-key"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="absolute right-0 top-0"
                  onClick={() => setShowStripeSecret(!showStripeSecret)}
                  data-testid="button-toggle-stripe-secret"
                >
                  {showStripeSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="stripe-webhook-secret">
                Webhook Secret <span className="text-muted-foreground text-xs">(optional)</span>
              </label>
              <Input
                id="stripe-webhook-secret"
                placeholder="whsec_..."
                value={stripeWebhookSecret}
                onChange={(e) => setStripeWebhookSecret(e.target.value)}
                data-testid="input-stripe-webhook-secret"
              />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setStripeDialogOpen(false)} data-testid="button-cancel-stripe">
              Cancel
            </Button>
            <Button
              onClick={handleSaveStripe}
              disabled={saveCredentialsMutation.isPending || !stripeSecretKey.trim() || !stripePublishableKey.trim()}
              data-testid="button-save-stripe"
            >
              {saveCredentialsMutation.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : null}
              Save Credentials
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={paypalDialogOpen} onOpenChange={(open: boolean) => {
        setPaypalDialogOpen(open);
        if (!open) resetPaypalForm();
      }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <SiPaypal className="h-5 w-5 text-[#003087]" />
              {settings.paypalCredentials.configured ? "Update PayPal Credentials" : "Configure PayPal"}
            </DialogTitle>
            <DialogDescription>
              Enter your PayPal API credentials. You can find these in your PayPal Developer
              Dashboard under Apps & Credentials.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {settings.paypalCredentials.configured && (
              <div className="rounded-md bg-muted p-3 text-sm space-y-1">
                <p className="font-medium">Current credentials:</p>
                <p className="text-muted-foreground">Client ID: {settings.paypalCredentials.clientId}</p>
                <p className="text-muted-foreground">Client Secret: {settings.paypalCredentials.clientSecret}</p>
                <p className="text-muted-foreground">Mode: {settings.paypalCredentials.mode === "live" ? "Live" : "Sandbox"}</p>
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="paypal-client-id">
                Client ID <span className="text-destructive">*</span>
              </label>
              <Input
                id="paypal-client-id"
                placeholder="Your PayPal Client ID"
                value={paypalClientId}
                onChange={(e) => setPaypalClientId(e.target.value)}
                data-testid="input-paypal-client-id"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="paypal-client-secret">
                Client Secret <span className="text-destructive">*</span>
              </label>
              <div className="relative">
                <Input
                  id="paypal-client-secret"
                  type={showPaypalSecret ? "text" : "password"}
                  placeholder="Your PayPal Client Secret"
                  value={paypalClientSecret}
                  onChange={(e) => setPaypalClientSecret(e.target.value)}
                  data-testid="input-paypal-client-secret"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="absolute right-0 top-0"
                  onClick={() => setShowPaypalSecret(!showPaypalSecret)}
                  data-testid="button-toggle-paypal-secret"
                >
                  {showPaypalSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="paypal-mode">Mode</label>
              <Select value={paypalMode} onValueChange={(v) => setPaypalMode(v as "sandbox" | "live")}>
                <SelectTrigger data-testid="select-paypal-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sandbox">Sandbox (Testing)</SelectItem>
                  <SelectItem value="live">Live (Production)</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Use Sandbox for testing. Switch to Live when ready to accept real payments.
              </p>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setPaypalDialogOpen(false)} data-testid="button-cancel-paypal">
              Cancel
            </Button>
            <Button
              onClick={handleSavePaypal}
              disabled={saveCredentialsMutation.isPending || !paypalClientId.trim() || !paypalClientSecret.trim()}
              data-testid="button-save-paypal"
            >
              {saveCredentialsMutation.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : null}
              Save Credentials
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={razorpayDialogOpen} onOpenChange={(open: boolean) => {
        setRazorpayDialogOpen(open);
        if (!open) resetRazorpayForm();
      }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <SiRazorpay className="h-5 w-5 text-[#0C2340] dark:text-[#3399CC]" />
              {settings.razorpayCredentials.configured ? "Update Razorpay Credentials" : "Configure Razorpay"}
            </DialogTitle>
            <DialogDescription>
              Enter your Razorpay API Key ID and Key Secret. You can find these in your Razorpay Dashboard under Settings &gt; API Keys.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {settings.razorpayCredentials.configured && (
              <div className="rounded-md bg-muted p-3 text-sm space-y-1">
                <p className="font-medium">Current credentials:</p>
                <p className="text-muted-foreground">Key ID: {settings.razorpayCredentials.keyId}</p>
                <p className="text-muted-foreground">Key Secret: ••••••••</p>
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="razorpay-key-id">
                Key ID <span className="text-destructive">*</span>
              </label>
              <Input
                id="razorpay-key-id"
                placeholder="rzp_test_..."
                value={razorpayKeyId}
                onChange={(e) => setRazorpayKeyId(e.target.value)}
                data-testid="input-razorpay-key-id"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="razorpay-key-secret">
                Key Secret <span className="text-destructive">*</span>
              </label>
              <div className="relative">
                <Input
                  id="razorpay-key-secret"
                  type={showRazorpaySecret ? "text" : "password"}
                  placeholder="Your Razorpay Key Secret"
                  value={razorpayKeySecret}
                  onChange={(e) => setRazorpayKeySecret(e.target.value)}
                  data-testid="input-razorpay-key-secret"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="absolute right-0 top-0"
                  onClick={() => setShowRazorpaySecret(!showRazorpaySecret)}
                  data-testid="button-toggle-razorpay-secret"
                >
                  {showRazorpaySecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setRazorpayDialogOpen(false)} data-testid="button-cancel-razorpay">
              Cancel
            </Button>
            <Button
              onClick={handleSaveRazorpay}
              disabled={saveCredentialsMutation.isPending || !razorpayKeyId.trim() || !razorpayKeySecret.trim()}
              data-testid="button-save-razorpay"
            >
              {saveCredentialsMutation.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : null}
              Save Credentials
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteDialogOpen} onOpenChange={(open: boolean) => {
        if (!open) setDeleteDialogOpen(null);
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Remove {deleteDialogOpen === "stripe" ? "Stripe" : deleteDialogOpen === "paypal" ? "PayPal" : "Razorpay"} Credentials
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to remove the {deleteDialogOpen === "stripe" ? "Stripe" : deleteDialogOpen === "paypal" ? "PayPal" : "Razorpay"} credentials?
              You will need to re-enter them to accept payments through this provider.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setDeleteDialogOpen(null)} data-testid="button-cancel-delete-creds">
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => deleteDialogOpen && deleteCredentialsMutation.mutate(deleteDialogOpen)}
              disabled={deleteCredentialsMutation.isPending}
              data-testid="button-confirm-delete-creds"
            >
              {deleteCredentialsMutation.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="mr-2 h-4 w-4" />
              )}
              Remove Credentials
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function OnlineOrderingSettingsCard({
  restaurantId,
  accessToken,
}: {
  restaurantId?: string | null;
  accessToken?: string | null;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState({
    enabled: true,
    pickupEnabled: true,
    deliveryEnabled: true,
    deliveryFee: "0.00",
    minDeliveryOrder: "0.00",
    estimatedPrepMinutes: 20,
    operatingHoursEnabled: false,
    openTime: "09:00",
    closeTime: "22:00",
    cutoffMinutesBeforeClose: 15,
    schedulingEnabled: true,
  });

  const { data } = useQuery<{
    config: typeof form;
  }>({
    queryKey: ["/api/restaurants", restaurantId, "online-ordering", "settings"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/online-ordering/settings`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load online ordering settings");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: analyticsData } = useQuery<{
    days: number;
    currency: string;
    analytics: {
      totalOrders: number;
      pickupOrders: number;
      deliveryOrders: number;
      scheduledOrders: number;
      pickupRevenue: string;
      deliveryRevenue: string;
      totalRevenue: string;
    };
  }>({
    queryKey: ["/api/restaurants", restaurantId, "online-ordering", "analytics"],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/online-ordering/analytics?days=30`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load online ordering analytics");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  useEffect(() => {
    if (data?.config) {
      setForm((prev) => ({ ...prev, ...data.config }));
    }
  }, [data]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/online-ordering/settings`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "include",
        body: JSON.stringify(form),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to save settings");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/restaurants", restaurantId, "online-ordering", "settings"],
      });
      toast({ title: "Online ordering settings saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Online Storefront & Delivery</CardTitle>
        <CardDescription>
          Configure pickup, delivery fees, minimum order, and estimated prep time for your online storefront.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between p-3 rounded-lg border">
          <div>
            <p className="font-medium text-sm">Enable Online Storefront</p>
            <p className="text-xs text-muted-foreground">Allow customers to browse and order without a table QR code</p>
          </div>
          <Switch
            checked={form.enabled}
            onCheckedChange={(v) => setForm((f) => ({ ...f, enabled: v }))}
            data-testid="switch-online-enabled"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-center justify-between p-3 rounded-lg border">
            <span className="text-sm font-medium">Pickup Enabled</span>
            <Switch
              checked={form.pickupEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, pickupEnabled: v }))}
              data-testid="switch-online-pickup"
            />
          </div>
          <div className="flex items-center justify-between p-3 rounded-lg border">
            <span className="text-sm font-medium">Delivery Enabled</span>
            <Switch
              checked={form.deliveryEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, deliveryEnabled: v }))}
              data-testid="switch-online-delivery"
            />
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <Label className="text-xs">Delivery Fee</Label>
            <Input
              value={form.deliveryFee}
              onChange={(e) => setForm((f) => ({ ...f, deliveryFee: e.target.value }))}
              data-testid="input-online-delivery-fee"
            />
          </div>
          <div>
            <Label className="text-xs">Min. Delivery Order</Label>
            <Input
              value={form.minDeliveryOrder}
              onChange={(e) => setForm((f) => ({ ...f, minDeliveryOrder: e.target.value }))}
              data-testid="input-online-min-delivery"
            />
          </div>
          <div>
            <Label className="text-xs">Est. Prep (mins)</Label>
            <Input
              type="number"
              min={5}
              max={180}
              value={form.estimatedPrepMinutes}
              onChange={(e) =>
                setForm((f) => ({ ...f, estimatedPrepMinutes: Number(e.target.value) || 20 }))
              }
              data-testid="input-online-prep-mins"
            />
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-center justify-between p-3 rounded-lg border">
            <span className="text-sm font-medium">Enforce Operating Hours</span>
            <Switch
              checked={form.operatingHoursEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, operatingHoursEnabled: v }))}
              data-testid="switch-online-hours"
            />
          </div>
          <div className="flex items-center justify-between p-3 rounded-lg border">
            <span className="text-sm font-medium">Allow Scheduled Slots</span>
            <Switch
              checked={form.schedulingEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, schedulingEnabled: v }))}
              data-testid="switch-online-scheduling"
            />
          </div>
        </div>
        {form.operatingHoursEnabled && (
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <Label className="text-xs">Open Time (HH:MM)</Label>
              <Input
                value={form.openTime}
                onChange={(e) => setForm((f) => ({ ...f, openTime: e.target.value }))}
                data-testid="input-online-open-time"
              />
            </div>
            <div>
              <Label className="text-xs">Close Time (HH:MM)</Label>
              <Input
                value={form.closeTime}
                onChange={(e) => setForm((f) => ({ ...f, closeTime: e.target.value }))}
                data-testid="input-online-close-time"
              />
            </div>
            <div>
              <Label className="text-xs">Cutoff Before Close (mins)</Label>
              <Input
                type="number"
                min={0}
                max={180}
                value={form.cutoffMinutesBeforeClose}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    cutoffMinutesBeforeClose: Number(e.target.value) || 0,
                  }))
                }
                data-testid="input-online-cutoff-mins"
              />
            </div>
          </div>
        )}
        <Button
          type="button"
          onClick={() => saveMutation.mutate()}
          disabled={saveMutation.isPending}
          data-testid="button-save-online-settings"
        >
          {saveMutation.isPending ? "Saving..." : "Save Online Ordering Settings"}
        </Button>

        {analyticsData?.analytics && (
          <div
            className="grid gap-3 sm:grid-cols-3 pt-2 border-t text-xs"
            data-testid="card-online-analytics"
          >
            <div className="rounded-lg border p-3">
              <p className="text-muted-foreground">Pickup (30d)</p>
              <p className="text-sm font-bold tabular-nums">
                {analyticsData.analytics.pickupOrders} orders · {analyticsData.currency}{" "}
                {analyticsData.analytics.pickupRevenue}
              </p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="text-muted-foreground">Delivery (30d)</p>
              <p className="text-sm font-bold tabular-nums">
                {analyticsData.analytics.deliveryOrders} orders · {analyticsData.currency}{" "}
                {analyticsData.analytics.deliveryRevenue}
              </p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="text-muted-foreground">Total Online (30d)</p>
              <p className="text-sm font-bold tabular-nums">
                {analyticsData.analytics.totalOrders} ({analyticsData.analytics.scheduledOrders}{" "}
                sched.) · {analyticsData.currency} {analyticsData.analytics.totalRevenue}
              </p>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
