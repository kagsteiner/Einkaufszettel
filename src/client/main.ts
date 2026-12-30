import { ApiError, api, apiFile, applicationPath } from "./api.ts";
import {
  clearSnapshot,
  type PendingCompletion,
  projectCompletions,
  type QueuedCompletion,
  queueCompletion,
  readCompletions,
  readOfflineState,
  replaceConfirmedItem,
  saveSnapshot,
  settleCompletion,
} from "./offline-store.ts";
import {
  createProductImageCatalog,
  normalizeProductName,
  productImageFile,
  unknownProductImageFile,
} from "./product-image-catalog.ts";
import "./styles.css";
import { formatUnit } from "../shared/units.ts";
import type { AppState, RecurringSuggestion, ShoppingItem, ShoppingList, User } from "./types.ts";

const appElement = document.querySelector<HTMLElement>("#app");
if (!appElement) {
  throw new Error("App-Container fehlt.");
}
const app: HTMLElement = appElement;

const categoryLabels: Readonly<Record<string, string>> = {
  bakery: "Brot & Backwaren",
  canned: "Konserven",
  dairy: "Milchprodukte",
  drinks: "Getränke",
  frozen: "Tiefkühlkost",
  household: "Haushalt",
  meat: "Fleisch & Alternativen",
  other: "Sonstiges",
  pet: "Tiernahrung",
  produce: "Obst & Gemüse",
  spices: "Gewürze",
  staples: "Grundnahrungsmittel",
};

let currentUser: User | null = null;
let currentState: AppState | null = null;
let confirmedState: AppState | null = null;
let pendingCompletions: PendingCompletion[] = [];
let pendingRevision = 0;
let confirmedRevision = 0;
let successfulRefreshes = 0;
let completionSyncRunning = false;
let completionRetry: number | undefined;
let checkingSession = false;
const savingItems = new Set<string>();
const incomingItemIds = new Set<string>();
let activeListId = localStorage.getItem("active-list-id");
let sortMode: "alphabetical" | "store" =
  localStorage.getItem("sort-mode") === "store" ? "store" : "alphabetical";
let shoppingView = parseShoppingView(localStorage.getItem("shopping-view"));
let productImageCatalog = createProductImageCatalog(null);
let productImageCacheKey = localStorage.getItem("product-image-cache-key") || "";
let eventSource: EventSource | null = null;
let refreshQueued = false;
let queuedRefreshPreserveFocus = true;
let queuedLiveRefresh = false;
let refreshPromise: Promise<void> | null = null;
const clientInstanceId = window.crypto.randomUUID();

type VoiceDraftItem = {
  amount: string;
  id: string;
  name: string;
  note: string;
  selected: boolean;
  unit: string;
};

type VoiceDraftState = {
  items: VoiceDraftItem[];
  lastTranscript: string;
  pending: number;
};

const voiceDrafts = new Map<string, VoiceDraftState>();

void boot();

async function boot(): Promise<void> {
  app.innerHTML = loadingMarkup("Einkaufszettel wird geöffnet …");
  if ("serviceWorker" in navigator) {
    void navigator.serviceWorker
      .register(applicationPath("/offline-worker.js"))
      .catch(() => undefined);
  }
  void loadProductImageCatalog().then((loaded) => {
    if (loaded && currentState && shoppingView !== "list") syncActiveListItems();
  });
  const passwordResetToken = passwordResetTokenFromPath();
  if (passwordResetToken) {
    renderPasswordReset(passwordResetToken);
    return;
  }
  await loadSavedShoppingList();
  await connectSession();
}

async function loadSavedShoppingList(): Promise<void> {
  try {
    const { snapshot, pending } = await readOfflineState();
    if (snapshot) {
      currentUser = snapshot.user;
      confirmedState = snapshot.state;
      pendingCompletions = pending;
      displayShoppingState(false);
    }
  } catch {
    // A browser that blocks local storage can still load the online shopping list.
  }
}

async function connectSession(): Promise<void> {
  if (checkingSession) return;
  checkingSession = true;
  try {
    const { user } = await api<{ user: User }>("/api/session", {
      signal: AbortSignal.timeout(6_000),
    });
    await useSession(user);
    await openApplication();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await forgetSession();
      return;
    }
    if (currentState) {
      updateCompletionStatus();
      scheduleCompletionRetry();
      return;
    }
    renderFatalError(error);
  } finally {
    checkingSession = false;
  }
}

async function useSession(user: User): Promise<void> {
  if (currentUser?.id !== user.id || currentUser.householdId !== user.householdId) {
    closeEventStream();
    currentState = null;
    confirmedState = null;
    pendingCompletions = [];
    incomingItemIds.clear();
    confirmedRevision += 1;
    app.innerHTML = loadingMarkup("Einkaufszettel wird geöffnet …");
    await clearSnapshot().catch(() => undefined);
  }
  currentUser = user;
  await loadPendingCompletions(user.id);
}

async function forgetSession(message = ""): Promise<void> {
  currentUser = null;
  currentState = null;
  confirmedState = null;
  pendingCompletions = [];
  confirmedRevision += 1;
  window.clearTimeout(completionRetry);
  completionRetry = undefined;
  await clearSnapshot().catch(() => undefined);
  renderAuthentication("login", message);
}

async function loadProductImageCatalog(refresh = false): Promise<boolean> {
  try {
    const response = await fetch(productImageUrl("images/product-images.json"), {
      cache: refresh ? "reload" : "default",
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) {
      return false;
    }
    productImageCatalog = createProductImageCatalog(await response.json());
    return true;
  } catch {
    // The shopping list remains usable with the unknown-product fallback.
    return false;
  }
}

function renderPasswordReset(token: string, message = ""): void {
  closeEventStream();
  app.innerHTML = `
    <div class="auth-layout">
      <section class="auth-intro">
        <div class="brand-mark" aria-hidden="true">✓</div>
        <p class="eyebrow">Konto wiederherstellen</p>
        <h1>Neues<br>Passwort</h1>
        <p>Vergib ein neues Passwort. Danach kannst du dich wieder ganz normal anmelden.</p>
      </section>
      <section class="auth-card paper-card">
        <form data-password-reset-form>
          <h2>Passwort festlegen</h2>
          <label>Neues Passwort<input name="password" type="password" autocomplete="new-password" minlength="12" required></label>
          <p class="form-hint">Mindestens 12 Zeichen; eine zweite Eingabe ist nicht nötig.</p>
          <p class="form-error" role="alert">${escapeHtml(message)}</p>
          <button class="primary-button" type="submit">Passwort speichern</button>
          <button class="text-button" type="button" data-back-to-login>Zur Anmeldung</button>
        </form>
      </section>
    </div>`;
  app
    .querySelector<HTMLFormElement>("[data-password-reset-form]")
    ?.addEventListener("submit", (event) => void submitPasswordReset(event, token));
  app.querySelector<HTMLButtonElement>("[data-back-to-login]")?.addEventListener("click", () => {
    window.history.replaceState(null, "", applicationPath("/"));
    renderAuthentication("login");
  });
}

async function submitPasswordReset(event: SubmitEvent, token: string): Promise<void> {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
  setBusy(submit, true);
  try {
    await api("/api/auth/password-reset", {
      body: { password: new FormData(form).get("password"), token },
      method: "POST",
    });
    window.history.replaceState(null, "", applicationPath("/"));
    renderAuthentication("login");
    showToast("Passwort gespeichert. Du kannst dich jetzt anmelden.");
  } catch (error) {
    renderPasswordReset(token, messageFromError(error));
  } finally {
    setBusy(submit, false);
  }
}

function passwordResetTokenFromPath(): string | null {
  const basePath = new URL(document.baseURI).pathname.replace(/\/$/, "");
  const relativePath =
    basePath && window.location.pathname.startsWith(basePath)
      ? window.location.pathname.slice(basePath.length)
      : window.location.pathname;
  const match = relativePath.match(/^\/passwort-zuruecksetzen\/([^/]+)$/);
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function renderAuthentication(mode: "login" | "register", message = ""): void {
  closeEventStream();
  const registering = mode === "register";
  app.innerHTML = `
    <div class="auth-layout">
      <section class="auth-intro">
        <div class="brand-mark" aria-hidden="true">✓</div>
        <p class="eyebrow">Gemeinsam einkaufen</p>
        <h1>Unser<br>Einkaufszettel</h1>
        <p>Ein klassischer Zettel, der bei allen im Haushalt gleichzeitig aktuell bleibt.</p>
      </section>
      <section class="auth-card paper-card">
        <div class="segmented" role="tablist" aria-label="Konto">
          <button type="button" data-auth-mode="login" class="${registering ? "" : "active"}">Anmelden</button>
          <button type="button" data-auth-mode="register" class="${registering ? "active" : ""}">Neu hier</button>
        </div>
        <form data-auth-form data-mode="${mode}">
          <h2>${registering ? "Konto anlegen" : "Willkommen zurück"}</h2>
          ${
            registering
              ? `<label>Name<input name="displayName" autocomplete="name" maxlength="80" required></label>`
              : ""
          }
          <label>E-Mail<input name="email" type="email" autocomplete="email" maxlength="320" required></label>
          <label>Passwort<input name="password" type="password" autocomplete="${
            registering ? "new-password" : "current-password"
          }" minlength="12" required></label>
          <p class="form-hint">${registering ? "Mindestens 12 Zeichen; Satzzeichen-Zwang gibt es nicht." : ""}</p>
          <p class="form-error" role="alert">${escapeHtml(message)}</p>
          <button class="primary-button" type="submit">${registering ? "Loslegen" : "Anmelden"}</button>
        </form>
      </section>
    </div>`;

  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-auth-mode]")) {
    button.addEventListener("click", () =>
      renderAuthentication(button.dataset.authMode === "register" ? "register" : "login"),
    );
  }
  app.querySelector<HTMLFormElement>("[data-auth-form]")?.addEventListener("submit", (event) => {
    void submitAuthentication(event);
  });
}

async function submitAuthentication(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
  setBusy(submit, true);
  const values = new FormData(form);
  const mode = form.dataset.mode === "register" ? "register" : "login";
  try {
    const payload = await api<{ user: User }>(`/api/auth/${mode}`, {
      body: {
        displayName: values.get("displayName"),
        email: values.get("email"),
        password: values.get("password"),
      },
      method: "POST",
    });
    await useSession(payload.user);
    await openApplication();
  } catch (error) {
    renderAuthentication(mode, messageFromError(error));
  } finally {
    setBusy(submit, false);
  }
}

async function openApplication(): Promise<void> {
  await refreshState(false, Boolean(currentState));
  if (!currentUser) return;
  openEventStream();
  void syncCompletions();
  await handleInvitationPath();
}

