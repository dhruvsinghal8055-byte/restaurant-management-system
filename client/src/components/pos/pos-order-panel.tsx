import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ShoppingCart,
  Plus,
  Minus,
  Trash2,
  CheckCircle,
  Loader2,
  Utensils,
  ShoppingBag,
  Truck,
  Users,
  StickyNote,
  Receipt,
  ClipboardList,
} from "lucide-react";
import type { PosCartItem, PosDiningTable, PosOrderType } from "./types";

interface POSOrderPanelProps {
  mode: "new" | "add";
  cart: PosCartItem[];
  currencySymbol: string;
  // Order context (new mode)
  orderType?: PosOrderType;
  onOrderTypeChange?: (type: PosOrderType) => void;
  selectedTableId?: string;
  onTableChange?: (tableId: string) => void;
  tables?: PosDiningTable[];
  guestCount?: number;
  onGuestCountChange?: (count: number) => void;
  customerName?: string;
  onCustomerNameChange?: (val: string) => void;
  customerPhone?: string;
  onCustomerPhoneChange?: (val: string) => void;
  customerPicker?: React.ReactNode;
  orderNotes?: string;
  onOrderNotesChange?: (val: string) => void;
  // Cart operations
  onUpdateQuantity: (cartKey: string, delta: number) => void;
  onUpdateItemNote?: (cartKey: string, note: string) => void;
  onRemoveItem: (cartKey: string) => void;
  onClearCart?: () => void;
  // Actions
  isSubmitting: boolean;
  canProcessPayments?: boolean;
  hasPayMethod?: boolean;
  onSubmitOrder: () => void;
  onSaveAndSettle?: () => void;
}

