/**
 * Geezword Cloud Functions
 * -------------------------
 * notifyOnCommunitySignup — fires whenever a new document is created in the
 * Firestore `community-signups` collection (populated by the signup form at
 * geezword.com/start#community). Sends a notification email to the owner via
 * Resend so new joins reach the inbox without manually opening the Console.
 *
 * Setup (one-time, done from the repo root):
 *   1. Upgrade the Firebase project to Blaze plan (Spark doesn't allow Cloud
 *      Functions). Free tier easily covers this use case — at $0.40 per
 *      million invocations after 2M free, the cost ceiling is unreachable.
 *   2. Sign up at resend.com (free tier: 100 emails/day, 3,000/month).
 *      Create an API key in Dashboard → API Keys.
 *   3. Install the Firebase CLI:  npm install -g firebase-tools
 *   4. firebase login              (browser auth)
 *   5. Store the Resend key as a Secret Manager secret (NOT in code):
 *        firebase functions:secrets:set RESEND_API_KEY
 *      (paste the key when prompted; CLI uploads to Google Secret Manager)
 *   6. Install function deps:      cd functions && npm install
 *   7. Deploy:                     firebase deploy --only functions
 *   8. Test: submit a real signup at geezword.com/start#community → inbox
 *
 * Local emulator testing (optional):
 *   Create functions/.env with RESEND_API_KEY=re_... then:
 *     npm run serve
 *   The emulator surfaces the function at the URL it prints; trigger by
 *   writing a doc to the Firestore emulator.
 *
 * Reading logs after deploy:
 *   firebase functions:log
 *   or  https://console.firebase.google.com/project/geezword-com/functions/logs
 */

