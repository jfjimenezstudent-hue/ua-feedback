"use strict";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const levelColor = (a) => a >= 4.5 ? "var(--l5)" : a >= 3.5 ? "var(--l4)" : a >= 2.5 ? "var(--l3)" : a >= 1.5 ? "var(--l2)" : "var(--l1)";
const classify = (a) => a >= 4.5 ? "Excellent" : a >= 3.5 ? "Very Satisfactory" : a >= 2.5 ? "Satisfactory" : a >= 1.5 ? "Needs Improvement" : "Poor";
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const r2 = (n) => Math.round(n * 100) / 100;

/* ---------- Talking to the server ---------- */
async function api(path, body) {
  const opts = { credentials: "same-origin" };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers = { "Content-Type": "application/json" };
    opts.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(path, opts); }
  catch (e) { const err = new Error("Cannot reach the server. Check your internet connection and try again."); err.network = true; throw err; }
  let data = {};
  try { data = await res.json(); } catch (e) { /* no body */ }
  if (!res.ok) { const err = new Error(data.error || "Something went wrong."); err.status = res.status; throw err; }
  return data;
}
const setMsg = (sel, text, bad) => {
  const m = $(sel); m.textContent = text; m.className = "msg" + (bad ? " err" : "");
  if (text) { m.style.animation = "none"; void m.offsetWidth; m.style.animation = ""; }
};
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* storage blocked */ } },
};
const newId = () => {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const a = new Uint8Array(16); (window.crypto || { getRandomValues: (x) => x.map(() => Math.random() * 256) }).getRandomValues(a);
  return [...a].map((x) => x.toString(16).padStart(2, "0")).join("");
};

/* ---------- What is signed in (controls the QR card) ---------- */
let studentName = null, adminOn = false, curTab = "give";
function refreshChrome() { /* the QR code now lives inside the student sign-in card, so nothing to update here */ }

/* ---------- Smooth show / hide ---------- */
const reduceMotion = () => window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
const isShown = (el) => !el.classList.contains("hidden");
function fadeOut(el, done) {
  clearTimeout(el._t);
  if (!isShown(el)) { done && done(); return; }
  if (reduceMotion()) { el.classList.add("hidden"); done && done(); return; }
  el.classList.add("out");
  el._t = setTimeout(() => { el.classList.add("hidden"); el.classList.remove("out"); done && done(); }, 170);
}
function fadeIn(el) { clearTimeout(el._t); el.classList.remove("out", "hidden"); }
// Fade the old element out, then fade the new one in (no jump, no overlap).
function swap(oldEls, newEl) {
  const olds = oldEls.filter((e) => e !== newEl && isShown(e));
  if (!olds.length) { fadeIn(newEl); return; }
  let left = olds.length;
  olds.forEach((e) => fadeOut(e, () => { if (--left === 0) fadeIn(newEl); }));
  if (isShown(newEl) && !olds.length) fadeIn(newEl);
}
function movePill() {
  const sel = document.querySelector('nav [aria-selected="true"]'), pill = document.querySelector("nav .pill");
  if (!sel || !pill) return;
  pill.style.width = sel.offsetWidth + "px";
  pill.style.transform = "translateX(" + sel.offsetLeft + "px)";
}
window.addEventListener("resize", movePill);
window.addEventListener("load", movePill);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(movePill);

/* ---------- Tabs ---------- */
function show(tab) {
  if (tab === curTab && isShown($("#" + tab))) return;
  curTab = tab;
  for (const t of ["give", "ratings", "admin"]) $("#tab-" + t).setAttribute("aria-selected", tab === t);
  movePill();
  swap(["give", "ratings", "admin"].map((t) => $("#" + t)), $("#" + tab));
  if (tab === "ratings") loadRatings();
}
$("#tab-give").onclick = () => show("give");
$("#tab-ratings").onclick = () => show("ratings");
$("#tab-admin").onclick = () => show("admin");

/* ---------- Settings (offices, colleges, questions) ---------- */
let CFG = null;
async function loadConfig() {
  try { CFG = await api("/api/config"); store.set("ua_cfg", CFG); }
  catch (e) { CFG = store.get("ua_cfg"); if (!CFG) throw e; }
}

/* ---------- Feedback form ---------- */
let answers = [];
let curGroup = null;
const groupOf = (name) => CFG.groups.find((g) => g.items.includes(name));

