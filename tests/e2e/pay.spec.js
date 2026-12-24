// Tests for the Zelle page for book buyers (distributors, sellers, events) /pay (pay.html, served by cleanUrls).
// Information only: no forms, no payment integration, no phone-call links, no ads.
"use strict";

const { test, expect } = require("@playwright/test");
const path = require("path");
const fs = require("fs");
const { start } = require("./static-server");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SITE_PORT = 5288;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const SHOTS = process.env.E2E_SCREENSHOT_DIR || "";

const DIGITS = "7138744653";
const SHOWN = "713-874-4653";
const RECIPIENT = "YEMANE RUSSOM"; // name Zelle shows for the enrolled number (verified by a test payment, Dec 2026)
const BOOKS = [["Tigrinya for Beginners", "$35"], ["Tigrinya Letter Tracing", "$30"], ["Both books one copy of each", "$65"]];
const BOOKS_TI = ["ትግርኛ ንጀመርቲ", "ኣጸሓሕፋ ፊደላት ትግርኛ", "ክልቲኦም መጻሕፍቲ ካብ ነፍሲ ወከፍ ሓደ"];
const STEPS = [
  ["Choose your books.", "መጻሕፍትኹም ምረጹ።"],
  ["Open Zelle in your bank app.", "ኣብ ናይ ባንክኹም ኣፕ Zelle ክፈቱ።"],
  ["Send to the number above.", "ናብቲ ኣብ ላዕሊ ዘሎ ቁጽሪ ስደዱ።"],
  ["Enter the total amount.", "ጠቕላላ መጠን ገንዘብ ኣእትዉ።"],
  ["Check that the name reads YEMANE RUSSOM.", "እቲ ስም YEMANE RUSSOM ምዃኑ ኣረጋግጹ።"],
  ["In the memo, write your full name.", "ኣብ memo ምሉእ ስምኩም ጽሓፉ።"],
  ["Buying in person? Show the seller your Zelle confirmation.", "ብኣካል ትገዝኡ እንተ ዄንኩም፡ ናይ Zelle መረጋገጺኹም ንሸያጢ ኣርእዩ።"],
];
const INTRO = ["Bought Geezword books from a distributor, a seller or at an event? Pay Geezword directly here.",
  "መጻሕፍቲ ጌዝዎርድ ካብ ኣከፋፋሊ፡ ካብ ሸያጢ ወይ ኣብ ፍጻመ ገዚእኩም ዶ? ኣብዚ ብቐጥታ ንጌዝዎርድ ክፈሉ።"];
const NOTICE_EN = "This page does not process or confirm payments. Your payment is checked by the seller, not by this website.";
const SAFETY_EN = "You pay in your own bank's app. We never ask for your bank login, card number, or one-time codes.";
const visible = (page, sel) => page.locator(sel).evaluateAll((els) => els.filter((e) => e.offsetParent !== null || getComputedStyle(e).position === "fixed").map((e) => e.innerText.replace(/\s+/g, " ").trim()));
const PHONES = [[320, 568], [375, 667], [390, 844], [430, 932]];
const EXTERNAL = /googlesyndication|doubleclick|googletagmanager|google-analytics|firestore\.googleapis\.com|list-manage/;

let server;
test.beforeAll(async () => { server = await start(SITE_PORT); });
test.afterAll(async () => { await new Promise((r) => server.close(r)); });

const blocked = [];
test.beforeEach(async ({ context }) => {
  await context.route(EXTERNAL, (route) => { blocked.push(route.request().url()); return route.abort(); });
});