const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const { logger } = require("firebase-functions");
const { Resend } = require("resend");
const { Webhook } = require("svix");
const admin = require("firebase-admin");
// Modular import: the same FieldValue as admin.firestore.FieldValue in
// production, and it also works in the Functions emulator (which wraps
// admin.firestore and drops its static members such as FieldValue).
const { FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");
const { sendDueWelcome, sweepWelcome, handleUnsubscribe } = require("./welcome");

// Admin SDK — bypasses security rules. Used to (a) check new-vs-update on
// signup, and (b) maintain the canonical members/{emailHash} table.
admin.initializeApp();

// Canonical email normalisation — trim + lowercase — applied BEFORE hashing
// so "  Me@Ex.com " and "me@ex.com" map to the same member. Used for both
// the member document id and the stored `email` field.
function normalizeEmail(raw) {
  return (raw || "").toString().trim().toLowerCase();
}

// Stable, path-safe member id: sha256 of the normalized email (hex).
function memberIdFor(normalizedEmail) {
  return crypto.createHash("sha256").update(normalizedEmail).digest("hex");
}

// Preferred-email-language code → human label (formVersion 2+).
const LANG_LABELS = {
  ti: "Tigrinya (ትግርኛ)",
  am: "Amharic (አማርኛ)",
  en: "English",
};

// Interest slug → human label (formVersion 2+). Unknown/legacy values
// (e.g. v1's "Learn"/"Play") fall through to the raw value.
const INTEREST_LABELS = {
  tigrinya: "Tigrinya Learning",
  amharic: "Amharic Learning",
  "geez-kidase": "Geez and Kidase Resources",
  "childrens-learning": "Children's Learning",
  "books-courses": "Geezword Books",
  games: "Educational Games",
  "keyboards-typing": "Keyboards and Typing",
  general: "General Geezword News and Announcements",
};

// Secrets pulled from Google Secret Manager at runtime — never in repo.
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
// Svix signing secret for the Resend webhook endpoint. Set during dashboard
// setup: firebase functions:secrets:set RESEND_WEBHOOK_SECRET
const RESEND_WEBHOOK_SECRET = defineSecret("RESEND_WEBHOOK_SECRET");

// Resend Audience for the Geezword community (non-secret id). Created 2026-08-10.
const RESEND_AUDIENCE_ID = "4edf1584-2df3-4a33-ad54-a9052169f9c8";

// Interest slug → Resend Topic id (created 2026-08-10, default_subscription
// opt_out). A member is opted IN to the topics matching their interests[].
// Legacy v1 interest values (Learn/Read/Type) intentionally have no mapping,
// so legacy members carry no topics until they re-register.
const TOPIC_IDS = {
  general:              "c975d6a1-bba0-456c-acfd-661630d2aa91",
  tigrinya:             "9595a360-7e54-4460-a0d1-b3657bd6e0f4",
  amharic:              "d00dd082-6e5e-4fbe-81cc-0745b72ecee9",
  "childrens-learning": "4734d734-307d-46a3-bd87-c91e11664719",
  "geez-kidase":        "4aa6f9f3-12ed-4b20-95b6-ac1a72c5267b",
  "books-courses":      "f920859b-987a-48b2-8626-54e0f999671f",
  games:                "7037886c-02b8-4c6c-b953-dc5ff3c59e0d",
  "keyboards-typing":   "ea39c978-4cb6-41f2-8b10-f4ebac7c22e6",
};

// Who gets the notification email. Hardcoded since it's the owner address.
const NOTIFY_TO = "ydroberts@gmail.com";

// Sender. geezword.com domain verified in Resend 2026-06-06 with DKIM +
// SPF DNS records at SiteGround. To change the local-part (hello@),
// update below — no DNS change needed since any *@geezword.com works.
const FROM_EMAIL = "Geezword <hello@geezword.com>";

exports.notifyOnCommunitySignup = onDocumentCreated(
  {
    document: "community-signups/{docId}",
    region: "us-central1",
    secrets: [RESEND_API_KEY],
    memory: "256MiB",
    timeoutSeconds: 30,
    // Auto-retry on transient failures (e.g., Resend rate-limit, network blip).
    // Doc-create events are idempotent on the Firestore side, so worst case
    // is the same email is sent twice — acceptable for a low-volume hook.
    retry: true,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) {
      logger.warn("notifyOnCommunitySignup fired without snapshot — skipping");
      return;
    }

    const data = snap.data() || {};
    const firstName = (data.firstName || "(no name)").toString();
    const email     = (data.email || "(no email)").toString();

    // Preferred email language (formVersion 2+). Older records won't have it.
    const langCode = (data.preferredEmailLanguage || "").toString();
    const language = LANG_LABELS[langCode] || (langCode || "(not specified)");

    // Interests, mapped to human labels where known.
    const interestsArr = Array.isArray(data.interests) ? data.interests : [];
    const interests = interestsArr.length
      ? interestsArr.map((i) => INTEREST_LABELS[i] || i).join(", ")
      : "(none selected)";

    const source    = (data.source || "(unknown)").toString();
    // Campaign tag carried from a tagged link (e.g. the LA QR code). The
    // Firestore rules already restrict it to [a-z0-9._-], max 50 characters.
    const campaign  = (data.utmCampaign || "").toString() || "(none)";

    // New registration vs. update: is this email already in the collection?
    // The just-created doc is included in the query, so size > 1 means a
    // prior submission exists for the same address.
    let registrationType = "New registration";
    const rawEmail = (data.email || "").toString();
    if (rawEmail) {
      try {
        const prior = await admin
          .firestore()
          .collection("community-signups")
          .where("email", "==", rawEmail)
          .get();
        if (prior.size > 1) {
          registrationType =
            `Update to existing registration (${prior.size} submissions for this email)`;
        }
      } catch (err) {
        logger.warn("Duplicate-check query failed; reporting as unknown", {
          error: err.message,
        });
        registrationType = "New or updated (duplicate check unavailable)";
      }
    }
    const createdAt = data.createdAt && typeof data.createdAt.toDate === "function"
      ? data.createdAt.toDate()
      : new Date();

    const createdAtIso  = createdAt.toISOString();
    const createdAtUser = createdAt.toLocaleString("en-US", {
      timeZone: "America/New_York",
      dateStyle: "medium",
      timeStyle: "short",
    });

    const isUpdate = registrationType.startsWith("Update");
    const subject = `${isUpdate ? "Updated" : "New"} Geezword signup: ${firstName}`;

    // Plain-text fallback (deliverability boost + accessibility)
    const text =
      `${isUpdate ? "Updated" : "New"} Geezword community signup\n` +
      `------------------------------\n\n` +
      `Type:      ${registrationType}\n` +
      `Name:      ${firstName}\n` +
      `Email:     ${email}\n` +
      `Language:  ${language}\n` +
      `Interests: ${interests}\n` +
      `Source:    ${source}\n` +
      `Campaign:  ${campaign}\n` +
      `Signed up: ${createdAtUser} (${createdAtIso})\n\n` +
      `View all signups in the Firebase Console:\n` +
      `https://console.firebase.google.com/project/geezword-com/firestore/databases/-default-/data/~2Fcommunity-signups\n`;

    // DESIGN.md-flavored HTML (parchment / indigo / saffron)
    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#F4ECD8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 6px 20px rgba(15,24,56,0.08);border:1px solid rgba(168,121,24,0.18);">
    <div style="background:linear-gradient(135deg,#1F2A5C 0%,#0F1838 100%);padding:24px 28px;color:#F0D88A;">
      <div style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#D4A027;font-weight:700;margin-bottom:6px;">${isUpdate ? "Updated Signup" : "New Signup"}</div>
      <h1 style="margin:0;font-size:22px;font-weight:800;color:#F0D88A;letter-spacing:-0.3px;">${esc(firstName)} ${isUpdate ? "updated their Geezword registration." : "just joined Geezword."}</h1>
    </div>
    <table style="width:100%;border-collapse:collapse;font-size:15px;color:#1A1614;">
      ${row("Type", esc(registrationType))}
      ${row("Name", esc(firstName))}
      ${row("Email", `<a href="mailto:${esc(email)}" style="color:#1F2A5C;text-decoration:none;font-weight:600;">${esc(email)}</a>`)}
      ${row("Language", esc(language))}
      ${row("Interests", esc(interests))}
      ${row("Source", esc(source))}
      ${row("Campaign", esc(campaign))}
      ${row("Signed up", esc(createdAtUser))}
    </table>
    <div style="padding:18px 28px 24px;border-top:1px solid #eee;color:#888;font-size:12px;line-height:1.5;">
      Sent by your Firebase Cloud Function (<code>notifyOnCommunitySignup</code>).<br>
      <a href="https://console.firebase.google.com/project/geezword-com/firestore/databases/-default-/data/~2Fcommunity-signups" style="color:#A87918;text-decoration:none;font-weight:600;">View all signups in Firestore &rarr;</a>
    </div>
  </div>
</body>
</html>`;

    const resend = new Resend(RESEND_API_KEY.value());

    try {
      const result = await resend.emails.send({
        from: FROM_EMAIL,
        to: NOTIFY_TO,
        subject,
        html,
        text,
      });
      if (result.error) {
        logger.error("Resend returned error", result.error);
        throw new Error(`Resend error: ${result.error.message || result.error}`);
      }
      logger.info("Notification sent", {
        signupId: event.params.docId,
        resendId: result.data && result.data.id,
        // No PII in logs — identify the member by the same stable hash used
        // as the members/{id} document id.
        memberId: rawEmail ? memberIdFor(normalizeEmail(rawEmail)) : null,
      });
    } catch (err) {
      logger.error("Failed to send notification email", {
        signupId: event.params.docId,
        error: err.message,
      });
      throw err; // let the platform retry per `retry: true`
    }
  }
);

/**
 * syncMemberOnSignup — maintains the canonical members/{emailHash} table.
 *
 * Fires on every new community-signups doc and upserts one member record per
 * (normalized) email. Runs independently of notifyOnCommunitySignup.
 *
 * Guarantees (per product requirements):
 *  - Email is trimmed + lowercased BEFORE hashing → one member per person.
 *  - LATEST preferred language + firstName win on each signup; interests are
 *    added to (never removed by) a later preference-bearing signup.
 *  - An `unsubscribed` member is NEVER silently re-subscribed: on update we
 *    do not write `status`, so a prior opt-out is preserved. (Phase 2 keeps
 *    this in two-way sync with Resend so opt-outs can't be emailed.)
 *  - `firstSeenAt` is written once (on member creation) and never overwritten.
 *
 * The members collection is server-only (see firestore.rules) — this function
 * uses the Admin SDK, which bypasses rules.
 */
exports.syncMemberOnSignup = onDocumentCreated(
  {
    document: "community-signups/{docId}",
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 30,
    retry: true,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) {
      logger.warn("syncMemberOnSignup fired without snapshot — skipping");
      return;
    }
    const data = snap.data() || {};

    const email = normalizeEmail(data.email);
    if (!email) {
      logger.warn("syncMemberOnSignup: signup has no email — skipping", {
        signupId: event.params.docId,
      });
      return;
    }

    const memberId = memberIdFor(email);
    const ref = admin.firestore().collection("members").doc(memberId);
    const serverNow = FieldValue.serverTimestamp();

    // Latest-wins fields written on both create and update. Interests are
    // handled SEPARATELY below: the simplified (v3) form is NOT preference-
    // bearing, so it must never overwrite an existing member's interests or
    // mint topic changes.
    const latest = {
      email,
      firstName: (data.firstName || "").toString(),
      source: (data.source || "").toString(),
      updatedAt: serverNow,
      lastSignupAt: data.createdAt || serverNow,
    };
    // Only overwrite language/formVersion when THIS signup carries them, so a
    // later v1-style submission can't erase a previously chosen language.
    if (data.preferredEmailLanguage) {
      latest.preferredEmailLanguage = data.preferredEmailLanguage;
    }
    if (data.formVersion !== undefined && data.formVersion !== null) {
      latest.formVersion = data.formVersion;
    }

    // formVersion 3 = SIMPLIFIED registration (name/email/language only). Its
    // `interests` array is not a preference edit: seed a NEW member with
    // ["general"], but for an EXISTING member preserve interests + topic states
    // exactly (no overwrite, no opt-out, no re-opt-in).
    const isSimplified = data.formVersion === 3;
    const submittedInterests = Array.isArray(data.interests) ? data.interests : [];

    try {
      await admin.firestore().runTransaction(async (tx) => {
        const existing = await tx.get(ref);
        if (!existing.exists) {
          // New member — set defaults that must never be clobbered later.
          tx.set(ref, {
            ...latest,
            interests: isSimplified ? ["general"] : submittedInterests,
            status: "subscribed",
            firstSeenAt: data.createdAt || serverNow,
            signupCount: 1,
          });
        } else {
          // Existing member — merge latest prefs but DO NOT touch `status`
          // (preserves any unsubscribe) or `firstSeenAt`.
          const patch = { ...latest, signupCount: FieldValue.increment(1) };
          if (!isSimplified) {
            // Preference-bearing form (v2+): interests are ADDITIVE — newly
            // ticked topics join the saved ones, and a topic left unticked is
            // never removed, so registering again can't silently opt a member
            // out of anything (only an explicit unsubscribe does that). A
            // one-time re-opt-in is minted only for a previously-DECLINED topic
            // (opt_out) the member explicitly ticked again. The browser can't
            // set this (members is server-only).
            const saved = Array.isArray((existing.data() || {}).interests)
              ? existing.data().interests
              : [];
            patch.interests = [...new Set([...saved, ...submittedInterests])];
            const existingTopics = (existing.data() || {}).resendTopics || {};
            const reopt = submittedInterests
              .filter((s) => TOPIC_IDS[s])
              .filter((s) => existingTopics[s] === "opt_out");
            if (reopt.length) patch.topicReoptIn = reopt;
          }
          // Simplified (v3): interests + topic states preserved exactly — no
          // interests write, no reopt.
          tx.set(ref, patch, { merge: true });
        }
      });
      logger.info("Member synced", {
        signupId: event.params.docId,
        memberId, // hash only — no raw email/name in logs
      });
    } catch (err) {
      logger.error("syncMemberOnSignup failed", {
        signupId: event.params.docId,
        error: err.message,
      });
      throw err; // retry per `retry: true`
    }
  }
);

/**
 * syncMemberToResend — pushes the canonical member's profile + subscription
 * state into the Resend Audience as a Contact. Triggered on members/{id}
 * writes. Sending emails is NOT done here — this only syncs contact data.
 *
 * Loop prevention: we mirror the last-synced state on the member document
 *  - resendUnsubscribed  : last unsubscribed value pushed to Resend
 *  - resendProfileHash   : hash of {first_name, language, sorted topics}
 * and skip the Resend API call when nothing changed. The webhook writes these
 * mirrors too, so an inbound unsubscribe never bounces back out and loops.
 *
 * Unsubscribe authority: `unsubscribed` sent to Resend is derived from
 * members.status; an unsubscribed member is always pushed as unsubscribed:true
 * and is never re-subscribed by a profile/interest change.
 */
exports.syncMemberToResend = onDocumentWritten(
  {
    document: "members/{memberId}",
    region: "us-central1",
    secrets: [RESEND_API_KEY],
    memory: "256MiB",
    timeoutSeconds: 30,
    retry: true,
  },
  async (event) => {
    const after = event.data && event.data.after;
    if (!after || !after.exists) return; // deletion — nothing to sync
    const m = after.data() || {};
    const memberId = event.params.memberId;

    const email = normalizeEmail(m.email);
    if (!email) return;

    const unsubscribed = m.status === "unsubscribed";
    const language = m.preferredEmailLanguage || null; // omit when unknown
    const interests = Array.isArray(m.interests) ? m.interests : [];
    // Only interest slugs that map to a real Topic (legacy v1 values ignored).
    const selected = new Set(interests.filter((s) => TOPIC_IDS[s]));

    // --- 3-state, opt-out-PRESERVING topic reconciliation ---
    // Mirror `resendTopics` stores only MEANINGFUL states per slug:
    //   "opt_in" (active) | "opt_out" (declined). ABSENT = default/never-engaged.
    // Transitions:
    //   default + selected                  -> opt_in   (genuinely new interest)
    //   opt_in  + not selected              -> opt_out  (interest removed = decline)
    //   opt_in  + selected                  -> keep (never re-send; preserves a
    //                                          Resend-side opt-out of an active topic)
    //   opt_out (declined)                  -> FROZEN — never auto re-opt-in...
    //   opt_out + selected + topicReoptIn   -> opt_in   (...except an EXPLICIT,
    //                                          server-generated one-time re-opt from a
    //                                          form re-selection; then cleared+consumed)
    // topicReoptIn is written ONLY by syncMemberOnSignup (trusted server flow) from a
    // form submission — the browser can't write it (members is server-only).
    const TOPIC_SLUGS = Object.keys(TOPIC_IDS);
    const isInitial = !m.resendContactId;
    const prior = m.resendTopics || {};
    const reopt = new Set(Array.isArray(m.topicReoptIn) ? m.topicReoptIn : []);
    const hadReopt = reopt.size > 0;
    const newTopics = {};        // new mirror (only opt_in/opt_out keys)
    const topicsToSend = [];     // [{id, subscription}] included in the API call
    const setState = (slug, state) => {
      newTopics[slug] = state;
      topicsToSend.push({ id: TOPIC_IDS[slug], subscription: state });
    };
    for (const slug of TOPIC_SLUGS) {
      const prev = prior[slug];               // undefined | "opt_in" | "opt_out"
      const sel = selected.has(slug);
      if (isInitial) {
        if (sel) setState(slug, "opt_in");    // registration choice; unselected stay absent/default
      } else if (reopt.has(slug) && sel) {
        setState(slug, "opt_in");             // explicit form re-selection of a declined topic
      } else if (prev === undefined) {
        if (sel) setState(slug, "opt_in");    // genuinely new, never declined
      } else if (prev === "opt_in") {
        if (sel) newTopics[slug] = "opt_in";  // still active — carry forward, DON'T re-send
        else setState(slug, "opt_out");       // removed = decline
      } else {                                // prev === "opt_out" (declined)
        newTopics[slug] = "opt_out";          // frozen — never auto re-opt-in
      }
    }

    // Profile hash = first_name + language ONLY (topics tracked via the mirror,
    // unsubscribe tracked separately) so unrelated changes don't force a push.
    const profileHash = crypto
      .createHash("sha256")
      .update(JSON.stringify({ f: m.firstName || "", l: language }))
      .digest("hex");

    const needsProfile = m.resendProfileHash !== profileHash;
    const needsUnsub = m.resendUnsubscribed !== unsubscribed;
    const needsTopics = isInitial || topicsToSend.length > 0 || hadReopt;
    if (!needsProfile && !needsUnsub && !needsTopics) return; // in sync — breaks loops

    // NOTE: we call the Resend REST API directly (not the SDK). The v4 SDK
    // silently drops first_name/properties/topics on contacts; REST does not.
    // Custom properties `language` and `member_id` are pre-defined at the
    // account level (POST /contact-properties) — required or REST returns 422.
    // Language targeting is NOT done via Resend segments (Option C): language
    // lives here + as a mirrored contact property; the send system queries
    // Firestore members by preferredEmailLanguage at send time.
    const properties = { member_id: memberId };
    if (language) properties.language = language;
    const payload = {
      email,
      first_name: (m.firstName || "").toString(),
      unsubscribed,
      properties,
    };
    if (topicsToSend.length) payload.topics = topicsToSend; // {id, subscription}[]

    const apiBase = `https://api.resend.com/audiences/${RESEND_AUDIENCE_ID}/contacts`;
    const apiHeaders = {
      Authorization: `Bearer ${RESEND_API_KEY.value()}`,
      "Content-Type": "application/json",
    };
    const body = JSON.stringify(payload);

    try {
      let contactId = m.resendContactId || null;
      // Upsert: update by email; if the contact doesn't exist yet, create it.
      let resp = await fetch(`${apiBase}/${encodeURIComponent(email)}`, {
        method: "PATCH",
        headers: apiHeaders,
        body,
      });
      if (resp.status === 404) {
        resp = await fetch(apiBase, { method: "POST", headers: apiHeaders, body });
      }
      if (!resp.ok) {
        const detail = (await resp.text()).slice(0, 200);
        throw new Error(`Resend upsert HTTP ${resp.status}: ${detail}`);
      }
      const j = await resp.json().catch(() => ({}));
      if (j && j.id) contactId = j.id;

      const writeBack = {
        resendUnsubscribed: unsubscribed,
        resendProfileHash: profileHash,
        resendContactId: contactId || null,
        resendTopics: newTopics,      // 3-state mirror (opt_in/opt_out; absent=default)
        topicsInitialized: true,
        resendSyncedAt: FieldValue.serverTimestamp(),
        resendSyncError: null,
      };
      // Consume the one-time re-opt instruction so it can never replay.
      if (hadReopt) writeBack.topicReoptIn = FieldValue.delete();
      await after.ref.set(writeBack, { merge: true });
      logger.info("Member → Resend synced", { memberId, unsubscribed, reopt: hadReopt });
    } catch (err) {
      await after.ref.set(
        { resendSyncError: (err.message || "sync error").slice(0, 300) },
        { merge: true }
      );
      logger.error("syncMemberToResend failed", { memberId, error: err.message });
      throw err; // retry per `retry: true`
    }
  }
);

