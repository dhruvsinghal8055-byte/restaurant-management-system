import { sql } from "drizzle-orm";
import { 
  pgTable, 
  text, 
  varchar, 
  integer, 
  boolean, 
  timestamp, 
  date,
  decimal, 
  jsonb,
  index,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// ============================================================================
// MULTI-TENANT RESTAURANT POS + QR ORDERING SAAS - COMPLETE SCHEMA
// ============================================================================
// ERD: See README.md for Entity Relationship Diagram notes
// ============================================================================

// ============================================================================
// RESTAURANTS (Tenants) - Core entity for multi-tenancy
// ============================================================================

export const restaurants = pgTable("restaurants", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logoUrl: text("logo_url"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  country: text("country").default("IN"),
  postalCode: text("postal_code"),
  phone: text("phone"),
  email: text("email"),
  description: text("description"),
  openingHours: jsonb("opening_hours").$type<{ day: string; hours: string }[]>(),
  timezone: text("timezone").default("Asia/Kolkata"),
  currency: text("currency").default("INR"),
  taxRate: decimal("tax_rate", { precision: 5, scale: 4 }).default("0.0000"),
  taxRateBasis: text("tax_rate_basis").default("percentage"),
  isActive: boolean("is_active").default(true),
  subscriptionStartAt: timestamp("subscription_start_at").defaultNow(),
  subscriptionEndAt: timestamp("subscription_end_at"),
  isSuspended: boolean("is_suspended").default(false),
  suspendedAt: timestamp("suspended_at"),
  suspendedReason: text("suspended_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("restaurants_slug_idx").on(table.slug),
  index("restaurants_is_active_idx").on(table.isActive),
  index("restaurants_subscription_end_idx").on(table.subscriptionEndAt),
]);

// Restaurant custom domains for white-labeling
export const restaurantDomains = pgTable("restaurant_domains", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  domain: text("domain").notNull().unique(),
  isPrimary: boolean("is_primary").default(false),
  isVerified: boolean("is_verified").default(false),
  sslEnabled: boolean("ssl_enabled").default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("restaurant_domains_domain_idx").on(table.domain),
  index("restaurant_domains_restaurant_id_idx").on(table.restaurantId),
]);

// Hard permissions - what features a restaurant is allowed to access
export const restaurantFeatureAllowlist = pgTable("restaurant_feature_allowlist", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  featureKey: text("feature_key").notNull(), // e.g., "online_ordering", "table_reservations", "split_payments"
  isEnabled: boolean("is_enabled").default(true),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("restaurant_feature_allowlist_unique_idx").on(table.restaurantId, table.featureKey),
  index("restaurant_feature_allowlist_restaurant_id_idx").on(table.restaurantId),
]);

// Soft toggles - restaurant-controlled settings
export const restaurantSettings = pgTable("restaurant_settings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  settingKey: text("setting_key").notNull(), // e.g., "enable_tips", "require_phone", "auto_accept_orders"
  settingValue: jsonb("setting_value").default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("restaurant_settings_unique_idx").on(table.restaurantId, table.settingKey),
  index("restaurant_settings_restaurant_id_idx").on(table.restaurantId),
]);

// ============================================================================
// USERS & ROLES - Authentication and Authorization
// ============================================================================

// Global users table (can belong to multiple restaurants)
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: text("email").notNull().unique(),
  password: text("password").notNull(),
  firstName: text("first_name"),
  lastName: text("last_name"),
  phone: text("phone"),
  avatarUrl: text("avatar_url"),
  isSuperAdmin: boolean("is_super_admin").default(false),
  isActive: boolean("is_active").default(true),
  emailVerifiedAt: timestamp("email_verified_at"),
  lastLoginAt: timestamp("last_login_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("users_email_idx").on(table.email),
  index("users_is_super_admin_idx").on(table.isSuperAdmin),
  index("users_is_active_idx").on(table.isActive),
]);

// Roles definition per restaurant
export const roles = pgTable("roles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(), // admin, manager, server, kitchen, cashier
  description: text("description"),
  permissions: jsonb("permissions").default([]), // Array of permission strings
  isSystemRole: boolean("is_system_role").default(false), // Cannot be deleted
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("roles_restaurant_name_idx").on(table.restaurantId, table.name),
  index("roles_restaurant_id_idx").on(table.restaurantId),
]);

// Junction table: Users <-> Restaurants with role
export const restaurantUsers = pgTable("restaurant_users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  roleId: varchar("role_id").notNull().references(() => roles.id, { onDelete: "restrict" }),
  pin: text("pin"), // 4-6 digit PIN for quick clock-in
  isActive: boolean("is_active").default(true),
  hiredAt: timestamp("hired_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("restaurant_users_unique_idx").on(table.restaurantId, table.userId),
  index("restaurant_users_restaurant_id_idx").on(table.restaurantId),
  index("restaurant_users_user_id_idx").on(table.userId),
  index("restaurant_users_role_id_idx").on(table.roleId),
]);

// ============================================================================
// MENUS & MENU ITEMS
// ============================================================================

// Menus (a restaurant can have multiple: Breakfast, Lunch, Dinner, Happy Hour)
export const menus = pgTable("menus", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  isActive: boolean("is_active").default(true),
  isDefault: boolean("is_default").default(false),
  availableFrom: text("available_from"), // Time of day "11:00"
  availableTo: text("available_to"), // Time of day "14:00"
  availableDays: jsonb("available_days").default([0, 1, 2, 3, 4, 5, 6]), // Days of week
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("menus_restaurant_id_idx").on(table.restaurantId),
  index("menus_is_active_idx").on(table.isActive),
]);

// Categories within a menu
export const categories = pgTable("categories", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  menuId: varchar("menu_id").references(() => menus.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  description: text("description"),
  imageUrl: text("image_url"),
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("categories_restaurant_id_idx").on(table.restaurantId),
  index("categories_menu_id_idx").on(table.menuId),
  index("categories_sort_order_idx").on(table.sortOrder),
]);

// Menu items (products)
export const menuItems = pgTable("menu_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  categoryId: varchar("category_id").references(() => categories.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  description: text("description"),
  price: decimal("price", { precision: 10, scale: 2 }).notNull(),
  compareAtPrice: decimal("compare_at_price", { precision: 10, scale: 2 }), // For showing discounts
  cost: decimal("cost", { precision: 10, scale: 2 }), // Cost price for margin tracking
  imageUrl: text("image_url"),
  sku: text("sku"),
  barcode: text("barcode"),
  isAvailable: boolean("is_available").default(true),
  autoDisabledByStock: boolean("auto_disabled_by_stock").notNull().default(false),
  isPopular: boolean("is_popular").default(false),
  isNew: boolean("is_new").default(false),
  preparationTime: integer("preparation_time"), // Minutes
  kitchenStation: text("kitchen_station").notNull().default("main"),
  calories: integer("calories"),
  allergens: text("allergens").array(),
  tags: text("tags").array(), // vegetarian, vegan, gluten-free, spicy
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("menu_items_restaurant_id_idx").on(table.restaurantId),
  index("menu_items_category_id_idx").on(table.categoryId),
  index("menu_items_is_available_idx").on(table.isAvailable),
  index("menu_items_sort_order_idx").on(table.sortOrder),
]);

// Modifier groups (e.g., "Size", "Toppings", "Cooking Preference")
export const modifierGroups = pgTable("modifier_groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  isRequired: boolean("is_required").default(false),
  minSelections: integer("min_selections").default(0),
  maxSelections: integer("max_selections").default(1), // -1 for unlimited
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("modifier_groups_restaurant_id_idx").on(table.restaurantId),
]);

// Individual modifiers
export const modifiers = pgTable("modifiers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  modifierGroupId: varchar("modifier_group_id").notNull().references(() => modifierGroups.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  price: decimal("price", { precision: 10, scale: 2 }).default("0.00"),
  isDefault: boolean("is_default").default(false),
  isAvailable: boolean("is_available").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("modifiers_modifier_group_id_idx").on(table.modifierGroupId),
]);

// Junction: Menu Items <-> Modifier Groups
export const menuItemModifierGroups = pgTable("menu_item_modifier_groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  menuItemId: varchar("menu_item_id").notNull().references(() => menuItems.id, { onDelete: "cascade" }),
  modifierGroupId: varchar("modifier_group_id").notNull().references(() => modifierGroups.id, { onDelete: "cascade" }),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("menu_item_modifier_groups_unique_idx").on(table.menuItemId, table.modifierGroupId),
  index("menu_item_modifier_groups_menu_item_id_idx").on(table.menuItemId),
]);


// ============================================================================
// INVENTORY MANAGEMENT
// ============================================================================