export function POSOrderPanel({
  mode,
  cart,
  currencySymbol: sym,
  orderType = "dine_in",
  onOrderTypeChange,
  selectedTableId = "",
  onTableChange,
  tables = [],
  guestCount = 1,
  onGuestCountChange,
  customerName = "",
  onCustomerNameChange,
  customerPhone = "",
  onCustomerPhoneChange,
  customerPicker,
  orderNotes = "",
  onOrderNotesChange,
  onUpdateQuantity,
  onUpdateItemNote,
  onRemoveItem,
  onClearCart,
  isSubmitting,
  canProcessPayments = false,
  hasPayMethod = false,
  onSubmitOrder,
  onSaveAndSettle,
}: POSOrderPanelProps) {
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [showOrderNotes, setShowOrderNotes] = useState(false);

  const itemCount = cart.reduce((sum, i) => sum + i.quantity, 0);
  const subtotal = cart.reduce((sum, i) => sum + i.price * i.quantity, 0);

  return (
    <div className="flex h-full flex-col bg-card">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3 shrink-0">
        <div className="flex items-center gap-2">
          <ShoppingCart className="h-4 w-4 text-primary" />
          <h2 className="font-semibold text-sm">
            {mode === "new" ? "Current Ticket" : "Add Items to Order"}
          </h2>
          <Badge variant="secondary" className="h-5 px-1.5 text-xs tabular-nums no-default-active-elevate">
            {itemCount}
          </Badge>
        </div>
        {cart.length > 0 && onClearCart && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
            onClick={onClearCart}
          >
            Clear
          </Button>
        )}
      </div>

      {/* Order Context Bar (New Order Mode) */}
      {mode === "new" && (
        <div className="border-b bg-muted/25 p-3 space-y-2.5 shrink-0">
          {/* Order Type Selector */}
          {onOrderTypeChange && (
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
              {(
                [
                  { value: "dine_in", label: "Dine-In", icon: Utensils },
                  { value: "takeaway", label: "Takeaway", icon: ShoppingBag },
                  { value: "delivery", label: "Delivery", icon: Truck },
                ] as const
              ).map((opt) => {
                const active = orderType === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onOrderTypeChange(opt.value)}
                    data-testid={`order-type-${opt.value}`}
                    className={`flex items-center justify-center gap-1 rounded-md py-1.5 text-xs font-medium transition-all ${
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <opt.icon className="h-3.5 w-3.5" />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Table & Guest Count (Dine-In) */}
          {orderType === "dine_in" && (
            <div className="grid grid-cols-5 gap-2">
              <div className="col-span-3">
                <Select
                  value={selectedTableId || "none"}
                  onValueChange={(val) => onTableChange?.(val === "none" ? "" : val)}
                >
                  <SelectTrigger className="h-8 text-xs bg-background" data-testid="select-pos-table">
                    <SelectValue placeholder="Select table" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Counter / Walk-in</SelectItem>
                    {tables.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        Table {t.number} ({t.capacity}p)
                        {t.status !== "available" ? ` · ${t.status}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="col-span-2 flex items-center justify-between rounded-md border bg-background px-2 h-8">
                <Users className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <button
                  type="button"
                  onClick={() => onGuestCountChange?.(Math.max(1, guestCount - 1))}
                  className="p-0.5 text-muted-foreground hover:text-foreground"
                  aria-label="Decrease guests"
                >
                  <Minus className="h-3 w-3" />
                </button>
                <span className="text-xs font-semibold tabular-nums">{guestCount}</span>
                <button
                  type="button"
                  onClick={() => onGuestCountChange?.(guestCount + 1)}
                  className="p-0.5 text-muted-foreground hover:text-foreground"
                  aria-label="Increase guests"
                >
                  <Plus className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}

          {/* Customer Picker & Guest / Phone */}
          {customerPicker}
          <div className="grid grid-cols-2 gap-2">
            <Input
              type="text"
              value={customerName}
              onChange={(e) => onCustomerNameChange?.(e.target.value)}
              placeholder={
                orderType === "dine_in" && !selectedTableId
                  ? "Stand # / Guest name"
                  : "Customer name"
              }
              className="h-8 text-xs bg-background"
              data-testid="input-counter-number"
            />
            <Input
              type="tel"
              value={customerPhone}
              onChange={(e) => onCustomerPhoneChange?.(e.target.value)}
              placeholder="Phone (optional)"
              className="h-8 text-xs bg-background"
              data-testid="input-customer-phone"
            />
          </div>

          {/* Toggleable Order Note */}
          {showOrderNotes || orderNotes ? (
            <Input
              type="text"
              value={orderNotes}
              onChange={(e) => onOrderNotesChange?.(e.target.value)}
              placeholder="Kitchen / order instructions..."
              className="h-8 text-xs bg-background"
              data-testid="input-order-notes"
            />
          ) : (
            <button
              type="button"
              onClick={() => setShowOrderNotes(true)}
              className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              <StickyNote className="h-3 w-3" />
              Add order note
            </button>
          )}
        </div>
      )}

      {/* Cart Items */}
      <ScrollArea className="flex-1 p-3">
        {cart.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center text-muted-foreground">
            <ShoppingCart className="h-9 w-9 mb-2.5 opacity-35" />
            <p className="text-sm font-medium">Ticket is empty</p>
            <p className="text-xs mt-0.5">Tap menu tiles to add items</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {cart.map((item) => {
              const showNote = editingNoteKey === item.cartKey || Boolean(item.notes);
              return (
                <div
                  key={item.cartKey}
                  className="rounded-lg border bg-background p-2.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-sm leading-tight truncate">
                        {item.name}
                      </p>
                      {item.modifiers && item.modifiers.length > 0 && (
                        <div className="mt-1 space-y-0.5">
                          {item.modifiers.map((mod) => (
                            <p key={mod.id} className="text-[11px] text-muted-foreground">
                              + {mod.name}
                              {parseFloat(mod.price) > 0 &&
                                ` (${sym}${parseFloat(mod.price).toFixed(2)})`}
                            </p>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {onUpdateItemNote && (
                        <button
                          type="button"
                          onClick={() =>
                            setEditingNoteKey(
                              editingNoteKey === item.cartKey ? null : item.cartKey
                            )
                          }
                          className={`flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted ${
                            item.notes ? "text-primary" : "text-muted-foreground"
                          }`}
                          title="Item note"
                        >
                          <StickyNote className="h-4 w-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemoveItem(item.cartKey)}
                        className="flex h-9 w-9 items-center justify-center rounded-md hover:bg-destructive/10 text-muted-foreground hover:text-destructive"
                        title="Remove item"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {showNote && onUpdateItemNote && (
                    <Input
                      type="text"
                      value={item.notes || ""}
                      onChange={(e) => onUpdateItemNote(item.cartKey, e.target.value)}
                      placeholder="Item note (e.g. less spicy)..."
                      className="h-7 text-xs"
                    />
                  )}

                  <div className="flex items-center justify-between pt-0.5">
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="icon"
                        variant="outline"
                        className="h-10 w-10 rounded-lg"
                        onClick={() => onUpdateQuantity(item.cartKey, -1)}
                        data-testid={`button-decrease-${item.cartKey}`}
                      >
                        <Minus className="h-4 w-4" />
                      </Button>
                      <span className="w-8 text-center text-sm font-semibold tabular-nums">
                        {item.quantity}
                      </span>
                      <Button
                        type="button"
                        size="icon"
                        variant="outline"
                        className="h-10 w-10 rounded-lg"
                        onClick={() => onUpdateQuantity(item.cartKey, 1)}
                        data-testid={`button-increase-${item.cartKey}`}
                      >
                        <Plus className="h-4 w-4" />
                      </Button>
                    </div>
                    <span className="font-semibold text-sm tabular-nums">
                      {sym}
                      {(item.price * item.quantity).toFixed(2)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </ScrollArea>

      {/* Totals & Actions Footer */}
      <div className="border-t bg-muted/20 p-3.5 space-y-3 shrink-0">
        <div className="space-y-1 text-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span>Subtotal</span>
            <span className="tabular-nums">
              {sym}
              {subtotal.toFixed(2)}
            </span>
          </div>
          {mode === "new" && (
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Taxes & Charges</span>
              <span>Calculated on order</span>
            </div>
          )}
          <div className="flex items-center justify-between text-base font-bold pt-1 border-t">
            <span>{mode === "new" ? "Estimated Total" : "Items Total"}</span>
            <span className="tabular-nums text-primary">
              {sym}
              {subtotal.toFixed(2)}
            </span>
          </div>
        </div>

        {mode === "new" ? (
          <div className="space-y-2">
            <Button
              type="button"
              className="w-full"
              size="lg"
              disabled={cart.length === 0 || isSubmitting}
              onClick={onSubmitOrder}
              data-testid="button-place-order"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Creating Order...
                </>
              ) : (
                <>
                  <ClipboardList className="h-4 w-4" />
                  Save Order (Unpaid)
                </>
              )}
            </Button>

            {canProcessPayments && hasPayMethod && onSaveAndSettle && (
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="w-full min-h-11"
                disabled={cart.length === 0 || isSubmitting}
                onClick={onSaveAndSettle}
                data-testid="button-save-and-settle"
              >
                <Receipt className="h-4 w-4" />
                Save & Settle Bill
              </Button>
            )}

            <p className="text-[11px] text-muted-foreground text-center leading-snug">
              Payment is required before confirming an order to the kitchen.
            </p>
          </div>
        ) : (
          <Button
            type="button"
            className="w-full"
            size="lg"
            disabled={cart.length === 0 || isSubmitting}
            onClick={onSubmitOrder}
            data-testid="button-add-items-to-order"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Adding Items...
              </>
            ) : (
              <>
                <CheckCircle className="h-4 w-4" />
                Add to Order
              </>
            )}
          </Button>
        )}
      </div>
    </div>
  );
}