/**
 * resendWebhook — receives Resend (Svix-signed) events and records
 * unsubscribes / complaints as authoritative in Firestore.
 *
 * Security: every request is Svix-signature-verified against
 * RESEND_WEBHOOK_SECRET using the RAW body; invalid/missing signatures are
 * rejected with 400. Duplicate deliveries are ignored via svix-id dedup.
 * No PII is logged (member hash + event type + svix-id only).
 *
 * Authority: an unsubscribe/complaint sets members.status = "unsubscribed"
 * and is never reversed by later syncs (mirrors are set so the outbound sync
 * treats Resend as already-unsubscribed).
 */
exports.resendWebhook = onRequest(
  {
    region: "us-central1",
    secrets: [RESEND_WEBHOOK_SECRET],
    memory: "256MiB",
    timeoutSeconds: 30,
  },
  async (req, res) => {
    // 1. Verify Svix signature over the RAW body.
    let evt;
    try {
      const wh = new Webhook(RESEND_WEBHOOK_SECRET.value());
      const payload = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body);
      evt = wh.verify(payload, {
        "svix-id": req.header("svix-id"),
        "svix-timestamp": req.header("svix-timestamp"),
        "svix-signature": req.header("svix-signature"),
      });
    } catch (err) {
      logger.warn("resendWebhook: signature verification failed");
      res.status(400).send("invalid signature");
      return;
    }

    const svixId = req.header("svix-id");
    const type = evt && evt.type;
    const d = (evt && evt.data) || {};

    // 2. Determine whether this event is an unsubscribe/complaint and for whom.
    let reason = null;
    if (type === "contact.updated" && d.unsubscribed === true) reason = "user_unsubscribe";
    else if (type === "email.complained") reason = "complaint";
    else if (type === "suppression.added") reason = "suppression";

    // Extract the recipient email across event shapes.
    const rawEmail =
      d.email ||
      (Array.isArray(d.to) ? d.to[0] : d.to) ||
      (d.recipient && d.recipient.email) ||
      "";
    const email = normalizeEmail(rawEmail);

    if (!reason || !email) {
      // Not an unsubscribe we act on (or no email) — ack so Resend won't retry.
      res.status(200).send("ignored");
      return;
    }

    const memberId = memberIdFor(email);
    const db = admin.firestore();
    const dedupRef = db.collection("processed_webhooks").doc(svixId);
    const memberRef = db.collection("members").doc(memberId);
    const eventTime = evt && evt.created_at ? new Date(evt.created_at) : null;

    try {
      await db.runTransaction(async (tx) => {
        // Idempotency: skip if this svix-id was already handled.
        const seen = await tx.get(dedupRef);
        if (seen.exists) return;

        const memberSnap = await tx.get(memberRef);
        const alreadyUnsub =
          memberSnap.exists && memberSnap.data().status === "unsubscribed";

        if (!alreadyUnsub) {
          const patch = {
            email,
            status: "unsubscribed",
            unsubscribedAt: eventTime || FieldValue.serverTimestamp(),
            unsubscribeReason: reason,
            unsubscribeSource: "resend_webhook",
            // Mirror: Resend already has them unsubscribed → outbound sync no-op.
            resendUnsubscribed: true,
            updatedAt: FieldValue.serverTimestamp(),
          };
          if (!memberSnap.exists) {
            // Tombstone so a future signup can't silently re-subscribe them.
            patch.firstSeenAt = FieldValue.serverTimestamp();
            patch.source = "resend_webhook";
          }
          tx.set(memberRef, patch, { merge: true });
        }

        tx.set(dedupRef, {
          type,
          reason,
          receivedAt: FieldValue.serverTimestamp(),
        });
      });

      logger.info("Unsubscribe recorded", { memberId, type, svixId });
      res.status(200).send("ok");
    } catch (err) {
      logger.error("resendWebhook processing failed", { svixId, error: err.message });
      res.status(500).send("processing error"); // Svix will retry; dedup makes it safe
    }
  }
);