export const inventoryItems = pgTable("inventory_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  sku: text("sku"),
  unit: text("unit").notNull().default("pcs"), // pcs, kg, litre, box, etc.
  currentStock: decimal("current_stock", { precision: 10, scale: 2 }).notNull().default("0"),
  minStockLevel: decimal("min_stock_level", { precision: 10, scale: 2 }).default("0"),
  maxStockLevel: decimal("max_stock_level", { precision: 10, scale: 2 }),
  costPerUnit: decimal("cost_per_unit", { precision: 10, scale: 2 }).default("0"),
  category: text("category"),
  supplier: text("supplier"),
  supplierId: varchar("supplier_id").references((): any => suppliers.id, { onDelete: "set null" }),
    storageLocation: text("storage_location"),
  description: text("description"),
  notes: text("notes"),
  isActive: boolean("is_active").default(true),
  lastRestockedAt: timestamp("last_restocked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("inventory_items_restaurant_id_idx").on(table.restaurantId),
  index("inventory_items_sku_idx").on(table.sku),
  index("inventory_items_supplier_id_idx").on(table.supplierId),
]);

export const inventoryTransactions = pgTable("inventory_transactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  orderId: varchar("order_id").references((): any => orders.id, { onDelete: "set null" }),
  userId: varchar("user_id").references(() => users.id, { onDelete: "set null" }),
  type: text("type").notNull(), // restock, usage, waste, adjustment, sale, return
  quantity: decimal("quantity", { precision: 10, scale: 2 }).notNull(), // positive = added, negative = removed
  previousStock: decimal("previous_stock", { precision: 10, scale: 2 }),
  newStock: decimal("new_stock", { precision: 10, scale: 2 }),
  costPerUnit: decimal("cost_per_unit", { precision: 10, scale: 2 }),
  batchId: varchar("batch_id"),
  idempotencyKey: text("idempotency_key"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("inventory_transactions_restaurant_id_idx").on(table.restaurantId),
  index("inventory_transactions_item_id_idx").on(table.inventoryItemId),
  index("inventory_transactions_order_id_idx").on(table.orderId),
  index("inventory_transactions_created_at_idx").on(table.createdAt),
  uniqueIndex("inventory_transactions_idempotency_idx")
    .on(table.restaurantId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
]);

export const inventoryAlerts = pgTable("inventory_alerts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  alertType: text("alert_type").notNull(), // low_stock, out_of_stock, expiry
  message: text("message"),
  isResolved: boolean("is_resolved").default(false),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("inventory_alerts_restaurant_id_idx").on(table.restaurantId),
  index("inventory_alerts_item_id_idx").on(table.inventoryItemId),
  index("inventory_alerts_is_resolved_idx").on(table.isResolved),
]);

// Insert schemas
export const insertInventoryItemSchema = createInsertSchema(inventoryItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastRestockedAt: true,
});

export const insertInventoryTransactionSchema = createInsertSchema(inventoryTransactions).omit({
  id: true,
  createdAt: true,
});

export const insertInventoryAlertSchema = createInsertSchema(inventoryAlerts).omit({
  id: true,
  createdAt: true,
  resolvedAt: true,
});

// Types
export type InsertInventoryItem = z.infer<typeof insertInventoryItemSchema>;
export type InventoryItem = typeof inventoryItems.$inferSelect;

export type InsertInventoryTransaction = z.infer<typeof insertInventoryTransactionSchema>;
export type InventoryTransaction = typeof inventoryTransactions.$inferSelect;

export type InsertInventoryAlert = z.infer<typeof insertInventoryAlertSchema>;
export type InventoryAlert = typeof inventoryAlerts.$inferSelect;

// ============================================================================
// SUPPLIERS & PURCHASING - Supplier management, purchase orders & receiving
// ============================================================================

export const suppliers = pgTable("suppliers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  contactName: text("contact_name"),
  email: text("email"),
  phone: text("phone"),
  address: text("address"),
  paymentTerms: text("payment_terms"),
  notes: text("notes"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("suppliers_restaurant_id_idx").on(table.restaurantId),
  index("suppliers_is_active_idx").on(table.restaurantId, table.isActive),
]);

export const supplierItems = pgTable("supplier_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  supplierId: varchar("supplier_id").notNull().references(() => suppliers.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  vendorSku: text("vendor_sku"),
  unitPrice: decimal("unit_price", { precision: 10, scale: 2 }).notNull(),
  minOrderQty: decimal("min_order_qty", { precision: 10, scale: 2 }).notNull().default("1.00"),
  leadTimeDays: integer("lead_time_days").notNull().default(1),
  isPreferred: boolean("is_preferred").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("supplier_items_restaurant_id_idx").on(table.restaurantId),
  index("supplier_items_inventory_item_idx").on(table.restaurantId, table.inventoryItemId),
  index("supplier_items_supplier_idx").on(table.restaurantId, table.supplierId),
  uniqueIndex("supplier_items_unique_pair").on(table.restaurantId, table.supplierId, table.inventoryItemId),
]);

export const purchaseOrders = pgTable("purchase_orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  supplierId: varchar("supplier_id").notNull().references(() => suppliers.id, { onDelete: "restrict" }),
  poNumber: text("po_number").notNull(),
  status: text("status").notNull().default("draft"), // draft, submitted, partially_received, received, cancelled
  currency: varchar("currency", { length: 3 }).notNull().default("USD"),
  subtotal: decimal("subtotal", { precision: 12, scale: 2 }).notNull().default("0.00"),
  taxAmount: decimal("tax_amount", { precision: 12, scale: 2 }).notNull().default("0.00"),
  total: decimal("total", { precision: 12, scale: 2 }).notNull().default("0.00"),
  expectedDeliveryDate: timestamp("expected_delivery_date"),
  submittedAt: timestamp("submitted_at"),
  receivedAt: timestamp("received_at"),
  cancelledAt: timestamp("cancelled_at"),
  notes: text("notes"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("purchase_orders_restaurant_id_idx").on(table.restaurantId),
  index("purchase_orders_supplier_id_idx").on(table.supplierId),
  index("purchase_orders_status_idx").on(table.restaurantId, table.status),
  uniqueIndex("purchase_orders_restaurant_po_number_idx").on(table.restaurantId, table.poNumber),
]);

export const purchaseOrderItems = pgTable("purchase_order_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  purchaseOrderId: varchar("purchase_order_id").notNull().references(() => purchaseOrders.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "restrict" }),
  itemName: text("item_name").notNull(),
  unit: text("unit").notNull(),
  quantityOrdered: decimal("quantity_ordered", { precision: 10, scale: 2 }).notNull(),
  quantityReceived: decimal("quantity_received", { precision: 10, scale: 2 }).notNull().default("0.00"),
  unitCost: decimal("unit_cost", { precision: 10, scale: 2 }).notNull(),
  totalCost: decimal("total_cost", { precision: 12, scale: 2 }).notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("purchase_order_items_po_id_idx").on(table.purchaseOrderId),
  index("purchase_order_items_inventory_item_id_idx").on(table.inventoryItemId),
]);

export interface PurchaseOrderReceiptLine {
  purchaseOrderItemId: string;
  inventoryItemId: string;
  quantityReceived: string;
  unitCost: string;
  totalCost: string;
}

export const purchaseOrderReceipts = pgTable("purchase_order_receipts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  purchaseOrderId: varchar("purchase_order_id").notNull().references(() => purchaseOrders.id, { onDelete: "cascade" }),
  idempotencyKey: text("idempotency_key"),
  receivedBy: varchar("received_by").references(() => users.id, { onDelete: "set null" }),
  notes: text("notes"),
  items: jsonb("items").$type<PurchaseOrderReceiptLine[]>().notNull().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("purchase_order_receipts_restaurant_id_idx").on(table.restaurantId),
  index("purchase_order_receipts_po_id_idx").on(table.purchaseOrderId),
  uniqueIndex("purchase_order_receipts_idempotency_idx")
    .on(table.restaurantId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
]);

export const insertSupplierSchema = createInsertSchema(suppliers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertPurchaseOrderSchema = createInsertSchema(purchaseOrders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  submittedAt: true,
  receivedAt: true,
  cancelledAt: true,
});

