// Emulator tests for the testimonials system (functions/testimonials.js,
// firestore.rules, storage.rules). Run with `cd functions && npm test`.
// Uses only the local Firestore, Storage and Functions emulators under a demo-
// project, and the mock Resend server, so nothing real is touched or emailed.
"use strict";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const admin = require("firebase-admin");

const PROJECT_ID = process.env.GCLOUD_PROJECT || "demo-geezword-test";
const BUCKET = `${PROJECT_ID}.appspot.com`;
const MOCK_PORT = Number(process.env.MOCK_RESEND_PORT || 5199);
const FN = `http://127.0.0.1:5001/${PROJECT_ID}/us-central1`;
const FS = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const ST = `http://${(process.env.FIREBASE_STORAGE_EMULATOR_HOST || "127.0.0.1:9199").replace(/^https?:\/\//, "")}`;

if (!process.env.FIRESTORE_EMULATOR_HOST || !PROJECT_ID.startsWith("demo-") || !globalThis.__resendIntercepted) {
  throw new Error("Run through `npm test` (emulators and mock Resend only).");
}
process.env.STORAGE_EMULATOR_HOST = ST;

admin.initializeApp({ projectId: PROJECT_ID, storageBucket: BUCKET });
const db = admin.firestore();
const bucket = admin.storage().bucket();
const { Timestamp } = require("firebase-admin/firestore");
const T = require("../testimonials");

// --- mock Resend: records the owner notification --------------------------------
const emails = [];
const mock = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    if (req.url.startsWith("/emails")) emails.push(raw ? JSON.parse(raw) : {});
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "email_test" }));
  });
});
before(() => new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r)));
after(async () => { await new Promise((r) => mock.close(r)); await admin.app().delete(); });

async function wipe() {
  for (const c of ["testimonials", "testimonialContacts", "testimonialUploadTickets", "testimonialRateLimits", "publicTestimonials"]) {
    const s = await db.collection(c).get();
    await Promise.all(s.docs.map((d) => d.ref.delete()));
  }
  await bucket.deleteFiles({ force: true }).catch(() => {});
  emails.length = 0;
}
beforeEach(wipe);

let ipSeq = 0;
const nextIp = () => `203.0.113.${++ipSeq}`;

function form(over = {}) {
  const base = {
    type: "written", language: "en", product: "tigrinya-for-beginners-book",
    text: "My daughter learned to read her first Tigrinya words with this book.",
    name: "Test Parent", role: "Parent", location: "Los Angeles, California",
    email: "Parent@Example.com", phone: "+1 555 010 0000",
    consent: { website: true, social: false, showName: true, showPhoto: false, showVideo: false, truthful: true },
    elapsedMs: 30000, hasPhoto: false, files: {},
  };
  return { ...base, ...over, consent: { ...base.consent, ...(over.consent || {}) } };
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(200, 1)]);