/**
 * adminListMembers — READ-ONLY admin panel data source (callable).
 *
 * Security: requires an authenticated caller whose Firebase custom claim is
 * `admin === true` (checked BEFORE any Firestore read). App Check is declared
 * here; enforcement is flipped on in a later gate (monitoring first).
 * Returns ONLY the panel's fields (see projectMember). No PII in logs.
 * There is intentionally NO write/edit/delete/export/send path.
 */
const ADMIN_PAGE_DEFAULT = 25;
const ADMIN_PAGE_MAX = 50;

function isoOf(t) {
  return t && typeof t.toDate === "function" ? t.toDate().toISOString() : null;
}
// Only the contract fields — everything else is redacted.
function projectMember(m, id) {
  const resendState = m.resendSyncError
    ? "failed"
    : (m.resendSyncedAt ? "synced" : "pending");
  return {
    id, // opaque sha256(email) doc id — one-way, non-reversible
    firstName: (m.firstName || "").toString(),
    email: (m.email || "").toString(),
    preferredEmailLanguage: m.preferredEmailLanguage || null,
    interests: Array.isArray(m.interests) ? m.interests : [],
    status: m.status || null,
    firstSeenAt: isoOf(m.firstSeenAt),
    updatedAt: isoOf(m.updatedAt),
    resendSync: { state: resendState, lastSyncedAt: isoOf(m.resendSyncedAt) },
  };
}