function buildScale(i, text, ends) {
  const d = document.createElement("div");
  d.className = "question";
  d.style.setProperty("--i", i);
  d.innerHTML = `<span class="q"></span><div class="scale" role="group"></div><div class="ends"><span>${ends[0]}</span><span>${ends[1]}</span></div>`;
  d.querySelector(".q").textContent = text;
  const g = d.querySelector(".scale");
  for (let v = 1; v <= 5; v++) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = v; b.setAttribute("aria-pressed", "false");
    b.setAttribute("aria-label", `${text} Rating ${v} of 5`);
    b.onclick = () => { answers[i] = v; [...g.children].forEach((c, j) => c.setAttribute("aria-pressed", j + 1 === v)); updateMeter(); };
    g.append(b);
  }
  $("#qs").append(d);
}

function buildForm(group) {
  curGroup = group;
  $("#qs").innerHTML = "";
  buildScale(0, group.overall, ["Poor", "Excellent"]);
  group.questions.forEach((q, i) => buildScale(i + 1, q, ["Strongly disagree", "Strongly agree"]));
  answers = new Array(group.questions.length + 1).fill(0);
  updateMeter();
}

/* ---------- Student's own college and program (saved on this device) ---------- */
const progKey = () => "ua_prog:" + ((store.get("ua_who") || {}).email || "");
function fillPrograms() {
  const mc = $("#mycollege"), mp = $("#myprogram");
  const saved = store.get(progKey()) || {};
  if (!mc.options.length) {
    mc.innerHTML = '<option value="">Choose college</option>' + Object.keys(CFG.programs).map((c) => `<option>${esc(c)}</option>`).join("");
    mc.onchange = () => { fillProgramList(); saveProgram(); };
    mp.onchange = saveProgram;
  }
  mc.value = saved.college || "";
  fillProgramList(saved.program);
  if (saved.college && saved.program && !$("#office").dataset.touched) { $("#office").value = saved.college; buildForm(groupOf(saved.college)); }
}
function fillProgramList(keep) {
  const mc = $("#mycollege"), mp = $("#myprogram");
  const list = CFG.programs[mc.value] || [];
  mp.innerHTML = '<option value="">Choose program</option>' + list.map((p) => `<option>${esc(p)}</option>`).join("");
  if (keep && list.includes(keep)) mp.value = keep;
}
function saveProgram() {
  const college = $("#mycollege").value, program = $("#myprogram").value;
  store.set(progKey(), { college, program });
  // first time: start with the student's own college selected in the "rate" list
  if (college && program && !$("#office").dataset.touched) { $("#office").value = college; buildForm(groupOf(college)); }
}

function fillOffices() {
  const sel = $("#office");
  sel.innerHTML = "";
  for (const g of CFG.groups) {
    const og = document.createElement("optgroup");
    og.label = g.label;
    g.items.forEach((o) => { const e = document.createElement("option"); e.textContent = o; og.append(e); });
    sel.append(og);
  }
  buildForm(groupOf(sel.value));
}
$("#office").onchange = () => { $("#office").dataset.touched = "1"; const g = groupOf($("#office").value); if (g !== curGroup) buildForm(g); };

function updateMeter() {
  const got = answers.filter(Boolean);
  if (!got.length) { $("#avg").textContent = "–"; $("#level").textContent = "Rate to begin"; $("#level").style.color = ""; $("#barfill").style.width = "0"; return; }
  const a = r2(mean(got));
  $("#avg").textContent = a.toFixed(2);
  $("#level").textContent = classify(a);
  $("#level").style.color = $("#barfill").style.background = levelColor(a);
  $("#barfill").style.width = (a / 5 * 100) + "%";
}

function resetForm() {
  answers = new Array(curGroup.questions.length + 1).fill(0);
  $("#comment").value = "";
  document.querySelectorAll(".scale button").forEach((b) => b.setAttribute("aria-pressed", "false"));
  updateMeter();
}

const mustQueue = (e) => e.network || e.status === 401 || e.status === 429 || e.status >= 500;

