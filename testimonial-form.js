// /testimonials submission form.
// Sends the form to the submitTestimonial Cloud Function, uploads any photo or
// video with the one-hour pass it returns, then asks the server to check the file.
// Nothing here can read or change anyone else's data.
(function () {
  "use strict";
  var form = document.getElementById("tmForm");
  if (!form) return;

  var PROJECT = "geezword-com";
  var BUCKET = "geezword-com.firebasestorage.app";
  var FUNCTIONS = "https://us-central1-" + PROJECT + ".cloudfunctions.net/";
  var STORAGE = "https://firebasestorage.googleapis.com";
  // Local testing only: ?emulators=1 on localhost talks to the Firebase emulators.
  var local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && /[?&]emulators=1/.test(location.search);
  if (local) {
    PROJECT = "demo-geezword-test";
    BUCKET = PROJECT + ".appspot.com";
    FUNCTIONS = "http://127.0.0.1:5001/" + PROJECT + "/us-central1/";
    STORAGE = "http://127.0.0.1:9199";
  }

  var LIMITS = {
    photo: { max: 8 * 1024 * 1024, types: ["image/jpeg", "image/png", "image/webp"], label: "photo" },
    video: { max: 150 * 1024 * 1024, types: ["video/mp4", "video/quicktime", "video/webm"], label: "video" }
  };
  var openedAt = Date.now();
  var sent = null; // the server's reply once the testimonial is accepted
  var $ = function (id) { return document.getElementById(id); };
  var text = $("tmText"), lang = $("tmLanguage"), video = $("tmVideo"), photo = $("tmPhoto");
  var errorBox = $("tmError"), submit = $("tmSubmit");

  function type() { return form.querySelector('input[name="type"]:checked').value; }

  // Written or video: show the right fields and labels.
  function syncType() {
    var isVideo = type() === "video";
    $("tmVideoField").hidden = !isVideo;
    $("tmShowVideoRow").hidden = !isVideo;
    $("tmTextLabel").innerHTML = isVideo ? "A few words about your video (optional)"
      : 'Your testimonial <span aria-hidden="true">*</span>';
    text.required = !isVideo;
    video.required = isVideo;
  }
  // Ge'ez script needs its own font and the right language tag for screen readers.
  function syncLang() {
    text.lang = lang.value;
    text.classList.toggle("geez-script", lang.value !== "en");
  }
  form.addEventListener("change", function (e) {
    if (e.target.name === "type") syncType();
    if (e.target === lang) syncLang();
    if (e.target === photo && photo.files.length) $("tmShowPhoto").checked = true;
    if (e.target === video && video.files.length) $("tmShowVideo").checked = true;
  });
  text.addEventListener("input", function () { $("tmCount").textContent = text.value.length.toLocaleString("en-US"); });
  syncType(); syncLang();

  function fail(message, field) {
    errorBox.textContent = message;
    errorBox.hidden = false;
    if (field) { field.setAttribute("aria-invalid", "true"); field.focus(); }
    else errorBox.focus();
    return false;
  }

  function checkFile(input, kind) {
    var f = input.files[0];
    if (!f) return null;
    var l = LIMITS[kind];
    // Some phones report .mov files with no type; infer it from the name.
    var t = f.type || (/\.mov$/i.test(f.name) ? "video/quicktime" : /\.mp4$/i.test(f.name) ? "video/mp4" : "");
    if (l.types.indexOf(t) < 0) throw { message: "That " + l.label + " format is not supported.", field: input };
    if (f.size > l.max) throw { message: "That " + l.label + " is larger than " + (l.max / 1048576) + " MB.", field: input };
    return { file: f, contentType: t };
  }

  function validate() {
    form.querySelectorAll("[aria-invalid]").forEach(function (el) { el.removeAttribute("aria-invalid"); });
    errorBox.hidden = true;
    var c = form.elements, isVideo = type() === "video";
    var files = {};
    try {
      files.photo = checkFile(photo, "photo");
      files.video = isVideo ? checkFile(video, "video") : null;
    } catch (e) { return fail(e.message, e.field); }
    if (!isVideo && text.value.trim().length < 20) return fail("Please write at least a sentence or two.", text);
    if (isVideo && !files.video) return fail("Please choose your video.", video);
    if (!c.name.value.trim()) return fail("Please enter your name.", c.name);
    if (!c.product.value) return fail("Please choose what you used.", c.product);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email.value.trim())) return fail("Please enter a valid email address.", c.email);
    if (!c.website.checked && !c.social.checked) return fail("Please choose where we may share your testimonial: the website, social media or both.", c.website);
    if (files.photo && !c.showPhoto.checked) return fail("Tick \u201cShow my photo\u201d, or remove the photo.", c.showPhoto);
    if (isVideo && !c.showVideo.checked) return fail("A video testimonial needs \u201cShow my video\u201d ticked.", c.showVideo);
    if (!c.truthful.checked) return fail("Please confirm the last box.", c.truthful);
    return files;
  }

  function call(name, data) {
    return fetch(FUNCTIONS + name, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: data })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok || body.error) throw new Error((body.error && body.error.message) || "Something went wrong. Please try again.");
        return body.result;
      });
    });
  }

  function upload(u, file, onProgress) {
    return new Promise(function (resolve, reject) {
      // Multipart upload, as the Firebase library does: the file's type travels in the
      // metadata, where the storage rules check it against the upload pass.
      var boundary = "gzb" + Math.random().toString(16).slice(2);
      var body = new Blob([
        "--" + boundary + "\r\nContent-Type: application/json; charset=utf-8\r\n\r\n" +
          JSON.stringify({ name: u.path, contentType: u.contentType }) +
          "\r\n--" + boundary + "\r\nContent-Type: " + u.contentType + "\r\n\r\n",
        file,
        "\r\n--" + boundary + "--"
      ]);
      var xhr = new XMLHttpRequest();
      xhr.open("POST", STORAGE + "/v0/b/" + BUCKET + "/o?name=" + encodeURIComponent(u.path));
      xhr.setRequestHeader("Content-Type", "multipart/related; boundary=" + boundary);
      xhr.setRequestHeader("X-Goog-Upload-Protocol", "multipart");
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = function () { xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error("The upload was refused.")); };
      xhr.onerror = function () { reject(new Error("The upload stopped. Please check your connection and try again.")); };
      xhr.send(body);
    });
  }

  function progress(msg, frac) {
    $("tmProgress").hidden = false;
    $("tmProgressText").textContent = msg;
    $("tmProgressBar").value = Math.round((frac || 0) * 100);
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var files = validate();
    if (!files) return;
    var c = form.elements;
    var data = {
      type: type(), language: lang.value, text: text.value, name: c.name.value, role: c.role.value,
      location: c.location.value, product: c.product.value, email: c.email.value, phone: c.phone.value,
      hasPhoto: !!files.photo,
      files: {},
      consent: {
        website: c.website.checked, social: c.social.checked, showName: c.showName.checked,
        showPhoto: c.showPhoto.checked, showVideo: type() === "video" && c.showVideo.checked, truthful: c.truthful.checked
      },
      homepage: $("tmWebsite").value,
      elapsedMs: Date.now() - openedAt
    };
    ["photo", "video"].forEach(function (k) { if (files[k]) data.files[k] = { contentType: files[k].contentType, size: files[k].file.size }; });

    submit.disabled = true;
    progress("Sending your testimonial\u2026", 0);
    // If an upload failed, a retry sends only the files that are still missing,
    // so the testimonial itself is not submitted twice.
    var start = sent ? Promise.resolve(sent) : call("submitTestimonial", data).then(function (res) { sent = res; return res; });
    start.then(function (res) {
      var uploads = (res.uploads || []).filter(function (u) { return !u.done; });
      return uploads.reduce(function (p, u, i) {
        return p.then(function () {
          var label = u.kind === "video" ? "Uploading your video" : "Uploading your photo";
          return upload(u, files[u.kind].file, function (f) { progress(label + "\u2026 " + Math.round(f * 100) + "%", f); })
            .then(function () { return call("completeTestimonialUpload", { path: u.path }); })
            .then(function () { u.done = true; });
        });
      }, Promise.resolve());
    }).then(function () {
      form.hidden = true;
      $("tmDone").hidden = false;
      $("tmDone").focus();
    }).catch(function (err) {
      $("tmProgress").hidden = true;
      submit.disabled = false;
      fail(err.message);
    });
  });
})();
