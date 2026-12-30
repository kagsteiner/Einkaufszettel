import type { CompletionOperation } from "../shared/completion-operation.ts";
import type { AppState, ShoppingItem, User } from "./types.ts";

export type Snapshot = { user: User; state: AppState };
export type QueuedCompletion = {
  accountId: string;
  householdId: string;
  itemId: string;
  completed: boolean;
  operation: CompletionOperation;
  name: string;
};
export type PendingCompletion = QueuedCompletion & { sequence: number };

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`zettel-offline:${new URL(document.baseURI).pathname}`, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("snapshot");
      request.result.createObjectStore("completions", { keyPath: "sequence", autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write<T>(
  stores: string[],
  run: (transaction: IDBTransaction) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  const transaction = db.transaction(stores, "readwrite", { durability: "strict" });
  const complete = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
  const [value] = await Promise.all([result(run(transaction)), complete]);
  return value;
}

export async function readOfflineState(): Promise<{
  snapshot: Snapshot | undefined;
  pending: PendingCompletion[];
}> {
  const db = await openDatabase();
  const transaction = db.transaction(["snapshot", "completions"]);
  const [snapshot, pending]: [Snapshot | undefined, PendingCompletion[]] = await Promise.all([
    result(transaction.objectStore("snapshot").get("active")),
    result(transaction.objectStore("completions").getAll()),
  ]);
  return { snapshot, pending: pending.filter((entry) => entry.accountId === snapshot?.user.id) };
}

export async function saveSnapshot(snapshot: Snapshot): Promise<void> {
  await write(["snapshot"], (transaction) =>
    transaction.objectStore("snapshot").put(snapshot, "active"),
  );
}

export async function clearSnapshot(): Promise<void> {
  await write(["snapshot"], (transaction) => transaction.objectStore("snapshot").delete("active"));
}

export async function readCompletions(accountId: string): Promise<PendingCompletion[]> {
  const db = await openDatabase();
  const queued = (await result(
    db.transaction("completions").objectStore("completions").getAll(),
  )) as PendingCompletion[];
  return queued.filter((entry) => entry.accountId === accountId);
}

export async function queueCompletion(entry: QueuedCompletion): Promise<PendingCompletion> {
  const sequence = await write(["completions"], (transaction) =>
    transaction.objectStore("completions").add(entry),
  );
  return { ...entry, sequence: Number(sequence) };
}

export async function settleCompletion(sequence: number, snapshot: Snapshot): Promise<void> {
  await write(["snapshot", "completions"], (transaction) => {
    transaction.objectStore("snapshot").put(snapshot, "active");
    return transaction.objectStore("completions").delete(sequence);
  });
}

export function projectCompletions(state: AppState, pending: PendingCompletion[]): AppState {
  const byItem = new Map<string, PendingCompletion[]>();
  for (const entry of pending) {
    if (entry.householdId !== state.household.id) continue;
    const entries = byItem.get(entry.itemId) ?? [];
    entries.push(entry);
    byItem.set(entry.itemId, entries);
  }
  if (!byItem.size) return state;
  return {
    ...state,
    lists: state.lists.map((list) => ({
      ...list,
      items: list.items.map((item) => {
        const entries = byItem.get(item.id);
        if (!entries) return item;
        let projected = item;
        for (const { completed, operation } of entries) {
          if (projected.completionVersion !== operation.expectedVersion) continue;
          projected = {
            ...projected,
            completedAt: completed ? operation.performedAt : null,
            completionVersion: operation.id,
          };
        }
        return projected;
      }),
    })),
  };
}

export function replaceConfirmedItem(state: AppState, item: ShoppingItem): AppState {
  return {
    ...state,
    lists: state.lists.map((list) => ({
      ...list,
      items: list.items.map((current) =>
        current.id === item.id && current.updatedAt <= item.updatedAt ? item : current,
      ),
    })),
  };
}
