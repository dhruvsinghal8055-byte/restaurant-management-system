import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const statusBadgeVariants = cva(
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap transition-colors",
  {
    variants: {
      tone: {
        success:
          "border-status-success/20 bg-status-success-subtle text-status-success",
        warning:
          "border-status-warning/20 bg-status-warning-subtle text-status-warning",
        danger:
          "border-status-danger/20 bg-status-danger-subtle text-status-danger",
        info:
          "border-status-info/20 bg-status-info-subtle text-status-info",
        neutral:
          "border-border bg-status-neutral-subtle text-status-neutral",
      },
    },
    defaultVariants: {
      tone: "neutral",
    },
  }
);

const dotColorMap: Record<NonNullable<VariantProps<typeof statusBadgeVariants>["tone"]>, string> = {
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
  info: "bg-status-info",
  neutral: "bg-status-neutral",
};

export interface StatusDotProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: NonNullable<VariantProps<typeof statusBadgeVariants>["tone"]>;
  pulse?: boolean;
}

export function StatusDot({ tone = "neutral", pulse = false, className, ...props }: StatusDotProps) {
  return (
    <span className={cn("relative inline-flex h-2 w-2 shrink-0", className)} {...props}>
      {pulse && (
        <span
          className={cn(
            "absolute inline-flex h-full w-full animate-ping rounded-full opacity-75",
            dotColorMap[tone]
          )}
        />
      )}
      <span className={cn("relative inline-flex h-2 w-2 rounded-full", dotColorMap[tone])} />
    </span>
  );
}

export interface StatusBadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof statusBadgeVariants> {
  dot?: boolean;
  pulse?: boolean;
}

export function StatusBadge({
  tone = "neutral",
  dot = true,
  pulse = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span className={cn(statusBadgeVariants({ tone }), className)} {...props}>
      {dot && <StatusDot tone={tone ?? "neutral"} pulse={pulse} />}
      {children}
    </span>
  );
}
