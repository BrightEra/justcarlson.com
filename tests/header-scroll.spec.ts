import { expect, type Page, test } from "@playwright/test";

const POST_PATH = "/posts/2026/claude-code-helped-me-resurrect-a-five-year-old-codebase";
const TARGET_HEADING_ID = "why-i-didnt-just-fix-it-myself";

async function waitForScrollIdle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let lastY = window.scrollY;
        let stableFrames = 0;
        const tick = () => {
          if (Math.abs(window.scrollY - lastY) < 0.5) {
            stableFrames += 1;
          } else {
            lastY = window.scrollY;
            stableFrames = 0;
          }
          if (stableFrames >= 4) {
            resolve();
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })
  );
}

async function measureFragmentPosition(page: Page, id: string) {
  return page.evaluate((headingId) => {
    const header = document.querySelector("header");
    const heading = document.getElementById(headingId);
    if (!header || !heading) {
      throw new Error(`Missing header or heading #${headingId}`);
    }
    const headerRect = header.getBoundingClientRect();
    const headingRect = heading.getBoundingClientRect();
    return {
      scrollY: window.scrollY,
      maxScrollY: document.documentElement.scrollHeight - window.innerHeight,
      headerTop: headerRect.top,
      headerBottom: headerRect.bottom,
      headingTop: headingRect.top,
    };
  }, id);
}

function assertClearedHeader(metrics: Awaited<ReturnType<typeof measureFragmentPosition>>) {
  // Confirm the viewport actually scrolled and the sticky header stayed pinned at the top.
  expect(metrics.scrollY).toBeGreaterThan(0);
  expect(metrics.headerTop).toBeGreaterThanOrEqual(-1);
  expect(metrics.headerTop).toBeLessThanOrEqual(1);
  // Confirm the heading landed below the sticky header without leaving an excessive gap.
  expect(metrics.headingTop).toBeGreaterThanOrEqual(metrics.headerBottom);
  expect(metrics.headingTop).toBeLessThan(metrics.headerBottom + 64);
}

// Guard for PR #10/#13: fragment links must clear the sticky header at mobile and desktop widths.
for (const viewport of [
  { name: "mobile", width: 375, height: 1920 },
  { name: "desktop", width: 1280, height: 1920 },
]) {
  test(`fragment scrolling clears sticky header at ${viewport.name} (${viewport.width}px)`, async ({
    page,
  }) => {
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.includes("localhost") || url.includes("127.0.0.1")) {
        return route.continue();
      }
      return route.abort("blockedbyclient");
    });

    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(`${POST_PATH}#${TARGET_HEADING_ID}`);
    await page.waitForLoadState("load");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await waitForScrollIdle(page);

    const direct = await measureFragmentPosition(page, TARGET_HEADING_ID);
    expect(direct.scrollY).toBeLessThan(direct.maxScrollY);
    assertClearedHeader(direct);

    // Re-trigger via the generated heading permalink after scrolling back to the top.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const heading = page.locator(`#${TARGET_HEADING_ID}`);
    await heading.hover();
    await heading.locator("a.heading-link").click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await waitForScrollIdle(page);

    const clicked = await measureFragmentPosition(page, TARGET_HEADING_ID);
    expect(clicked.scrollY).toBeLessThan(clicked.maxScrollY);
    assertClearedHeader(clicked);
  });
}
