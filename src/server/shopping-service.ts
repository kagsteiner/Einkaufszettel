import { randomUUID } from "node:crypto";
import type { CompletionOperation } from "../shared/completion-operation.ts";
import {
  inferProductCategory,
  isProductCategory,
  type ProductCategory,
  productCategories,
} from "../shared/product-categories.ts";
import type { AuthenticatedUser } from "./auth-service.ts";
import type { AppDatabase } from "./database.ts";
import { inTransaction } from "./database.ts";
import { AppError, invalidInput } from "./errors.ts";
import type { ProductImageBacklog } from "./product-image-backlog.ts";
import { combineAmounts, type NormalizedQuantity, normalizeQuantity } from "./quantity.ts";
import { cleanRequiredText, normalizeComparableText } from "./text.ts";

const dayMilliseconds = 24 * 60 * 60 * 1_000;
const maximumRecurringIntervalDays = 35;
const maximumOverdueDays = 14;

type ItemRow = {
  category: ProductCategory;
  completed_at: string | null;
  completion_version: string;
  created_at: string;
  id: string;
  image_id: string | null;
  list_id: string;
  name: string;
  normalized_name: string;
  note: string | null;
  purchase_note: string | null;
  sort_position: number;
  updated_at: string;
};

type QuantityRow = {
  amount: string;
  id: string;
  item_id: string;
  normalized_unit: string;
  unit: string;
};

export type ShoppingItem = Readonly<{
  category: ProductCategory;
  completedAt: string | null;
  completionVersion: string;
  id: string;
  imageId: string | null;
  name: string;
  persistentNote: string | null;
  purchaseNote: string | null;
  quantities: ReadonlyArray<Readonly<{ amount: string; id: string; unit: string }>>;
  updatedAt: string;
}>;

export type RecurringSuggestion = Readonly<{
  category: ProductCategory;
  dueAt: string;
  itemId: string;
  lastPurchasedAt: string;
  name: string;
  persistentNote: string | null;
  quantities: ShoppingItem["quantities"];
}>;

export type ProductSuggestion = Readonly<{
  lastUsedAt: string;
  name: string;
  useCount: number;
}>;

export class ShoppingService {
  private readonly database: AppDatabase;

  private readonly imageBacklog?: ProductImageBacklog;

  constructor(database: AppDatabase, imageBacklog?: ProductImageBacklog) {
    this.imageBacklog = imageBacklog;
    this.database = database;
  }

  getState(user: AuthenticatedUser): unknown {
    const lists = this.database
      .prepare(
        `SELECT id, name, image_id, sort_position, updated_at
         FROM shopping_lists WHERE household_id = ? ORDER BY sort_position, created_at`,
      )
      .all(user.householdId) as Array<{
      id: string;
      image_id: string | null;
      name: string;
      sort_position: number;
      updated_at: string;
    }>;
    const itemRows = this.database
      .prepare(
        `SELECT i.* FROM items i JOIN shopping_lists l ON l.id = i.list_id
         WHERE l.household_id = ?`,
      )
      .all(user.householdId) as ItemRow[];
    const quantityRows = this.database
      .prepare(
        `SELECT q.* FROM quantity_parts q
         JOIN items i ON i.id = q.item_id JOIN shopping_lists l ON l.id = i.list_id
         WHERE l.household_id = ? ORDER BY q.sort_position, q.created_at`,
      )
      .all(user.householdId) as QuantityRow[];
    const quantitiesByItem = groupQuantities(quantityRows);
    const categoryIndex = new Map<string, number>(
      productCategories.map((category, index) => [category, index]),
    );
    const itemsByList = new Map<string, ShoppingItem[]>();
    for (const item of itemRows.sort((left, right) => {
      const completion = Number(Boolean(left.completed_at)) - Number(Boolean(right.completed_at));
      return (
        completion ||
        (categoryIndex.get(left.category) ?? 999) - (categoryIndex.get(right.category) ?? 999) ||
        left.sort_position - right.sort_position ||
        left.created_at.localeCompare(right.created_at)
      );
    })) {
      const items = itemsByList.get(item.list_id) || [];
      items.push(toItem(item, quantitiesByItem.get(item.id) || []));
      itemsByList.set(item.list_id, items);
    }

    const pantry = this.database
      .prepare("SELECT id, name FROM pantry_items WHERE household_id = ? ORDER BY normalized_name")
      .all(user.householdId);
    const members = this.database
      .prepare(
        `SELECT u.id, u.display_name AS displayName
         FROM users u JOIN household_members hm ON hm.user_id = u.id
         WHERE hm.household_id = ? ORDER BY u.display_name`,
      )
      .all(user.householdId);

    return {
      household: { id: user.householdId, name: user.householdName, members },
      lists: lists.map((list) => ({
        id: list.id,
        imageId: list.image_id,
        items: itemsByList.get(list.id) || [],
        name: list.name,
        updatedAt: list.updated_at,
      })),
      pantry,
      productSuggestions: this.getProductSuggestions(user),
    };
  }

