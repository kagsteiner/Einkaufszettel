import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

test("the app shell advertises browser, iOS and Android icons", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator('link[rel="icon"][sizes="32x32"]')).toHaveAttribute(
    "href",
    "favicon-32x32.png",
  );
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
    "href",
    "apple-touch-icon.png",
  );

  const manifestResponse = await page.request.get("/manifest.webmanifest");
  expect(manifestResponse.ok()).toBe(true);
  const manifest = (await manifestResponse.json()) as { icons?: unknown };
  expect(manifest.icons).toEqual([
    {
      purpose: "any",
      sizes: "192x192",
      src: "android-chrome-192x192.png",
      type: "image/png",
    },
    {
      purpose: "any",
      sizes: "512x512",
      src: "android-chrome-512x512.png",
      type: "image/png",
    },
    {
      purpose: "maskable",
      sizes: "512x512",
      src: "android-chrome-maskable-512x512.png",
      type: "image/png",
    },
  ]);
  for (const path of [
    "/favicon.ico",
    "/favicon-16x16.png",
    "/favicon-32x32.png",
    "/apple-touch-icon.png",
    "/android-chrome-192x192.png",
    "/android-chrome-512x512.png",
    "/android-chrome-maskable-512x512.png",
  ]) {
    expect((await page.request.get(path)).ok(), path).toBe(true);
  }
});

test("loading the shopping list renews both login cookies", async ({ page, context }, testInfo) => {
  await register(page, "Dauerhaft angemeldet", `remember-${testInfo.project.name}@example.com`);

  const sessionCookies = (await context.cookies()).filter(({ name }) =>
    ["zettel_session", "zettel_csrf"].includes(name),
  );
  expect(sessionCookies).toHaveLength(2);
  const nowInSeconds = Math.floor(Date.now() / 1_000);
  const dayInSeconds = 24 * 60 * 60;
  await context.addCookies(
    sessionCookies.map((cookie) => ({ ...cookie, expires: nowInSeconds + 30 * dayInSeconds })),
  );

  const sessionResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/session",
  );
  await page.reload();
  expect((await sessionResponse).ok()).toBe(true);
  const renewedCookies = await context.cookies();
  for (const cookie of sessionCookies) {
    const renewed = renewedCookies.find(({ name }) => name === cookie.name);
    expect(renewed?.value).toBe(cookie.value);
    expect(renewed?.expires).toBeGreaterThan(nowInSeconds + 399 * dayInSeconds);
  }
});

test.describe("offline shopping", () => {
  test.use({ serviceWorkers: "allow" });
  test("offline check-offs survive closing the tab and sync without restoring old tiles", async ({
    browser,
    context,
    page,
  }, testInfo) => {
    const origin = new URL("/", testInfo.project.use.baseURL).origin;
    const network = await interruptibleConnection(origin);
    const otherContext = await browser.newContext({ baseURL: origin });
    try {
      await register(
        page,
        "Offline Einkauf",
        `offline-${testInfo.project.name}@example.com`,
        network.url,
      );
      const csrf = (await context.cookies()).find(({ name }) => name === "zettel_csrf");
      expect(csrf).toBeDefined();
      await otherContext.addCookies(await context.cookies());
      const headers = { Origin: origin, "X-CSRF-Token": csrf?.value ?? "" };
      const created = await page.request.post("/api/lists", { headers, data: { name: "Einkauf" } });
      expect(created.ok()).toBe(true);
      const { list } = (await created.json()) as { list: { id: string } };
      const itemsPath = `/api/lists/${list.id}/items`;
      for (const name of ["Basilikum", "Erdbeeren", "Hafermilch"]) {
        expect((await page.request.post(itemsPath, { headers, data: { name } })).ok()).toBe(true);
      }
      await page.reload();
      await page.getByRole("button", { name: "Aktionen" }).click();
      await page.getByRole("button", { name: "Kompaktansicht" }).click();
      await expect(page.locator(".product-tile")).toHaveCount(3);
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));

      network.disconnect();
      await page.getByRole("button", { name: "Basilikum als erledigt markieren" }).click();
      await page.getByRole("button", { name: "Erdbeeren als erledigt markieren" }).click();
      await expect(page.locator(".product-tile")).toHaveCount(1);
      await expect(page.getByText("2 Änderungen warten")).toBeVisible();
      await page.close();

      const beforeSync = await otherContext.request.get("/api/state");
      const serverItems = (await beforeSync.json()).lists[0].items as Array<{
        completedAt: string | null;
      }>;
      expect(serverItems.every(({ completedAt }) => completedAt === null)).toBe(true);
      expect(
        (await otherContext.request.post(itemsPath, { headers, data: { name: "Apfel" } })).ok(),
      ).toBe(true);

      const reopened = await context.newPage();
      await reopened.goto(network.url, { waitUntil: "domcontentloaded" });
      await expect(reopened.getByText("2 Änderungen warten")).toBeVisible();
      await expect(reopened.locator(".product-tile strong")).toHaveText(["Hafermilch"]);

      network.reconnect();
      await reopened.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(reopened.locator(".product-tile strong")).toHaveText(["Hafermilch", "Apfel"], {
        timeout: 12_000,
      });
      await expect(reopened.locator("[data-completion-status]")).toHaveText("1 Person", {
        timeout: 15_000,
      });
      expect(network.completionResponses()).toBeGreaterThanOrEqual(3);
      await expect(reopened.getByText("Bereits gekauft (2)", { exact: true })).toBeVisible();
      const synced = await otherContext.request.get("/api/state");
      const syncedItems = (await synced.json()).lists[0].items as Array<{
        name: string;
        completedAt: string | null;
      }>;
      expect(
        syncedItems
          .filter(({ completedAt }) => completedAt)
          .map(({ name }) => name)
          .sort(),
      ).toEqual(["Basilikum", "Erdbeeren"]);
      expect(
        (await otherContext.request.post(itemsPath, { headers, data: { name: "Aprikose" } })).ok(),
      ).toBe(true);
      await expect(reopened.locator(".product-tile strong")).toHaveText([
        "Hafermilch",
        "Apfel",
        "Aprikose",
      ]);
    } finally {
      await network.close();
      await otherContext.close();
    }
  });
});