function refreshState(preserveFocus = true, live = false): Promise<void> {
  if (refreshPromise) {
    refreshQueued = true;
    queuedRefreshPreserveFocus = queuedRefreshPreserveFocus && preserveFocus;
    queuedLiveRefresh ||= live;
    return refreshPromise;
  }

  refreshPromise = runRefreshQueue(preserveFocus, live).finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function runRefreshQueue(preserveFocus: boolean, live: boolean): Promise<void> {
  let nextPreserveFocus = preserveFocus;
  let nextLive = live;
  do {
    refreshQueued = false;
    queuedRefreshPreserveFocus = true;
    queuedLiveRefresh = false;
    await refreshStateOnce(nextPreserveFocus, nextLive);
    nextPreserveFocus = queuedRefreshPreserveFocus;
    nextLive = queuedLiveRefresh;
  } while (refreshQueued);
}

async function refreshStateOnce(preserveFocus: boolean, live: boolean): Promise<void> {
  try {
    const user = currentUser;
    const revision = confirmedRevision;
    const state = await api<AppState>("/api/state", { signal: AbortSignal.timeout(8_000) });
    if (!user || currentUser?.id !== user.id) return;
    if (state.household.id !== user.householdId) {
      const session = await api<{ user: User }>("/api/session", {
        signal: AbortSignal.timeout(6_000),
      });
      await useSession(session.user);
      openEventStream();
      refreshQueued = true;
      return;
    }
    await loadPendingCompletions(user.id);
    if (currentUser?.id !== user.id) return;
    if (revision !== confirmedRevision) {
      refreshQueued = true;
      queuedLiveRefresh ||= live;
      return;
    }
    if (live && confirmedState) {
      const oldItems = confirmedState.lists.find((list) => list.id === activeListId)?.items ?? [];
      const oldIds = new Set(oldItems.map(({ id }) => id));
      for (const item of state.lists.find((list) => list.id === activeListId)?.items ?? []) {
        if (!item.completedAt && !oldIds.has(item.id)) incomingItemIds.add(item.id);
      }
    }
    confirmedState = state;
    successfulRefreshes += 1;
    const saved = saveSnapshot({ user, state }).catch(() => undefined);
    displayShoppingState(preserveFocus);
    await saved;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await forgetSession("Deine Sitzung ist abgelaufen.");
      return;
    }
    if (currentState) {
      updateCompletionStatus();
    } else {
      renderFatalError(error);
    }
  }
}

function displayShoppingState(preserveFocus = true): void {
  if (!confirmedState) return;
  const previousState = currentState;
  const previousActiveListId = activeListId;
  currentState = projectCompletions(confirmedState, pendingCompletions);
  const focusedName = preserveFocus
    ? (document.activeElement as HTMLInputElement | null)?.name || null
    : null;
  const quickAddDraft = preserveFocus
    ? Object.fromEntries(
        [...document.querySelectorAll<HTMLInputElement>("[data-add-item] input")].map((input) => [
          input.name,
          input.value,
        ]),
      )
    : null;
  if (!currentState.lists.some((list) => list.id === activeListId)) {
    activeListId = currentState.lists[0]?.id || null;
  }
  if (activeListId) {
    localStorage.setItem("active-list-id", activeListId);
  }
  if (canSyncActiveList(previousState, currentState, previousActiveListId)) {
    syncActiveListItems();
  } else {
    renderApplication();
  }
  if (focusedName) {
    document.querySelector<HTMLInputElement>(`[name="${focusedName}"]`)?.focus();
  }
  if (quickAddDraft) {
    for (const [name, value] of Object.entries(quickAddDraft)) {
      const input = document.querySelector<HTMLInputElement>(`[data-add-item] [name="${name}"]`);
      if (input) {
        input.value = value;
      }
    }
  }
  updateCompletionStatus();
}

