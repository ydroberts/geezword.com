// Welcome email series and unsubscribe page (registered in index.js).
//
// NOTHING IS SENT unless the server-only Firestore document config/email says
// so. Every check fails closed: a missing document or field means "do not send".
//
//   enabled: true            master switch; set false to stop at once
//   dryRun: false            true = only log what would be sent
//   perLanguage.en: true     one switch per language
//   testMode: false          true = only addresses in adminAllowlist are
//                            emailed, and follow-ups go at the next hourly run
//   welcomeStartAt: <time>   members who joined before this are never enrolled
//   postalAddress: "..."     shown in the footer; required outside test mode
//
// Language rule: members receive the series only in the language they chose.
// Someone who chose a language without a template is never sent English.
//
// Each member's progress is members/{id}.welcome:
//   state "active" | "done" | "stopped" | "failed", step (0-based, next to
//   send), nextAt (when it is due; absent once finished), firstAttemptAt,
//   claimedUntil, lastSentAt, reason, unsubscribeToken
"use strict";

const crypto = require("crypto");
const { logger } = require("firebase-functions");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");

const TEMPLATES = { en: require("./templates/welcome-en") };

const FROM = "Geezword Community <hello@geezword.com>";
const REPLY_TO = "info@geezword.com";
const UNSUBSCRIBE_URL = "https://www.geezword.com/unsubscribe"; // vercel.json -> function

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CLAIM_MS = 10 * MINUTE;
// Resend remembers an Idempotency-Key for 24 hours. Giving up before then means
// a retry after an unclear failure can never deliver the same email twice.
const RETRY_WINDOW_MS = 23 * HOUR;
// If sending was switched off for a long time, don't resume a stale series.
const STALE_MS = 14 * DAY;
const SWEEP_LIMIT = 50;

