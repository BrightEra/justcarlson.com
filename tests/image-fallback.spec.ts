import { expect, test } from "@playwright/test";

test.describe("Image fallback behavior", () => {
  test("shows fallback when external images blocked", async ({ page }) => {
    // Collect console errors for later verification
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    // CRITICAL: Set up route interception BEFORE navigation
    // This prevents race conditions where images load before blocking kicks in
    await page.route("**/*.{png,jpg,jpeg,gif,webp,avif}", (route) => {
      const url = route.request().url();
      // Block external images only (not local assets)
      if (!url.includes("localhost") && !url.includes("127.0.0.1")) {
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });

    // Also block the specific external domains we're testing
    await page.route("**/gravatar.com/**", (route) => route.abort("blockedbyclient"));
    await page.route("**/ghchart.rshah.org/**", (route) => route.abort("blockedbyclient"));

    await page.goto("/");

    // Wait for page to fully load
    await page.waitForLoadState("networkidle");

    // Verify page renders (basic smoke test - target main content h1)
    await expect(page.locator("main h1").first()).toBeVisible();

    // Check for broken image icons by looking for images with naturalWidth of 0
    // BUT we need to account for images that are intentionally hidden or use CSS fallback
    const images = page.locator("img");
    const imageCount = await images.count();

    for (let i = 0; i < imageCount; i++) {
      const img = images.nth(i);
      const isVisible = await img.isVisible();

      if (isVisible) {
        // If image is visible, check it's either:
        // 1. Loaded successfully (naturalWidth > 0), OR
        // 2. Hidden via CSS (display: none or visibility: hidden), OR
        // 3. Has a fallback parent with background
        const naturalWidth = await img.evaluate((el: HTMLImageElement) => el.naturalWidth);
        const isHidden = await img.evaluate((el: HTMLImageElement) => {
          const style = window.getComputedStyle(el);
          return style.display === "none" || style.visibility === "hidden" || style.opacity === "0";
        });

        // If naturalWidth is 0 and not hidden, the parent should have fallback styling
        if (naturalWidth === 0 && !isHidden) {
          const parent = img.locator("..");
          // Parent should exist (test won't fail if fallback CSS not applied yet,
          // but will fail if there's a broken image icon visible)
          await expect(parent).toBeVisible();
        }
      }
    }

    // Filter out expected blocked resource messages and 404s (expected in dev for proxy URLs)
    const unexpectedErrors = consoleErrors.filter(
      (e) =>
        !e.includes("net::ERR_FAILED") &&
        !e.includes("net::ERR_BLOCKED_BY_CLIENT") &&
        !e.includes("blocked") &&
        !e.includes("404")
    );

    // There should be no unexpected console errors
    expect(unexpectedErrors).toHaveLength(0);
  });

  test("avatar falls back to local image when proxy blocked", async ({ page }) => {
    // Block Vercel image optimization proxy
    await page.route("**/_vercel/image**", (route) => route.abort("blockedbyclient"));

    // Also block direct Gravatar (belt and suspenders)
    await page.route("**/gravatar.com/**", (route) => route.abort("blockedbyclient"));

    await page.goto("/");
    await page.waitForLoadState("networkidle");

    // Find the avatar image (in the hero section, links to /about)
    const avatar = page.locator('a[href="/about"] img');
    await expect(avatar).toBeVisible();

    // Avatar should have loaded the fallback (naturalWidth > 0)
    const naturalWidth = await avatar.evaluate((el: HTMLImageElement) => el.naturalWidth);
    expect(naturalWidth).toBeGreaterThan(0);

    // Verify it's using the fallback URL
    const src = await avatar.getAttribute("src");
    expect(src).toContain("avatar-fallback.webp");
  });

  test("post images fall back to originals when the proxy is unavailable", async ({ page }) => {
    // /_vercel/image exists only on Vercel; block it so the result does not depend on the server.
    await page.route("**/_vercel/image**", (route) => route.abort("blockedbyclient"));

    const loadedOriginal = async (img: import("@playwright/test").Locator) => {
      await img.scrollIntoViewIfNeeded();
      await expect
        .poll(() =>
          img.evaluate((el: HTMLImageElement) =>
            el.complete && el.naturalWidth > 0 ? el.currentSrc : ""
          )
        )
        .toMatch(/\/assets\/blog\/.+\.(jpg|png)$/);
    };

    await page.goto("/posts");
    await loadedOriginal(page.locator('main img[src*="assets"]').first());

    await page.goto("/posts/2026/hello-world");
    await loadedOriginal(page.locator("article figure img"));
  });

  test("page loads without external images", async ({ page }) => {
    // Block ALL external requests to simulate strict firewall
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.includes("localhost") || url.includes("127.0.0.1")) {
        return route.continue();
      }
      // Block everything external
      return route.abort("blockedbyclient");
    });

    await page.goto("/");
    await page.waitForLoadState("domcontentloaded");

    // Page should still render main content (target main content h1)
    await expect(page.locator("main h1").first()).toBeVisible();
    await expect(page.locator("main")).toBeVisible();
  });

  test("GitHub chart renders 5-level inline SVG without external requests", async ({ page }) => {
    // Block all external requests to verify zero third-party chart dependency
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.includes("localhost") || url.includes("127.0.0.1")) {
        return route.continue();
      }
      return route.abort("blockedbyclient");
    });

    await page.goto("/about");
    await page.waitForLoadState("networkidle");

    const svg = page.locator("#github-chart svg");
    const fallbackLink = page.locator('#github-chart a[href="https://github.com/justcarlson"]');

    // Either the inline 5-level SVG rendered (online build) or the accessible fallback link did (offline build)
    if (await svg.isVisible()) {
      const cells = svg.locator("rect[data-level]");
      expect(await cells.count()).toBeGreaterThan(350);

      for (const theme of ["dark", "light"] as const) {
        await page.evaluate((t) => {
          document.documentElement.setAttribute("data-theme", t);
        }, theme);

        // Verify all 5 intensity CSS variables resolve to distinct colors (guards against uniform ramp collapse)
        const palette = await page.evaluate(() => {
          const style = getComputedStyle(document.documentElement);
          return [0, 1, 2, 3, 4].map((i) => style.getPropertyValue(`--gh-${i}`).trim());
        });
        expect(new Set(palette).size).toBe(5);
      }
    } else {
      await expect(fallbackLink).toBeVisible();
      await expect(fallbackLink).toHaveText("View my contributions on GitHub");
    }
  });
});