$("#submit").onclick = async () => {
  const mine = { college: $("#mycollege").value, program: $("#myprogram").value };
  if (!mine.college || !mine.program) return setMsg("#gmsg", "Please choose your college and program first.", true);
  if (answers.some((v) => !v)) return setMsg("#gmsg", "Please answer every rating question before submitting.", true);
  const item = { ...mine, cid: newId(), office: $("#office").value, overall: answers[0], answers: answers.slice(1), comment: $("#comment").value.trim(), at: new Date().toISOString() };
  $("#submit").disabled = true;
  try {
    if (!navigator.onLine) throw Object.assign(new Error("offline"), { network: true });
    const r = await api("/api/feedback", item);
    setMsg("#gmsg", `Thank you. Your average rating was ${r.average.toFixed(2)} (${r.level}). Your feedback was saved encrypted.`);
    resetForm();
  } catch (e) {
    if (!mustQueue(e)) setMsg("#gmsg", e.message, true);
    else if (!Outbox.available()) setMsg("#gmsg", "This browser cannot save responses offline. Please try again when you are online.", true);
    else {
      try { await Outbox.add(item); } catch (err) { setMsg("#gmsg", "Could not save your response on this device.", true); return; }
      resetForm();
      if (e.status === 401) {
        setMsg("#smsg", "Your session ended. Your response is saved on this device. Sign in to send it.", true);
        showStudent(null);
      } else setMsg("#gmsg", "Saved on this device. It will be sent automatically when you are online.");
      updateOutbox();
    }
  } finally { $("#submit").disabled = false; }
};

/* ---------- Offline outbox: send saved responses when possible ---------- */
let flushing = false;
async function updateOutbox(note) {
  const box = $("#outbox");
  let n = 0;
  try { n = Outbox.available() ? await Outbox.count() : 0; } catch (e) { n = 0; }
  box.classList.toggle("hidden", !n);
  if (!n) return;
  const what = `${n} saved ${n === 1 ? "response is" : "responses are"} waiting to be sent.`;
  $("#outtext").textContent = !studentName ? what + " Sign in to send " + (n === 1 ? "it." : "them.") : (note || what);
  $("#sendnow").classList.toggle("hidden", !studentName);
}
async function flush() {
  if (flushing || !studentName || !navigator.onLine || !Outbox.available()) return;
  flushing = true;
  let sent = 0, stop = "";
  const dropped = [];
  try {
    for (const it of await Outbox.all()) {
      try { await api("/api/feedback", it); await Outbox.remove(it.cid); sent++; }
      catch (e) {
        if (e.status === 401) { stop = "login"; break; }
        if (mustQueue(e)) { stop = "retry"; break; }
        await Outbox.remove(it.cid); dropped.push(e.message);
      }
    }
  } catch (e) { stop = "retry"; }
  flushing = false;
  if (sent) setMsg("#gmsg", `${sent} saved ${sent === 1 ? "response was" : "responses were"} sent to the server.`);
  if (dropped.length) setMsg("#gmsg", `${dropped.length} saved ${dropped.length === 1 ? "response was" : "responses were"} not accepted: ${dropped[0]}`, true);
  if (stop === "login") { showStudent(null); setMsg("#smsg", "Please sign in again to send your saved responses.", true); }
  updateOutbox(stop === "retry" ? "Could not reach the server yet. Will try again automatically." : "");
}
$("#sendnow").onclick = flush;

function netState() {
  const off = !navigator.onLine;
  const bar = $("#netbar");
  bar.classList.toggle("hidden", !off);
  bar.textContent = off ? "You are offline. You can still fill in the form. Responses are saved on this device and sent automatically when you are back online." : "";
  if (!off) { flush(); if (!studentName) initGoogle(); }
}
window.addEventListener("online", netState);
window.addEventListener("offline", netState);
document.addEventListener("visibilitychange", () => { if (!document.hidden) flush(); });
setInterval(flush, 60000);

/* ---------- Student sign in (Google) ---------- */
let gLoaded = false;
function initGoogle() {
  const g = CFG && CFG.google;
  if (!g || !g.clientId) { setMsg("#smsg", "Google sign-in is not set up yet. The site owner must set GOOGLE_CLIENT_ID.", true); return; }
  if (gLoaded) return;
  if (!navigator.onLine) { setMsg("#smsg", "You are offline. Connect to the internet to sign in. After you have signed in once on this device, the app works offline.", true); return; }
  const s = document.createElement("script");
  s.src = "https://accounts.google.com/gsi/client"; s.async = true;
  s.onload = () => {
    gLoaded = true;
    google.accounts.id.initialize({ client_id: g.clientId, callback: onCredential, hd: g.domain, auto_select: false });
    google.accounts.id.renderButton($("#gbtn"), { theme: "outline", size: "large", shape: "pill", text: "signin_with", width: 280 });
    setMsg("#smsg", "Only @" + g.domain + " accounts are accepted.");
  };
  s.onerror = () => { s.remove(); setMsg("#smsg", "Could not load Google sign-in. Check your internet connection.", true); };
  document.head.append(s);
}
async function onCredential(resp) {
  setMsg("#smsg", "Checking your account...");
  try {
    const r = await api("/api/student/google", { credential: resp.credential });
    showStudent(r.name, r.email);
  } catch (e) { setMsg("#smsg", e.message, true); }
}