test("a password reset link asks once for a new password", async ({ page }) => {
  let resetPayload: unknown = null;
  await page.route("**/api/auth/password-reset", async (route) => {
    resetPayload = route.request().postDataJSON();
    await route.fulfill({ body: JSON.stringify({ ok: true }), contentType: "application/json" });
  });

  await page.goto("/passwort-zuruecksetzen/browser-reset-token");
  await expect(page.getByRole("heading", { name: "Passwort festlegen" })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(1);
  await page.getByLabel("Neues Passwort").fill("Ein ganz neues Browserpasswort");
  await page.getByRole("button", { name: "Passwort speichern" }).click();

  await expect(page.getByRole("heading", { name: "Willkommen zurück" })).toBeVisible();
  await expect(
    page.getByText("Passwort gespeichert. Du kannst dich jetzt anmelden."),
  ).toBeVisible();
  expect(resetPayload).toEqual({
    password: "Ein ganz neues Browserpasswort",
    token: "browser-reset-token",
  });
});

test("removing a household member updates the open settings immediately", async ({
  browser,
  page,
}, testInfo) => {
  const suffix = testInfo.project.name;
  await register(page, "Alex Browser", `alex-household-${suffix}@example.com`);

  await page.getByRole("button", { name: "Einstellungen" }).click();
  const settings = page.getByRole("dialog");
  await settings.getByLabel("E-Mail", { exact: true }).fill(`bea-household-${suffix}@example.com`);
  await settings.getByRole("button", { name: "Link erzeugen" }).click();
  const invitationUrl = await settings.locator(".copy-output input").inputValue();
  await settings.getByRole("button", { name: "Schließen" }).click();

  const invitedContext = await browser.newContext();
  const invitedPage = await invitedContext.newPage();
  await register(invitedPage, "Bea Browser", `bea-household-${suffix}@example.com`);
  await invitedPage.goto(invitationUrl);
  const invitation = invitedPage.getByRole("dialog");
  await invitation.getByRole("button", { name: "Beitreten" }).click();
  await expect(invitedPage.getByText("Haushalt beigetreten.", { exact: true })).toBeVisible();

  await expect(
    page.locator(".household-title").getByText("2 Personen", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Einstellungen" }).click();
  const updatedSettings = page.getByRole("dialog");
  await expect(updatedSettings.getByText("Bea Browser", { exact: true })).toBeVisible();
  page.once("dialog", (confirmation) => void confirmation.accept());
  await updatedSettings.getByRole("button", { name: "Entfernen" }).click();

  const refreshedSettings = page.getByRole("dialog");
  await expect(refreshedSettings.getByText("Bea Browser", { exact: true })).toHaveCount(0);
  await expect(
    page.locator(".household-title").getByText("1 Person", { exact: true }),
  ).toBeVisible();
  await expect(refreshedSettings.getByRole("button", { name: "Bilder neu laden" })).toBeVisible();
  const [catalogResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/images/product-images.json" &&
        new URL(response.url()).searchParams.has("refresh"),
    ),
    refreshedSettings.getByRole("button", { name: "Bilder neu laden" }).click(),
  ]);
  expect(catalogResponse.ok()).toBe(true);
  await expect(page.getByText("Produktbilder neu geladen.", { exact: true })).toBeVisible();
  await invitedContext.close();
});

test("voice mode keeps a reviewable draft and adds it only after confirmation", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    class FakeMediaRecorder extends EventTarget {
      static isTypeSupported(): boolean {
        return true;
      }

      readonly mimeType: string;
      state: "inactive" | "paused" | "recording" = "inactive";

      constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
        super();
        this.mimeType = options?.mimeType || "audio/webm";
      }

      start(): void {
        this.state = "recording";
      }

      pause(): void {
        this.state = "paused";
      }

      resume(): void {
        this.state = "recording";
      }

      stop(): void {
        const dataEvent = new Event("dataavailable");
        Object.defineProperty(dataEvent, "data", {
          value: new Blob(["fake-audio"], { type: this.mimeType }),
        });
        this.dispatchEvent(dataEvent);
        this.state = "inactive";
        this.dispatchEvent(new Event("stop"));
      }
    }

    Object.defineProperty(window, "MediaRecorder", { value: FakeMediaRecorder });
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        async getUserMedia() {
          return { getTracks: () => [{ stop() {} }] };
        },
      },
    });
  });
  await page.route("**/api/ai/voice-analysis", async (route) => {
    expect(route.request().headers()["content-type"]).toContain("audio/webm");
    await route.fulfill({
      body: JSON.stringify({
        analysis: {
          items: [{ amount: "2", name: "Milch", note: "Bio", unit: "l" }],
          transcript: "Zwei Liter Biomilch, bitte.",
        },
      }),
      contentType: "application/json",
    });
  });

  await register(page, "Voice Browser", `voice-${testInfo.project.name}@example.com`);
  await page.getByRole("button", { exact: true, name: "Zettel anlegen" }).click();
  await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("Wochenmarkt");
  await page.getByRole("dialog").getByRole("button", { name: "Speichern" }).click();

  await page.getByRole("button", { name: "Aktionen" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Voice Mode/ })
    .click();
  let voiceDialog = page.getByRole("dialog");
  await expect(voiceDialog.getByRole("heading", { name: "Voice Mode" })).toBeVisible();
  await voiceDialog.getByRole("button", { name: "Aufnahme starten" }).click();
  await expect(voiceDialog.getByText("Ich höre zu …", { exact: true })).toBeVisible();
  await voiceDialog.getByRole("button", { name: "Pause" }).click();
  await expect(voiceDialog.getByText(/Pausiert/)).toBeVisible();
  await voiceDialog.getByRole("button", { name: "Weiter aufnehmen" }).click();
  await voiceDialog.getByRole("button", { name: "Aufnahme stoppen" }).click();

  await expect(voiceDialog.locator('input[name="name"]')).toHaveValue("Milch");
  await expect(voiceDialog.locator('input[name="amount"]')).toHaveValue("2");
  await expect(voiceDialog.locator('input[name="unit"]')).toHaveValue("l");
  await voiceDialog.getByText("Letztes Transkript", { exact: true }).click();
  await expect(voiceDialog.getByText("Zwei Liter Biomilch, bitte.")).toBeVisible();
  await voiceDialog.getByRole("button", { name: "Schließen" }).click();

  await page.getByRole("button", { name: "Aktionen" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Voice Mode/ })
    .click();
  voiceDialog = page.getByRole("dialog");
  await expect(voiceDialog.locator('input[name="name"]')).toHaveValue("Milch");
  await voiceDialog.getByRole("button", { name: "1 Produkt hinzufügen" }).click();

  await expect(page.locator(".shopping-items").getByText("Milch", { exact: true })).toBeVisible();
  await expect(page.getByText("2 l", { exact: true })).toBeVisible();
  await expect(page.getByText("Diesmal: Bio", { exact: true })).toBeVisible();
});