// WCAG contrast ratio from two computed rgb()/rgba() colours (alpha ignored: all are opaque here).
function contrast(fg, bg) {
  const lum = (c) => {
    const [r, g, b] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => {
      v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

test("/pay serves the page, out of search results, with no ads, forms or call links", async ({ page }) => {
  const res = await page.goto(`${BASE}/pay`);
  expect(res.status()).toBe(200);
  await expect(page).toHaveTitle(/Pay with Zelle/);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expect(page.locator('meta[name="format-detection"]')).toHaveAttribute("content", "telephone=no");
  expect(await page.locator('a[href^="tel:"], a[href^="sms:"]').count()).toBe(0);
  expect(await page.locator("form, input, select, textarea").count()).toBe(0);
  expect(await page.locator('script[src*="googlesyndication"], ins.adsbygoogle, iframe').count()).toBe(0);
  expect(await page.locator(".nav-links, #searchInput").count()).toBe(0); // no site menu or search
  expect(blocked).toEqual([]);
});

test("/pay is not linked from the site menu or any other page", async () => {
  const pages = fs.readdirSync(REPO_ROOT).filter((f) => f.endsWith(".html") && f !== "pay.html");
  for (const f of pages) {
    const html = fs.readFileSync(path.join(REPO_ROOT, f), "utf8");
    expect(html, f).not.toMatch(/href="\/?pay(\.html)?["#?]/);
  }
  expect(fs.readFileSync(path.join(REPO_ROOT, "robots.txt"), "utf8")).not.toMatch(/pay/);
});

test("shows the verified Zelle details, books, prices, steps and notice in English", async ({ page }) => {
  await page.goto(`${BASE}/pay`);
  expect(await page.locator("html").getAttribute("data-lang")).toBe("en");
  expect(await page.locator("h1").innerText()).toBe("Geezword Books — Pay with Zelle");
  expect(await page.locator(".pay-intro").innerText()).toBe(INTRO[0]);
  await expect(page.locator("#zelle-number")).toHaveText(SHOWN);
  await expect(page.locator("#zelle-recipient")).toHaveText(RECIPIENT);
  expect(await page.locator("#copy-zelle").getAttribute("data-copy")).toBe(DIGITS);
  expect((await page.locator("#zelle-number").textContent()).replace(/\D/g, "")).toBe(DIGITS);
  const rows = await page.locator(".pay-books li").evaluateAll((lis) => lis.map((li) => [
    li.querySelector(".pay-book").innerText.replace(/\s+/g, " ").trim(), li.querySelector(".pay-price").textContent.trim()]));
  expect(rows).toEqual(BOOKS);
  expect(await visible(page, ".pay-steps li")).toEqual(STEPS.map((x) => x[0]));
  // No Ge'ez text shows in English mode.
  expect(await page.locator("main").innerText()).not.toMatch(/[\u1200-\u137F]/);
  await expect(page.locator("main")).not.toContainText(/attendant|book table|book-table|collecting|wait/i);
  expect(await page.locator(".pay-notice").innerText()).toBe(NOTICE_EN);
  expect(await page.locator(".pay-safety").innerText()).toBe(SAFETY_EN);
  expect(await page.locator(".pay-thanks").innerText()).toBe("Thank you for supporting our language!");
  // The old recipient "geezword" is gone; Geezword branding stays.
  expect(await page.locator("main").innerText()).not.toMatch(/\bgeezword\b/);
  expect(await page.locator("h1").innerText()).toContain("Geezword");
});

test("every English text has a Tigrinya twin, and Tigrinya mode shows only Tigrinya", async ({ page }) => {
  await page.goto(`${BASE}/pay`);
  // Each .t-en has a .t-ti right after it, in the same parent.
  const pairs = await page.locator("main .t-en").evaluateAll((els) => els.map((e) => {
    const n = e.nextElementSibling; return !!n && n.classList.contains("t-ti") && n.getAttribute("lang") === "ti" && n.textContent.trim().length > 0;
  }));
  expect(pairs.length).toBe(1 + 1 + 4 + 4 + 8 + 1 + 1 + 1);
  expect(pairs.every(Boolean)).toBe(true);
  await page.getByRole("button", { name: "ትግርኛ" }).click();
  expect(await page.locator("html").getAttribute("data-lang")).toBe("ti");
  expect(await page.locator("html").getAttribute("lang")).toBe("ti");
  expect(await page.locator("h1").innerText()).toBe("መጻሕፍቲ ጌዝዎርድ — ብZelle ክፈሉ");
  expect(await page.locator(".pay-intro").innerText()).toBe(INTRO[1]);
  expect(await visible(page, ".pay-steps li")).toEqual(STEPS.map((x) => x[1]));
  const books = await page.locator(".pay-book").evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, " ").trim()));
  expect(books).toEqual(BOOKS_TI);
  // Verified details and prices are identical in both languages.
  await expect(page.locator("#zelle-number")).toHaveText(SHOWN);
  await expect(page.locator("#zelle-recipient")).toHaveText(RECIPIENT);
  expect(await page.locator(".pay-price").allTextContents()).toEqual(["$35", "$30", "$65"]);
  // No English sentences visible (Zelle, memo, login and the recipient name are kept as written in the app).
  const leftover = (await page.locator("main").innerText()).replace(/Zelle|memo|login|YEMANE RUSSOM|\$\d+|[\d-]+/g, "");
  expect(leftover).not.toMatch(/[A-Za-z]{3,}/);
  // Ge'ez text: 18px or more, no letter-spacing, Ge'ez-capable font.
  const ti = await page.locator('main .t-ti, .pay-lang-btn[lang="ti"]').evaluateAll((els) => els.map((e) => [parseFloat(getComputedStyle(e).fontSize), getComputedStyle(e).letterSpacing, getComputedStyle(e).fontFamily]));
  ti.forEach(([size, ls, ff]) => { expect(size).toBeGreaterThanOrEqual(18); expect(ls).toBe("normal"); expect(ff).toMatch(/Noto Serif Ethiopic/); });
  // Back to English.
  await page.getByRole("button", { name: "English" }).click();
  expect(await page.locator("h1").innerText()).toBe("Geezword Books — Pay with Zelle");
});

test("language choice: link, remembered choice, phone language, default English", async ({ browser }) => {
  let ctx = await browser.newContext();
  let page = await ctx.newPage();
  await page.goto(`${BASE}/pay`);
  expect(await page.locator("html").getAttribute("data-lang")).toBe("en");
  await expect(page.locator('.pay-lang-btn[data-lang="en"]')).toHaveAttribute("aria-pressed", "true");
  await page.locator('.pay-lang-btn[data-lang="ti"]').click();
  await expect(page.locator('.pay-lang-btn[data-lang="ti"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.pay-lang-btn[data-lang="en"]')).toHaveAttribute("aria-pressed", "false");
  await page.reload();
  expect(await page.locator("html").getAttribute("data-lang")).toBe("ti"); // remembered
  await page.goto(`${BASE}/pay?lang=en`);
  expect(await page.locator("html").getAttribute("data-lang")).toBe("en"); // link wins
  await ctx.close();
  ctx = await browser.newContext({ locale: "ti-ER" });
  page = await ctx.newPage();
  await page.goto(`${BASE}/pay`);
  expect(await page.locator("html").getAttribute("data-lang")).toBe("ti"); // phone set to Tigrinya
  await ctx.close();
  ctx = await browser.newContext();
  page = await ctx.newPage();
  await page.goto(`${BASE}/pay?lang=ti`);
  expect(await page.locator("html").getAttribute("data-lang")).toBe("ti");
  await ctx.close();
});

test("book prices on /books are unchanged", async () => {
  const books = fs.readFileSync(path.join(REPO_ROOT, "books.html"), "utf8");
  const prices = [...books.matchAll(/class="price-now">([^<]+)</g)].map((m) => m[1]);
  expect(prices).toEqual(["$35.00", "$30.00"]);
});

test("Copy Zelle Number copies the digits only and says so", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  await page.goto(`${BASE}/pay`);
  await page.locator("#copy-zelle").click();
  await expect(page.locator("#copy-zelle")).toHaveText("Copied ✓", { useInnerText: true });
  await expect(page.locator("#copy-status")).toHaveText(`Zelle number copied: ${DIGITS}`);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(DIGITS);
  await expect(page.locator("#copy-zelle")).toHaveText("Copy Zelle Number", { timeout: 5000, useInnerText: true });
});

