// Testimonials on the website: the /testimonials form and the approved-testimonial
// sections on the homepage and product pages.
// Cloud Functions and Storage are replaced by request interception here (their
// behaviour is covered by functions/test/testimonials.test.js). Approved
// testimonials are read from the Firestore emulator through the real rules.
// The records written below are test fixtures in the emulator only.
"use strict";

const { test, expect } = require("@playwright/test");
const path = require("path");
const { start } = require("./static-server");

const SITE_PORT = 5293;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const SHOTS = process.env.E2E_SCREENSHOT_DIR || "";
const EMU = process.env.FIRESTORE_EMULATOR_HOST;
const EMU_PORT = EMU ? EMU.split(":").pop() : "";
const FS = `http://${EMU}/v1/projects/demo-geezword-test/databases/(default)/documents`;
const FUNCTIONS = "https://us-central1-geezword-com.cloudfunctions.net/";
const STORAGE = "https://firebasestorage.googleapis.com/";
const BLOCK = /googlesyndication|doubleclick|googletagmanager|google-analytics|list-manage/;

let server;
test.beforeAll(async () => { server = await start(SITE_PORT); });
test.afterAll(async () => { await new Promise((r) => server.close(r)); });

// --- helpers ---------------------------------------------------------------------

async function fill(page, { type = "written", language = "en", text = "Our son can now read his first Tigrinya words. Thank you!" } = {}) {
  if (type === "video") await page.getByLabel("Video", { exact: true }).check();
  await page.getByLabel("Language of your testimonial").selectOption(language);
  if (text) await page.locator("#tmText").fill(text);
  await page.getByLabel("Your name").fill("Test Parent");
  await page.getByLabel("Your role (optional)").fill("Parent");
  await page.getByLabel("Where you live (optional)").fill("Los Angeles, California");
  await page.getByLabel("What did you use?").selectOption("tigrinya-for-beginners-book");
  await page.getByLabel("Email").fill("parent@example.com");
  await page.getByLabel("Show my testimonial on the Geezword website.").check();
  await page.getByLabel(/This is my own honest experience/).check();
}

function mockBackend(page, { failFirstUpload = false } = {}) {
  const calls = { submit: [], uploads: [], complete: [] };
  page.route(FUNCTIONS + "**", async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const body = route.request().postDataJSON();
    if (name === "submitTestimonial") {
      calls.submit.push(body.data);
      const uploads = [];
      if (body.data.files.photo) uploads.push({ kind: "photo", path: `testimonial-uploads/${"a".repeat(48)}/photo`, contentType: body.data.files.photo.contentType });
      if (body.data.files.video) uploads.push({ kind: "video", path: `testimonial-uploads/${"b".repeat(48)}/video`, contentType: body.data.files.video.contentType });
      return route.fulfill({ json: { result: { id: "testId123456", uploads } } });
    }
    if (name === "completeTestimonialUpload") { calls.complete.push(body.data.path); return route.fulfill({ json: { result: { ok: true } } }); }
    return route.fulfill({ status: 404, json: { error: { message: "unknown" } } });
  });
  page.route(STORAGE + "**", async (route) => {
    const req = route.request();
    calls.uploads.push({ url: req.url(), headers: req.headers(), body: req.postDataBuffer() });
    if (failFirstUpload && calls.uploads.length === 1) return route.fulfill({ status: 503, body: "" });
    return route.fulfill({ json: { name: "ok" } });
  });
  return calls;
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(500, 1)]);

// --- the form --------------------------------------------------------------------

test.beforeEach(async ({ context }) => { await context.route(BLOCK, (r) => r.abort()); });

test("/testimonials: page, labelled fields, privacy notes, no ads", async ({ page }) => {
  const res = await page.goto(`${BASE}/testimonials`);
  expect(res.status()).toBe(200);
  await expect(page).toHaveTitle(/Share your story/);
  await expect(page.locator("h1")).toHaveText("Share your story");
  for (const label of ["Language of your testimonial", "Your name", "Your role (optional)", "Where you live (optional)", "What did you use?", "Email", "Phone (optional)", "Your photo (optional)"]) {
    await expect(page.getByLabel(label)).toBeVisible();
  }
  await expect(page.locator(".tm-private")).toContainText("never published");
  for (const label of ["Show my testimonial on the Geezword website.", /Share my testimonial on Geezword social media/, /Show my name/, "Show my photo."]) {
    await expect(page.getByLabel(label)).not.toBeChecked();
  }
  expect(await page.locator('script[src*="googlesyndication"], ins.adsbygoogle').count()).toBe(0);
  await expect(page.locator('a[href="privacy.html#testimonials"]')).toBeVisible();
  // Honeypot is off-screen and out of the tab order.
  await expect(page.locator("#tmWebsite")).toHaveAttribute("tabindex", "-1");
  const box = await page.locator(".tm-hp").boundingBox();
  expect(box.x + box.width).toBeLessThan(0);
});