export const insertPurchaseOrderItemSchema = createInsertSchema(purchaseOrderItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertSupplierItemSchema = createInsertSchema(supplierItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertSupplier = z.infer<typeof insertSupplierSchema>;
export type Supplier = typeof suppliers.$inferSelect;
export type InsertSupplierItem = z.infer<typeof insertSupplierItemSchema>;
export type SupplierItem = typeof supplierItems.$inferSelect;
export type InsertPurchaseOrder = z.infer<typeof insertPurchaseOrderSchema>;
export type PurchaseOrder = typeof purchaseOrders.$inferSelect;
export type InsertPurchaseOrderItem = z.infer<typeof insertPurchaseOrderItemSchema>;
export type PurchaseOrderItem = typeof purchaseOrderItems.$inferSelect;
export type PurchaseOrderReceipt = typeof purchaseOrderReceipts.$inferSelect;

// ============================================================================
// WASTE & SPOILAGE MANAGEMENT
// ============================================================================

export const inventoryWasteLogs = pgTable("inventory_waste_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  inventoryTransactionId: varchar("inventory_transaction_id").notNull().references(() => inventoryTransactions.id, { onDelete: "cascade" }),
  batchId: varchar("batch_id"),
  recordedBy: varchar("recorded_by").references(() => users.id, { onDelete: "set null" }),
  reason: text("reason").notNull(), // expired, damaged, preparation_waste, spoilage, other
  quantity: decimal("quantity", { precision: 10, scale: 2 }).notNull(),
  unit: text("unit").notNull(),
  unitCost: decimal("unit_cost", { precision: 10, scale: 2 }).notNull(),
  totalCostImpact: decimal("total_cost_impact", { precision: 12, scale: 2 }).notNull(),
  notes: text("notes"),
  idempotencyKey: text("idempotency_key"),
  wastedAt: timestamp("wasted_at").defaultNow().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("inventory_waste_logs_restaurant_id_idx").on(table.restaurantId),
  index("inventory_waste_logs_item_id_idx").on(table.inventoryItemId),
  index("inventory_waste_logs_reason_idx").on(table.restaurantId, table.reason),
  index("inventory_waste_logs_wasted_at_idx").on(table.restaurantId, table.wastedAt),
  uniqueIndex("inventory_waste_logs_idempotency_idx")
    .on(table.restaurantId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
]);

export const insertInventoryWasteLogSchema = createInsertSchema(inventoryWasteLogs).omit({
  id: true,
  createdAt: true,
});

// ============================================================================
// INVENTORY BATCHES, LOT TRACEABILITY & EXPIRY TRACKING
// ============================================================================

export const inventoryBatches = pgTable("inventory_batches", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  supplierId: varchar("supplier_id").references(() => suppliers.id, { onDelete: "set null" }),
  purchaseOrderId: varchar("purchase_order_id").references(() => purchaseOrders.id, { onDelete: "set null" }),
  purchaseOrderReceiptId: varchar("purchase_order_receipt_id").references(() => purchaseOrderReceipts.id, { onDelete: "set null" }),
  batchNumber: text("batch_number").notNull(),
  receivedQuantity: decimal("received_quantity", { precision: 10, scale: 2 }).notNull(),
  remainingQuantity: decimal("remaining_quantity", { precision: 10, scale: 2 }).notNull(),
  unitCost: decimal("unit_cost", { precision: 10, scale: 2 }).notNull().default("0.00"),
  receivedAt: timestamp("received_at").defaultNow().notNull(),
  expiryDate: timestamp("expiry_date"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("inventory_batches_restaurant_item_idx").on(table.restaurantId, table.inventoryItemId),
  index("inventory_batches_fefo_idx").on(table.restaurantId, table.inventoryItemId, table.expiryDate, table.receivedAt),
  index("inventory_batches_po_idx").on(table.purchaseOrderId),
]);

export const inventoryBatchMovements = pgTable("inventory_batch_movements", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  batchId: varchar("batch_id").notNull().references(() => inventoryBatches.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  inventoryTransactionId: varchar("inventory_transaction_id").references(() => inventoryTransactions.id, { onDelete: "set null" }),
  orderId: varchar("order_id").references((): any => orders.id, { onDelete: "set null" }),
  wasteLogId: varchar("waste_log_id").references(() => inventoryWasteLogs.id, { onDelete: "set null" }),
  movementType: text("movement_type").notNull(), // receive, deduct, restore, waste, adjustment
  quantity: decimal("quantity", { precision: 10, scale: 2 }).notNull(),
  previousRemaining: decimal("previous_remaining", { precision: 10, scale: 2 }).notNull(),
  newRemaining: decimal("new_remaining", { precision: 10, scale: 2 }).notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("inventory_batch_movements_batch_idx").on(table.restaurantId, table.batchId),
  index("inventory_batch_movements_order_idx").on(table.restaurantId, table.orderId),
]);

export type InventoryBatch = typeof inventoryBatches.$inferSelect;
export type InventoryBatchMovement = typeof inventoryBatchMovements.$inferSelect;

// ============================================================================
// PREP RECIPES & SUB-RECIPE PRODUCTION
// ============================================================================

export const prepRecipes = pgTable("prep_recipes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  targetInventoryItemId: varchar("target_inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  expectedYield: decimal("expected_yield", { precision: 10, scale: 2 }).notNull(),
  yieldUnit: text("yield_unit").notNull(),
  shelfLifeDays: integer("shelf_life_days"),
  notes: text("notes"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("prep_recipes_restaurant_idx").on(table.restaurantId),
  uniqueIndex("prep_recipes_target_item_uq").on(table.restaurantId, table.targetInventoryItemId),
]);

export const prepRecipeIngredients = pgTable("prep_recipe_ingredients", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  prepRecipeId: varchar("prep_recipe_id").notNull().references(() => prepRecipes.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  quantity: decimal("quantity", { precision: 10, scale: 2 }).notNull(),
  unit: text("unit").notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("prep_recipe_ingredients_recipe_idx").on(table.prepRecipeId),
  uniqueIndex("prep_recipe_ingredients_unique").on(table.prepRecipeId, table.inventoryItemId),
]);

export const prepProductionLogs = pgTable("prep_production_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  prepRecipeId: varchar("prep_recipe_id").notNull().references(() => prepRecipes.id, { onDelete: "cascade" }),
  targetInventoryItemId: varchar("target_inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  resultingTransactionId: varchar("resulting_transaction_id").references(() => inventoryTransactions.id, { onDelete: "set null" }),
  resultingBatchId: varchar("resulting_batch_id").references(() => inventoryBatches.id, { onDelete: "set null" }),
  producedBy: varchar("produced_by").references(() => users.id, { onDelete: "set null" }),
  batchNumber: text("batch_number").notNull(),
  scaleFactor: decimal("scale_factor", { precision: 10, scale: 2 }).notNull().default("1.00"),
  expectedYield: decimal("expected_yield", { precision: 10, scale: 2 }).notNull(),
  actualYield: decimal("actual_yield", { precision: 10, scale: 2 }).notNull(),
  yieldVariance: decimal("yield_variance", { precision: 10, scale: 2 }).notNull().default("0.00"),
  productionLossQty: decimal("production_loss_qty", { precision: 10, scale: 2 }).notNull().default("0.00"),
  totalIngredientCost: decimal("total_ingredient_cost", { precision: 12, scale: 2 }).notNull().default("0.00"),
  actualUnitCost: decimal("actual_unit_cost", { precision: 10, scale: 2 }).notNull().default("0.00"),
  idempotencyKey: text("idempotency_key"),
  notes: text("notes"),
  producedAt: timestamp("produced_at").defaultNow().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("prep_production_logs_restaurant_idx").on(table.restaurantId),
  index("prep_production_logs_recipe_idx").on(table.prepRecipeId),
  uniqueIndex("prep_production_logs_idempotency_idx")
    .on(table.restaurantId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
]);

export const prepProductionIngredients = pgTable("prep_production_ingredients", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  prepProductionLogId: varchar("prep_production_log_id").notNull().references(() => prepProductionLogs.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  inventoryTransactionId: varchar("inventory_transaction_id").references(() => inventoryTransactions.id, { onDelete: "set null" }),
  quantityConsumed: decimal("quantity_consumed", { precision: 10, scale: 2 }).notNull(),
  unit: text("unit").notNull(),
  unitCost: decimal("unit_cost", { precision: 10, scale: 2 }).notNull(),
  totalCost: decimal("total_cost", { precision: 12, scale: 2 }).notNull(),
  sourceBatchIds: jsonb("source_batch_ids").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("prep_production_ingredients_log_idx").on(table.prepProductionLogId),
]);

export type PrepRecipe = typeof prepRecipes.$inferSelect;
export type PrepRecipeIngredient = typeof prepRecipeIngredients.$inferSelect;
export type PrepProductionLog = typeof prepProductionLogs.$inferSelect;
export type PrepProductionIngredient = typeof prepProductionIngredients.$inferSelect;

// ============================================================================
// POS STOCK GUARDS, AUTO-86, INVOICE MATCHING & PO DISPATCH
// ============================================================================

export const inventoryControlSettings = pgTable("inventory_control_settings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  lowStockWarningEnabled: boolean("low_stock_warning_enabled").notNull().default(false),
  outOfStockBlockingEnabled: boolean("out_of_stock_blocking_enabled").notNull().default(false),
  auto86Enabled: boolean("auto_86_enabled").notNull().default(false),
  updatedBy: varchar("updated_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("inventory_control_settings_restaurant_uq").on(table.restaurantId),
]);

export interface PurchaseOrderInvoiceLine {
  purchaseOrderItemId: string;
  inventoryItemId: string;
  itemName: string;
  billedQuantity: string;
  receivedQuantity: string;
  billedUnitCost: string;
  poUnitCost: string;
  quantityVariance: string;
  priceVariance: string;
}

export const purchaseOrderInvoices = pgTable("purchase_order_invoices", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  purchaseOrderId: varchar("purchase_order_id").notNull().references(() => purchaseOrders.id, { onDelete: "cascade" }),
  invoiceNumber: text("invoice_number").notNull(),
  invoiceDate: timestamp("invoice_date").defaultNow().notNull(),
  billedSubtotal: decimal("billed_subtotal", { precision: 12, scale: 2 }).notNull(),
  receivedValue: decimal("received_value", { precision: 12, scale: 2 }).notNull(),
  quantityVariance: decimal("quantity_variance", { precision: 10, scale: 2 }).notNull().default("0.00"),
  priceVariance: decimal("price_variance", { precision: 12, scale: 2 }).notNull().default("0.00"),
  lineItems: jsonb("line_items").$type<PurchaseOrderInvoiceLine[]>().notNull().default([]),
  reviewStatus: text("review_status").notNull().default("pending"), // pending, approved, disputed, resolved
  reviewNotes: text("review_notes"),
  reviewedBy: varchar("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("purchase_order_invoices_restaurant_idx").on(table.restaurantId),
  index("purchase_order_invoices_po_idx").on(table.purchaseOrderId),
  uniqueIndex("purchase_order_invoices_unique_num").on(table.restaurantId, table.purchaseOrderId, table.invoiceNumber),
]);

export const purchaseOrderDispatches = pgTable("purchase_order_dispatches", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  purchaseOrderId: varchar("purchase_order_id").notNull().references(() => purchaseOrders.id, { onDelete: "cascade" }),
  channel: text("channel").notNull(), // printable, dry_run_email, dry_run_whatsapp
  recipient: text("recipient"),
  status: text("status").notNull().default("simulated"), // simulated, printed
  referenceCode: text("reference_code").notNull(),
  dispatchedBy: varchar("dispatched_by").references(() => users.id, { onDelete: "set null" }),
  notes: text("notes"),
  dispatchedAt: timestamp("dispatched_at").defaultNow().notNull(),
}, (table) => [
  index("purchase_order_dispatches_restaurant_idx").on(table.restaurantId),
  index("purchase_order_dispatches_po_idx").on(table.purchaseOrderId),
]);

export type InventoryControlSettings = typeof inventoryControlSettings.$inferSelect;
export type PurchaseOrderInvoice = typeof purchaseOrderInvoices.$inferSelect;
export type PurchaseOrderDispatch = typeof purchaseOrderDispatches.$inferSelect;

export type InsertInventoryWasteLog = z.infer<typeof insertInventoryWasteLogSchema>;
export type InventoryWasteLog = typeof inventoryWasteLogs.$inferSelect;

// ============================================================================
// STOCKTAKE & RECONCILIATION
// ============================================================================

export const stocktakeSessions = pgTable("stocktake_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  sessionNumber: text("session_number").notNull(),
  title: text("title").notNull(),
  status: text("status").notNull().default("draft"), // draft, in_progress, submitted, approved, cancelled
  notes: text("notes"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  submittedBy: varchar("submitted_by").references(() => users.id, { onDelete: "set null" }),
  submittedAt: timestamp("submitted_at"),
  approvedBy: varchar("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at"),
  cancelledBy: varchar("cancelled_by").references(() => users.id, { onDelete: "set null" }),
  cancelledAt: timestamp("cancelled_at"),
  approvalIdempotencyKey: text("approval_idempotency_key"),
  totalItemsCounted: integer("total_items_counted").notNull().default(0),
  totalVarianceCost: decimal("total_variance_cost", { precision: 12, scale: 2 }).notNull().default("0.00"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("stocktake_sessions_restaurant_id_idx").on(table.restaurantId),
  index("stocktake_sessions_status_idx").on(table.restaurantId, table.status),
  uniqueIndex("stocktake_sessions_restaurant_number_idx").on(table.restaurantId, table.sessionNumber),
  uniqueIndex("stocktake_sessions_approval_idempotency_idx")
    .on(table.restaurantId, table.approvalIdempotencyKey)
    .where(sql`${table.approvalIdempotencyKey} IS NOT NULL`),
]);

export const stocktakeItems = pgTable("stocktake_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  stocktakeSessionId: varchar("stocktake_session_id").notNull().references(() => stocktakeSessions.id, { onDelete: "cascade" }),
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  itemName: text("item_name").notNull(),
  unit: text("unit").notNull(),
  systemQuantity: decimal("system_quantity", { precision: 10, scale: 2 }).notNull(),
  countedQuantity: decimal("counted_quantity", { precision: 10, scale: 2 }).notNull(),
  varianceQuantity: decimal("variance_quantity", { precision: 10, scale: 2 }).notNull(),
  unitCost: decimal("unit_cost", { precision: 10, scale: 2 }).notNull(),
  varianceCost: decimal("variance_cost", { precision: 12, scale: 2 }).notNull(),
  inventoryTransactionId: varchar("inventory_transaction_id").references(() => inventoryTransactions.id, { onDelete: "set null" }),
  countedBy: varchar("counted_by").references(() => users.id, { onDelete: "set null" }),
  countedAt: timestamp("counted_at").defaultNow().notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("stocktake_items_session_id_idx").on(table.stocktakeSessionId),
  index("stocktake_items_inventory_item_id_idx").on(table.inventoryItemId),
  uniqueIndex("stocktake_items_session_item_idx").on(table.stocktakeSessionId, table.inventoryItemId),
]);

export type StocktakeSession = typeof stocktakeSessions.$inferSelect;
export type StocktakeItem = typeof stocktakeItems.$inferSelect;

// ============================================================================
// RECIPE COSTING - Links menu items/modifiers to inventory ingredients
// ============================================================================

export const menuItemRecipes = pgTable("menu_item_recipes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  menuItemId: varchar("menu_item_id").notNull().references(() => menuItems.id, { onDelete: "cascade" }),
  modifierId: varchar("modifier_id").references(() => modifiers.id, { onDelete: "cascade" }), // null = applies to base item, set = applies to this variant
  inventoryItemId: varchar("inventory_item_id").notNull().references(() => inventoryItems.id, { onDelete: "cascade" }),
  quantity: decimal("quantity", { precision: 10, scale: 4 }).notNull(), // how much inventory used per 1 sale
  unit: text("unit").notNull(), // kg, pcs, ml etc
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("menu_item_recipes_restaurant_id_idx").on(table.restaurantId),
  index("menu_item_recipes_menu_item_id_idx").on(table.menuItemId),
  index("menu_item_recipes_modifier_id_idx").on(table.modifierId),
  index("menu_item_recipes_inventory_item_id_idx").on(table.inventoryItemId),
]);

// Recipe Costing
export const insertMenuItemRecipeSchema = createInsertSchema(menuItemRecipes).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertMenuItemRecipe = z.infer<typeof insertMenuItemRecipeSchema>;
export type MenuItemRecipe = typeof menuItemRecipes.$inferSelect;

// ============================================================================
// DINING TABLES & QR CODES
// ============================================================================

export const diningTables = pgTable("dining_tables", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  number: text("number").notNull(), // "1", "A1", "Patio-3"
  name: text("name"), // "Window Booth", "Private Room"
  capacity: integer("capacity").default(4),
  section: text("section"), // "Main Floor", "Patio", "Bar"
  assignedServerId: varchar("assigned_server_id").references(() => users.id, { onDelete: "set null" }),
  status: text("status").default("available"), // available, occupied, reserved, cleaning
  isActive: boolean("is_active").default(true),
  positionX: integer("position_x"), // For floor plan
  positionY: integer("position_y"), // For floor plan
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("dining_tables_restaurant_number_idx").on(table.restaurantId, table.number),
  index("dining_tables_restaurant_id_idx").on(table.restaurantId),
  index("dining_tables_status_idx").on(table.status),
  index("dining_tables_assigned_server_idx").on(table.restaurantId, table.assignedServerId),
]);