test("copy messages are in Tigrinya in Tigrinya mode", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  await page.goto(`${BASE}/pay?lang=ti`);
  await expect(page.getByRole("button", { name: "ቁጽሪ Zelle ቅዳሕ" })).toBeVisible();
  await page.locator("#copy-zelle").click();
  await expect(page.locator("#copy-zelle")).toHaveText("ተቐዲሑ ✓", { useInnerText: true });
  await expect(page.locator("#copy-status")).toHaveText(`ቁጽሪ Zelle ተቐዲሑ፦ ${DIGITS}`);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(DIGITS);
  await expect(page.locator("#copy-zelle")).toHaveText("ቁጽሪ Zelle ቅዳሕ", { timeout: 5000, useInnerText: true });
});

test("copy works by keyboard too", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  await page.goto(`${BASE}/pay`);
  await page.keyboard.press("Tab"); // logo
  await expect(page.locator(".nav-logo")).toBeFocused();
  await page.keyboard.press("Tab"); // English
  await page.keyboard.press("Tab"); // ትግርኛ
  await page.keyboard.press("Tab");
  await expect(page.locator("#copy-zelle")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#copy-status")).toContainText(DIGITS);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(DIGITS);
});

test("if the phone blocks copying, the number is selected with a hint", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("blocked")) } });
    document.execCommand = () => false;
  });
  await page.goto(`${BASE}/pay`);
  await page.locator("#copy-zelle").click();
  await expect(page.locator("#copy-status")).toContainText("Press and hold the number");
  expect(await page.evaluate(() => String(window.getSelection()))).toBe(SHOWN);
  await expect(page.locator("#copy-zelle")).toHaveText("Copy Zelle Number", { useInnerText: true });
});

