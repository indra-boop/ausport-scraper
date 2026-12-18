'use strict';
/**
 * End-to-end tests of main() on REAL captures: the 7 ausportguide day pages of
 * 2026-12-08 (test-fixtures/page-*-2026-12-08.html) and the REAL results.csv /
 * baseline.json committed by the 2026-12-07 production sync. HTTP, the clock
 * and the dashboard POST are mocked (test-support/e2e-preload.js); nothing
 * leaves the machine.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const fx = (name) => path.join(root, 'test-fixtures', name);
const read = (file) => fs.readFileSync(file, 'utf8');
const { parseCsv } = require('./scraper'); // also builds .scraper.assembled.js

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const PREVIOUS_CSV = read(fx('results-2026-12-07.csv'));
const PREVIOUS = parseCsv(PREVIOUS_CSV);
const NOW = '2026-12-08T02:00:00Z'; // Tue 08 Dec 10:00 WITA

function scenario({ pages = {}, previousCsv = PREVIOUS_CSV, baseline = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ausport-e2e-'));
  const map = {};
  for (const d of DAYS) {
    if (pages[d] !== undefined) {
      const f = path.join(dir, `${d}.html`);
      fs.writeFileSync(f, pages[d]);
      map[d] = f;
    } else {
      map[d] = fx(`page-${d}-2026-12-08.html`);
    }
  }
  if (previousCsv !== null) fs.writeFileSync(path.join(dir, 'results.csv'), previousCsv);
  if (baseline) fs.copyFileSync(fx('baseline-2026-12-07.json'), path.join(dir, 'baseline.json'));
  return { dir, map };
}

function run(scn, { fail = {}, env = {} } = {}) {
  const postLog = path.join(scn.dir, 'posts.jsonl');
  if (fs.existsSync(postLog)) fs.unlinkSync(postLog);
  const res = spawnSync(process.execPath,
    ['-r', path.join(root, 'test-support', 'e2e-preload.js'), path.join(root, '.scraper.assembled.js')], {
      cwd: scn.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        E2E_PAGE_MAP: JSON.stringify(scn.map),
        E2E_FAIL_MAP: JSON.stringify(fail),
        E2E_POST_LOG: postLog,
        E2E_FAKE_NOW: NOW,
        DASHBOARD_INGEST_URL: 'http://ingest.invalid/api',
        DASHBOARD_INGEST_TOKEN: 'test-token-not-real',
        ...env,
      },
    });
  const posts = fs.existsSync(postLog)
    ? read(postLog).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const csvPath = path.join(scn.dir, 'results.csv');
  const reportPath = path.join(scn.dir, 'quality-report.json');
  return {
    ...res,
    out: res.stdout + res.stderr,
    posts,
    csv: fs.existsSync(csvPath) ? read(csvPath) : null,
    rows: fs.existsSync(csvPath) ? parseCsv(read(csvPath)) : [],
    report: fs.existsSync(reportPath) ? JSON.parse(read(reportPath)) : null,
  };
}

const dateOf = (r, d) => r.report.dates.find((x) => x.day === d);
const gate = (r, g) => r.report.gates.find((x) => x.gate === g);

// Real 7 Dec snapshot: how many Sunday 13 Dec rows are there?
const PREV_SUN = PREVIOUS.filter((r) => r.day === 'sun' && r.tanggal === '13/12/26');
assert.equal(PREV_SUN.length, 59, 'real 2026-12-07 results.csv holds 59 rows for Sunday 13/12/26 (source date)');

// 1) Real pages of 2026-12-08: Sunday 13 Dec is empty at the source -> LKG keeps all 59 rows.
const base = run(scenario());
{
  const r = base;
  assert.equal(r.status, 0, r.out);
  assert.equal(r.report.status, 'DEGRADED');
  const sun = dateOf(r, 'sun');
  assert.equal(sun.status, 'SOURCE_EMPTY');
  assert.equal(sun.lkg, true);
  assert.equal(sun.previous, 59);
  const kept = r.rows.filter((x) => x.day === 'sun' && x.tanggal === '13/12/26');
  assert.equal(kept.length, 59, 'all 59 Sunday rows preserved');
  assert.ok(kept.every((x) => x.source_status === 'SOURCE_EMPTY'));
  assert.ok(kept.every((x) => x.last_verified_at === '2026-12-07T05:08:45.536Z'), 'last good run time');
  assert.match(r.out, /::error title=Ausport STALE_SOURCE::sun 13\/12\/26 SOURCE_EMPTY/);
  // The kept rows are SENT, so the aggregator (window replace per source) cannot delete them.
  assert.equal(r.posts.length, 1);
  const sent = r.posts[0].body.events;
  assert.equal(sent.filter((e) => e.day === 'sun' && e.tanggal === '13/12/26').length, 59);
  assert.ok(sent.every((e) => !('event_id' in e)), 'event_id never reaches ingest');
  // Fresh dates: channel fill 211/211 regular + 7/7 featured.
  assert.equal(gate(r, 'channel_coverage').status, 'GO');
  const freshRegular = r.rows.filter((x) => x.source_status === 'FRESH' && x.day !== 'hot');
  assert.equal(freshRegular.length, 211, 'all 211 regular events of the 5 non-empty pages published');
  assert.ok(freshRegular.every((x) => x.channels), 'channel fill 211/211');
  // One row per event: Seahawks-Cowboys and Auckland FC-Sydney FC (featured + listing + archive copies).
  assert.equal(r.rows.filter((x) => /seattle seahawks/i.test(x.home) && x.tanggal_wita === '08/12/26').length, 1);
  assert.equal(r.rows.filter((x) => /auckland fc/i.test(x.home) && x.tanggal_wita === '12/12/26').length, 1);
  // Weekday names are computed from the WITA date (8 Dec 2026 = Selasa).
  assert.ok(r.rows.filter((x) => x.tanggal_wita === '08/12/26').every((x) => x.hari_wita === 'Selasa'));
  // End time never fabricated: no row publishes the source's 120-min calendar default.
  assert.ok(r.rows.every((x) => x.end_time_basis !== 'SOURCE_CALENDAR_DEFAULT_120MIN' || !x.end_time_wita));
  // Legacy (pre-fix, +11h wrong) end times from the 7 Dec CSV are cleared, not republished.
  assert.ok(r.rows.filter((x) => x.end_time_basis === 'CLEARED_LEGACY_UNTRUSTED').every((x) => !x.end_time_wita));
  // Identical duplicates: 0.
  assert.equal(gate(r, 'identical_duplicates').status, 'GO');
}

// 2) Lara-Tszyu: the Sunday 10:00 WITA entry (matches the reviewed reference)
//    is kept; the featured 09:00 copy is quarantined as a conflict, not published.
{
  const lara = base.rows.filter((x) => /lara/i.test(`${x.home} ${x.away}`));
  assert.equal(lara.length, 1);
  assert.equal(lara[0].tanggal_wita, '13/12/26');
  assert.equal(lara[0].time_wita, '10:00AM');
  assert.equal(lara[0].verification_status, 'MATCHES_REFERENCE');
  assert.ok(base.report.quarantined.some((q) => /Lara/.test(q.event) && q.issues.includes('REFERENCE_CONFLICT')));
  // Fury-Joshua: source 08:00 vs main-card reference 07:00 -> published but FLAGGED.
  const fury = base.rows.filter((x) => /tyson fury/i.test(x.home));
  assert.equal(fury.length, 1);
  assert.equal(fury[0].time_wita, '8:00AM');
  assert.equal(fury[0].verification_status, 'TIME_DIFFERS_FROM_REFERENCE');
  assert.ok(base.report.warnings.some((w) => /REVIEW Tyson Fury - Anthony Joshua 12\/12\/26 8:00AM WITA vs reference main_card_start/.test(w)));
}

// 3) Timeout on Thursday -> FETCH_FAILED, Thursday keeps its previous rows, other dates publish.
{
  const r = run(scenario(), { fail: { thu: 'timeout' } });
  assert.equal(r.status, 0, r.out);
  const thu = dateOf(r, 'thu');
  assert.equal(thu.status, 'FETCH_FAILED');
  assert.equal(thu.reason, 'network-timeout');
  assert.equal(thu.lkg, true);
  assert.equal(r.rows.filter((x) => x.tanggal === '10/12/26' && x.day === 'thu').length, thu.previous);
  assert.equal(dateOf(r, 'fri').status, 'FRESH');
}

// 4) Malformed HTML on Wednesday -> SCHEMA_DRIFT_DETECTED, Wednesday keeps its previous rows.
{
  const r = run(scenario({ pages: { wed: '<html><body><div class="xx">Wednesday,  9. Dec<<<</div' } }));
  assert.equal(r.status, 0, r.out);
  const wed = dateOf(r, 'wed');
  assert.equal(wed.status, 'SCHEMA_DRIFT');
  assert.equal(wed.lkg, true);
  assert.match(r.out, /SCHEMA_DRIFT_DETECTED/);
}

// 5) Partial scrape: Friday page cut to its first 20 event cards (> 25% fewer
//    events than the last good snapshot: 20 vs 35) -> PARTIAL_SCRAPE, Friday falls back to LKG.
{
  const cheerio = require('cheerio');
  const $ = cheerio.load(read(fx('page-fri-2026-12-08.html')));
  $('div.list-group-item.d-flex.gap-3.shadow-sm').slice(20).remove(); // 20 of 78 events left
  const cut = $.html();
  const r = run(scenario({ pages: { fri: cut } }));
  assert.equal(r.status, 0, r.out);
  const d = dateOf(r, 'fri');
  assert.equal(d.status, 'PARTIAL_SCRAPE', JSON.stringify(d));
  assert.equal(d.lkg, true);
}

// 6) Most dates fail -> fail closed: nothing written, nothing sent.
{
  const r = run(scenario(), { fail: { tue: 'timeout', wed: 'timeout', thu: 'timeout', fri: 'timeout' } });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /dates_failed/);
  assert.equal(r.posts.length, 0);
  assert.equal(r.csv, PREVIOUS_CSV, 'results.csv untouched');
}

// 7) Channel coverage < 95% -> BLOCK (override proceeds).
{
  const strip = (d) => read(fx(`page-${d}-2026-12-08.html`)).replace(/<span class="schedule-station stationImg">[^<]*<\/span>/g, '');
  const pages = Object.fromEntries(['tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, strip(d)]));
  const r = run(scenario({ pages }));
  assert.notEqual(r.status, 0);
  assert.match(r.out, /channel_coverage/);
  assert.equal(r.posts.length, 0);
  const o = run(scenario({ pages }), { env: { OVERRIDE_QUALITY_GUARD: '1' } });
  assert.equal(o.status, 0, o.out);
}

// 8) Idempotency: a second run on the same inputs produces the same CSV and payload.
{
  const scn = scenario();
  const first = run(scn);
  const second = run(scn);
  assert.equal(first.status, 0, first.out);
  assert.equal(second.status, 0, second.out);
  assert.equal(second.csv, first.csv);
  assert.deepEqual(second.posts[0].body, first.posts[0].body);
}

// All seven pages exhaust their 5xx retries. If the cooldown probe succeeds,
// retry the remaining pages and publish exactly the ordinary guarded result.
{
  const fail = Object.fromEntries(DAYS.map((day) => [day, [500, 500, 500]]));
  const recovered = run(scenario(), { fail });
  assert.equal(recovered.status, 0, recovered.out);
  assert.deepEqual(recovered.posts, base.posts);
  assert.equal(recovered.csv, base.csv);
}

// If the source stays down, only the probe day is retried. Even both operator
// overrides together cannot publish zero fresh rows or advance the baseline.
{
  const scn = scenario();
  const baselinePath = path.join(scn.dir, 'baseline.json');
  const originalBaseline = read(baselinePath);
  const fail = Object.fromEntries(DAYS.map((day) => [day, 500]));
  const outage = run(scn, { fail, env: { OVERRIDE_QUALITY_GUARD: '1', OVERRIDE_BASELINE_GUARD: '1' } });
  assert.notEqual(outage.status, 0, outage.out);
  assert.equal((outage.out.match(/Scraping: /g) || []).length, DAYS.length + 1);
  assert.equal(outage.report.status, 'BLOCKED');
  assert.equal(outage.posts.length, 0);
  assert.equal(outage.csv, PREVIOUS_CSV);
  assert.equal(read(baselinePath), originalBaseline);
}

// exact fresh counts
{
  const freshRegular = base.rows.filter((x) => x.source_status === 'FRESH' && x.day !== 'hot');
  const featuredFresh = base.rows.filter((x) => x.source_status === 'FRESH' && x.day === 'hot');
  console.log(`  e2e: fresh regular rows published ${freshRegular.length}, featured-only ${featuredFresh.length}, LKG ${base.report.lkgRows}, total ${base.rows.length}`);
}

console.log('test-main-guards.js: all assertions passed');

// A successful HTTP response may temporarily omit channel badges. A fresh
// second response restores coverage without disabling the guard or carrying LKG.
{
  const scn = scenario();
  const bad = path.join(scn.dir, 'tue-missing-channels.html');
  fs.writeFileSync(bad, read(fx('page-tue-2026-12-08.html'))
    .replace(/<span class="schedule-station stationImg">[^<]*<\/span>/g, ''));
  scn.map.tue = [bad, fx('page-tue-2026-12-08.html')];
  const recovered = run(scn);
  assert.equal(recovered.status, 0, recovered.out);
  assert.match(recovered.out, /Low channel coverage on tue; retrying once/);
  assert.equal(gate(recovered, 'channel_coverage').status, 'GO');
  assert.deepEqual(recovered.posts, base.posts);
  assert.equal(recovered.csv, base.csv);
}
