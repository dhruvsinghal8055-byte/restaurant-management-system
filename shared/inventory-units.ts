/**
 * Shared Indian Inventory Unit Definitions & Exact Conversions
 *
 * Supports mass (kg <-> g), volume (litre/L <-> ml), and count (pieces/pcs <->
 * dozen) conversions using exact scale-2 BigInt arithmetic with half-up
 * rounding, rejecting incompatible unit dimensions.
 */
import { fromMinorUnits } from "./math";

export const INDIAN_INVENTORY_UNITS = ["kg", "g", "litre", "ml", "pieces"] as const;

export const INVENTORY_UNIT_OPTIONS = [
  "pieces",
  "pcs",
  "kg",
  "g",
  "litre",
  "L",
  "ml",
  "box",
  "dozen",
  "lb",
  "oz",
] as const;

type UnitDimension = "mass" | "volume" | "count";

interface UnitSpec {
  dimension: UnitDimension;
  canonical: string;
  /** Factor relative to base unit of dimension (g for mass, ml for volume, piece for count) */
  factorToBase: bigint;
}

const UNIT_SPECS: Record<string, UnitSpec> = {
  // Mass (base = g)
  g: { dimension: "mass", canonical: "g", factorToBase: BigInt(1) },
  gm: { dimension: "mass", canonical: "g", factorToBase: BigInt(1) },
  gms: { dimension: "mass", canonical: "g", factorToBase: BigInt(1) },
  gram: { dimension: "mass", canonical: "g", factorToBase: BigInt(1) },
  grams: { dimension: "mass", canonical: "g", factorToBase: BigInt(1) },
  kg: { dimension: "mass", canonical: "kg", factorToBase: BigInt(1000) },
  kgs: { dimension: "mass", canonical: "kg", factorToBase: BigInt(1000) },
  kilogram: { dimension: "mass", canonical: "kg", factorToBase: BigInt(1000) },
  kilograms: { dimension: "mass", canonical: "kg", factorToBase: BigInt(1000) },

  // Volume (base = ml)
  ml: { dimension: "volume", canonical: "ml", factorToBase: BigInt(1) },
  millilitre: { dimension: "volume", canonical: "ml", factorToBase: BigInt(1) },
  millilitres: { dimension: "volume", canonical: "ml", factorToBase: BigInt(1) },
  milliliter: { dimension: "volume", canonical: "ml", factorToBase: BigInt(1) },
  milliliters: { dimension: "volume", canonical: "ml", factorToBase: BigInt(1) },
  l: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },
  ltr: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },
  ltrs: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },
  litre: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },
  litres: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },
  liter: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },
  liters: { dimension: "volume", canonical: "litre", factorToBase: BigInt(1000) },

  // Count (base = pieces)
  pieces: { dimension: "count", canonical: "pieces", factorToBase: BigInt(1) },
  piece: { dimension: "count", canonical: "pieces", factorToBase: BigInt(1) },
  pcs: { dimension: "count", canonical: "pcs", factorToBase: BigInt(1) },
  pc: { dimension: "count", canonical: "pcs", factorToBase: BigInt(1) },
  nos: { dimension: "count", canonical: "pieces", factorToBase: BigInt(1) },
  no: { dimension: "count", canonical: "pieces", factorToBase: BigInt(1) },
  unit: { dimension: "count", canonical: "pieces", factorToBase: BigInt(1) },
  units: { dimension: "count", canonical: "pieces", factorToBase: BigInt(1) },
  dozen: { dimension: "count", canonical: "dozen", factorToBase: BigInt(12) },
  doz: { dimension: "count", canonical: "dozen", factorToBase: BigInt(12) },
  dz: { dimension: "count", canonical: "dozen", factorToBase: BigInt(12) },
};

export class InventoryUnitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryUnitError";
  }
}

export function normalizeUnitKey(unit: string): string {
  return String(unit ?? "").trim().toLowerCase();
}

export function getUnitSpec(unit: string): UnitSpec | null {
  const key = normalizeUnitKey(unit);
  return UNIT_SPECS[key] ?? null;
}

export function areUnitsCompatible(unitA: string, unitB: string): boolean {
  const keyA = normalizeUnitKey(unitA);
  const keyB = normalizeUnitKey(unitB);
  if (!keyA || !keyB) return false;
  if (keyA === keyB) return true;
  const specA = UNIT_SPECS[keyA];
  const specB = UNIT_SPECS[keyB];
  return Boolean(specA && specB && specA.dimension === specB.dimension);
}

/**
 * Convert a scale-2 quantity (e.g. 50000n = 500.00) from `fromUnit` to `toUnit`
 * using exact BigInt arithmetic with half-up rounding.
 */
export function convertInventoryQuantityScale2(
  qtyScale2: bigint,
  fromUnit: string,
  toUnit: string
): bigint {
  const keyFrom = normalizeUnitKey(fromUnit);
  const keyTo = normalizeUnitKey(toUnit);
  if (!keyFrom || !keyTo) {
    throw new InventoryUnitError(`Unit mismatch: invalid unit '${fromUnit}' or '${toUnit}'`);
  }
  if (keyFrom === keyTo) {
    return qtyScale2;
  }

  const specFrom = UNIT_SPECS[keyFrom];
  const specTo = UNIT_SPECS[keyTo];
  if (!specFrom || !specTo || specFrom.dimension !== specTo.dimension) {
    throw new InventoryUnitError(
      `Unit mismatch: expected '${toUnit}' (or compatible unit), got '${fromUnit}'`
    );
  }

  if (specFrom.factorToBase === specTo.factorToBase) {
    return qtyScale2;
  }

  const isNegative = qtyScale2 < BigInt(0);
  const absQty = isNegative ? -qtyScale2 : qtyScale2;
  const convertedAbs =
    (absQty * specFrom.factorToBase + specTo.factorToBase / BigInt(2)) / specTo.factorToBase;

  if (absQty > BigInt(0) && convertedAbs === BigInt(0)) {
    throw new InventoryUnitError(
      `Quantity ${fromMinorUnits(qtyScale2, 2)} ${fromUnit} is too small to convert to ${toUnit} at 2-decimal precision`
    );
  }

  return isNegative ? -convertedAbs : convertedAbs;
}

/**
 * Convert a scale-2 unit cost (cost per `fromUnit`) to cost per `toUnit`.
 * Example: ₹0.50 per g -> ₹500.00 per kg.
 */
export function convertUnitCostScale2(
  unitCostScale2: bigint,
  fromUnit: string,
  toUnit: string
): bigint {
  const keyFrom = normalizeUnitKey(fromUnit);
  const keyTo = normalizeUnitKey(toUnit);
  if (!keyFrom || !keyTo) {
    throw new InventoryUnitError(`Unit mismatch: invalid unit '${fromUnit}' or '${toUnit}'`);
  }
  if (keyFrom === keyTo) {
    return unitCostScale2;
  }

  const specFrom = UNIT_SPECS[keyFrom];
  const specTo = UNIT_SPECS[keyTo];
  if (!specFrom || !specTo || specFrom.dimension !== specTo.dimension) {
    throw new InventoryUnitError(
      `Unit mismatch: expected '${toUnit}' (or compatible unit), got '${fromUnit}'`
    );
  }

  if (specFrom.factorToBase === specTo.factorToBase) {
    return unitCostScale2;
  }

  return (
    (unitCostScale2 * specTo.factorToBase + specFrom.factorToBase / BigInt(2)) /
    specFrom.factorToBase
  );
}