test("choosing video shows the video upload and its permission; Ge'ez languages switch the font", async ({ page }) => {
  await page.goto(`${BASE}/testimonials`);
  await expect(page.locator("#tmVideoField")).toBeHidden();
  await page.getByLabel("Video", { exact: true }).check();
  await expect(page.locator("#tmVideo")).toBeVisible();
  await expect(page.getByLabel("Show my video.")).toBeVisible();
  await expect(page.locator("#tmTextLabel")).toHaveText("A few words about your video (optional)");
  await page.getByLabel("Language of your testimonial").selectOption("ti");
  await expect(page.locator("#tmText")).toHaveAttribute("lang", "ti");
  await expect(page.locator("#tmText")).toHaveClass(/geez-script/);
  await page.locator("#tmText").fill("ንጓለይ ፊደል ክትመሃር ብዙሕ ሓጊዙዋ።");
  expect(await page.locator("#tmText").evaluate((t) => getComputedStyle(t).fontFamily)).toMatch(/Noto Serif Ethiopic/);
  await page.getByLabel("Language of your testimonial").selectOption("en");
  await expect(page.locator("#tmText")).not.toHaveClass(/geez-script/);
});

test("the form explains what is missing before sending anything", async ({ page }) => {
  const calls = mockBackend(page);
  await page.goto(`${BASE}/testimonials`);
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmError")).toHaveText("Please write at least a sentence or two.");
  await expect(page.locator("#tmText")).toHaveAttribute("aria-invalid", "true");
  await fill(page);
  await page.getByLabel("Show my testimonial on the Geezword website.").uncheck();
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmError")).toContainText("where we may share");
  await page.getByLabel("Show my testimonial on the Geezword website.").check();
  await page.getByLabel("Show my photo.").check();
  await page.getByLabel("Your photo (optional)").setInputFiles({ name: "big.gif", mimeType: "image/gif", buffer: JPEG });
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmError")).toContainText("photo format is not supported");
  await page.getByLabel("Your photo (optional)").setInputFiles([]);
  await page.getByLabel(/This is my own honest experience/).uncheck();
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmError")).toContainText("confirm the last box");
  expect(calls.submit).toHaveLength(0);
});

test("a written testimonial in Tigrinya is sent with the permissions chosen and a thank-you shown", async ({ page }) => {
  const calls = mockBackend(page);
  await page.goto(`${BASE}/testimonials`);
  await fill(page, { language: "ti", text: "እዛ መጽሓፍ ንደቅና ብዙሕ ሓጊዛቶም። የቐንየልና!" });
  await page.getByLabel(/Share my testimonial on Geezword social media/).check();
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmDone")).toBeVisible();
  await expect(page.locator("#tmDone")).toBeFocused();
  await expect(page.locator("#tmForm")).toBeHidden();
  expect(calls.submit).toHaveLength(1);
  const d = calls.submit[0];
  expect(d).toMatchObject({
    type: "written", language: "ti", text: "እዛ መጽሓፍ ንደቅና ብዙሕ ሓጊዛቶም። የቐንየልና!", name: "Test Parent", product: "tigrinya-for-beginners-book",
    email: "parent@example.com", homepage: "", hasPhoto: false,
    consent: { website: true, social: true, showName: false, showPhoto: false, showVideo: false, truthful: true },
  });
  expect(typeof d.elapsedMs).toBe("number");
  expect(calls.uploads).toHaveLength(0);
});