function showStudent(name, email) {
  studentName = name || null;
  if (name) swap([$("#sgate")], $("#sform")); else swap([$("#sform")], $("#sgate"));
  if (name) {
    store.set("ua_who", { name, email });
    $("#swho").textContent = "Signed in as " + name + (email ? " (" + email + ")" : "");
    setMsg("#gmsg", "");
    if (!curGroup) fillOffices();
    fillPrograms();
    resetForm();
    flush();
  } else initGoogle();
  refreshChrome();
  updateOutbox();
}
$("#slogout").onclick = async () => {
  try { await api("/api/student/logout", {}); } catch (e) { /* offline: just forget it here */ }
  store.del("ua_who");
  try { google.accounts.id.disableAutoSelect(); } catch (e) { /* not loaded */ }
  showStudent(null);
  setMsg("#smsg", "You are signed out.");
};

/* ---------- Ratings (read-only for students) ---------- */
function renderRatings(d, cached) {
  $("#ratingsBody").innerHTML = d.groups.map((g) => `<h2 style="margin-top:18px;font-size:1.05rem">${esc(g.label)}</h2><div class="tablewrap"><table><thead><tr><th>Name</th><th>Responses</th><th>Average</th><th>Classification</th></tr></thead><tbody>` +
    g.items.map((o) => o.count
      ? `<tr><td style="white-space:normal">${esc(o.name)}</td><td>${o.count}</td><td>${o.average.toFixed(2)}</td><td style="color:${levelColor(o.average)};font-weight:700">${esc(o.level)}</td></tr>`
      : `<tr><td style="white-space:normal">${esc(o.name)}</td><td>0</td><td colspan="2" style="color:var(--muted)">No ratings yet</td></tr>`).join("") +
    `</tbody></table></div>`).join("");
  setMsg("#rmsg", (cached ? "You are offline. Showing the last ratings saved on this device. " : "") + "Updated " + new Date(d.asOf).toLocaleString() + ".");
}
async function loadRatings() {
  if (!studentName) { $("#ratingsBody").innerHTML = ""; return setMsg("#rmsg", "Sign in with your UA Google account on the Give feedback tab to see ratings.", false); }
  try { const d = await api("/api/ratings"); store.set("ua_ratings", d); renderRatings(d, false); }
  catch (e) {
    const c = store.get("ua_ratings");
    if (e.network && c) renderRatings(c, true);
    else if (e.status === 401) { showStudent(null); show("give"); setMsg("#smsg", "Your session ended. Please sign in again.", true); }
    else { $("#ratingsBody").innerHTML = ""; setMsg("#rmsg", e.message, true); }
  }
}

/* ---------- Administrator ---------- */
function showAdmin(name) {
  adminOn = !!name;
  refreshChrome();
  if (name) swap([$("#auth")], $("#dash")); else swap([$("#dash")], $("#auth"));
  if (name) loadDash(); else setMsg("#amsg", "");
}
$("#login").onclick = async () => {
  $("#login").disabled = true;
  try {
    await api("/api/admin/login", { username: $("#u").value.trim(), password: $("#p").value });
    $("#u").value = $("#p").value = "";
    showAdmin(true);
  } catch (e) { setMsg("#amsg", e.message, true); }
  finally { $("#login").disabled = false; }
};
$("#logout").onclick = async () => { try { await api("/api/admin/logout", {}); } catch (e) { /* ignore */ } showAdmin(null); };
$("#addAdmin").onclick = () => { $("#adminForm").classList.toggle("hidden"); setMsg("#nmsg", ""); };
$("#createAdmin").onclick = async () => {
  try {
    const r = await api("/api/admin/create", { username: $("#nu").value.trim(), password: $("#np").value });
    $("#nu").value = $("#np").value = "";
    setMsg("#nmsg", `Administrator “${r.name}” created.`);
  } catch (e) { setMsg("#nmsg", e.message, true); if (e.status === 401) showAdmin(null); }
};

