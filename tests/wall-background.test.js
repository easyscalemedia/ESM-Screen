"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const wall = require("../wall-background");

const ID = "a".repeat(32);
const VERSION = "b".repeat(32);
function projection(overrides) {
  return {
    v: 1,
    revision: 3,
    source: "selected-library",
    images: [{ id: ID, version: VERSION }],
    slotMs: 180000,
    activatedAt: "2026-09-03T10:03:00.000Z",
    revisionOffset: 2,
    schedule: { timezone: "Europe/Amsterdam", on: "07:00", off: "23:00" },
    browserAudio: false,
    output: "cast-group",
    ...(overrides || {})
  };
}
function headers(values) {
  const map = Object.fromEntries(Object.entries(values || {}).map(([key, value]) => [key.toLowerCase(), value]));
  return { get: (key) => map[String(key).toLowerCase()] || null };
}
function response(body, options) {
  const config = options || {};
  return {
    ok: config.ok !== false,
    status: config.status == null ? 200 : config.status,
    headers: headers(config.headers),
    text: async () => body
  };
}

test("strict projection accepts only the narrow fixed contract", () => {
  assert.equal(wall.validate(projection()).revision, 3);
  assert.deepEqual(wall.validate(projection({ schedule: {
    timezone: "Europe/Amsterdam", on: "07:00", off: "23:00", holidays: ["2026-09-08"]
  } })).schedule.holidays, ["2026-09-08"]);
  assert.equal(wall.validate({ ...projection(), url: "https://evil.test/x" }), null);
  assert.equal(wall.validate(projection({ images: [{ id: "https://evil.test", version: VERSION }] })), null);
  assert.equal(wall.validate(projection({ schedule: { timezone: "UTC", on: "07:00", off: "23:00" } })), null);
  assert.equal(wall.validate(projection({ schedule: {
    timezone: "Europe/Amsterdam", on: "07:00", off: "23:00", surprise: []
  } })), null);
  assert.equal(wall.validate(projection({ browserAudio: true })), null);
  assert.equal(wall.validate(projection({ source: "bundled-fallback", images: [] })).source, "bundled-fallback");
  assert.equal(wall.validate(projection({ source: "bundled-fallback" })), null);
});

test("Wall Controls holidays are valid calendar dates and bounded", () => {
  const schedule = (holidays) => ({ timezone: "Europe/Amsterdam", on: "07:00", off: "23:00", holidays });
  assert.ok(wall.validateSchedule(schedule([])));
  assert.ok(wall.validateSchedule(schedule(Array(wall.MAX_HOLIDAYS).fill("2026-09-08"))));
  assert.equal(wall.validateSchedule(schedule(Array(wall.MAX_HOLIDAYS + 1).fill("2026-09-08"))), null);
  for (const invalid of ["2026-9-08", "2026-02-29", "2026-04-31", "not-a-date", 20260908]) {
    assert.equal(wall.validateSchedule(schedule([invalid])), null);
  }
  assert.ok(wall.validateSchedule(schedule(["2028-02-29"])));
});

test("image URLs are constructed only from fixed origin and opaque descriptors", () => {
  assert.equal(wall.imageUrl({ id: ID, version: VERSION }),
    wall.ORIGIN + "/wall-background/display-image?id=" + ID + "&v=" + VERSION);
  assert.equal(wall.imageUrl({ id: ID, version: "https://evil.test" }), null);
  assert.equal(wall.imageUrl({ id: ID, version: VERSION, url: "https://evil.test" }), null);
});

test("selection activates and advances on exact common UTC boundaries", () => {
  const feed = projection();
  const activation = Date.parse(feed.activatedAt);
  assert.equal(wall.pick(feed, activation - 1), null);
  assert.equal(wall.pick(feed, activation).slot, 0);
  assert.equal(wall.pick(feed, activation + feed.slotMs - 1).slot, 0);
  assert.equal(wall.pick(feed, activation + feed.slotMs).slot, 1);
  const two = projection({ images: [{ id: ID, version: VERSION }, { id: "c".repeat(32), version: "d".repeat(32) }] });
  assert.notEqual(wall.pick(two, activation).index, wall.pick({ ...two, revisionOffset: 3 }, activation).index);
});

