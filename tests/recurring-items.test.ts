import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { AuthService, type SessionCredentials } from "../src/server/auth-service.ts";
import { loadConfig } from "../src/server/config.ts";
import type { AppDatabase } from "../src/server/database.ts";
import { openDatabase } from "../src/server/database.ts";
import { ShoppingService } from "../src/server/shopping-service.ts";

const dayMilliseconds = 24 * 60 * 60 * 1_000;
let database: AppDatabase;
let shopping: ShoppingService;
let owner: SessionCredentials;
let outsider: SessionCredentials;
let listId: string;

before(async () => {
  database = await openDatabase(":memory:");
  const auth = new AuthService(database, loadConfig({ APP_ENV: "test", PORT: "3000" }));
  shopping = new ShoppingService(database);
  owner = await auth.register({
    displayName: "Robin",
    email: "robin@example.com",
    password: "Robin hat ein langes Passwort",
  });
  outsider = await auth.register({
    displayName: "Sam",
    email: "sam@example.com",
    password: "Sam hat ein langes Passwort",
  });
});

beforeEach(() => {
  listId = shopping.createList(owner.user, `Wochenmarkt ${randomUUID()}`).id;
});

after(() => database.close());

test("only transitions to completed create purchase events", () => {
  const item = shopping.addItem(owner.user, listId, { name: "Bananen" }).item;

  shopping.setCompleted(owner.user, item.id, true);
  shopping.setCompleted(owner.user, item.id, true);
  assert.equal(purchaseEventCount(item.id), 1);

  shopping.setCompleted(owner.user, item.id, false);
  assert.equal(purchaseEventCount(item.id), 1);
  shopping.setCompleted(owner.user, item.id, true);
  assert.equal(purchaseEventCount(item.id), 2);
});

test("an offline check-off keeps its purchase time and cannot check off a newer cycle", () => {
  const { item } = shopping.addItem(owner.user, listId, { name: "Einkauf offline" });
  const operation = {
    id: randomUUID(),
    expectedVersion: item.completionVersion,
    performedAt: new Date(Date.now() - 3 * dayMilliseconds).toISOString(),
  };
  const completed = shopping.setCompleted(owner.user, item.id, true, operation);
  assert.equal(completed.completedAt, operation.performedAt);
  assert.equal(completed.completionVersion, operation.id);
  const event = database
    .prepare("SELECT purchased_at FROM item_purchase_events WHERE item_id = ?")
    .get(item.id) as { purchased_at: string };
  assert.equal(event.purchased_at, operation.performedAt);
  assert.equal(
    shopping.setCompleted(owner.user, item.id, true, operation).completedAt,
    operation.performedAt,
  );
  assert.equal(purchaseEventCount(item.id), 1);

  const reopened = shopping.addItem(owner.user, listId, { name: item.name }).item;
  assert.notEqual(reopened.completionVersion, operation.id);
  assert.equal(shopping.setCompleted(owner.user, item.id, true, operation).completedAt, null);
  assert.throws(
    () => shopping.setCompleted(owner.user, item.id, true, { ...operation, id: randomUUID() }),
    /Einkaufsstatus wurde inzwischen geändert/,
  );
  assert.throws(
    () => shopping.setCompleted(outsider.user, item.id, true, operation),
    /nicht gefunden/,
  );
  assert.equal(purchaseEventCount(item.id), 1);
});

test("weekly suggestions use recent purchase days and tolerate a skipped week", () => {
  const now = new Date("2026-07-19T12:00:00.000Z");
  const dueItemId = completedItem(
    "-L Milch",
    now,
    [100, 34, 27, 20, 13, 6],
    [{ amount: "2", unit: "l" }],
  );
  const skippedWeekId = completedItem("Joghurt", now, [42, 35, 21, 14, 7]);
  completedItem("Waschmittel", now, [19, 12, 5]);
  const activeItemId = completedItem("Bereits offen", now, [20, 13, 6]);
  database.prepare("UPDATE items SET completed_at = NULL WHERE id = ?").run(activeItemId);

  const suggestions = shopping.getRecurringSuggestions(owner.user, listId, now);

  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.itemId),
    [skippedWeekId, dueItemId],
  );
  assert.equal(suggestions[0]?.dueAt, "2026-07-19T12:00:00.000Z");
  assert.equal(suggestions[1]?.dueAt, "2026-07-20T12:00:00.000Z");
  assert.deepEqual(
    suggestions[1]?.quantities.map(({ amount, unit }) => ({ amount, unit })),
    [{ amount: "2", unit: "l" }],
  );
  assert.throws(
    () => shopping.getRecurringSuggestions(outsider.user, listId, now),
    /nicht gefunden/,
  );
});