test("a household can maintain a live mobile shopping list", async ({ page }, testInfo) => {
  const documentResponse = await page.goto("/");
  expect(documentResponse?.headers()["cache-control"]).toBe("no-store");
  const scriptSource = await page.locator('script[type="module"]').getAttribute("src");
  expect(scriptSource).toMatch(/^assets\/main-[A-Z0-9]+\.js$/i);
  const assetPath = scriptSource ? new URL(scriptSource, page.url()).pathname : "";
  const assetResponse = await page.request.get(assetPath);
  expect(assetResponse.headers()["cache-control"]).toContain("immutable");
  const productImageResponse = await page.request.get("/images/products/unbekannt.jpg");
  expect(productImageResponse.headers()["cache-control"]).toContain("max-age=86400");
  expect(productImageResponse.headers()["cache-control"]).toContain("stale-while-revalidate");
  const productCatalogResponse = await page.request.get("/images/product-images.json");
  expect(productCatalogResponse.headers()["cache-control"]).toContain("max-age=86400");
  const versionResponse = await page.request.get("/api/version");
  expect(versionResponse.headers()["cache-control"]).toBe("no-store");
  await page.getByRole("button", { name: "Neu hier" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Browser Familie");
  await page.getByLabel("E-Mail", { exact: true }).fill(`${testInfo.project.name}@example.com`);
  await page.getByLabel("Passwort", { exact: true }).fill("Ein langes Browser-Testpasswort");
  await page.getByRole("button", { name: "Loslegen" }).click();

  await expect(page.getByRole("heading", { name: "Dein erster Zettel" })).toBeVisible();
  await page.getByRole("button", { exact: true, name: "Zettel anlegen" }).click();
  const newListDialog = page.getByRole("dialog");
  await newListDialog.getByLabel("Name", { exact: true }).fill("Prime Day Einkäufe");
  await newListDialog.getByLabel("Bild (optional)").setInputFiles("public/favicon-32x32.png");
  await newListDialog.getByRole("button", { name: "Speichern" }).click();
  await expect(page.locator(".list-title h1")).toHaveText("Prime Day Einkäufe");
  await expect(page.locator(".list-title > img")).toBeHidden();
  await expect(page.locator(".heading-actions")).toBeHidden();
  await expect(page.getByRole("button", { name: "Aktionen" })).toBeVisible();

  await page.getByRole("button", { name: "Aktionen" }).click();
  let actionsDialog = page.getByRole("dialog");
  let sortAction = actionsDialog.locator("[data-mobile-sort]");
  const initialSortAction = await sortAction.textContent();
  await expect(sortAction).toBeVisible();
  await expect(actionsDialog.getByRole("button", { name: /Wieder kaufen/ })).toBeVisible();
  await expect(actionsDialog.getByText("Rezept einlesen", { exact: true })).toBeVisible();
  await expect(actionsDialog.getByRole("button", { name: /Liste bearbeiten/ })).toBeVisible();
  await sortAction.click();

  await page.getByRole("button", { name: "Aktionen" }).click();
  actionsDialog = page.getByRole("dialog");
  sortAction = actionsDialog.locator("[data-mobile-sort]");
  await expect(sortAction).not.toHaveText(initialSortAction || "");
  await sortAction.click();

  await page.getByLabel("Produkt", { exact: true }).fill("Hafermilch");
  await page.getByLabel("Menge", { exact: true }).fill("2");
  await page.getByLabel("Einheit", { exact: true }).fill("l");
  await captureItemScroll(page);
  await page.getByRole("button", { name: "Zum Zettel hinzufügen" }).click();
  await expect(page.getByText("2 l", { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as Window & {
              lastItemScroll?: Record<string, string>;
            }
          ).lastItemScroll,
      ),
    )
    .toEqual({ behavior: "smooth", block: "center", inline: "nearest", name: "Hafermilch" });
  await expect(page.getByLabel("Produkt", { exact: true })).toBeFocused();
  await expect(page.getByLabel("Produkt", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Menge", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Einheit", { exact: true })).toHaveValue("");

  await page.getByRole("button", { name: "Bilderansicht" }).click();
  await expect(page.locator(".tile-shopping-items")).toBeVisible();
  await expect(page.getByRole("button", { name: "Listenansicht" })).toBeVisible();
  let oatTile = page.locator(".product-tile").filter({ hasText: "Hafermilch" });
  await expect(oatTile).toBeVisible();
  await expect(oatTile.getByText("2 l", { exact: true })).toBeVisible();
  await expect(oatTile.locator("img")).toHaveAttribute("src", /images\/products\/milch\.jpg$/);
  const tileGeometry = await page.locator(".tile-shopping-items").evaluate((grid) => {
    const tile = grid.querySelector<HTMLElement>(".product-tile");
    const image = tile?.querySelector<HTMLElement>(".product-tile-image");
    if (!tile || !image) {
      throw new Error("Produkt-Tile oder Bild fehlt.");
    }
    const imageRect = image.getBoundingClientRect();
    return {
      columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
      imageHeight: imageRect.height,
      imageWidth: imageRect.width,
      tileHeight: tile.getBoundingClientRect().height,
    };
  });
  expect(tileGeometry.columns).toBe((page.viewportSize()?.width || 0) <= 340 ? 2 : 3);
  expect(tileGeometry.imageHeight).toBeCloseTo(tileGeometry.imageWidth, 1);
  await page.reload();
  await expect(page.locator(".tile-shopping-items")).toBeVisible();
  await expect(page.getByRole("button", { name: "Listenansicht" })).toBeVisible();
  oatTile = page.locator(".product-tile").filter({ hasText: "Hafermilch" });
  await expect(oatTile).toBeVisible();
  await page.getByRole("button", { name: "Aktionen" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Kompaktansicht" }).click();
  await expect(page.locator(".compact-tiles")).toBeVisible();
  await expect(oatTile.getByText("2 l", { exact: true })).toBeVisible();
  const compactGeometry = await oatTile.evaluate((tile) => {
    const image = tile.querySelector(".product-tile-image")?.getBoundingClientRect();
    const title = tile.querySelector(".product-tile-info strong")?.getBoundingClientRect();
    if (!image || !title) throw new Error("Bild oder Produkttitel fehlt.");
    return {
      tileHeight: tile.getBoundingClientRect().height,
      titleTop: title.top - image.top,
      imageHeight: image.height,
    };
  });
  expect(compactGeometry.tileHeight).toBeLessThan(tileGeometry.tileHeight * 0.8);
  expect(compactGeometry.titleTop).toBeGreaterThan(compactGeometry.imageHeight / 2);
  expect(compactGeometry.titleTop).toBeLessThan(compactGeometry.imageHeight);
  await oatTile.getByRole("button", { name: "Hafermilch bearbeiten" }).click();
  await expect(page.getByRole("dialog").getByLabel("Name", { exact: true })).toHaveValue(
    "Hafermilch",
  );
  await page.getByRole("dialog").getByRole("button", { name: "Schließen" }).click();
  await page.reload();
  await expect(page.locator(".compact-tiles")).toBeVisible();
  await page.getByRole("button", { name: "Listenansicht" }).click();

  for (const product of [
    "Haferflocken",
    "Hafersahne",
    "Haferdrink",
    "Haferjoghurt",
    "Haferkekse",
    "Haferkleie",
  ]) {
    await page.getByLabel("Produkt", { exact: true }).fill(product);
    await page.getByRole("button", { name: "Zum Zettel hinzufügen" }).click();
    await expect(
      page.locator(".shopping-items .shopping-row").filter({ hasText: product }),
    ).toBeVisible();
    await expect(page.getByLabel("Produkt", { exact: true })).toHaveValue("");
  }
  await page.getByLabel("Produkt", { exact: true }).fill("Haf");
  const productOptions = page.getByRole("option");
  await expect(productOptions).toHaveCount(5);
  const visibleSuggestions = await productOptions.allTextContents();
  expect(visibleSuggestions.every((name) => name.startsWith("Hafer"))).toBe(true);
  await page.getByLabel("Produkt", { exact: true }).press("ArrowDown");
  const keyboardSelection = await productOptions.nth(1).textContent();
  await page.getByLabel("Produkt", { exact: true }).press("Enter");
  await expect(page.getByLabel("Produkt", { exact: true })).toHaveValue(keyboardSelection || "");

  await page.getByLabel("Produkt", { exact: true }).fill("Haferk");
  await expect(productOptions).toHaveCount(2);
  await page.getByRole("option", { name: "Haferkekse vervollständigen" }).click();
  await expect(page.getByLabel("Produkt", { exact: true })).toHaveValue("Haferkekse");
  await page.getByLabel("Produkt", { exact: true }).fill("Haf");
  await page.getByLabel("Produkt", { exact: true }).press("Escape");
  await expect(page.getByRole("listbox", { name: "Passende Produkte" })).toBeHidden();

  await page.getByLabel("Produkt", { exact: true }).fill("Schlagsahne");
  await page.getByRole("button", { name: "Zum Zettel hinzufügen" }).click();
  let creamRow = page.locator(".shopping-items .shopping-row").filter({ hasText: "Schlagsahne" });
  await expect(page.locator(".shopping-row .item-image")).toHaveCount(0);

  await creamRow.locator(".item-copy").click();
  let itemDialog = page.getByRole("dialog");
  await itemDialog.getByLabel("Immer merken").fill("Das ist meine Sorte");
  await itemDialog.getByLabel("Foto", { exact: true }).setInputFiles("public/favicon-32x32.png");
  await itemDialog.getByRole("button", { name: "Speichern" }).click();
  await expect(itemDialog).not.toBeVisible();
  await expect(page.locator(".shopping-row img")).toHaveCount(0);

  creamRow = page.locator(".shopping-items .shopping-row").filter({ hasText: "Schlagsahne" });
  await creamRow.locator(".item-copy").click();
  itemDialog = page.getByRole("dialog");
  await expect(itemDialog.locator(".item-detail-photo img")).toBeVisible();
  await itemDialog.getByRole("button", { name: "Bild fehlt / passt nicht" }).click();
  await expect(itemDialog.getByRole("button", { name: "Bildwunsch vorgemerkt" })).toBeDisabled();

  await expect(itemDialog.getByLabel("Immer merken")).toHaveValue("Das ist meine Sorte");
  await expect(itemDialog.getByLabel("Nur für diesen Einkauf")).toHaveValue("");
  await itemDialog.getByRole("button", { name: "Schließen" }).click();

  await page.getByRole("button", { name: "Bilderansicht" }).click();
  const creamTile = page.locator(".product-tile").filter({ hasText: "Schlagsahne" });
  await expect(creamTile.getByText("Das ist meine Sorte", { exact: true })).toBeVisible();
  await expect(creamTile.locator("img")).toHaveAttribute("src", /api\/images\//);
  const uploadedImagePath = await creamTile.locator("img").getAttribute("src");
  const uploadedImageResponse = await page.request.get(uploadedImagePath || "");
  expect(uploadedImageResponse.headers()["cache-control"]).toContain("private");
  expect(uploadedImageResponse.headers()["cache-control"]).toContain("immutable");
  const retainedProductImage = page
    .locator(".product-tile")
    .filter({ hasText: "Hafermilch" })
    .locator("img");
  await retainedProductImage.evaluate((image) => {
    image.dataset.retainedAcrossToggle = "true";
  });
  let stateRefreshesAfterToggle = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/state") {
      stateRefreshesAfterToggle += 1;
    }
  });
  await creamTile.locator(".product-tile-main").click();
  await expect(page.getByText("Bereits gekauft (1)", { exact: true })).toBeVisible();
  await expect(retainedProductImage).toHaveAttribute("data-retained-across-toggle", "true");
  await page.waitForTimeout(100);
  expect(stateRefreshesAfterToggle).toBe(0);
  await page.getByRole("button", { name: "Listenansicht" }).click();
  await page.getByText("Bereits gekauft (1)", { exact: true }).click();
  const completedCreamRow = page
    .locator(".completed-items .shopping-row")
    .filter({ hasText: "Schlagsahne" });
  await completedCreamRow.locator(".item-copy").click();
  itemDialog = page.getByRole("dialog");
  await expect(itemDialog.getByRole("button", { name: "Speichern" })).toHaveCount(0);
  await captureItemScroll(page);
  await itemDialog.getByRole("button", { name: "Erneut kaufen" }).click();
  creamRow = page.locator(".shopping-items .shopping-row").filter({ hasText: "Schlagsahne" });
  await expect(creamRow).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as Window & {
              lastItemScroll?: { name?: string };
            }
          ).lastItemScroll?.name,
      ),
    )
    .toBe("Schlagsahne");
  await expect(page.locator(".completed-items")).toHaveCount(0);
  await creamRow.getByRole("button", { name: "Als erledigt markieren" }).click();
  await expect(page.getByText("Bereits gekauft (1)", { exact: true })).toBeVisible();
  await page.getByLabel("Produkt", { exact: true }).fill("Schlagsahne");
  await page.getByRole("button", { name: "Zum Zettel hinzufügen" }).click();
  await expect(
    page.getByText("Erneut mit der neuen Menge auf den Zettel gesetzt.", { exact: true }),
  ).toBeVisible();
  creamRow = page.locator(".shopping-items .shopping-row").filter({ hasText: "Schlagsahne" });
  await creamRow.locator(".item-copy").click();
  itemDialog = page.getByRole("dialog");
  await expect(itemDialog.locator(".item-detail-photo img")).toBeVisible();
  await expect(itemDialog.getByLabel("Immer merken")).toHaveValue("Das ist meine Sorte");
  await expect(itemDialog.getByLabel("Nur für diesen Einkauf")).toHaveValue("");
  await itemDialog.getByRole("button", { name: "Schließen" }).click();

  await page.getByLabel("Produkt", { exact: true }).fill("HAFERMILCH");
  await page.getByLabel("Menge", { exact: true }).fill("1");
  await page.getByLabel("Einheit", { exact: true }).fill("Liter");
  await page.getByRole("button", { name: "Zum Zettel hinzufügen" }).click();
  await expect(page.getByText("3 l", { exact: true })).toBeVisible();
  await expect(page.getByText("Vorhandene Menge wurde erhöht.", { exact: true })).toBeVisible();

  const paperGeometry = await page.locator(".list-paper").evaluate((paper) => {
    const heading = paper.querySelector<HTMLElement>(".list-heading");
    const row = paper.querySelector<HTMLElement>(".shopping-row");
    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const rule =
      Number.parseFloat(getComputedStyle(paper).getPropertyValue("--paper-rule")) * rootFontSize;
    if (!heading || !row) {
      throw new Error("Papierkopf oder Einkaufszeile fehlt.");
    }
    const paperTop = paper.getBoundingClientRect().top;
    const headingBottom = heading.getBoundingClientRect().bottom;
    const rowRect = row.getBoundingClientRect();
    return {
      headingRules: (headingBottom - paperTop) / rule,
      rowOffsetRules: (rowRect.top - paperTop) / rule,
      rowRules: rowRect.height / rule,
    };
  });
  expect(paperGeometry.headingRules).toBeCloseTo(2, 2);
  expect(paperGeometry.rowOffsetRules).toBeCloseTo(2, 2);
  expect(paperGeometry.rowRules).toBeCloseTo(1, 2);
  const headingFits = await page.locator(".list-heading").evaluate((heading) => {
    const actions = heading.querySelector<HTMLElement>(".mobile-list-actions");
    const title = heading.querySelector<HTMLElement>(".list-title");
    const titleText = title?.querySelector<HTMLElement>("h1");
    if (!actions || !title || !titleText) {
      throw new Error("Zetteltitel oder Aktionen fehlen.");
    }
    const headingRect = heading.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    const titleRect = title.getBoundingClientRect();
    return {
      actionsInside: actionsRect.right <= headingRect.right + 1,
      noOverlap: titleRect.right <= actionsRect.left + 1,
      titleIsNotTruncated:
        getComputedStyle(titleText).textOverflow !== "ellipsis" &&
        getComputedStyle(titleText).whiteSpace !== "nowrap",
    };
  });
  expect(headingFits).toEqual({
    actionsInside: true,
    noOverlap: true,
    titleIsNotTruncated: true,
  });

  await page.route("**/api/ai/recipe-analysis", async (route) => {
    await route.fulfill({
      body: JSON.stringify({
        analysis: {
          ingredients: [
            {
              amount: "3",
              category: "staples",
              inPantry: false,
              name: "Olivenöl",
              note: "am besten Bio",
              unit: "EL",
            },
          ],
          title: "Zutaten",
        },
      }),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.getByRole("button", { name: "Aktionen" }).click();
  actionsDialog = page.getByRole("dialog");
  await actionsDialog.locator("[data-mobile-recipe-file]").setInputFiles({
    buffer: Buffer.from("browser-test"),
    mimeType: "image/jpeg",
    name: "rezept.jpg",
  });
  const recipeDialog = page.getByRole("dialog");
  await expect(recipeDialog.getByRole("heading", { name: "Zutaten" })).toBeVisible();
  const ingredient = recipeDialog.locator(".ingredient-preview");
  await expect(ingredient).toHaveCount(1);
  const ingredientGeometry = await ingredient.evaluate((preview) => {
    const selection = preview.querySelector<HTMLElement>(".ingredient-select");
    const productLabel = [...preview.querySelectorAll<HTMLElement>(":scope > label")].find(
      (label) => label !== selection && label.textContent?.trim().startsWith("Produkt"),
    );
    if (!selection || !productLabel) {
      throw new Error("Rezeptauswahl oder Produktfeld fehlt.");
    }
    return {
      productTop: productLabel.getBoundingClientRect().top,
      selectionBottom: selection.getBoundingClientRect().bottom,
    };
  });
  expect(ingredientGeometry.selectionBottom).toBeLessThan(ingredientGeometry.productTop);
  await expect(recipeDialog.getByLabel("Nur für diesen Einkauf")).toHaveValue("am besten Bio");
  await recipeDialog.getByRole("button", { name: "Auswahl hinzufügen" }).click();
  let oilRow = page.locator(".shopping-items .shopping-row").filter({ hasText: "Olivenöl" });
  await expect(oilRow.getByText("Diesmal: am besten Bio", { exact: true })).toBeVisible();
  await oilRow.getByRole("button", { name: "Als erledigt markieren" }).click();
  await expect(
    page.locator(".completed-items .shopping-row").filter({ hasText: "Olivenöl" }),
  ).toHaveCount(1);
  await page.getByLabel("Produkt", { exact: true }).fill("Olivenöl");
  await page.getByRole("button", { name: "Zum Zettel hinzufügen" }).click();
  oilRow = page.locator(".shopping-items .shopping-row").filter({ hasText: "Olivenöl" });
  await expect(oilRow).toBeVisible();
  await expect(oilRow.getByText("Diesmal: am besten Bio", { exact: true })).toHaveCount(0);
  await oilRow.locator(".item-copy").click();
  itemDialog = page.getByRole("dialog");
  await expect(itemDialog.getByLabel("Nur für diesen Einkauf")).toHaveValue("");
  await itemDialog.getByRole("button", { name: "Schließen" }).click();

  let recurringItems: unknown = null;
  await page.route("**/api/lists/*/recurring-items", async (route) => {
    if (route.request().method() === "POST") {
      recurringItems = route.request().postDataJSON();
      await route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json" });
      return;
    }
    await route.fulfill({
      body: JSON.stringify({
        suggestions: [
          {
            category: "drinks",
            dueAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString(),
            itemId: "hafermilch-history",
            lastPurchasedAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1_000).toISOString(),
            name: "Hafermilch",
            persistentNote: null,
            quantities: [{ amount: "2", id: "quantity", unit: "l" }],
          },
        ],
      }),
      contentType: "application/json",
    });
  });
  await page.getByRole("button", { name: "Aktionen" }).click();
  actionsDialog = page.getByRole("dialog");
  await actionsDialog.getByRole("button", { name: /Wieder kaufen/ }).click();
  const recurringDialog = page.getByRole("dialog");
  await expect(recurringDialog.getByRole("heading", { name: "Was ist dran?" })).toBeVisible();
  await expect(recurringDialog.getByText("morgen fällig", { exact: true })).toBeVisible();
  await recurringDialog.getByLabel("Menge").first().fill("3");
  await recurringDialog.getByRole("button", { name: "Auswahl hinzufügen" }).click();
  await expect(page.getByText("1 Produkt hinzugefügt.", { exact: true })).toBeVisible();
  expect(recurringItems).toEqual({
    items: [
      {
        itemId: "hafermilch-history",
        name: "Hafermilch",
        quantities: [{ amount: "3", unit: "l" }],
      },
    ],
  });

  await page
    .locator(".shopping-row")
    .filter({ hasText: "Hafermilch" })
    .getByRole("button", { name: "Als erledigt markieren" })
    .click();
  await expect(page.getByText("Bereits gekauft (1)", { exact: true })).toBeVisible();
});

async function interruptibleConnection(origin: string) {
  let connected = true;
  let completionResponses = 0;
  const proxy = createServer((incoming, outgoing) => {
    if (!connected || !incoming.url) {
      outgoing.destroy();
      return;
    }
    const url = new URL(incoming.url, origin);
    const upstream = request(
      url,
      {
        method: incoming.method,
        headers: {
          ...incoming.headers,
          host: url.host,
          ...(incoming.headers.origin ? { origin } : {}),
        },
      },
      (response) => {
        if (
          incoming.method === "PUT" &&
          url.pathname.endsWith("/completed") &&
          response.statusCode === 200
        ) {
          completionResponses += 1;
          if (completionResponses === 1) {
            response.resume();
            // The upstream write succeeded but the browser gets no confirmation.
            outgoing.writeHead(503).end();
            return;
          }
        }
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    outgoing.on("close", () => upstream.destroy());
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/`,
    disconnect() {
      connected = false;
      proxy.closeAllConnections();
    },
    reconnect() {
      connected = true;
    },
    completionResponses: () => completionResponses,
    close: () =>
      new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
      }),
  };
}

async function register(
  page: import("@playwright/test").Page,
  name: string,
  email: string,
  url = "/",
) {
  const addressSuffix =
    [...email].reduce((total, character) => total + character.charCodeAt(0), 0) % 250;
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": `198.51.100.${addressSuffix + 1}` });
  await page.goto(url);
  await page.getByRole("button", { name: "Neu hier" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("E-Mail", { exact: true }).fill(email);
  await page.getByLabel("Passwort", { exact: true }).fill("Ein langes Browser-Testpasswort");
  await page.getByRole("button", { name: "Loslegen" }).click();
  await expect(page.getByRole("heading", { name: "Dein erster Zettel" })).toBeVisible();
}

async function captureItemScroll(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(() => {
    const captureWindow = window as Window & {
      lastItemScroll?: {
        behavior?: ScrollBehavior;
        block?: ScrollLogicalPosition;
        inline?: ScrollLogicalPosition;
        name?: string;
      };
    };
    Element.prototype.scrollIntoView = function (options?: boolean | ScrollIntoViewOptions) {
      const scrollOptions = typeof options === "object" ? options : {};
      captureWindow.lastItemScroll = {
        behavior: scrollOptions.behavior,
        block: scrollOptions.block,
        inline: scrollOptions.inline,
        name: this.querySelector("strong")?.textContent || undefined,
      };
    };
  });
}