test("bundled fallback is deterministic on the same UTC clock", () => {
  const boundary = Date.parse("2026-09-03T10:05:00.000Z");
  const one = wall.bundledPick(12, boundary);
  const two = wall.bundledPick(12, boundary);
  assert.deepEqual(one, two);
  assert.equal(wall.bundledPick(12, boundary + wall.BUNDLED_SLOT_MS).slot, one.slot + 1);
  assert.equal(wall.bundledPick(0, boundary), null);
  assert.equal(wall.BUNDLED_SLOT_MS, 300000);
  assert.equal(wall.SLOT_MS, 180000);            // the feed contract is a separate constant
});

test("bundled fallback shows every slide once before any repeat, in a fresh order each day", () => {
  const n = 190, day = 86400000;
  const start = Math.floor(Date.parse("2026-09-07T00:00:00.000Z") / day) * day;   // a UTC midnight
  // Within one day: the 190 consecutive slots from midnight are a permutation.
  const seen = new Set();
  for (let s = 0; s < n; s++) seen.add(wall.bundledPick(n, start + s * wall.BUNDLED_SLOT_MS).index);
  assert.equal(seen.size, n);
  // Any 16-hour screen day (192 slots) with 190 slides repeats at most the two that wrap.
  const dayIdx = [];
  for (let s = 0; s < 192; s++) dayIdx.push(wall.bundledPick(n, start + 7 * 3600000 + s * wall.BUNDLED_SLOT_MS).index);
  assert.ok(new Set(dayIdx).size >= 190);
  // Different days, different order; same day, same order on every TV.
  const a = Array.from({ length: 10 }, (_, s) => wall.bundledPick(n, start + s * wall.BUNDLED_SLOT_MS).index);
  const b = Array.from({ length: 10 }, (_, s) => wall.bundledPick(n, start + day + s * wall.BUNDLED_SLOT_MS).index);
  assert.notDeepEqual(a, b);
  assert.deepEqual(a, Array.from({ length: 10 }, (_, s) => wall.bundledPick(n, start + s * wall.BUNDLED_SLOT_MS + 1234).index));
});

test("client omits credentials, revalidates by ETag and promotes pending revisions", async () => {
  const first = projection({ activatedAt: "2026-09-03T10:00:00.000Z" });
  const future = projection({ revision: 4, revisionOffset: 3, activatedAt: "2026-09-03T10:06:00.000Z" });
  const calls = [];
  const replies = [
    response(JSON.stringify(first), { headers: { etag: '"one"' } }),
    response(JSON.stringify(future), { headers: { etag: '"two"' } }),
    response("", { status: 304, ok: false })
  ];
  const client = new wall.Client(async (url, options) => {
    calls.push({ url, options });
    return replies.shift();
  });
  assert.equal((await client.refresh(Date.parse("2026-09-03T10:01:00Z"))).revision, 3);
  assert.equal((await client.refresh(Date.parse("2026-09-03T10:04:00Z"))).revision, 3);
  assert.equal(client.current(Date.parse("2026-09-03T10:06:00Z")).revision, 4);
  assert.equal((await client.refresh(Date.parse("2026-09-03T10:07:00Z"))).revision, 4);
  assert.equal(calls[0].url, wall.FEED_URL);
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.cache, "no-cache");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[0].options.referrerPolicy, "no-referrer");
  assert.equal(calls[2].options.headers["If-None-Match"], '"two"');
  client.clear();
  assert.equal(client.current(), null);
});

