// Testimonials: submission, private review, and publication (registered in index.js).
//
// Data (all written only by these functions, through the Admin SDK):
//   testimonials/{id}             the submission and the permissions given. Never public.
//   testimonialContacts/{id}      email and phone. Never public, never published.
//   testimonialUploadTickets/{t}  one short-lived pass per photo or video upload.
//                                 storage.rules checks it before accepting a file.
//   testimonialRateLimits/{key}   submissions per connection per hour.
//   publicTestimonials/{id}       what the website shows. Built at approval from
//                                 ONLY the fields the person allowed. Public read.
//
// Storage:
//   testimonial-uploads/{ticket}/{photo|video}   private; admins can read
//   public-testimonials/{id}/{photo|video}       copied here at approval; public read
//
// Nothing is published without an administrator approving it, and approval is
// refused unless the person gave website permission.
"use strict";

const crypto = require("crypto");
const { logger } = require("firebase-functions");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");

const FORM_VERSION = 1;
const CONSENT_VERSION = 1;
const LANGUAGES = ["en", "ti", "am"];
const PLACEMENTS = ["home", "books", "learn", "play", "type"];

// Product slug -> label shown on the site, and the pages it appears on by default.
const PRODUCTS = {
  "tigrinya-for-beginners-book": { label: "Tigrinya for Beginners (book)", pages: ["books"] },
  "tigrinya-letter-tracing-book": { label: "Tigrinya Letter Tracing (book)", pages: ["books"] },
  "tigrinya-for-beginners-app": { label: "Tigrinya for Beginners (app)", pages: ["learn"] },
  "geez-lissan": { label: "Geez Lissan", pages: ["learn"] },
  "geez-alphabet-tracing": { label: "Geez Alphabet Tracing", pages: ["learn"] },
  "geez-assessment": { label: "Geez Assessment", pages: ["learn"] },
  "kidase-tutor": { label: "Kidase Tutor", pages: ["home"] },
  "geezword-games": { label: "GeezWord Games", pages: ["play"] },
  "geezword-keyboard": { label: "Geezword Keyboard", pages: ["type"] },
  "geezword-event": { label: "A Geezword event or book signing", pages: ["home"] },
  other: { label: "Geezword", pages: ["home"] },
};

const MEDIA = {
  photo: { maxBytes: 8 * 1024 * 1024, types: ["image/jpeg", "image/png", "image/webp"] },
  video: { maxBytes: 150 * 1024 * 1024, types: ["video/mp4", "video/quicktime", "video/webm"] },
};

const LIMITS = { name: 80, role: 80, location: 80, text: 3000, textMin: 20, videoNoteMin: 0, email: 200, phone: 30 };
const MIN_FILL_MS = 4000; // people take longer than this to fill the form; simple bots don't
const PER_HOUR = 5; // submissions per connection per hour
const MAX_PENDING = 300; // stop taking new submissions if the review queue is flooded
const TICKET_MS = 60 * 60 * 1000; // an upload pass lasts one hour

class InputError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// --- validation helpers -------------------------------------------------------

// Trim, normalise Unicode (NFC keeps Ge'ez syllables in one form), drop control characters.
function clean(value, max, { required = false, field, multiline = false } = {}) {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") throw new InputError("invalid-argument", `${field} must be text.`);
  let s = value.normalize("NFC");
  s = multiline ? s.replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\r\n?/g, "\n")
    : s.replace(/[\u0000-\u001F\u007F]/g, " ");
  s = s.replace(/[​‪-‮⁦-⁩]/g, ""); // invisible and direction-override characters
  s = multiline ? s.replace(/\n{3,}/g, "\n\n").trim() : s.replace(/\s+/g, " ").trim();
  if (required && !s) throw new InputError("invalid-argument", `${field} is required.`);
  if (s.length > max) throw new InputError("invalid-argument", `${field} is too long.`);
  return s;
}