test("if the phone blocks copying, the hint is in Tigrinya in Tigrinya mode", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("blocked")) } });
    document.execCommand = () => false;
  });
  await page.goto(`${BASE}/pay?lang=ti`);
  await page.locator("#copy-zelle").click();
  await expect(page.locator("#copy-status")).toHaveText("ብኣውቶማቲክ ክቕዳሕ ኣይከኣለን። ንምቕዳሕ ነቲ ቁጽሪ ጠውቕ ኣቢልኩም ሓዝዎ።");
  expect(await page.evaluate(() => String(window.getSelection()))).toBe(SHOWN);
});

for (const lang of ["en", "ti"]) for (const [w, h] of PHONES) {
  test(`phone ${w}x${h} ${lang}: fits, large prices, copy button on the first screen`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/pay?lang=${lang}`);
    await page.evaluate(() => document.fonts.ready);
    const r = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const num = document.querySelector("#zelle-number");
      return {
        hscroll: document.documentElement.scrollWidth > innerWidth,
        btn: box("#copy-zelle"), card: box(".pay-zelle"), vh: innerHeight,
        numOneLine: num.getBoundingClientRect().height < parseFloat(getComputedStyle(num).fontSize) * 1.8,
        numSize: parseFloat(getComputedStyle(num).fontSize),
        prices: [...document.querySelectorAll(".pay-price")].map((p) => parseFloat(getComputedStyle(p).fontSize)),
        langBtns: [...document.querySelectorAll(".pay-lang-btn")].map((b) => b.getBoundingClientRect()),
        body: Math.min(...[...document.querySelectorAll(".pay-steps li, .pay-book")].map((e) => parseFloat(getComputedStyle(e).fontSize))),
      };
    });
    expect(r.hscroll).toBe(false);
    expect(r.numOneLine).toBe(true);
    expect(r.numSize).toBeGreaterThanOrEqual(32);
    r.prices.forEach((p) => expect(p).toBeGreaterThanOrEqual(32));
    expect(r.body).toBeGreaterThanOrEqual(18);
    expect(r.btn.height).toBeGreaterThanOrEqual(48);
    expect(r.btn.width).toBeGreaterThanOrEqual(w - 80);
    expect(r.btn.bottom).toBeLessThanOrEqual(r.vh);
    expect(r.card.right).toBeLessThanOrEqual(w);
    r.langBtns.forEach((b) => { expect(b.height).toBeGreaterThanOrEqual(44); expect(b.right).toBeLessThanOrEqual(w); expect(b.top).toBeLessThan(80); });
    // Each price sits on the same line as its book title.
    const rows = await page.locator(".pay-books li").evaluateAll((lis) => lis.map((li) => {
      const t = li.querySelector(".pay-book").getBoundingClientRect(), p = li.querySelector(".pay-price").getBoundingClientRect();
      return p.top < t.bottom && p.left > t.left;
    }));
    expect(rows).toEqual([true, true, true]);
    // No automatic hyphenation at normal text size.
    expect(await page.locator(".pay-main").evaluate((m) => getComputedStyle(m).hyphens)).not.toBe("auto");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pay-${lang}-${w}.png`), fullPage: true });
    // Whole-button tap copies on a touch screen, and the button keeps its gold afterwards (no sticky hover).
    const gold = await page.locator("#copy-zelle").evaluate((b) => getComputedStyle(b).backgroundColor);
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
    await page.locator("#copy-zelle").tap();
    await expect(page.locator("#copy-status")).toContainText(DIGITS);
    expect(gold).toBe("rgb(212, 160, 39)");
    // The pale hover colour is only for devices with a mouse, so it can't stick after a tap on a phone.
    // (Headless Chromium reports hover even when emulating a phone, so check the rule, not the pointer.)
    const hoverRules = await page.evaluate(() => [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch (e) { return []; } })
      .flatMap((r) => r.cssRules ? [...r.cssRules].map((c) => [r.conditionText || "", c.selectorText]) : [["", r.selectorText]])
      .filter(([, sel]) => sel && /\.pay-copy:(hover|active)/.test(sel)));
    expect(hoverRules).toEqual([["(hover: hover)", ".pay-copy:hover"]]);
    if (!(await page.evaluate(() => matchMedia("(hover: hover)").matches))) {
      expect(await page.locator("#copy-zelle").evaluate((b) => getComputedStyle(b).backgroundColor)).toBe(gold);
    }
    expect(await page.evaluate(() => String(window.getSelection()))).toBe("");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `pay-${lang}-${w}-copied.png`) });
    await ctx.close();
  });
}