test("client rejects oversized bodies and malformed JSON", async () => {
  const tooLarge = new wall.Client(async () => response("", { headers: { "content-length": String(wall.MAX_BYTES + 1) } }));
  await assert.rejects(tooLarge.refresh(), /too large/);
  const malformed = new wall.Client(async () => response("{"));
  await assert.rejects(malformed.refresh(), /invalid display JSON/);
  const multibyte = new wall.Client(async () => response('"€'.repeat(12000) + '"'));
  await assert.rejects(multibyte.refresh(), /too large/);
});

test("client holds the last good feed through failures, then lets it go stale", async () => {
  const t0 = Date.parse("2026-09-03T10:04:00Z");   // after activatedAt
  const replies = [
    () => response(JSON.stringify(projection()), { headers: { etag: '"one"' } }),
    () => { throw new TypeError("Failed to fetch"); },
    () => response("", { status: 503, ok: false }),
    () => response("", { status: 304, ok: false }),
    () => { throw new TypeError("Failed to fetch"); },
  ];
  const client = new wall.Client(async () => replies.shift()());
  assert.equal(client.held(t0), null, "nothing held before a first good answer");
  assert.equal((await client.refresh(t0)).revision, 3);
  await assert.rejects(client.refresh(t0 + 30000), /Failed to fetch/);
  assert.equal(client.held(t0 + 30000).revision, 3, "one failed poll keeps the feed");
  await assert.rejects(client.refresh(t0 + 60000), /503/);
  assert.equal(client.held(t0 + wall.STALE_MS).revision, 3, "held up to STALE_MS");
  assert.equal(client.held(t0 + wall.STALE_MS + 1), null, "then it goes stale");
  // a 304 counts as a fresh good answer
  assert.equal((await client.refresh(t0 + wall.STALE_MS - 1000)).revision, 3);
  await assert.rejects(client.refresh(t0 + wall.STALE_MS + 1000));
  assert.ok(client.held(t0 + wall.STALE_MS + 1000), "the 304 restarted the clock");
  client.clear();
  assert.equal(client.held(t0), null);
});

test("app keeps the feed on transient errors and image failures instead of dropping it", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const refresh = app.slice(app.indexOf("async function refreshWallFeed"), app.indexOf("/* ---------- Weather"));
  assert.match(refresh, /catch \(_\) \{[^}]*if \(!wallClient\.held\(Date\.now\(\)\)\) useBundledFallback\(\)/);
  assert.match(app, /probe\.onerror = \(\) => \{ if \(wallFeed && displayedSrc === src\) holdFeedImages\(\); \}/);
  assert.doesNotMatch(app, /probe\.onerror = [^\n]*useBundledFallback/);
});

test("Dutch public holidays are exact for 2026 and 2027", () => {
  assert.deepEqual(wall.dutchPublicHolidays(2026), [
    "2026-01-01", "2026-04-03", "2026-04-05", "2026-04-06", "2026-04-27",
    "2026-05-05", "2026-05-14", "2026-05-24", "2026-05-25", "2026-12-25", "2026-12-26"
  ]);
  assert.deepEqual(wall.dutchPublicHolidays(2027), [
    "2027-01-01", "2027-03-26", "2027-03-28", "2027-03-29", "2027-04-27",
    "2027-05-05", "2027-05-06", "2027-05-16", "2027-05-17", "2027-12-25", "2027-12-26"
  ]);
  assert.deepEqual(wall.easterSunday(2026), { year: 2026, month: 4, day: 5 });
  assert.deepEqual(wall.easterSunday(2027), { year: 2027, month: 3, day: 28 });
  assert.equal(wall.dutchPublicHolidays(2025).includes("2025-04-26"), true);
  assert.equal(wall.dutchPublicHolidays(2025).includes("2025-04-27"), false);
});