// Customer & floor service requests (waiter calls, bill requests, etc.)
export const serviceRequests = pgTable("service_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  tableId: varchar("table_id").references(() => diningTables.id, { onDelete: "set null" }),
  orderId: varchar("order_id").references(() => orders.id, { onDelete: "set null" }),
  qrTokenId: varchar("qr_token_id").references(() => qrTokens.id, { onDelete: "set null" }),
  requestType: text("request_type").notNull(), // waiter_call, bill_request, water_cutlery, assistance
  status: text("status").notNull().default("open"), // open, acknowledged, resolved, cancelled
  source: text("source").notNull().default("qr"), // qr, pos
  customerName: text("customer_name"),
  notes: text("notes"),
  assignedTo: varchar("assigned_to").references(() => users.id, { onDelete: "set null" }),
  acknowledgedBy: varchar("acknowledged_by").references(() => users.id, { onDelete: "set null" }),
  acknowledgedAt: timestamp("acknowledged_at"),
  resolvedBy: varchar("resolved_by").references(() => users.id, { onDelete: "set null" }),
  resolvedAt: timestamp("resolved_at"),
  resolutionNotes: text("resolution_notes"),
  cancelledBy: varchar("cancelled_by").references(() => users.id, { onDelete: "set null" }),
  cancelledAt: timestamp("cancelled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("service_requests_restaurant_id_idx").on(table.restaurantId),
  index("service_requests_restaurant_status_idx").on(table.restaurantId, table.status),
  index("service_requests_table_id_idx").on(table.tableId),
  index("service_requests_assigned_to_idx").on(table.restaurantId, table.assignedTo),
]);