for (const lang of ["en", "ti"]) test(`accessibility ${lang}: headings, names, contrast, focus ring, 200% text`, async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 320, height: 568 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/pay?lang=${lang}`);
  expect(await page.locator("html").getAttribute("lang")).toBe(lang);
  expect(await page.locator("h1").count()).toBe(1);
  const levels = await page.locator("h1, h2, h3").evaluateAll((hs) => hs.map((x) => Number(x.tagName[1])));
  levels.forEach((l, i) => i && expect(l - levels[i - 1]).toBeLessThanOrEqual(1));
  await expect(page.getByRole("button", { name: lang === "ti" ? "ቁጽሪ Zelle ቅዳሕ" : "Copy Zelle Number" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Language / ቋንቋ" })).toBeVisible();
  await expect(page.getByRole("status")).toHaveCount(1);
  await expect(page.getByRole("main")).toHaveCount(1);
  await expect(page.getByRole("list")).toHaveCount(2);

  const pairs = await page.evaluate(() => {
    const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\(0, 0, 0, 0\)|transparent/.test(c)) return c; } return "rgb(255, 255, 255)"; };
    const sel = ["h1", "#zelle-heading", ".pay-label", "#zelle-number", ".pay-recipient", "#copy-zelle", ".pay-book", ".pay-book small", ".pay-price", ".pay-steps li", ".pay-notice p", ".pay-safety", ".pay-intro", ".pay-thanks p", ".pay-footer p", ".pay-footer a", ".pay-header .nav-logo", '.pay-lang-btn[aria-pressed="true"]', '.pay-lang-btn[aria-pressed="false"]'];
    document.querySelector("#copy-status").textContent = "x";
    sel.push("#copy-status");
    return sel.map((s) => { const e = document.querySelector(s); return [s, getComputedStyle(e).color, bgOf(e)]; });
  });
  // fn is defined in Node; evaluate the ratios here.
  for (const [s, fg, bg] of pairs) expect(contrast(fg, bg), `${s} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);

  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  const ring = await page.locator("#copy-zelle").evaluate((b) => getComputedStyle(b).outlineStyle + " " + getComputedStyle(b).outlineWidth);
  expect(ring).toBe("solid 3px");

  // 200% text size (WCAG 1.4.4) at the narrowest phone: still no sideways scrolling, button still usable.
  await page.addStyleTag({ content: "html{font-size:200% !important}" });
  const z = await page.evaluate(() => {
    const b = document.querySelector("#copy-zelle").getBoundingClientRect(), card = document.querySelector(".pay-zelle");
    return { hscroll: document.documentElement.scrollWidth > innerWidth, w: b.width, h: b.height, inner: card.clientWidth - parseFloat(getComputedStyle(card).paddingLeft) * 2 };
  });
  expect(z.hscroll).toBe(false);
  expect(Math.abs(z.w - z.inner)).toBeLessThan(1); // still the full width of its card
  expect(z.h).toBeGreaterThanOrEqual(48);
  await ctx.close();
});