test("Amsterdam calendar parts come from the local timezone across DST", () => {
  assert.deepEqual(wall.amsterdamParts(Date.parse("2026-03-29T00:30:00Z")),
    { year: 2026, month: 3, day: 29, weekday: 7, hour: 1, minute: 30 });
  assert.deepEqual(wall.amsterdamParts(Date.parse("2026-03-29T01:30:00Z")),
    { year: 2026, month: 3, day: 29, weekday: 7, hour: 3, minute: 30 });
  assert.deepEqual(wall.amsterdamParts(Date.parse("2026-10-25T01:30:00Z")),
    { year: 2026, month: 10, day: 25, weekday: 7, hour: 2, minute: 30 });
});

test("office schedule includes weekdays and Saturday but excludes Sunday and holidays", () => {
  assert.equal(wall.isOfficeActive(Date.parse("2026-09-07T10:00:00Z")), true); // Monday
  assert.equal(wall.isOfficeActive(Date.parse("2026-09-11T10:00:00Z")), true); // Friday
  assert.equal(wall.isOfficeActive(Date.parse("2026-09-12T10:00:00Z")), true); // Saturday
  assert.equal(wall.isOfficeActive(Date.parse("2026-09-13T10:00:00Z")), false); // Sunday
  assert.equal(wall.isOfficeActive(Date.parse("2026-04-27T10:00:00Z")), false); // King's Day
  assert.equal(wall.isOfficeActive(Date.parse("2027-05-06T10:00:00Z")), false); // Ascension Day
});

test("Wall Controls holiday dates supplement deterministic local closures", () => {
  const schedule = { timezone: "Europe/Amsterdam", on: "07:00", off: "23:00", holidays: ["2026-09-08"] };
  assert.equal(wall.isOfficeActive(Date.parse("2026-09-08T10:00:00Z")), true);
  assert.equal(wall.isOfficeActive(Date.parse("2026-09-08T10:00:00Z"), schedule), false);
  assert.equal(wall.isOfficeActive(Date.parse("2026-04-27T10:00:00Z"), {
    timezone: "Europe/Amsterdam", on: "07:00", off: "23:00"
  }), false);
});

test("app wires only the active feed schedule into the office-active decision", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(app, /activeFeed\s*=\s*wallClient\.current\(Date\.now\(\)\)/);
  assert.match(app, /isDaytime\(Date\.now\(\), activeSchedule\)/);
});

test("office hours remain 07:00 inclusive and 23:00 exclusive across CET and CEST", () => {
  assert.equal(wall.isOfficeActive(Date.parse("2026-01-15T05:59:00Z")), false);
  assert.equal(wall.isOfficeActive(Date.parse("2026-01-15T06:00:00Z")), true);
  assert.equal(wall.isOfficeActive(Date.parse("2026-01-15T21:59:00Z")), true);
  assert.equal(wall.isOfficeActive(Date.parse("2026-01-15T22:00:00Z")), false);
  assert.equal(wall.isOfficeActive(Date.parse("2026-07-15T04:59:00Z")), false);
  assert.equal(wall.isOfficeActive(Date.parse("2026-07-15T05:00:00Z")), true);
  assert.equal(wall.isOfficeActive(Date.parse("2026-07-15T20:59:00Z")), true);
  assert.equal(wall.isOfficeActive(Date.parse("2026-07-15T21:00:00Z")), false);
});

