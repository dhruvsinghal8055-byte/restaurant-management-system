import { useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Search,
  X,
  Plus,
  UtensilsCrossed,
} from "lucide-react";
import type { PosCartItem, PosCategory, PosMenuItem } from "./types";

interface POSMenuGridProps {
  categories: PosCategory[];
  menuItems: PosMenuItem[];
  cart: PosCartItem[];
  currencySymbol: string;
  isLoading: boolean;
  onAddItem: (item: PosMenuItem) => void;
  onNavigateToMenuManager: () => void;
}

export function POSMenuGrid({
  categories,
  menuItems,
  cart,
  currencySymbol: sym,
  isLoading,
  onAddItem,
  onNavigateToMenuManager,
}: POSMenuGridProps) {
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const availableItems = useMemo(
    () => menuItems.filter((item) => item.isAvailable),
    [menuItems]
  );

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of availableItems) {
      map.set(item.categoryId, (map.get(item.categoryId) || 0) + 1);
    }
    return map;
  }, [availableItems]);

  const activeCategories = useMemo(
    () => categories.filter((c) => (categoryCounts.get(c.id) || 0) > 0),
    [categories, categoryCounts]
  );

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return availableItems.filter((item) => {
      const matchesCat =
        selectedCategoryId === "all" || item.categoryId === selectedCategoryId;
      if (!matchesCat) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.description && item.description.toLowerCase().includes(q))
      );
    });
  }, [availableItems, selectedCategoryId, searchQuery]);

  const getInCartCount = (menuItemId: string) =>
    cart
      .filter((c) => c.menuItemId === menuItemId)
      .reduce((sum, c) => sum + c.quantity, 0);

  if (isLoading) {
    return (
      <div className="flex-1 p-4 space-y-4">
        <Skeleton className="h-10 w-full rounded-lg" />
        <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 xl:grid-cols-4">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
            <Skeleton key={i} className="h-28 w-full rounded-xl" />
          ))}
        </div>
      </div>
    );
  }

  if (categories.length === 0 || availableItems.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-muted mb-4">
          <UtensilsCrossed className="h-7 w-7 text-muted-foreground" />
        </div>
        <h3 className="text-lg font-semibold">No menu items available</h3>
        <p className="text-sm text-muted-foreground mt-1 max-w-sm">
          Create categories and available items in the Menu Manager first.
        </p>
        <Button
          className="mt-4"
          variant="outline"
          onClick={onNavigateToMenuManager}
          data-testid="button-go-to-menu"
        >
          Go to Menu Manager
        </Button>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col lg:flex-row overflow-hidden bg-background">
      {/* Desktop Left Category Rail (Zone 1) */}
      <aside className="hidden lg:flex w-52 shrink-0 flex-col border-r bg-muted/20">
        <div className="px-3.5 py-3 border-b">
          <p
            className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            data-testid="text-menu-items-header"
          >
            Categories
          </p>
        </div>
        <ScrollArea className="flex-1 p-2">
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => setSelectedCategoryId("all")}
              className={`flex w-full min-h-11 items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                selectedCategoryId === "all"
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "text-foreground/80 hover:bg-muted"
              }`}
              data-testid="pos-category-all"
            >
              <span className="truncate">All Items</span>
              <span
                className={`text-xs tabular-nums ${
                  selectedCategoryId === "all"
                    ? "text-primary-foreground/85"
                    : "text-muted-foreground"
                }`}
              >
                {availableItems.length}
              </span>
            </button>
            {activeCategories.map((cat) => {
              const active = selectedCategoryId === cat.id;
              return (
                <button
                  type="button"
                  key={cat.id}
                  onClick={() => setSelectedCategoryId(cat.id)}
                  className={`flex w-full min-h-11 items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                    active
                      ? "bg-primary text-primary-foreground shadow-xs"
                      : "text-foreground/80 hover:bg-muted"
                  }`}
                  data-testid={`pos-category-${cat.id}`}
                >
                  <span className="truncate text-left">{cat.name}</span>
                  <span
                    className={`text-xs tabular-nums ${
                      active ? "text-primary-foreground/85" : "text-muted-foreground"
                    }`}
                  >
                    {categoryCounts.get(cat.id) || 0}
                  </span>
                </button>
              );
            })}
          </div>
        </ScrollArea>
      </aside>

      {/* Center Menu Search + Tile Grid (Zone 2) */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Search & Mobile/Tablet Category Strip */}
        <div className="border-b bg-background/95 p-3 sm:p-4 space-y-2.5 shrink-0">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              type="search"
              placeholder="Search menu items..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9 pr-9 h-11 rounded-lg bg-muted/40"
              data-testid="input-pos-menu-search"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          {/* Tablet / Mobile horizontal category pills */}
          <div className="flex lg:hidden items-center gap-1.5 overflow-x-auto pb-0.5">
            <Button
              type="button"
              size="sm"
              variant={selectedCategoryId === "all" ? "default" : "outline"}
              className="min-h-10 shrink-0 rounded-full px-3.5 text-xs"
              onClick={() => setSelectedCategoryId("all")}
            >
              All ({availableItems.length})
            </Button>
            {activeCategories.map((cat) => (
              <Button
                type="button"
                key={cat.id}
                size="sm"
                variant={selectedCategoryId === cat.id ? "default" : "outline"}
                className="min-h-10 shrink-0 rounded-full px-3.5 text-xs"
                onClick={() => setSelectedCategoryId(cat.id)}
              >
                {cat.name} ({categoryCounts.get(cat.id) || 0})
              </Button>
            ))}
          </div>
        </div>

        {/* Product Tile Grid */}
        <ScrollArea className="flex-1 p-3 sm:p-4">
          {filteredItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <Search className="h-8 w-8 text-muted-foreground/50 mb-2" />
              <p className="font-medium text-sm">No matching items</p>
              <p className="text-xs text-muted-foreground mt-1">
                Try a different search term or category
              </p>
            </div>
          ) : (
            <div className="grid gap-2.5 sm:gap-3 grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 pb-20 md:pb-4">
              {filteredItems.map((item) => {
                const inCartCount = getInCartCount(item.id);
                return (
                  <button
                    type="button"
                    key={item.id}
                    onClick={() => onAddItem(item)}
                    data-testid={`menu-item-${item.id}`}
                    className={`group relative flex flex-col justify-between rounded-xl border p-3.5 text-left transition-all duration-150 active:scale-[0.98] min-h-[112px] ${
                      inCartCount > 0
                        ? "border-primary/60 bg-accent/40 shadow-xs"
                        : "border-card-border bg-card hover:border-primary/40 hover:shadow-sm"
                    }`}
                  >
                    <div className="space-y-1 w-full">
                      <div className="flex items-start justify-between gap-1.5">
                        <p className="font-semibold text-sm leading-snug line-clamp-2 text-foreground">
                          {item.name}
                        </p>
                        {inCartCount > 0 && (
                          <Badge
                            variant="default"
                            className="h-5 min-w-[1.25rem] shrink-0 justify-center px-1.5 text-[11px] tabular-nums no-default-active-elevate"
                          >
                            {inCartCount}
                          </Badge>
                        )}
                      </div>
                      {item.description && (
                        <p className="text-xs text-muted-foreground line-clamp-1">
                          {item.description}
                        </p>
                      )}
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-2 w-full pt-2 border-t border-border/50">
                      <span className="font-bold text-sm tabular-nums text-foreground">
                        {sym}
                        {parseFloat(item.price).toFixed(2)}
                      </span>
                      <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-primary/10 text-primary group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
                        <Plus className="h-3.5 w-3.5" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </ScrollArea>
      </div>
    </div>
  );
}
