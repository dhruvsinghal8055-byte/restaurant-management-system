import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  Clock,
  ChefHat,
  CheckCircle2,
  RotateCcw,
  Loader2,
  QrCode,
  Monitor,
  Utensils,
  ShoppingBag,
  Truck,
  Check,
  StickyNote,
  Zap,
  AlertTriangle,
} from "lucide-react";
import {
  computeTicketPrepMetrics,
  getKitchenStationLabel,
  getNextOrderPriority,
  getStationTicketSummary,
  KDS_COURSE_LABELS,
  normalizeKitchenStation,
  type KdsCourse,
  type OrderPriority,
} from "@shared/kds";
import type { KdsOrder, KdsOrderItem } from "./types";

interface KdsTicketCardProps {
  order: KdsOrder;
  canUpdate: boolean;
  isUpdatingOrder: boolean;
  updatingItemId: string | null;
  isHighlighted?: boolean;
  activeStation?: string;
  onUpdateStatus: (orderId: string, status: string, notes?: string) => void;
  onToggleItemReady: (orderId: string, item: KdsOrderItem) => void;
  onTogglePriority?: (orderId: string, nextPriority: OrderPriority) => void;
  onBumpStationReady?: (orderId: string, station: string) => void;
  onCourseAction?: (orderId: string, course: KdsCourse, action: "hold" | "fire") => void;
  onRunnerHandoff?: (orderId: string) => void;
}

function parseUTCDate(dateString: string): Date {
  if (!dateString) return new Date();
  let s = dateString.trim();
  if (!/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
    s = s.replace(" ", "T") + "Z";
  }
  return new Date(s);
}

function getAgeMinutes(createdAt: string): number {
  const diffMs = Date.now() - parseUTCDate(createdAt).getTime();
  return Math.max(0, Math.floor(diffMs / 60000));
}

