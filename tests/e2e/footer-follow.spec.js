// Footer "Follow us" block: the five official accounts on every standard public
// page, and not on the payment or admin pages. Social sites are never contacted.
"use strict";

const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");
const { start } = require("./static-server");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SITE_PORT = 5291;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const SHOTS = process.env.E2E_SCREENSHOT_DIR || "";

const PAGES = fs.readdirSync(REPO_ROOT).filter((f) => f.endsWith(".html") && f !== "pay.html").map((f) => f.replace(".html", ""));
const ACCOUNTS = [
  ["Geezword on TikTok (opens in a new tab)", "https://www.tiktok.com/@geezword"],
  ["Geezword on Facebook (opens in a new tab)", "https://www.facebook.com/geezword"],
  ["Geezword on Instagram (opens in a new tab)", "https://www.instagram.com/geezwordofficial/"],
  ["Geezword on YouTube (opens in a new tab)", "https://www.youtube.com/@geezword"],
  ["Geezword on LinkedIn (opens in a new tab)", "https://www.linkedin.com/company/geezword"],
];

let server;
test.beforeAll(async () => { server = await start(SITE_PORT); });
test.afterAll(async () => { await new Promise((r) => server.close(r)); });

for (const name of PAGES) {
  test(`/${name}: Follow us shows the five accounts, at phone, tablet and desktop widths`, async ({ page }) => {
    await page.route(/googlesyndication|doubleclick|googletagmanager|google-analytics|firestore\.googleapis\.com|list-manage\.com/, (r) => r.abort());
    await page.goto(`${BASE}/${name === "index" ? "" : name}`);
    const block = page.locator("footer .footer-follow");
    await expect(block.getByRole("heading", { name: "Follow us" })).toHaveCount(1);
    await expect(block.getByRole("link")).toHaveCount(ACCOUNTS.length);
    for (const [label, href] of ACCOUNTS) {
      const a = block.getByRole("link", { name: label, exact: true });
      await expect(a).toHaveAttribute("href", href);
      await expect(a).toHaveAttribute("target", "_blank");
      await expect(a).toHaveAttribute("rel", /noopener/);
    }
    for (const width of [320, 390, 768, 820, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const boxes = await block.getByRole("link").evaluateAll((as) => as.map((a) => {
        const r = a.getBoundingClientRect(), s = a.querySelector("svg").getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, w: r.width, h: r.height, icon: s.width };
      }));
      for (const b of boxes) {
        expect(b.w).toBeGreaterThanOrEqual(44);
        expect(b.h).toBeGreaterThanOrEqual(44);
        expect(b.icon).toBe(20);
        expect(b.left).toBeGreaterThanOrEqual(0);
        expect(b.right).toBeLessThanOrEqual(width);
      }
      expect(new Set(boxes.map((b) => Math.round(b.top))).size, `one row at ${width}px`).toBe(1);
      if (SHOTS && [390, 820, 1280].includes(width)) await page.locator("footer").screenshot({ path: path.join(SHOTS, `footer-${name}-${width}.png`) });
    }
  });
}

test("payment and admin pages have no Follow us block", async () => {
  for (const file of ["pay.html", "admin/community.html"]) {
    expect(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")).not.toContain("footer-follow");
  }
});
