import * as React from "react";
import { Link } from "wouter";
import type { LucideIcon } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

type KpiTone = "default" | "primary" | "success" | "warning" | "danger" | "info";

const toneStyles: Record<KpiTone, { iconBg: string; iconText: string }> = {
  default: {
    iconBg: "bg-muted text-muted-foreground",
    iconText: "text-foreground",
  },
  primary: {
    iconBg: "bg-primary/12 text-primary",
    iconText: "text-foreground",
  },
  success: {
    iconBg: "bg-status-success-subtle text-status-success",
    iconText: "text-foreground",
  },
  warning: {
    iconBg: "bg-status-warning-subtle text-status-warning",
    iconText: "text-foreground",
  },
  danger: {
    iconBg: "bg-status-danger-subtle text-status-danger",
    iconText: "text-status-danger",
  },
  info: {
    iconBg: "bg-status-info-subtle text-status-info",
    iconText: "text-foreground",
  },
};

export interface KpiCardProps {
  title: React.ReactNode;
  value: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: LucideIcon;
  tone?: KpiTone;
  badge?: React.ReactNode;
  href?: string;
  loading?: boolean;
  className?: string;
  "data-testid"?: string;
}

export function KpiCard({
  title,
  value,
  subtitle,
  icon: Icon,
  tone = "primary",
  badge,
  href,
  loading = false,
  className,
  "data-testid": testId,
}: KpiCardProps) {
  const styles = toneStyles[tone];

  const cardBody = (
    <Card
      className={cn(
        "relative overflow-hidden transition-all duration-150",
        href && "cursor-pointer hover:border-primary/40 hover:shadow-sm",
        className
      )}
      data-testid={testId}
    >
      <CardContent className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground truncate">
              {title}
            </p>
            {loading ? (
              <Skeleton className="h-8 w-24" />
            ) : (
              <div
                className={cn(
                  "text-2xl font-bold tracking-tight tabular-nums leading-none",
                  styles.iconText
                )}
              >
                {value}
              </div>
            )}
          </div>
          {Icon && (
            <div
              className={cn(
                "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
                styles.iconBg
              )}
            >
              <Icon className="h-4 w-4" />
            </div>
          )}
        </div>
        {(subtitle || badge) && (
          <div className="mt-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="truncate">{subtitle}</span>
            {badge}
          </div>
        )}
      </CardContent>
    </Card>
  );

  if (href) {
    return (
      <Link href={href} className="block">
        {cardBody}
      </Link>
    );
  }

  return cardBody;
}
