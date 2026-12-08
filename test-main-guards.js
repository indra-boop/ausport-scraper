'use strict';
/**
 * End-to-end test of main(): fixtures replace HTTP (test-support/e2e-preload.js),
 * the clock is fixed to Tue 2026-12-08 and nothing leaves the machine. Verifies
 * the blocking guards stop a run BEFORE results.csv is written and BEFORE the
 * dashboard ingest, and that a healthy run still publishes.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const fixture = (name) => fs.readFileSync(path.join(root, 'test-fixtures', name), 'utf8');
require('./scraper'); // makes sure .scraper.assembled.js is built

const DAYS = [
  ['mon', 'Monday', 7], ['tue', 'Tuesday', 8], ['wed', 'Wednesday', 9], ['thu', 'Thursday', 10],
  ['fri', 'Friday', 11], ['sat', 'Saturday', 12], ['sun', 'Sunday', 13],
];

function withHeader(html, weekday, day) {
  return html.replace(/(<h2[^>]*dayInfo[^>]*>[\s\S]*?<\/i>\s*)[^|<]+(\|)/,
    `$1${weekday}, ${String(day).padStart(2, ' ')}. Dec $2`);
}

function makeScenario({ emptyDays = [], stripChannels = false, previousCsv = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ausport-e2e-'));
  const map = {};
  for (const [key, weekday, day] of DAYS) {
    let html = key === 'tue' ? fixture('day-tue-2026-12.html')
      : withHeader(fixture('day-wed-2026-12.html'), weekday, day);
    if (emptyDays.includes(key)) {
      // Source returned a page with the header and the featured block only.
      html = withHeader(fixture('hot-events.html'), weekday, day);
    }
    if (stripChannels) html = html.replace(/<span class="schedule-station stationImg">[^<]*<\/span>/g, '');
    const file = path.join(dir, `${key}.html`);
    fs.writeFileSync(file, html);
    map[key] = file;
  }
  if (previousCsv) fs.writeFileSync(path.join(dir, 'results.csv'), previousCsv);
  return { dir, map };
}

function runMain(scn, extraEnv = {}) {
  const postLog = path.join(scn.dir, 'posts.jsonl');
  const res = spawnSync(process.execPath,
    ['-r', path.join(root, 'test-support', 'e2e-preload.js'), path.join(root, '.scraper.assembled.js')], {
      cwd: scn.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        E2E_PAGE_MAP: JSON.stringify(scn.map),
        E2E_POST_LOG: postLog,
        E2E_FAKE_NOW: '2026-12-08T02:00:00Z',
        DASHBOARD_INGEST_URL: 'http://ingest.invalid/api',
        DASHBOARD_INGEST_TOKEN: 'test-token-not-real',
        MINIMUM_EVENT_ROWS: '1',
        ...extraEnv,
      },
    });
  const posts = fs.existsSync(postLog)
    ? fs.readFileSync(postLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const csvPath = path.join(scn.dir, 'results.csv');
  return { ...res, posts, csv: fs.existsSync(csvPath) ? fs.readFileSync(csvPath, 'utf8') : null };
}

// previous results.csv: 10 regular Sunday rows dated 13/12/26 (as the live CSV had 59)
const COLS = 'day,hari,tanggal,time_aedt,time_wita,hari_wita,tanggal_wita,end_time_wita,end_tanggal_wita,sport,competition,home,away,title,channels,event_url';
const prevRow = (i) => ['sun', 'Minggu', '13/12/26', '3:00PM', '12:00PM', 'Minggu', '13/12/26', '', '', 'Soccer', 'X', `H${i}`, `A${i}`, `H${i} vs A${i}`, '[AU] ESPN', '']
  .map((v) => `"${v}"`).join(',');
const previousCsv = [COLS, ...Array.from({ length: 10 }, (_, i) => prevRow(i))].join('\n') + '\n';

// 1) healthy run publishes, featured events included once, internal field not leaked
{
  const scn = makeScenario();
  const r = runMain(scn);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.posts.length, 1);
  const events = r.posts[0].body.events;
  assert.equal(events.filter((e) => /Lara/.test(e.home)).length, 1, 'featured-only event published once');
  assert.ok(events.every((e) => !('event_id' in e)), 'event_id must not reach the ingest payload');
  assert.ok(events.every((e) => e.channels), 'every published row has a channel');
  assert.ok(!/event_id/.test(r.csv));
}

// 2) a day page that collapsed to featured-only is blocked before CSV + ingest
{
  const scn = makeScenario({ emptyDays: ['sun'], previousCsv });
  const r = runMain(scn);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /day page "sun" has 0 regular rows \(previous run: 10\)/);
  assert.equal(r.posts.length, 0, 'no ingest');
  assert.equal(r.csv, previousCsv, 'results.csv untouched');
  // Explicit manual override proceeds.
  const o = runMain(makeScenario({ emptyDays: ['sun'], previousCsv }), { OVERRIDE_QUALITY_GUARD: '1' });
  assert.equal(o.status, 0, o.stderr + o.stdout);
  assert.equal(o.posts.length, 1);
}

// 3) channel fill below 50% is blocked
{
  const scn = makeScenario({ stripChannels: true });
  const r = runMain(scn);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /channel fill \d+(\.\d)?% \(\d+\/\d+\) < 50%/);
  assert.equal(r.posts.length, 0);
  assert.equal(r.csv, null, 'results.csv not written');
}

// 4) row-count collapse (> 30% vs previous results.csv) is blocked, except on the Monday week reset
{
  const big = [COLS, ...Array.from({ length: 200 }, (_, i) => prevRow(i).replace('"sun"', '"sat"').replace('13/12/26', '12/12/26').replace('13/12/26', '12/12/26'))].join('\n') + '\n';
  const r = runMain(makeScenario({ previousCsv: big }));
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /row count \d+ vs previous 200/);
  assert.equal(r.posts.length, 0);
  assert.equal(r.csv, big);
  const monday = runMain(makeScenario({ previousCsv: big }), { E2E_FAKE_NOW: '2026-12-13T20:00:00Z' }); // Mon 14 Dec 04:00 WITA
  assert.doesNotMatch(monday.stdout + monday.stderr, /row count \d+ vs previous/);
}

console.log('test-main-guards.js: all assertions passed');