async function loadDash() {
  $("#detail").classList.add("hidden");
  const box = $("#summary");
  try {
    const d = await api("/api/admin/summary");
    if (!d.total.count) { box.innerHTML = "<p class='msg'>No feedback yet. Responses appear here after students submit the form.</p>"; return; }
    const row = (name, count, avg, level, click) =>
      `<tr ${click ? `class="click" tabindex="0" data-o="${encodeURIComponent(name)}"` : ""}><td>${click ? "" : "<b>"}${esc(name)}${click ? "" : "</b>"}</td><td>${count}</td><td>${avg.toFixed(2)}</td><td style="color:${levelColor(avg)};font-weight:700">${esc(level)}</td></tr>`;
    box.innerHTML = `<table><thead><tr><th>Office or college</th><th>Responses</th><th>Average</th><th>Classification</th></tr></thead><tbody>` +
      d.offices.map((o) => row(o.office, o.count, o.average, o.level, true)).join("") +
      row("All feedback", d.total.count, d.total.average, d.total.level, false) +
      `</tbody></table><p class="msg">Select a row for details.</p>`;
    box.querySelectorAll("tr.click").forEach((tr) => {
      const go = () => loadDetail(decodeURIComponent(tr.dataset.o));
      tr.onclick = go; tr.onkeydown = (e) => { if (e.key === "Enter") go(); };
    });
  } catch (e) {
    if (e.status === 401) { showAdmin(null); setMsg("#amsg", "Your session ended. Please log in again.", true); }
    else box.innerHTML = `<p class="msg err">${esc(e.message)}</p>`;
  }
}

async function loadDetail(office) {
  const d = $("#detail");
  try {
    const x = await api("/api/admin/office?name=" + encodeURIComponent(office));
    const qs = x.questions.map((q) => `<tr><td style="white-space:normal">${esc(q.question)}</td><td>${q.mean.toFixed(2)}</td></tr>`).join("");
    const dist = x.distribution.map((l) => `<tr><td>${esc(l.level)}</td><td>${l.count}</td></tr>`).join("");
    const cm = x.comments.map((c) => `<div class="cm">${esc(c.comment)}<br><small>${new Date(c.t).toLocaleString()} · average ${c.average.toFixed(2)}</small></div>`).join("") || "<p class='msg'>No comments.</p>";
    d.classList.remove("hidden");
    d.innerHTML = `<h2>${esc(x.office)} (${x.count} ${x.count === 1 ? "response" : "responses"})</h2><p>Mean overall rating: <b>${x.overall.toFixed(2)}</b></p>
      <div class="tablewrap"><table><thead><tr><th>Question</th><th>Mean</th></tr></thead><tbody>${qs}</tbody></table></div>
      <div class="tablewrap" style="margin-top:12px"><table><thead><tr><th>Classification</th><th>Count</th></tr></thead><tbody>${dist}</tbody></table></div>
      <h2 style="margin-top:18px">Comments</h2>${cm}`;
    d.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) { d.classList.remove("hidden"); d.innerHTML = `<p class="msg err">${esc(e.message)}</p>`; }
}

/* ---------- Start up ---------- */
(async function init() {
  netState();
  try { await loadConfig(); }
  catch (e) { setMsg("#smsg", e.message, true); return; }
  fillOffices();
  try {
    const me = await api("/api/me");
    if (me.student) showStudent(me.student, me.email); else showStudent(null);
    if (me.admin) showAdmin(true);
  } catch (e) {
    const who = e.network && store.get("ua_who");
    if (who) showStudent(who.name, who.email);   // offline: keep working with the last signed-in student
    else { showStudent(null); setMsg("#smsg", e.message, true); }
  }
  updateOutbox();
})();

/* ---------- App features: background, install, QR, offline ---------- */
(function () {
  let deferred;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; $("#install").classList.add("show"); });
  $("#install").onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $("#install").classList.remove("show"); };
  window.addEventListener("appinstalled", () => $("#install").classList.remove("show"));
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("sw.js").catch(() => {});

  const url = location.origin + "/";
  const online = /^https?:$/.test(location.protocol);
  const cv = $("#qr"), note = $("#qrnote");
  if (!online) {
    $("#share").classList.add("hidden");
    note.textContent = "The QR code appears here once the site is online at its web address.";
    return;
  }
  try { drawQR(cv, makeQR(url), 6); note.textContent = "Scan to open: " + url; }
  catch (e) { note.textContent = "Link: " + url; }
  $("#copyLink").onclick = async () => { try { await navigator.clipboard.writeText(url); note.textContent = "Link copied."; } catch (e) { note.textContent = "Copy this link: " + url; } };
  $("#saveQr").onclick = () => { const a = document.createElement("a"); a.href = cv.toDataURL("image/png"); a.download = "ua-feedback-qr.png"; a.click(); };
})();