test("repository retires PAT writes and published admin assets; audio starts from script and self-heals", () => {
  const root = path.join(__dirname, "..");
  const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const remote = fs.readFileSync(path.join(root, "remote.html"), "utf8");
  const workflow = fs.readFileSync(path.join(root, ".github/workflows/deploy-pages.yml"), "utf8");
  const active = [app, html, remote, workflow, fs.readFileSync(path.join(root, "shared.js"), "utf8")].join("\n");
  assert.doesNotMatch(active, /esm-screen\.ghtoken|api\.github\.com\/repos|Authorization:\s*Bearer|localStorage/);
  // Audio is started from script, never the `autoplay` attribute: the page must
  // be able to tell a browser that refused (wait for a click) from a stream that
  // died (reconnect, then fall back), and the logo must remain a start button.
  assert.match(html, /<audio\b[^>]*id="bgAudio"/i);
  assert.doesNotMatch(html, /<audio\b[^>]*\bautoplay\b/i);
  assert.match(app, /function tryAutoplay\(\)/);
  assert.match(app, /NotAllowedError/);
  assert.match(app, /function logoPress\(\)\s*\{[^}]*startMusic\(\)/);
  assert.match(app, /function watchdog\(\)/);
  assert.match(app, /function reconnect\(\)/);
  assert.match(app, /function probeIntended\(\)/);
  // The fallback chain names real stations, and every station URL is HTTPS —
  // an http:// stream is silently blocked on the https:// page.
  require("../shared.js");
  const stations = globalThis.ESM.STATIONS;
  const chain = JSON.parse(app.match(/const BACKUP_CHAIN = (\[[^\]]*\]);/)[1]);
  assert.ok(chain.length >= 3);
  for (const id of chain) assert.ok(stations.some((s) => s.id === id), "unknown station in BACKUP_CHAIN: " + id);
  for (const s of stations) for (const u of globalThis.ESM.stationUrls(s)) assert.match(u, /^https:\/\//, s.id);
  assert.equal(new Set(stations.map((s) => s.id)).size, stations.length, "duplicate station id");
  assert.match(remote, /public screen remote has retired/i);
  assert.doesNotMatch(workflow, /cp .*remote\.(?:js|css)|cp .*config\.json/);
  assert.match(workflow, /actions\/deploy-pages/);
});

test("content security policy names every host the page talks to, and nothing inline", () => {
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(meta, "CSP meta missing");
  const csp = Object.fromEntries(meta[1].split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
    const [name, ...src] = d.split(/\s+/); return [name, src];
  }));
  assert.deepEqual(csp["default-src"], ["'none'"]);
  assert.deepEqual(csp["script-src"], ["'self'"]);
  assert.doesNotMatch(meta[1], /unsafe-inline|unsafe-eval|\bhttp:/);
  for (const d of ["object-src", "base-uri", "form-action", "frame-src", "worker-src"]) assert.deepEqual(csp[d], ["'none'"], d);
  assert.match(html, /<meta name="referrer" content="no-referrer"/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, "inline <script> would be blocked by script-src 'self'");
  assert.doesNotMatch(html, /\sstyle="/, "inline style attributes would be blocked by style-src");
  // every audio host is allowed as media and as a connect target (the fallback probe fetches it)
  require("../shared.js");
  const allowed = (list, host) => list.some((src) => src === "https://" + host ||
    (src.startsWith("https://*.") && host.endsWith(src.slice("https://*".length))));
  for (const st of globalThis.ESM.STATIONS) {
    for (const u of globalThis.ESM.stationUrls(st)) {
      const host = new URL(u).host;
      assert.ok(allowed(csp["media-src"], host), "media-src lacks " + host);
      assert.ok(allowed(csp["connect-src"], host), "connect-src lacks " + host);
    }
  }
  // CSP is enforced on redirect hops too: the hosts the stations were observed
  // redirecting to (Sept 2026) must be allowed as well.
  for (const host of ["fluxfm.streamabc.net", "streams.radiomast.io", "reyfm.stream37.radiohost.de",
                      "0nlineradio.stream42.radiohost.de", "13683.live.streamtheworld.com"]) {
    assert.ok(allowed(csp["media-src"], host), "media-src lacks redirect target " + host);
    assert.ok(allowed(csp["connect-src"], host), "connect-src lacks redirect target " + host);
  }
  assert.ok(allowed(csp["connect-src"], new URL(wall.FEED_URL).host), "connect-src lacks the Scale OS feed");
  assert.ok(allowed(csp["img-src"], new URL(wall.FEED_URL).host), "img-src lacks the Scale OS images");
  assert.ok(allowed(csp["connect-src"], "api.open-meteo.com"));
  assert.ok(csp["img-src"].includes("data:"), "the grain texture and favicon are data: URIs");
  // the audio element must not opt into CORS mode: stations without ACAO would then fail to play
  assert.doesNotMatch(html, /<audio\b[^>]*crossorigin/);
});

