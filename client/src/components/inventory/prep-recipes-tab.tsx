import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { formatPrice } from "@/lib/currency";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ChefHat, Loader2, Play, Plus, Trash2 } from "lucide-react";

interface PrepRecipeRow {
  id: string;
  targetInventoryItemId: string;
  targetItemName: string;
  targetItemUnit: string;
  targetCurrentStock: string;
  targetCostPerUnit: string;
  name: string;
  expectedYield: string;
  yieldUnit: string;
  shelfLifeDays: number | null;
  totalBatchCost: string;
  expectedUnitCost: string;
  ingredients: Array<{
    id: string;
    inventoryItemId: string;
    inventoryItemName: string;
    quantity: string;
    unit: string;
    estimatedCost: string;
  }>;
}

interface PrepProductionRow {
  id: string;
  recipeName: string;
  targetItemName: string;
  targetItemUnit: string;
  batchNumber: string;
  scaleFactor: string;
  expectedYield: string;
  actualYield: string;
  yieldVariance: string;
  productionLossQty: string;
  totalIngredientCost: string;
  actualUnitCost: string;
  producedAt: string;
}

export function PrepRecipesTab({ restaurantId }: { restaurantId: string }) {
  const { accessToken, user } = useAuth();
  const currency = user?.currency || "INR";
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [targetInventoryItemId, setTargetInventoryItemId] = useState("");
  const [expectedYield, setExpectedYield] = useState("5.00");
  const [yieldUnit, setYieldUnit] = useState("litre");
  const [shelfLifeDays, setShelfLifeDays] = useState("3");
  const [ingLines, setIngLines] = useState<Array<{ inventoryItemId: string; quantity: string; unit: string }>>([
    { inventoryItemId: "", quantity: "1.00", unit: "kg" },
  ]);

  const [produceRecipe, setProduceRecipe] = useState<PrepRecipeRow | null>(null);
  const [scaleFactor, setScaleFactor] = useState("1.00");
  const [actualYield, setActualYield] = useState("");
  const [batchNumber, setBatchNumber] = useState("");
  const [notes, setNotes] = useState("");

  const { data: invItems = [] } = useQuery<Array<{ id: string; name: string; unit: string }>>({
    queryKey: [`/api/restaurants/${restaurantId}/inventory`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/inventory`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return [];
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: prepData, isLoading } = useQuery<{ prepRecipes: PrepRecipeRow[] }>({
    queryKey: [`/api/restaurants/${restaurantId}/prep-recipes`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/prep-recipes`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error("Failed to load prep recipes");
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const { data: prodData } = useQuery<{ productions: PrepProductionRow[] }>({
    queryKey: [`/api/restaurants/${restaurantId}/prep-productions`],
    queryFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/prep-productions`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return { productions: [] };
      return res.json();
    },
    enabled: !!restaurantId && !!accessToken,
  });

  const saveRecipeMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/restaurants/${restaurantId}/prep-recipes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          name,
          targetInventoryItemId,
          expectedYield,
          yieldUnit,
          shelfLifeDays: shelfLifeDays !== "" ? Number(shelfLifeDays) : null,
          ingredients: ingLines.filter((l) => l.inventoryItemId),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to save prep recipe");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/prep-recipes`] });
      setCreateOpen(false);
      toast({ title: "Prep Recipe Saved" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const produceMutation = useMutation({
    mutationFn: async () => {
      if (!produceRecipe) return;
      const res = await fetch(`/api/restaurants/${restaurantId}/prep-recipes/${produceRecipe.id}/produce`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Idempotency-Key": `ui-prep-${produceRecipe.id}-${Date.now()}`,
        },
        body: JSON.stringify({
          scaleFactor,
          actualYield: actualYield.trim() || undefined,
          batchNumber: batchNumber.trim() || undefined,
          notes: notes.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to produce prep batch");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/prep-recipes`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/prep-productions`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory`] });
      queryClient.invalidateQueries({ queryKey: [`/api/restaurants/${restaurantId}/inventory-batches`] });
      setProduceRecipe(null);
      toast({ title: "Prep Batch Produced", description: "Raw ingredients deducted and prepared batch recorded." });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const recipes = prepData?.prepRecipes ?? [];
  const productions = prodData?.productions ?? [];

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <ChefHat className="h-4 w-4" />
                Prep Recipes &amp; Sub-Recipes
              </CardTitle>
              <CardDescription>
                Define prepared inventory items from raw ingredients with cost roll-up and FEFO batch production.
              </CardDescription>
            </div>
            <Button
              size="sm"
              onClick={() => {
                setName("");
                setTargetInventoryItemId(invItems[0]?.id ?? "");
                setYieldUnit(invItems[0]?.unit ?? "litre");
                setIngLines([{ inventoryItemId: invItems[1]?.id ?? "", quantity: "1.00", unit: invItems[1]?.unit ?? "kg" }]);
                setCreateOpen(true);
              }}
              disabled={invItems.length < 2}
              data-testid="button-new-prep-recipe"
            >
              <Plus className="mr-2 h-4 w-4" />
              New Prep Recipe
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : recipes.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">
              No prep recipes yet. Create a sub-recipe to roll up ingredient costs and produce prepared batches.
            </p>
          ) : (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Prep Recipe</TableHead>
                    <TableHead>Prepared Item</TableHead>
                    <TableHead>Ingredients</TableHead>
                    <TableHead className="text-right">Expected Yield</TableHead>
                    <TableHead className="text-right">Batch / Unit Cost</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {recipes.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium">{r.name}</TableCell>
                      <TableCell>
                        <div>{r.targetItemName}</div>
                        <div className="text-xs text-muted-foreground">
                          On hand: {r.targetCurrentStock} {r.targetItemUnit}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {r.ingredients.map((i) => `${i.inventoryItemName} (${i.quantity} ${i.unit})`).join(", ")}
                      </TableCell>
                      <TableCell className="text-right">
                        {r.expectedYield} {r.yieldUnit}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        <div className="font-medium">{formatPrice(r.totalBatchCost, currency)}</div>
                        <div className="text-muted-foreground">
                          {formatPrice(r.expectedUnitCost, currency)} / {r.yieldUnit}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          onClick={() => {
                            setProduceRecipe(r);
                            setScaleFactor("1.00");
                            setActualYield(r.expectedYield);
                            setBatchNumber("");
                            setNotes("");
                          }}
                          data-testid={`button-produce-prep-${r.id}`}
                        >
                          <Play className="mr-1 h-3.5 w-3.5" />
                          Produce
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Recent Prep Productions</CardTitle>
          <CardDescription>Yield variance, production loss, and actual rolled-up unit cost.</CardDescription>
        </CardHeader>
        <CardContent>
          {productions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No prep batches produced yet.</p>
          ) : (
            <div className="rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Batch #</TableHead>
                    <TableHead>Prep Recipe</TableHead>
                    <TableHead className="text-right">Expected / Actual</TableHead>
                    <TableHead className="text-right">Variance</TableHead>
                    <TableHead className="text-right">Total / Unit Cost</TableHead>
                    <TableHead>Produced</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {productions.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="font-mono text-xs">{p.batchNumber}</TableCell>
                      <TableCell className="font-medium">{p.recipeName}</TableCell>
                      <TableCell className="text-right text-xs">
                        {p.expectedYield} / {p.actualYield} {p.targetItemUnit}
                      </TableCell>
                      <TableCell className="text-right">
                        <Badge variant={Number(p.yieldVariance) < 0 ? "destructive" : "secondary"}>
                          {Number(p.yieldVariance) > 0 ? `+${p.yieldVariance}` : p.yieldVariance}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {formatPrice(p.totalIngredientCost, currency)} ({formatPrice(p.actualUnitCost, currency)}/{p.targetItemUnit})
                      </TableCell>
                      <TableCell className="text-xs">{new Date(p.producedAt).toLocaleString()}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Create Prep Recipe Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>New Prep Recipe</DialogTitle>
            <DialogDescription>Link raw ingredients to a prepared inventory item.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Recipe name (e.g. Pizza Sauce)" />
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="text-xs font-medium">Target Prepared Item</label>
                <Select value={targetInventoryItemId} onValueChange={setTargetInventoryItemId}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {invItems.map((i) => (
                      <SelectItem key={i.id} value={i.id}>{i.name} ({i.unit})</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium">Shelf Life (days)</label>
                <Input type="number" min={0} value={shelfLifeDays} onChange={(e) => setShelfLifeDays(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-xs font-medium">Expected Yield</label>
                <Input value={expectedYield} onChange={(e) => setExpectedYield(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium">Yield Unit</label>
                <Input value={yieldUnit} onChange={(e) => setYieldUnit(e.target.value)} />
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Raw Ingredients</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setIngLines((prev) => [...prev, { inventoryItemId: "", quantity: "1.00", unit: "kg" }])}
                >
                  <Plus className="h-3 w-3 mr-1" /> Add
                </Button>
              </div>
              {ingLines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-6">
                    <Select
                      value={line.inventoryItemId}
                      onValueChange={(v) => {
                        const found = invItems.find((i) => i.id === v);
                        setIngLines((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, inventoryItemId: v, unit: found?.unit ?? p.unit } : p))
                        );
                      }}
                    >
                      <SelectTrigger><SelectValue placeholder="Ingredient" /></SelectTrigger>
                      <SelectContent>
                        {invItems.map((i) => (
                          <SelectItem key={i.id} value={i.id}>{i.name} ({i.unit})</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <Input
                    className="col-span-3"
                    value={line.quantity}
                    onChange={(e) =>
                      setIngLines((prev) => prev.map((p, i) => (i === idx ? { ...p, quantity: e.target.value } : p)))
                    }
                  />
                  <Input
                    className="col-span-2"
                    value={line.unit}
                    onChange={(e) =>
                      setIngLines((prev) => prev.map((p, i) => (i === idx ? { ...p, unit: e.target.value } : p)))
                    }
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="col-span-1"
                    onClick={() => setIngLines((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button onClick={() => saveRecipeMutation.mutate()} disabled={saveRecipeMutation.isPending}>
              Save Prep Recipe
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Produce Batch Dialog */}
      <Dialog open={!!produceRecipe} onOpenChange={(o) => !o && setProduceRecipe(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Produce Prep Batch — {produceRecipe?.name}</DialogTitle>
            <DialogDescription>
              Deducts raw ingredients (FEFO) and adds prepared yield to {produceRecipe?.targetItemName}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium">Scale Factor (1.00 = full)</label>
                <Input value={scaleFactor} onChange={(e) => setScaleFactor(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium">Actual Yield ({produceRecipe?.yieldUnit})</label>
                <Input value={actualYield} onChange={(e) => setActualYield(e.target.value)} />
              </div>
            </div>
            <Input value={batchNumber} onChange={(e) => setBatchNumber(e.target.value)} placeholder="Lot / Batch # (optional)" />
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Production notes (optional)" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setProduceRecipe(null)}>Cancel</Button>
            <Button onClick={() => produceMutation.mutate()} disabled={produceMutation.isPending}>
              {produceMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Produce Batch
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