test("infrequent and irregular purchases do not become shopping suggestions", () => {
  const now = new Date("2026-07-19T12:00:00.000Z");
  completedItem("Kichererbsen", now, [220, 130]);
  completedItem("Alufolie", now, [480, 360, 240, 120]);
  completedItem("Nudeln", now, [52, 43, 40, 19]);
  completedItem("Einmalkauf", now, [8]);

  assert.deepEqual(shopping.getRecurringSuggestions(owner.user, listId, now), []);
});

test("repeat check-offs on one day count once and leave earlier purchase days visible", () => {
  const now = new Date("2026-07-19T12:00:00.000Z");
  const sameDayEvents = [6.2, 6.15, 6.1, 6.05, 6.02, 6];
  const weeklyId = completedItem("Milch", now, [20, 13, ...sameDayEvents]);
  const occasionalId = completedItem("Mehl", now, [13, ...sameDayEvents]);

  const suggestions = shopping.getRecurringSuggestions(owner.user, listId, now);
  assert.deepEqual(
    suggestions.map(({ itemId }) => itemId),
    [weeklyId],
  );
  assert.equal(suggestions[0]?.lastPurchasedAt, "2026-07-13T12:00:00.000Z");
  assert.equal(purchaseEventCount(occasionalId), 7);
});

test("weekly and monthly suggestions expire after a bounded overdue period", () => {
  const now = new Date("2026-07-19T12:00:00.000Z");
  const monthlyId = completedItem("Spülmittel", now, [104, 74, 44]);
  const weeklyId = completedItem("Brot", now, [28, 21, 14]);
  completedItem("Käse", now, [29, 22, 15]);
  completedItem("Reis", now, [105, 75, 45]);
  completedItem("Früher wöchentlich", now, [120, 113, 106]);

  const suggestions = shopping.getRecurringSuggestions(owner.user, listId, now);
  assert.deepEqual(
    suggestions.map(({ itemId }) => itemId),
    [monthlyId, weeklyId],
  );
});

test("adding a recurring suggestion keeps its history and accepts edited values", () => {
  const now = new Date();
  const itemId = completedItem("Kaffee", now, [21, 14, 7], [{ amount: "1", unit: "Packung" }]);
  shopping.updateItem(owner.user, itemId, {
    persistentNote: "Nur diese Röstung",
    purchaseNote: "Für das letzte Rezept gemahlen",
  });

  const [item] = shopping.addRecurringItems(owner.user, listId, [
    {
      itemId,
      name: "Espresso",
      quantities: [{ amount: "3", unit: "Packungen" }],
    },
  ]);

  assert.ok(item);
  assert.equal(item.completedAt, null);
  assert.equal(item.name, "Espresso");
  assert.equal(item.persistentNote, "Nur diese Röstung");
  assert.equal(item.purchaseNote, null);
  assert.deepEqual(
    item.quantities.map(({ amount, unit }) => ({ amount, unit })),
    [{ amount: "3", unit: "Packung" }],
  );
  assert.equal(purchaseEventCount(itemId), 3);
});

function completedItem(
  name: string,
  now: Date,
  daysAgo: number[],
  quantities: Array<{ amount: string; unit: string }> = [],
): string {
  const item = shopping.addItem(owner.user, listId, { name, quantities }).item;
  const timestamps = daysAgo.map((days) =>
    new Date(now.getTime() - days * dayMilliseconds).toISOString(),
  );
  const insert = database.prepare(
    "INSERT INTO item_purchase_events (id, item_id, purchased_at) VALUES (?, ?, ?)",
  );
  for (const timestamp of timestamps) {
    insert.run(randomUUID(), item.id, timestamp);
  }
  const latestTimestamp = timestamps.at(-1);
  assert.ok(latestTimestamp);
  database
    .prepare("UPDATE items SET completed_at = ?, updated_at = ? WHERE id = ?")
    .run(latestTimestamp, latestTimestamp, item.id);
  return item.id;
}

function purchaseEventCount(itemId: string): number {
  const row = database
    .prepare("SELECT count(*) AS count FROM item_purchase_events WHERE item_id = ?")
    .get(itemId) as { count: number };
  return row.count;
}
