export interface KdsModifier {
  id: string;
  name: string;
  price: string;
}

export interface KdsOrderItem {
  id: string;
  menuItemId?: string | null;
  name: string;
  quantity: number;
  notes: string | null;
  status: string;
  sentToKitchenAt?: string | null;
  preparedAt?: string | null;
  preparationTime?: number | null;
  kitchenStation?: string | null;
  course?: "starter" | "main" | "dessert" | "beverage";
  modifiers: KdsModifier[];
}

export interface KdsOrder {
  id: string;
  orderNumber: string;
  displayNumber: number | null;
  status: string;
  priority?: string;
  orderType: string;
  source: string;
  tableId: string | null;
  tableName: string | null;
  tableNumber: string | null;
  customerName: string | null;
  guestCount: number | null;
  notes: string | null;
  createdAt: string;
  items: KdsOrderItem[];
}