// Uploads the way the website does: a multipart request carrying the content type.
async function storagePost(path, body, contentType) {
  const boundary = "gzb" + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify({ name: path, contentType })}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
    body, Buffer.from(`\r\n--${boundary}--`)]);
  return fetch(`${ST}/v0/b/${BUCKET}/o?name=${encodeURIComponent(path)}`, {
    method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}`, "X-Goog-Upload-Protocol": "multipart" }, body: payload,
  });
}

function rejects(fn, code) {
  return assert.rejects(fn, (e) => { assert.equal(e.code, code, e.message); return true; });
}

// --- form validation -------------------------------------------------------------

test("a complete written testimonial passes; contact details are split off", () => {
  const v = T.validateSubmission(form());
  assert.equal(v.record.name, "Test Parent");
  assert.equal(v.contact.email, "parent@example.com");
  assert.equal("email" in v.record, false);
  assert.equal("phone" in v.record, false);
});

test("Tigrinya and Amharic text is kept exactly (NFC), control characters removed", () => {
  const ti = "ንጓለይ ፊደል ክትመሃር ብዙሕ ሓጊዙዋ።\nየቐንየልና!";
  const am = "ልጄ የአማርኛ ፊደላትን በደንብ ተማረች። እናመሰግናለን!";
  assert.equal(T.validateSubmission(form({ language: "ti", text: ti })).record.text, ti);
  assert.equal(T.validateSubmission(form({ language: "am", text: am, name: "ሰላም ተስፋይ" })).record.text, am);
  assert.equal(T.validateSubmission(form({ language: "am", text: am, name: "ሰላም ተስፋይ" })).record.name, "ሰላም ተስፋይ");
  const dirty = T.validateSubmission(form({ text: "Great\u0007 book‮ for children and families." })).record.text;
  assert.equal(dirty, "Great book for children and families.");
});

test("spam signals are refused: honeypot filled, or sent too fast", () => {
  assert.throws(() => T.validateSubmission(form({ homepage: "http://spam.example" })), (e) => e.code === "spam");
  assert.throws(() => T.validateSubmission(form({ elapsedMs: 900 })), (e) => e.code === "spam");
  assert.throws(() => T.validateSubmission(form({ elapsedMs: undefined })), (e) => e.code === "spam");
  assert.throws(() => T.validateSubmission(form({ text: "Buy now https://a.example and https://b.example today" })), /web links/);
});

test("permissions are required and each one is separate", () => {
  assert.throws(() => T.validateSubmission(form({ consent: { website: false, social: false } })), /where we may share/);
  assert.doesNotThrow(() => T.validateSubmission(form({ consent: { website: false, social: true } })));
  assert.throws(() => T.validateSubmission(form({ consent: { truthful: false } })), /own experience/);
  assert.throws(() => T.validateSubmission(form({ hasPhoto: true, files: { photo: { contentType: "image/jpeg", size: 1000 } } })), /show your photo/);
  assert.throws(() => T.validateSubmission(form({ type: "video", text: "", files: { video: { contentType: "video/mp4", size: 1000 } } })), /permission to show the video/);
});

test("required fields, product and language lists, file types and sizes are enforced", () => {
  assert.throws(() => T.validateSubmission(form({ name: "  " })), /Name is required/);
  assert.throws(() => T.validateSubmission(form({ product: "made-up" })), /product/);
  assert.throws(() => T.validateSubmission(form({ language: "fr" })), /language/);
  assert.throws(() => T.validateSubmission(form({ email: "not-an-email" })), /email/);
  assert.throws(() => T.validateSubmission(form({ text: "Too short" })), /a little more/);
  assert.throws(() => T.validateSubmission(form({ text: "x".repeat(3001) })), /too long/);
  const photo = (f) => form({ hasPhoto: true, consent: { showPhoto: true }, files: { photo: f } });
  assert.throws(() => T.validateSubmission(photo({ contentType: "image/gif", size: 10 })), /format/);
  assert.throws(() => T.validateSubmission(photo({ contentType: "image/jpeg", size: 9 * 1024 * 1024 })), /too large/);
  assert.doesNotThrow(() => T.validateSubmission(photo({ contentType: "image/png", size: 10 })));
});

// --- submission ------------------------------------------------------------------

test("submission stores a pending testimonial, contact details in a separate private record", async () => {
  const out = await T.submitTestimonial(db, form(), { ip: nextIp() });
  const t = (await db.collection("testimonials").doc(out.id).get()).data();
  assert.equal(t.status, "pending");
  assert.deepEqual(t.placements, []);
  assert.equal(JSON.stringify(t).includes("example.com"), false, "no email in the testimonial record");
  assert.equal(JSON.stringify(t).includes("555"), false, "no phone in the testimonial record");
  const c = (await db.collection("testimonialContacts").doc(out.id).get()).data();
  assert.equal(c.email, "parent@example.com");
  assert.equal(c.phone, "+1 555 010 0000");
  assert.equal((await db.collection("publicTestimonials").get()).size, 0, "nothing published");
});

test("one connection can send at most 5 an hour; another connection is unaffected", async () => {
  const ip = nextIp();
  for (let i = 0; i < T.PER_HOUR; i++) await T.submitTestimonial(db, form(), { ip });
  await rejects(() => T.submitTestimonial(db, form(), { ip }), "resource-exhausted");
  await T.submitTestimonial(db, form(), { ip: nextIp() });
  const keys = (await db.collection("testimonialRateLimits").get()).docs.map((d) => d.id).join(" ");
  assert.equal(keys.includes("203.0.113"), false, "the internet address itself is never stored");
});

test("the website's call goes through the real function and the owner is notified without contact details", async () => {
  const res = await fetch(`${FN}/submitTestimonial`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": nextIp() },
    body: JSON.stringify({ data: form({ language: "ti", text: "እዛ መጽሓፍ ንደቅና ብዙሕ ሓጊዛቶም። የቐንየልና!" }) }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(body.result.id);
  const t = (await db.collection("testimonials").doc(body.result.id).get()).data();
  assert.equal(t.text, "እዛ መጽሓፍ ንደቅና ብዙሕ ሓጊዛቶም። የቐንየልና!");
  for (let i = 0; i < 20 && !emails.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, "ydroberts@gmail.com");
  assert.equal(JSON.stringify(emails[0]).toLowerCase().includes("parent@example.com"), false);
  assert.equal(JSON.stringify(emails[0]).includes("555"), false);

  const spam = await fetch(`${FN}/submitTestimonial`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: form({ homepage: "x" }) }),
  });
  assert.equal(spam.status, 400);
  assert.equal((await spam.json()).error.message, "We couldn't accept this submission.");
});

// --- uploads -----------------------------------------------------------------------

async function withPhoto(over = {}) {
  return T.submitTestimonial(db, form({ hasPhoto: true, consent: { showPhoto: true }, files: { photo: { contentType: "image/jpeg", size: JPEG.length } }, ...over }), { ip: nextIp() });
}

test("storage accepts a file only with a valid pass, the declared type, and only once", async () => {
  const out = await withPhoto();
  const u = out.uploads[0];
  assert.match(u.path, /^testimonial-uploads\/[a-f0-9]{48}\/photo$/);
  assert.equal((await storagePost(u.path, JPEG, "image/png")).status, 403, "wrong content type");
  assert.equal((await storagePost(`testimonial-uploads/${"a".repeat(48)}/photo`, JPEG, "image/jpeg")).status, 403, "no pass");
  assert.equal((await storagePost(u.path.replace("/photo", "/video"), MP4, "video/mp4")).status, 403, "pass is for a photo");
  assert.equal((await storagePost("public-testimonials/x/photo.jpg", JPEG, "image/jpeg")).status, 403, "public folder is not writable");
  assert.equal((await storagePost("anything/else.jpg", JPEG, "image/jpeg")).status, 403);
  assert.equal((await storagePost(u.path, JPEG, "image/jpeg")).status, 200);
  assert.equal((await storagePost(u.path, JPEG, "image/jpeg")).status, 403, "cannot overwrite");
  const read = await fetch(`${ST}/v0/b/${BUCKET}/o/${encodeURIComponent(u.path)}?alt=media`);
  assert.equal(read.status, 403, "visitors cannot read uploads");
});

test("an expired or used pass is refused", async () => {
  const out = await withPhoto();
  const token = out.uploads[0].path.split("/")[1];
  await db.collection("testimonialUploadTickets").doc(token).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  assert.equal((await storagePost(out.uploads[0].path, JPEG, "image/jpeg")).status, 403);
  const out2 = await withPhoto();
  const token2 = out2.uploads[0].path.split("/")[1];
  await db.collection("testimonialUploadTickets").doc(token2).update({ used: true });
  assert.equal((await storagePost(out2.uploads[0].path, JPEG, "image/jpeg")).status, 403);
});

test("a checked upload is linked to its testimonial; a disguised file is deleted", async () => {
  const out = await withPhoto();
  const u = out.uploads[0];
  await storagePost(u.path, JPEG, "image/jpeg");
  const r = await fetch(`${FN}/completeTestimonialUpload`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: { path: u.path } }) });
  assert.equal(r.status, 200, await r.text());
  const t = (await db.collection("testimonials").doc(out.id).get()).data();
  assert.equal(t.media.photo.path, u.path);
  assert.equal(await T.attachUpload(db, bucket, u.path.split("/")[1]), "already");

  const bad = await withPhoto();
  await storagePost(bad.uploads[0].path, Buffer.from("<html>not a photo</html>".padEnd(120, " ")), "image/jpeg");
  assert.equal(await T.attachUpload(db, bucket, bad.uploads[0].path.split("/")[1]), "rejected");
  assert.equal((await bucket.file(bad.uploads[0].path).exists())[0], false);
  assert.equal((await db.collection("testimonials").doc(bad.id).get()).data().media.photo, null);
});

test("the file check recognises each allowed format", () => {
  assert.equal(T.sniff(JPEG, "image/jpeg"), true);
  assert.equal(T.sniff(Buffer.from("89504e470d0a1a0a0000", "hex"), "image/png"), true);
  assert.equal(T.sniff(Buffer.from("RIFF\0\0\0\0WEBPVP8 "), "image/webp"), true);
  assert.equal(T.sniff(MP4, "video/mp4"), true);
  assert.equal(T.sniff(MP4, "video/quicktime"), true);
  assert.equal(T.sniff(Buffer.from("1a45dfa30000", "hex"), "video/webm"), true);
  assert.equal(T.sniff(JPEG, "video/mp4"), false);
  assert.equal(T.sniff(MP4, "image/jpeg"), false);
});

// --- review and publication --------------------------------------------------------

test("approval publishes only what was allowed: no name, no contact details", async () => {
  const out = await T.submitTestimonial(db, form({ consent: { showName: false } }), { ip: nextIp() });
  assert.equal(await T.reviewTestimonial(db, bucket, { id: out.id, action: "approve", placements: ["books", "home"] }), "approved");
  const p = (await db.collection("publicTestimonials").doc(out.id).get()).data();
  assert.equal(p.displayName, null);
  assert.equal(p.role, "Parent");
  assert.equal(p.location, "Los Angeles, California");
  assert.deepEqual(p.placements, ["books", "home"]);
  assert.equal(p.productLabel, "Tigrinya for Beginners (book)");
  const json = JSON.stringify(p);
  for (const secret of ["example.com", "555", "Test Parent", "consent"]) assert.equal(json.includes(secret), false, secret);
});

test("approval copies the photo to the public folder only with photo permission", async () => {
  const out = await withPhoto();
  await storagePost(out.uploads[0].path, JPEG, "image/jpeg");
  await T.reviewTestimonial(db, bucket, { id: out.id, action: "approve", placements: ["books"] });
  const p = (await db.collection("publicTestimonials").doc(out.id).get()).data();
  assert.match(p.photoUrl, /public-testimonials%2F[A-Za-z0-9]+%2Fphoto\.jpg\?alt=media$/);
  const pub = await fetch(p.photoUrl);
  assert.equal(pub.status, 200, "approved photo is public");
  assert.equal(Buffer.from(await pub.arrayBuffer()).equals(JPEG), true);
  // The private original is still private.
  assert.equal((await fetch(`${ST}/v0/b/${BUCKET}/o/${encodeURIComponent(out.uploads[0].path)}?alt=media`)).status, 403);
});

test("approval is refused without website permission, without pages, or before a video arrives", async () => {
  const social = await T.submitTestimonial(db, form({ consent: { website: false, social: true } }), { ip: nextIp() });
  await rejects(() => T.reviewTestimonial(db, bucket, { id: social.id, action: "approve", placements: ["home"] }), "failed-precondition");
  const ok = await T.submitTestimonial(db, form(), { ip: nextIp() });
  await rejects(() => T.reviewTestimonial(db, bucket, { id: ok.id, action: "approve", placements: [] }), "invalid-argument");
  await rejects(() => T.reviewTestimonial(db, bucket, { id: ok.id, action: "approve", placements: ["elsewhere"] }), "invalid-argument");
  const vid = await T.submitTestimonial(db, form({ type: "video", text: "", consent: { showVideo: true }, files: { video: { contentType: "video/mp4", size: MP4.length } } }), { ip: nextIp() });
  await rejects(() => T.reviewTestimonial(db, bucket, { id: vid.id, action: "approve", placements: ["home"] }), "failed-precondition");
  await storagePost(vid.uploads[0].path, MP4, "video/mp4");
  assert.equal(await T.reviewTestimonial(db, bucket, { id: vid.id, action: "approve", placements: ["home"] }), "approved");
  const p = (await db.collection("publicTestimonials").doc(vid.id).get()).data();
  assert.match(p.videoUrl, /video\.mp4\?alt=media$/);
  assert.equal(p.type, "video");
});

test("unpublish takes it off the site; delete removes everything", async () => {
  const out = await withPhoto();
  await storagePost(out.uploads[0].path, JPEG, "image/jpeg");
  await T.reviewTestimonial(db, bucket, { id: out.id, action: "approve", placements: ["home"] });
  assert.equal(await T.reviewTestimonial(db, bucket, { id: out.id, action: "unpublish" }), "unpublished");
  assert.equal((await db.collection("publicTestimonials").doc(out.id).get()).exists, false);
  assert.equal((await bucket.getFiles({ prefix: `public-testimonials/${out.id}/` }))[0].length, 0);
  assert.equal(await T.reviewTestimonial(db, bucket, { id: out.id, action: "delete" }), "deleted");
  assert.equal((await db.collection("testimonials").doc(out.id).get()).exists, false);
  assert.equal((await db.collection("testimonialContacts").doc(out.id).get()).exists, false);
  assert.equal((await bucket.file(out.uploads[0].path).exists())[0], false);
});

test("the admin list includes contact details and links late uploads", async () => {
  const out = await withPhoto();
  await storagePost(out.uploads[0].path, JPEG, "image/jpeg"); // no completeTestimonialUpload call
  const { items } = await T.listTestimonials(db, bucket, { status: "pending" });
  assert.equal(items.length, 1);
  assert.equal(items[0].contact.email, "parent@example.com");
  assert.equal(items[0].media.photo.path, out.uploads[0].path);
  assert.deepEqual(items[0].defaultPlacements, ["books"]);
});

test("admin functions refuse visitors who are not signed in as an administrator", async () => {
  for (const name of ["adminListTestimonials", "adminReviewTestimonial"]) {
    const r = await fetch(`${FN}/${name}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: {} }) });
    assert.equal(r.status, 401, name);
  }
});