// QR tokens for table ordering
export const qrTokens = pgTable("qr_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  tableId: varchar("table_id").references(() => diningTables.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(), // Short unique token for URL
  qrCodeUrl: text("qr_code_url"), // Generated QR code image URL
  tokenType: text("token_type").default("table"), // table, takeaway, event
  isActive: boolean("is_active").default(true),
  scansCount: integer("scans_count").default(0),
  lastScannedAt: timestamp("last_scanned_at"),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("qr_tokens_token_idx").on(table.token),
  index("qr_tokens_restaurant_id_idx").on(table.restaurantId),
  index("qr_tokens_table_id_idx").on(table.tableId),
]);

// ============================================================================
// CRM: CUSTOMERS
// ============================================================================

export const customers = pgTable("customers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  phone: text("phone"),
  normalizedPhone: text("normalized_phone"),
  email: text("email"),
  normalizedEmail: text("normalized_email"),
  birthday: date("birthday"),
  notes: text("notes"),
  loyaltyPointsBalance: integer("loyalty_points_balance").notNull().default(0),
  lifetimePointsEarned: integer("lifetime_points_earned").notNull().default(0),
  loyaltyTier: text("loyalty_tier").notNull().default("Bronze"),
  emailOptIn: boolean("email_opt_in").notNull().default(false),
  whatsappOptIn: boolean("whatsapp_opt_in").notNull().default(false),
  preferredChannel: text("preferred_channel").notNull().default("none"), // none, email, whatsapp, both
  consentUpdatedAt: timestamp("consent_updated_at"),
  unsubscribedAt: timestamp("unsubscribed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("customers_restaurant_id_idx").on(table.restaurantId),
  index("customers_restaurant_name_idx").on(table.restaurantId, table.name),
]);

export const loyaltySettings = pgTable("loyalty_settings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().unique().references(() => restaurants.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  pointsPerUnit: decimal("points_per_unit", { precision: 10, scale: 4 }).notNull().default("1.0000"),
  minQualifyingSpend: decimal("min_qualifying_spend", { precision: 10, scale: 2 }).notNull().default("0.00"),
  redemptionValuePerPoint: decimal("redemption_value_per_point", { precision: 10, scale: 4 }).notNull().default("0.1000"),
  minRedeemPoints: integer("min_redeem_points").notNull().default(1),
  maxRedeemPercent: integer("max_redeem_percent").notNull().default(50),
  expiryDays: integer("expiry_days"),
  tierConfig: jsonb("tier_config").$type<Array<{ name: string; minPoints: number }>>().notNull().default([
    { name: "Bronze", minPoints: 0 },
    { name: "Silver", minPoints: 500 },
    { name: "Gold", minPoints: 1500 },
  ]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const loyaltyTransactions = pgTable("loyalty_transactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  customerId: varchar("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  orderId: varchar("order_id").references(() => orders.id, { onDelete: "set null" }),
  refundId: varchar("refund_id"),
  type: text("type").notNull(), // earned, redeemed, expired, reversed
  pointsDelta: integer("points_delta").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  currencyAmount: decimal("currency_amount", { precision: 10, scale: 2 }),
  idempotencyKey: text("idempotency_key"),
  expiresAt: timestamp("expires_at"),
  notes: text("notes"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("loyalty_tx_restaurant_customer_idx").on(table.restaurantId, table.customerId, table.createdAt),
  index("loyalty_tx_order_idx").on(table.orderId),
]);

export interface CustomerSegmentRules {
  minVisits?: number;
  maxVisits?: number;
  minLifetimeSpend?: number;
  maxInactiveDays?: number;
  minInactiveDays?: number;
  loyaltyTier?: string;
  hasBirthdayMonth?: number;
}

export const customerSegments = pgTable("customer_segments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  rules: jsonb("rules").$type<CustomerSegmentRules>().notNull().default({}),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("customer_segments_restaurant_idx").on(table.restaurantId),
]);

export const campaigns = pgTable("campaigns", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  segmentId: varchar("segment_id").references(() => customerSegments.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  channel: text("channel").notNull(), // email, whatsapp
  status: text("status").notNull().default("draft"), // draft, scheduled, completed
  subject: text("subject"),
  messageBody: text("message_body").notNull(),
  scheduledAt: timestamp("scheduled_at"),
  completedAt: timestamp("completed_at"),
  recipientCount: integer("recipient_count").notNull().default(0),
  sentCount: integer("sent_count").notNull().default(0),
  skippedOptOutCount: integer("skipped_opt_out_count").notNull().default(0),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("campaigns_restaurant_status_idx").on(table.restaurantId, table.status),
]);

export const campaignDeliveries = pgTable("campaign_deliveries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  campaignId: varchar("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
  customerId: varchar("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  channel: text("channel").notNull(), // email, whatsapp
  recipientAddress: text("recipient_address"),
  status: text("status").notNull(), // queued, sent, skipped_opt_out, skipped_missing_contact, failed
  providerName: text("provider_name"),
  providerMessageId: text("provider_message_id"),
  errorMessage: text("error_message"),
  sentAt: timestamp("sent_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("campaign_deliveries_campaign_idx").on(table.restaurantId, table.campaignId),
  uniqueIndex("campaign_deliveries_campaign_customer_uq").on(table.campaignId, table.customerId),
]);

// ============================================================================
// ORDERS & ORDER ITEMS
// ============================================================================

export const orders = pgTable("orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  currency: text("currency").notNull(),
  tableId: varchar("table_id").references(() => diningTables.id, { onDelete: "set null" }),
  serverId: varchar("server_id").references(() => users.id, { onDelete: "set null" }),
  customerId: varchar("customer_id").references(() => customers.id, { onDelete: "set null" }),
  qrTokenId: varchar("qr_token_id").references(() => qrTokens.id, { onDelete: "set null" }),
  orderNumber: text("order_number").notNull(),
  displayNumber: integer("display_number"), // Short number for kitchen display
  status: text("status").default("pending"), // pending, confirmed, preparing, ready, served, completed, cancelled
  priority: text("priority").notNull().default("normal"), // normal, high, rush
  orderType: text("order_type").default("dine_in"), // dine_in, takeaway, delivery, pickup
  source: text("source").default("pos"), // pos, qr, online, phone
  subtotal: decimal("subtotal", { precision: 10, scale: 2 }).default("0.00"),
  taxAmount: decimal("tax_amount", { precision: 10, scale: 2 }).default("0.00"),
  tipAmount: decimal("tip_amount", { precision: 10, scale: 2 }).default("0.00"),
  discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }).default("0.00"),
  loyaltyPointsRedeemed: integer("loyalty_points_redeemed").notNull().default(0),
  loyaltyDiscountAmount: decimal("loyalty_discount_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
  total: decimal("total", { precision: 10, scale: 2 }).default("0.00"),
  paidAmount: decimal("paid_amount", { precision: 10, scale: 2 }).default("0.00"),
  notes: text("notes"),
  customerName: text("customer_name"),
  customerPhone: text("customer_phone"),
  customerEmail: text("customer_email"),
  guestCount: integer("guest_count").default(1),
  estimatedReadyAt: timestamp("estimated_ready_at"),
  completedAt: timestamp("completed_at"),
  cancelledAt: timestamp("cancelled_at"),
  cancelReason: text("cancel_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("orders_restaurant_id_idx").on(table.restaurantId),
  index("orders_currency_idx").on(table.currency),
  index("orders_table_id_idx").on(table.tableId),
  index("orders_server_id_idx").on(table.serverId),
  index("orders_status_idx").on(table.status),
  index("orders_order_type_idx").on(table.orderType),
  index("orders_created_at_idx").on(table.createdAt),
  uniqueIndex("orders_restaurant_order_number_idx").on(table.restaurantId, table.orderNumber),
]);

// Order items (line items in an order)
export const orderItems = pgTable("order_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  menuItemId: varchar("menu_item_id").references(() => menuItems.id, { onDelete: "set null" }),
  name: text("name").notNull(), // Denormalized for historical accuracy
  quantity: integer("quantity").notNull().default(1),
  unitPrice: decimal("unit_price", { precision: 10, scale: 2 }).notNull(),
  modifiersPrice: decimal("modifiers_price", { precision: 10, scale: 2 }).default("0.00"),
  totalPrice: decimal("total_price", { precision: 10, scale: 2 }).notNull(),
  modifiers: jsonb("modifiers").default([]), // Array of selected modifiers with prices
  notes: text("notes"),
  status: text("status").default("pending"), // pending, preparing, ready, served, cancelled
  sentToKitchenAt: timestamp("sent_to_kitchen_at"),
  preparedAt: timestamp("prepared_at"),
  servedAt: timestamp("served_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("order_items_order_id_idx").on(table.orderId),
  index("order_items_menu_item_id_idx").on(table.menuItemId),
  index("order_items_status_idx").on(table.status),
]);

// Order status history for audit trail
export const orderStatusHistory = pgTable("order_status_history", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  userId: varchar("user_id").references(() => users.id, { onDelete: "set null" }),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("order_status_history_order_id_idx").on(table.orderId),
  index("order_status_history_created_at_idx").on(table.createdAt),
]);

