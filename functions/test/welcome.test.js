// Emulator tests for the welcome email series and the unsubscribe page.
// Run with `cd functions && npm test`. Every Resend call goes to the mock
// server below, so no real email can be sent.
"use strict";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const admin = require("firebase-admin");

const PROJECT_ID = process.env.GCLOUD_PROJECT || "demo-geezword-test";
const MOCK_PORT = Number(process.env.MOCK_RESEND_PORT || 5199);
const UNSUBSCRIBE = `http://127.0.0.1:5001/${PROJECT_ID}/us-central1/unsubscribe`;

if (!process.env.FIRESTORE_EMULATOR_HOST || !PROJECT_ID.startsWith("demo-") || !globalThis.__resendIntercepted) {
  throw new Error("Run through `npm test` (emulators and mock Resend only).");
}

admin.initializeApp({ projectId: PROJECT_ID });
const db = admin.firestore();
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { TEMPLATES, greetingFor, sendDueWelcome, sweepWelcome } = require("../welcome");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// --- Mock Resend -------------------------------------------------------------
const sends = []; // every POST /emails that is not the owner notification
const contacts = new Map();
const contactUpdates = [];
let emailReply = null; // override: { status, body }

const mock = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const m = req.url.match(/^\/audiences\/[^/]+\/contacts(?:\/([^/?]+))?/);
    if (m) {
      const email = m[1] ? decodeURIComponent(m[1]) : body.email;
      if (req.method === "PATCH" && !contacts.has(email)) return send(404, {});
      if (!contacts.has(email)) contacts.set(email, crypto.randomUUID());
      contactUpdates.push(body);
      return send(200, { id: contacts.get(email) });
    }
    if (String(body.subject).includes("signup:")) return send(200, { id: "owner" });
    sends.push({ body, key: req.headers["idempotency-key"] });
    if (emailReply) return send(emailReply.status, emailReply.body);
    return send(200, { id: crypto.randomUUID() });
  });
});

const LIVE = {
  enabled: true,
  dryRun: false,
  testMode: false,
  perLanguage: { en: true, ti: false, am: false },
  adminAllowlist: ["admin@example.test"],
  welcomeStartAt: Timestamp.fromMillis(Date.now() - DAY),
  postalAddress: "PO Box 1, Test City",
};
const configure = (patch = {}) => db.doc("config/email").set({ ...LIVE, ...patch });

before(() => new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r)));
beforeEach(async () => { emailReply = null; await db.doc("config/email").delete(); });
after(async () => {
  await db.doc("config/email").delete();
  await new Promise((r) => mock.close(r));
  await admin.app().delete();
});

// --- Helpers -----------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const idFor = (email) => crypto.createHash("sha256").update(email).digest("hex");
const uniqueEmail = (l) => `${l}.${Date.now()}.${crypto.randomInt(1e6)}@example.test`;
const refFor = (email) => db.collection("members").doc(idFor(email));
const read = async (email) => (await refFor(email).get()).data();
const sentTo = (email) => sends.filter((s) => s.body.to === email);
const due = (email, now) => sendDueWelcome({ db, ref: refFor(email), apiKey: "re_fake", now });

