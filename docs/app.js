/* An Gleann (Watty Graham's GAC Glen) fixtures, results and live scores.
   Fixtures come from fixtures.json (refreshed from Derry GAA and Ulster LGFA every two hours).
   Live data lives in Firebase Realtime Database under /live:
     matches/<id>   live games (several can run at once; /live/match is the older single-game slot)
     lineups/<team> team sheets
     fixtures/<id>  games the club adds itself
     venues/<key>   venue and map link set by the club for official games with a TBC venue
   Scorer logins are listed under /scorers. Admins (the main club admin plus anyone marked true under /admins)
   can change that list; only the main club admin can change /admins. */
(function () {
  "use strict";

  const TZ = "Europe/London";
  /* Matches the ?v= on app.js and styles.css in index.html and the number in version.json; bump all three together */
  const BUILD = "2026120203";
  const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  const CFG = window.GLEN_FIREBASE || null;
  const OWNER_UID = "huUQRRNXqbQIk0spwd1xrh2rDi43";
  /* Scorers set up directly in Firebase before the Manage scorers screen existed */
  const EARLIER_SCORERS = ["O1DlcvchPgTdWO4jDEgqVyvV5gl2", "h2kq4KzWhtfSpWFb7U10XC8kcWz2"];
  /* Made admins the first time the main club admin signs in after /admins exists in the rules */
  const FIRST_ADMINS = ["O1DlcvchPgTdWO4jDEgqVyvV5gl2"];

  let DATA = { updated: null, teams: [], games: [] };
  let TEAMS = {};
  /* teams in fixtures.json; DATA.teams adds the club's own teams from /live/teams after them */
  let BASE_TEAMS = [];
  const TEAM_GROUPS = ["Football", "Ladies football", "Camogie", "Hurling"];
  let LIVE = { lineups: {}, matches: [], extra: [], venues: {}, results: {}, reportKeys: {}, teams: [] };
  const REPORT_CACHE = {};
  let dataState = "loading";        // loading | ready | error
  let liveState = CFG ? "loading" : "off"; // off | loading | ready | error
  let db = null, auth = null, user = null, adderApp = null;
  let role = "none";                // none | checking | scorer | admin | owner | not-scorer
  let SCORERS = null, scorersBlocked = false, ADMINS = null, adminsBlocked = false, watchers = [];
  let serverOffset = 0, online = true, sheetKind = null;
  const now = function () { return Date.now() + serverOffset; };

  const VENUE_QUERY = {
    "Watty Graham Park": "Watty Graham Park, Maghera",
    "Owenbeg": "Owenbeg Derry GAA Centre of Excellence",
    "Slaughtneil": "Slaughtneil Robert Emmet's GAC",
    "Sean Dolans": "Sean Dolan's GAC Derry",
    "Doire Colmcille": "Doire Colmcille GAC",
    "Coleraine": "Eoghan Rua GAC Coleraine",
    "Magherafelt": "O'Donovan Rossa GAC Magherafelt",
    "Steelstown": "Steelstown Brian Og's GAC"
  };
  const HA = { H: "Home", A: "Away", N: "Neutral" };
  const KINDS = {
    pt:   { label: "Point",    flag: "White flag" },
    two:  { label: "2 points", flag: "Orange flag" },
    goal: { label: "Goal",     flag: "Green flag" }
  };
  /* Team-sheet layout: goalkeeper at the top, reading order 1 to 15 */
  const POS = [
    { n: 1,  pos: "Goalkeeper",           x: 50, y: 6 },
    { n: 2,  pos: "Right corner-back",    x: 17, y: 19 },
    { n: 3,  pos: "Full-back",            x: 50, y: 19 },
    { n: 4,  pos: "Left corner-back",     x: 83, y: 19 },
    { n: 5,  pos: "Right half-back",      x: 17, y: 35 },
    { n: 6,  pos: "Centre half-back",     x: 50, y: 35 },
    { n: 7,  pos: "Left half-back",       x: 83, y: 35 },
    { n: 8,  pos: "Midfield",             x: 31, y: 50 },
    { n: 9,  pos: "Midfield",             x: 69, y: 50 },
    { n: 10, pos: "Right half-forward",   x: 17, y: 65 },
    { n: 11, pos: "Centre half-forward",  x: 50, y: 65 },
    { n: 12, pos: "Left half-forward",    x: 83, y: 65 },
    { n: 13, pos: "Right corner-forward", x: 17, y: 81 },
    { n: 14, pos: "Full-forward",         x: 50, y: 81 },
    { n: 15, pos: "Left corner-forward",  x: 83, y: 81 }
  ];
  /* Squad numbers 1-30: each player keeps his number wherever he starts */
  const SQUAD_SIZE = 30;
  const SQUAD = Array.from({ length: SQUAD_SIZE }, function (_, i) { return i + 1; });
  /* Substitution icon: green arrow on, red arrow off */
  const SUB_SVG = '<svg class="subi" viewBox="0 0 24 24" aria-hidden="true"><path class="up" d="M8 20V5M3.5 9.5 8 5l4.5 4.5"/><path class="dn" d="M16 4v15m-4.5-4.5L16 19l4.5-4.5"/></svg>';

  /* ---------- helpers ---------- */
  const $ = function (sel, root) { return (root || document).querySelector(sel); };
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function londonToday() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }
  function addDays(iso, n) {
    const p = iso.split("-").map(Number);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10);
  }
  function daysBetween(a, b) {
    const pa = a.split("-").map(Number), pb = b.split("-").map(Number);
    return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
  }
  function asDate(iso) { const p = iso.split("-").map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2], 12)); }
  function fmtDate(iso, opts) { return new Intl.DateTimeFormat("en-GB", Object.assign({ timeZone: "UTC" }, opts)).format(asDate(iso)); }
  function londonOffset(ms) {
    const parts = {};
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit"
    }).formatToParts(new Date(ms)).forEach(function (p) { parts[p.type] = p.value; });
    const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return asUTC - Math.floor(ms / 1000) * 1000;
  }
  function londonToUTC(iso, hhmm) {
    const p = iso.split("-").map(Number), t = hhmm.split(":").map(Number);
    const naive = Date.UTC(p[0], p[1] - 1, p[2], t[0], t[1]);
    const guess = naive - londonOffset(naive);
    return new Date(naive - londonOffset(guess));
  }
  function points(score) { const m = /^(\d+)-(\d+)$/.exec(score || ""); return m ? (+m[1]) * 3 + (+m[2]) : null; }
  function outcome(g) {
    if (g.st === "walkover") return "wo";
    if (g.st === "conceded") return "conc";
    const a = points(g.us), b = points(g.them);
    if (a == null || b == null) return null;
    return a > b ? "w" : a < b ? "l" : "d";
  }
  function compLine(g) { return g.comp + (g.round ? " · " + g.round : ""); }
  function isFinal(g) { return /(^|· )Final$/.test(g.round || ""); }
  function teamName(id) { return TEAMS[id] ? TEAMS[id].name : "An Gleann"; }
  function relDay(today, iso) {
    const n = daysBetween(today, iso);
    if (n === 0) return "Today";
    if (n === 1) return "Tomorrow";
    if (n < 7) return "This " + fmtDate(iso, { weekday: "long" });
    return "In " + n + " days";
  }
  function flagSvg(kind) {
    return '<svg class="flag ' + kind + '" viewBox="0 0 24 24" aria-hidden="true">' +
      '<path class="pole" d="M5 2.5v19"/><rect class="cloth" x="6.5" y="3" width="14" height="10" rx="1"/></svg>';
  }
  function calendarUrl(team) {
    const base = location.host + location.pathname.replace(/[^/]*$/, "");
    return "webcal://" + base + "cal/" + (team === "all" ? "all" : team) + ".ics";
  }

  /* ---------- venues ---------- */
  function vkey(g) { return (g.d + "_" + g.team + "_" + g.opp).toLowerCase().replace(/[^a-z0-9]+/g, "-"); }
  function safeUrl(u) { return /^https:\/\/[^\s"'<>]+$/i.test(u || "") ? u : null; }
  function isTbc(v) { return !v || v === "TBC"; }
  /* Where a game is: the official venue, else what the club set for a TBC game, else a club game's own venue */
  function venueOf(g) {
    if (g.src === "club") return { name: isTbc(g.venue) ? "" : g.venue, url: safeUrl(g.map), typed: true };
    if (isTbc(g.venue)) {
      const o = (LIVE.venues || {})[vkey(g)];
      if (o && (o.name || o.url)) return { name: o.name || "", url: safeUrl(o.url), typed: true, set: true };
      return { name: "", url: null };
    }
    return { name: g.venue, url: null };
  }
  function venueHref(v) {
    if (v.url) return v.url;
    if (!v.name) return null;
    const q = v.typed ? v.name : (VENUE_QUERY[v.name] || v.name + " GAC");
    return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q);
  }
  function venueLink(g) {
    const v = venueOf(g), href = venueHref(v);
    if (!href) return "Venue TBC";
    return '<a href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(v.name || "Map") + "</a>";
  }
  function calLinks(g) {
    if (!g.t) return null;
    const start = londonToUTC(g.d, g.t);
    const end = new Date(start.getTime() + 90 * 60000);
    const gfmt = function (d) { return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); };
    const title = "An Gleann v " + g.opp + " (" + teamName(g.team) + ")";
    const v = venueOf(g);
    const details = compLine(g) + (v.url ? "\nMap: " + v.url : "") + "\nCheck for time or venue changes before you travel.";
    const loc = v.name ? (v.typed ? v.name : (VENUE_QUERY[v.name] || v.name)) : "";
    return {
      google: "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(title) +
        "&dates=" + gfmt(start) + "/" + gfmt(end) + "&details=" + encodeURIComponent(details) + "&location=" + encodeURIComponent(loc),
      outlook: "https://outlook.live.com/calendar/0/deeplink/compose?path=%2Fcalendar%2Faction%2Fcompose&rru=addevent&subject=" +
        encodeURIComponent(title) + "&startdt=" + encodeURIComponent(start.toISOString()) + "&enddt=" + encodeURIComponent(end.toISOString()) +
        "&body=" + encodeURIComponent(details) + "&location=" + encodeURIComponent(loc)
    };
  }

  /* ---------- live match maths ---------- */
  function phase(m) {
    const c = (m && m.clock) || {};
    return c.ft ? "ft" : c.h2 ? "2h" : c.ht ? "ht" : c.h1 ? "1h" : "pre";
  }
  function isActive(m) { const p = m ? phase(m) : "pre"; return p === "1h" || p === "ht" || p === "2h"; }
  function minuteAt(m, at) {
    const p = phase(m);
    if (p !== "1h" && p !== "2h") return null;
    const start = p === "1h" ? m.clock.h1 : m.clock.h2;
    return Math.max(1, Math.floor((at - start) / 60000) + 1);
  }
  function minLabel(min, half) {
    if (min == null) return "–";
    const hl = half || 30;
    return (min > hl ? hl + "+" + (min - hl) : String(min)) + "′";
  }
  function mmss(secs) { return Math.floor(secs / 60) + ":" + String(secs % 60).padStart(2, "0"); }
  function phaseLabel(m) {
    return { pre: "Before throw-in", "1h": "1st half", ht: "Half-time", "2h": "2nd half", ft: "Full-time" }[phase(m)];
  }
  /* Running match clock: m:ss from the half's throw-in, then added time past the set half length */
  function clockText(m) {
    const p = phase(m);
    if (p === "pre") return m.t ? "Throw-in " + m.t : "Starting soon";
    if (p === "ht") return "Half-time";
    if (p === "ft") return "Full-time";
    const start = p === "1h" ? m.clock.h1 : m.clock.h2;
    const secs = Math.max(0, Math.floor((now() - start) / 1000));
    const len = (m.half || 30) * 60;
    return secs < len ? mmss(secs) : mmss(len) + " +" + mmss(secs - len);
  }
  function tally(events, side) {
    let g = 0, p = 0;
    events.forEach(function (e) {
      if (e.side !== side || !KINDS[e.type]) return;
      if (e.type === "goal") g++; else p += e.type === "two" ? 2 : 1;
    });
    return { g: g, p: p, t: g * 3 + p };
  }
  function gp(s) { return s.g + "-" + s.p; }
  function playerTallies(events) {
    const out = {};
    events.forEach(function (e) {
      if (e.side !== "glen" || !e.player) return;
      const k = e.player;
      out[k] = out[k] || { g: 0, p: 0 };
      if (e.type === "goal") out[k].g++; else out[k].p += e.type === "two" ? 2 : 1;
    });
    return out;
  }
  function lineupFor(team) { return (LIVE.lineups && LIVE.lineups[team]) || { names: {}, start: {} }; }
  /* squad number starting in position pos (1-15); the same number unless the team sheet says otherwise */
  function startNo(lu, pos) { return (lu.start && lu.start[pos]) || pos; }
  function byAt(a, b) { return (a.at || 0) - (b.at || 0); }
  /* Who's on the pitch now: the starting 15 with this game's subs applied in order.
     field: position 1-15 -> { name, no, sub }; spare: everyone who could come on (squad not starting, then players taken off) */
  function lineupNow(m) {
    const lu = m.lineup ? readLineup(m.lineup) : lineupFor(m.team);
    const names = lu.names || {};
    const field = {}, starting = {};
    POS.forEach(function (p) {
      const no = startNo(lu, p.n);
      starting[no] = true;
      field[p.n] = { name: names[no] || "", no: no };
    });
    const offAt = {};
    (m.subs || []).slice().sort(byAt).forEach(function (s) {
      const cur = field[s.pos];
      if (!cur) return;
      const offName = cur.name || s.offName || "";
      if (offName) offAt[offName] = { no: cur.no, min: s.min, ht: s.ht };
      field[s.pos] = { name: s.onName || "", no: s.onNo || null, sub: true };
    });
    const onNow = {};
    POS.forEach(function (p) { if (field[p.n].name) onNow[field[p.n].name] = true; });
    const spare = [], seen = {};
    SQUAD.forEach(function (n) {
      const name = names[n];
      if (!name || starting[n] || onNow[name] || seen[name] || offAt[name]) return;
      seen[name] = true;
      spare.push({ name: name, no: n });
    });
    Object.keys(offAt).forEach(function (name) {
      if (onNow[name] || seen[name]) return;
      seen[name] = true;
      spare.push({ name: name, no: offAt[name].no, off: offAt[name] });
    });
    return { field: field, spare: spare };
  }
  function subMin(s, m) { return s.ht ? "HT" : minLabel(s.min, m.half); }
  /* Derry GAA and Ulster LGFA fixtures plus games the club adds itself */
  function allGames() {
    const key = function (g) { return g.d + "|" + String(g.opp || "").trim().toLowerCase(); };
    const official = {};
    DATA.games.forEach(function (g) { official[key(g)] = true; });
    const res = LIVE.results || {};
    const games = DATA.games.map(function (g) {
      const r = g.st === "fixture" ? res[vkey(g)] : null;
      return r && r.us && r.them ? Object.assign({}, g, { st: "result", us: r.us, them: r.them, clubScore: true }) : g;
    });
    return games.concat((LIVE.extra || []).filter(function (g) { return !official[key(g)]; }));
  }
  function readMatch(raw, id, path) {
    const evs = raw.events || {}, sbs = raw.subs || {};
    return Object.assign({}, raw, {
      id: id, path: path, clock: raw.clock || {},
      events: Object.keys(evs).map(function (k) { return Object.assign({}, evs[k], { id: k }); }),
      /* subs live apart from events so older copies of the page never count them as scores */
      subs: Object.keys(sbs).map(function (k) { return Object.assign({}, sbs[k], { id: k }); }).filter(function (s) { return s && s.pos; })
    });
  }
  function normaliseLive(v) {
    v = v || {};
    const matches = [];
    if (v.match && v.match.team) matches.push(readMatch(v.match, "legacy", "match"));
    const ms = v.matches || {};
    Object.keys(ms).forEach(function (k) { if (ms[k] && ms[k].team) matches.push(readMatch(ms[k], k, "matches/" + k)); });
    const xs = v.fixtures || {};
    const extra = Object.keys(xs).map(function (k) { return Object.assign({}, xs[k], { id: k, src: "club" }); })
      .filter(function (g) { return g.d && g.opp && g.team; });
    const ts = v.teams || {};
    const teams = Object.keys(ts).map(function (k) {
      return { id: k, name: String((ts[k] && ts[k].name) || "").trim(), group: (ts[k] && ts[k].group) || "Football", src: "club" };
    }).filter(function (t) { return t.name; }).sort(function (a, b) { return a.name.localeCompare(b.name); });
    return { lineups: readLineups(v.lineups), matches: matches, extra: extra, venues: v.venues || {}, results: v.results || {}, reportKeys: v.reportKeys || {}, teams: teams };
  }
  /* official teams first, then teams the club has added (skipping any with the same name as an official one) */
  function syncTeams() {
    const taken = {};
    BASE_TEAMS.forEach(function (t) { taken[t.name.toLowerCase()] = true; });
    DATA.teams = BASE_TEAMS.concat((LIVE.teams || []).filter(function (t) { return !taken[t.name.toLowerCase()]; }));
    TEAMS = {};
    DATA.teams.forEach(function (t) { TEAMS[t.id] = t; });
    if (dataState === "ready") buildPicker();
  }
  function isClubTeam(id) { return !!(TEAMS[id] && TEAMS[id].src === "club"); }
  function teamByName(name) {
    const n = String(name || "").trim().toLowerCase();
    return DATA.teams.filter(function (t) { return t.name.toLowerCase() === n; })[0] || null;
  }
  /* Team sheets are stored as n1..n30 = squad names and p1..p15 = squad number starting in that position
     (left out when it's the same number, so older sheets with just n1..n26 still read the same) */
  function readLineups(raw) {
    const out = {};
    Object.keys(raw || {}).forEach(function (team) { out[team] = readLineup(raw[team]); });
    return out;
  }
  function readLineup(src) {
    const lu = { names: {}, start: {} };
    Object.keys(src || {}).forEach(function (k) {
      const mt = /^([np]?)(\d+)$/.exec(k);
      if (!mt || !src[k]) return;
      if (mt[1] === "p") { const no = +src[k]; if (no >= 1 && no <= SQUAD_SIZE) lu.start[mt[2]] = no; }
      else lu.names[mt[2]] = String(src[k]);
    });
    return lu;
  }
  function matchById(id) { return LIVE.matches.filter(function (m) { return m.id === id; })[0] || null; }
  function phaseRank(m) { return { "1h": 0, "2h": 0, ht: 0, pre: 1, ft: 2 }[phase(m)]; }
  /* Games shown on the Live tab: everything for scorers; viewers stop seeing a game 6 hours after full-time */
  function liveMatches() {
    const cutoff = now() - 6 * 3600 * 1000;
    return LIVE.matches.filter(function (m) { return canScore() || !(m.clock.ft && m.clock.ft < cutoff); })
      .sort(function (a, b) {
        return phaseRank(a) - phaseRank(b) || (a.d + (a.t || "")).localeCompare(b.d + (b.t || "")) || String(a.id).localeCompare(String(b.id));
      });
  }

  /* ---------- state ---------- */
  const state = { tab: "fixtures", team: "all", mid: null, showSetup: false };
  let tabChosen = false;
  try {
    const saved = localStorage.getItem("glen-team");
    if (saved) state.team = saved;
    const t = sessionStorage.getItem("glen-tab");
    if (t === "results" || t === "live" || t === "fixtures") { state.tab = t; tabChosen = true; }
  } catch (e) {}
  if (!tabChosen && (location.hash === "#results" || location.hash === "#live")) { state.tab = location.hash.slice(1); tabChosen = true; }
  function canScore() { return !!user && (role === "owner" || role === "admin" || role === "scorer"); }
  /* admins (and the main club admin) manage scorers; only the main club admin makes or removes admins */
  function isAdmin() { return !!user && (role === "owner" || role === "admin"); }
  function isMainAdmin() { return !!user && role === "owner"; }
  function adminIds() {
    const out = {};
    out[OWNER_UID] = true;
    Object.keys(ADMINS || {}).forEach(function (id) { if (ADMINS[id] === true) out[id] = true; });
    return out;
  }

  /* ---------- shell ---------- */
  const app = $("#app");
  app.innerHTML =
    '<div class="top">' +
    '<header class="hero"><img class="hero-photo" src="header.webp" alt="" width="1320" height="558">' +
    '<div class="hero-in"><img class="hero-crest" src="crest.jpg" alt="Watty Graham\'s GAC An Gleann crest" width="76" height="76">' +
    '<div><p class="club">Watty Graham\'s GAC An Gleann</p><h1>Fixtures &amp; results</h1><p class="irish">Machaire Rátha · Doire</p></div></div></header>' +
    '<div class="controls"><div class="tabs" role="tablist" aria-label="View">' +
    '<button type="button" role="tab" id="tab-fixtures" data-tab="fixtures">Fixtures <span class="n" id="n-fixtures"></span></button>' +
    '<button type="button" role="tab" id="tab-results" data-tab="results">Results <span class="n" id="n-results"></span></button>' +
    '<button type="button" role="tab" id="tab-live" data-tab="live"><span class="dot" id="live-dot" hidden></span>Live</button>' +
    '</div><div class="picker" id="picker"><label for="team">Team</label><select id="team"><option value="all">All teams</option></select></div></div>' +
    "</div>" +
    '<section id="next" class="panel next" aria-label="Next game" hidden></section>' +
    '<main id="view" role="tabpanel"><div class="list"><div class="empty">Loading fixtures…</div></div></main>' +
    '<footer><p>Official fixtures and results from <a href="https://derry.clubandcounty.com/clubs/glen-watty-grahams/" target="_blank" rel="noopener">Derry GAA</a> ' +
    'and <a href="https://ulsterladiesgaelic.com/fixtures/" target="_blank" rel="noopener">Ulster LGFA</a>. ' +
    'Games marked "Added by club", venues set by the club and live scores are entered by the club. Throw-in times and venues can change, so check before you travel.</p>' +
    '<p id="updated"></p><div class="foot-actions" id="foot-actions"></div></footer>';

  const sheet = document.createElement("div");
  sheet.className = "sheet";
  sheet.hidden = true;
  document.body.appendChild(sheet);
  const toastEl = document.createElement("div");
  toastEl.className = "toast";
  toastEl.setAttribute("role", "status");
  toastEl.hidden = true;
  document.body.appendChild(toastEl);
  let toastTimer = null;
  function toast(msg, sticky) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3500);
  }

  function buildPicker() {
    const select = $("#team");
    let html = '<option value="all">All teams</option>';
    const groups = [];
    DATA.teams.forEach(function (t) { if (groups.indexOf(t.group) < 0) groups.push(t.group); });
    groups.forEach(function (gr) {
      html += '<optgroup label="' + esc(gr) + '">';
      DATA.teams.forEach(function (t) { if (t.group === gr) html += '<option value="' + esc(t.id) + '">' + esc(t.name) + "</option>"; });
      html += "</optgroup>";
    });
    select.innerHTML = html;
    if (state.team !== "all" && !TEAMS[state.team] && liveState !== "loading") state.team = "all";
    select.value = TEAMS[state.team] ? state.team : "all";
  }

  /* ---------- fixtures & results ---------- */
  function split(today) {
    const mine = allGames().filter(function (g) { return state.team === "all" || g.team === state.team; });
    const upcoming = mine.filter(function (g) { return g.st === "fixture" && g.d >= today; })
      .sort(function (a, b) { return (a.d + (a.t || "")).localeCompare(b.d + (b.t || "")); });
    const past = mine.filter(function (g) { return !(g.st === "fixture" && g.d >= today); })
      .sort(function (a, b) { return (b.d + (b.t || "")).localeCompare(a.d + (a.t || "")); });
    return { upcoming: upcoming, past: past };
  }
  function eyebrow(g, showWinners) {
    let h = '<p class="eyebrow">' + esc(teamName(g.team));
    if (g.src === "club") h += ' <span class="chip club">Added by club</span>';
    if (g.clubScore) h += ' <span class="chip club">Club score</span>';
    if (isFinal(g)) {
      const o = outcome(g);
      h += ' <span class="chip final">' + (showWinners && (o === "w" || o === "wo") ? "Winners" : "Final") + "</span>";
    }
    return h + "</p>";
  }
  function fixtureRow(g) {
    const cal = calLinks(g);
    return '<article class="game"><div class="body">' + eyebrow(g, false) +
      '<h3>An Gleann <span class="v">v</span> ' + esc(g.opp) + "</h3>" +
      '<p class="comp">' + esc(compLine(g)) + "</p>" +
      '<p class="meta"><time>' + esc(g.t || "Time TBC") + '</time><span aria-hidden="true">·</span>' + venueLink(g) +
      ' <span class="chip ha">' + HA[g.ha] + "</span></p>" +
      (cal ? '<p class="cal">Add to calendar: <a href="' + esc(cal.google) + '" target="_blank" rel="noopener">Google</a><a href="' + esc(cal.outlook) + '" target="_blank" rel="noopener">Outlook</a></p>' : "") +
      xtools(g) + vtools(g) + "</div></article>";
  }
  function resultRow(g) {
    const o = outcome(g);
    let score;
    if (o === "wo") score = '<div class="score"><span class="res wo" title="Walkover">W/O</span></div>';
    else if (o === "conc") score = '<div class="score"><span class="res conc" title="Conceded">Conc</span></div>';
    else if (o) {
      const label = { w: "Win", l: "Loss", d: "Draw" }[o];
      score = '<div class="score"><span class="res ' + o + '" title="' + label + '" aria-label="' + label + '">' + o.toUpperCase() + "</span>" +
        '<span class="us">' + esc(g.us) + '<span class="tot">(' + points(g.us) + ")</span></span>" +
        '<span class="them">' + esc(g.them) + '<span class="tot">(' + points(g.them) + ")</span></span></div>";
    } else score = '<div class="score"><span class="pending">Result to come</span></div>';
    return '<article class="game"><div class="body">' + eyebrow(g, true) +
      '<h3>An Gleann <span class="v">v</span> ' + esc(g.opp) + "</h3>" +
      '<p class="comp">' + esc(compLine(g)) + "</p>" +
      '<p class="meta">' + (g.t ? "<time>" + esc(g.t) + '</time><span aria-hidden="true">·</span>' : "") + venueLink(g) +
      ' <span class="chip ha">' + HA[g.ha] + "</span>" +
      (g.note ? '<span aria-hidden="true">·</span><span>' + esc(g.note) + "</span>" : "") + "</p>" +
      rtools(g, o) + xtools(g) + "</div>" + score + "</article>";
  }
  function rtools(g, o) {
    const key = gameReportKey(g);
    if (LIVE.reportKeys && LIVE.reportKeys[key]) return '<p class="rtools"><button type="button" class="linkbtn" data-act="report" data-key="' + esc(key) + '">Match centre</button></p>';
    if (o === "w" || o === "l" || o === "d") return '<p class="rtools"><button type="button" class="linkbtn" data-act="ggraphic" data-key="' + esc(key) + '">Result graphic</button></p>';
    return "";
  }
  function xtools(g) {
    if (g.src !== "club" || !canScore()) return "";
    return '<p class="btnrow xtools"><button type="button" class="linkbtn" data-act="xedit" data-id="' + esc(g.id) + '">' +
      (g.st === "fixture" ? "Edit" : "Edit or add result") + '</button><button type="button" class="linkbtn danger" data-act="xrm" data-id="' + esc(g.id) + '">Remove</button></p>';
  }
  /* Scorers can set the venue and map link on official games whose venue is still TBC */
  function vtools(g) {
    if (g.src === "club" || !isTbc(g.venue) || !canScore()) return "";
    const set = venueOf(g).set;
    return '<p class="btnrow xtools"><button type="button" class="linkbtn" data-act="venue" data-key="' + esc(vkey(g)) + '">' +
      (set ? "Change venue" : "Set venue") + "</button></p>";
  }
  function groupByDate(list, rowFn) {
    let html = "", last = null;
    list.forEach(function (g) {
      if (g.d !== last) { html += '<div class="daterow">' + esc(fmtDate(g.d, { weekday: "long", day: "numeric", month: "long" })) + "</div>"; last = g.d; }
      html += rowFn(g);
    });
    return '<div class="list">' + html + "</div>";
  }
  function teamLabel() { return state.team === "all" ? "An Gleann" : teamName(state.team); }

  /* London wall-clock date and time -> moment in time (ms), whatever the clocks are doing */
  function londonMs(iso, hhmm) {
    const p = iso.split("-").map(Number), t = hhmm.split(":").map(Number);
    const guess = Date.UTC(p[0], p[1] - 1, p[2], t[0], t[1]);
    const parts = {};
    new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(guess)).forEach(function (x) { parts[x.type] = +x.value; });
    const shown = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    return guess - (shown - guess);
  }
  function countdownHtml(at) {
    const ms = at - Date.now();
    if (ms <= 0) return '<span class="cd-now">Throw-in time</span>';
    const mins = Math.ceil(ms / 60000);
    const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
    const seg = function (n, one, many) { return '<span class="cd-seg"><b>' + n + "</b>" + (n === 1 ? one : many) + "</span>"; };
    return '<span class="cd-label">Throw-in in</span>' +
      (d ? seg(d, "day", "days") : "") + (d || h ? seg(h, "hr", "hrs") : "") + seg(m, "min", "mins");
  }
  function agoText(today, iso) {
    const n = daysBetween(iso, today);
    if (n <= 0) return "Today";
    if (n === 1) return "Yesterday";
    if (n < 7) return n + " days ago";
    return fmtDate(iso, { day: "numeric", month: "short" });
  }

  function renderNext(today, upcoming, past) {
    const el = $("#next");
    if (state.tab !== "fixtures") { el.hidden = true; el.innerHTML = ""; return; }
    const g = upcoming[0];
    if (!g) { renderLast(today, past || []); return; }
    el.className = "panel next";
    el.setAttribute("aria-label", "Next game");
    const cal = calLinks(g);
    const v = venueOf(g), href = venueHref(v);
    const at = g.t ? londonMs(g.d, g.t) : null;
    el.innerHTML =
      '<div class="kicker"><span>Next up</span><span class="count">' + esc(relDay(today, g.d)) + "</span>" + (isFinal(g) ? "<span>Final</span>" : "") + "</div>" +
      '<p class="team">' + esc(teamName(g.team)) + " · " + HA[g.ha] + "</p>" +
      '<h2 class="matchup">An Gleann<span class="v">v</span>' + esc(g.opp) + "</h2>" +
      '<p class="when">' + esc(g.t || "Time TBC") + " <span>· " + esc(fmtDate(g.d, { weekday: "long", day: "numeric", month: "long" })) + "</span></p>" +
      (at ? '<p class="countdown" data-countdown="' + at + '">' + countdownHtml(at) + "</p>" : "") +
      '<p class="comp">' + esc(compLine(g)) + " · " + esc(v.name || (href ? "Venue on map" : "Venue TBC")) + "</p>" +
      '<div class="actions">' +
      (cal ? '<a class="btn primary" href="' + esc(cal.google) + '" target="_blank" rel="noopener">Add to Google Calendar</a>' +
        '<a class="btn" href="' + esc(cal.outlook) + '" target="_blank" rel="noopener">Outlook</a>' : "") +
      (href ? '<a class="btn" href="' + esc(href) + '" target="_blank" rel="noopener">Directions</a>' : "") +
      "</div>";
    el.hidden = false;
  }
  /* nothing coming up: the most recent result takes the spotlight instead */
  function renderLast(today, past) {
    const el = $("#next");
    const g = past.filter(function (x) { return !!outcome(x); })[0];
    if (!g) { el.hidden = true; el.innerHTML = ""; return; }
    const o = outcome(g);
    const a = points(g.us), b = points(g.them);
    const by = a != null && b != null ? Math.abs(a - b) : 0;
    const verdict = o === "w" ? "An Gleann won by " + by + (by === 1 ? " point" : " points")
      : o === "l" ? "An Gleann lost by " + by + (by === 1 ? " point" : " points")
      : o === "d" ? "A draw" : o === "wo" ? "An Gleann win on a walkover" : "Game conceded";
    const key = gameReportKey(g);
    const tool = LIVE.reportKeys && LIVE.reportKeys[key]
      ? '<button type="button" class="btn primary" data-act="report" data-key="' + esc(key) + '">Match centre</button>'
      : (o === "w" || o === "l" || o === "d") ? '<button type="button" class="btn primary" data-act="ggraphic" data-key="' + esc(key) + '">Result graphic</button>' : "";
    const side = function (cls, name, sc) {
      return '<div class="side ' + cls + '"><span class="nm">' + esc(name) + "</span>" +
        (sc ? '<span class="sc">' + esc(sc) + '</span><span class="tt">' + points(sc) + " pts</span>" : "") + "</div>";
    };
    el.className = "panel next spot";
    el.setAttribute("aria-label", "Latest result");
    el.innerHTML =
      '<div class="kicker"><span>Latest result</span><span class="count">' + esc(agoText(today, g.d)) + "</span>" + (isFinal(g) ? "<span>Final</span>" : "") + "</div>" +
      '<p class="team">' + esc(teamName(g.team)) + " · " + HA[g.ha] + "</p>" +
      '<div class="sides">' + side("glen", "An Gleann", (o === "w" || o === "l" || o === "d") ? g.us : "") +
      '<span class="vs">v</span>' + side("opp", g.opp, (o === "w" || o === "l" || o === "d") ? g.them : "") + "</div>" +
      '<p class="verdict ' + o + '">' + esc(verdict) + "</p>" +
      '<p class="comp">' + esc(compLine(g)) + " · " + esc(fmtDate(g.d, { weekday: "long", day: "numeric", month: "long" })) + "</p>" +
      '<div class="actions">' + tool + '<button type="button" class="btn" data-tab="results">All results</button></div>';
    el.hidden = false;
  }

  function subscribeHtml() {
    if (state.team !== "all" && isClubTeam(state.team)) {
      return '<section class="subscribe" aria-label="Calendar"><h2>Team calendar</h2><p>' + esc(teamName(state.team)) +
        " is a team the club added, so it doesn't have a calendar to subscribe to yet. Its games show here.</p></section>";
    }
    const url = calendarUrl(state.team);
    const google = "https://calendar.google.com/calendar/render?cid=" + encodeURIComponent(url);
    const who = state.team === "all" ? "every An Gleann team" : "An Gleann " + teamName(state.team);
    return '<section class="subscribe" aria-label="Subscribe to a calendar">' +
      "<h2>Subscribe to a team calendar</h2>" +
      "<p>Get fixtures for " + esc(who) + " in your calendar. It keeps itself up to date, including time and venue changes. Pick a team above first if you only want one.</p>" +
      '<div class="btnrow"><a href="' + esc(url) + '">iPhone, Mac or Outlook</a><a href="' + esc(google) + '" target="_blank" rel="noopener">Google Calendar</a></div>' +
      "</section>";
  }

  function fixturesHtml(s, today) {
    let html;
    if (!s.upcoming.length) {
      html = '<div class="list"><div class="empty"><strong>No fixtures for ' + esc(teamLabel()) + " yet</strong>New games appear here once Derry GAA or Ulster LGFA publish them. Recent games are under Results.</div></div>";
    } else {
      const next = s.upcoming[0];
      const rest = s.upcoming.slice(1);
      /* the next game sits in the green panel; its venue button lives here so scorers can still reach it */
      const nextTools = vtools(next) || xtools(next);
      html = nextTools ? '<div class="nexttools"><span>Next up: An Gleann v ' + esc(next.opp) + "</span>" + nextTools + "</div>" : "";
      if (!rest.length) html += '<p class="record">That is the only ' + esc(teamLabel()) + " fixture published so far.</p>";
      else {
        const weekEnd = addDays(today, 7);
        const soon = rest.filter(function (g) { return g.d <= weekEnd; });
        const later = rest.filter(function (g) { return g.d > weekEnd; });
        const n = function (k) { return k + (k === 1 ? " game" : " games"); };
        if (soon.length) html += '<section class="section"><h2>Also this week <small>' + n(soon.length) + "</small></h2>" + groupByDate(soon, fixtureRow) + "</section>";
        if (later.length) html += '<section class="section"><h2>Later <small>' + n(later.length) + "</small></h2>" + groupByDate(later, fixtureRow) + "</section>";
      }
    }
    const add = canScore() ? '<div class="btnrow"><button type="button" class="pbtn" data-act="xadd">Add a game</button><button type="button" class="linkbtn" data-act="teams">Club teams</button><p class="hint">For games Derry GAA and Ulster LGFA don\'t list: camogie, challenge games, tournaments.</p></div>' : "";
    return add + html + subscribeHtml();
  }
  function resultsHtml(s) {
    if (!s.past.length) return '<div class="list"><div class="empty"><strong>No results for ' + esc(teamLabel()) + " yet</strong>Scores appear here after each game.</div></div>";
    let w = 0, l = 0, d = 0;
    s.past.forEach(function (g) { const o = outcome(g); if (o === "w" || o === "wo") w++; else if (o === "l" || o === "conc") l++; else if (o === "d") d++; });
    return '<section class="section"><h2>' + esc(teamLabel()) + " results <small>since " +
      esc(fmtDate(s.past[s.past.length - 1].d, { day: "numeric", month: "short" })) + "</small></h2>" +
      '<p class="record">Played <b>' + (w + l + d) + "</b> · Won <b>" + w + "</b> · Drawn <b>" + d + "</b> · Lost <b>" + l + "</b></p>" +
      groupByDate(s.past, resultRow) + "</section>";
  }

  /* ---------- live tab ---------- */
  const PITCH_SVG =
    '<svg class="lines" viewBox="0 0 90 130" preserveAspectRatio="none" aria-hidden="true">' +
    '<rect x="0.6" y="0.6" width="88.8" height="128.8"/>' +
    '<line x1="0" y1="13" x2="90" y2="13"/><line x1="0" y1="20" x2="90" y2="20"/><line x1="0" y1="45" x2="90" y2="45"/>' +
    '<line x1="0" y1="65" x2="90" y2="65"/>' +
    '<line x1="0" y1="85" x2="90" y2="85"/><line x1="0" y1="110" x2="90" y2="110"/><line x1="0" y1="117" x2="90" y2="117"/>' +
    '<rect x="38" y="0" width="14" height="4.5"/><rect x="35.5" y="0" width="19" height="13"/>' +
    '<rect x="38" y="125.5" width="14" height="4.5"/><rect x="35.5" y="117" width="19" height="13"/>' +
    '<path d="M32 20 A13 13 0 0 0 58 20"/><path d="M32 110 A13 13 0 0 1 58 110"/>' +
    '<path class="arc2" d="M5 0 A40 40 0 0 0 85 0"/><path class="arc2" d="M5 130 A40 40 0 0 1 85 130"/>' +
    "</svg>";

  function nextGameLine() {
    const today = londonToday();
    const g = allGames().filter(function (x) { return x.st === "fixture" && x.d >= today; })
      .sort(function (a, b) { return (a.d + (a.t || "")).localeCompare(b.d + (b.t || "")); })[0];
    if (!g) return "Scores appear here while An Gleann are playing.";
    return "Next game: " + esc(teamName(g.team)) + " v " + esc(g.opp) + ", " + esc(relDay(today, g.d).toLowerCase()) +
      (g.t ? " at " + esc(g.t) : "") + ". Follow the score here while it's on.";
  }

  /* Club jerseys for the pitch, seen from the back: outfield green with the gold band, gold shoulder stripes, white collar and cuffs; goalkeeper yellow with a black collar. No sponsor or maker logos. */
  const JPATH = "M37 5C42 9.5 58 9.5 63 5L80 10L98 33L86 44L78 36L78 91Q50 95 22 91L22 36L14 44L2 33L20 10Z";
  function mirror(pts) { return pts.map(function (p) { return [100 - p[0], p[1]]; }); }
  function poly(pts) { return pts.map(function (p) { return p[0] + " " + p[1]; }).join(" "); }
  const STRIPE_L1 = [[37, 9.5], [21.2, 14.3], [5.4, 35.8]], STRIPE_L2 = [[37, 13.3], [22.6, 18], [8.6, 38.8]];
  const CUFF_L = [[2, 33], [14, 44], [17.6, 40.2], [5.6, 29.2]];
  const JERSEY_DEFS =
    '<svg class="jdefs" aria-hidden="true" focusable="false" width="0" height="0" style="position:absolute;overflow:hidden">' +
    '<defs><clipPath id="jbody"><path d="' + JPATH + '"/></clipPath>' +
    /* outfield: green, gold band across the back, gold shoulder stripes, white collar and cuffs */
    '<symbol id="jer-out" viewBox="0 0 100 96">' +
    '<path d="' + JPATH + '" fill="#2E9E46"/>' +
    '<g clip-path="url(#jbody)">' +
    '<rect x="22" y="39" width="56" height="15" fill="#F2B51F"/>' +
    '<g fill="none" stroke="#F2B51F" stroke-width="2.4" stroke-linejoin="round">' +
    '<polyline points="' + poly(STRIPE_L1) + '"/><polyline points="' + poly(STRIPE_L2) + '"/>' +
    '<polyline points="' + poly(mirror(STRIPE_L1)) + '"/><polyline points="' + poly(mirror(STRIPE_L2)) + '"/></g>' +
    '<polygon points="' + poly(CUFF_L) + '" fill="#FFFFFF"/><polygon points="' + poly(mirror(CUFF_L)) + '" fill="#FFFFFF"/>' +
    '<path d="M35 3.5C42 12 58 12 65 3.5" fill="none" stroke="#FFFFFF" stroke-width="5"/></g>' +
    '<path d="' + JPATH + '" fill="none" stroke="#08361C" stroke-width="2.2" stroke-linejoin="round"/></symbol>' +
    /* goalkeeper: yellow with a black band round the collar */
    '<symbol id="jer-gk" viewBox="0 0 100 96">' +
    '<path d="' + JPATH + '" fill="#F7D21B"/>' +
    '<g clip-path="url(#jbody)"><path d="M35 3.5C42 12 58 12 65 3.5" fill="none" stroke="#111111" stroke-width="6"/></g>' +
    '<path d="' + JPATH + '" fill="none" stroke="#4A3B00" stroke-width="2.2" stroke-linejoin="round"/></symbol>' +
    "</defs></svg>";
  function jerseySvg(no, gk) {
    const n = String(no == null ? "" : no);
    const fs = n.length > 1 ? 36 : 40;
    return '<svg class="jsvg" viewBox="0 0 100 96" aria-hidden="true" focusable="false"><use href="#' + (gk ? "jer-gk" : "jer-out") + '"/>' +
      '<text x="50" y="' + (gk ? 68 : 69) + '" text-anchor="middle" font-size="' + fs + '" class="' + (gk ? "jn gk" : "jn") + '">' + n + "</text></svg>";
  }

  function pitchHtml(m) {
    const now = lineupNow(m);
    const tallies = playerTallies(m.events);
    const slots = POS.map(function (p) {
      const s = now.field[p.n];
      const t = s.name && tallies[s.name];
      const no = s.no || p.n;
      return '<div class="slot' + (s.sub ? " in" : "") + '" style="left:' + p.x + "%;top:" + p.y + '%">' +
        '<span class="jer"' + (s.sub ? ' title="Came on as a sub"' : "") + ">" + jerseySvg(no, p.n === 1) +
        (s.sub ? '<span class="inb" aria-hidden="true">↑</span>' : "") + '<span class="sr">No. ' + no + (s.sub ? ", came on as a sub" : "") + ", </span></span>" +
        '<span class="nm">' + (s.name ? esc(s.name) : '<span class="tbc">' + esc(p.pos) + "</span>") + "</span>" +
        (t ? '<span class="tl" title="Scored ' + gp(t) + '">' + gp(t) + "</span>" : "") + "</div>";
    }).join("");
    const bench = now.spare.map(function (s) {
      const t = tallies[s.name];
      return "<li" + (s.off ? ' class="out"' : "") + ">" + (s.no ? "<b>" + s.no + "</b>" : "") + esc(s.name) +
        (t ? '<span class="tl">' + gp(t) + "</span>" : "") +
        (s.off ? '<span class="offm">off ' + (s.off.ht ? "HT" : minLabel(s.off.min, m.half)) + "</span>" : "") + "</li>";
    }).join("");
    return JERSEY_DEFS + '<div class="pitch" role="img" aria-label="' + esc(teamName(m.team)) + ' team on the pitch">' + PITCH_SVG + slots + "</div>" +
      (bench ? '<ul class="subs" aria-label="Bench">' + bench + "</ul>" : "");
  }

  function legendHtml() {
    return '<p class="legend">' +
      "<span>" + flagSvg("pt") + "Point, 1</span>" +
      "<span>" + flagSvg("two") + "From outside the arc, 2</span>" +
      "<span>" + flagSvg("goal") + "Goal, 3</span>" +
      "<span>" + SUB_SVG + "Sub</span></p>";
  }

  /* Two-sided list: An Gleann's scores and subs on the left, the opposition's on the right, minute and running score down the middle */
  function feedHtml(m, readonly) {
    const subs = m.subs || [];
    if (!m.events.length && !subs.length) return '<div class="list"><div class="empty">No scores yet. An Gleann\'s scores show on the left and ' + esc(m.opp) + "'s on the right, with the scorer and the umpire's flag.</div></div>";
    const items = m.events.map(function (e) { return { k: "score", e: e, at: e.at }; })
      .concat(subs.map(function (s) { return { k: "sub", e: s, at: s.at }; }))
      .sort(byAt);
    const g = { g: 0, p: 0 }, o = { g: 0, p: 0 };
    items.forEach(function (it) {
      if (it.k !== "score") return;
      const s = it.e.side === "glen" ? g : o;
      if (it.e.type === "goal") s.g++; else s.p += it.e.type === "two" ? 2 : 1;
      it.run = gp(g) + "<i>–</i>" + gp(o);
    });
    items.reverse();
    const scorer = canScore() && !readonly, mid = ' data-mid="' + esc(m.id) + '"';
    let html = '<div class="fr fhead"><span class="fs glen">An Gleann</span><span class="fm">Min</span><span class="fs opp">' + esc(m.opp) + "</span></div>";
    let lastHalf = null;
    items.forEach(function (it) {
      const e = it.e;
      const half = e.half === 2 ? 2 : 1;
      if (half !== lastHalf) { html += '<div class="daterow">' + (half === 2 ? "Second half" : "First half") + "</div>"; lastHalf = half; }
      const side = it.k === "sub" ? "glen" : e.side === "glen" ? "glen" : "opp";
      let body, rm = "";
      if (it.k === "sub") {
        body = '<span class="subn"><span class="on"><span class="sr">On: </span>' + esc(e.onName || "Sub") + "</span>" +
          '<span class="off"><span class="sr">off: </span>' + esc(e.offName || "No. " + e.pos) + "</span></span>" + SUB_SVG;
        if (scorer) rm = '<button type="button" class="xbtn" data-act="rmsub"' + mid + ' data-id="' + esc(e.id) + '" aria-label="Remove this sub">✕</button>';
      } else {
        const k = KINDS[e.type] || KINDS.pt;
        body = '<span class="nm">' + '<span class="sr">' + k.label + ", </span>" + (e.player ? esc(e.player) : '<span class="anon">' + k.label + "</span>") + "</span>" + flagSvg(e.type);
        if (scorer) rm = '<button type="button" class="xbtn" data-act="rm"' + mid + ' data-id="' + esc(e.id) + '" aria-label="Remove this score">✕</button>';
      }
      const cell = '<div class="fs ' + side + '">' + rm + body + "</div>";
      const centre = '<div class="fm"><b>' + (it.k === "sub" ? subMin(e, m) : minLabel(e.min, m.half)) + "</b>" + (it.run ? "<span>" + it.run + "</span>" : "") + "</div>";
      html += '<div class="fr is-' + it.k + (it.k === "score" ? " k-" + e.type : "") + '">' +
        (side === "glen" ? cell + centre + '<div class="fs"></div>' : '<div class="fs"></div>' + centre + cell) + "</div>";
    });
    return '<div class="list feed">' + html + "</div>";
  }

  /* Upcoming games (yesterday to a week ahead) not already live */
  function setupCandidates() {
    const today = londonToday();
    const liveKeys = {}, liveIds = {};
    LIVE.matches.forEach(function (m) { if (m.gkey) liveKeys[m.gkey] = true; if (m.gid) liveIds[m.gid] = true; });
    return allGames().filter(function (g) {
      return g.st === "fixture" && g.d >= addDays(today, -1) && g.d <= addDays(today, 7) && !(g.src === "club" ? liveIds[g.id] : liveKeys[vkey(g)]);
    })
      .sort(function (a, b) { return (a.d + (a.t || "")).localeCompare(b.d + (b.t || "")); });
  }

  function setupHtml(another) {
    const c = setupCandidates();
    const opts = c.map(function (g, i) {
      return '<option value="' + i + '">' + esc(teamName(g.team)) + " v " + esc(g.opp) + " · " + esc(fmtDate(g.d, { weekday: "short", day: "numeric", month: "short" })) + (g.t ? " " + esc(g.t) : "") + "</option>";
    }).join("") + '<option value="other">Another game (challenge or friendly)</option>';
    const teamOpts = DATA.teams.map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + "</option>"; }).join("");
    return '<section class="scorer" aria-label="Set up a live game">' +
      '<div class="scorer-head"><h2>' + (another ? "Start another live game" : "Start a live game") + '</h2><p class="hint">Only signed-in scorers see these controls</p></div>' +
      '<div class="field"><label for="setup-fixture">Game</label><select id="setup-fixture">' + opts + "</select></div>" +
      '<div id="setup-other" class="tsgrid"' + (c.length ? " hidden" : "") + ">" +
      '<div class="field"><label for="setup-team">Team</label><select id="setup-team">' + teamOpts + "</select></div>" +
      '<div class="field"><label for="setup-opp">Opponent</label><input id="setup-opp" autocomplete="off" placeholder="e.g. Lavey"></div>' +
      '<div class="field"><label for="setup-venue">Venue</label><input id="setup-venue" autocomplete="off" placeholder="e.g. Watty Graham Park"></div>' +
      '<div class="field"><label for="setup-ha">Home or away</label><select id="setup-ha"><option value="H">Home</option><option value="A">Away</option><option value="N">Neutral</option></select></div></div>' +
      '<div class="field"><label for="setup-half">Length of each half</label><select id="setup-half">' +
      '<option value="30">30 minutes</option><option value="25">25 minutes</option><option value="20">20 minutes</option><option value="35">35 minutes</option><option value="15">15 minutes</option></select></div>' +
      '<div class="btnrow"><button type="button" class="pbtn" data-act="setup">Set up live game</button>' +
      '<button type="button" class="linkbtn" data-act="sheet-setup">Name the team first</button>' +
      (another ? '<button type="button" class="linkbtn" data-act="hidesetup">Cancel</button>' : "") + "</div>" +
      "</section>";
  }

  function scorerHtml(m) {
    const p = phase(m);
    const next = { pre: "Throw-in: start 1st half", "1h": "Half-time", ht: "Start 2nd half", "2h": "Full-time" }[p];
    const undo = { "1h": "Undo throw-in", ht: "Undo half-time", "2h": "Undo 2nd-half start", ft: "Undo full-time" }[p];
    const mid = ' data-mid="' + esc(m.id) + '"';
    const btns = function (side) {
      return '<div class="score-btns">' + ["pt", "two", "goal"].map(function (k) {
        return '<button type="button" class="sbtn" data-act="add"' + mid + ' data-side="' + side + '" data-kind="' + k + '">' + flagSvg(k) +
          KINDS[k].label + "<small>" + KINDS[k].flag + "</small></button>";
      }).join("") + "</div>";
    };
    return '<section class="scorer" aria-label="Scorer controls">' +
      '<div class="scorer-head"><h2>Scorer</h2><p class="hint">' + esc(teamName(m.team)) + " v " + esc(m.opp) + ". Each tap shows on everyone's screen.</p></div>" +
      (online ? "" : '<p class="netnote">No signal. Scores you add are kept and sent as soon as you\'re back online.</p>') +
      '<div class="btnrow">' + (next ? '<button type="button" class="pbtn" data-act="phase"' + mid + ">" + next + "</button>" : "") +
      (undo ? '<button type="button" class="linkbtn" data-act="unphase"' + mid + ">" + undo + "</button>" : "") + "</div>" +
      '<p class="row-label">An Gleann scored</p>' + btns("glen") +
      '<p class="row-label">' + esc(m.opp) + " scored</p>" + btns("opp") +
      '<p class="row-label">An Gleann subs</p>' +
      '<button type="button" class="sbtn subbtn" data-act="subopen"' + mid + ">" + SUB_SVG + "<span>Make a sub<small>Who's coming off and who's going on</small></span></button>" +
      '<div class="btnrow"><button type="button" class="linkbtn" data-act="sheet"' + mid + ">Edit team sheet</button>" +
      '<button type="button" class="linkbtn danger" data-act="clear"' + mid + ">Clear this game</button></div>" +
      "</section>";
  }

  function matchTabs(list, sel) {
    if (list.length < 2) return "";
    return '<div class="mtabs" role="tablist" aria-label="Live games">' + list.map(function (m) {
      const us = tally(m.events, "glen"), them = tally(m.events, "opp");
      return '<button type="button" role="tab" data-act="pickmatch" data-mid="' + esc(m.id) + '" aria-selected="' + (m.id === sel.id) + '">' +
        '<span class="mt-team">' + esc(teamName(m.team)) + "</span>" +
        '<span class="mt-score">' + gp(us) + " – " + gp(them) + "</span>" +
        '<span class="mt-st">' + (isActive(m) ? '<span class="dot" aria-hidden="true"></span>' : "") + "v " + esc(m.opp) + " · " + esc(phaseLabel(m)) + "</span></button>";
    }).join("") + "</div>";
  }

  function boardHtml(m) {
    const us = tally(m.events, "glen"), them = tally(m.events, "opp");
    const vhref = m.mapUrl ? safeUrl(m.mapUrl) : (m.venue ? venueHref({ name: m.venue, typed: !VENUE_QUERY[m.venue] }) : null);
    return '<section class="panel board" aria-label="Live score">' +
      '<div class="kicker">' + (isActive(m) ? '<span class="dot" aria-hidden="true"></span><span>Live</span>' : "") +
      (phase(m) === "ft" ? "" : '<span class="status">' + esc(phaseLabel(m)) + "</span>") + "</div>" +
      '<p class="clock" data-clock="' + esc(m.id) + '" aria-label="Match clock">' + esc(clockText(m)) + "</p>" +
      '<p class="team">' + esc(teamName(m.team)) + " · " + esc(m.comp) + "</p>" +
      '<div class="sides">' +
      '<div class="side glen"><span class="nm">An Gleann</span><span class="sc">' + gp(us) + '</span><span class="tt">' + us.t + " pts</span></div>" +
      '<span class="vs">v</span>' +
      '<div class="side"><span class="nm">' + esc(m.opp) + '</span><span class="sc">' + gp(them) + '</span><span class="tt">' + them.t + " pts</span></div>" +
      "</div>" +
      (m.venue || vhref ? '<p class="comp">' + (vhref ? '<a class="onpitch" href="' + esc(vhref) + '" target="_blank" rel="noopener">' + esc(m.venue || "Venue on map") + "</a>" : esc(m.venue)) + "</p>" : "") +
      "</section>";
  }

  function liveHtml() {
    if (liveState === "off") return '<div class="list"><div class="empty"><strong>Live scores are coming soon</strong>' + nextGameLine() + "</div></div>";
    if (liveState === "loading") return '<div class="list"><div class="empty">Connecting to live scores…</div></div>';
    if (liveState === "error") return '<div class="list"><div class="empty"><strong>Live scores aren\'t available right now</strong>Refresh the page to try again.</div></div>';
    const list = liveMatches();
    if (!list.length) {
      return '<div class="list"><div class="empty"><strong>No game live right now</strong>' + nextGameLine() + "</div></div>" +
        (canScore() ? setupHtml(false) : "");
    }
    const m = list.filter(function (x) { return x.id === state.mid; })[0] || list[0];
    const field = lineupNow(m).field;
    const named = POS.filter(function (p) { return field[p.n].name; }).length;
    const nsubs = (m.subs || []).length;
    const counts = m.events.length + (m.events.length === 1 ? " score" : " scores") + (nsubs ? " · " + nsubs + (nsubs === 1 ? " sub" : " subs") : "");
    const another = !canScore() ? "" : state.showSetup ? setupHtml(true)
      : '<div class="btnrow"><button type="button" class="linkbtn" data-act="showsetup">Start another live game</button></div>';
    return matchTabs(list, m) + boardHtml(m) +
      (phase(m) === "ft" ? '<div class="btnrow ftshare"><button type="button" class="pbtn" data-act="graphic" data-mid="' + esc(m.id) + '">Result graphic</button></div>' : "") +
      (canScore() ? scorerHtml(m) : "") +
      '<section class="section"><h2>Scores <small>' + counts + "</small></h2>" + feedHtml(m) + legendHtml() + "</section>" +
      '<section class="section"><h2>Team <small>' + (named ? named + " of 15 named" : "Team sheet to come") + "</small></h2>" + pitchHtml(m) + "</section>" +
      another;
  }

  /* ---------- match centre and result graphic ---------- */
  /* A finished live game is saved as a report at /live/reports/<key> (timeline, subs, team sheet), with /live/reportKeys/<key>
     so the Results tab knows which games have one. key: the official game's vkey, or "club-" + the club game's id. */
  function reportKeyFor(m, t) {
    t = t || resultTarget(m);
    return t.kind === "official" ? t.key : t.kind === "club" ? "club-" + t.id : null;
  }
  function gameReportKey(g) { return g.src === "club" ? "club-" + g.id : vkey(g); }
  function listToMap(list) {
    const o = {};
    (list || []).forEach(function (x) {
      const c = {};
      Object.keys(x).forEach(function (k) { if (k !== "id" && x[k] !== undefined) c[k] = x[k]; });
      o[x.id] = c;
    });
    return o;
  }
  function lineupToStore(lu) {
    const o = {}, names = (lu && lu.names) || {}, start = (lu && lu.start) || {};
    Object.keys(names).forEach(function (k) { if (names[k]) o["n" + k] = names[k]; });
    Object.keys(start).forEach(function (k) { if (start[k] && +start[k] !== +k) o["p" + k] = +start[k]; });
    return o;
  }
  function reportOf(m, events, subs) {
    const clock = {};
    ["h1", "ht", "h2", "ft"].forEach(function (k) { if (m.clock[k]) clock[k] = m.clock[k]; });
    if (!clock.ft) clock.ft = firebase.database.ServerValue.TIMESTAMP;
    const r = {
      team: m.team, opp: m.opp, comp: m.comp || "", venue: m.venue || "", d: m.d || londonToday(), half: m.half || 30, ha: m.ha || "N",
      us: gp(tally(events, "glen")), them: gp(tally(events, "opp")), clock: clock,
      events: listToMap(events), subs: listToMap(subs || m.subs || []),
      lineup: m.lineup || lineupToStore(lineupFor(m.team)), at: firebase.database.ServerValue.TIMESTAMP
    };
    if (m.t) r.t = m.t;
    if (m.mapUrl) r.mapUrl = m.mapUrl;
    return r;
  }
  function putReport(upd, key, m, events, subs) {
    if (!key) return upd;
    upd["reports/" + key] = reportOf(m, events, subs);
    upd["reportKeys/" + key] = true;
    return upd;
  }
  function readReport(raw, key) {
    const r = readMatch(raw, key, "reports/" + key);
    r.lineup = raw.lineup || {};
    return r;
  }
  function loadReport(key) {
    return liveRef("reports/" + key).once("value").then(function (s) { return s.val() ? readReport(s.val(), key) : null; });
  }
  /* scorers for one side, most scored first; unnamed scores grouped at the end */
  function scorerList(events, side) {
    const by = {}, order = [];
    events.forEach(function (e) {
      if (e.side !== side || !KINDS[e.type]) return;
      const k = e.player || "";
      if (!by[k]) { by[k] = { name: k, g: 0, p: 0 }; order.push(k); }
      if (e.type === "goal") by[k].g++; else by[k].p += e.type === "two" ? 2 : 1;
    });
    return order.map(function (k) { const s = by[k]; s.t = s.g * 3 + s.p; return s; })
      .sort(function (a, b) { return (a.name ? 0 : 1) - (b.name ? 0 : 1) || b.t - a.t || b.g - a.g; });
  }
  function scorerText(s) { return (s.name || "Not named") + " " + s.g + "-" + s.p; }
  function scorersHtml(r) {
    const block = function (label, list) {
      return '<div class="mc-sc"><h4>' + esc(label) + "</h4>" + (list.length
        ? "<ul>" + list.map(function (s) { return "<li><span>" + esc(s.name || "Not named") + "</span><b>" + s.g + "-" + s.p + "</b></li>"; }).join("") + "</ul>"
        : '<p class="hint">' + (label === "An Gleann" ? "No scores" : "No scorers named") + "</p>") + "</div>";
    };
    return '<div class="mc-scorers">' + block("An Gleann", scorerList(r.events, "glen")) + block(r.opp, scorerList(r.events, "opp")) + "</div>";
  }
  function openReport(key) {
    sheetKind = "report:" + key;
    openSheet('<h2 id="sheet-title">Match centre</h2><p class="hint">Loading…</p><div class="btnrow"><button type="button" class="linkbtn" data-act="close">Close</button></div>', "report:" + key);
    loadReport(key).then(function (r) {
      if (sheetKind !== "report:" + key) return;
      if (!r) { openSheet('<h2 id="sheet-title">Match centre</h2><p class="hint">This game\'s details aren\'t available.</p><div class="btnrow"><button type="button" class="linkbtn" data-act="close">Close</button></div>', "report:" + key); return; }
      REPORT_CACHE[key] = r;
      const nsubs = r.subs.length;
      openSheet('<h2 id="sheet-title">An Gleann v ' + esc(r.opp) + "</h2>" +
        '<p class="hint">' + esc(fmtDate(r.d, { weekday: "long", day: "numeric", month: "long", year: "numeric" })) + "</p>" +
        boardHtml(r) +
        '<div class="btnrow"><button type="button" class="pbtn" data-act="graphic" data-key="' + esc(key) + '">Result graphic</button>' +
        '<button type="button" class="linkbtn" data-act="close">Close</button></div>' +
        "<h3>Scorers</h3>" + scorersHtml(r) +
        "<h3>Timeline <small>" + r.events.length + (r.events.length === 1 ? " score" : " scores") + (nsubs ? " · " + nsubs + (nsubs === 1 ? " sub" : " subs") : "") + "</small></h3>" +
        feedHtml(r, true) + legendHtml() +
        "<h3>Team</h3>" + pitchHtml(r), "report:" + key);
    }).catch(function () {
      if (sheetKind === "report:" + key) openSheet('<h2 id="sheet-title">Match centre</h2><p class="hint">Couldn\'t load this game. Check your signal and try again.</p><div class="btnrow"><button type="button" class="linkbtn" data-act="close">Close</button></div>', "report:" + key);
    });
  }

  /* Square result picture for WhatsApp, Facebook and Instagram, drawn on a canvas */
  const SHARE_LINK = "tinyurl.com/WG-LiveUpdates";
  let graphicFile = null, graphicUrl = null;
  function graphicInfo(src, isGame) {
    const events = isGame ? null : src.events;
    return {
      team: teamName(src.team), opp: src.opp, comp: isGame ? compLine(src) : (src.comp || ""), d: src.d,
      venue: isGame ? (venueOf(src).name || "") : (src.venue || ""),
      us: events ? gp(tally(events, "glen")) : src.us, them: events ? gp(tally(events, "opp")) : src.them,
      scorers: events ? scorerList(events, "glen").filter(function (s) { return s.name; }).map(scorerText) : []
    };
  }
  function loadImage(src) {
    return new Promise(function (resolve, reject) { const i = new Image(); i.onload = function () { resolve(i); }; i.onerror = reject; i.src = src; });
  }
  function fitFont(ctx, text, weight, family, max, maxWidth) {
    let size = max;
    do { ctx.font = weight + " " + size + 'px "' + family + '"'; size -= 2; } while (ctx.measureText(text).width > maxWidth && size > 20);
  }
  function wrapLines(ctx, text, maxWidth, maxLines) {
    const words = text.split(" "), lines = [];
    let line = "";
    words.forEach(function (w) {
      const t = line ? line + " " + w : w;
      if (ctx.measureText(t).width > maxWidth && line) { lines.push(line); line = w; } else line = t;
    });
    if (line) lines.push(line);
    if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, "") + " …"; }
    return lines;
  }
  function drawGraphic(info) {
    const D = "Big Shoulders Display", B = "Source Sans 3";
    const fonts = document.fonts ? Promise.all([
      document.fonts.load('800 100px "' + D + '"'), document.fonts.load('600 30px "' + B + '"'), document.fonts.load('700 30px "' + B + '"')
    ]).catch(function () {}) : Promise.resolve();
    return Promise.all([fonts, loadImage("crest.jpg").catch(function () { return null; })]).then(function (res) {
      const crest = res[1];
      const S = 1080, c = document.createElement("canvas");
      c.width = S; c.height = S;
      const ctx = c.getContext("2d");
      const GREEN = "#0B4D2D", GOLD = "#F3C431", PALE = "#B9D3C3", WHITE = "#FFFFFF";
      ctx.fillStyle = GREEN; ctx.fillRect(0, 0, S, S);
      /* faint pitch stripes */
      ctx.fillStyle = "rgba(255,255,255,0.035)";
      for (let y = 0; y < S; y += 120) ctx.fillRect(0, y, S, 60);
      /* gold band along the bottom, like the jersey */
      ctx.fillStyle = GOLD; ctx.fillRect(0, S - 34, S, 34);
      ctx.fillStyle = GREEN; ctx.fillRect(0, S - 24, S, 4); ctx.fillRect(0, S - 14, S, 4);
      /* header */
      const pad = 72;
      if (crest) {
        ctx.save();
        const cs = 150, r = 26;
        ctx.beginPath();
        ctx.moveTo(pad + r, pad); ctx.arcTo(pad + cs, pad, pad + cs, pad + cs, r); ctx.arcTo(pad + cs, pad + cs, pad, pad + cs, r);
        ctx.arcTo(pad, pad + cs, pad, pad, r); ctx.arcTo(pad, pad, pad + cs, pad, r); ctx.closePath(); ctx.clip();
        ctx.drawImage(crest, pad, pad, cs, cs);
        ctx.restore();
      }
      const hx = crest ? pad + 150 + 36 : pad, hw = S - hx - pad;
      ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
      ctx.fillStyle = PALE; ctx.font = '700 28px "' + B + '"';
      ctx.fillText("WATTY GRAHAM'S GAC AN GLEANN", hx, pad + 34);
      ctx.fillStyle = GOLD; fitFont(ctx, info.team.toUpperCase(), "800", D, 78, hw);
      ctx.fillText(info.team.toUpperCase(), hx, pad + 108);
      ctx.fillStyle = "#E3EEE7"; ctx.font = '600 32px "' + B + '"';
      wrapLines(ctx, info.comp, hw, 2).forEach(function (l, i) { ctx.fillText(l, hx, pad + 152 + i * 38); });
      /* full time (a little lower when there are no scorers to list) */
      const dy = info.scorers.length ? 0 : 60;
      ctx.textAlign = "center";
      ctx.font = '800 42px "' + D + '"';
      const ft = "FULL TIME", fw = ctx.measureText(ft).width + 56;
      ctx.fillStyle = GOLD;
      const py = 330 + dy;
      ctx.beginPath(); ctx.roundRect ? ctx.roundRect(S / 2 - fw / 2, py, fw, 60, 30) : ctx.rect(S / 2 - fw / 2, py, fw, 60); ctx.fill();
      ctx.fillStyle = GREEN; ctx.fillText(ft, S / 2, py + 45);
      /* score */
      const cols = [S * 0.27, S * 0.73], colW = 430;
      [["AN GLEANN", info.us, GOLD], [String(info.opp || "").toUpperCase(), info.them, WHITE]].forEach(function (side, i) {
        ctx.fillStyle = WHITE; fitFont(ctx, side[0], "800", D, 64, colW);
        ctx.fillText(side[0], cols[i], 478 + dy);
        ctx.fillStyle = side[2]; ctx.font = '800 200px "' + D + '"';
        ctx.fillText(side[1] || "", cols[i], 676 + dy);
        const pts = points(side[1]);
        ctx.fillStyle = PALE; ctx.font = '600 38px "' + B + '"';
        if (pts != null) ctx.fillText("(" + pts + " pts)", cols[i], 730 + dy);
      });
      ctx.fillStyle = PALE; ctx.font = '800 54px "' + D + '"'; ctx.fillText("v", S / 2, 600 + dy);
      /* scorers */
      ctx.textAlign = "left";
      let y = 812;
      if (info.scorers.length) {
        ctx.fillStyle = PALE; ctx.font = '700 26px "' + B + '"';
        ctx.fillText("AN GLEANN SCORERS", pad, y); y += 46;
        ctx.fillStyle = WHITE; ctx.font = '600 34px "' + B + '"';
        wrapLines(ctx, info.scorers.join(" · "), S - pad * 2, 3).forEach(function (l) { ctx.fillText(l, pad, y); y += 44; });
      }
      /* footer */
      const foot = fmtDate(info.d, { weekday: "short", day: "numeric", month: "short" }).replace(",", "") + (info.venue && !isTbc(info.venue) ? " · " + info.venue : "");
      ctx.fillStyle = "#E3EEE7"; ctx.font = '600 30px "' + B + '"';
      ctx.fillText(foot, pad, S - 66);
      ctx.textAlign = "right"; ctx.fillStyle = GOLD; ctx.font = '700 30px "' + B + '"';
      ctx.fillText(SHARE_LINK, S - pad, S - 66);
      return new Promise(function (resolve) { c.toBlob(resolve, "image/png"); });
    });
  }
  function openGraphic(info) {
    sheetKind = "graphic";
    openSheet('<h2 id="sheet-title">Result graphic</h2><p class="hint">Making the picture…</p>', "graphic");
    drawGraphic(info).then(function (blob) {
      if (sheetKind !== "graphic" || !blob) return;
      if (graphicUrl) URL.revokeObjectURL(graphicUrl);
      graphicUrl = URL.createObjectURL(blob);
      const name = ("an-gleann-v-" + String(info.opp || "result")).toLowerCase().replace(/[^a-z0-9]+/g, "-") + ".png";
      graphicFile = null;
      try { graphicFile = new File([blob], name, { type: "image/png" }); } catch (e) {}
      const canShare = !!(graphicFile && navigator.canShare && navigator.canShare({ files: [graphicFile] }));
      openSheet('<h2 id="sheet-title">Result graphic</h2>' +
        '<img class="gimg" src="' + graphicUrl + '" alt="Result graphic: An Gleann ' + esc(info.us) + " " + esc(info.opp) + " " + esc(info.them) + '">' +
        '<div class="btnrow">' + (canShare ? '<button type="button" class="pbtn" data-act="gshare">Share</button>' : "") +
        '<a class="' + (canShare ? "linkbtn" : "pbtn") + '" href="' + graphicUrl + '" download="' + esc(name) + '">Save picture</a>' +
        '<button type="button" class="linkbtn" data-act="close">Close</button></div>' +
        '<p class="hint">' + (canShare ? "Share sends it straight to WhatsApp, Facebook, Instagram or Messages." : "Or press and hold the picture to save or share it.") + "</p>", "graphic");
    }).catch(function () {
      if (sheetKind === "graphic") openSheet('<h2 id="sheet-title">Result graphic</h2><p class="hint">Couldn\'t make the picture on this device.</p><div class="btnrow"><button type="button" class="linkbtn" data-act="close">Close</button></div>', "graphic");
    });
  }

  /* ---------- render ---------- */
  function renderFooter() {
    if (DATA.updated) {
      $("#updated").textContent = "Fixtures last checked " + new Intl.DateTimeFormat("en-GB", {
        timeZone: TZ, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"
      }).format(new Date(DATA.updated)) + ".";
    }
    const fa = $("#foot-actions");
    if (!auth) { fa.innerHTML = ""; return; }
    const out = '<button type="button" class="linkbtn" data-act="signout">Sign out</button>';
    if (!user) fa.innerHTML = '<button type="button" class="linkbtn" data-act="signin">Scorer sign-in</button>';
    else if (role === "owner" || role === "admin") fa.innerHTML = "<span>Signed in as club admin</span>" +
      '<button type="button" class="linkbtn" data-act="manage">Manage scorers</button>' + out;
    else if (role === "scorer") fa.innerHTML = "<span>Signed in as scorer</span>" + out;
    else if (role === "not-scorer") fa.innerHTML = "<span>This login isn't set up as a scorer. Ask the club to add you.</span>" + out;
    else fa.innerHTML = "<span>Signed in</span>" + out;
  }
  function render() {
    const today = londonToday();
    renderFooter();
    if (dataState !== "ready") {
      $("#view").innerHTML = dataState === "error"
        ? '<div class="list"><div class="empty"><strong>Fixtures didn\'t load</strong>Check your connection and refresh the page.</div></div>'
        : '<div class="list"><div class="empty">Loading fixtures…</div></div>';
      return;
    }
    const s = split(today);
    $("#n-fixtures").textContent = s.upcoming.length;
    $("#n-results").textContent = s.past.length;
    ["fixtures", "results", "live"].forEach(function (t) { $("#tab-" + t).setAttribute("aria-selected", String(state.tab === t)); });
    $("#live-dot").hidden = !LIVE.matches.some(isActive);
    $("#picker").hidden = state.tab === "live";
    renderNext(today, s.upcoming, s.past);
    /* keep anything typed into the "start another game" form across live updates */
    const keep = {};
    ["setup-fixture", "setup-team", "setup-opp", "setup-venue", "setup-ha", "setup-half"].forEach(function (id) { const el = $("#" + id); if (el) keep[id] = el.value; });
    $("#view").innerHTML = state.tab === "fixtures" ? fixturesHtml(s, today) : state.tab === "results" ? resultsHtml(s) : liveHtml();
    Object.keys(keep).forEach(function (id) { const el = $("#" + id); if (el && keep[id] !== undefined) el.value = keep[id]; });
    const so = $("#setup-other"), sf = $("#setup-fixture");
    if (so && sf) so.hidden = sf.value !== "other";
  }
  setInterval(function () {
    document.querySelectorAll("[data-countdown]").forEach(function (el) {
      const html = countdownHtml(+el.getAttribute("data-countdown"));
      if (el.innerHTML !== html) el.innerHTML = html;
    });
    document.querySelectorAll("[data-clock]").forEach(function (el) {
      const m = matchById(el.getAttribute("data-clock"));
      if (m) el.textContent = clockText(m);
    });
  }, 1000);

  /* ---------- writing live updates ---------- */
  function liveRef(path) { return db.ref("live" + (path ? "/" + path : "")); }
  function mref(m, sub) { return liveRef(m.path + (sub ? "/" + sub : "")); }
  function save(promise, okMsg) {
    if (online) toast("Saving…", true);
    else toast("Saved on this phone. It sends when you're back online.");
    return promise.then(function () { toast(okMsg || "Saved"); }).catch(function (err) {
      const code = String((err && (err.code || err.message)) || "");
      if (/permission/i.test(code)) toast("This login isn't allowed to change scores.");
      else toast("That didn't save. Try again.");
    });
  }

  /* ---------- sheets ---------- */
  function openSheet(html, kind) {
    sheetKind = kind || null;
    sheet.innerHTML = '<div class="sheet-card" role="dialog" aria-modal="true" aria-labelledby="sheet-title">' + html + "</div>";
    sheet.hidden = false;
    const first = sheet.querySelector("input, button");
    if (first) first.focus();
  }
  function closeSheet() { sheet.hidden = true; sheet.innerHTML = ""; sheetKind = null; }

  function openSignIn() {
    openSheet('<h2 id="sheet-title">Scorer sign-in</h2>' +
      '<form id="signin-form">' +
      '<div class="field"><label for="si-email">Email</label><input id="si-email" type="email" autocomplete="username" required></div>' +
      '<div class="field"><label for="si-pass">Password</label><input id="si-pass" type="password" autocomplete="current-password" required></div>' +
      '<p class="err" id="si-err" hidden></p><p class="okmsg" id="si-ok" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Sign in</button><button type="button" class="linkbtn" data-act="forgot">Forgot password?</button>' +
      '<button type="button" class="linkbtn" data-act="close">Cancel</button></div>' +
      "</form>");
  }
  function openScorerPicker(m, side, kind) {
    const k = KINDS[kind];
    const mid = ' data-mid="' + esc(m.id) + '"';
    if (side === "opp") {
      openSheet('<h2 id="sheet-title">' + flagSvg(kind) + esc(m.opp) + " · " + k.label + "</h2>" +
        '<div class="field"><label for="opp-scorer">Scorer (optional)</label><input id="opp-scorer" autocomplete="off" placeholder="Leave blank if unsure"></div>' +
        '<div class="btnrow"><button type="button" class="pbtn" data-act="pick-opp"' + mid + ' data-kind="' + kind + '">Add ' + k.label.toLowerCase() + '</button><button type="button" class="linkbtn" data-act="close">Cancel</button></div>');
      return;
    }
    const now = lineupNow(m);
    const pbtn = function (p) {
      return '<button type="button" data-act="pick"' + mid + ' data-kind="' + kind + '" data-no="' + (p.no || "") + '" data-name="' + esc(p.name) + '">' +
        "<b>" + (p.no || "") + "</b><span>" + esc(p.name) + "</span></button>";
    };
    const onPitch = POS.map(function (p) { return now.field[p.n]; }).filter(function (p) { return p.name; }).map(pbtn).join("");
    const bench = now.spare.map(pbtn).join("");
    openSheet('<h2 id="sheet-title">' + flagSvg(kind) + "An Gleann · " + k.label + "</h2>" +
      (onPitch || bench ? '<p class="hint">Who scored?</p>' + (onPitch ? '<div class="players compact">' + onPitch + "</div>" : "") +
          (bench ? "<h3>Bench</h3>" + '<div class="players compact">' + bench + "</div>" : "")
        : '<p class="hint">Name the team sheet to pick who scored. You can still add the score now.</p>') +
      '<div class="btnrow"><button type="button" class="pbtn" data-act="pick"' + mid + ' data-kind="' + kind + '" data-no="">Add without a name</button>' +
      '<button type="button" class="linkbtn" data-act="close">Cancel</button></div>');
  }
  /* Make a sub: tap who's coming off, then who's going on (a bench player, someone taken off earlier, or a typed name) */
  let subCtx = null;
  function openSubSheet(m) {
    const mid = ' data-mid="' + esc(m.id) + '"';
    if (phase(m) === "pre") {
      openSheet('<h2 id="sheet-title">' + SUB_SVG + "An Gleann sub</h2>" +
        "<p class=\"hint\">The game hasn't started yet. To change who starts, edit the team sheet. Subs made after throw-in show in the scores list and on the pitch.</p>" +
        '<div class="btnrow"><button type="button" class="pbtn" data-act="sheet"' + mid + '>Edit team sheet</button><button type="button" class="linkbtn" data-act="close">Cancel</button></div>');
      return;
    }
    const now = lineupNow(m);
    subCtx = { mid: m.id, spare: now.spare, field: now.field };
    const offBtns = POS.map(function (p) {
      const s = now.field[p.n];
      return '<button type="button" data-act="suboff" data-pos="' + p.n + '" aria-pressed="false"><b>' + (s.no || p.n) + "</b>" +
        "<span>" + (s.name ? esc(s.name) : '<span class="tbc">' + esc(p.pos) + "</span>") + "</span></button>";
    }).join("");
    const onBtns = now.spare.map(function (s, i) {
      return '<button type="button" data-act="subon" data-i="' + i + '" aria-pressed="false"><b>' + (s.no || "") + "</b>" +
        "<span>" + esc(s.name) + (s.off ? " <small>off " + (s.off.ht ? "HT" : minLabel(s.off.min, m.half)) + "</small>" : "") + "</span></button>";
    }).join("");
    openSheet('<h2 id="sheet-title">' + SUB_SVG + "An Gleann sub</h2>" +
      '<form id="sub-form"' + mid + ">" +
      '<h3 class="subh off">Coming off</h3><div class="players compact" id="sub-off">' + offBtns + "</div>" +
      '<h3 class="subh on">Going on</h3>' +
      (onBtns ? '<div class="players compact" id="sub-on">' + onBtns + "</div>" : '<p class="hint">No subs are named on the team sheet. Type the name below.</p>') +
      field("sub-name", onBtns ? "Or type a name" : "Name", "", 'autocomplete="off" placeholder="e.g. Shea N."') +
      '<p class="err" id="sub-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Make sub</button><button type="button" class="linkbtn" data-act="close">Cancel</button></div>' +
      "</form>");
  }
  function field(id, label, value, attrs, hint) {
    return '<div class="field"><label for="' + id + '">' + label + '</label><input id="' + id + '" value="' + esc(value || "") + '" ' + (attrs || "") + ">" +
      (hint ? '<p class="hint">' + hint + "</p>" : "") + "</div>";
  }
  const MAP_HINT = "In Google Maps, find the pitch, tap Share, then Copy link, and paste it here.";
  function openGameForm(g) {
    g = g || { team: state.team !== "all" ? state.team : "", ha: "H" };
    const teamOpts = DATA.teams.map(function (t) { return '<option value="' + esc(t.id) + '"' + (t.id === g.team ? " selected" : "") + ">" + esc(t.name) + "</option>"; }).join("") +
      '<option value="__new">+ New team…</option>';
    const haOpts = ["H", "A", "N"].map(function (k) { return '<option value="' + k + '"' + (k === (g.ha || "H") ? " selected" : "") + ">" + HA[k] + "</option>"; }).join("");
    const past = g.id && g.d && g.d <= londonToday();
    openSheet('<h2 id="sheet-title">' + (g.id ? "Edit game" : "Add a game") + "</h2>" +
      '<form id="x-form" data-id="' + esc(g.id || "") + '">' +
      '<div class="field"><label for="x-team">Team</label><select id="x-team" required>' + teamOpts + "</select></div>" +
      '<div id="x-newteam" hidden>' + teamFields("x-tname", "x-tgroup") + "</div>" +
      field("x-opp", "Opponent", g.opp, 'required autocomplete="off" placeholder="e.g. Burren"') +
      field("x-date", "Date", g.d, 'type="date" required') +
      field("x-time", "Throw-in", g.t, 'type="time"') +
      field("x-comp", "Competition", g.comp, 'required autocomplete="off" placeholder="e.g. Challenge match"') +
      field("x-round", "Round", g.round, 'autocomplete="off" placeholder="e.g. Quarter-final"') +
      field("x-venue", "Venue", isTbc(g.venue) ? "" : g.venue, 'autocomplete="off" placeholder="e.g. Watty Graham Park"') +
      field("x-map", "Google Maps link (optional)", g.map, 'type="url" inputmode="url" autocomplete="off" placeholder="https://maps.app.goo.gl/…"', MAP_HINT) +
      '<div class="field"><label for="x-ha">Home or away</label><select id="x-ha">' + haOpts + "</select></div>" +
      (past || g.us ? "<h3>Result</h3>" +
        field("x-us", "An Gleann score (goals-points)", g.us, 'inputmode="numeric" autocomplete="off" placeholder="e.g. 1-12"') +
        field("x-them", "Opponent score (goals-points)", g.them, 'inputmode="numeric" autocomplete="off" placeholder="e.g. 0-9"') : "") +
      '<p class="err" id="x-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Save game</button><button type="button" class="linkbtn" data-act="close">Cancel</button></div>' +
      "</form>");
  }
  function teamFields(nameId, groupId, t) {
    t = t || {};
    const grp = t.group || "Football";
    const groups = TEAM_GROUPS.concat(DATA.teams.map(function (x) { return x.group; })).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
    return field(nameId, "Team name", t.name, 'autocomplete="off" maxlength="40" placeholder="e.g. U13 Hurling"') +
      '<div class="field"><label for="' + groupId + '">Listed under</label><select id="' + groupId + '">' +
      groups.map(function (x) { return '<option' + (x === grp ? " selected" : "") + ">" + esc(x) + "</option>"; }).join("") + "</select></div>";
  }
  /* Teams the club adds itself, for games Derry GAA and Ulster LGFA don't list. Stored at /live/teams/<id> = { name, group }. */
  function openTeamsForm(msg, editId) {
    const club = DATA.teams.filter(function (t) { return t.src === "club"; });
    const used = {};
    (LIVE.extra || []).forEach(function (g) { used[g.team] = (used[g.team] || 0) + 1; });
    const edit = editId ? TEAMS[editId] : null;
    const list = club.length ? '<ul class="slist">' + club.map(function (t) {
      const n = used[t.id] || 0;
      return '<li><span class="nm">' + esc(t.name) + "</span>" +
        '<span class="em">' + esc(t.group) + " · " + (n ? n + (n === 1 ? " game" : " games") : "No games yet") + "</span>" +
        '<span class="btnrow"><button type="button" class="linkbtn" data-act="tedit" data-id="' + esc(t.id) + '">Rename</button>' +
        (n ? "" : '<button type="button" class="linkbtn danger" data-act="trm" data-id="' + esc(t.id) + '">Remove</button>') + "</span></li>";
    }).join("") + "</ul>" : '<p class="hint">The club hasn\'t added any teams yet.</p>';
    openSheet('<h2 id="sheet-title">Club teams</h2>' +
      '<p class="hint">Teams listed by Derry GAA and Ulster LGFA are added automatically. Add your own here for teams they don\'t list. A team with games can\'t be removed until its games are.</p>' +
      (msg ? '<p class="okmsg">' + esc(msg) + "</p>" : "") + list +
      "<h3>" + (edit ? "Rename " + esc(edit.name) : "Add a team") + "</h3>" +
      '<form id="t-form" data-id="' + esc(edit ? edit.id : "") + '">' + teamFields("t-name", "t-group", edit) +
      '<p class="err" id="t-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">' + (edit ? "Save team" : "Add team") + "</button>" +
      (edit ? '<button type="button" class="linkbtn" data-act="teams">Cancel</button>' : '<button type="button" class="linkbtn" data-act="close">Done</button>') + "</div>" +
      "</form>", "teams");
  }
  function openVenueForm(key) {
    const g = allGames().filter(function (x) { return x.src !== "club" && vkey(x) === key; })[0];
    if (!g) return;
    const o = (LIVE.venues || {})[key] || {};
    openSheet('<h2 id="sheet-title">Venue · An Gleann v ' + esc(g.opp) + "</h2>" +
      '<p class="hint">' + esc(teamName(g.team)) + ", " + esc(fmtDate(g.d, { weekday: "long", day: "numeric", month: "long" })) +
      ". The official listing says TBC. What you set here shows until it's confirmed.</p>" +
      '<form id="v-form" data-key="' + esc(key) + '">' +
      field("v-name", "Venue", o.name, 'required autocomplete="off" placeholder="e.g. Burren GAC"') +
      field("v-url", "Google Maps link (optional)", o.url, 'type="url" inputmode="url" autocomplete="off" placeholder="https://maps.app.goo.gl/…"', MAP_HINT) +
      '<p class="err" id="v-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Save venue</button>' +
      (o.name || o.url ? '<button type="button" class="linkbtn danger" data-act="vclear" data-key="' + esc(key) + '">Back to TBC</button>' : "") +
      '<button type="button" class="linkbtn" data-act="close">Cancel</button></div>' +
      "</form>");
  }
  /* Team sheet: pick the starting 15 from the squad, then name the squad (1-30). Numbers stay with the player. */
  function squadLabel(no, name) { return no + (name ? " · " + name : ""); }
  function openTeamSheet(team) {
    const lu = lineupFor(team);
    const names = lu.names || {};
    const starts = POS.map(function (p) {
      const cur = startNo(lu, p.n);
      const opts = SQUAD.map(function (n) {
        return '<option value="' + n + '"' + (n === cur ? " selected" : "") + ">" + esc(squadLabel(n, names[n])) + "</option>";
      }).join("");
      return '<div class="tsrow st"><label for="tp-' + p.n + '">' + esc(p.pos) + "</label>" +
        '<select id="tp-' + p.n + '" data-pos="' + p.n + '" data-cur="' + cur + '">' + opts + "</select></div>";
    }).join("");
    const squad = SQUAD.map(function (n) {
      return '<div class="tsrow"><b aria-hidden="true">' + n + "</b>" +
        '<input id="ts-' + n + '" data-no="' + n + '" autocomplete="off" aria-label="Number ' + n + ' name" value="' + esc(names[n] || "") + '"></div>';
    }).join("");
    openSheet('<h2 id="sheet-title">Team sheet · ' + esc(teamName(team)) + "</h2>" +
      '<form id="ts-form" data-team="' + esc(team) + '" class="tsgrid">' +
      "<h3>Starting 15</h3>" +
      '<p class="hint">Pick who starts in each position. Each player keeps his own number; picking someone already starting swaps the two.</p>' +
      '<div class="tsstart">' + starts + "</div>" +
      '<p class="hint tsnote" id="ts-note" aria-live="polite"></p>' +
      '<div class="btnrow"><button type="button" class="linkbtn" data-act="ts-reset">Start numbers 1 to 15</button></div>' +
      "<h3>Squad</h3>" +
      '<p class="hint">Name up to 30 players. Anyone not in the starting 15 is on the bench.</p>' +
      '<div class="tssquad">' + squad + "</div>" +
      '<p class="err" id="ts-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Save team sheet</button><button type="button" class="linkbtn" data-act="close">Cancel</button></div>' +
      "</form>");
  }
  /* picking a number that already starts elsewhere swaps the two positions */
  function tsPick(sel) {
    const no = +sel.value, was = +sel.dataset.cur;
    const note = $("#ts-note");
    let other = null;
    document.querySelectorAll("#ts-form .tsstart select").forEach(function (x) { if (x !== sel && +x.value === no) other = x; });
    if (other) {
      other.value = String(was);
      other.dataset.cur = String(was);
      const pos = POS.filter(function (p) { return p.n === +other.dataset.pos; })[0];
      const nm = ($("#ts-" + was) || {}).value || "";
      const msg = "Swapped: No. " + was + (nm.trim() ? " " + nm.trim() : "") + " now starts at " + (pos ? pos.pos.toLowerCase() : "No. " + other.dataset.pos) + ".";
      if (note) note.textContent = msg;
      toast(msg);
    } else if (note) note.textContent = "";
    sel.dataset.cur = String(no);
  }

  /* ---------- manage scorers (club admin only) ---------- */
  function openManage(msg) {
    if (!isAdmin()) return;
    let list;
    if (scorersBlocked) {
      list = '<p class="netnote">Publish the new database rules in Firebase first, then refresh this page.</p>';
    } else if (!SCORERS) {
      list = '<p class="hint">Loading scorers…</p>';
    } else {
      const adm = adminIds();
      const all = Object.assign({}, adm, SCORERS);
      const ids = Object.keys(all).sort(function (a, b) {
        return (a === OWNER_UID ? -1 : b === OWNER_UID ? 1 : 0) || ((adm[b] ? 1 : 0) - (adm[a] ? 1 : 0)) ||
          String((SCORERS[a] || {}).name || "").localeCompare(String((SCORERS[b] || {}).name || ""));
      });
      const main = isMainAdmin();
      list = '<ul class="slist">' + ids.map(function (id) {
        const s = SCORERS[id] || {};
        const me = user && id === user.uid, isMain = id === OWNER_UID, isAdm = !!adm[id];
        const btns = [];
        if (!me && !isMain) {
          if (s.email) btns.push('<button type="button" class="linkbtn" data-act="sreset" data-uid="' + esc(id) + '">Send password reset</button>');
          if (main && !adminsBlocked) btns.push(isAdm
            ? '<button type="button" class="linkbtn" data-act="sunadmin" data-uid="' + esc(id) + '">Remove admin</button>'
            : '<button type="button" class="linkbtn" data-act="sadmin" data-uid="' + esc(id) + '">Make admin</button>');
          if (main || !isAdm) btns.push('<button type="button" class="linkbtn danger" data-act="sremove" data-uid="' + esc(id) + '">Remove</button>');
        }
        return '<li><span class="nm">' + esc(s.name || (isMain ? "Club admin" : isAdm ? "Admin" : "Scorer")) + (me ? " (you)" : "") +
          (isAdm ? ' <span class="chip admin">' + (isMain ? "Main admin" : "Admin") + "</span>" : "") + "</span>" +
          '<span class="em">' + (s.email ? esc(s.email) : "No email saved · User UID " + esc(id)) + "</span>" +
          (btns.length ? '<span class="btnrow">' + btns.join("") + "</span>" : "") + "</li>";
      }).join("") + "</ul>" +
      (main && adminsBlocked ? '<p class="netnote">To make other people admins, publish the new database rules in Firebase, then refresh this page.</p>' : "");
    }
    openSheet('<h2 id="sheet-title">Manage scorers</h2>' +
      '<p class="hint">Scorers can run live games, set venues, add games and edit team sheets. Admins can also add and remove scorers. Only admins see this screen.</p>' +
      (msg ? '<p class="okmsg">' + esc(msg) + "</p>" : "") + list +
      "<h3>Add a scorer</h3>" +
      '<form id="s-form">' +
      field("s-name", "Name", "", 'required autocomplete="off" placeholder="e.g. Ciaran (U16 coach)"') +
      field("s-email", "Their email", "", 'type="email" required autocomplete="off"') +
      field("s-pass", "Password for them", "", 'required autocomplete="new-password" minlength="6"', "At least 6 characters. Send them the site link, their email and this password. They can change it later with Forgot password.") +
      '<p class="err" id="s-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Create login</button><button type="button" class="linkbtn" data-act="close">Done</button></div>' +
      "</form>" +
      "<details><summary>Already set up in Firebase? Add by User UID</summary>" +
      '<form id="u-form">' +
      field("u-name", "Name", "", 'required autocomplete="off"') +
      field("u-uid", "User UID", "", 'required autocomplete="off" placeholder="From Firebase, Authentication, Users"') +
      '<p class="err" id="u-err" hidden></p>' +
      '<div class="btnrow"><button type="submit" class="pbtn">Add scorer</button></div>' +
      "</form></details>", "manage");
  }
  function adderAuth() {
    if (!adderApp) adderApp = firebase.initializeApp(CFG, "glen-adder");
    return adderApp.auth();
  }
  function createScorer(name, email, pass) {
    const a = adderAuth();
    return a.setPersistence(firebase.auth.Auth.Persistence.NONE)
      .then(function () { return a.createUserWithEmailAndPassword(email, pass); })
      .then(function (cred) {
        const uid = cred.user.uid;
        return a.signOut().then(function () { return db.ref("scorers/" + uid).set({ name: name, email: email }); });
      });
  }
  function authMessage(err) {
    const c = (err && err.code) || "";
    if (c === "auth/email-already-in-use") return "That email already has a login. If it's theirs, use Add by User UID below, or pick another email.";
    if (c === "auth/invalid-email") return "That email doesn't look right. Check it and try again.";
    if (c === "auth/weak-password") return "Use a password with at least 6 characters.";
    if (c === "auth/operation-not-allowed") return "Email/Password sign-in is switched off in Firebase. Turn it on under Authentication, Sign-in method.";
    if (/permission/i.test(c + (err && err.message))) return "The login was made, but saving them as a scorer was refused. Publish the new database rules, then add them by User UID.";
    return "That didn't work. Check your signal and try again.";
  }
  function stopWatching() {
    watchers.forEach(function (w) { w.ref.off("value", w.cb); });
    watchers = [];
  }
  function watch(path, cb, err) {
    const ref = db.ref(path);
    ref.on("value", cb, err);
    watchers.push({ ref: ref, cb: cb });
  }
  function refreshManage() { if (sheetKind === "manage") openManage(); render(); }
  /* the scorers and admins lists, for the main club admin and other admins */
  function watchLists(u) {
    watch("scorers", function (s) {
      SCORERS = s.val() || {};
      if (!s.exists() && role === "owner") {
        /* first time: list the club admin and the scorers set up in Firebase earlier */
        const seed = {};
        seed[OWNER_UID] = { name: "Club admin", email: u.email || "" };
        EARLIER_SCORERS.forEach(function (id) { seed[id] = { name: "Scorer added earlier", email: "" }; });
        db.ref("scorers").update(seed).catch(function () {});
      }
      refreshManage();
    }, function () { scorersBlocked = true; refreshManage(); });
    watch("admins", function (s) {
      ADMINS = s.val() || {};
      if (!s.exists() && role === "owner") {
        /* first time: make the admins the club asked for (removing one later sets it to false, so this never re-adds them) */
        const seed = {};
        FIRST_ADMINS.forEach(function (id) { seed[id] = true; });
        db.ref("admins").update(seed).catch(function () {});
      }
      refreshManage();
    }, function () { adminsBlocked = true; ADMINS = {}; refreshManage(); });
  }
  function watchRole(u) {
    stopWatching();
    SCORERS = null; scorersBlocked = false; ADMINS = null; adminsBlocked = false;
    if (!u) { role = "none"; return; }
    if (u.uid === OWNER_UID) { role = "owner"; watchLists(u); return; }
    role = "checking";
    let scorerWatched = false;
    const asScorer = function () {
      if (scorerWatched) return;
      scorerWatched = true;
      watch("scorers/" + u.uid, function (s) {
        if (role === "admin") return;
        role = s.exists() ? "scorer" : "not-scorer";
        render();
      }, function () {
        /* before the scorers list existed, the database rules alone decided; let a refused save tell them */
        if (role !== "admin") { role = "scorer"; render(); }
      });
    };
    watch("admins/" + u.uid, function (s) {
      if (s.val() === true) {
        if (role !== "admin") { role = "admin"; watchLists(u); }
        render();
      } else if (role === "admin") {
        /* no longer an admin: start again as a scorer */
        setTimeout(function () { if (user && user.uid === u.uid) { watchRole(u); render(); } }, 0);
      } else asScorer();
    }, function () { asScorer(); });
  }

  /* ---------- full-time results ---------- */
  /* Where a finished live game's score goes: the club game it came from, the official fixture it matches, or a new club game */
  function resultTarget(m) {
    if (m.gid) return { kind: "club", id: m.gid };
    let key = m.gkey;
    if (!key) {
      const g = DATA.games.filter(function (x) {
        return x.d === m.d && x.team === m.team && String(x.opp).toLowerCase() === String(m.opp).toLowerCase();
      })[0];
      if (g) key = vkey(g);
    }
    return key ? { kind: "official", key: key } : { kind: "new" };
  }
  function addResult(m, events, upd, subs) {
    const us = gp(tally(events, "glen")), them = gp(tally(events, "opp"));
    const t = resultTarget(m);
    let rkey = reportKeyFor(m, t);
    if (t.kind === "club") {
      upd["fixtures/" + t.id + "/us"] = us;
      upd["fixtures/" + t.id + "/them"] = them;
      upd["fixtures/" + t.id + "/st"] = "result";
    } else if (t.kind === "official") {
      upd["results/" + t.key] = { us: us, them: them, at: firebase.database.ServerValue.TIMESTAMP };
    } else {
      const k = liveRef("fixtures").push().key;
      const g = { team: m.team, opp: m.opp, d: m.d || londonToday(), comp: m.comp || "Challenge match", round: "",
        venue: m.venue || "TBC", ha: m.ha || "N", st: "result", us: us, them: them };
      if (m.t) g.t = m.t;
      if (m.mapUrl) g.map = m.mapUrl;
      upd["fixtures/" + k] = g;
      upd[m.path + "/gid"] = k;
      upd[m.path + "/autoGid"] = true;
      rkey = "club-" + k;
    }
    /* keep the match centre copy (timeline, subs, team sheet) in step with the result */
    putReport(upd, rkey, m, events, subs);
    return upd;
  }
  function removeResult(m, upd) {
    const t = resultTarget(m);
    const rkey = reportKeyFor(m, t);
    if (rkey) { upd["reports/" + rkey] = null; upd["reportKeys/" + rkey] = null; }
    if (t.kind === "club" && m.autoGid) {
      upd["fixtures/" + t.id] = null;
      upd[m.path + "/gid"] = null;
      upd[m.path + "/autoGid"] = null;
    } else if (t.kind === "club") {
      upd["fixtures/" + t.id + "/st"] = "fixture";
      upd["fixtures/" + t.id + "/us"] = null;
      upd["fixtures/" + t.id + "/them"] = null;
    } else if (t.kind === "official") {
      upd["results/" + t.key] = null;
    }
    return upd;
  }

  /* ---------- actions ---------- */
  function addScore(m, side, kind, no, player) {
    const at = now();
    closeSheet();
    const ev = { side: side, type: kind, no: no || null, player: player || "", half: m.clock.h2 ? 2 : 1, min: minuteAt(m, at), at: at };
    const msg = (side === "glen" ? "An Gleann " : m.opp + " ") + KINDS[kind].label.toLowerCase() + " added";
    if (phase(m) !== "ft") { save(mref(m, "events").push(ev), msg); return; }
    /* a score added after full-time also corrects the saved result */
    const r = mref(m, "events").push();
    const upd = {};
    upd[m.path + "/events/" + r.key] = ev;
    save(liveRef().update(addResult(m, m.events.concat([Object.assign({ id: r.key }, ev)]), upd)), msg + ". Result updated.");
  }
  function armed(btn, label) {
    if (btn.dataset.armed === "1") return true;
    btn.dataset.armed = "1";
    btn.dataset.orig = btn.textContent;
    btn.textContent = label;
    setTimeout(function () { if (btn.isConnected) { btn.dataset.armed = ""; btn.textContent = btn.dataset.orig; } }, 4000);
    return false;
  }

  document.addEventListener("click", function (ev) {
    if (ev.target === sheet) { closeSheet(); return; }
    const tabBtn = ev.target.closest("[data-tab]");
    if (tabBtn) {
      state.tab = tabBtn.dataset.tab;
      tabChosen = true;
      try { sessionStorage.setItem("glen-tab", state.tab); } catch (e) {}
      render();
      return;
    }
    const b = ev.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    if (act === "close") { closeSheet(); return; }
    if (act === "ts-reset") {
      document.querySelectorAll("#ts-form .tsstart select").forEach(function (x) { x.value = x.dataset.pos; x.dataset.cur = x.dataset.pos; });
      const note = $("#ts-note");
      if (note) note.textContent = "Numbers 1 to 15 start.";
      return;
    }
    if (act === "pickmatch") { state.mid = b.dataset.mid; render(); return; }
    if (act === "report") { openReport(b.dataset.key); return; }
    if (act === "graphic") {
      if (b.dataset.key) { const r = REPORT_CACHE[b.dataset.key]; if (r) openGraphic(graphicInfo(r)); return; }
      const lm = matchById(b.dataset.mid);
      if (lm) openGraphic(graphicInfo(lm));
      return;
    }
    if (act === "ggraphic") {
      const g = allGames().filter(function (x) { return gameReportKey(x) === b.dataset.key && x.us && x.them; })[0];
      if (g) openGraphic(graphicInfo(g, true));
      return;
    }
    if (act === "gshare") {
      if (graphicFile && navigator.share) navigator.share({ files: [graphicFile], title: "An Gleann result" }).catch(function () {});
      return;
    }
    if (act === "signin") { openSignIn(); return; }
    if (act === "signout") { closeSheet(); auth.signOut(); return; }
    if (act === "forgot") {
      const email = ($("#si-email") || {}).value ? $("#si-email").value.trim() : "";
      const err = $("#si-err"), ok = $("#si-ok");
      err.hidden = true; ok.hidden = true;
      if (!email) { err.textContent = "Type your email above first, then tap Forgot password."; err.hidden = false; return; }
      auth.sendPasswordResetEmail(email).then(function () {
        ok.textContent = "If that email has a login, a reset link is on its way. Check your junk folder too."; ok.hidden = false;
      }).catch(function (e) {
        err.textContent = (e && e.code) === "auth/invalid-email" ? "That email doesn't look right." : "Couldn't send the reset email. Try again in a minute.";
        err.hidden = false;
      });
      return;
    }
    if (act === "manage") { openManage(); return; }
    if (act === "sreset" && isAdmin()) {
      const s = (SCORERS || {})[b.dataset.uid];
      if (s && s.email) auth.sendPasswordResetEmail(s.email).then(function () { openManage("Password reset email sent to " + s.email + "."); })
        .catch(function () { toast("Couldn't send the reset email. Try again in a minute."); });
      return;
    }
    if (act === "sremove" && isAdmin()) {
      if (!armed(b, "Tap again to remove")) return;
      const upd = {};
      upd["scorers/" + b.dataset.uid] = null;
      /* the main club admin's remove also takes away admin */
      if (isMainAdmin() && !adminsBlocked && ADMINS && ADMINS[b.dataset.uid] === true) upd["admins/" + b.dataset.uid] = false;
      db.ref().update(upd).then(function () { openManage("Removed. They can no longer change scores."); })
        .catch(function () { toast("That didn't save. Try again."); });
      return;
    }
    if ((act === "sadmin" || act === "sunadmin") && isMainAdmin()) {
      const uid = b.dataset.uid, on = act === "sadmin";
      const nm = ((SCORERS || {})[uid] || {}).name || "They";
      db.ref("admins/" + uid).set(on).then(function () {
        openManage(on ? nm + " is now an admin. They'll see Manage scorers at the bottom of the site when they're signed in."
                      : nm + " is no longer an admin. They can still score.");
      }).catch(function () { toast("That didn't save. Publish the new database rules, then try again."); });
      return;
    }
    if (act === "suboff" || act === "subon") {
      b.parentElement.querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-pressed", String(x === b)); });
      if (act === "subon" && $("#sub-name")) $("#sub-name").value = "";
      if ($("#sub-err")) $("#sub-err").hidden = true;
      return;
    }
    if (!canScore() || !db) return;
    const m = b.dataset.mid ? matchById(b.dataset.mid) : null;
    if (act === "add" && m) openScorerPicker(m, b.dataset.side, b.dataset.kind);
    else if (act === "pick" && m) {
      const no = b.dataset.no ? +b.dataset.no : null;
      addScore(m, "glen", b.dataset.kind, no, b.dataset.name || "");
    } else if (act === "pick-opp" && m) {
      const inp = $("#opp-scorer");
      addScore(m, "opp", b.dataset.kind, null, inp ? inp.value.trim().slice(0, 40) : "");
    } else if (act === "xadd") openGameForm(null);
    else if (act === "teams") openTeamsForm();
    else if (act === "tedit") openTeamsForm(null, b.dataset.id);
    else if (act === "trm") {
      if (!armed(b, "Tap again to remove")) return;
      if ((LIVE.extra || []).some(function (g) { return g.team === b.dataset.id; })) return;
      if (state.team === b.dataset.id) state.team = "all";
      liveRef("teams/" + b.dataset.id).remove().then(function () { openTeamsForm("Team removed."); }).catch(function () { toast("That didn't save. Try again."); });
    }
    else if (act === "xedit") {
      const xg = (LIVE.extra || []).filter(function (x) { return x.id === b.dataset.id; })[0];
      if (xg) openGameForm(xg);
    } else if (act === "xrm") {
      if (!armed(b, "Tap again to remove")) return;
      save(liveRef("fixtures/" + b.dataset.id).remove(), "Game removed");
    } else if (act === "venue") openVenueForm(b.dataset.key);
    else if (act === "vclear") {
      closeSheet();
      save(liveRef("venues/" + b.dataset.key).remove(), "Venue set back to TBC");
    } else if (act === "phase" && m) {
      const key = { pre: "h1", "1h": "ht", ht: "h2", "2h": "ft" }[phase(m)];
      const msg = { h1: "Game started", ht: "Half-time", h2: "2nd half started", ft: "Full-time" }[key];
      if (!key) return;
      const upd = {};
      upd[m.path + "/clock/" + key] = firebase.database.ServerValue.TIMESTAMP;
      if (key === "ft") addResult(m, m.events, upd);
      save(liveRef().update(upd), key === "ft" ? "Full-time. The result is now on the Results tab." : msg);
    } else if (act === "unphase" && m) {
      const k = ["ft", "h2", "ht", "h1"].filter(function (x) { return m.clock[x]; })[0];
      if (!k) return;
      const upd = {};
      upd[m.path + "/clock/" + k] = null;
      if (k === "ft") removeResult(m, upd);
      save(liveRef().update(upd), k === "ft" ? "Full-time undone. The result is off Results until you tap Full-time again." : "Undone");
    } else if (act === "subopen" && m) openSubSheet(m);
    else if (act === "rmsub" && m) {
      if (!armed(b, "✕")) { toast("Tap the red ✕ again to remove that sub."); return; }
      if (phase(m) !== "ft") { save(mref(m, "subs/" + b.dataset.id).remove(), "Sub removed"); return; }
      const upd = {};
      upd[m.path + "/subs/" + b.dataset.id] = null;
      const keep = m.subs.filter(function (x) { return x.id !== b.dataset.id; });
      save(liveRef().update(addResult(m, m.events, upd, keep)), "Sub removed");
    } else if (act === "rm" && m) {
      if (!armed(b, "✕")) { toast("Tap the red ✕ again to remove that score."); return; }
      if (phase(m) !== "ft") { save(mref(m, "events/" + b.dataset.id).remove(), "Score removed"); return; }
      const upd = {};
      upd[m.path + "/events/" + b.dataset.id] = null;
      const left = m.events.filter(function (e) { return e.id !== b.dataset.id; });
      save(liveRef().update(addResult(m, left, upd)), "Score removed. Result updated.");
    } else if (act === "sheet" && m) openTeamSheet(m.team);
    else if (act === "sheet-setup") {
      const v = $("#setup-fixture").value;
      openTeamSheet(v === "other" ? $("#setup-team").value : setupCandidates()[+v].team);
    } else if (act === "clear" && m) {
      if (!armed(b, "Tap again to clear this game")) return;
      if (state.mid === m.id) state.mid = null;
      if (phase(m) !== "ft") { save(mref(m).remove(), "Live game cleared"); return; }
      const upd = addResult(m, m.events, {});
      Object.keys(upd).forEach(function (k) { if (k.indexOf(m.path + "/") === 0) delete upd[k]; });
      upd[m.path] = null;
      save(liveRef().update(upd), "Live game cleared. It's kept in the match centre on the Results tab.");
    } else if (act === "showsetup") { state.showSetup = true; render(); }
    else if (act === "hidesetup") { state.showSetup = false; render(); }
    else if (act === "setup") {
      const v = $("#setup-fixture").value;
      let match;
      if (v === "other") {
        const opp = $("#setup-opp").value.trim();
        if (!opp) { toast("Add the opponent's name first."); $("#setup-opp").focus(); return; }
        match = { team: $("#setup-team").value, opp: opp.slice(0, 40), comp: "Challenge match", venue: $("#setup-venue").value.trim().slice(0, 60), d: londonToday(), ha: $("#setup-ha").value || "H" };
      } else {
        const g = setupCandidates()[+v];
        const vv = venueOf(g);
        match = { team: g.team, opp: g.opp, comp: compLine(g), venue: vv.name || "", d: g.d, gkey: vkey(g), ha: g.ha || "N" };
        if (vv.url) match.mapUrl = vv.url;
        if (g.t) match.t = g.t;
        if (g.src === "club") { match.gid = g.id; delete match.gkey; }
      }
      match.half = +$("#setup-half").value || 30;
      const r = liveRef("matches").push();
      state.mid = r.key;
      state.showSetup = false;
      save(r.set(match), "Live game set up");
    }
  });
  document.addEventListener("change", function (ev) {
    if (ev.target.id === "team") {
      state.team = ev.target.value;
      try { localStorage.setItem("glen-team", state.team); } catch (e) {}
      render();
    } else if (ev.target.id === "x-team") {
      $("#x-newteam").hidden = ev.target.value !== "__new";
      if (ev.target.value === "__new") $("#x-tname").focus();
    } else if (ev.target.id === "setup-fixture") {
      $("#setup-other").hidden = ev.target.value !== "other";
    } else if (ev.target.matches("#ts-form .tsstart select")) {
      tsPick(ev.target);
    }
  });
  document.addEventListener("input", function (ev) {
    /* typing a name for the player going on replaces any bench player tapped */
    if (ev.target.id === "sub-name" && ev.target.value) {
      document.querySelectorAll("#sub-on button").forEach(function (x) { x.setAttribute("aria-pressed", "false"); });
    }
    /* squad names show in the starting-15 lists as they're typed */
    if (ev.target.matches("#ts-form .tssquad input")) {
      const no = ev.target.dataset.no, label = squadLabel(no, ev.target.value.trim());
      document.querySelectorAll('#ts-form .tsstart option[value="' + no + '"]').forEach(function (o) { o.textContent = label; });
    }
  });
  document.addEventListener("submit", function (ev) {
    const form = ev.target;
    const val = function (id) { const el = $("#" + id); return el ? el.value.trim() : ""; };
    const fail = function (id, msg) { const e = $("#" + id); e.textContent = msg; e.hidden = false; };
    if (form.id === "signin-form") {
      ev.preventDefault();
      $("#si-err").hidden = true; $("#si-ok").hidden = true;
      auth.signInWithEmailAndPassword(val("si-email"), $("#si-pass").value).then(function () {
        closeSheet();
        toast("Signed in. Scoring controls are on the Live tab.");
      }).catch(function () { fail("si-err", "That email or password didn't work. Check them and try again."); });
    } else if (form.id === "sub-form") {
      ev.preventDefault();
      if (!canScore() || !db || !subCtx) return;
      const m = matchById(form.dataset.mid);
      if (!m) { closeSheet(); return; }
      const offB = form.querySelector("#sub-off [aria-pressed=true]");
      if (!offB) return fail("sub-err", "Tap who's coming off.");
      const typed = val("sub-name").slice(0, 40);
      const onB = form.querySelector("#sub-on [aria-pressed=true]");
      let on = null;
      if (typed) {
        on = subCtx.spare.filter(function (s) { return s.name.toLowerCase() === typed.toLowerCase(); })[0] || { name: typed };
      } else if (onB) on = subCtx.spare[+onB.dataset.i];
      if (!on) return fail("sub-err", "Tap who's going on, or type their name.");
      const pos = +offB.dataset.pos;
      const cur = lineupNow(m).field[pos] || {};
      if (cur.name && cur.name === on.name) return fail("sub-err", "That's the same player.");
      const at = now(), p = phase(m);
      const s = { pos: pos, offName: cur.name || "", onName: on.name, half: p === "1h" ? 1 : 2, min: minuteAt(m, at), at: at };
      if (cur.no) s.offNo = cur.no;
      if (on.no) s.onNo = on.no;
      if (p === "ht") s.ht = true;
      closeSheet();
      subCtx = null;
      if (p !== "ft") { save(mref(m, "subs").push(s), on.name + " on for " + (cur.name || "No. " + pos)); return; }
      const sk = mref(m, "subs").push().key;
      const supd = {};
      supd[m.path + "/subs/" + sk] = s;
      save(liveRef().update(addResult(m, m.events, supd, m.subs.concat([Object.assign({ id: sk }, s)]))), on.name + " on for " + (cur.name || "No. " + pos));
    } else if (form.id === "x-form") {
      ev.preventDefault();
      if (!canScore() || !db) return;
      const us = val("x-us"), them = val("x-them"), map = val("x-map");
      if ((us || them) && !(/^\d+-\d+$/.test(us) && /^\d+-\d+$/.test(them))) return fail("x-err", "Write both scores as goals-points, like 1-12 and 0-9.");
      if (map && !safeUrl(map)) return fail("x-err", "Paste the full map link, starting with https://");
      const g = { team: val("x-team"), opp: val("x-opp").slice(0, 40), d: val("x-date"), comp: val("x-comp").slice(0, 80),
        round: val("x-round").slice(0, 40), venue: val("x-venue").slice(0, 60) || "TBC", ha: val("x-ha") || "H",
        st: us && them ? "result" : "fixture" };
      if (val("x-time")) g.t = val("x-time");
      if (map) g.map = map.slice(0, 500);
      if (us && them) { g.us = us; g.them = them; }
      if (!g.team || !g.opp || !g.d || !g.comp) return fail("x-err", "Fill in the team, opponent, date and competition.");
      const upd = {};
      if (g.team === "__new") {
        const tname = val("x-tname").slice(0, 40);
        if (!tname) return fail("x-err", "Name the new team.");
        const same = teamByName(tname);
        if (same) g.team = same.id;
        else {
          g.team = liveRef("teams").push().key;
          upd["teams/" + g.team] = { name: tname, group: val("x-tgroup") || "Football" };
        }
      }
      closeSheet();
      const id = form.dataset.id || liveRef("fixtures").push().key;
      upd["fixtures/" + id] = g;
      save(liveRef().update(upd), form.dataset.id ? "Game updated" : "Game added");
    } else if (form.id === "t-form") {
      ev.preventDefault();
      if (!canScore() || !db) return;
      const name = val("t-name").slice(0, 40), group = val("t-group") || "Football", id = form.dataset.id;
      if (!name) return fail("t-err", "Name the team.");
      const same = teamByName(name);
      if (same && same.id !== id) return fail("t-err", "There's already a team called " + same.name + ".");
      const ref = id ? liveRef("teams/" + id) : liveRef("teams").push();
      ref.set({ name: name, group: group }).then(function () { openTeamsForm(name + (id ? " saved." : " added.")); })
        .catch(function () { fail("t-err", "That didn't save. Check you're signed in and try again."); });
    } else if (form.id === "v-form") {
      ev.preventDefault();
      if (!canScore() || !db) return;
      const name = val("v-name").slice(0, 60), url = val("v-url");
      if (!name) return fail("v-err", "Add the venue name.");
      if (url && !safeUrl(url)) return fail("v-err", "Paste the full map link, starting with https://");
      const o = { name: name };
      if (url) o.url = url.slice(0, 500);
      closeSheet();
      save(liveRef("venues/" + form.dataset.key).set(o), "Venue saved");
    } else if (form.id === "ts-form") {
      ev.preventDefault();
      if (!canScore() || !db) return;
      const team = form.dataset.team;
      const lu = {}, used = {};
      SQUAD.forEach(function (n) {
        const v = (form.querySelector("#ts-" + n).value || "").trim();
        if (v) lu["n" + n] = v.slice(0, 40);
      });
      let twice = 0;
      POS.forEach(function (p) {
        const no = +form.querySelector("#tp-" + p.n).value || p.n;
        if (used[no]) twice = twice || no;
        used[no] = true;
        if (no !== p.n) lu["p" + p.n] = no;
      });
      if (twice) return fail("ts-err", "No. " + twice + " is picked for two positions. Pick someone else for one of them.");
      closeSheet();
      /* stored as n1..n30 (names) and p1..p15 (who starts where) so Firebase keeps it as an object */
      save(liveRef("lineups/" + team).set(lu), "Team sheet saved");
    } else if (form.id === "s-form") {
      ev.preventDefault();
      if (!isAdmin()) return;
      const name = val("s-name").slice(0, 40), email = val("s-email"), pass = $("#s-pass").value;
      if (!name || !email) return fail("s-err", "Add their name and email.");
      if (pass.length < 6) return fail("s-err", "Use a password with at least 6 characters.");
      const btn = form.querySelector("button[type=submit]");
      btn.disabled = true; btn.textContent = "Creating…";
      createScorer(name, email, pass).then(function () {
        openManage(name + " can now sign in as a scorer with " + email + ".");
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = "Create login";
        fail("s-err", authMessage(e));
      });
    } else if (form.id === "u-form") {
      ev.preventDefault();
      if (!isAdmin()) return;
      const name = val("u-name").slice(0, 40), uid = val("u-uid");
      if (!/^[A-Za-z0-9]{20,40}$/.test(uid)) return fail("u-err", "That doesn't look like a User UID. Copy it from Firebase, Authentication, Users.");
      db.ref("scorers/" + uid).set({ name: name || "Scorer", email: "" }).then(function () { openManage(name + " added as a scorer."); })
        .catch(function () { fail("u-err", "That didn't save. Publish the new database rules, then try again."); });
    }
  });
  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && !sheet.hidden) closeSheet(); });

  /* Pick up site updates by themselves: phones and Home Screen apps can hold an old copy for a while.
     Reload onto the new version (a new address, so no cached page is reused), but never mid-form or while offline. */
  function checkForUpdate() {
    if (!window.fetch) return;
    fetch("version.json?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j || !j.v || j.v === BUILD || !online || !sheet.hidden) return;
      try {
        const flag = "glen-updated-" + j.v;
        if (sessionStorage.getItem(flag)) return;
        sessionStorage.setItem(flag, "1");
      } catch (e) { return; }
      location.replace(location.pathname + "?v=" + encodeURIComponent(j.v) + location.hash);
    }).catch(function () {});
  }
  setTimeout(checkForUpdate, 3000);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") checkForUpdate(); });

  /* ---------- boot: fixtures ---------- */
  fetch("fixtures.json?v=" + Date.now(), { cache: "no-store" }).then(function (r) {
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }).then(function (d) {
    DATA = d;
    BASE_TEAMS = d.teams || [];
    dataState = "ready";
    syncTeams();
    render();
  }).catch(function () { dataState = "error"; render(); });

  /* ---------- boot: live scores ---------- */
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement("script");
      s.src = src; s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  if (CFG) {
    loadScript(FIREBASE_SDK + "firebase-app-compat.js")
      .then(function () { return Promise.all([loadScript(FIREBASE_SDK + "firebase-database-compat.js"), loadScript(FIREBASE_SDK + "firebase-auth-compat.js")]); })
      .then(function () {
        firebase.initializeApp(CFG);
        db = firebase.database();
        auth = firebase.auth();
        db.ref(".info/serverTimeOffset").on("value", function (s) { serverOffset = s.val() || 0; });
        db.ref(".info/connected").on("value", function (s) {
          const was = online;
          online = s.val() === true;
          if (was !== online && canScore() && state.tab === "live") render();
        });
        auth.onAuthStateChanged(function (u) { user = u; watchRole(u); render(); });
        /* each part of /live is watched on its own, so match reports are only downloaded when someone opens one */
        const PARTS = ["match", "matches", "lineups", "fixtures", "venues", "results", "reportKeys", "teams"];
        const raw = {};
        let loaded = 0;
        PARTS.forEach(function (part) {
          let firstSnap = true;
          liveRef(part).on("value", function (snap) {
            raw[part] = snap.val();
            if (firstSnap) { firstSnap = false; loaded++; }
            if (loaded < PARTS.length) return;
            LIVE = normaliseLive(raw);
            const first = liveState !== "ready";
            liveState = "ready";
            syncTeams();
            const today = londonToday();
            if (first && !tabChosen && LIVE.matches.some(function (m) { return isActive(m) || (m.d === today && !m.clock.ft); })) state.tab = "live";
            render();
          }, function () { liveState = "error"; syncTeams(); render(); });
        });
      })
      .catch(function () { liveState = "error"; syncTeams(); render(); });
  }
})();