// ============================================================================
// PAYMENTS & SPLIT PAYMENTS
// ============================================================================

export const payments = pgTable("payments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  currency: text("currency").notNull(),
  splitSessionId: varchar("split_session_id").references(() => splitSessions.id, { onDelete: "set null" }),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  tipAmount: decimal("tip_amount", { precision: 10, scale: 2 }).default("0.00"),
  method: text("method").notNull(), // cash, card, mobile, gift_card, other
  status: text("status").default("pending"), // pending, completed, failed, refunded, partially_refunded
  transactionId: text("transaction_id"), // External payment processor ID
  cardLastFour: text("card_last_four"),
  cardBrand: text("card_brand"),
  receiptUrl: text("receipt_url"),
  refundedAmount: decimal("refunded_amount", { precision: 10, scale: 2 }).default("0.00"),
  metadata: jsonb("metadata").default({}), // Extra payment data
  processedAt: timestamp("processed_at"),
  refundedAt: timestamp("refunded_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("payments_order_id_idx").on(table.orderId),
  index("payments_restaurant_id_idx").on(table.restaurantId),
  index("payments_currency_idx").on(table.currency),
  index("payments_split_session_id_idx").on(table.splitSessionId),
  index("payments_status_idx").on(table.status),
  index("payments_method_idx").on(table.method),
  uniqueIndex("payments_order_provider_tx_unique")
    .on(table.orderId, table.method, table.transactionId)
    .where(sql`${table.transactionId} IS NOT NULL AND ${table.status} != 'failed'`),
]);

// Payment Webhook Events table (idempotent provider event deduplication & audit log)
export const paymentWebhookEvents = pgTable("payment_webhook_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  eventId: text("event_id").notNull(),
  eventType: text("event_type").notNull(),
  orderId: varchar("order_id").references(() => orders.id, { onDelete: "set null" }),
  paymentId: varchar("payment_id").references(() => payments.id, { onDelete: "set null" }),
  status: text("status").notNull().default("processed"),
  payload: jsonb("payload").default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("payment_webhook_events_provider_event_id_unique").on(table.provider, table.eventId),
  index("payment_webhook_events_restaurant_id_idx").on(table.restaurantId),
  index("payment_webhook_events_order_id_idx").on(table.orderId),
]);

// Order Refunds table (for granular refund audit trail and immutable currency snapshot)
export const orderRefunds = pgTable("order_refunds", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  paymentId: varchar("payment_id").references(() => payments.id, { onDelete: "set null" }),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").notNull(),
  reason: text("reason"),
  refundedBy: varchar("refunded_by").references(() => users.id, { onDelete: "set null" }),
  status: text("status").notNull().default("completed"), // completed, pending, failed
  gatewayRefundId: text("gateway_refund_id"),
  idempotencyKey: text("idempotency_key"),
  metadata: jsonb("metadata").default({}),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("order_refunds_order_id_idx").on(table.orderId),
  index("order_refunds_payment_id_idx").on(table.paymentId),
  index("order_refunds_restaurant_id_idx").on(table.restaurantId),
  index("order_refunds_currency_idx").on(table.currency),
  uniqueIndex("order_refunds_idempotency_idx")
    .on(table.paymentId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
]);


// Split payment sessions
// Mode A = item-based, Mode B = amount-based, Mode C = equal split
export const splitSessions = pgTable("split_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  splitType: text("split_type").notNull(), // equal (C), by_item (A), by_amount (B)
  totalShares: integer("total_shares").default(1),
  status: text("status").default("active"), // active, locked, completed, cancelled
  createdById: varchar("created_by_id").references(() => users.id, { onDelete: "set null" }),
  lockedAt: timestamp("locked_at"), // Once locked, no more changes to shares
  metadata: jsonb("metadata").default({}), // Mode-specific data
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("split_sessions_order_id_idx").on(table.orderId),
  index("split_sessions_status_idx").on(table.status),
]);

// Individual shares in a split session - supports partial payments
export const splitShares = pgTable("split_shares", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  splitSessionId: varchar("split_session_id").notNull().references(() => splitSessions.id, { onDelete: "cascade" }),
  shareNumber: integer("share_number").notNull(),
  label: text("label"), // Payer name/identifier (e.g., "Guest 1", "Alice")
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(), // Assigned amount for this share
  tipAmount: decimal("tip_amount", { precision: 10, scale: 2 }).default("0.00"), // Tip target
  paidAmount: decimal("paid_amount", { precision: 10, scale: 2 }).default("0.00"), // Amount paid so far
  paidTip: decimal("paid_tip", { precision: 10, scale: 2 }).default("0.00"), // Tip paid so far
  itemIds: jsonb("item_ids").default([]), // Order item IDs for by_item split (Mode A)
  status: text("status").default("pending"), // pending, partial, paid, cancelled
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("split_shares_split_session_id_idx").on(table.splitSessionId),
  index("split_shares_status_idx").on(table.status),
  uniqueIndex("split_shares_session_number_idx").on(table.splitSessionId, table.shareNumber),
]);

// Payments applied to specific shares (for partial payment tracking)
export const splitSharePayments = pgTable("split_share_payments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  splitShareId: varchar("split_share_id").notNull().references(() => splitShares.id, { onDelete: "cascade" }),
  paymentId: varchar("payment_id").notNull().references(() => payments.id, { onDelete: "cascade" }),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(), // Amount from this payment applied to share
  tipAmount: decimal("tip_amount", { precision: 10, scale: 2 }).default("0.00"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("split_share_payments_share_id_idx").on(table.splitShareId),
  index("split_share_payments_payment_id_idx").on(table.paymentId),
]);

// ============================================================================
// REFRESH TOKENS (for JWT refresh token storage)
// ============================================================================

export const refreshTokens = pgTable("refresh_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tokenId: varchar("token_id").notNull().unique(),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  restaurantId: varchar("restaurant_id").references(() => restaurants.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at").notNull(),
  revokedAt: timestamp("revoked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("refresh_tokens_token_id_idx").on(table.tokenId),
  index("refresh_tokens_user_id_idx").on(table.userId),
  index("refresh_tokens_expires_at_idx").on(table.expiresAt),
]);

// ============================================================================
// INSERT SCHEMAS (for validation with Zod)
// ============================================================================

export const insertRestaurantSchema = createInsertSchema(restaurants, {
  openingHours: z.array(z.object({ day: z.string(), hours: z.string() })).nullable().optional(),
}).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertRestaurantDomainSchema = createInsertSchema(restaurantDomains).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertRestaurantFeatureSchema = createInsertSchema(restaurantFeatureAllowlist).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertRestaurantSettingSchema = createInsertSchema(restaurantSettings).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastLoginAt: true,
  emailVerifiedAt: true,
});

