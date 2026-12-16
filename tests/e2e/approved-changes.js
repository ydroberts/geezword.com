// Changes to existing pages that the owner approved with PR #16 (search and link
// previews, author credit). The "nothing else changed" tests remove exactly these
// from both sides before they compare, so any other change still fails.
"use strict";

// <head> only: canonical, Open Graph / Twitter tags and structured data.
function withoutSearchTags(html) {
  const at = html.indexOf("</head>");
  const head = html.slice(0, at)
    .replace(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\r?\n/g, "")
    .replace(/[ \t]*<!-- Search & link previews -->\r?\n/g, "")
    .replace(/[ \t]*<link rel="canonical" [^>]*>\r?\n/g, "")
    .replace(/[ \t]*<meta (?:property="og:|name="twitter:)[^>]*>\r?\n/g, "");
  return head + html.slice(at);
}

// Visible wording: [new, old], per page.
const WORDING = {
  "books.html": [
    ["By Woldeab Woldemariam &amp; Yemane Russom", "By Yemane Russom"],
    ["&#4938;&#4848;&#4621; &#4925;&#4629;&#4936;&#4725;", "&#4941;&#4852;&#4621; &#4909;&#4613;&#4936;&#4725;"],
  ],
  "learn.html": [
    ["the book by Woldeab Woldemariam &amp; Yemane Russom.", "the book by Woldeab Woldemariam."],
  ],
};

function withoutApproved(file, html) {
  let out = withoutLanguageNote(withoutFollow(withoutSearchTags(html))).replace(WELCOME_PRIVACY_ROW, "");
  for (const [now, before] of WORDING[file] || []) out = out.replace(now, before);
  return out;
}

// Footer "Follow us" block (approved 2026-12-15); its own test is footer-follow.spec.js.
const withoutFollow = (html) =>
  html.replace(/[ \t]*<div class="footer-follow">[\s\S]*?<\/div>\r?\n/, "");

// The old Vercel address goes to the official one, permanently.
const VERCEL_HOST_REDIRECT = {
  source: "/:path*",
  has: [{ type: "host", value: "geezword-com.vercel.app" }],
  destination: "https://www.geezword.com/:path*",
  permanent: true,
};

// Welcome emails (phase approved 2026-12-15): new backend files, one block in
// functions/index.js, the /unsubscribe address and one privacy-policy row.
const WELCOME_PRIVACY_ROW = /[ \t]*<tr><td>Which welcome emails we have sent you, and when<\/td>.*<\/tr>\r?\n/;
const WELCOME_FILES = [
  "functions/welcome.js", "functions/templates/welcome-en.js",
  "functions/test/welcome.test.js", "functions/test/run-emulator-tests.js",
];
const withoutWelcome = (indexJs) => indexJs.replace(/\r/g, "")
  .replace('const { onSchedule } = require("firebase-functions/v2/scheduler");\n', "")
  .replace('const { sendDueWelcome, sweepWelcome, handleUnsubscribe } = require("./welcome");\n', "")
  .replace(/\/\*\*\n \* Welcome email series[\s\S]*?(?=\/\/ --- helpers ---)/, "");
const UNSUBSCRIBE_REWRITE = {
  source: "/unsubscribe",
  destination: "https://us-central1-geezword-com.cloudfunctions.net/unsubscribe",
};

// Registration page: emails are in English only for now (approved 2026-12-15).
// Both versions reduce to the same text, so any other change still shows.
const withoutLanguageNote = (html) => html
  .replace('aria-describedby="language-note language-error"', 'aria-describedby="language-error"')
  .replace(/[ \t]*<p class="form-fine-print" id="language-note"[^>]*>.*<\/p>\r?\n/, "")
  .replace(/(const langLabel = LANG_LABELS.*\r?\n)[\s\S]*?(?=\s*}\r?\n\s*form\.hidden = true)/, "$1");

module.exports = {
  withoutSearchTags, withoutFollow, withoutApproved, WORDING, VERCEL_HOST_REDIRECT,
  withoutLanguageNote, WELCOME_FILES, withoutWelcome, UNSUBSCRIBE_REWRITE,
};