const millis = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : null);

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The sign-up form is public, so a "name" could be someone's advert or link.
// Greet by name only when it looks like a name.
function greetingFor(firstName) {
  const name = String(firstName || "").replace(/\s+/g, " ").trim();
  const looksLikeName = name.length <= 40 && /^\p{L}[\p{L}\p{M}'’ -]*\.?$/u.test(name);
  return looksLikeName ? `Hello ${name},` : "Hello,";
}

// --- Rendering (DESIGN.md Hub: parchment, indigo, saffron) -------------------

const SERIF = "Georgia,'Times New Roman',serif";

function renderEmail({ template, lang, firstName, unsubscribeUrl, postalAddress }) {
  const greeting = greetingFor(firstName);
  const address = postalAddress || "[Postal address: to be added before launch]";
  const why = "You are receiving this email because you joined the Geezword Community at geezword.com.";
  const p = (inner) =>
    `<p style="margin:0 0 18px;font-family:${SERIF};font-size:17px;line-height:1.6;color:#1A1614;">${inner}</p>`;

  const html = [p(esc(greeting))];
  const text = [greeting];
  for (const b of template.blocks) {
    if (b.p) {
      html.push(p(esc(b.p)));
      text.push(b.p);
    } else if (b.list) {
      const items = b.list.map((i) => `<li style="margin:0 0 6px;">${esc(i)}</li>`).join("");
      html.push(`<ul style="margin:0 0 18px;padding-left:22px;font-family:${SERIF};font-size:17px;line-height:1.6;color:#1A1614;">${items}</ul>`);
      text.push(b.list.map((i) => `- ${i}`).join("\n"));
    } else if (b.link) {
      html.push(p(`<a href="${esc(b.url)}" style="color:#1F2A5C;font-weight:bold;text-decoration:underline;">${esc(b.link)}</a><br>${esc(b.text)}`));
      text.push(`${b.link}\n${b.text}\n${b.url}`);
    } else if (b.button) {
      html.push(`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 26px;"><tr><td bgcolor="#D4A027" style="border-radius:6px;"><a href="${esc(b.url)}" style="display:inline-block;padding:14px 26px;font-family:${SERIF};font-size:17px;font-weight:bold;color:#1A1614;text-decoration:none;">${esc(b.button)}</a></td></tr></table>`);
      text.push(`${b.button}:\n${b.url}`);
    }
  }
  html.push(p("Warm regards,<br>Yemane Russom<br>Geezword"));
  text.push("Warm regards,\nYemane Russom\nGeezword");

  const footLink = "color:#1F2A5C;text-decoration:underline;";
  return {
    subject: template.subject,
    text: `${text.join("\n\n")}\n\n--\n${why}\nUnsubscribe: ${unsubscribeUrl}\nGeezword, ${address}\n`,
    html: `<!DOCTYPE html>
<html lang="${lang}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(template.subject)}</title></head>
<body style="margin:0;padding:0;background:#E8DCC0;">
<div style="display:none;max-height:0;overflow:hidden;">${esc(template.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#E8DCC0"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F4ECD8" style="max-width:580px;border-radius:8px;overflow:hidden;">
<tr><td bgcolor="#1F2A5C" style="padding:26px 28px;border-bottom:4px solid #D4A027;">
<div style="font-family:${SERIF};font-size:16px;color:#F0D88A;margin:0 0 8px;">Geezword Community</div>
<h1 style="margin:0;font-family:${SERIF};font-size:26px;line-height:1.25;font-weight:bold;color:#F4ECD8;">${esc(template.subject)}</h1>
</td></tr>
<tr><td style="padding:28px 28px 8px;">
${html.join("\n")}
</td></tr>
<tr><td bgcolor="#E8DCC0" style="padding:18px 28px 22px;font-family:${SERIF};font-size:14px;line-height:1.6;color:#1A1614;">
${esc(why)}<br>
<a href="${esc(unsubscribeUrl)}" style="${footLink}">Unsubscribe</a> &middot; <a href="https://www.geezword.com/privacy" style="${footLink}">Privacy policy</a><br>
Geezword, ${esc(address)}
</td></tr>
</table>
</td></tr></table>
</body>
</html>`,
  };
}

// --- Who may be emailed ------------------------------------------------------

// Why this member must not be emailed, or null when they may be.
function blockedReason(m) {
  if (m.status !== "subscribed") return "not_subscribed";
  // Wait for the contact sync: it is what carries opt-outs between systems.
  if (!m.resendContactId || m.resendUnsubscribed !== false) return "not_synced";
  if (m.resendTopics && m.resendTopics.general === "opt_out") return "declined_general";
  if (!TEMPLATES[m.preferredEmailLanguage]) return "no_template_for_language";
  return null;
}

// Decides, for one member, whether something is due now. Pure: no I/O.
//   { action: "skip" | "stop" | "send", reason?, state?, step? }
function decide(cfg, m, now) {
  if (!cfg || cfg.enabled !== true) return { action: "skip", reason: "disabled" };
  const inTest = cfg.testMode !== false;
  if (inTest && !(Array.isArray(cfg.adminAllowlist) && cfg.adminAllowlist.includes(m.email))) {
    return { action: "skip", reason: "test_mode" };
  }
  if (!inTest && !String(cfg.postalAddress || "").trim()) {
    return { action: "skip", reason: "no_postal_address" };
  }

  const w = m.welcome;
  const blocked = blockedReason(m);
  if (!w) {
    if (blocked) return { action: "skip", reason: blocked };
    if (!inTest) {
      const start = millis(cfg.welcomeStartAt);
      const joined = millis(m.firstSeenAt);
      if (start === null || joined === null || joined < start) {
        return { action: "skip", reason: "joined_before_start" };
      }
    }
  } else {
    const due = millis(w.nextAt);
    if (w.state !== "active" || due === null || due > now) return { action: "skip", reason: "not_due" };
    if ((millis(w.claimedUntil) || 0) > now) return { action: "skip", reason: "in_progress" };
    if (blocked) return { action: "stop", state: "stopped", reason: blocked };
    const tried = millis(w.firstAttemptAt);
    if (tried !== null && now - tried > RETRY_WINDOW_MS) {
      return { action: "stop", state: "failed", reason: "retry_window_passed" };
    }
    if (tried === null && now - due > STALE_MS) return { action: "stop", state: "stopped", reason: "stale" };
  }
  const lang = m.preferredEmailLanguage;
  if (!cfg.perLanguage || cfg.perLanguage[lang] !== true) return { action: "skip", reason: "language_off" };
  const step = w ? w.step : 0;
  if (!TEMPLATES[lang][step]) return { action: "stop", state: "stopped", reason: "no_such_step" };
  if (cfg.dryRun !== false) return { action: "skip", reason: "dry_run", step };
  return { action: "send", step, inTest };
}

// --- Sending -----------------------------------------------------------------

// Sends the member's next welcome email if one is due. Safe to call at any time
// and more than once: the transaction lets only one caller send each step.
// Returns a short outcome word ("sent", "skip", "stop", "failed", "retry", "quota").
async function sendDueWelcome({ db, ref, apiKey, now = Date.now() }) {
  const memberId = ref.id;
  const plan = await db.runTransaction(async (tx) => {
    // Settings are re-read for every email, so a switch-off takes effect at once.
    const cfgSnap = await tx.get(db.doc("config/email"));
    const snap = await tx.get(ref);
    if (!snap.exists) return { action: "skip", reason: "no_member" };
    const m = snap.data();
    const cfg = cfgSnap.data();
    const d = decide(cfg, m, now);
    if (d.action === "stop") {
      tx.update(ref, {
        "welcome.state": d.state,
        "welcome.reason": d.reason,
        "welcome.nextAt": FieldValue.delete(),
        "welcome.claimedUntil": FieldValue.delete(),
      });
    }
    if (d.action !== "send") return d;
    const w = m.welcome || {};
    const token = w.unsubscribeToken || crypto.randomBytes(24).toString("hex");
    tx.update(ref, {
      welcome: {
        ...w,
        state: "active",
        step: d.step,
        nextAt: w.nextAt || Timestamp.fromMillis(now),
        firstAttemptAt: w.firstAttemptAt || Timestamp.fromMillis(now),
        claimedUntil: Timestamp.fromMillis(now + CLAIM_MS),
        unsubscribeToken: token,
      },
    });
    return { ...d, m, token, postalAddress: String(cfg.postalAddress || "").trim() };
  });

  if (plan.action !== "send") {
    if (plan.reason === "dry_run") logger.info("Welcome dry run: would send", { memberId, step: plan.step });
    if (plan.action === "stop") logger.info("Welcome series ended", { memberId, reason: plan.reason });
    return plan.action;
  }

  const { m, step, token, postalAddress, inTest } = plan;
  const lang = m.preferredEmailLanguage;
  const series = TEMPLATES[lang];
  const unsubscribeUrl = `${UNSUBSCRIBE_URL}?m=${memberId}&t=${token}`;
  const mail = renderEmail({ template: series[step], lang, firstName: m.firstName, unsubscribeUrl, postalAddress });

  let status = 0;
  let body = {};
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `welcome-${step}-${memberId}`,
      },
      body: JSON.stringify({
        from: FROM,
        to: m.email,
        reply_to: REPLY_TO,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        headers: {
          "List-Unsubscribe": `<${unsubscribeUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
        tags: [{ name: "type", value: "welcome" }, { name: "step", value: `${lang}-${step + 1}` }],
      }),
      signal: AbortSignal.timeout(15000),
    });
    status = resp.status;
    body = await resp.json().catch(() => ({}));
  } catch (err) {
    body = { name: err.name };
  }
  const code = String((body && body.name) || "").slice(0, 60);

  // "Same key, different content" means an earlier attempt already went out
  // (for example the member changed their name in between): count it as sent.
  const sent = (status >= 200 && status < 300) || (status === 409 && code === "invalid_idempotent_request");
  if (sent) {
    const next = series[step + 1];
    await ref.update({
      "welcome.state": next ? "active" : "done",
      "welcome.step": step + 1,
      "welcome.lastSentAt": Timestamp.fromMillis(now),
      "welcome.nextAt": next
        ? Timestamp.fromMillis(now + (inTest ? 0 : next.afterDays * DAY))
        : FieldValue.delete(),
      "welcome.firstAttemptAt": FieldValue.delete(),
      "welcome.claimedUntil": FieldValue.delete(),
    });
    logger.info("Welcome email sent", { memberId, step, resendId: body && body.id });
    return "sent";
  }

  if (status === 400 || status === 422) {
    // Resend rejected the request itself; repeating it cannot help.
    await ref.update({
      "welcome.state": "failed",
      "welcome.reason": code || `http_${status}`,
      "welcome.nextAt": FieldValue.delete(),
      "welcome.claimedUntil": FieldValue.delete(),
    });
    logger.error("Welcome email rejected", { memberId, step, status, code });
    return "failed";
  }

  // Anything else (limit reached, outage, timeout) is retried by the hourly run.
  logger.warn("Welcome email not sent; will retry", { memberId, step, status, code });
  return status === 429 ? "quota" : "retry";
}

// Hourly: follow-ups that have come due, and retries.
async function sweepWelcome({ db, apiKey, now = Date.now() }) {
  const due = await db.collection("members")
    .where("welcome.nextAt", "<=", Timestamp.fromMillis(now))
    .orderBy("welcome.nextAt")
    .limit(SWEEP_LIMIT)
    .get();
  const counts = {};
  for (const doc of due.docs) {
    let outcome = "error";
    try {
      outcome = await sendDueWelcome({ db, ref: doc.ref, apiKey, now });
    } catch (err) {
      logger.error("Welcome sweep: member failed", { memberId: doc.id, error: err.code || err.name });
    }
    counts[outcome] = (counts[outcome] || 0) + 1;
    if (outcome === "quota") break; // the limit is account-wide; try again next hour
  }
  if (due.size) logger.info("Welcome sweep", counts);
  return counts;
}

// --- Unsubscribe page ----------------------------------------------------------

function page(title, inner) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} | Geezword</title>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600&family=Newsreader:opsz,wght@6..72,400..600&display=swap" rel="stylesheet">
<style>
body{margin:0;background:#F4ECD8;color:#1A1614;font:400 1.125rem/1.6 Newsreader,Georgia,serif}
header{background:#1F2A5C;border-bottom:4px solid #D4A027;padding:18px 24px}
header a{color:#F4ECD8;font:600 1.3rem Fraunces,Georgia,serif;text-decoration:none}
main{max-width:34rem;margin:0 auto;padding:48px 24px}
h1{font:600 2rem/1.2 Fraunces,Georgia,serif;color:#1F2A5C;margin:0 0 16px}
a{color:#1F2A5C}
button{font:600 1.125rem Newsreader,Georgia,serif;background:#D4A027;color:#1A1614;border:0;border-radius:6px;padding:14px 26px;min-height:48px;cursor:pointer}
:focus-visible{outline:2px solid #D4A027;outline-offset:2px}
main :focus-visible{outline-color:#1F2A5C}
</style>
</head>
<body><header><a href="https://www.geezword.com/">Geezword</a></header><main>${inner}</main></body>
</html>`;
}

const HELP = `<a href="mailto:info@geezword.com">info@geezword.com</a>`;

// GET shows a button; only POST unsubscribes. Mail scanners open every link in
// an email, and must not unsubscribe people by doing so. The same POST serves
// the one-click Unsubscribe that mail apps show (RFC 8058).
async function handleUnsubscribe(db, req, res) {
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
    "X-Frame-Options": "DENY",
  });
  if (!["GET", "HEAD", "POST"].includes(req.method)) {
    res.set("Allow", "GET, HEAD, POST").status(405).send("Method not allowed");
    return;
  }
  const id = String(req.query.m || "");
  const token = String(req.query.t || "");
  const invalid = () =>
    res.status(400).send(page("Link not recognised",
      `<h1>We couldn&rsquo;t read this link</h1><p>It may have been cut short. Please open the Unsubscribe link in the email again, or write to ${HELP} and we will remove you.</p>`));
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{48}$/.test(token)) { invalid(); return; }

  try {
    const ref = db.collection("members").doc(id);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const m = snap.exists ? snap.data() : {};
      const saved = (m.welcome && m.welcome.unsubscribeToken) || "";
      if (saved.length !== token.length || !crypto.timingSafeEqual(Buffer.from(saved), Buffer.from(token))) {
        return "invalid";
      }
      if (m.status === "unsubscribed") return "done";
      if (req.method !== "POST") return "ask";
      // syncMemberToResend sees this change and tells Resend as well.
      tx.update(ref, {
        status: "unsubscribed",
        unsubscribedAt: FieldValue.serverTimestamp(),
        unsubscribeReason: "user_unsubscribe",
        unsubscribeSource: "email_link",
        updatedAt: FieldValue.serverTimestamp(),
      });
      return "done";
    });
    if (outcome === "invalid") { invalid(); return; }
    if (outcome === "ask") {
      res.status(200).send(page("Unsubscribe",
        `<h1>Unsubscribe from Geezword emails?</h1><p>You will no longer receive Geezword Community emails.</p><form method="post"><button type="submit">Unsubscribe</button></form>`));
      return;
    }
    logger.info("Unsubscribed by email link", { memberId: id });
    res.status(200).send(page("Unsubscribed",
      `<h1>You are unsubscribed</h1><p>We will not send you any more Geezword Community emails. You are always welcome at <a href="https://www.geezword.com/">geezword.com</a>.</p><p>If this was a mistake, write to ${HELP} and we will add you back.</p>`));
  } catch (err) {
    logger.error("Unsubscribe failed", { memberId: id, error: err.code || err.name });
    res.status(500).send(page("Please try again",
      `<h1>Something went wrong</h1><p>You have not been unsubscribed yet. Please try again in a moment, or write to ${HELP}.</p>`));
  }
}

module.exports = { TEMPLATES, renderEmail, greetingFor, decide, sendDueWelcome, sweepWelcome, handleUnsubscribe };
