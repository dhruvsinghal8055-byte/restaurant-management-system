export type PosOrderType = "dine_in" | "takeaway" | "delivery";

export interface PosCategory {
  id: string;
  name: string;
  menuId: string;
}

export interface PosMenuItem {
  id: string;
  categoryId: string;
  name: string;
  description: string | null;
  price: string;
  isAvailable: boolean;
  imageUrl?: string | null;
}

export interface PosSelectedModifier {
  id: string;
  name: string;
  price: string;
  groupId: string;
  groupName: string;
}

export interface PosCartItem {
  menuItemId: string;
  name: string;
  price: number;
  quantity: number;
  modifiers: PosSelectedModifier[];
  notes?: string;
  cartKey: string;
}

export interface PosDiningTable {
  id: string;
  number: string;
  capacity: number;
  status: string;
}