exports.adminListMembers = onCall(
  {
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 30,
    enforceAppCheck: false, // MONITORING first; flipped to true at the enforce gate
  },
  async (request) => {
    // 1) Auth required; 2) admin claim required — BEFORE any read.
    if (!request.auth) throw new HttpsError("unauthenticated", "Authentication required.");
    if (request.auth.token.admin !== true) throw new HttpsError("permission-denied", "Access denied.");

    // Privacy-safe audit id: truncated one-way hash of the UID (16 hex).
    const adminHash = crypto.createHash("sha256").update(request.auth.uid).digest("hex").slice(0, 16);
    const data = request.data || {};
    const db = admin.firestore();

    try {
      // --- Exact normalized-email lookup (ignores paging/filters) ---
      if (typeof data.email === "string" && data.email.trim()) {
        const email = normalizeEmail(data.email);
        const doc = await db.collection("members").doc(memberIdFor(email)).get();
        const members = doc.exists ? [projectMember(doc.data(), doc.id)] : [];
        logger.info("adminListMembers", { adminHash, op: "email", status: "ok", count: members.length });
        return { members, nextCursor: null, pageSize: 1, totalCount: members.length, scope: { email: true } };
      }

      // --- Filtered + paginated list ---
      const filters = data.filters || {};
      const language = ["ti", "am", "en"].includes(filters.language) ? filters.language : null;
      const status = ["subscribed", "unsubscribed"].includes(filters.status) ? filters.status : null;

      let pageSize = Number.isInteger(data.pageSize) ? data.pageSize : ADMIN_PAGE_DEFAULT;
      pageSize = Math.max(1, Math.min(ADMIN_PAGE_MAX, pageSize));

      let q = db.collection("members");
      if (status) q = q.where("status", "==", status);
      if (language) q = q.where("preferredEmailLanguage", "==", language);
      // Order by recency. (V1 uses a single-field tiebreak-free order — fine for
      // the current small list; a __name__ tiebreaker can be added at scale.)
      q = q.orderBy("updatedAt", "desc");

      if (data.cursor) {
        let cur;
        try {
          cur = JSON.parse(Buffer.from(String(data.cursor), "base64url").toString("utf8"));
        } catch (e) {
          throw new HttpsError("invalid-argument", "Invalid cursor.");
        }
        q = q.startAfter(admin.firestore.Timestamp.fromMillis(cur.u));
      }

      const snap = await q.limit(pageSize).get();
      const members = snap.docs.map((d) => projectMember(d.data(), d.id));

      let nextCursor = null;
      if (snap.docs.length === pageSize) {
        const u = snap.docs[snap.docs.length - 1].get("updatedAt");
        nextCursor = Buffer.from(
          JSON.stringify({ u: u && u.toMillis ? u.toMillis() : 0 })
        ).toString("base64url");
      }

      // Total (filtered) via count() aggregation.
      let countQ = db.collection("members");
      if (status) countQ = countQ.where("status", "==", status);
      if (language) countQ = countQ.where("preferredEmailLanguage", "==", language);
      const totalCount = (await countQ.count().get()).data().count;

      logger.info("adminListMembers", {
        adminHash, op: "list", status: "ok", count: members.length,
        pageSize, hasLang: !!language, hasStatus: !!status,
      });
      return { members, nextCursor, pageSize, totalCount, scope: { language, status } };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      logger.error("adminListMembers failed", { adminHash, code: err.code || "internal" });
      throw new HttpsError("internal", "Something went wrong.");
    }
  }
);

