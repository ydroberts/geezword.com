// Shows approved testimonials on a page. Usage:
//   <section data-testimonials="books" hidden> ... <div data-testimonial-list></div> ... </section>
// The section stays hidden until at least one approved testimonial exists for that page.
// Reads the public, approved list only (publicTestimonials). Text is inserted as text,
// never as HTML.
(function () {
  "use strict";
  var sections = document.querySelectorAll("[data-testimonials]");
  if (!sections.length || !window.fetch) return;

  var PROJECT = "geezword-com", KEY = "AIzaSyAQ0ZXnenNaDN_YhvHyU3bX8P6tlH5L2ps";
  var BASE = "https://firestore.googleapis.com";
  var MEDIA = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/geezword-com\.firebasestorage\.app\/o\/public-testimonials%2F/;
  // Local testing only: ?firestoreEmulator=<port> on localhost reads the emulator.
  var m = location.search.match(/[?&]firestoreEmulator=(\d{2,5})/);
  if (m && /^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    PROJECT = "demo-geezword-test";
    BASE = "http://127.0.0.1:" + m[1];
    MEDIA = /^http:\/\/127\.0\.0\.1:9199\/v0\/b\/demo-geezword-test\.appspot\.com\/o\/public-testimonials%2F/;
  }
  var MAX_SHOWN = 3;

  function val(f, k) {
    var v = f[k];
    if (!v) return null;
    if ("stringValue" in v) return v.stringValue;
    if ("timestampValue" in v) return v.timestampValue;
    if ("arrayValue" in v) return (v.arrayValue.values || []).map(function (x) { return x.stringValue; });
    return null;
  }

  function el(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt) e.textContent = txt;
    return e;
  }

  function card(t) {
    var fig = el("figure", "testimonial-card");
    if (t.videoUrl && MEDIA.test(t.videoUrl)) {
      var v = el("video", "testimonial-video");
      v.controls = true; v.preload = "metadata"; v.playsInline = true; v.src = t.videoUrl;
      v.setAttribute("aria-label", "Video testimonial" + (t.displayName ? " from " + t.displayName : ""));
      fig.appendChild(v);
    }
    if (t.quote) {
      var q = el("blockquote", "testimonial-quote");
      var p = el("p", t.language === "en" ? "" : "geez-script", t.quote);
      p.lang = t.language;
      q.appendChild(p);
      fig.appendChild(q);
    }
    var cap = el("figcaption", "testimonial-by");
    if (t.photoUrl && MEDIA.test(t.photoUrl)) {
      var img = el("img", "testimonial-photo");
      img.src = t.photoUrl; img.alt = ""; img.loading = "lazy"; img.width = 56; img.height = 56;
      cap.appendChild(img);
    }
    var who = el("span", "testimonial-who");
    var first = t.displayName || t.role || "A Geezword user";
    who.appendChild(el("strong", "", first));
    var detail = [t.displayName ? t.role : null, t.location].filter(Boolean).join(", ");
    if (detail) who.appendChild(el("span", "testimonial-detail", detail));
    who.appendChild(el("span", "testimonial-product", t.productLabel));
    cap.appendChild(who);
    fig.appendChild(cap);
    return fig;
  }

  sections.forEach(function (section) {
    var page = section.getAttribute("data-testimonials");
    var list = section.querySelector("[data-testimonial-list]");
    if (!list) return;
    var query = { structuredQuery: {
      from: [{ collectionId: "publicTestimonials" }],
      where: { fieldFilter: { field: { fieldPath: "placements" }, op: "ARRAY_CONTAINS", value: { stringValue: page } } },
      limit: 30
    } };
    fetch(BASE + "/v1/projects/" + PROJECT + "/databases/(default)/documents:runQuery?key=" + KEY, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(query)
    }).then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
      var items = rows.filter(function (r) { return r.document; }).map(function (r) {
        var f = r.document.fields || {};
        return {
          quote: val(f, "quote"), displayName: val(f, "displayName"), role: val(f, "role"), location: val(f, "location"),
          productLabel: val(f, "productLabel") || "Geezword", language: val(f, "language") || "en",
          photoUrl: val(f, "photoUrl"), videoUrl: val(f, "videoUrl"), approvedAt: val(f, "approvedAt") || ""
        };
      }).filter(function (t) { return t.quote || t.videoUrl; });
      if (!items.length) return;
      items.sort(function (a, b) { return a.approvedAt < b.approvedAt ? 1 : -1; });
      items.slice(0, MAX_SHOWN).forEach(function (t) { list.appendChild(card(t)); });
      section.hidden = false;
    }).catch(function () { /* stay hidden */ });
  });
})();
