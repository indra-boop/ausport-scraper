'use strict';
/**
 * Featured block ("Hot events" -> .hot-agenda-row, 2026-12 markup).
 * Fixture: real capture of 2026-12-08 (7 featured rows; rows 6-7 sit inside
 * the collapsed <details> "More" block).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cheerio = require('cheerio');
const {
  parseHotEvents, parseDayHtml, reconcileFeaturedRows, dedupeRows, eventIdFromUrl,
} = require('./scraper');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'test-fixtures', name), 'utf8');
const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};

const html = fixture('hot-events.html');
const hot = parseHotEvents(cheerio.load(html));

// 1) all 7 rows, including the ones inside <details>
assert.equal(hot.length, 7);
assert.ok(html.includes('<details'), 'fixture must contain the "More" <details> block');
const byId = Object.fromEntries(hot.map((r) => [r.event_id, r]));
assert.deepEqual(Object.keys(byId).sort(),
  ['1587783', '1633823', '1644073', '1675366', '1679820', '1687067', '1703205']);

// 2) epoch (data-start) -> Sydney + WITA, DST-aware (AEDT = UTC+11, WITA = UTC+8)
const lara = byId['1703205'];           // data-start 1797123600 = 2026-12-13T01:00Z
assert.equal(lara.time_aedt, '12:00PM');
assert.equal(lara.time_wita, '9:00AM');
assert.equal(lara.tanggal_wita, '13/12/26');
assert.equal(lara.home, 'Erislandy Lara');
assert.equal(lara.away, 'Tim Tszyu');
assert.equal(lara.sport, 'Boxing');
assert.equal(lara.channels, 'Main Event');
const fury = byId['1687067'];
assert.equal(fury.time_aedt, '11:00AM');
assert.equal(fury.time_wita, '8:00AM');
assert.equal(fury.tanggal_wita, '12/12/26');
assert.equal(fury.channels, 'Netflix');
const nfl = byId['1679820'];
assert.equal(nfl.time_wita, '9:15AM');
assert.equal(nfl.competition, 'NFL');
assert.equal(nfl.sport, 'American Football');
assert.equal(nfl.title, 'Seattle Seahawks - Dallas Cowboys');
assert.equal(nfl.event_url, 'https://ausportguide.com/event/live-am-football-nfl-seattleseahawks-dallascowboys/1679820');
// A team-page link is not an event URL
assert.equal(lara.event_url, '');
for (const r of hot) {
  assert.equal(r.day, 'hot');
  assert.ok(r.channels, `featured ${r.event_id} has a channel`);
  assert.ok(r.away, `featured ${r.event_id} is a fixture`);
}

// 3) the same featured block is repeated on every day page: reconcile -> once each
const sevenPages = [];
for (const d of ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']) {
  sevenPages.push(...quiet(() => parseDayHtml(html, d)));
}
assert.equal(sevenPages.length, 49);
const onlyFeatured = reconcileFeaturedRows(sevenPages);
assert.equal(onlyFeatured.rows.length, 7);
assert.equal(onlyFeatured.kept, 7);

// 4) featured + listing rows of the same event id -> one row, channels unioned,
//    listing time stays the source of truth
const listing = quiet(() => parseDayHtml(fixture('day-tue-2026-12.html'), 'tue'))
  .filter((r) => r.day !== 'hot');
const wed = quiet(() => parseDayHtml(fixture('day-wed-2026-12.html'), 'wed'));
const sat = quiet(() => parseDayHtml(fixture('day-sat-2026-12.html'), 'sat'));
const merged = reconcileFeaturedRows([...sevenPages, ...listing, ...wed, ...sat]);
assert.equal(merged.merged, 5);          // fixtures hold listings for 5 of the 7
assert.equal(merged.kept, 2);            // Lara-Tszyu (featured-only) + Adelaide W (no listing in fixtures)
assert.deepEqual(merged.conflicts, []);
assert.equal(merged.rows.filter((r) => r.day === 'hot').length, 2);
assert.equal(merged.rows.find((r) => r.event_id === '1703205').home, 'Erislandy Lara');
const nflRow = merged.rows.find((r) => r.event_id === '1679820');
assert.equal(nflRow.day, 'tue');
assert.equal(nflRow.channels, 'ESPN | DAZN | Kayo Sports');
const final = dedupeRows(merged.rows);
assert.equal(final.filter((r) => /Seahawks/.test(r.home)).length, 1);

// 5) time mismatch between featured and listing is reported, listing wins
{
  const a = { day: 'wed', event_id: '9', time_wita: '1:00PM', tanggal_wita: '09/12/26', channels: 'A', home: 'x', away: 'y' };
  const b = { day: 'hot', event_id: '9', time_wita: '2:00PM', tanggal_wita: '09/12/26', channels: 'B', home: 'x', away: 'y' };
  const r = reconcileFeaturedRows([b, a, b]);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].time_wita, '1:00PM');
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.rows[0].channels, 'A | B');
}

// 6) missing/invalid start is skipped, not guessed
{
  const broken = html.replace(/data-start="\d+"/g, 'data-start=""').replace(/data-start-at="[^"]*"/g, 'data-start-at=""');
  const rows = quiet(() => parseHotEvents(cheerio.load(broken)));
  assert.equal(rows.length, 0);
}

assert.equal(eventIdFromUrl('https://ausportguide.com/event/live-x/1633823'), '1633823');
assert.equal(eventIdFromUrl(''), '');

console.log('test-hot-agenda.js: all assertions passed');

// Reviewed session windows must never suppress a new timing, team or date conflict.
{
  const sessions = require('./reference/reviewed-sessions.json');
  const first = { day: 'sun', event_id: '1716028', sport: 'Tennis', competition: 'United Cup',
    home: 'Australia', away: 'Great Britain', tanggal_wita: '03/01/27', time_wita: '2:30PM', channels: 'A' };
  const next = { ...first, day: 'hot', time_wita: '4:00PM', channels: 'B' };
  const check = (a, b) => reconcileFeaturedRows([{ ...a }, { ...b }], sessions);
  const reviewed = check(first, next);
  assert.equal(reviewed.conflicts.length, 0);
  assert.equal(reviewed.reviewedSessions.length, 1);
  assert.equal(reviewed.rows.length, 1);
  assert.equal(reviewed.rows[0].time_wita, first.time_wita);
  assert.equal(reconcileFeaturedRows([{ ...first }, { ...next }]).conflicts.length, 1);
  for (const change of [{ time_wita: '4:01PM' }, { tanggal_wita: '04/01/27' }, { away: 'Other' },
    { sport: 'Soccer' }]) assert.equal(check(first, { ...next, ...change }).conflicts.length, 1);
  for (const change of [{ home: 'Other' }, { competition: 'Other' }, { event_id: '42' },
    { tanggal_wita: '03/01/28' }]) assert.equal(check({ ...first, ...change }, { ...next, ...change }).conflicts.length, 1);
}
