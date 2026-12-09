import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Flame } from "lucide-react";
import { getKitchenStationLabel, normalizeKitchenStation } from "@shared/kds";
import type { KdsOrder } from "./types";

interface KdsAllDaySummaryProps {
  orders: KdsOrder[];
  activeStation?: string;
}

export function KdsAllDaySummary({ orders, activeStation = "all" }: KdsAllDaySummaryProps) {
  const normalizedStation = (activeStation || "all").trim().toLowerCase();
  const isStationScoped = Boolean(normalizedStation && normalizedStation !== "all");

  const aggregatedItems = useMemo(() => {
    const counts = new Map<string, { name: string; totalQty: number; pendingQty: number }>();

    for (const order of orders) {
      if (!["confirmed", "preparing"].includes(order.status)) continue;
      for (const item of order.items || []) {
        if (isStationScoped && normalizeKitchenStation(item.kitchenStation) !== normalizedStation) {
          continue;
        }
        const key = item.name.trim().toLowerCase();
        const existing = counts.get(key) || {
          name: item.name,
          totalQty: 0,
          pendingQty: 0,
        };
        existing.totalQty += item.quantity;
        if (item.status !== "ready") {
          existing.pendingQty += item.quantity;
        }
        counts.set(key, existing);
      }
    }

    return Array.from(counts.values()).sort((a, b) => b.pendingQty - a.pendingQty || b.totalQty - a.totalQty);
  }, [orders]);

  const totalPendingUnits = aggregatedItems.reduce((sum, i) => sum + i.pendingQty, 0);

  return (
    <div className="flex h-full flex-col rounded-xl border bg-card shadow-sm overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b bg-muted/30 px-4 py-3 shrink-0">
        <div className="flex items-center gap-2">
          <Flame className="h-4 w-4 text-primary" />
          <h2 className="font-semibold text-sm">
            All-Day Prep{isStationScoped ? ` · ${getKitchenStationLabel(normalizedStation)}` : ""}
          </h2>
        </div>
        <Badge variant="secondary" className="tabular-nums text-xs no-default-active-elevate">
          {totalPendingUnits} left
        </Badge>
      </div>

      <ScrollArea className="flex-1 p-3">
        {aggregatedItems.length === 0 ? (
          <p className="text-xs text-muted-foreground text-center py-8">
            No items currently queued for prep
          </p>
        ) : (
          <div className="space-y-1.5">
            {aggregatedItems.map((entry) => (
              <div
                key={entry.name}
                className="flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2 text-sm"
              >
                <span className="font-medium truncate">{entry.name}</span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Badge
                    variant={entry.pendingQty > 0 ? "default" : "secondary"}
                    className="tabular-nums font-bold px-2 py-0.5 text-xs no-default-active-elevate"
                  >
                    {entry.pendingQty}
                  </Badge>
                  {entry.pendingQty !== entry.totalQty && (
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      / {entry.totalQty}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