// --- database rules ------------------------------------------------------------------

test("database rules: approved testimonials are public; submissions and contacts are not; nobody can write", async () => {
  const out = await T.submitTestimonial(db, form(), { ip: nextIp() });
  await T.reviewTestimonial(db, bucket, { id: out.id, action: "approve", placements: ["home"] });
  assert.equal((await fetch(`${FS}/publicTestimonials/${out.id}`)).status, 200);
  const q = await fetch(`${FS}:runQuery`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: "publicTestimonials" }],
    where: { fieldFilter: { field: { fieldPath: "placements" }, op: "ARRAY_CONTAINS", value: { stringValue: "home" } } } } }) });
  assert.equal(q.status, 200);
  assert.equal((await q.json()).filter((r) => r.document).length, 1);
  for (const c of ["testimonials", "testimonialContacts"]) assert.equal((await fetch(`${FS}/${c}/${out.id}`)).status, 403, c);
  const w = await fetch(`${FS}/publicTestimonials?documentId=fake`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields: { quote: { stringValue: "fake" } } }) });
  assert.equal(w.status, 403);
  const w2 = await fetch(`${FS}/testimonials?documentId=fake`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields: { status: { stringValue: "approved" } } }) });
  assert.equal(w2.status, 403);
});

test("hourly cleanup forgets old rate-limit counters and closes expired passes", async () => {
  await T.submitTestimonial(db, form(), { ip: nextIp() });
  const out = await withPhoto();
  const later = Date.now() + 3 * 3600 * 1000;
  await T.cleanupTestimonials(db, bucket, later);
  assert.equal((await db.collection("testimonialRateLimits").get()).size, 0);
  const token = out.uploads[0].path.split("/")[1];
  assert.equal((await db.collection("testimonialUploadTickets").doc(token).get()).get("used"), true);
});
