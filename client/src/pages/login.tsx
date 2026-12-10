import { useState } from "react";
import { useLocation } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Utensils, ShieldCheck, ChefHat, BarChart3, QrCode } from "lucide-react";

const loginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(1, "Password is required"),
});

type LoginForm = z.infer<typeof loginSchema>;

export default function LoginPage() {
  const [, setLocation] = useLocation();
  const { login } = useAuth();
  const { toast } = useToast();
  const [isLoading, setIsLoading] = useState(false);

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      email: "",
      password: "",
    },
  });

  const onSubmit = async (data: LoginForm) => {
    setIsLoading(true);
    try {
      await login(data.email, data.password);

    await new Promise(resolve => setTimeout(resolve, 150));
      toast({
        title: "Welcome back!",
        description: "You have been logged in successfully.",
      });
      setLocation("/");
    } catch (error) {
      toast({
        title: "Login failed",
        description: error instanceof Error ? error.message : "Invalid credentials",
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen grid lg:grid-cols-2 bg-background">
      {/* Left Hospitality Brand Panel (Desktop) */}
      <div className="hidden lg:flex flex-col justify-between bg-slate-950 text-slate-50 p-10 xl:p-14 relative overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 -left-24 h-96 w-96 rounded-full bg-primary/20 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-24 -right-24 h-96 w-96 rounded-full bg-primary/15 blur-3xl"
        />

        <div className="relative z-10 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-primary/80 shadow-md">
            <Utensils className="h-5 w-5 text-primary-foreground" />
          </div>
          <div>
            <p className="font-semibold text-base tracking-tight">Restaurant-OS</p>
            <p className="text-xs text-slate-400">Hospitality Operations Platform</p>
          </div>
        </div>

        <div className="relative z-10 space-y-6 max-w-md">
          <h2 className="text-3xl xl:text-4xl font-bold tracking-tight leading-tight">
            Run your dining room, kitchen, and inventory in one calm workspace.
          </h2>
          <p className="text-sm text-slate-300 leading-relaxed">
            Built for modern restaurants — unified POS floor control, live kitchen tickets, smart purchasing, and guest ordering.
          </p>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/60 p-3.5 space-y-1">
              <ChefHat className="h-4 w-4 text-primary" />
              <p className="text-xs font-semibold">Live KDS & Floor</p>
              <p className="text-[11px] text-slate-400">Station routing & instant sync</p>
            </div>
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/60 p-3.5 space-y-1">
              <QrCode className="h-4 w-4 text-primary" />
              <p className="text-xs font-semibold">QR & Storefront</p>
              <p className="text-[11px] text-slate-400">Dine-in, pickup & delivery</p>
            </div>
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/60 p-3.5 space-y-1">
              <BarChart3 className="h-4 w-4 text-primary" />
              <p className="text-xs font-semibold">Exact Financials</p>
              <p className="text-[11px] text-slate-400">Z-reports, COGS & GST</p>
            </div>
            <div className="rounded-xl border border-slate-800/80 bg-slate-900/60 p-3.5 space-y-1">
              <ShieldCheck className="h-4 w-4 text-primary" />
              <p className="text-xs font-semibold">Multi-Tenant RBAC</p>
              <p className="text-[11px] text-slate-400">Role-scoped staff access</p>
            </div>
          </div>
        </div>

        <p className="relative z-10 text-xs text-slate-500">
          Secure tenant-isolated workspace
        </p>
      </div>

      {/* Right Sign-In Form */}
      <div className="flex items-center justify-center p-4 sm:p-8 bg-muted/20">
        <Card className="w-full max-w-md shadow-md border-border/80">
          <CardHeader className="text-center space-y-2 pb-4">
            <div className="mx-auto mb-1 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-primary to-primary/85 shadow-sm lg:hidden">
              <Utensils className="h-6 w-6 text-primary-foreground" />
            </div>
            <CardTitle className="text-2xl font-bold tracking-tight">Welcome Back</CardTitle>
            <CardDescription>Sign in to your Restaurant-OS workspace</CardDescription>
          </CardHeader>
          <CardContent>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email</FormLabel>
                      <FormControl>
                        <Input
                          type="email"
                          placeholder="you@example.com"
                          className="h-11"
                          data-testid="input-email"
                          {...field}
                        />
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
                        <PasswordInput
                          placeholder="Enter your password"
                          className="h-11"
                          data-testid="input-password"
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button
                  type="submit"
                  className="w-full min-h-11 text-sm font-semibold"
                  disabled={isLoading}
                  data-testid="button-login"
                >
                  {isLoading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Signing in...
                    </>
                  ) : (
                    "Sign In"
                  )}
                </Button>
              </form>
            </Form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