test("a video testimonial with a photo uploads both, with their types, then confirms each", async ({ page }) => {
  const calls = mockBackend(page);
  await page.goto(`${BASE}/testimonials`);
  await fill(page, { type: "video", text: "" });
  await page.locator("#tmVideo").setInputFiles({ name: "story.mov", mimeType: "video/quicktime", buffer: MP4 });
  await page.getByLabel("Your photo (optional)").setInputFiles({ name: "me.jpg", mimeType: "image/jpeg", buffer: JPEG });
  await expect(page.getByLabel("Show my video.")).toBeChecked(); // ticked when a file is chosen
  await expect(page.getByLabel("Show my photo.")).toBeChecked();
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmDone")).toBeVisible();
  expect(calls.submit[0].files).toEqual({ photo: { contentType: "image/jpeg", size: JPEG.length }, video: { contentType: "video/quicktime", size: MP4.length } });
  expect(calls.submit[0].consent).toMatchObject({ showPhoto: true, showVideo: true });
  expect(calls.uploads).toHaveLength(2);
  for (const u of calls.uploads) {
    expect(u.url).toMatch(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/geezword-com\.firebasestorage\.app\/o\?name=testimonial-uploads%2F/);
    expect(u.headers["x-goog-upload-protocol"]).toBe("multipart");
    expect(u.headers["content-type"]).toMatch(/^multipart\/related; boundary=/);
  }
  expect(calls.uploads[0].body.toString("latin1")).toContain('"contentType":"image/jpeg"');
  expect(calls.uploads[1].body.toString("latin1")).toContain('"contentType":"video/quicktime"');
  expect(calls.complete).toEqual([`testimonial-uploads/${"a".repeat(48)}/photo`, `testimonial-uploads/${"b".repeat(48)}/video`]);
});

test("if an upload fails, trying again resends only the file, not the testimonial", async ({ page }) => {
  const calls = mockBackend(page, { failFirstUpload: true });
  await page.goto(`${BASE}/testimonials`);
  await fill(page);
  await page.getByLabel("Your photo (optional)").setInputFiles({ name: "me.jpg", mimeType: "image/jpeg", buffer: JPEG });
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmError")).toContainText("upload was refused");
  await expect(page.getByRole("button", { name: "Send my testimonial" })).toBeEnabled();
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmDone")).toBeVisible();
  expect(calls.submit).toHaveLength(1);
  expect(calls.uploads).toHaveLength(2);
});

test("server errors are shown to the visitor", async ({ page }) => {
  await page.route(FUNCTIONS + "**", (r) => r.fulfill({ status: 429, json: { error: { status: "RESOURCE_EXHAUSTED", message: "Too many submissions. Please try again later." } } }));
  await page.goto(`${BASE}/testimonials`);
  await fill(page);
  await page.getByRole("button", { name: "Send my testimonial" }).click();
  await expect(page.locator("#tmError")).toHaveText("Too many submissions. Please try again later.");
  await expect(page.locator("#tmForm")).toBeVisible();
});

for (const width of [320, 390, 1280]) {
  test(`/testimonials fits at ${width}px`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await ctx.newPage();
    await page.route(BLOCK, (r) => r.abort());
    await page.goto(`${BASE}/testimonials`);
    await page.getByLabel("Video", { exact: true }).check();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    const small = await page.locator(".tm-field input, .tm-field select, .tm-field textarea").evaluateAll((els) =>
      els.filter((e) => e.offsetParent && e.type !== "file" && e.getBoundingClientRect().height < 44).length);
    expect(small).toBe(0);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `testimonials-form-${width}.png`), fullPage: true });
    await ctx.close();
  });
}

test("privacy policy describes testimonials, and the form links to it", async ({ page }) => {
  await page.goto(`${BASE}/privacy`);
  const sec = page.locator("#testimonials");
  await expect(sec).toHaveText("Testimonials on the website");
  const body = await page.locator("body").innerText();
  expect(body).toContain("Nothing is published until we have reviewed it");
  expect(body).toContain("Your email address and phone number are never published");
  expect(body).toContain("You can ask us to remove your testimonial at any time.");
});

// --- approved testimonials on pages ------------------------------------------------

async function seed(id, fields) {
  const toValue = (v) => v === null ? { nullValue: null } : Array.isArray(v) ? { arrayValue: { values: v.map(toValue) } }
    : v instanceof Date ? { timestampValue: v.toISOString() } : { stringValue: String(v) };
  const body = { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, toValue(v)])) };
  const r = await fetch(`${FS}/publicTestimonials/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" }, body: JSON.stringify(body) });
  expect(r.status).toBe(200);
}
async function clearSeeds() {
  const r = await fetch(`${FS}/publicTestimonials?pageSize=100`, { headers: { Authorization: "Bearer owner" } });
  const j = await r.json();
  for (const d of j.documents || []) await fetch(`http://${EMU}/v1/${d.name}`, { method: "DELETE", headers: { Authorization: "Bearer owner" } });
}