  getProductSuggestions(user: AuthenticatedUser): ProductSuggestion[] {
    return this.database
      .prepare(
        `WITH product_usage AS (
           SELECT i.normalized_name,
                  COUNT(DISTINCT i.id) + COUNT(e.id) AS use_count,
                  MAX(CASE
                    WHEN e.purchased_at > i.updated_at THEN e.purchased_at
                    ELSE i.updated_at
                  END) AS last_used_at
           FROM items i
           JOIN shopping_lists l ON l.id = i.list_id
           LEFT JOIN item_purchase_events e ON e.item_id = i.id
           WHERE l.household_id = ?
           GROUP BY i.normalized_name
         )
         SELECT (
                  SELECT recent.name
                  FROM items recent
                  JOIN shopping_lists recent_list ON recent_list.id = recent.list_id
                  WHERE recent_list.household_id = ?
                    AND recent.normalized_name = product_usage.normalized_name
                  ORDER BY recent.updated_at DESC, recent.created_at DESC
                  LIMIT 1
                ) AS name,
                use_count AS useCount,
                last_used_at AS lastUsedAt
         FROM product_usage
         ORDER BY use_count DESC, last_used_at DESC, name COLLATE NOCASE
         LIMIT 500`,
      )
      .all(user.householdId, user.householdId) as ProductSuggestion[];
  }