/**
 * Welcome email series (see welcome.js for the switches and the rules). These
 * send nothing until the config/email document allows it.
 *
 * sendWelcomeOnJoin   first email, as soon as a new member has synced to Resend
 * sendWelcomeFollowUps  hourly: the later emails, and retries
 * unsubscribe         the page behind every Unsubscribe link
 */
exports.sendWelcomeOnJoin = onDocumentWritten(
  {
    document: "members/{memberId}",
    region: "us-central1",
    secrets: [RESEND_API_KEY],
    memory: "256MiB",
    timeoutSeconds: 30,
  },
  async (event) => {
    const after = event.data && event.data.after;
    if (!after || !after.exists) return;
    const m = after.data() || {};
    // Cheap exit for the many member writes that aren't a new, synced member.
    if (m.welcome || !m.resendContactId || m.status !== "subscribed") return;
    await sendDueWelcome({ db: admin.firestore(), ref: after.ref, apiKey: RESEND_API_KEY.value() });
  }
);

exports.sendWelcomeFollowUps = onSchedule(
  {
    schedule: "every 60 minutes",
    region: "us-central1",
    secrets: [RESEND_API_KEY],
    memory: "256MiB",
    timeoutSeconds: 540,
    maxInstances: 1,
  },
  async () => {
    await sweepWelcome({ db: admin.firestore(), apiKey: RESEND_API_KEY.value() });
  }
);