test("workflows pin every action to a commit SHA and every pip package to a version", () => {
  const dir = path.join(__dirname, "..", ".github/workflows");
  for (const f of fs.readdirSync(dir)) {
    const wf = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of wf.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, f + ": " + m[1]);
    for (const m of wf.matchAll(/pip install ([^|\n\\]*)/g)) {
      assert.match(m[1], /--only-binary=:all:/, f);
      for (const pkg of m[1].split(/\s+/).filter((t) => t && !t.startsWith("-"))) assert.match(pkg, /==\d/, f + ": " + pkg);
    }
    // A plain (unquoted, non-block) YAML scalar may not contain ": ": GitHub
    // then rejects the whole workflow before any job runs (it broke a deploy once).
    for (const m of wf.matchAll(/^[ \t]*(?:-[ \t]+)?[\w-]+:[ \t]+([^|>'"\s#][^\n]*)$/gm)) {
      assert.doesNotMatch(m[1].replace(/\s#.*$/, ""), /:\s/, f + ": unquoted ': ' in " + m[1]);
    }
  }
});

test("the retired remote's preview channel and config export are gone", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.doesNotMatch(app, /addEventListener\("message"|postMessage|forceNight|configForExport/);
  require("../shared.js");
  for (const k of ["pickConfig", "sameConfig", "normalizeConfig", "compactPlaylist", "REPO", "SITE", "CONFIG_KEYS"])
    assert.equal(globalThis.ESM[k], undefined, k);
});

test("the particle loop stops at night and with particles off", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(app, /function frame\(t\) \{\s*if \(!particlesWanted\(\)\) \{ rafId = null;[^}]*return; \}/);
  assert.match(app, /cancelAnimationFrame\(rafId\)/);
  const schedule = app.slice(app.indexOf("function applySchedule"), app.indexOf("/* ---------- Ambient particle canvas"));
  assert.match(schedule, /syncParticles\(\)/);
});

test("backdrop.html runs under a strict CSP with no inline script or style", () => {
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "backdrop.html"), "utf8");
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(meta, "CSP meta missing");
  const csp = Object.fromEntries(meta[1].split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
    const [name, ...src] = d.split(/\s+/); return [name, src];
  }));
  assert.deepEqual(csp["default-src"], ["'none'"]);
  assert.deepEqual(csp["script-src"], ["'self'"]);
  assert.deepEqual(csp["connect-src"], ["'self'"]);
  assert.deepEqual(csp["img-src"], ["'self'"]);
  assert.doesNotMatch(meta[1], /unsafe-inline|unsafe-eval|\bhttp:/);
  assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/g, ""), /<script(?![^>]*\bsrc=)|<style|\sstyle="/);
  const wf = fs.readFileSync(path.join(root, ".github/workflows/deploy-pages.yml"), "utf8");
  assert.match(wf, /cp [^\n]*backdrop\.html backdrop\.js backdrop\.css _site\//);
});

test("clock is on by default, and the retired Lofi Girl relay is gone", () => {
  require("../shared.js");
  assert.equal(globalThis.ESM.CONFIG_DEFAULTS.clock, true);
  assert.equal(globalThis.ESM.CONFIG_DEFAULTS.musicStation, "lautlofi");
  assert.equal(globalThis.ESM.findStation("lofigirl").id, "lautlofi", "a saved old id falls back to the default");
  assert.ok(!globalThis.ESM.STATIONS.some((s) => /onrender\.com/.test(JSON.stringify(s)) || s.keepalive));
  const root = path.join(__dirname, "..");
  assert.ok(!fs.existsSync(path.join(root, "radio-relay")), "the relay code is deleted");
  assert.ok(!fs.existsSync(path.join(root, ".github/workflows/relay-keepalive.yml")));
  assert.doesNotMatch(fs.readFileSync(path.join(root, "app.js"), "utf8"), /keepalive|onrender\.com\/lofi/i);
});