  createList(user: AuthenticatedUser, nameValue: unknown): { id: string; name: string } {
    let name: string;
    try {
      name = cleanRequiredText(nameValue, "Der Zettelname", 80);
    } catch (error) {
      throw invalidInput(error instanceof Error ? error.message : "Der Zettelname ist ungültig.");
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    try {
      this.database
        .prepare(
          `INSERT INTO shopping_lists
            (id, household_id, name, normalized_name, sort_position,
             created_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          user.householdId,
          name,
          normalizeComparableText(name),
          this.nextListPosition(user.householdId),
          user.id,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(
          409,
          "list_exists",
          "Ein Zettel mit diesem Namen ist bereits vorhanden.",
        );
      }
      throw error;
    }
    return { id, name };
  }

  updateList(
    user: AuthenticatedUser,
    listId: string,
    nameValue: unknown,
  ): { id: string; name: string } {
    this.assertListAccess(user, listId);
    let name: string;
    try {
      name = cleanRequiredText(nameValue, "Der Zettelname", 80);
    } catch (error) {
      throw invalidInput(error instanceof Error ? error.message : "Der Zettelname ist ungültig.");
    }
    try {
      this.database
        .prepare(
          "UPDATE shopping_lists SET name = ?, normalized_name = ?, updated_at = ? WHERE id = ?",
        )
        .run(name, normalizeComparableText(name), new Date().toISOString(), listId);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(
          409,
          "list_exists",
          "Ein Zettel mit diesem Namen ist bereits vorhanden.",
        );
      }
      throw error;
    }
    return { id: listId, name };
  }

  setListImage(user: AuthenticatedUser, listId: string, imageId: unknown): void {
    this.assertListAccess(user, listId);
    const normalizedImageId = normalizeImageId(imageId);
    this.assertImageAccess(user, normalizedImageId);
    this.database
      .prepare("UPDATE shopping_lists SET image_id = ?, updated_at = ? WHERE id = ?")
      .run(normalizedImageId, new Date().toISOString(), listId);
  }

  addItem(
    user: AuthenticatedUser,
    listId: string,
    input: {
      category?: unknown;
      name: unknown;
      persistentNote?: unknown;
      purchaseNote?: unknown;
      quantities?: unknown;
    },
  ): {
    item: ShoppingItem;
    merge: "created" | "increased" | "appended" | "reactivated" | "unchanged";
  } {
    const name = cleanItemName(input.name);
    const persistentNoteProvided = input.persistentNote !== undefined;
    const purchaseNoteProvided = input.purchaseNote !== undefined;
    const persistentNote = persistentNoteProvided ? cleanNote(input.persistentNote) : null;
    const purchaseNote = purchaseNoteProvided ? cleanNote(input.purchaseNote) : null;
    const quantities = normalizeQuantities(input.quantities);

    return inTransaction(this.database, () => {
      this.assertListAccess(user, listId);
      const category =
        input.category === undefined
          ? this.resolveProductCategory(user.householdId, name)
          : normalizeCategory(input.category);
      const existing = this.database
        .prepare("SELECT * FROM items WHERE list_id = ? AND normalized_name = ?")
        .get(listId, normalizeComparableText(name)) as ItemRow | undefined;
      const now = new Date().toISOString();
      if (!existing?.image_id) this.imageBacklog?.record(name);

      if (!existing) {
        const itemId = randomUUID();
        this.database
          .prepare(
            `INSERT INTO items
              (id, list_id, name, normalized_name, note, purchase_note, category, sort_position,
               created_by_user_id, updated_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            itemId,
            listId,
            name,
            normalizeComparableText(name),
            persistentNote,
            purchaseNote,
            category,
            this.nextItemPosition(listId),
            user.id,
            user.id,
            now,
            now,
          );
        for (const quantity of quantities) {
          this.insertQuantity(itemId, quantity, now);
        }
        return { item: this.getItem(user, itemId), merge: "created" };
      }

      const wasCompleted = existing.completed_at !== null;
      if (wasCompleted) {
        this.database.prepare("DELETE FROM quantity_parts WHERE item_id = ?").run(existing.id);
      }

      let increased = false;
      let appended = false;
      for (const quantity of quantities) {
        const stored = this.database
          .prepare(
            "SELECT id, amount FROM quantity_parts WHERE item_id = ? AND normalized_unit = ?",
          )
          .get(existing.id, quantity.normalizedUnit) as { amount: string; id: string } | undefined;
        if (stored) {
          this.database
            .prepare("UPDATE quantity_parts SET amount = ? WHERE id = ?")
            .run(combineAmounts(stored.amount, quantity.amount), stored.id);
          increased = true;
        } else {
          this.insertQuantity(existing.id, quantity, now);
          appended = true;
        }
      }
      const nextPersistentNote = persistentNoteProvided ? persistentNote : existing.note;
      const nextPurchaseNote = purchaseNoteProvided
        ? purchaseNote
        : wasCompleted
          ? null
          : existing.purchase_note;
      this.database
        .prepare(
          `UPDATE items SET completion_version = CASE WHEN completed_at IS NULL THEN completion_version ELSE ? END,
           completed_at = NULL, note = ?, purchase_note = ?,
           updated_by_user_id = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          wasCompleted ? randomUUID() : "",
          nextPersistentNote,
          nextPurchaseNote,
          user.id,
          now,
          existing.id,
        );
      return {
        item: this.getItem(user, existing.id),
        merge: wasCompleted
          ? "reactivated"
          : appended
            ? "appended"
            : increased
              ? "increased"
              : "unchanged",
      };
    });
  }

  addRecipeItems(
    user: AuthenticatedUser,
    listId: string,
    values: unknown,
  ): Array<{
    item: ShoppingItem;
    merge: "created" | "increased" | "appended" | "reactivated" | "unchanged";
  }> {
    if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
      throw invalidInput("Wähle zwischen einem und 100 Rezeptbestandteilen aus.");
    }
    return inTransaction(this.database, () =>
      values.map((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw invalidInput("Ein Rezeptbestandteil ist ungültig.");
        }
        const ingredient = value as Record<string, unknown>;
        const amount = ingredient.amount;
        return this.addItem(user, listId, {
          category: ingredient.category,
          name: ingredient.name,
          ...(ingredient.note === null || ingredient.note === undefined || ingredient.note === ""
            ? {}
            : { purchaseNote: ingredient.note }),
          quantities:
            amount === null || amount === undefined || amount === ""
              ? undefined
              : [{ amount, unit: ingredient.unit }],
        });
      }),
    );
  }

  addVoiceItems(
    user: AuthenticatedUser,
    listId: string,
    values: unknown,
  ): Array<{
    item: ShoppingItem;
    merge: "created" | "increased" | "appended" | "reactivated" | "unchanged";
  }> {
    if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
      throw invalidInput("Wähle zwischen einem und 100 Produkten aus.");
    }
    return inTransaction(this.database, () =>
      values.map((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw invalidInput("Ein gesprochenes Produkt ist ungültig.");
        }
        const product = value as Record<string, unknown>;
        const amount = product.amount;
        return this.addItem(user, listId, {
          name: product.name,
          ...(product.note === null || product.note === undefined || product.note === ""
            ? {}
            : { purchaseNote: product.note }),
          quantities:
            amount === null || amount === undefined || amount === ""
              ? undefined
              : [{ amount, unit: product.unit }],
        });
      }),
    );
  }

  getRecurringSuggestions(
    user: AuthenticatedUser,
    listId: string,
    now = new Date(),
  ): RecurringSuggestion[] {
    this.assertListAccess(user, listId);
    const eventRows = this.database
      .prepare(
        `WITH purchase_days AS (
           SELECT e.item_id, MAX(e.purchased_at) AS purchased_at
           FROM item_purchase_events e
           JOIN items i ON i.id = e.item_id
           WHERE i.list_id = ? AND i.completed_at IS NOT NULL AND e.purchased_at <= ?
           GROUP BY e.item_id, substr(e.purchased_at, 1, 10)
         ), ranked_days AS (
           SELECT item_id, purchased_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY item_id ORDER BY purchased_at DESC
                  ) AS day_rank
           FROM purchase_days
         )
         SELECT item_id, purchased_at
         FROM ranked_days
         WHERE day_rank <= 5
         ORDER BY item_id, purchased_at`,
      )
      .all(listId, now.toISOString()) as Array<{ item_id: string; purchased_at: string }>;
    const purchaseTimesByItem = new Map<string, number[]>();
    for (const event of eventRows) {
      const timestamp = Date.parse(event.purchased_at);
      if (!Number.isFinite(timestamp)) {
        continue;
      }
      const purchaseTimes = purchaseTimesByItem.get(event.item_id) || [];
      purchaseTimes.push(timestamp);
      purchaseTimesByItem.set(event.item_id, purchaseTimes);
    }

    const nowTime = now.getTime();
    const suggestions: RecurringSuggestion[] = [];
    for (const [itemId, purchaseTimes] of purchaseTimesByItem) {
      const lastPurchase = purchaseTimes.at(-1);
      const intervalDays = estimatePurchaseIntervalDays(purchaseTimes);
      if (lastPurchase === undefined || intervalDays === null) {
        continue;
      }
      const dueTime = lastPurchase + intervalDays * dayMilliseconds;
      const overdueLimit = Math.min(intervalDays, maximumOverdueDays) * dayMilliseconds;
      if (dueTime > nowTime + dayMilliseconds || nowTime - dueTime > overdueLimit) {
        continue;
      }
      const item = this.getItem(user, itemId);
      suggestions.push({
        category: item.category,
        dueAt: new Date(dueTime).toISOString(),
        itemId,
        lastPurchasedAt: new Date(lastPurchase).toISOString(),
        name: item.name,
        persistentNote: item.persistentNote,
        quantities: item.quantities,
      });
    }
    return suggestions.sort((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt));
  }

  addRecurringItems(user: AuthenticatedUser, listId: string, values: unknown): ShoppingItem[] {
    if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
      throw invalidInput("Wähle zwischen einem und 100 fälligen Produkten aus.");
    }
    return inTransaction(this.database, () => {
      const dueItemIds = new Set(
        this.getRecurringSuggestions(user, listId).map((suggestion) => suggestion.itemId),
      );
      const selectedItemIds = new Set<string>();
      return values.map((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw invalidInput("Ein fälliges Produkt ist ungültig.");
        }
        const selection = value as Record<string, unknown>;
        const itemId = selection.itemId;
        if (typeof itemId !== "string" || selectedItemIds.has(itemId) || !dueItemIds.has(itemId)) {
          throw invalidInput("Ein ausgewähltes Produkt ist nicht mehr fällig.");
        }
        selectedItemIds.add(itemId);
        this.updateItem(user, itemId, {
          name: selection.name,
          purchaseNote: null,
          quantities: selection.quantities,
        });
        return this.setCompleted(user, itemId, false);
      });
    });
  }

  setCompleted(
    user: AuthenticatedUser,
    itemId: string,
    completed: boolean,
    operation?: CompletionOperation,
  ): ShoppingItem {
    return inTransaction(this.database, () => {
      const item = this.assertItemAccess(user, itemId);
      if (operation) {
        const previous = this.database
          .prepare("SELECT item_id FROM item_completion_operations WHERE id = ?")
          .get(operation.id) as { item_id: string } | undefined;
        if (previous?.item_id === itemId) {
          return this.getItem(user, itemId);
        }
        if (previous || item.completion_version !== operation.expectedVersion) {
          throw new AppError(
            409,
            "completion_conflict",
            "Der Einkaufsstatus wurde inzwischen geändert.",
          );
        }
        this.database
          .prepare("INSERT INTO item_completion_operations (id, item_id) VALUES (?, ?)")
          .run(operation.id, itemId);
      } else if ((item.completed_at !== null) === completed) {
        return this.getItem(user, itemId);
      }
      const now = new Date().toISOString();
      const purchasedAt = completed
        ? (item.completed_at ??
          (operation && operation.performedAt < now ? operation.performedAt : now))
        : null;
      if (purchasedAt && !item.completed_at) {
        this.database
          .prepare("INSERT INTO item_purchase_events (id, item_id, purchased_at) VALUES (?, ?, ?)")
          .run(randomUUID(), item.id, purchasedAt);
      }
      this.database
        .prepare(
          "UPDATE items SET completed_at = ?, completion_version = ?, updated_by_user_id = ?, updated_at = ? WHERE id = ?",
        )
        .run(purchasedAt, operation?.id ?? randomUUID(), user.id, now, item.id);
      return this.getItem(user, itemId);
    });
  }

  updateItem(
    user: AuthenticatedUser,
    itemId: string,
    input: {
      category?: unknown;
      name?: unknown;
      persistentNote?: unknown;
      purchaseNote?: unknown;
      quantities?: unknown;
    },
  ): ShoppingItem {
    return inTransaction(this.database, () => {
      const existing = this.assertItemAccess(user, itemId);
      const name = input.name === undefined ? existing.name : cleanItemName(input.name);
      const persistentNote =
        input.persistentNote === undefined ? existing.note : cleanNote(input.persistentNote);
      const purchaseNote =
        input.purchaseNote === undefined ? existing.purchase_note : cleanNote(input.purchaseNote);
      const category =
        input.category === undefined ? existing.category : normalizeCategory(input.category);
      const quantities =
        input.quantities === undefined ? null : normalizeQuantities(input.quantities);
      const now = new Date().toISOString();
      try {
        this.database
          .prepare(
            `UPDATE items SET name = ?, normalized_name = ?, note = ?, purchase_note = ?, category = ?,
             updated_by_user_id = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            name,
            normalizeComparableText(name),
            persistentNote,
            purchaseNote,
            category,
            user.id,
            now,
            itemId,
          );
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new AppError(409, "item_exists", "Dieses Produkt steht bereits auf dem Zettel.");
        }
        throw error;
      }
      if (quantities) {
        this.database.prepare("DELETE FROM quantity_parts WHERE item_id = ?").run(itemId);
        for (const quantity of quantities) {
          this.insertQuantity(itemId, quantity, now);
        }
      }
      if (name !== existing.name && !existing.image_id) this.imageBacklog?.record(name);
      if (category !== existing.category) {
        this.rememberProductCategory(user.householdId, name, category, now);
      }
      return this.getItem(user, itemId);
    });
  }

  reportItemImage(user: AuthenticatedUser, itemId: string): void {
    const item = this.assertItemAccess(user, itemId);
    this.imageBacklog?.record(item.name, true);
  }

  setItemImage(user: AuthenticatedUser, itemId: string, imageId: unknown): ShoppingItem {
    const item = this.assertItemAccess(user, itemId);
    const normalizedImageId = normalizeImageId(imageId);
    this.assertImageAccess(user, normalizedImageId);
    this.database
      .prepare("UPDATE items SET image_id = ?, updated_by_user_id = ?, updated_at = ? WHERE id = ?")
      .run(normalizedImageId, user.id, new Date().toISOString(), item.id);
    return this.getItem(user, itemId);
  }

  deleteItem(user: AuthenticatedUser, itemId: string): void {
    this.assertItemAccess(user, itemId);
    this.database.prepare("DELETE FROM items WHERE id = ?").run(itemId);
  }

  deleteList(user: AuthenticatedUser, listId: string): void {
    this.assertListAccess(user, listId);
    this.database.prepare("DELETE FROM shopping_lists WHERE id = ?").run(listId);
  }

  addPantryItem(user: AuthenticatedUser, nameValue: unknown): { id: string; name: string } {
    const name = cleanItemName(nameValue);
    const id = randomUUID();
    try {
      this.database
        .prepare(
          `INSERT INTO pantry_items
            (id, household_id, name, normalized_name, created_by_user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          user.householdId,
          name,
          normalizeComparableText(name),
          user.id,
          new Date().toISOString(),
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(409, "pantry_item_exists", "Dieses Produkt ist bereits im Vorrat.");
      }
      throw error;
    }
    return { id, name };
  }

  deletePantryItem(user: AuthenticatedUser, pantryItemId: string): void {
    const result = this.database
      .prepare("DELETE FROM pantry_items WHERE id = ? AND household_id = ?")
      .run(pantryItemId, user.householdId);
    if (result.changes === 0) {
      throw new AppError(404, "pantry_item_not_found", "Vorratsprodukt nicht gefunden.");
    }
  }

  private assertListAccess(user: AuthenticatedUser, listId: string): void {
    const row = this.database
      .prepare("SELECT 1 FROM shopping_lists WHERE id = ? AND household_id = ?")
      .get(listId, user.householdId);
    if (!row) {
      throw new AppError(404, "list_not_found", "Zettel nicht gefunden.");
    }
  }

  private assertItemAccess(user: AuthenticatedUser, itemId: string): ItemRow {
    const row = this.database
      .prepare(
        `SELECT i.* FROM items i JOIN shopping_lists l ON l.id = i.list_id
         WHERE i.id = ? AND l.household_id = ?`,
      )
      .get(itemId, user.householdId) as ItemRow | undefined;
    if (!row) {
      throw new AppError(404, "item_not_found", "Produkt nicht gefunden.");
    }
    return row;
  }

  private assertImageAccess(user: AuthenticatedUser, imageId: string | null): void {
    if (imageId === null) {
      return;
    }
    const row = this.database
      .prepare("SELECT 1 FROM images WHERE id = ? AND household_id = ?")
      .get(imageId, user.householdId);
    if (!row) {
      throw new AppError(404, "image_not_found", "Bild nicht gefunden.");
    }
  }

  private getItem(user: AuthenticatedUser, itemId: string): ShoppingItem {
    const item = this.assertItemAccess(user, itemId);
    const quantities = this.database
      .prepare("SELECT * FROM quantity_parts WHERE item_id = ? ORDER BY sort_position, created_at")
      .all(itemId) as QuantityRow[];
    return toItem(item, quantities);
  }

  private rememberProductCategory(
    householdId: string,
    name: string,
    category: ProductCategory,
    now: string,
  ): void {
    this.database
      .prepare(
        `INSERT INTO household_product_categories
          (household_id, normalized_name, name, category, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (household_id, normalized_name) DO UPDATE SET
           name = excluded.name,
           category = excluded.category,
           updated_at = excluded.updated_at`,
      )
      .run(householdId, normalizeComparableText(name), name, category, now, now);
  }

  private resolveProductCategory(householdId: string, name: string): ProductCategory {
    const learned = this.database
      .prepare(
        `SELECT category FROM household_product_categories
         WHERE household_id = ? AND normalized_name = ?`,
      )
      .get(householdId, normalizeComparableText(name)) as { category: ProductCategory } | undefined;
    return learned?.category || inferProductCategory(name) || "other";
  }

  private insertQuantity(itemId: string, quantity: NormalizedQuantity, now: string): void {
    this.database
      .prepare(
        `INSERT INTO quantity_parts
          (id, item_id, amount, unit, normalized_unit, sort_position, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        itemId,
        quantity.amount,
        quantity.unit,
        quantity.normalizedUnit,
        this.nextQuantityPosition(itemId),
        now,
      );
  }

  private nextListPosition(householdId: string): number {
    const row = this.database
      .prepare(
        "SELECT COALESCE(MAX(sort_position), -1) + 1 AS position FROM shopping_lists WHERE household_id = ?",
      )
      .get(householdId) as { position: number };
    return row.position;
  }

  private nextItemPosition(listId: string): number {
    const row = this.database
      .prepare(
        "SELECT COALESCE(MAX(sort_position), -1) + 1 AS position FROM items WHERE list_id = ?",
      )
      .get(listId) as { position: number };
    return row.position;
  }

  private nextQuantityPosition(itemId: string): number {
    const row = this.database
      .prepare(
        "SELECT COALESCE(MAX(sort_position), -1) + 1 AS position FROM quantity_parts WHERE item_id = ?",
      )
      .get(itemId) as { position: number };
    return row.position;
  }
}

function estimatePurchaseIntervalDays(purchaseTimes: number[]): number | null {
  if (purchaseTimes.length < 3) {
    return null;
  }

  const intervals = [];
  let previousDay: number | undefined;
  for (const purchaseTime of purchaseTimes) {
    const purchaseDay = Math.floor(purchaseTime / dayMilliseconds);
    if (previousDay !== undefined) {
      intervals.push(purchaseDay - previousDay);
    }
    previousDay = purchaseDay;
  }
  intervals.sort((left, right) => left - right);
  const lowerMiddle = intervals.at(Math.floor((intervals.length - 1) / 2));
  const upperMiddle = intervals.at(Math.floor(intervals.length / 2));
  if (lowerMiddle === undefined || upperMiddle === undefined) {
    return null;
  }
  const median = (lowerMiddle + upperMiddle) / 2;
  if (median < 1 || median > maximumRecurringIntervalDays) {
    return null;
  }

  const tolerance = Math.max(2, median * 0.3);
  const matchingIntervals = intervals.filter(
    (interval) => Math.abs(interval - median) <= tolerance,
  );
  return matchingIntervals.length > intervals.length / 2 ? Math.round(median) : null;
}

function normalizeQuantities(value: unknown): NormalizedQuantity[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 10) {
    throw invalidInput("Mengen müssen als Liste mit höchstens zehn Einträgen angegeben werden.");
  }
  const merged = new Map<string, NormalizedQuantity>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw invalidInput("Eine Mengenangabe ist ungültig.");
    }
    const quantity = normalizeQuantity(raw as { amount: unknown; unit?: unknown });
    const existing = merged.get(quantity.normalizedUnit);
    merged.set(
      quantity.normalizedUnit,
      existing
        ? { ...quantity, amount: combineAmounts(existing.amount, quantity.amount) }
        : quantity,
    );
  }
  return [...merged.values()];
}