export const insertRoleSchema = createInsertSchema(roles).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertRestaurantUserSchema = createInsertSchema(restaurantUsers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertMenuSchema = createInsertSchema(menus).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertCategorySchema = createInsertSchema(categories).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertMenuItemSchema = createInsertSchema(menuItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertModifierGroupSchema = createInsertSchema(modifierGroups).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertModifierSchema = createInsertSchema(modifiers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertDiningTableSchema = createInsertSchema(diningTables).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertServiceRequestSchema = createInsertSchema(serviceRequests).omit({
  id: true,
  acknowledgedAt: true,
  resolvedAt: true,
  cancelledAt: true,
  createdAt: true,
  updatedAt: true,
});

export const insertQrTokenSchema = createInsertSchema(qrTokens).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastScannedAt: true,
});

export const insertCustomerSchema = createInsertSchema(customers).omit({
  id: true,
  normalizedPhone: true,
  normalizedEmail: true,
  createdAt: true,
  updatedAt: true,
});

export const insertOrderSchema = createInsertSchema(orders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  completedAt: true,
  cancelledAt: true,
});

export const insertOrderItemSchema = createInsertSchema(orderItems).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  sentToKitchenAt: true,
  preparedAt: true,
  servedAt: true,
});

export const insertOrderStatusHistorySchema = createInsertSchema(orderStatusHistory).omit({
  id: true,
  createdAt: true,
});

export const insertPaymentSchema = createInsertSchema(payments).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  processedAt: true,
  refundedAt: true,
});

export const insertOrderRefundSchema = createInsertSchema(orderRefunds).omit({
  id: true,
  createdAt: true,
});


export const insertSplitSessionSchema = createInsertSchema(splitSessions).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lockedAt: true,
});

export const insertSplitShareSchema = createInsertSchema(splitShares).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertSplitSharePaymentSchema = createInsertSchema(splitSharePayments).omit({
  id: true,
  createdAt: true,
});

export const insertRefreshTokenSchema = createInsertSchema(refreshTokens).omit({
  id: true,
  createdAt: true,
  revokedAt: true,
});

// ============================================================================
// TYPES - Export all insert and select types
// ============================================================================

// Restaurants
export type InsertRestaurant = z.infer<typeof insertRestaurantSchema>;
export type Restaurant = typeof restaurants.$inferSelect;

export type InsertRestaurantDomain = z.infer<typeof insertRestaurantDomainSchema>;
export type RestaurantDomain = typeof restaurantDomains.$inferSelect;

export type InsertRestaurantFeature = z.infer<typeof insertRestaurantFeatureSchema>;
export type RestaurantFeature = typeof restaurantFeatureAllowlist.$inferSelect;

export type InsertRestaurantSetting = z.infer<typeof insertRestaurantSettingSchema>;
export type RestaurantSetting = typeof restaurantSettings.$inferSelect;

// Users & Roles
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

export type InsertRole = z.infer<typeof insertRoleSchema>;
export type Role = typeof roles.$inferSelect;

export type InsertRestaurantUser = z.infer<typeof insertRestaurantUserSchema>;
export type RestaurantUser = typeof restaurantUsers.$inferSelect;

// Menus
export type InsertMenu = z.infer<typeof insertMenuSchema>;
export type Menu = typeof menus.$inferSelect;

export type InsertCategory = z.infer<typeof insertCategorySchema>;
export type Category = typeof categories.$inferSelect;

export type InsertMenuItem = z.infer<typeof insertMenuItemSchema>;
export type MenuItem = typeof menuItems.$inferSelect;

export type InsertModifierGroup = z.infer<typeof insertModifierGroupSchema>;
export type ModifierGroup = typeof modifierGroups.$inferSelect;

export type InsertModifier = z.infer<typeof insertModifierSchema>;
export type Modifier = typeof modifiers.$inferSelect;

// Tables & QR
export type InsertDiningTable = z.infer<typeof insertDiningTableSchema>;
export type DiningTable = typeof diningTables.$inferSelect;

export type InsertServiceRequest = z.infer<typeof insertServiceRequestSchema>;
export type ServiceRequest = typeof serviceRequests.$inferSelect;

export type InsertQrToken = z.infer<typeof insertQrTokenSchema>;
export type QrToken = typeof qrTokens.$inferSelect;

// Customers & Loyalty
export type InsertCustomer = z.infer<typeof insertCustomerSchema>;
export type Customer = typeof customers.$inferSelect;
export type LoyaltySettings = typeof loyaltySettings.$inferSelect;
export type LoyaltyTransaction = typeof loyaltyTransactions.$inferSelect;
export type CustomerSegment = typeof customerSegments.$inferSelect;
export type Campaign = typeof campaigns.$inferSelect;
export type CampaignDelivery = typeof campaignDeliveries.$inferSelect;

// Orders
export type InsertOrder = z.infer<typeof insertOrderSchema>;
export type Order = typeof orders.$inferSelect;

export type InsertOrderItem = z.infer<typeof insertOrderItemSchema>;
export type OrderItem = typeof orderItems.$inferSelect;

export type InsertOrderStatusHistory = z.infer<typeof insertOrderStatusHistorySchema>;
export type OrderStatusHistory = typeof orderStatusHistory.$inferSelect;

// Payments
export type InsertPayment = z.infer<typeof insertPaymentSchema>;
export type Payment = typeof payments.$inferSelect;

// Refunds
export type InsertOrderRefund = z.infer<typeof insertOrderRefundSchema>;
export type OrderRefund = typeof orderRefunds.$inferSelect;


export type InsertSplitSession = z.infer<typeof insertSplitSessionSchema>;
export type SplitSession = typeof splitSessions.$inferSelect;

export type InsertSplitShare = z.infer<typeof insertSplitShareSchema>;
export type SplitShare = typeof splitShares.$inferSelect;

export type InsertSplitSharePayment = z.infer<typeof insertSplitSharePaymentSchema>;
export type SplitSharePayment = typeof splitSharePayments.$inferSelect;

export type InsertRefreshToken = z.infer<typeof insertRefreshTokenSchema>;
export type RefreshToken = typeof refreshTokens.$inferSelect;

// ============================================================================
// AUTH SCHEMAS
// ============================================================================

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

export const registerSchema = insertUserSchema.extend({
  password: z.string().min(6),
  confirmPassword: z.string().min(6),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;

// ============================================================================
// ADMIN AUDIT LOGS - Track super admin actions
// ============================================================================

export const adminAuditLogs = pgTable("admin_audit_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  adminUserId: varchar("admin_user_id").notNull().references(() => users.id),
  action: text("action").notNull(), // e.g., "restaurant.create", "restaurant.suspend", "feature.update"
  targetType: text("target_type").notNull(), // "restaurant", "user", "feature", "setting", "domain"
  targetId: varchar("target_id").notNull(),
  targetName: text("target_name"), // Human-readable name for reference
  previousValue: jsonb("previous_value"),
  newValue: jsonb("new_value"),
  metadata: jsonb("metadata").default({}), // Additional context
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("admin_audit_logs_admin_user_id_idx").on(table.adminUserId),
  index("admin_audit_logs_target_type_idx").on(table.targetType),
  index("admin_audit_logs_target_id_idx").on(table.targetId),
  index("admin_audit_logs_action_idx").on(table.action),
  index("admin_audit_logs_created_at_idx").on(table.createdAt),
]);

// ============================================================================
// TABLE RESERVATIONS & WAITLIST
// ============================================================================

export const tableReservations = pgTable("table_reservations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  tableId: varchar("table_id").references(() => diningTables.id, { onDelete: "set null" }),
  customerId: varchar("customer_id").references(() => customers.id, { onDelete: "set null" }),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  customerEmail: text("customer_email"),
  partySize: integer("party_size").notNull(),
  reservedFor: timestamp("reserved_for").notNull(),
  durationMinutes: integer("duration_minutes").notNull().default(90),
  status: text("status").notNull().default("confirmed"), // pending, confirmed, seated, completed, cancelled, no_show
  notes: text("notes"),
  seatedAt: timestamp("seated_at"),
  cancelledAt: timestamp("cancelled_at"),
  cancelReason: text("cancel_reason"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("table_reservations_restaurant_id_idx").on(table.restaurantId),
  index("table_reservations_table_id_idx").on(table.tableId),
  index("table_reservations_reserved_for_idx").on(table.reservedFor),
  index("table_reservations_status_idx").on(table.status),
]);

export const waitlistEntries = pgTable("waitlist_entries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  customerId: varchar("customer_id").references(() => customers.id, { onDelete: "set null" }),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  customerEmail: text("customer_email"),
  partySize: integer("party_size").notNull(),
  estimatedWaitMinutes: integer("estimated_wait_minutes").notNull().default(15),
  status: text("status").notNull().default("waiting"), // waiting, notified, seated, cancelled, expired
  assignedTableId: varchar("assigned_table_id").references(() => diningTables.id, { onDelete: "set null" }),
  notes: text("notes"),
  notifiedAt: timestamp("notified_at"),
  seatedAt: timestamp("seated_at"),
  cancelledAt: timestamp("cancelled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("waitlist_entries_restaurant_id_idx").on(table.restaurantId),
  index("waitlist_entries_status_idx").on(table.status),
  index("waitlist_entries_created_at_idx").on(table.createdAt),
]);

export type TableReservation = typeof tableReservations.$inferSelect;
export type InsertTableReservation = typeof tableReservations.$inferInsert;
export type WaitlistEntry = typeof waitlistEntries.$inferSelect;
export type InsertWaitlistEntry = typeof waitlistEntries.$inferInsert;

// ============================================================================
// STAFF SCHEDULING & TIME CLOCK
// ============================================================================

export const staffShifts = pgTable("staff_shifts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  roleName: text("role_name"),
  station: text("station"),
  startsAt: timestamp("starts_at").notNull(),
  endsAt: timestamp("ends_at").notNull(),
  hourlyRate: decimal("hourly_rate", { precision: 10, scale: 2 }).notNull().default("0.00"),
  status: text("status").notNull().default("scheduled"), // scheduled, confirmed, completed, cancelled, missed
  notes: text("notes"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("staff_shifts_restaurant_id_idx").on(table.restaurantId),
  index("staff_shifts_user_id_idx").on(table.userId),
  index("staff_shifts_starts_at_idx").on(table.startsAt),
]);

export const staffTimeClocks = pgTable("staff_time_clocks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  shiftId: varchar("shift_id").references(() => staffShifts.id, { onDelete: "set null" }),
  clockInAt: timestamp("clock_in_at").defaultNow().notNull(),
  breakStartAt: timestamp("break_start_at"),
  breakMinutes: integer("break_minutes").notNull().default(0),
  clockOutAt: timestamp("clock_out_at"),
  hourlyRate: decimal("hourly_rate", { precision: 10, scale: 2 }).notNull().default("0.00"),
  workedMinutes: integer("worked_minutes").notNull().default(0),
  laborCost: decimal("labor_cost", { precision: 12, scale: 2 }).notNull().default("0.00"),
  status: text("status").notNull().default("clocked_in"), // clocked_in, on_break, clocked_out
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("staff_time_clocks_restaurant_id_idx").on(table.restaurantId),
  index("staff_time_clocks_user_id_idx").on(table.userId),
  index("staff_time_clocks_clock_in_idx").on(table.clockInAt),
  index("staff_time_clocks_status_idx").on(table.status),
]);