async function waitFor(fn, what) {
  for (let i = 0; i < 180; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

const signup = (email, { language = "en", firstName = "Selam" } = {}) =>
  db.collection("community-signups").add({
    firstName, email, preferredEmailLanguage: language, interests: ["general"],
    source: "start-page", formVersion: 3, createdAt: FieldValue.serverTimestamp(),
  });

// A member who joined and synced while sending was switched off: no emails yet.
async function quietMember(label, opts) {
  const email = uniqueEmail(label);
  await db.doc("config/email").delete();
  await signup(email, opts);
  await waitFor(async () => ((await read(email)) || {}).resendSyncedAt, `${email} synced`);
  await sleep(1200); // let the remaining triggers finish
  assert.equal(sentTo(email).length, 0);
  return email;
}

// --- Tests -------------------------------------------------------------------

test("joining sends the first email once, through the real trigger; registering again does not repeat it", async () => {
  await configure();
  const email = uniqueEmail("join");
  await signup(email);
  await waitFor(async () => (((await read(email)) || {}).welcome || {}).lastSentAt, "first welcome email");
  await signup(email);
  await waitFor(async () => (await read(email)).signupCount === 2, "second registration");
  await sleep(2500);

  assert.equal(sentTo(email).length, 1);
  const { body, key } = sentTo(email)[0];
  const id = idFor(email);
  const { welcome } = await read(email);
  assert.equal(key, `welcome-0-${id}`);
  assert.equal(body.from, "Geezword Community <hello@geezword.com>");
  assert.equal(body.reply_to, "info@geezword.com");
  assert.equal(body.subject, "Welcome to the Geezword Community");
  const link = `https://www.geezword.com/unsubscribe?m=${id}&t=${welcome.unsubscribeToken}`;
  assert.equal(body.headers["List-Unsubscribe"], `<${link}>`);
  assert.equal(body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.ok(body.text.includes(link));
  assert.ok(body.html.includes(link.replace("&", "&amp;")));
  assert.ok(body.text.includes("Hello Selam,") && body.html.includes("Hello Selam,"));
  assert.ok(body.text.includes("PO Box 1, Test City") && body.html.includes("PO Box 1, Test City"));
});

test("the series: three emails, on day 0, 3 and 7, then nothing", async () => {
  const email = await quietMember("series");
  await configure();
  const t0 = Date.now();
  const sweep = (now) => sweepWelcome({ db, apiKey: "re_fake", now });
  assert.equal(await due(email, t0), "sent");
  await sweep(t0 + 3 * DAY - HOUR);
  assert.equal(sentTo(email).length, 1, "not early");
  await sweep(t0 + 3 * DAY);
  assert.equal(sentTo(email).length, 2);
  await sweep(t0 + 7 * DAY - HOUR);
  assert.equal(sentTo(email).length, 2, "not early");
  await sweep(t0 + 7 * DAY);
  await sweep(t0 + 30 * DAY);
  assert.deepEqual(sentTo(email).map((s) => s.body.subject), TEMPLATES.en.map((t) => t.subject));
  const { welcome } = await read(email);
  assert.equal(welcome.state, "done");
  assert.equal(welcome.nextAt, undefined);
});

test("simultaneous attempts send only one email", async () => {
  const email = await quietMember("race");
  await configure();
  const now = Date.now();
  const out = await Promise.all([due(email, now), due(email, now), due(email, now)]);
  assert.deepEqual(out.sort(), ["sent", "skip", "skip"]);
  assert.equal(sentTo(email).length, 1);
});

test("nothing is sent unless every switch allows it", async () => {
  const email = await quietMember("switches");
  const off = [
    ["no settings document", null],
    ["production settings as they stand today", { enabled: false, dryRun: true, testMode: true, perLanguage: { en: false, ti: false, am: false } }],
    ["master switch off", { enabled: false }],
    ["dry run", { dryRun: true }],
    ["dry run not set", { dryRun: FieldValue.delete() }],
    ["English off", { perLanguage: { en: false } }],
    ["test mode", { testMode: true }],
    ["test mode not set", { testMode: FieldValue.delete() }],
    ["no postal address", { postalAddress: " " }],
    ["no start date", { welcomeStartAt: null }],
    ["joined before the start date", { welcomeStartAt: Timestamp.fromMillis(Date.now() + HOUR) }],
  ];
  for (const [label, patch] of off) {
    if (patch === null) await db.doc("config/email").delete();
    else await db.doc("config/email").set({ ...LIVE, ...patch }, { merge: true });
    assert.equal(await due(email), "skip", label);
  }
  assert.equal(sentTo(email).length, 0);
  assert.equal((await read(email)).welcome, undefined, "no trace left on the member");
});

test("members who chose Tigrinya or Amharic, or no language, are never sent English", async () => {
  for (const language of ["ti", "am"]) {
    const email = await quietMember(`lang-${language}`, { language });
    await configure({ perLanguage: { en: true, ti: true, am: true } });
    assert.equal(await due(email), "skip");
    assert.equal(sentTo(email).length, 0);
  }
  const email = await quietMember("lang-none");
  await refFor(email).update({ preferredEmailLanguage: FieldValue.delete() });
  await configure();
  assert.equal(await due(email), "skip");
  assert.equal(sentTo(email).length, 0);
});

test("test mode emails only the listed address, including an existing member, without waiting days", async () => {
  const email = await quietMember("tester");
  await configure({ testMode: true, adminAllowlist: [email], welcomeStartAt: null, postalAddress: "" });
  const t0 = Date.now();
  assert.equal(await due(email, t0), "sent");
  assert.equal(await due(email, t0 + HOUR), "sent");
  assert.equal(await due(email, t0 + 2 * HOUR), "sent");
  assert.equal(await due(email, t0 + 3 * HOUR), "skip");
  assert.equal(sentTo(email).length, 3);
});

test("limits and outages are retried with the same key, then given up before a duplicate is possible", async () => {
  const email = await quietMember("retry");
  await configure();
  const t0 = Date.now();
  emailReply = { status: 429, body: { name: "daily_quota_exceeded" } };
  assert.equal(await due(email, t0), "quota");
  assert.equal(await due(email, t0 + 60000), "skip", "claimed for ten minutes");
  emailReply = { status: 500, body: {} };
  assert.equal(await due(email, t0 + HOUR), "retry");
  emailReply = null;
  assert.equal(await due(email, t0 + 2 * HOUR), "sent");
  assert.equal(new Set(sentTo(email).map((s) => s.key)).size, 1);
  assert.equal(new Set(sentTo(email).map((s) => JSON.stringify(s.body))).size, 1, "identical content on retry");

  const lost = await quietMember("give-up");
  await configure();
  emailReply = { status: 500, body: {} };
  await due(lost, t0);
  emailReply = null;
  assert.equal(await due(lost, t0 + 24 * HOUR), "stop");
  assert.equal((await read(lost)).welcome.state, "failed");
  assert.equal(sentTo(lost).length, 1);
});

test("already-delivered and rejected replies are handled", async () => {
  await configure();
  const a = await quietMember("already");
  await configure();
  emailReply = { status: 409, body: { name: "invalid_idempotent_request" } };
  assert.equal(await due(a), "sent");
  const b = await quietMember("rejected");
  await configure();
  emailReply = { status: 422, body: { name: "validation_error" } };
  assert.equal(await due(b), "failed");
  assert.equal(await due(b, Date.now() + DAY), "skip");
  assert.equal(sentTo(b).length, 1);
});

test("a long switch-off does not resume an old series", async () => {
  const email = await quietMember("stale");
  await configure();
  const t0 = Date.now();
  await due(email, t0);
  assert.equal(await due(email, t0 + 40 * DAY), "stop");
  assert.equal(sentTo(email).length, 1);
});

test("unsubscribe: opening the link changes nothing, the button does, Resend is told, and the series ends", async () => {
  const email = await quietMember("unsub");
  await configure();
  const t0 = Date.now();
  await due(email, t0);
  const { welcome } = await read(email);
  const url = `${UNSUBSCRIBE}?m=${idFor(email)}&t=${welcome.unsubscribeToken}`;

  const opened = await fetch(url);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("cache-control"), "no-store");
  const html = await opened.text();
  assert.match(html, /<form method="post"><button type="submit">Unsubscribe/);
  assert.ok(!html.includes(email), "the page does not reveal the address");
  assert.equal((await read(email)).status, "subscribed");

  // Exactly what Gmail / Apple Mail send for one-click.
  const clicked = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  });
  assert.equal(clicked.status, 200);
  assert.match(await clicked.text(), /You are unsubscribed/);
  const m = await read(email);
  assert.equal(m.status, "unsubscribed");
  assert.equal(m.unsubscribeSource, "email_link");
  await waitFor(() => contactUpdates.some((c) => c.email === email && c.unsubscribed === true), "Resend told");

  assert.match(await (await fetch(url)).text(), /You are unsubscribed/);
  assert.equal(await due(email, t0 + 3 * DAY), "stop");
  await signup(email); // registering again does not quietly re-subscribe
  await waitFor(async () => (await read(email)).signupCount === 2, "second registration");
  await sleep(2000);
  assert.equal((await read(email)).status, "unsubscribed");
  assert.equal(sentTo(email).length, 1);
});