function bool(v) { return v === true; }

function countLinks(s) { return (s.match(/https?:\/\/|www\./gi) || []).length; }

// Validates the raw form data. Returns { record, contact, wants } or throws InputError.
function validateSubmission(data) {
  if (!data || typeof data !== "object") throw new InputError("invalid-argument", "Missing form data.");
  // Honeypot: a field people never see. Anything in it means a bot filled the form.
  if (data.homepage) throw new InputError("spam", "Rejected.");
  if (typeof data.elapsedMs !== "number" || data.elapsedMs < MIN_FILL_MS) throw new InputError("spam", "Rejected.");

  const type = data.type === "video" ? "video" : data.type === "written" ? "written" : null;
  if (!type) throw new InputError("invalid-argument", "Choose written or video.");

  const name = clean(data.name, LIMITS.name, { required: true, field: "Name" });
  const role = clean(data.role, LIMITS.role, { field: "Role" });
  const location = clean(data.location, LIMITS.location, { field: "Location" });
  if (!PRODUCTS[data.product]) throw new InputError("invalid-argument", "Choose the product you used.");
  if (!LANGUAGES.includes(data.language)) throw new InputError("invalid-argument", "Choose a language.");

  const text = clean(data.text, LIMITS.text, { required: type === "written", field: "Testimonial", multiline: true });
  if (type === "written" && text.length < LIMITS.textMin) throw new InputError("invalid-argument", "Please write a little more.");
  if (countLinks(text) > 1) throw new InputError("invalid-argument", "Please remove the web links.");

  const email = clean(data.email, LIMITS.email, { required: true, field: "Email" }).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new InputError("invalid-argument", "Enter a valid email address.");
  const phone = clean(data.phone, LIMITS.phone, { field: "Phone" });
  if (phone && !/^[+()\d][\d\s().-]{5,29}$/.test(phone)) throw new InputError("invalid-argument", "Enter a valid phone number.");

  const c = data.consent || {};
  const consent = {
    website: bool(c.website), social: bool(c.social),
    showName: bool(c.showName), showPhoto: bool(c.showPhoto), showVideo: bool(c.showVideo),
    truthful: bool(c.truthful), version: CONSENT_VERSION,
  };
  if (!consent.website && !consent.social) throw new InputError("invalid-argument", "Choose where we may share your testimonial.");
  if (!consent.truthful) throw new InputError("invalid-argument", "Please confirm the testimonial is your own experience.");

  const wants = { photo: bool(data.hasPhoto), video: type === "video" };
  if (wants.photo && !consent.showPhoto) throw new InputError("invalid-argument", "Allow us to show your photo, or remove it.");
  if (wants.video && !consent.showVideo) throw new InputError("invalid-argument", "A video testimonial needs permission to show the video.");
  for (const kind of ["photo", "video"]) {
    if (!wants[kind]) continue;
    const f = (data.files || {})[kind] || {};
    if (!MEDIA[kind].types.includes(f.contentType)) throw new InputError("invalid-argument", `That ${kind} format is not supported.`);
    if (!Number.isInteger(f.size) || f.size <= 0 || f.size > MEDIA[kind].maxBytes) throw new InputError("invalid-argument", `That ${kind} is too large.`);
  }

  return {
    record: { type, name, role, location, product: data.product, language: data.language, text, consent },
    contact: { email, phone: phone || null },
    wants,
    files: data.files || {},
  };
}

function ipKey(ip) {
  return crypto.createHash("sha256").update(`testimonials:${ip || "unknown"}`).digest("hex").slice(0, 24);
}