test.describe("approved testimonials", () => {
  test.skip(!EMU, "needs the Firestore emulator (npm test)");
  test.beforeEach(clearSeeds);
  test.afterAll(clearSeeds);

  test("pages show nothing until a testimonial is approved for them", async ({ page }) => {
    for (const p of ["", "books", "learn", "play", "type"]) {
      await page.goto(`${BASE}/${p}?firestoreEmulator=${EMU_PORT}`);
      await page.waitForLoadState("networkidle");
      await expect(page.locator("[data-testimonials]")).toBeHidden();
    }
  });

  test("an approved testimonial appears on its pages only, showing only what was allowed", async ({ page }) => {
    await seed("fixtureA", { type: "written", quote: "እዛ መጽሓፍ ንደቅና ብዙሕ ሓጊዛቶም።", displayName: null, role: "Parent", location: "Los Angeles, California",
      productLabel: "Tigrinya for Beginners (book)", language: "ti", photoUrl: null, videoUrl: null, placements: ["books"], approvedAt: new Date() });
    await page.goto(`${BASE}/books?firestoreEmulator=${EMU_PORT}`);
    const section = page.locator('[data-testimonials="books"]');
    await expect(section).toBeVisible();
    await expect(section.locator(".testimonial-card")).toHaveCount(1);
    const quote = section.locator(".testimonial-quote p");
    await expect(quote).toHaveText("እዛ መጽሓፍ ንደቅና ብዙሕ ሓጊዛቶም።");
    await expect(quote).toHaveAttribute("lang", "ti");
    await expect(quote).toHaveClass(/geez-script/);
    await expect(section.locator(".testimonial-who strong")).toHaveText("Parent"); // no name permission
    await expect(section.locator(".testimonial-detail")).toHaveText("Los Angeles, California");
    await expect(section.locator(".testimonial-product")).toHaveText("Tigrinya for Beginners (book)");
    await expect(section.locator('a[href="testimonials.html"]')).toHaveText("Share your story");
    await section.locator("h2").scrollIntoViewIfNeeded();
    await expect(section.locator("h2")).toHaveText("In their own words");
    await expect(section.locator("h2")).toHaveCSS("opacity", "1"); // the site's fade-in has run
    if (SHOTS) await section.screenshot({ path: path.join(SHOTS, "testimonials-books-section.png") });
    await page.goto(`${BASE}/?firestoreEmulator=${EMU_PORT}`);
    await page.waitForLoadState("networkidle");
    await expect(page.locator('[data-testimonials="home"]')).toBeHidden();
  });

  test("text is shown as text, and media from anywhere but the approved folder is ignored", async ({ page }) => {
    await seed("fixtureB", { type: "written", quote: '<img src=x onerror="window.__xss=1">Lovely games', displayName: "Name Allowed", role: "Teacher", location: null,
      productLabel: "GeezWord Games", language: "en", photoUrl: "https://evil.example/p.jpg", videoUrl: "javascript:alert(1)", placements: ["play"], approvedAt: new Date() });
    await page.goto(`${BASE}/play?firestoreEmulator=${EMU_PORT}`);
    const section = page.locator('[data-testimonials="play"]');
    await expect(section).toBeVisible();
    await expect(section.locator(".testimonial-quote p")).toHaveText('<img src=x onerror="window.__xss=1">Lovely games');
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
    await expect(section.locator("img, video")).toHaveCount(0);
    await expect(section.locator(".testimonial-who strong")).toHaveText("Name Allowed");
    await expect(section.locator(".testimonial-detail")).toHaveText("Teacher");
  });

  test("at most three are shown, newest first, at phone width without sideways scrolling", async ({ browser }) => {
    for (let i = 1; i <= 4; i++) {
      await seed(`fixtureC${i}`, { type: "written", quote: `Testimonial number ${i} about learning together at home.`, displayName: null, role: "Learner", location: null,
        productLabel: "Geezword", language: "en", photoUrl: null, videoUrl: null, placements: ["home"], approvedAt: new Date(Date.UTC(2026, 11, i)) });
    }
    const ctx = await browser.newContext({ viewport: { width: 320, height: 800 } });
    const page = await ctx.newPage();
    await page.route(BLOCK, (r) => r.abort());
    await page.goto(`${BASE}/?firestoreEmulator=${EMU_PORT}`);
    const cards = page.locator('[data-testimonials="home"] .testimonial-quote p');
    await expect(cards).toHaveCount(3);
    await expect(cards.first()).toContainText("number 4");
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await ctx.close();
  });
});