function renderApplication(): void {
  if (!currentUser || !currentState) {
    return;
  }
  const activeList = currentState.lists.find((list) => list.id === activeListId) || null;
  app.innerHTML = `
    <div class="app-shell ${activeList && shoppingView !== "list" ? "tile-app-shell" : ""}">
      <header class="app-header">
        <button class="wordmark" type="button" aria-label="Zur Zettelübersicht">
          <span aria-hidden="true">✓</span><strong>Zettel</strong>
        </button>
        <div class="household-title">
          <strong>${escapeHtml(currentState.household.name)}</strong>
          <span data-completion-status role="status">${currentState.household.members.length} ${currentState.household.members.length === 1 ? "Person" : "Personen"}</span>
        </div>
        <button class="icon-button" type="button" data-open-settings aria-label="Einstellungen">⚙</button>
      </header>
      <nav class="list-tabs" aria-label="Einkaufszettel">
        ${currentState.lists
          .map(
            (list) =>
              `<button type="button" data-list-id="${escapeHtml(list.id)}" class="${
                list.id === activeListId ? "active" : ""
              }">${escapeHtml(list.name)}<span>${list.items.filter((item) => !item.completedAt).length}</span></button>`,
          )
          .join("")}
        <button class="add-list-tab" type="button" data-add-list aria-label="Neuen Zettel anlegen">＋</button>
      </nav>
      ${activeList ? listMarkup(activeList) : emptyListsMarkup()}
    </div>
  `;
  bindApplicationEvents(activeList);
  updateCompletionStatus();
}

function listMarkup(list: ShoppingList): string {
  const activeItems = list.items.filter((item) => !item.completedAt);
  const completedItems = list.items.filter((item) => item.completedAt);
  return `
    <main class="list-paper ${shoppingView !== "list" ? "tile-list-paper" : ""}">
      <header class="list-heading">
        <div class="list-title">${list.imageId ? `<img src="${escapeHtml(applicationPath(`/api/images/${list.imageId}`))}" alt="">` : ""}<div><p class="eyebrow">Einkaufszettel</p><h1>${escapeHtml(list.name)}</h1></div></div>
        <div class="list-controls">
          <div class="view-switch" role="group" aria-label="Ansicht">
            <button type="button" data-shopping-view="list" aria-label="Listenansicht" aria-pressed="${shoppingView === "list"}" class="${shoppingView === "list" ? "active" : ""}"><span aria-hidden="true">☷</span><span class="desktop-label">Liste</span></button>
            <button type="button" data-shopping-view="tiles" aria-label="Bilderansicht" aria-pressed="${shoppingView === "tiles"}" class="${shoppingView === "tiles" ? "active" : ""}"><span aria-hidden="true">▦</span><span class="desktop-label">Bilder</span></button>
            <button type="button" data-shopping-view="compact" aria-label="Kompaktansicht" aria-pressed="${shoppingView === "compact"}" class="${shoppingView === "compact" ? "active" : ""}"><span aria-hidden="true">▤</span><span>Kompakt</span></button>
          </div>
          <div class="heading-actions"><button class="quiet-button sort-button" type="button" data-sort-mode aria-label="Sortierung wechseln">${sortMode === "alphabetical" ? "A–Z" : "Laden"}</button><button class="quiet-button voice-button" type="button" data-voice-mode>Voice Mode</button><button class="quiet-button recurring-button" type="button" data-recurring-items><span class="desktop-label">Was ist dran?</span><span class="mobile-label">Dran</span></button><label class="quiet-button recipe-button"><span class="desktop-label">Rezeptfoto</span><span class="mobile-label">Foto</span><input type="file" data-recipe-file accept="image/*,.heic,.heif"></label><button class="quiet-button" type="button" data-list-menu aria-label="Zettel bearbeiten"><span class="desktop-label">Bearbeiten</span><span class="mobile-label" aria-hidden="true">•••</span></button></div>
          <button class="quiet-button mobile-list-actions" type="button" data-mobile-list-actions aria-haspopup="dialog">Aktionen</button>
        </div>
      </header>
      <section class="shopping-items ${shoppingView !== "list" ? "tile-shopping-items" : ""} ${shoppingView === "compact" ? "compact-tiles" : ""}" aria-label="Offene Produkte">
        ${
          activeItems.length
            ? activeItemsMarkup(activeItems)
            : `<div class="empty-note"><span aria-hidden="true">✓</span><strong>Alles erledigt</strong><p>Füge unten etwas hinzu, sobald euch wieder etwas einfällt.</p></div>`
        }
      </section>
      ${
        completedItems.length
          ? `<details class="completed-items"><summary>Bereits gekauft (${completedItems.length})</summary>${completedItems
              .map(itemMarkup)
              .join("")}</details>`
          : ""
      }
      <form class="quick-add" data-add-item>
        <div class="product-field quick-product-field"><label for="quick-product-name">Produkt</label><input id="quick-product-name" name="name" maxlength="120" placeholder="Was fehlt?" autocomplete="off" aria-autocomplete="list" aria-controls="quick-product-suggestions" aria-expanded="false" required><div class="product-completions" id="quick-product-suggestions" role="listbox" aria-label="Passende Produkte" hidden></div></div>
        <label class="amount-field"><span>Menge</span><input name="amount" inputmode="decimal" placeholder="2"></label>
        <label class="unit-field"><span>Einheit</span><input name="unit" maxlength="40" placeholder="Stück"></label>
        <button class="round-add" type="submit" aria-label="Zum Zettel hinzufügen">＋</button>
      </form>
    </main>`;
}

function openItemsMarkup(items: ReadonlyArray<ShoppingItem>): string {
  if (sortMode === "alphabetical") {
    return [...items]
      .sort((left, right) => left.name.localeCompare(right.name, "de", { sensitivity: "base" }))
      .map(itemMarkup)
      .join("");
  }
  const sections = new Map<string, ShoppingItem[]>();
  for (const item of items) {
    const section = sections.get(item.category) || [];
    section.push(item);
    sections.set(item.category, section);
  }
  return [...sections]
    .map(
      ([category, section]) =>
        `<div class="category-heading" data-category-heading="${escapeHtml(category)}">${escapeHtml(categoryLabels[category] || "Sonstiges")}</div>${section.map(itemMarkup).join("")}`,
    )
    .join("");
}

function activeItemsMarkup(items: ReadonlyArray<ShoppingItem>): string {
  const established = items.filter(({ id }) => !incomingItemIds.has(id));
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const incoming = [...incomingItemIds].flatMap((id) => itemsById.get(id) ?? []);
  if (shoppingView === "list")
    return openItemsMarkup(established) + incoming.map(itemMarkup).join("");
  return openTilesMarkup(established) + incoming.map(tileMarkup).join("");
}

function itemMarkup(item: ShoppingItem): string {
  const quantities = itemQuantityText(item);
  return `<article class="shopping-row ${item.completedAt ? "completed" : ""}" data-item-id="${escapeHtml(item.id)}" data-item-version="${escapeHtml(item.updatedAt)}">
    <button class="check-button" type="button" data-toggle-item aria-label="${
      item.completedAt ? "Wieder auf die Liste setzen" : "Als erledigt markieren"
    }"><span aria-hidden="true">✓</span></button>
    <button class="item-copy" type="button" data-edit-item>
      <strong>${escapeHtml(item.name)}</strong>${item.persistentNote ? `<small>${escapeHtml(item.persistentNote)}</small>` : ""}${item.purchaseNote ? `<small class="purchase-note">Diesmal: ${escapeHtml(item.purchaseNote)}</small>` : ""}
    </button>
    <span class="item-quantity">${quantities || "–"}</span>
  </article>`;
}

function openTilesMarkup(items: ReadonlyArray<ShoppingItem>): string {
  if (sortMode === "alphabetical") {
    return [...items]
      .sort((left, right) => left.name.localeCompare(right.name, "de", { sensitivity: "base" }))
      .map(tileMarkup)
      .join("");
  }
  const sections = new Map<string, ShoppingItem[]>();
  for (const item of items) {
    const section = sections.get(item.category) || [];
    section.push(item);
    sections.set(item.category, section);
  }
  return [...sections]
    .map(
      ([category, section]) =>
        `<div class="tile-category-heading" data-category-heading="${escapeHtml(category)}">${escapeHtml(categoryLabels[category] || "Sonstiges")}</div>${section.map(tileMarkup).join("")}`,
    )
    .join("");
}

function tileMarkup(item: ShoppingItem): string {
  const quantities = itemQuantityText(item);
  const notes = [
    item.purchaseNote ? `Diesmal: ${escapeHtml(item.purchaseNote)}` : "",
    item.persistentNote ? escapeHtml(item.persistentNote) : "",
  ].filter(Boolean);
  const imageSource = item.imageId
    ? applicationPath(`/api/images/${item.imageId}`)
    : productImageUrl(productImageFile(productImageCatalog, item.name));
  const fallbackSource = productImageUrl(unknownProductImageFile);
  return `<article class="product-tile" data-item-id="${escapeHtml(item.id)}" data-item-version="${escapeHtml(item.updatedAt)}" data-image-source="${escapeHtml(imageSource)}">
    <button class="product-tile-main" type="button" data-toggle-item aria-label="${escapeHtml(item.name)} als erledigt markieren">
      <span class="product-tile-image">
        <img src="${escapeHtml(imageSource)}" data-fallback-src="${escapeHtml(fallbackSource)}" alt="" loading="lazy" decoding="async">
      </span>
      <span class="product-tile-info">
        <strong>${escapeHtml(item.name)}</strong>
        <span class="product-tile-quantity">${quantities || "–"}</span>
        <small class="${item.purchaseNote ? "purchase-note" : ""}">${notes.join(" · ")}</small>
      </span>
    </button>
    <button class="product-tile-edit" type="button" data-edit-item aria-label="${escapeHtml(item.name)} bearbeiten">•••</button>
  </article>`;
}

function productImageUrl(path: string): string {
  const basePath = applicationPath(`/${path.replace(/^\/+/, "")}`);
  return productImageCacheKey
    ? `${basePath}?refresh=${encodeURIComponent(productImageCacheKey)}`
    : basePath;
}

function itemQuantityText(item: ShoppingItem): string {
  return item.quantities
    .map(
      (quantity) =>
        `${escapeHtml(formatAmount(quantity.amount))}${quantity.unit ? ` ${escapeHtml(formatUnit(quantity.unit, quantity.amount))}` : ""}`,
    )
    .join(" + ");
}

function emptyListsMarkup(): string {
  return `<main class="empty-lists paper-card">
    <div class="brand-mark" aria-hidden="true">＋</div>
    <h1>Dein erster Zettel</h1>
    <p>Lege zum Beispiel „Supermarkt“, „Drogerie“ oder „Baumarkt“ an.</p>
    <button class="primary-button" type="button" data-add-list>Zettel anlegen</button>
  </main>`;
}

function parseShoppingView(value: string | null | undefined): "list" | "tiles" | "compact" {
  return value === "tiles" || value === "compact" ? value : "list";
}

function setShoppingView(view: typeof shoppingView): void {
  shoppingView = view;
  localStorage.setItem("shopping-view", view);
  renderApplication();
}

function bindApplicationEvents(activeList: ShoppingList | null): void {
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-shopping-view]")) {
    button.addEventListener("click", () => {
      setShoppingView(parseShoppingView(button.dataset.shoppingView));
    });
  }
  for (const tab of app.querySelectorAll<HTMLButtonElement>("[data-list-id]")) {
    tab.addEventListener("click", () => {
      incomingItemIds.clear();
      activeListId = tab.dataset.listId || null;
      if (activeListId) {
        localStorage.setItem("active-list-id", activeListId);
      }
      renderApplication();
    });
  }
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-add-list]")) {
    button.addEventListener("click", () => void openListDialog());
  }
  app
    .querySelector<HTMLButtonElement>("[data-open-settings]")
    ?.addEventListener("click", () => openSettingsDialog());
  app.querySelector<HTMLButtonElement>("[data-list-menu]")?.addEventListener("click", () => {
    if (activeList) {
      void openListDialog(activeList);
    }
  });
  app
    .querySelector<HTMLButtonElement>("[data-mobile-list-actions]")
    ?.addEventListener("click", () => {
      if (activeList) {
        openMobileListActions(activeList);
      }
    });
  app.querySelector<HTMLButtonElement>("[data-sort-mode]")?.addEventListener("click", () => {
    incomingItemIds.clear();
    sortMode = sortMode === "alphabetical" ? "store" : "alphabetical";
    localStorage.setItem("sort-mode", sortMode);
    renderApplication();
  });
  app
    .querySelector<HTMLButtonElement>("[data-recurring-items]")
    ?.addEventListener("click", (event) => {
      if (activeList) {
        void openRecurringDialog(activeList.id, event.currentTarget as HTMLButtonElement);
      }
    });
  app.querySelector<HTMLButtonElement>("[data-voice-mode]")?.addEventListener("click", () => {
    if (activeList) {
      openVoiceDialog(activeList.id);
    }
  });
  app.querySelector<HTMLFormElement>("[data-add-item]")?.addEventListener("submit", (event) => {
    if (activeList) {
      void submitItem(event, activeList.id);
    }
  });
  bindProductCompletion();
  app.querySelector<HTMLInputElement>("[data-recipe-file]")?.addEventListener("change", (event) => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (file && activeList) {
      void analyzeRecipe(file, activeList.id);
    }
  });
  bindItemEvents(app);
}

function bindItemEvents(root: ParentNode): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-toggle-item]")) {
    if (button.dataset.listenerBound) {
      continue;
    }
    button.dataset.listenerBound = "true";
    button.addEventListener(
      "click",
      () => void toggleItem(button.closest<HTMLElement>("[data-item-id]")),
    );
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-edit-item]")) {
    if (button.dataset.listenerBound) {
      continue;
    }
    button.dataset.listenerBound = "true";
    button.addEventListener("click", () => {
      const id = button.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
      const item = currentState?.lists
        .find((candidate) => candidate.id === activeListId)
        ?.items.find((candidate) => candidate.id === id);
      if (item) {
        openItemDialog(item);
      }
    });
  }
  for (const image of root.querySelectorAll<HTMLImageElement>("[data-fallback-src]")) {
    if (image.dataset.listenerBound) {
      continue;
    }
    image.dataset.listenerBound = "true";
    image.addEventListener("error", () => {
      const fallbackSource = image.dataset.fallbackSrc;
      if (!fallbackSource || image.dataset.fallbackApplied) {
        return;
      }
      image.dataset.fallbackApplied = "true";
      image.src = fallbackSource;
    });
  }
}

function bindProductCompletion(): void {
  const input = app.querySelector<HTMLInputElement>('[data-add-item] [name="name"]');
  const completionList = app.querySelector<HTMLElement>("[data-add-item] .product-completions");
  if (!input || !completionList || !currentState) {
    return;
  }

  let suggestions: string[] = [];
  let activeIndex = 0;
  let dismissedValue: string | null = null;
  const updateCompletion = () => {
    const query = normalizeProductName(input.value);
    suggestions =
      query && query !== dismissedValue
        ? (currentState?.productSuggestions || [])
            .filter((candidate) => {
              const candidateName = normalizeProductName(candidate.name);
              return candidateName.startsWith(query) && candidateName !== query;
            })
            .slice(0, 5)
            .map((candidate) => candidate.name)
        : [];
    activeIndex = Math.min(activeIndex, Math.max(0, suggestions.length - 1));
    completionList.hidden = suggestions.length === 0;
    input.setAttribute("aria-expanded", String(suggestions.length > 0));
    input.setAttribute(
      "aria-activedescendant",
      suggestions.length ? `quick-product-suggestion-${activeIndex}` : "",
    );
    completionList.innerHTML = suggestions
      .map(
        (name, index) =>
          `<button id="quick-product-suggestion-${index}" type="button" role="option" aria-selected="${index === activeIndex}" data-completion-index="${index}" aria-label="${escapeHtml(name)} vervollständigen"><span>${escapeHtml(name)}</span></button>`,
      )
      .join("");
  };
  const acceptCompletion = (index = activeIndex) => {
    const suggestedName = suggestions[index];
    if (!suggestedName) {
      return;
    }
    input.value = suggestedName;
    input.setSelectionRange(input.value.length, input.value.length);
    dismissedValue = null;
    updateCompletion();
    input.focus();
  };

  input.addEventListener("input", () => {
    dismissedValue = null;
    activeIndex = 0;
    updateCompletion();
  });
  input.addEventListener("focus", updateCompletion);
  input.addEventListener("blur", () => {
    completionList.hidden = true;
    input.setAttribute("aria-expanded", "false");
  });
  input.addEventListener("keydown", (event) => {
    const acceptsWithArrow =
      event.key === "ArrowRight" && input.selectionStart === input.value.length;
    if (suggestions.length && event.key === "ArrowDown") {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % suggestions.length;
      updateCompletion();
    } else if (suggestions.length && event.key === "ArrowUp") {
      event.preventDefault();
      activeIndex = (activeIndex - 1 + suggestions.length) % suggestions.length;
      updateCompletion();
    } else if (
      suggestions.length &&
      (event.key === "Enter" || event.key === "Tab" || acceptsWithArrow)
    ) {
      event.preventDefault();
      acceptCompletion();
    } else if (suggestions.length && event.key === "Escape") {
      dismissedValue = normalizeProductName(input.value);
      updateCompletion();
    }
  });
  completionList.addEventListener("pointerdown", (event) => event.preventDefault());
  completionList.addEventListener("click", (event) => {
    const option = (event.target as Element).closest<HTMLElement>("[data-completion-index]");
    const index = Number(option?.dataset.completionIndex);
    if (Number.isInteger(index)) {
      acceptCompletion(index);
    }
  });
  updateCompletion();
}

function openMobileListActions(list: ShoppingList): void {
  const nextSortLabel =
    sortMode === "alphabetical" ? "Ladenreihenfolge verwenden" : "Alphabetisch sortieren";
  const currentSortLabel =
    sortMode === "alphabetical" ? "Aktuell alphabetisch" : "Aktuell nach Einkaufsbereichen";
  const dialog = createDialog(`
    <section class="mobile-actions-sheet">
      <div class="dialog-heading"><div><p class="eyebrow">${escapeHtml(list.name)}</p><h2>Aktionen</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
      <div class="mobile-action-menu">
        <button class="mobile-action-item" type="button" data-mobile-voice><strong>Voice Mode</strong><span>Fehlende Produkte einfach einsprechen</span></button>
        <button class="mobile-action-item" type="button" data-mobile-sort><strong>${nextSortLabel}</strong><span>${currentSortLabel}</span></button>
        <button class="mobile-action-item" type="button" data-mobile-compact><strong>${shoppingView === "compact" ? "Normale Bilderansicht" : "Kompaktansicht"}</strong></button>
        <button class="mobile-action-item" type="button" data-mobile-recurring><strong>Wieder kaufen</strong><span>Regelmäßig benötigte Produkte vorschlagen</span></button>
        <label class="mobile-action-item mobile-recipe-action"><strong>Rezept einlesen</strong><span>Zutaten aus einem Foto übernehmen</span><input type="file" data-mobile-recipe-file accept="image/*,.heic,.heif"></label>
        <button class="mobile-action-item" type="button" data-mobile-edit-list><strong>Liste bearbeiten</strong><span>Name oder Bild ändern</span></button>
      </div>
    </section>`);
  dialog.classList.add("mobile-actions-modal");
  dialog.querySelector<HTMLButtonElement>("[data-mobile-voice]")?.addEventListener("click", () => {
    dialog.close();
    openVoiceDialog(list.id);
  });
  dialog.querySelector<HTMLButtonElement>("[data-mobile-sort]")?.addEventListener("click", () => {
    incomingItemIds.clear();
    sortMode = sortMode === "alphabetical" ? "store" : "alphabetical";
    localStorage.setItem("sort-mode", sortMode);
    dialog.close();
    renderApplication();
  });
  dialog
    .querySelector<HTMLButtonElement>("[data-mobile-compact]")
    ?.addEventListener("click", () => {
      dialog.close();
      setShoppingView(shoppingView === "compact" ? "tiles" : "compact");
    });
  dialog
    .querySelector<HTMLButtonElement>("[data-mobile-recurring]")
    ?.addEventListener("click", (event) => {
      dialog.close();
      void openRecurringDialog(list.id, event.currentTarget as HTMLButtonElement);
    });
  dialog
    .querySelector<HTMLInputElement>("[data-mobile-recipe-file]")
    ?.addEventListener("change", (event) => {
      const file = (event.currentTarget as HTMLInputElement).files?.[0];
      if (file) {
        dialog.close();
        void analyzeRecipe(file, list.id);
      }
    });
  dialog
    .querySelector<HTMLButtonElement>("[data-mobile-edit-list]")
    ?.addEventListener("click", () => {
      dialog.close();
      void openListDialog(list);
    });
  dialog.showModal();
}

async function submitItem(event: SubmitEvent, listId: string): Promise<void> {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const values = new FormData(form);
  const amount = String(values.get("amount") || "").trim();
  const unit = String(values.get("unit") || "").trim();
  if (!amount && unit) {
    showToast("Gib zur Einheit auch eine Menge ein.", "error");
    return;
  }
  try {
    const result = await api<{
      item: ShoppingItem;
      merge: "appended" | "created" | "increased" | "reactivated" | "unchanged";
    }>(`/api/lists/${encodeURIComponent(listId)}/items`, {
      body: {
        clientInstanceId,
        name: values.get("name"),
        quantities: amount ? [{ amount, unit }] : undefined,
      },
      method: "POST",
    });
    form.reset();
    await refreshState(false);
    const messages = {
      appended: "Zusätzliche Einheit ergänzt – bitte kurz prüfen.",
      created: "Zum Zettel hinzugefügt.",
      increased: "Vorhandene Menge wurde erhöht.",
      reactivated: "Erneut mit der neuen Menge auf den Zettel gesetzt.",
      unchanged: "Das Produkt stand bereits auf dem Zettel.",
    };
    showToast(messages[result.merge]);
    app
      .querySelector<HTMLInputElement>('[data-add-item] [name="name"]')
      ?.focus({ preventScroll: true });
    scrollItemIntoView(result.item.id);
  } catch (error) {
    showToast(messageFromError(error), "error");
  }
}

function scrollItemIntoView(itemId: string): void {
  const item = app.querySelector<HTMLElement>(
    `.shopping-items [data-item-id="${CSS.escape(itemId)}"]`,
  );
  item?.scrollIntoView({
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    block: "center",
    inline: "nearest",
  });
}

async function toggleItem(row: HTMLElement | null): Promise<void> {
  const itemId = row?.dataset.itemId;
  const list = currentState?.lists.find((candidate) => candidate.id === activeListId);
  const item = list?.items.find((candidate) => candidate.id === itemId);
  if (!item) return;
  try {
    await saveItemCompletion(item, !item.completedAt);
  } catch (error) {
    showToast(messageFromError(error), "error");
  }
}

async function saveItemCompletion(item: ShoppingItem, completed: boolean): Promise<void> {
  const user = currentUser;
  if (!user || savingItems.has(item.id)) return;
  savingItems.add(item.id);
  const request: QueuedCompletion = {
    accountId: user.id,
    householdId: user.householdId,
    itemId: item.id,
    name: item.name,
    completed,
    operation: {
      id: crypto.randomUUID(),
      expectedVersion: item.completionVersion,
      performedAt: new Date().toISOString(),
    },
  };
  try {
    let entry: PendingCompletion;
    try {
      entry = await queueCompletion(request);
    } catch {
      if (!navigator.onLine || pendingCompletions.some(({ itemId }) => itemId === item.id)) {
        throw new Error("Das Häkchen konnte auf diesem Gerät nicht gespeichert werden.");
      }
      const { item: updated } = await sendCompletion(request);
      if (currentUser?.id === user.id && confirmedState) {
        confirmedState = replaceConfirmedItem(confirmedState, updated);
        confirmedRevision += 1;
        displayShoppingState();
        if (!completed) scrollItemIntoView(item.id);
      }
      return;
    }
    if (currentUser?.id !== user.id) return;
    pendingRevision += 1;
    if (!pendingCompletions.some(({ sequence }) => sequence === entry.sequence)) {
      pendingCompletions.push(entry);
    }
    displayShoppingState();
    if (!completed) scrollItemIntoView(item.id);
    void syncCompletions();
  } finally {
    savingItems.delete(item.id);
  }
}

function sendCompletion({
  accountId,
  householdId,
  itemId,
  operation,
  completed,
}: QueuedCompletion) {
  return api<{ item: ShoppingItem }>(`/api/items/${encodeURIComponent(itemId)}/completed`, {
    body: { accountId, householdId, operation, completed, clientInstanceId },
    method: "PUT",
    signal: AbortSignal.timeout(8_000),
  });
}

async function loadPendingCompletions(accountId: string): Promise<void> {
  const revision = pendingRevision;
  const entries = await readCompletions(accountId).catch(() => undefined);
  if (entries && currentUser?.id === accountId && revision === pendingRevision) {
    pendingCompletions = entries;
  }
}

function updateCompletionStatus(): void {
  const status = app.querySelector<HTMLElement>("[data-completion-status]");
  if (!status || !currentState) return;
  const count = pendingCompletions.length;
  const members = currentState.household.members.length;
  const label = count === 1 ? "1 Änderung wartet" : count > 1 ? `${count} Änderungen warten` : "";
  const text =
    label ||
    (!navigator.onLine ? "Offline" : `${members} ${members === 1 ? "Person" : "Personen"}`);
  if (status.textContent !== text) status.textContent = text;
}

function scheduleCompletionRetry(): void {
  if (completionRetry !== undefined || !currentUser || !navigator.onLine) return;
  completionRetry = window.setTimeout(() => {
    completionRetry = undefined;
    resumeShoppingConnection();
  }, 5_000);
}

async function syncCompletions(): Promise<void> {
  const user = currentUser;
  if (completionSyncRunning || !user || !confirmedState || !navigator.onLine) return;
  completionSyncRunning = true;
  window.clearTimeout(completionRetry);
  completionRetry = undefined;
  try {
    while (currentUser?.id === user.id && navigator.onLine) {
      const entry = pendingCompletions[0];
      if (!entry || !confirmedState) return;
      let updated: ShoppingItem | undefined;
      let rejected = false;
      try {
        ({ item: updated } = await sendCompletion(entry));
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          await forgetSession("Melde dich an, um ausstehende Häkchen zu übertragen.");
          return;
        }
        if (
          error instanceof ApiError &&
          error.code === "completion_account_changed" &&
          entry.householdId === currentUser?.householdId
        ) {
          await connectSession();
          return;
        }
        if (!(error instanceof ApiError) || ![400, 404, 409].includes(error.status)) {
          scheduleCompletionRetry();
          return;
        }
        rejected = true;
        const beforeRefresh = successfulRefreshes;
        await refreshState(true, true);
        if (beforeRefresh === successfulRefreshes) {
          scheduleCompletionRetry();
          return;
        }
      }
      if (currentUser?.id !== user.id || !confirmedState) return;
      if (updated) confirmedState = replaceConfirmedItem(confirmedState, updated);
      confirmedRevision += 1;
      const saving = settleCompletion(entry.sequence, { user: currentUser, state: confirmedState });
      await saving;
      if (currentUser?.id !== user.id) return;
      pendingRevision += 1;
      pendingCompletions = pendingCompletions.filter(({ sequence }) => sequence !== entry.sequence);
      displayShoppingState();
      if (rejected)
        showToast(
          `„${entry.name}“ wurde inzwischen geändert. Das Häkchen wurde nicht übertragen.`,
          "error",
        );
    }
  } catch {
    scheduleCompletionRetry();
  } finally {
    completionSyncRunning = false;
    updateCompletionStatus();
  }
}

function syncActiveListItems(): void {
  const list = currentState?.lists.find((candidate) => candidate.id === activeListId);
  const openContainer = app.querySelector<HTMLElement>(".shopping-items");
  const quickAdd = app.querySelector<HTMLElement>(".quick-add");
  if (!list || !openContainer || !quickAdd) {
    renderApplication();
    return;
  }

  const activeItems = list.items.filter((item) => !item.completedAt);
  const completedItems = list.items.filter((item) => item.completedAt);
  const openMarkup = activeItems.length
    ? activeItemsMarkup(activeItems)
    : `<div class="empty-note"><span aria-hidden="true">✓</span><strong>Alles erledigt</strong><p>Füge unten etwas hinzu, sobald euch wieder etwas einfällt.</p></div>`;
  reconcileOpenItems(openContainer, openMarkup);

  const completedWasOpen = app.querySelector<HTMLDetailsElement>(".completed-items")?.open || false;
  app.querySelector(".completed-items")?.remove();
  if (completedItems.length) {
    quickAdd.insertAdjacentHTML(
      "beforebegin",
      `<details class="completed-items" ${completedWasOpen ? "open" : ""}><summary>Bereits gekauft (${completedItems.length})</summary>${completedItems.map(itemMarkup).join("")}</details>`,
    );
  }
  for (const currentList of currentState?.lists || []) {
    const tabCount = app.querySelector<HTMLElement>(
      `[data-list-id="${CSS.escape(currentList.id)}"] span`,
    );
    if (tabCount) {
      tabCount.textContent = String(currentList.items.filter((item) => !item.completedAt).length);
    }
  }
  bindItemEvents(app);
}

function reconcileOpenItems(container: HTMLElement, markup: string): void {
  const template = document.createElement("template");
  template.innerHTML = markup;
  const existing = new Map<string, Element>();
  for (const element of container.children) {
    const key = renderKey(element);
    if (key) {
      existing.set(key, element);
    }
  }

  let cursor: ChildNode | null = container.firstChild;
  for (const desired of [...template.content.children]) {
    const key = renderKey(desired);
    const existingElement = key ? existing.get(key) : undefined;
    const candidate =
      existingElement && canReuseRenderedElement(existingElement, desired)
        ? existingElement
        : desired;
    if (candidate === cursor) {
      cursor = cursor.nextSibling;
    } else {
      container.insertBefore(candidate, cursor);
      cursor = candidate.nextSibling;
    }
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

function canReuseRenderedElement(existing: Element, desired: Element): boolean {
  const existingElement = existing as HTMLElement;
  const desiredElement = desired as HTMLElement;
  return (
    existing.className === desired.className &&
    existingElement.dataset.itemVersion === desiredElement.dataset.itemVersion &&
    existingElement.dataset.imageSource === desiredElement.dataset.imageSource
  );
}

function renderKey(element: Element): string | null {
  const itemId = (element as HTMLElement).dataset.itemId;
  if (itemId) {
    return `item:${itemId}`;
  }
  const category = (element as HTMLElement).dataset.categoryHeading;
  return category ? `category:${category}` : null;
}

function canSyncActiveList(
  previousState: AppState | null,
  nextState: AppState,
  previousActiveListId: string | null,
): boolean {
  if (!previousState || previousActiveListId !== activeListId || !app.querySelector(".app-shell")) {
    return false;
  }
  const stateChrome = (state: AppState) => ({
    household: state.household,
    lists: state.lists.map(({ id, imageId, name }) => ({ id, imageId, name })),
  });
  return JSON.stringify(stateChrome(previousState)) === JSON.stringify(stateChrome(nextState));
}

async function openListDialog(list?: ShoppingList): Promise<void> {
  const dialog = createDialog(`
    <form method="dialog" class="dialog-form" data-list-form>
      <div class="dialog-heading"><div><p class="eyebrow">Zettel</p><h2>${list ? "Zettel bearbeiten" : "Neuer Zettel"}</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
      <label>Name<input name="name" maxlength="80" value="${escapeHtml(list?.name || "")}" required></label>
      <label>Bild (optional)<input name="image" type="file" accept="image/*,.heic,.heif"></label>
      ${list?.imageId ? `<label class="check-label"><input type="checkbox" name="removeImage"> Vorhandenes Bild entfernen</label>` : ""}
      <p class="form-error" role="alert"></p>
      <div class="dialog-actions">
        ${list ? `<button class="danger-button" type="button" data-delete-list>Löschen</button>` : ""}
        <button class="primary-button" type="submit">Speichern</button>
      </div>
    </form>`);
  dialog.querySelector<HTMLFormElement>("[data-list-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      try {
        const form = event.currentTarget as HTMLFormElement;
        const formData = new FormData(form);
        const name = formData.get("name");
        const payload = await api<{ list: { id: string } }>(
          list ? `/api/lists/${list.id}` : "/api/lists",
          {
            body: { name },
            method: list ? "PATCH" : "POST",
          },
        );
        const imageFile = formData.get("image");
        if (imageFile instanceof File && imageFile.size > 0) {
          const uploaded = await apiFile<{ image: { id: string } }>("/api/images", imageFile);
          await api(`/api/lists/${payload.list.id}/image`, {
            body: { imageId: uploaded.image.id },
            method: "PUT",
          });
        } else if (list && formData.get("removeImage")) {
          await api(`/api/lists/${payload.list.id}/image`, {
            body: { imageId: null },
            method: "PUT",
          });
        }
        activeListId = payload.list.id;
        dialog.close();
        await refreshState(false);
      } catch (error) {
        setDialogError(dialog, messageFromError(error));
      }
    })();
  });
  dialog.querySelector<HTMLButtonElement>("[data-delete-list]")?.addEventListener("click", () => {
    if (!list || !window.confirm(`„${list.name}“ mit allen Produkten löschen?`)) {
      return;
    }
    void (async () => {
      try {
        await api(`/api/lists/${list.id}`, { method: "DELETE" });
        dialog.close();
        await refreshState(false);
      } catch (error) {
        setDialogError(dialog, messageFromError(error));
      }
    })();
  });
  dialog.showModal();
  dialog.querySelector<HTMLInputElement>("input")?.focus();
}

function openItemDialog(item: ShoppingItem): void {
  const quantityInputs = [...item.quantities, { id: "", amount: "", unit: "" }]
    .map(
      (quantity) =>
        `<div class="quantity-edit-row"><input name="amount" inputmode="decimal" value="${escapeHtml(quantity.amount)}" placeholder="Menge"><input name="unit" value="${escapeHtml(quantity.unit)}" maxlength="40" placeholder="Einheit"></div>`,
    )
    .join("");
  const dialog = createDialog(`
    <form method="dialog" class="dialog-form" data-item-form>
      <div class="dialog-heading"><div><p class="eyebrow">Produkt</p><h2>Eintrag bearbeiten</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
      ${item.imageId ? `<div class="item-detail-photo"><span>Aktuelles Foto</span><img src="${escapeHtml(applicationPath(`/api/images/${item.imageId}`))}" alt="${escapeHtml(item.name)}"></div>` : ""}
      <label>Name<input name="name" maxlength="120" value="${escapeHtml(item.name)}" required></label>
      <label>Immer merken<textarea name="persistentNote" maxlength="500" rows="2">${escapeHtml(item.persistentNote || "")}</textarea></label>
      <label>Nur für diesen Einkauf<textarea name="purchaseNote" maxlength="500" rows="2">${escapeHtml(item.purchaseNote || "")}</textarea></label>
      <label>Einkaufsbereich<select name="category">${Object.entries(categoryLabels)
        .map(
          ([value, label]) =>
            `<option value="${escapeHtml(value)}" ${item.category === value ? "selected" : ""}>${escapeHtml(label)}</option>`,
        )
        .join("")}</select></label>
      <button class="secondary-button" type="button" data-report-product-image>Bild fehlt / passt nicht</button>
      <label>Foto<input name="image" type="file" accept="image/*,.heic,.heif"></label>
      ${item.imageId ? `<label class="check-label"><input type="checkbox" name="removeImage"> Vorhandenes Foto entfernen</label>` : ""}
      <fieldset><legend>Mengen</legend>${quantityInputs}</fieldset>
      <p class="form-error" role="alert"></p>
      <div class="dialog-actions"><button class="danger-button" type="button" data-delete-item>Löschen</button><button class="primary-button" type="submit">${item.completedAt ? "Erneut kaufen" : "Speichern"}</button></div>
    </form>`);
  dialog
    .querySelector<HTMLButtonElement>("[data-report-product-image]")
    ?.addEventListener("click", (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      button.disabled = true;
      void api(`/api/items/${item.id}/image-report`, { method: "POST", body: {} })
        .then(() => {
          button.textContent = "Bildwunsch vorgemerkt";
        })
        .catch((error: unknown) => {
          button.disabled = false;
          const message = dialog.querySelector<HTMLElement>(".form-error");
          if (message)
            message.textContent =
              error instanceof Error
                ? error.message
                : "Bildwunsch konnte nicht gespeichert werden.";
        });
    });
  dialog.querySelector<HTMLFormElement>("[data-item-form]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      const form = event.currentTarget as HTMLFormElement;
      const amounts = [...form.querySelectorAll<HTMLInputElement>("[name=amount]")];
      const units = [...form.querySelectorAll<HTMLInputElement>("[name=unit]")];
      const quantities = amounts
        .map((amount, index) => ({
          amount: amount.value.trim(),
          unit: units[index]?.value.trim() || "",
        }))
        .filter((quantity) => quantity.amount);
      try {
        const formData = new FormData(form);
        await api(`/api/items/${item.id}`, {
          body: {
            name: formData.get("name"),
            persistentNote: formData.get("persistentNote"),
            purchaseNote: formData.get("purchaseNote"),
            category: formData.get("category"),
            quantities,
          },
          method: "PATCH",
        });
        const imageFile = formData.get("image");
        if (imageFile instanceof File && imageFile.size > 0) {
          const uploaded = await apiFile<{ image: { id: string } }>("/api/images", imageFile);
          await api(`/api/items/${item.id}/image`, {
            body: { imageId: uploaded.image.id },
            method: "PUT",
          });
        } else if (formData.get("removeImage")) {
          await api(`/api/items/${item.id}/image`, {
            body: { imageId: null },
            method: "PUT",
          });
        }
        if (item.completedAt) {
          await saveItemCompletion(item, false);
        }
        dialog.close();
        await refreshState(false);
        if (item.completedAt) {
          scrollItemIntoView(item.id);
        }
      } catch (error) {
        setDialogError(dialog, messageFromError(error));
      }
    })();
  });
  dialog.querySelector<HTMLButtonElement>("[data-delete-item]")?.addEventListener("click", () => {
    if (!window.confirm(`„${item.name}“ vom Zettel löschen?`)) {
      return;
    }
    void (async () => {
      try {
        await api(`/api/items/${item.id}`, { method: "DELETE" });
        dialog.close();
        await refreshState(false);
      } catch (error) {
        setDialogError(dialog, messageFromError(error));
      }
    })();
  });
  dialog.showModal();
}

async function openRecurringDialog(listId: string, trigger: HTMLButtonElement): Promise<void> {
  setBusy(trigger, true);
  try {
    const { suggestions } = await api<{ suggestions: RecurringSuggestion[] }>(
      `/api/lists/${encodeURIComponent(listId)}/recurring-items`,
    );
    if (suggestions.length === 0) {
      const dialog = createDialog(`
        <section class="recurring-empty">
          <div class="dialog-heading"><div><p class="eyebrow">Regelmäßig gekauft</p><h2>Was ist dran?</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
          <div class="empty-note"><span aria-hidden="true">✓</span><strong>Heute ist nichts dran</strong><p>Sobald sich aus mehreren Einkäufen ein Rhythmus ergibt, erscheinen fällige Produkte hier.</p></div>
          <div class="dialog-actions"><button class="secondary-button" type="button" data-close>Schließen</button></div>
        </section>`);
      dialog.showModal();
      return;
    }

    const rows = suggestions
      .map((suggestion, index) => {
        const quantityInputs = [...suggestion.quantities, { amount: "", id: "", unit: "" }]
          .map(
            (quantity) =>
              `<div class="quantity-edit-row"><label>Menge<input name="amount" inputmode="decimal" value="${escapeHtml(quantity.amount)}" placeholder="Menge"></label><label>Einheit<input name="unit" value="${escapeHtml(quantity.unit)}" maxlength="40" placeholder="Einheit"></label></div>`,
          )
          .join("");
        return `<fieldset class="ingredient-preview recurring-suggestion" data-recurring-suggestion="${index}">
          <div class="suggestion-heading"><label class="ingredient-select"><input type="checkbox" name="selected" value="${index}" checked><span>Hinzufügen</span></label><span>${escapeHtml(recurringDueLabel(suggestion.dueAt))}</span></div>
          <label>Produkt<input name="name" value="${escapeHtml(suggestion.name)}" maxlength="120" required></label>
          ${suggestion.persistentNote ? `<p class="suggestion-note">${escapeHtml(suggestion.persistentNote)}</p>` : ""}
          <div class="suggestion-quantities"><strong>Mengen</strong>${quantityInputs}</div>
        </fieldset>`;
      })
      .join("");
    const dialog = createDialog(`<form class="dialog-form recurring-preview" data-recurring-preview>
      <div class="dialog-heading"><div><p class="eyebrow">Regelmäßig gekauft</p><h2>Was ist dran?</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
      <p class="settings-copy">Die Fälligkeit ist aus eurem Kaufrhythmus geschätzt. Prüfe, was zu Hause fehlt. Namen und Mengen kannst du vor dem Hinzufügen anpassen.</p>
      <div class="ingredient-list">${rows}</div>
      <p class="form-error" role="alert"></p>
      <div class="dialog-actions"><button class="primary-button" type="submit">Auswahl hinzufügen</button></div>
    </form>`);
    dialog
      .querySelector<HTMLFormElement>("[data-recurring-preview]")
      ?.addEventListener("submit", (event) => {
        event.preventDefault();
        void (async () => {
          const form = event.currentTarget as HTMLFormElement;
          const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
          const selected = [...form.querySelectorAll<HTMLInputElement>("[name=selected]:checked")];
          if (selected.length === 0) {
            setDialogError(dialog, "Wähle mindestens ein Produkt aus.");
            return;
          }
          const items: Array<{
            itemId: string;
            name: string;
            quantities: Array<{ amount: string; unit: string }>;
          }> = [];
          for (const checkbox of selected) {
            const index = Number(checkbox.value);
            const suggestion = suggestions[index];
            const row = checkbox.closest<HTMLElement>("[data-recurring-suggestion]");
            const name = row?.querySelector<HTMLInputElement>("[name=name]")?.value.trim() || "";
            const amounts = [...(row?.querySelectorAll<HTMLInputElement>("[name=amount]") || [])];
            const units = [...(row?.querySelectorAll<HTMLInputElement>("[name=unit]") || [])];
            if (!suggestion || !row || !name) {
              setDialogError(dialog, "Ein ausgewähltes Produkt ist unvollständig.");
              return;
            }
            const quantities = amounts
              .map((amount, quantityIndex) => ({
                amount: amount.value.trim(),
                unit: units[quantityIndex]?.value.trim() || "",
              }))
              .filter((quantity) => quantity.amount);
            if (
              units.some(
                (unit, quantityIndex) => unit.value.trim() && !amounts[quantityIndex]?.value.trim(),
              )
            ) {
              setDialogError(dialog, "Gib zu jeder Einheit auch eine Menge ein.");
              return;
            }
            items.push({ itemId: suggestion.itemId, name, quantities });
          }
          setBusy(submit, true);
          try {
            await api(`/api/lists/${encodeURIComponent(listId)}/recurring-items`, {
              body: { items },
              method: "POST",
            });
            dialog.close();
            await refreshState(false);
            showToast(
              `${items.length} ${items.length === 1 ? "Produkt" : "Produkte"} hinzugefügt.`,
            );
          } catch (error) {
            setDialogError(dialog, messageFromError(error));
          } finally {
            setBusy(submit, false);
          }
        })();
      });
    dialog.showModal();
  } catch (error) {
    showToast(messageFromError(error), "error");
  } finally {
    setBusy(trigger, false);
  }
}

function openVoiceDialog(listId: string): void {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showToast("Dieser Browser unterstützt keine Mikrofonaufnahme.", "error");
    return;
  }
  const draft = voiceDrafts.get(listId) || { items: [], lastTranscript: "", pending: 0 };
  voiceDrafts.set(listId, draft);
  const dialog = createDialog(`<form class="dialog-form voice-dialog" data-voice-form>
    <div class="dialog-heading"><div><p class="eyebrow">Freihändig ergänzen</p><h2>Voice Mode</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
    <p class="settings-copy">Sprich nur dann, wenn die App zuhören soll. Gespräche dazwischen werden nicht aufgenommen. Am Zettel wird erst nach deiner Bestätigung etwas geändert.</p>
    <div class="voice-controls">
      <button class="voice-record-button" type="button" data-voice-toggle><span aria-hidden="true">●</span><strong>Aufnahme starten</strong></button>
      <button class="secondary-button voice-hold-button" type="button" data-voice-hold>Zum Sprechen halten</button>
      <button class="text-button voice-pause-button" type="button" data-voice-pause hidden>Pause</button>
    </div>
    <p class="voice-status" data-voice-status aria-live="polite">Bereit für dein Einkaufsdiktat.</p>
    <section class="voice-draft-section" aria-labelledby="voice-draft-title">
      <div class="voice-draft-heading"><div><p class="eyebrow">Entwurf</p><h3 id="voice-draft-title">Erkannte Produkte</h3></div><span data-voice-count></span></div>
      <div class="voice-draft-list" data-voice-draft-list></div>
      <details class="voice-transcript" data-voice-transcript-wrap><summary>Letztes Transkript</summary><p data-voice-transcript></p></details>
    </section>
    <p class="form-error" role="alert"></p>
    <div class="dialog-actions"><button class="primary-button" type="submit" data-voice-submit>Zur Einkaufsliste hinzufügen</button></div>
  </form>`);
  dialog.classList.add("voice-modal");

  const toggle = dialog.querySelector<HTMLButtonElement>("[data-voice-toggle]");
  const hold = dialog.querySelector<HTMLButtonElement>("[data-voice-hold]");
  const pause = dialog.querySelector<HTMLButtonElement>("[data-voice-pause]");
  const status = dialog.querySelector<HTMLElement>("[data-voice-status]");
  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let chunks: Blob[] = [];
  let recordingMode: "hold" | "locked" | null = null;
  let holdPressed = false;
  let discardRecording = false;
  let maximumTimer: number | null = null;

  const renderDraft = (): void => {
    if (!dialog.isConnected) return;
    const list = dialog.querySelector<HTMLElement>("[data-voice-draft-list]");
    const count = dialog.querySelector<HTMLElement>("[data-voice-count]");
    const submit = dialog.querySelector<HTMLButtonElement>("[data-voice-submit]");
    const transcriptWrap = dialog.querySelector<HTMLDetailsElement>("[data-voice-transcript-wrap]");
    const transcript = dialog.querySelector<HTMLElement>("[data-voice-transcript]");
    if (!list || !count || !submit || !transcriptWrap || !transcript) return;
    const selectedCount = draft.items.filter((item) => item.selected).length;
    count.textContent = draft.pending
      ? `${draft.items.length} + ${draft.pending} in Arbeit`
      : `${draft.items.length}`;
    submit.textContent = selectedCount
      ? `${selectedCount} ${selectedCount === 1 ? "Produkt" : "Produkte"} hinzufügen`
      : "Zur Einkaufsliste hinzufügen";
    submit.disabled = selectedCount === 0 || draft.pending > 0;
    transcriptWrap.hidden = !draft.lastTranscript;
    transcript.textContent = draft.lastTranscript;
    list.innerHTML = `${draft.items.map((item) => voiceDraftItemMarkup(listId, item)).join("")}${
      draft.pending
        ? Array.from(
            { length: draft.pending },
            () =>
              `<div class="voice-processing"><span class="spinner dark" aria-hidden="true"></span><span>Aufnahme wird ausgewertet …</span></div>`,
          ).join("")
        : draft.items.length
          ? ""
          : `<div class="voice-draft-empty"><strong>Noch nichts aufgenommen</strong><span>Die erkannten Produkte erscheinen hier und bleiben für weitere Aufnahmen erhalten.</span></div>`
    }`;
    for (const row of list.querySelectorAll<HTMLElement>("[data-voice-item]")) {
      const item = draft.items.find((candidate) => candidate.id === row.dataset.voiceItem);
      if (!item) continue;
      row
        .querySelector<HTMLInputElement>("[name=selected]")
        ?.addEventListener("change", (event) => {
          item.selected = (event.currentTarget as HTMLInputElement).checked;
          renderDraft();
        });
      for (const fieldName of ["name", "amount", "unit", "note"] as const) {
        row
          .querySelector<HTMLInputElement>(`[name=${fieldName}]`)
          ?.addEventListener("input", (event) => {
            item[fieldName] = (event.currentTarget as HTMLInputElement).value;
          });
      }
      row
        .querySelector<HTMLButtonElement>("[data-remove-voice-item]")
        ?.addEventListener("click", () => {
          draft.items.splice(draft.items.indexOf(item), 1);
          renderDraft();
        });
    }
  };

  const updateRecordingUi = (): void => {
    const active = recorder?.state === "recording" || recorder?.state === "paused";
    dialog.classList.toggle("is-recording", Boolean(active));
    if (toggle) {
      const label = toggle.querySelector("strong");
      if (label) {
        label.textContent =
          recordingMode === "locked" && active ? "Aufnahme stoppen" : "Aufnahme starten";
      }
      toggle.disabled = recordingMode === "hold";
    }
    if (hold) hold.disabled = recordingMode === "locked";
    if (pause) {
      pause.hidden = recordingMode !== "locked" || !active;
      pause.textContent = recorder?.state === "paused" ? "Weiter aufnehmen" : "Pause";
    }
    if (status) {
      status.textContent =
        recorder?.state === "paused"
          ? "Pausiert – Gespräche werden nicht aufgenommen."
          : active
            ? "Ich höre zu …"
            : draft.pending
              ? "Die letzte Aufnahme wird ausgewertet. Du kannst schon weiter diktieren."
              : "Bereit für dein Einkaufsdiktat.";
    }
  };

  const syncDraft = (event: Event): void => {
    if ((event as CustomEvent<string>).detail === listId) {
      renderDraft();
      updateRecordingUi();
    }
  };
  window.addEventListener("voice-draft-updated", syncDraft);

  const analyzeRecording = async (blob: Blob): Promise<void> => {
    draft.pending += 1;
    renderDraft();
    updateRecordingUi();
    try {
      const extension = blob.type.includes("webm")
        ? "webm"
        : blob.type.includes("ogg")
          ? "ogg"
          : blob.type.includes("mpeg")
            ? "mp3"
            : blob.type.includes("wav")
              ? "wav"
              : "m4a";
      const result = await apiFile<{
        analysis: {
          items: Array<{
            amount: string | null;
            name: string;
            note: string | null;
            unit: string | null;
          }>;
          transcript: string;
        };
      }>(
        "/api/ai/voice-analysis",
        new File([blob], `einkaufsdiktat.${extension}`, { type: blob.type }),
      );
      draft.lastTranscript = result.analysis.transcript;
      mergeVoiceDraftItems(draft, result.analysis.items);
      if (result.analysis.items.length === 0 && dialog.isConnected) {
        setDialogError(dialog, "In dieser Aufnahme wurden keine fehlenden Produkte erkannt.");
      } else if (dialog.isConnected) {
        setDialogError(dialog, "");
      }
    } catch (error) {
      if (dialog.isConnected) setDialogError(dialog, messageFromError(error));
    } finally {
      draft.pending -= 1;
      window.dispatchEvent(new CustomEvent("voice-draft-updated", { detail: listId }));
    }
  };

  const stopRecording = (discard = false): void => {
    if (!recorder || recorder.state === "inactive") return;
    discardRecording ||= discard;
    recorder.stop();
    if (maximumTimer !== null) window.clearTimeout(maximumTimer);
    maximumTimer = null;
  };

  const startRecording = async (mode: "hold" | "locked"): Promise<void> => {
    if (recorder && recorder.state !== "inactive") return;
    setDialogError(dialog, "");
    if (status) status.textContent = "Mikrofon wird geöffnet …";
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!dialog.isConnected || (mode === "hold" && !holdPressed)) {
        stream.getTracks().forEach((track) => {
          track.stop();
        });
        stream = null;
        updateRecordingUi();
        return;
      }
      const mimeType = preferredRecordingMimeType();
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunks = [];
      discardRecording = false;
      recordingMode = mode;
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener(
        "stop",
        () => {
          const recordedType = recorder?.mimeType || mimeType || "audio/webm";
          const blob = new Blob(chunks, { type: recordedType.split(";", 1)[0] });
          stream?.getTracks().forEach((track) => {
            track.stop();
          });
          recorder = null;
          stream = null;
          recordingMode = null;
          chunks = [];
          updateRecordingUi();
          if (!discardRecording && blob.size > 0) void analyzeRecording(blob);
        },
        { once: true },
      );
      recorder.start();
      maximumTimer = window.setTimeout(() => {
        stopRecording();
        if (dialog.isConnected) {
          setDialogError(dialog, "Die Aufnahme wurde nach 90 Sekunden automatisch beendet.");
        }
      }, 90_000);
      updateRecordingUi();
    } catch (error) {
      stream?.getTracks().forEach((track) => {
        track.stop();
      });
      stream = null;
      recorder = null;
      recordingMode = null;
      setDialogError(
        dialog,
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Erlaube den Mikrofonzugriff, um den Voice Mode zu verwenden."
          : "Das Mikrofon konnte nicht geöffnet werden.",
      );
      updateRecordingUi();
    }
  };

  toggle?.addEventListener("click", () => {
    if (recordingMode === "locked") stopRecording();
    else void startRecording("locked");
  });
  hold?.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    holdPressed = true;
    hold.setPointerCapture(event.pointerId);
    void startRecording("hold");
  });
  const releaseHold = (): void => {
    holdPressed = false;
    if (recordingMode === "hold") stopRecording();
  };
  hold?.addEventListener("pointerup", releaseHold);
  hold?.addEventListener("pointercancel", releaseHold);
  pause?.addEventListener("click", () => {
    if (!recorder || recordingMode !== "locked") return;
    if (recorder.state === "recording") recorder.pause();
    else if (recorder.state === "paused") recorder.resume();
    updateRecordingUi();
  });
  dialog.addEventListener("close", () => {
    window.removeEventListener("voice-draft-updated", syncDraft);
    holdPressed = false;
    stopRecording(true);
    stream?.getTracks().forEach((track) => {
      track.stop();
    });
  });
  dialog
    .querySelector<HTMLFormElement>("[data-voice-form]")
    ?.addEventListener("submit", (event) => {
      event.preventDefault();
      void (async () => {
        const selected = draft.items.filter((item) => item.selected);
        if (!selected.length) return;
        if (selected.some((item) => !item.name.trim())) {
          setDialogError(dialog, "Jedes ausgewählte Produkt braucht einen Namen.");
          return;
        }
        if (selected.some((item) => item.unit.trim() && !item.amount.trim())) {
          setDialogError(dialog, "Gib zu jeder Einheit auch eine Menge ein.");
          return;
        }
        const submit = dialog.querySelector<HTMLButtonElement>("[data-voice-submit]");
        setBusy(submit, true);
        try {
          await api(`/api/lists/${encodeURIComponent(listId)}/voice-items`, {
            body: {
              clientInstanceId,
              items: selected.map((item) => ({
                amount: item.amount.trim() || null,
                name: item.name.trim(),
                note: item.note.trim() || null,
                unit: item.unit.trim() || null,
              })),
            },
            method: "POST",
          });
          voiceDrafts.delete(listId);
          dialog.close();
          await refreshState(false);
          showToast(
            `${selected.length} ${selected.length === 1 ? "Produkt" : "Produkte"} übernommen.`,
          );
        } catch (error) {
          setDialogError(dialog, messageFromError(error));
        } finally {
          setBusy(submit, false);
        }
      })();
    });
  renderDraft();
  dialog.showModal();
}

function voiceDraftItemMarkup(listId: string, item: VoiceDraftItem): string {
  const list = currentState?.lists.find((candidate) => candidate.id === listId);
  const existing = list?.items.find(
    (candidate) => normalizeProductName(candidate.name) === normalizeProductName(item.name),
  );
  const existingLabel = existing
    ? `<span class="voice-existing">${existing.completedAt ? "Bereits gekauft" : "Schon auf der Liste"}</span>`
    : "";
  return `<fieldset class="voice-draft-item" data-voice-item="${escapeHtml(item.id)}">
    <div class="voice-item-top"><label class="ingredient-select"><input type="checkbox" name="selected" ${item.selected ? "checked" : ""}><span>Hinzufügen</span></label>${existingLabel}<button class="text-button danger-text" type="button" data-remove-voice-item>Entfernen</button></div>
    <label>Produkt<input name="name" value="${escapeHtml(item.name)}" maxlength="120" required></label>
    <div class="quantity-edit-row"><label>Menge<input name="amount" value="${escapeHtml(item.amount)}" inputmode="decimal"></label><label>Einheit<input name="unit" value="${escapeHtml(item.unit)}" maxlength="40"></label></div>
    <label>Nur für diesen Einkauf<input name="note" value="${escapeHtml(item.note)}" maxlength="500"></label>
  </fieldset>`;
}

function mergeVoiceDraftItems(
  draft: VoiceDraftState,
  incoming: ReadonlyArray<{
    amount: string | null;
    name: string;
    note: string | null;
    unit: string | null;
  }>,
): void {
  for (const product of incoming) {
    const exactDuplicate = draft.items.find(
      (item) =>
        normalizeProductName(item.name) === normalizeProductName(product.name) &&
        item.amount === (product.amount || "") &&
        normalizeProductName(item.unit) === normalizeProductName(product.unit || "") &&
        item.note === (product.note || ""),
    );
    if (exactDuplicate) {
      exactDuplicate.selected = true;
      continue;
    }
    draft.items.push({
      amount: product.amount || "",
      id: window.crypto.randomUUID(),
      name: product.name,
      note: product.note || "",
      selected: true,
      unit: product.unit || "",
    });
  }
}

function preferredRecordingMimeType(): string {
  for (const type of ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return "";
}

async function analyzeRecipe(file: File, listId: string): Promise<void> {
  const loading = createDialog(
    `<section class="analysis-loading"><span class="spinner dark" aria-hidden="true"></span><h2>Terra liest das Rezept …</h2><p>Das kann einen Moment dauern. Am Zettel wird noch nichts verändert.</p></section>`,
  );
  loading.showModal();
  try {
    const result = await apiFile<{
      analysis: {
        ingredients: Array<{
          amount: string | null;
          category: string;
          inPantry: boolean;
          name: string;
          note: string | null;
          unit: string | null;
        }>;
        title: string;
      };
    }>("/api/ai/recipe-analysis", file);
    loading.close();
    const { analysis } = result;
    const rows = analysis.ingredients
      .map(
        (ingredient, index) => `<fieldset class="ingredient-preview" data-ingredient="${index}">
          <label class="ingredient-select"><input type="checkbox" name="selected" value="${index}" ${ingredient.inPantry ? "" : "checked"}><span>${ingredient.inPantry ? "Im Vorrat" : "Hinzufügen"}</span></label>
          <label>Produkt<input name="name-${index}" value="${escapeHtml(ingredient.name)}" maxlength="120" required></label>
          <div class="quantity-edit-row"><label>Menge<input name="amount-${index}" value="${escapeHtml(ingredient.amount || "")}" inputmode="decimal"></label><label>Einheit<input name="unit-${index}" value="${escapeHtml(ingredient.unit || "")}" maxlength="40"></label></div>
          <label>Nur für diesen Einkauf<input name="note-${index}" value="${escapeHtml(ingredient.note || "")}" maxlength="500"><small class="form-field-hint">Diese Rezeptnotiz wird beim nächsten direkten Wiederkauf nicht übernommen.</small></label>
          <input type="hidden" name="category-${index}" value="${escapeHtml(ingredient.category)}">
        </fieldset>`,
      )
      .join("");
    const dialog = createDialog(`<form class="dialog-form recipe-preview" data-recipe-preview>
      <div class="dialog-heading"><div><p class="eyebrow">Terra-Vorschlag</p><h2>${escapeHtml(analysis.title)}</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
      <p class="settings-copy">Prüfe Namen und Mengen. Vorräte sind zunächst abgewählt.</p>
      <div class="ingredient-list">${rows}</div>
      <p class="form-error" role="alert"></p>
      <div class="dialog-actions"><button class="primary-button" type="submit">Auswahl hinzufügen</button></div>
    </form>`);
    dialog
      .querySelector<HTMLFormElement>("[data-recipe-preview]")
      ?.addEventListener("submit", (event) => {
        event.preventDefault();
        void (async () => {
          const form = event.currentTarget as HTMLFormElement;
          const selected = [...form.querySelectorAll<HTMLInputElement>("[name=selected]:checked")];
          if (selected.length === 0) {
            setDialogError(dialog, "Wähle mindestens eine Zutat aus.");
            return;
          }
          const formData = new FormData(form);
          const items = selected.map((checkbox) => {
            const index = checkbox.value;
            return {
              amount: String(formData.get(`amount-${index}`) || "").trim() || null,
              category: formData.get(`category-${index}`),
              name: formData.get(`name-${index}`),
              note: String(formData.get(`note-${index}`) || "").trim() || null,
              unit: String(formData.get(`unit-${index}`) || "").trim() || null,
            };
          });
          try {
            await api(`/api/lists/${listId}/recipe-items`, { body: { items }, method: "POST" });
            dialog.close();
            await refreshState(false);
            showToast(`${items.length} ${items.length === 1 ? "Zutat" : "Zutaten"} übernommen.`);
          } catch (error) {
            setDialogError(dialog, messageFromError(error));
          }
        })();
      });
    dialog.showModal();
  } catch (error) {
    loading.close();
    showToast(messageFromError(error), "error");
  }
}

function openSettingsDialog(): void {
  if (!currentUser || !currentState) {
    return;
  }
  const dialog = createDialog(`
    <div class="settings-dialog">
      <div class="dialog-heading"><div><p class="eyebrow">Persönlich</p><h2>Einstellungen</h2></div><button class="close-button" type="button" data-close aria-label="Schließen">×</button></div>
      <section><h3>Dein Profil</h3><form data-profile-form><label>Name<input name="displayName" maxlength="80" value="${escapeHtml(currentUser.displayName)}" required></label><button class="secondary-button" type="submit">Name speichern</button></form></section>
      <section><h3>OpenAI</h3><p class="settings-copy">${currentUser.openAiKeyMask ? `Aktiv: ${escapeHtml(currentUser.openAiKeyMask)}` : "Noch kein persönlicher API Key gespeichert."}</p><form data-key-form><label>API Key<input name="apiKey" type="password" autocomplete="off" placeholder="sk-…" required></label><div class="inline-actions"><button class="secondary-button" type="submit">Key speichern</button>${currentUser.openAiKeyMask && currentUser.openAiKeyMask !== "Entwicklungsschlüssel" ? `<button class="text-button danger-text" type="button" data-delete-key>Key löschen</button>` : ""}</div></form></section>
      <section><h3>Mitglieder</h3><p class="settings-copy">Alle im Haushalt sind gleichberechtigt. Beim Entfernen bleibt das Konto bestehen; die gemeinsamen Zettel bleiben in diesem Haushalt.</p><div class="member-list">${currentState.household.members
        .map(
          (member) =>
            `<div><span>${escapeHtml(member.displayName)}${member.id === currentUser?.id ? " (du)" : ""}</span>${member.id === currentUser?.id ? "" : `<button class="text-button danger-text" type="button" data-remove-member="${escapeHtml(member.id)}" data-member-name="${escapeHtml(member.displayName)}">Entfernen</button>`}</div>`,
        )
        .join("")}</div></section>
      <section><h3>Haushalt einladen</h3><p class="settings-copy">Der Link ist sieben Tage gültig und funktioniert nur für die angegebene E-Mail-Adresse.</p><form data-invite-form><label>E-Mail<input name="email" type="email" required></label><button class="secondary-button" type="submit">Link erzeugen</button></form><div class="copy-output" data-invite-output hidden></div></section>
      <section><h3>Vorrat</h3><form class="inline-form" data-pantry-form><label><span class="sr-only">Vorratsprodukt</span><input name="name" placeholder="z. B. Salz" required></label><button class="secondary-button" type="submit">Hinzufügen</button></form><div class="pantry-chips">${currentState.pantry.map((item) => `<button type="button" data-pantry-id="${escapeHtml(item.id)}" title="Aus Vorrat entfernen">${escapeHtml(item.name)} <span>×</span></button>`).join("") || "<small>Noch nichts eingetragen.</small>"}</div></section>
      <section><h3>Produktbilder</h3><p class="settings-copy">Lädt den aktuellen Bildkatalog und alle Produktbilder frisch vom Server. Persönliche Fotos bleiben unverändert.</p><button class="secondary-button" type="button" data-reload-product-images>Bilder neu laden</button></section>
      <p class="form-error" role="alert"></p>
      <button class="text-button danger-text logout-button" type="button" data-logout>Abmelden</button>
    </div>`);
  dialog
    .querySelector<HTMLButtonElement>("[data-close]")
    ?.addEventListener("click", () => dialog.close());
  dialog
    .querySelector<HTMLFormElement>("[data-profile-form]")
    ?.addEventListener("submit", (event) => void saveProfile(event, dialog));
  dialog
    .querySelector<HTMLFormElement>("[data-key-form]")
    ?.addEventListener("submit", (event) => void saveApiKey(event, dialog));
  dialog
    .querySelector<HTMLButtonElement>("[data-delete-key]")
    ?.addEventListener("click", () => void deleteApiKey(dialog));
  dialog
    .querySelector<HTMLFormElement>("[data-invite-form]")
    ?.addEventListener("submit", (event) => void createInvitation(event, dialog));
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-remove-member]")) {
    button.addEventListener("click", () => void removeHouseholdMember(button, dialog));
  }
  dialog
    .querySelector<HTMLFormElement>("[data-pantry-form]")
    ?.addEventListener("submit", (event) => void addPantry(event, dialog));
  for (const chip of dialog.querySelectorAll<HTMLButtonElement>("[data-pantry-id]")) {
    chip.addEventListener("click", () => void deletePantry(chip.dataset.pantryId || "", dialog));
  }
  dialog
    .querySelector<HTMLButtonElement>("[data-reload-product-images]")
    ?.addEventListener("click", () => void reloadProductImages(dialog));
  dialog
    .querySelector<HTMLButtonElement>("[data-logout]")
    ?.addEventListener("click", () => void logout(dialog));
  dialog.showModal();
}

async function reloadProductImages(dialog: HTMLDialogElement): Promise<void> {
  const button = dialog.querySelector<HTMLButtonElement>("[data-reload-product-images]");
  setBusy(button, true);
  productImageCacheKey = window.crypto.randomUUID();
  localStorage.setItem("product-image-cache-key", productImageCacheKey);
  const catalogLoaded = await loadProductImageCatalog(true);
  if (!catalogLoaded) {
    setBusy(button, false);
    setDialogError(dialog, "Die Produktbilder konnten gerade nicht neu geladen werden.");
    return;
  }
  dialog.close();
  renderApplication();
  showToast("Produktbilder neu geladen.");
}

async function removeHouseholdMember(
  button: HTMLButtonElement,
  dialog: HTMLDialogElement,
): Promise<void> {
  const memberId = button.dataset.removeMember;
  const memberName = button.dataset.memberName || "Diese Person";
  if (
    !memberId ||
    !window.confirm(
      `${memberName} aus dem Haushalt entfernen? Das Konto bleibt bestehen. Gemeinsame Zettel werden nicht kopiert und bleiben hier.`,
    )
  ) {
    return;
  }
  try {
    setBusy(button, true);
    await api(`/api/household/members/${encodeURIComponent(memberId)}`, { method: "DELETE" });
    dialog.close();
    await refreshState(false);
    openSettingsDialog();
    showToast(`${memberName} wurde aus dem Haushalt entfernt.`);
  } catch (error) {
    setBusy(button, false);
    setDialogError(dialog, messageFromError(error));
  }
}

async function saveProfile(event: SubmitEvent, dialog: HTMLDialogElement): Promise<void> {
  event.preventDefault();
  try {
    const displayName = new FormData(event.currentTarget as HTMLFormElement).get("displayName");
    await api("/api/settings/profile", { body: { displayName }, method: "PATCH" });
    currentUser = (await api<{ user: User }>("/api/session")).user;
    dialog.close();
    await refreshState(false);
    openEventStream();
    showToast("Name gespeichert.");
  } catch (error) {
    setDialogError(dialog, messageFromError(error));
  }
}

async function saveApiKey(event: SubmitEvent, dialog: HTMLDialogElement): Promise<void> {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  try {
    await api("/api/settings/openai-key", {
      body: { apiKey: new FormData(form).get("apiKey") },
      method: "PUT",
    });
    currentUser = (await api<{ user: User }>("/api/session")).user;
    dialog.close();
    renderApplication();
    showToast("API Key verschlüsselt gespeichert.");
  } catch (error) {
    setDialogError(dialog, messageFromError(error));
  }
}

async function deleteApiKey(dialog: HTMLDialogElement): Promise<void> {
  if (!window.confirm("Persönlichen OpenAI API Key löschen?")) {
    return;
  }
  try {
    await api("/api/settings/openai-key", { method: "DELETE" });
    currentUser = (await api<{ user: User }>("/api/session")).user;
    dialog.close();
    renderApplication();
    showToast("API Key gelöscht.");
  } catch (error) {
    setDialogError(dialog, messageFromError(error));
  }
}

async function createInvitation(event: SubmitEvent, dialog: HTMLDialogElement): Promise<void> {
  event.preventDefault();
  try {
    const email = new FormData(event.currentTarget as HTMLFormElement).get("email");
    const result = await api<{ invitation: { url: string } }>("/api/invitations", {
      body: { email },
      method: "POST",
    });
    const output = dialog.querySelector<HTMLElement>("[data-invite-output]");
    if (output) {
      output.hidden = false;
      output.innerHTML = `<input readonly value="${escapeHtml(result.invitation.url)}"><button class="secondary-button" type="button">Kopieren</button>`;
      output.querySelector<HTMLButtonElement>("button")?.addEventListener("click", () => {
        void navigator.clipboard
          .writeText(result.invitation.url)
          .then(() => showToast("Link kopiert."));
      });
    }
  } catch (error) {
    setDialogError(dialog, messageFromError(error));
  }
}

async function addPantry(event: SubmitEvent, dialog: HTMLDialogElement): Promise<void> {
  event.preventDefault();
  try {
    const name = new FormData(event.currentTarget as HTMLFormElement).get("name");
    await api("/api/pantry", { body: { name }, method: "POST" });
    await refreshState(false);
    dialog.close();
    openSettingsDialog();
  } catch (error) {
    setDialogError(dialog, messageFromError(error));
  }
}

async function deletePantry(id: string, dialog: HTMLDialogElement): Promise<void> {
  try {
    await api(`/api/pantry/${id}`, { method: "DELETE" });
    await refreshState(false);
    dialog.close();
    openSettingsDialog();
  } catch (error) {
    setDialogError(dialog, messageFromError(error));
  }
}

async function logout(dialog: HTMLDialogElement): Promise<void> {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } finally {
    dialog.close();
    await forgetSession();
  }
}

async function handleInvitationPath(): Promise<void> {
  const basePath = new URL(document.baseURI).pathname.replace(/\/$/, "");
  const invitationPath =
    basePath && window.location.pathname.startsWith(basePath)
      ? window.location.pathname.slice(basePath.length)
      : window.location.pathname;
  const match = invitationPath.match(/^\/einladung\/([^/]+)$/);
  if (!match?.[1]) {
    return;
  }
  const token = decodeURIComponent(match[1]);
  try {
    const result = await api<{
      invitation: {
        canMoveExistingData: boolean;
        existingListCount: number;
        existingPantryCount: number;
        expiresAt: string;
        householdName: string;
      };
    }>(`/api/invitations/${encodeURIComponent(token)}`);
    const invitation = result.invitation;
    const dialog = createDialog(
      `<form class="dialog-form" data-accept-invite><div class="dialog-heading"><div><p class="eyebrow">Einladung</p><h2>${escapeHtml(invitation.householdName)}</h2></div></div><p>Du wurdest eingeladen, diesem Haushalt beizutreten.</p>${invitation.canMoveExistingData ? `<div class="transfer-summary"><strong>Dein bisheriger Haushalt</strong><span>${invitation.existingListCount} Zettel · ${invitation.existingPantryCount} Vorratsprodukte</span></div><label class="check-label"><input type="checkbox" name="moveExistingData" checked> Meine bisherigen Zettel und Vorräte mitnehmen</label>` : ""}<p class="form-error" role="alert"></p><div class="dialog-actions"><button class="secondary-button" type="button" data-decline>Später</button><button class="primary-button" type="submit">Beitreten</button></div></form>`,
    );
    dialog
      .querySelector<HTMLButtonElement>("[data-decline]")
      ?.addEventListener("click", () => dialog.close());
    dialog
      .querySelector<HTMLFormElement>("[data-accept-invite]")
      ?.addEventListener("submit", (event) => {
        event.preventDefault();
        void (async () => {
          try {
            const moveExistingData = Boolean(
              new FormData(event.currentTarget as HTMLFormElement).get("moveExistingData"),
            );
            await api(`/api/invitations/${encodeURIComponent(token)}/accept`, {
              body: { moveExistingData },
              method: "POST",
            });
            window.history.replaceState(null, "", applicationPath("/"));
            currentUser = (await api<{ user: User }>("/api/session")).user;
            dialog.close();
            await refreshState(false);
            showToast("Haushalt beigetreten.");
          } catch (error) {
            setDialogError(dialog, messageFromError(error));
          }
        })();
      });
    dialog.showModal();
  } catch (error) {
    showToast(messageFromError(error), "error");
  }
}

function openEventStream(): void {
  closeEventStream();
  eventSource = new EventSource(applicationPath("/api/events"));
  eventSource.addEventListener("state-changed", (event) => {
    let sourceClientInstanceId: unknown;
    try {
      sourceClientInstanceId = (
        JSON.parse((event as MessageEvent<string>).data) as { clientInstanceId?: unknown }
      ).clientInstanceId;
    } catch {
      // A malformed live event still triggers a safe state reconciliation.
    }
    if (sourceClientInstanceId !== clientInstanceId) {
      void refreshState(true, true);
    }
  });
  eventSource.addEventListener("ready", () => {
    void verifyVersion();
    void refreshState(true, true);
    void syncCompletions();
  });
}

function closeEventStream(): void {
  eventSource?.close();
  eventSource = null;
}

function createDialog(content: string): HTMLDialogElement {
  const dialog = document.createElement("dialog");
  dialog.className = "modal";
  dialog.innerHTML = content;
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      dialog.close();
    }
  });
  for (const closeButton of dialog.querySelectorAll<HTMLButtonElement>("[data-close]")) {
    closeButton.addEventListener("click", () => dialog.close());
  }
  document.body.append(dialog);
  return dialog;
}

function showToast(message: string, kind: "default" | "error" = "default"): void {
  document.querySelector(".toast-region")?.remove();
  const region = document.createElement("div");
  region.className = "toast-region";
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  const toast = document.createElement("div");
  toast.className = `toast ${kind}`;
  toast.textContent = message;
  region.append(toast);
  document.body.append(region);
  window.setTimeout(() => region.remove(), 3_500);
}

function setDialogError(dialog: HTMLDialogElement, message: string): void {
  const target = dialog.querySelector<HTMLElement>(".form-error");
  if (target) {
    target.textContent = message;
  }
}

function renderFatalError(error: unknown): void {
  app.innerHTML = `<section class="fatal paper-card"><h1>Das hat nicht geklappt.</h1><p>${escapeHtml(messageFromError(error))}</p><button class="primary-button" type="button">Erneut versuchen</button></section>`;
  app.querySelector("button")?.addEventListener("click", () => void boot());
}

function loadingMarkup(message: string): string {
  return `<section class="loading"><span class="spinner" aria-hidden="true"></span><p>${escapeHtml(message)}</p></section>`;
}

function messageFromError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "Etwas ist schiefgegangen.";
}

function setBusy(button: HTMLButtonElement | null, busy: boolean): void {
  if (button) {
    button.disabled = busy;
    button.setAttribute("aria-busy", String(busy));
  }
}

function formatAmount(amount: string): string {
  return amount.replace(".", ",");
}

function recurringDueLabel(dueAt: string): string {
  const now = new Date();
  const due = new Date(dueAt);
  const difference = now.getTime() - due.getTime();
  if (difference < 0) {
    return due.toDateString() === now.toDateString() ? "heute fällig" : "morgen fällig";
  }
  const overdueDays = Math.floor(difference / (24 * 60 * 60 * 1_000));
  if (overdueDays === 0) {
    return "heute fällig";
  }
  return `seit ${overdueDays} ${overdueDays === 1 ? "Tag" : "Tagen"} fällig`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function verifyVersion(): Promise<void> {
  try {
    const response = await fetch(applicationPath("/api/version"), {
      cache: "no-store",
      signal: AbortSignal.timeout(6_000),
    });
    const payload = (await response.json()) as { version?: unknown };
    const currentVersion = document.documentElement.dataset.version;
    if (typeof payload.version === "string" && payload.version !== currentVersion) {
      window.location.reload();
    }
  } catch {
    updateCompletionStatus();
  }
}

function resumeShoppingConnection(): void {
  if (!currentUser || !navigator.onLine) return;
  if (!eventSource) {
    void connectSession();
    return;
  }
  void verifyVersion();
  void refreshState(true, true);
  void syncCompletions();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    resumeShoppingConnection();
  }
});
window.addEventListener("online", () => {
  updateCompletionStatus();
  resumeShoppingConnection();
});
window.addEventListener("offline", updateCompletionStatus);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) resumeShoppingConnection();
});