function cleanItemName(value: unknown): string {
  try {
    return cleanRequiredText(value, "Der Produktname", 120);
  } catch (error) {
    throw invalidInput(error instanceof Error ? error.message : "Der Produktname ist ungültig.");
  }
}

function cleanNote(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string" || value.length > 500) {
    throw invalidInput("Der Zusatztext darf höchstens 500 Zeichen lang sein.");
  }
  return value.trim().normalize("NFC") || null;
}

function normalizeCategory(value: unknown): ProductCategory {
  if (!isProductCategory(value)) {
    throw invalidInput("Der Einkaufsbereich ist ungültig.");
  }
  return value;
}

function groupQuantities(rows: QuantityRow[]): Map<string, QuantityRow[]> {
  const grouped = new Map<string, QuantityRow[]>();
  for (const row of rows) {
    const quantities = grouped.get(row.item_id) || [];
    quantities.push(row);
    grouped.set(row.item_id, quantities);
  }
  return grouped;
}

function toItem(row: ItemRow, quantities: QuantityRow[]): ShoppingItem {
  return {
    category: row.category,
    completedAt: row.completed_at,
    completionVersion: row.completion_version,
    id: row.id,
    imageId: row.image_id,
    name: row.name,
    persistentNote: row.note,
    purchaseNote: row.purchase_note,
    quantities: quantities.map((quantity) => ({
      amount: quantity.amount,
      id: quantity.id,
      unit: quantity.unit,
    })),
    updatedAt: row.updated_at,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

function normalizeImageId(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw invalidInput("Die Bildreferenz ist ungültig.");
  }
  return value;
}