// Counts this submission against the connection's hourly allowance. Throws when over.
async function takeRateLimit(db, ip, now = Date.now()) {
  const hour = Math.floor(now / 3600000);
  const ref = db.collection("testimonialRateLimits").doc(`${ipKey(ip)}_${hour}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const count = snap.exists ? snap.get("count") : 0;
    if (count >= PER_HOUR) throw new InputError("resource-exhausted", "Too many submissions. Please try again later.");
    tx.set(ref, { count: count + 1, expireAt: Timestamp.fromMillis((hour + 2) * 3600000) }, { merge: true });
  });
}

// Creates the submission. Returns { id, uploads: [{ kind, path, contentType }] }.
async function submitTestimonial(db, data, { ip, now = Date.now() } = {}) {
  const v = validateSubmission(data);
  const pending = (await db.collection("testimonials").where("status", "==", "pending").count().get()).data().count;
  if (pending >= MAX_PENDING) throw new InputError("unavailable", "We can't take new testimonials right now. Please try again later.");
  await takeRateLimit(db, ip, now);

  const ref = db.collection("testimonials").doc();
  const batch = db.batch();
  const uploads = [];
  for (const kind of ["photo", "video"]) {
    if (!v.wants[kind]) continue;
    const token = crypto.randomBytes(24).toString("hex");
    const contentType = v.files[kind].contentType;
    batch.set(db.collection("testimonialUploadTickets").doc(token), {
      submissionId: ref.id, kind, contentType, maxBytes: MEDIA[kind].maxBytes,
      expiresAt: Timestamp.fromMillis(now + TICKET_MS), used: false, createdAt: FieldValue.serverTimestamp(),
    });
    uploads.push({ kind, token, path: `testimonial-uploads/${token}/${kind}`, contentType });
  }
  batch.set(ref, {
    ...v.record,
    consent: { ...v.record.consent, agreedAt: FieldValue.serverTimestamp() },
    status: "pending",
    expectedMedia: v.wants,
    media: { photo: null, video: null },
    uploadTokens: uploads.map((u) => u.token),
    placements: [],
    source: "testimonials-page",
    formVersion: FORM_VERSION,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.collection("testimonialContacts").doc(ref.id), { ...v.contact, createdAt: FieldValue.serverTimestamp() });
  await batch.commit();
  return { id: ref.id, uploads: uploads.map(({ kind, path, contentType }) => ({ kind, path, contentType })), record: v.record };
}

// --- uploads -------------------------------------------------------------------

// First bytes of each allowed format. A renamed file of another kind is refused.
function sniff(buf, contentType) {
  const hex = buf.subarray(0, 12).toString("hex");
  const ascii = buf.subarray(0, 12).toString("latin1");
  switch (contentType) {
    case "image/jpeg": return hex.startsWith("ffd8ff");
    case "image/png": return hex.startsWith("89504e470d0a1a0a");
    case "image/webp": return ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP";
    case "video/mp4": case "video/quicktime": return ascii.slice(4, 8) === "ftyp" || ascii.slice(4, 8) === "moov" || ascii.slice(4, 8) === "wide";
    case "video/webm": return hex.startsWith("1a45dfa3");
    default: return false;
  }
}

// Links an uploaded file to its submission after checking it. Safe to call more than once.
// Returns "attached" | "already" | "missing" | "rejected".
async function attachUpload(db, bucket, token) {
  if (typeof token !== "string" || !/^[a-f0-9]{48}$/.test(token)) throw new InputError("invalid-argument", "Bad upload reference.");
  const ticketRef = db.collection("testimonialUploadTickets").doc(token);
  const ticket = await ticketRef.get();
  if (!ticket.exists) throw new InputError("not-found", "Upload not found.");
  const t = ticket.data();
  if (t.used) return "already";
  const file = bucket.file(`testimonial-uploads/${token}/${t.kind}`);
  const [exists] = await file.exists();
  if (!exists) return "missing";
  const [meta] = await file.getMetadata();
  const size = Number(meta.size);
  const [head] = await file.download({ start: 0, end: 63 });
  if (meta.contentType !== t.contentType || size > t.maxBytes || !sniff(head, t.contentType)) {
    await file.delete({ ignoreNotFound: true });
    await ticketRef.update({ used: true, rejected: true });
    logger.warn("testimonial upload rejected", { kind: t.kind, contentType: meta.contentType, size });
    return "rejected";
  }
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ticketRef);
    if (fresh.get("used")) return;
    tx.update(ticketRef, { used: true });
    tx.update(db.collection("testimonials").doc(t.submissionId), {
      [`media.${t.kind}`]: { path: file.name, contentType: meta.contentType, size },
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return "attached";
}

// --- review --------------------------------------------------------------------

const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };

function publicUrl(bucket, objectPath) {
  const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST;
  const base = host ? `http://${host.replace(/^https?:\/\//, "")}` : "https://firebasestorage.googleapis.com";
  return `${base}/v0/b/${bucket.name}/o/${encodeURIComponent(objectPath)}?alt=media`;
}

// What the website may show, built only from what the person allowed.
function publicProjection(t, { placements, photoUrl, videoUrl }) {
  return {
    type: t.type,
    quote: t.text || "",
    displayName: t.consent.showName ? t.name : null,
    role: t.role || null,
    location: t.location || null,
    product: t.product,
    productLabel: (PRODUCTS[t.product] || PRODUCTS.other).label,
    language: t.language,
    photoUrl: t.consent.showPhoto ? photoUrl || null : null,
    videoUrl: t.consent.showVideo ? videoUrl || null : null,
    placements,
    approvedAt: FieldValue.serverTimestamp(),
  };
}

async function removePublic(db, bucket, id) {
  await db.collection("publicTestimonials").doc(id).delete();
  await bucket.deleteFiles({ prefix: `public-testimonials/${id}/` }).catch(() => {});
}

// action: approve | reject | unpublish | delete. Returns the new status.
async function reviewTestimonial(db, bucket, { id, action, placements } = {}, { adminHash = "" } = {}) {
  if (typeof id !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(id)) throw new InputError("invalid-argument", "Bad testimonial id.");
  const ref = db.collection("testimonials").doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new InputError("not-found", "Testimonial not found.");
  const t = snap.data();

  if (action === "approve") {
    if (!t.consent || !t.consent.website) throw new InputError("failed-precondition", "This person did not give permission for the website.");
    const pages = Array.isArray(placements) ? [...new Set(placements)] : [];
    if (!pages.length || pages.some((p) => !PLACEMENTS.includes(p))) throw new InputError("invalid-argument", "Choose at least one page.");
    for (const token of t.uploadTokens || []) await attachUpload(db, bucket, token).catch(() => {});
    const fresh = (await ref.get()).data();
    if (fresh.type === "video" && !(fresh.media && fresh.media.video)) throw new InputError("failed-precondition", "The video has not finished uploading.");
    if (fresh.type === "written" && !fresh.text) throw new InputError("failed-precondition", "There is no text to show.");
    // Start from an empty public folder, then copy only the files this person allowed.
    await bucket.deleteFiles({ prefix: `public-testimonials/${id}/` }).catch(() => {});
    const urls = {};
    for (const kind of ["photo", "video"]) {
      const m = fresh.media && fresh.media[kind];
      const allowed = kind === "photo" ? fresh.consent.showPhoto : fresh.consent.showVideo;
      if (!m || !allowed) continue;
      const dest = `public-testimonials/${id}/${kind}.${EXT[m.contentType] || "bin"}`;
      await bucket.file(m.path).copy(bucket.file(dest));
      await bucket.file(dest).setMetadata({ contentType: m.contentType, cacheControl: "public, max-age=86400" });
      urls[`${kind}Url`] = publicUrl(bucket, dest);
    }
    await db.collection("publicTestimonials").doc(id).set(publicProjection(fresh, { placements: pages, ...urls }));
    await ref.update({ status: "approved", placements: pages, reviewedAt: FieldValue.serverTimestamp(), reviewedBy: adminHash, updatedAt: FieldValue.serverTimestamp() });
    return "approved";
  }
  if (action === "reject" || action === "unpublish") {
    await removePublic(db, bucket, id);
    const status = action === "reject" ? "rejected" : "unpublished";
    await ref.update({ status, reviewedAt: FieldValue.serverTimestamp(), reviewedBy: adminHash, updatedAt: FieldValue.serverTimestamp() });
    return status;
  }
  if (action === "delete") {
    // For withdrawal requests: removes the submission, contact details and every file.
    await removePublic(db, bucket, id);
    for (const token of t.uploadTokens || []) {
      await bucket.deleteFiles({ prefix: `testimonial-uploads/${token}/` }).catch(() => {});
      await db.collection("testimonialUploadTickets").doc(token).delete();
    }
    await db.collection("testimonialContacts").doc(id).delete();
    await ref.delete();
    return "deleted";
  }
  throw new InputError("invalid-argument", "Unknown action.");
}

function isoOf(ts) { return ts && ts.toDate ? ts.toDate().toISOString() : null; }

async function listTestimonials(db, bucket, { status = "pending" } = {}) {
  const st = ["pending", "approved", "rejected", "unpublished"].includes(status) ? status : "pending";
  const snap = await db.collection("testimonials").where("status", "==", st).limit(100).get();
  const items = [];
  for (const doc of snap.docs) {
    let t = doc.data();
    const missing = ["photo", "video"].some((k) => t.expectedMedia && t.expectedMedia[k] && !(t.media && t.media[k]));
    if (missing && bucket) {
      for (const token of t.uploadTokens || []) await attachUpload(db, bucket, token).catch(() => {});
      t = (await doc.ref.get()).data();
    }
    const contact = (await db.collection("testimonialContacts").doc(doc.id).get()).data() || {};
    items.push({
      id: doc.id, status: t.status, type: t.type, name: t.name, role: t.role, location: t.location,
      product: t.product, productLabel: (PRODUCTS[t.product] || PRODUCTS.other).label, language: t.language,
      text: t.text, consent: { website: t.consent.website, social: t.consent.social, showName: t.consent.showName, showPhoto: t.consent.showPhoto, showVideo: t.consent.showVideo },
      expectedMedia: t.expectedMedia, media: t.media, placements: t.placements || [],
      defaultPlacements: (PRODUCTS[t.product] || PRODUCTS.other).pages,
      contact: { email: contact.email || null, phone: contact.phone || null },
      createdAt: isoOf(t.createdAt), reviewedAt: isoOf(t.reviewedAt),
    });
  }
  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { items, status: st };
}

// Hourly: forget rate-limit counters after about two hours (as the privacy policy says),
// and remove upload passes that expired unused, with any file sent without being checked.
async function cleanupTestimonials(db, bucket, now = Date.now()) {
  const cutoff = Timestamp.fromMillis(now);
  let removed = 0;
  const limits = await db.collection("testimonialRateLimits").where("expireAt", "<", cutoff).limit(400).get();
  for (const d of limits.docs) { await d.ref.delete(); removed++; }
  const tickets = await db.collection("testimonialUploadTickets").where("expiresAt", "<", cutoff).limit(200).get();
  for (const d of tickets.docs) {
    if (d.get("used")) continue;
    // A file may have arrived without the follow-up check (closed tab). Check it now.
    const result = bucket ? await attachUpload(db, bucket, d.id).catch(() => "error") : "missing";
    if (result === "missing") { await d.ref.update({ used: true, expired: true }); removed++; }
  }
  return removed;
}

module.exports = {
  PRODUCTS, PLACEMENTS, MEDIA, LIMITS, MIN_FILL_MS, PER_HOUR, InputError,
  validateSubmission, submitTestimonial, cleanupTestimonials, attachUpload, reviewTestimonial, listTestimonials, sniff, publicProjection,
};