exports.unsubscribe = onRequest(
  { region: "us-central1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 5 },
  (req, res) => handleUnsubscribe(admin.firestore(), req, res)
);

// --- helpers ---

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function row(label, value) {
  return `<tr>
    <td style="padding:14px 28px;color:#888;font-size:12px;text-transform:uppercase;letter-spacing:1.5px;font-weight:700;border-bottom:1px solid #f3eddc;width:130px;vertical-align:top;">${label}</td>
    <td style="padding:14px 28px 14px 0;border-bottom:1px solid #f3eddc;">${value}</td>
  </tr>`;
}

/**
 * Testimonials (see testimonials.js). Submissions arrive through these
 * functions only: the website never writes to the database or to storage
 * directly, apart from a photo or video sent with a one-hour upload pass.
 *
 * submitTestimonial          public; checks the form, limits repeat submissions
 * completeTestimonialUpload  public; checks an uploaded file and links it
 * adminListTestimonials      admin only; the review queue, with contact details
 * adminReviewTestimonial     admin only; approve, reject, unpublish or delete
 */
const testimonials = require("./testimonials");

function asHttpsError(err, op) {
  if (err instanceof HttpsError) return err;
  if (err instanceof testimonials.InputError) {
    // Spam is refused with a generic message, so bots learn nothing.
    if (err.code === "spam") return new HttpsError("invalid-argument", "We couldn't accept this submission.");
    return new HttpsError(err.code, err.message);
  }
  logger.error(`${op} failed`, { code: err.code || "internal", message: err.message });
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

function requireAdmin(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Authentication required.");
  if (request.auth.token.admin !== true) throw new HttpsError("permission-denied", "Access denied.");
  return crypto.createHash("sha256").update(request.auth.uid).digest("hex").slice(0, 16);
}

const TESTIMONIAL_OPTS = { region: "us-central1", memory: "256MiB", timeoutSeconds: 60, enforceAppCheck: false };

exports.submitTestimonial = onCall({ ...TESTIMONIAL_OPTS, secrets: [RESEND_API_KEY] }, async (request) => {
  const raw = request.rawRequest || {};
  const ip = (raw.headers && String(raw.headers["x-forwarded-for"] || "").split(",")[0].trim()) || raw.ip || "";
  let out;
  try {
    out = await testimonials.submitTestimonial(admin.firestore(), request.data, { ip });
  } catch (err) {
    throw asHttpsError(err, "submitTestimonial");
  }
  // Tell the owner there is something to review. No contact details in the email.
  try {
    const r = out.record;
    const resend = new Resend(RESEND_API_KEY.value());
    await resend.emails.send({
      from: FROM_EMAIL,
      to: NOTIFY_TO,
      subject: `New ${r.type} testimonial to review: ${testimonials.PRODUCTS[r.product].label}`,
      text:
        `A new testimonial is waiting for your review.\n\n` +
        `Type:     ${r.type}\nProduct:  ${testimonials.PRODUCTS[r.product].label}\nLanguage: ${r.language}\n` +
        `Website permission: ${r.consent.website ? "yes" : "no"}  Social media: ${r.consent.social ? "yes" : "no"}\n\n` +
        `${(r.text || "(video testimonial)").slice(0, 400)}\n\n` +
        `Review it at https://www.geezword.com/admin/testimonials\n` +
        `Nothing is published until you approve it.\n`,
    });
  } catch (err) {
    logger.warn("testimonial notification failed", { message: err.message });
  }
  return { id: out.id, uploads: out.uploads };
});

exports.completeTestimonialUpload = onCall(TESTIMONIAL_OPTS, async (request) => {
  const path = String((request.data || {}).path || "");
  const m = path.match(/^testimonial-uploads\/([a-f0-9]{48})\/(photo|video)$/);
  if (!m) throw new HttpsError("invalid-argument", "Bad upload reference.");
  try {
    const result = await testimonials.attachUpload(admin.firestore(), admin.storage().bucket(), m[1]);
    if (result === "rejected") throw new HttpsError("invalid-argument", "That file could not be accepted.");
    if (result === "missing") throw new HttpsError("not-found", "The upload did not arrive. Please try again.");
    return { ok: true };
  } catch (err) {
    throw asHttpsError(err, "completeTestimonialUpload");
  }
});

exports.adminListTestimonials = onCall(TESTIMONIAL_OPTS, async (request) => {
  const adminHash = requireAdmin(request);
  try {
    const out = await testimonials.listTestimonials(admin.firestore(), admin.storage().bucket(), request.data || {});
    logger.info("adminListTestimonials", { adminHash, status: out.status, count: out.items.length });
    return out;
  } catch (err) {
    throw asHttpsError(err, "adminListTestimonials");
  }
});

exports.adminReviewTestimonial = onCall(TESTIMONIAL_OPTS, async (request) => {
  const adminHash = requireAdmin(request);
  try {
    const status = await testimonials.reviewTestimonial(admin.firestore(), admin.storage().bucket(), request.data || {}, { adminHash });
    logger.info("adminReviewTestimonial", { adminHash, action: (request.data || {}).action, status });
    return { status };
  } catch (err) {
    throw asHttpsError(err, "adminReviewTestimonial");
  }
});

exports.cleanupTestimonials = onSchedule({ schedule: "every 60 minutes", region: "us-central1", memory: "256MiB", timeoutSeconds: 120 }, async () => {
  const removed = await testimonials.cleanupTestimonials(admin.firestore(), admin.storage().bucket());
  logger.info("cleanupTestimonials", { removed });
});