test("the published page names no office address and signposts nothing to the controller", () => {
  const root = path.join(__dirname, "..");
  const host = new URL(wall.ORIGIN).host;
  // Everything the deploy workflow copies to the live site.
  const published = ["index.html", "remote.html", "backdrop.html", "backdrop.js", "backdrop.css", "app.js", "shared.js",
                     "wall-background.js", "styles.css", "assets/README.md", "embed/README.md",
                     "embed/esm-backdrop.js", "embed/demo.html"];
  for (const f of published) {
    const body = fs.readFileSync(path.join(root, f), "utf8");
    assert.doesNotMatch(body, /Boschcour|6221\s*JR/i, f + " names the office address");
    // The origin is allowed in exactly two places, because the browser needs it:
    // the feed constant it fetches, and the CSP allowlist that permits that fetch.
    if (f === "wall-background.js" || f === "index.html") continue;
    assert.ok(!body.includes(host), f + " points at the controller");
  }
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const esc = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.doesNotMatch(html, new RegExp('href="https?://' + esc), "index.html links to the controller");
  assert.doesNotMatch(html, new RegExp('<a\\b[^>]*' + esc), "index.html anchors the controller");
  const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.doesNotMatch(app, /location\.(?:href|assign|replace)\s*=\s*["']https?:\/\//,
    "app.js navigates the TV to an external site");
  // The repository docs are not published, but it is a public repo.
  for (const f of ["README.md", "HANDOFF.md"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), "utf8"), /Boschcour|6221\s*JR/i, f + " names the office address");
  }
});


test("feed polls distinguish visible pages, hidden pages and unsupported visibility", async () => {
  const oldDocument = global.document;
  const calls = [];
  const client = new wall.Client(async (url, options) => {
    calls.push({url, options});
    return response(JSON.stringify(projection()));
  });
  try {
    global.document = { visibilityState: "visible" };
    await client.refresh();
    global.document.visibilityState = "hidden";
    await client.refresh();
    global.document.visibilityState = "unsupported";
    await client.refresh();
    assert.deepEqual(calls.map(c => c.url), [wall.FEED_URL + "?visibility=visible", wall.FEED_URL + "?visibility=hidden", wall.FEED_URL]);
    for (const call of calls) {
      const url = new URL(call.url);
      assert.equal(url.origin + url.pathname, wall.FEED_URL);
      assert.equal(call.options.credentials, "omit");
      assert.equal(call.options.redirect, "error");
    }
  } finally {
    if (oldDocument === undefined) delete global.document;
    else global.document = oldDocument;
  }
});

test("Christmas ornament rotation matches Scale OS and the season window", () => {
  require("../shared.js");
  const esm = globalThis.ESM;
  assert.equal(esm.ornamentForDay("2026-11-28", 7), 1);
  assert.equal(esm.ornamentForDay("2026-12-04", 7), 7);
  assert.equal(esm.ornamentForDay("2026-12-05", 7), 1);
  assert.equal(esm.ornamentForDay("2026-11-27", 7), 7);
  assert.equal(esm.ornamentUrl(3), "assets/christmas/ornaments/03.webp");
  const files = fs.readdirSync(path.join(__dirname, "..", "assets", "christmas", "ornaments"));
  assert.equal(files.length, esm.ORNAMENT_COUNT);
  assert.equal(esm.inChristmasSeason(Date.parse("2026-12-24T12:00:00Z")), true);
  assert.equal(esm.inChristmasSeason(Date.parse("2026-11-27T12:00:00Z")), false);
  assert.equal(esm.inChristmasSeason(Date.parse("2027-01-07T12:00:00Z")), false);
});