function formatOrderAge(mins: number): string {
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export function KdsTicketCard({
  order,
  canUpdate,
  isUpdatingOrder,
  updatingItemId,
  isHighlighted = false,
  activeStation = "all",
  onUpdateStatus,
  onToggleItemReady,
  onTogglePriority,
  onBumpStationReady,
  onCourseAction,
  onRunnerHandoff,
}: KdsTicketCardProps) {
  const metrics = computeTicketPrepMetrics({
    createdAt: parseUTCDate(order.createdAt),
    priority: order.priority,
    status: order.status,
    items: order.items,
  });
  const ageMins = metrics.ageMinutes;
  const nextPriority = getNextOrderPriority(metrics.priority);
  const isStationScoped = Boolean(activeStation && activeStation !== "all");
  const stationSummary = getStationTicketSummary(order.items || [], activeStation || "all");
  const priorityTone =
    metrics.isDelayed ? "danger" : metrics.isWarning ? "warning" : "success";

  const borderAccent =
    metrics.priority === "rush"
      ? "border-l-destructive"
      : order.status === "confirmed"
        ? "border-l-status-warning"
        : order.status === "preparing"
          ? "border-l-primary"
          : "border-l-status-success";

  const orderTypeLabel =
    order.orderType === "takeaway"
      ? "Takeaway"
      : order.orderType === "delivery"
        ? "Delivery"
        : "Dine-In";

  const OrderTypeIcon =
    order.orderType === "takeaway"
      ? ShoppingBag
      : order.orderType === "delivery"
        ? Truck
        : Utensils;

  const locationLabel = order.tableNumber
    ? `Table ${order.tableNumber}`
    : order.tableName
      ? order.tableName
      : order.customerName || "Counter";

  const items = order.items || [];
  const readyItemsCount = items.filter((i) => i.status === "ready").length;

  return (
    <Card
      className={`border-l-4 ${borderAccent} transition-all ${
        isHighlighted ? "ring-2 ring-primary shadow-md" : ""
      }`}
      data-testid={`kitchen-order-${order.id}`}
    >
      <CardHeader className="p-3.5 pb-2.5 space-y-2 border-b bg-muted/20">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <CardTitle className="text-lg font-bold font-mono tracking-tight">
                #{order.displayNumber || order.orderNumber}
              </CardTitle>
              <Badge
                variant="secondary"
                className="text-xs font-semibold px-2 py-0.5 no-default-active-elevate"
              >
                {locationLabel}
              </Badge>
            </div>
            <div className="mt-1 flex items-center gap-1.5 flex-wrap text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1 font-medium">
                <OrderTypeIcon className="h-3 w-3" />
                {orderTypeLabel}
              </span>
              <span>·</span>
              <span className="inline-flex items-center gap-1 uppercase font-medium">
                {order.source === "qr" ? (
                  <>
                    <QrCode className="h-3 w-3" /> QR
                  </>
                ) : (
                  <>
                    <Monitor className="h-3 w-3" /> POS
                  </>
                )}
              </span>
              {order.customerName && order.tableNumber && (
                <>
                  <span>·</span>
                  <span className="truncate max-w-[110px]">{order.customerName}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap justify-end min-w-0">
            {metrics.priority === "rush" && (
              <StatusBadge tone="danger" className="text-[10px] font-bold uppercase px-1.5 py-0.5">
                <Zap className="h-3 w-3" />
                Rush
              </StatusBadge>
            )}
            {metrics.priority === "high" && (
              <StatusBadge tone="warning" className="text-[10px] font-bold uppercase px-1.5 py-0.5">
                High
              </StatusBadge>
            )}
            {metrics.isDelayed && (
              <StatusBadge tone="danger" className="text-[10px] font-bold px-1.5 py-0.5">
                <AlertTriangle className="h-3 w-3" />
                Delayed{metrics.overdueMinutes > 0 ? ` +${metrics.overdueMinutes}m` : ""}
              </StatusBadge>
            )}
            <StatusBadge
              tone={priorityTone}
              pulse={metrics.isDelayed && order.status !== "ready"}
              className="font-mono font-bold tabular-nums shrink-0"
              title={`Target prep: ${metrics.targetPrepMinutes}m`}
            >
              <Clock className="h-3 w-3" />
              {formatOrderAge(ageMins)} / {metrics.targetPrepMinutes}m
            </StatusBadge>
            {canUpdate && onTogglePriority && order.status !== "ready" && (
              <Button
                type="button"
                variant={
                  metrics.priority === "rush"
                    ? "destructive"
                    : metrics.priority === "high"
                      ? "secondary"
                      : "ghost"
                }
                size="icon"
                className="h-7 w-7"
                title={`Cycle priority (next: ${nextPriority})`}
                onClick={() => onTogglePriority(order.id, nextPriority)}
                disabled={isUpdatingOrder}
                data-testid={`button-priority-${order.id}`}
              >
                <Zap className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>

        {order.notes && (
          <div className="flex items-start gap-1.5 rounded-md bg-status-warning-subtle px-2.5 py-1.5 text-xs text-status-warning font-medium">
            <StickyNote className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span>{order.notes}</span>
          </div>
        )}
      </CardHeader>

      <CardContent className="p-3.5 space-y-3">
        {/* Item-level checklist */}
        <div className="space-y-2">
          {items.map((item) => {
            const isItemReady = item.status === "ready";
            const isItemHeld = item.status === "held";
            const isBusy = updatingItemId === item.id;
            const itemStation = normalizeKitchenStation(item.kitchenStation);
            const matchesStation =
              !activeStation || activeStation === "all" || itemStation === activeStation;
            return (
              <button
                type="button"
                key={item.id}
                disabled={!canUpdate || isBusy || order.status === "ready" || isItemHeld}
                onClick={() => onToggleItemReady(order.id, item)}
                data-testid={`kds-item-${item.id}`}
                className={`flex w-full items-start gap-2.5 rounded-lg border p-2 text-left transition-colors ${
                  isItemReady
                    ? "bg-status-success-subtle/50 border-status-success/30 opacity-75"
                    : isItemHeld
                      ? "bg-muted/50 border-dashed border-muted-foreground/40 opacity-75"
                      : "bg-background hover:bg-muted/40 border-border"
                } ${!matchesStation ? "opacity-45" : ""} disabled:cursor-default`}
              >
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border text-xs transition-colors ${
                    isItemReady
                      ? "bg-status-success border-status-success text-white"
                      : "border-input bg-background"
                  }`}
                >
                  {isBusy ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : isItemReady ? (
                    <Check className="h-3 w-3" />
                  ) : null}
                </span>

                <Badge
                  variant="secondary"
                  className="font-bold tabular-nums shrink-0 px-1.5 py-0.5 text-xs no-default-active-elevate"
                >
                  {item.quantity}x
                </Badge>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <p
                      className={`font-medium text-sm leading-snug ${
                        isItemReady ? "line-through text-muted-foreground" : "text-foreground"
                      }`}
                    >
                      {item.name}
                    </p>
                    <div className="flex items-center gap-1 shrink-0">
                      {isItemHeld && (
                        <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                          Held
                        </Badge>
                      )}
                      {item.course && item.course !== "main" && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                          {KDS_COURSE_LABELS[item.course] || item.course}
                        </Badge>
                      )}
                      {itemStation !== "main" && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                          {getKitchenStationLabel(itemStation)}
                        </Badge>
                      )}
                    </div>
                  </div>
                  {item.modifiers && item.modifiers.length > 0 && (
                    <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5">
                      {item.modifiers.map((mod, idx) => (
                        <span
                          key={mod.id || idx}
                          className="text-xs text-muted-foreground"
                        >
                          + {mod.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {item.notes && (
                    <p className="mt-1 text-xs font-medium text-status-warning">
                      Note: {item.notes}
                    </p>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {/* Visual prep timer bar */}
        {order.status !== "ready" && (
          <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={`h-full transition-all ${
                metrics.timerState === "delayed"
                  ? "bg-destructive"
                  : metrics.timerState === "warning"
                    ? "bg-status-warning"
                    : "bg-status-success"
              }`}
              style={{ width: `${metrics.progressPercent}%` }}
            />
          </div>
        )}

        {/* Item progress summary */}
        {items.length > 0 && order.status !== "ready" && (
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground px-0.5">
            <span>
              {isStationScoped
                ? `${getKitchenStationLabel(activeStation)} (${stationSummary.readyStationItems}/${stationSummary.totalStationItems})`
                : "Item completion"}
            </span>
            <div className="flex items-center gap-2">
              <span className="font-mono font-semibold tabular-nums">
                {readyItemsCount}/{items.length} ready
              </span>
              {canUpdate &&
                isStationScoped &&
                onBumpStationReady &&
                stationSummary.pendingStationItems > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    disabled={isUpdatingOrder}
                    onClick={() => onBumpStationReady(order.id, activeStation!)}
                    data-testid={`button-bump-station-${order.id}`}
                  >
                    Bump {getKitchenStationLabel(activeStation)}
                  </Button>
                )}
            </div>
          </div>
        )}

        {/* Course Hold / Fire Controls */}
        {canUpdate &&
          onCourseAction &&
          ["confirmed", "preparing"].includes(order.status) &&
          (() => {
            const coursesPresent = Array.from(
              new Set(
                items
                  .filter((i) => i.status !== "cancelled" && i.course && ["starter", "main", "dessert"].includes(i.course))
                  .map((i) => i.course as KdsCourse)
              )
            );
            if (coursesPresent.length <= 1 && !items.some((i) => i.status === "held")) {
              return null;
            }
            return (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {coursesPresent.map((course) => {
                  const courseItems = items.filter((i) => i.course === course && i.status !== "cancelled");
                  const hasHeld = courseItems.some((i) => i.status === "held");
                  const hasPending = courseItems.some((i) => i.status === "pending");
                  if (!hasHeld && !hasPending) return null;
                  return (
                    <Button
                      key={course}
                      type="button"
                      size="sm"
                      variant={hasHeld ? "default" : "outline"}
                      className="h-6 px-2 text-[11px]"
                      disabled={isUpdatingOrder}
                      onClick={() => onCourseAction(order.id, course, hasHeld ? "fire" : "hold")}
                      data-testid={`button-course-${course}-${order.id}`}
                    >
                      {hasHeld ? `Fire ${KDS_COURSE_LABELS[course]}` : `Hold ${KDS_COURSE_LABELS[course]}`}
                    </Button>
                  );
                })}
              </div>
            );
          })()}

        {/* Order Status Actions */}
        {canUpdate && (
          <div className="pt-1">
            {order.status === "confirmed" && (
              <Button
                className="w-full min-h-11"
                size="lg"
                onClick={() => onUpdateStatus(order.id, "preparing")}
                disabled={isUpdatingOrder}
                data-testid={`button-start-${order.id}`}
              >
                {isUpdatingOrder ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <>
                    <ChefHat className="h-4 w-4" />
                    Start Preparing
                  </>
                )}
              </Button>
            )}

            {order.status === "preparing" && (
              <Button
                className="w-full min-h-11 bg-status-success hover:bg-status-success/90 text-white border-transparent"
                size="lg"
                onClick={() => onUpdateStatus(order.id, "ready")}
                disabled={isUpdatingOrder}
                data-testid={`button-ready-${order.id}`}
              >
                {isUpdatingOrder ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <>
                    <CheckCircle2 className="h-4 w-4" />
                    Mark Ready
                  </>
                )}
              </Button>
            )}

            {order.status === "ready" && (
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  className="min-h-11"
                  onClick={() =>
                    onUpdateStatus(order.id, "preparing", "Recalled from KDS")
                  }
                  disabled={isUpdatingOrder}
                  data-testid={`button-recall-${order.id}`}
                >
                  <RotateCcw className="h-4 w-4" />
                  Recall
                </Button>
                <Button
                  variant="secondary"
                  className="min-h-11"
                  onClick={() =>
                    onRunnerHandoff
                      ? onRunnerHandoff(order.id)
                      : onUpdateStatus(order.id, "served")
                  }
                  disabled={isUpdatingOrder}
                  data-testid={`button-serve-${order.id}`}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Runner Handoff
                </Button>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