export type StaffShift = typeof staffShifts.$inferSelect;
export type InsertStaffShift = typeof staffShifts.$inferInsert;
export type StaffTimeClock = typeof staffTimeClocks.$inferSelect;
export type InsertStaffTimeClock = typeof staffTimeClocks.$inferInsert;

// ============================================================================
// MULTI-LOCATION / ORGANIZATIONS
// ============================================================================

export const organizations = pgTable("organizations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  ownerUserId: varchar("owner_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("organizations_slug_idx").on(table.slug),
  index("organizations_owner_user_id_idx").on(table.ownerUserId),
]);

export const organizationRestaurants = pgTable("organization_restaurants", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: varchar("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  locationCode: text("location_code"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("organization_restaurants_unique_idx").on(table.organizationId, table.restaurantId),
  index("organization_restaurants_restaurant_id_idx").on(table.restaurantId),
]);

export const organizationMembers = pgTable("organization_members", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: varchar("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("viewer"), // owner, admin, viewer
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("organization_members_unique_idx").on(table.organizationId, table.userId),
  index("organization_members_user_id_idx").on(table.userId),
]);

export type Organization = typeof organizations.$inferSelect;
export type OrganizationRestaurant = typeof organizationRestaurants.$inferSelect;
export type OrganizationMember = typeof organizationMembers.$inferSelect;

// ============================================================================
// PROMOTIONS, COUPONS & HAPPY HOUR PRICING
// ============================================================================

export const promotions = pgTable("promotions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  promoType: text("promo_type").notNull().default("coupon"), // coupon | happy_hour | auto
  code: text("code"),
  discountType: text("discount_type").notNull(), // percentage | fixed
  discountValue: decimal("discount_value", { precision: 10, scale: 2 }).notNull(),
  maxDiscountAmount: decimal("max_discount_amount", { precision: 10, scale: 2 }),
  minOrderAmount: decimal("min_order_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
  scope: text("scope").notNull().default("order"), // order | item | category
  eligibleItemIds: jsonb("eligible_item_ids").$type<string[]>().notNull().default([]),
  eligibleCategoryIds: jsonb("eligible_category_ids").$type<string[]>().notNull().default([]),
  eligibleChannels: jsonb("eligible_channels").$type<Array<"pos" | "qr" | "online">>().notNull().default(["pos", "qr", "online"]),
  daysOfWeek: jsonb("days_of_week").$type<number[]>().notNull().default([]),
  happyHourStart: text("happy_hour_start"),
  happyHourEnd: text("happy_hour_end"),
  startsAt: timestamp("starts_at"),
  endsAt: timestamp("ends_at"),
  maxUses: integer("max_uses"),
  usedCount: integer("used_count").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("promotions_restaurant_id_idx").on(table.restaurantId),
  index("promotions_active_type_idx").on(table.restaurantId, table.isActive, table.promoType),
]);

export const promotionRedemptions = pgTable("promotion_redemptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  promotionId: varchar("promotion_id").notNull().references(() => promotions.id, { onDelete: "cascade" }),
  orderId: varchar("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  code: text("code"),
  channel: text("channel").notNull(), // pos | qr | online
  discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("promotion_redemptions_order_unique_idx").on(table.orderId),
  index("promotion_redemptions_restaurant_created_idx").on(table.restaurantId, table.createdAt),
  index("promotion_redemptions_promotion_id_idx").on(table.promotionId),
]);

export type Promotion = typeof promotions.$inferSelect;
export type InsertPromotion = typeof promotions.$inferInsert;
export type PromotionRedemption = typeof promotionRedemptions.$inferSelect;

// ============================================================================
// GIFT CARDS & STORE CREDIT LEDGER
// ============================================================================

export const giftCards = pgTable("gift_cards", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  code: text("code").notNull(),
  currency: text("currency").notNull(),
  initialBalance: decimal("initial_balance", { precision: 10, scale: 2 }).notNull(),
  currentBalance: decimal("current_balance", { precision: 10, scale: 2 }).notNull(),
  status: text("status").notNull().default("issued"), // issued | active | depleted | cancelled
  customerId: varchar("customer_id").references(() => customers.id, { onDelete: "set null" }),
  issuedBy: varchar("issued_by").references(() => users.id, { onDelete: "set null" }),
  activatedAt: timestamp("activated_at"),
  expiresAt: timestamp("expires_at"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("gift_cards_restaurant_status_idx").on(table.restaurantId, table.status),
]);

export const giftCardTransactions = pgTable("gift_card_transactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  restaurantId: varchar("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  giftCardId: varchar("gift_card_id").notNull().references(() => giftCards.id, { onDelete: "cascade" }),
  orderId: varchar("order_id").references(() => orders.id, { onDelete: "set null" }),
  txType: text("tx_type").notNull(), // issue | activate | redeem | refund | adjust
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  balanceAfter: decimal("balance_after", { precision: 10, scale: 2 }).notNull(),
  idempotencyKey: text("idempotency_key"),
  createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("gift_card_transactions_card_created_idx").on(table.giftCardId, table.createdAt),
  index("gift_card_transactions_restaurant_idx").on(table.restaurantId, table.createdAt),
]);

export type GiftCard = typeof giftCards.$inferSelect;
export type GiftCardTransaction = typeof giftCardTransactions.$inferSelect;

export const insertAdminAuditLogSchema = createInsertSchema(adminAuditLogs).omit({
  id: true,
  createdAt: true,
});

export type InsertAdminAuditLog = z.infer<typeof insertAdminAuditLogSchema>;
export type AdminAuditLog = typeof adminAuditLogs.$inferSelect;

// ============================================================================
// CONSTANTS - Enums for reference
// ============================================================================

export const ORDER_STATUSES = [
  "pending",
  "confirmed", 
  "preparing",
  "ready",
  "served",
  "completed",
  "cancelled",
] as const;

export const ORDER_TYPES = [
  "dine_in",
  "takeaway",
  "delivery",
  "pickup",
] as const;

export const PAYMENT_METHODS = [
  "cash",
  "card",
  "mobile",
  "gift_card",
  "other",
] as const;

export const PAYMENT_STATUSES = [
  "pending",
  "completed",
  "failed",
  "refunded",
  "partially_refunded",
] as const;

export const TABLE_STATUSES = [
  "available",
  "occupied",
  "reserved",
  "cleaning",
] as const;

export const SPLIT_TYPES = [
  "equal",
  "by_item",
  "by_amount",
  "custom",
] as const;