test("unsubscribe: wrong or damaged links change nothing", async () => {
  const email = await quietMember("forged");
  await configure();
  await due(email);
  const id = idFor(email);
  const never = await quietMember("no-token");
  for (const q of ["", `?m=${id}`, `?m=${id}&t=${"0".repeat(48)}`, `?m=${id}&t=short`, `?m=members/x&t=${"0".repeat(48)}`,
    `?m=${idFor(never)}&t=${"0".repeat(48)}`, `?m=${"a".repeat(64)}&t=${"0".repeat(48)}`]) {
    const r = await fetch(UNSUBSCRIBE + q, { method: "POST" });
    assert.equal(r.status, 400, q);
  }
  assert.equal((await fetch(UNSUBSCRIBE, { method: "DELETE" })).status, 405);
  assert.equal((await read(email)).status, "subscribed");
  assert.equal((await read(never)).status, "subscribed");
});

test("names are greeted; anything that could be an advert or link is not", () => {
  for (const n of ["Selam", "ሰላም", "Mary-Jane", "O'Neil", "Yemane B.", "José"]) assert.equal(greetingFor(n), `Hello ${n},`);
  for (const n of ["", null, "Win at www.evil.com", "http://x.io", "<b>Hi</b>", "call 555 1234", "a".repeat(41)]) {
    assert.equal(greetingFor(n), "Hello,");
  }
});
