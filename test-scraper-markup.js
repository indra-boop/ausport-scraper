'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseDayHtml, getCalendarEndWita } = require('./scraper');
const cheerio = require('cheerio');

const fixture = (name) => fs.readFileSync(
  path.join(__dirname, 'test-fixtures', name),
  'utf8'
);

{
  const rows = parseDayHtml(fixture('event-time-past.html'), 'tue');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].time_aedt, '3:30AM');
  assert.equal(rows[0].home, 'Osasuna');
  assert.equal(rows[0].away, 'Levante');
  assert.equal(rows[0].channels, 'beIN SPORTS 2');
}

{
  // Pre-2026-12 featured markup stays supported as a fallback.
  const rows = parseDayHtml(fixture('hot-events-legacy.html'), 'tue');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, 'hot');
  assert.equal(rows[0].sport, 'Tennis');
  assert.equal(rows[0].competition, 'ATP Winston-Salem');
  assert.equal(rows[0].home, 'Quinn Vandecasteele');
  assert.equal(rows[0].away, 'James Duckworth');
  assert.equal(rows[0].event_url, 'https://ausportguide.com/event/live-tennis/example/123');
}

{
  const rows = parseDayHtml(fixture('generic-h6-p.html'), 'tue');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sport, 'Sailing / Boating');
  assert.equal(rows[0].competition, 'World Rowing Championships');
  assert.equal(rows[0].home, 'World Rowing Championships');
  assert.equal(rows[0].away, '');
  assert.equal(rows[0].title, 'Day 2 Session 1');
  assert.equal(rows[0].end_time_wita, '9:30PM');
  assert.equal(rows[0].end_tanggal_wita, '25/08/26');
  assert.equal(rows[0].channels, 'Fox Sports 506 | Kayo Sports');
}

{
  const grouped = (name, reminder) => `
  <div class="schedule-sport-block">
    <h3 class="schedule-sport-heading"><span>Cricket</span><span>Events · 1</span></h3>
    <div class="panelLeague">
      <div class="leagueTitle"><span class="align-middle">Test Series</span></div>
      <div class="list-group-item d-flex gap-3 shadow-sm">
        <div class="flex-shrink-0">
          <button class="eventTime">1:20PM</button>
          <script>const config = {endDate: "2026-12-09", endTime: "15:20"};</script>
          <button class="web-push-schedule-reminder" data-event-title="${reminder}"></button>
        </div>
        <div class="au-grouped-event">
          <div class="eventText openUrl" data-link="event/live-cricket-test-series-example/123">
            <h6>${name}</h6>
            <div class="schedule-event-meta"><div>Test Series</div></div>
            <div class="fs-10"><i>1st Test, Day 1</i></div>
          </div>
          <div class="text-end">
            <details><summary class="schedule-station">7mate</summary>
              <span class="schedule-station stationImg">7Mate Sydney</span>
              <span class="schedule-station stationImg">7Mate Sydney</span>
              <span class="schedule-station stationImg">7Mate Melbourne</span>
            </details>
            <span class="schedule-station stationImg">Channel 7 Sydney</span>
          </div>
        </div>
      </div>
    </div>
  </div>`;
  const [row] = parseDayHtml(grouped('Home Side - Away Side', 'Home Side vs Away Side'), 'wed');
  assert.equal(row.home, 'Home Side');
  assert.equal(row.away, 'Away Side');
  assert.equal(row.sport, 'Cricket');
  assert.equal(row.channels, '7Mate Sydney | 7Mate Melbourne | Channel 7 Sydney');
  assert.equal(row.end_time_wita, '');
  assert.equal(row.end_tanggal_wita, '');
  const [nonFixture] = parseDayHtml(grouped('Test Cricket - Day 1', 'Day 1'), 'wed');
  assert.equal(nonFixture.home, 'Test Cricket - Day 1');
  assert.equal(nonFixture.away, '');
}

// ---- 2026-12 markup (real captures, test-fixtures/day-*-2026-12.html) ----
const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};

{
  // Channel badges are span.schedule-station.stationImg; home/away must not
  // come from div.schedule-event-meta; sport from summary.schedule-sport-heading.
  const rows = quiet(() => parseDayHtml(fixture('day-sat-2026-12.html'), 'sat'));
  assert.equal(rows.length, 2);
  const auck = rows.find((r) => r.event_id === '1633823');
  assert.equal(auck.home, 'Auckland FC');
  assert.equal(auck.away, 'Sydney FC');
  assert.equal(auck.sport, 'Soccer');
  assert.equal(auck.competition, 'A-league');
  assert.equal(auck.channels, 'Paramount Australia');
  assert.equal(auck.time_aedt, '3:00PM');
  assert.equal(auck.time_wita, '12:00PM');
  assert.equal(auck.tanggal_wita, '12/12/26');
  // calendar endTime 17:00 is Sydney wall-clock (AEDT, UTC+11) -> 14:00 WITA.
  assert.equal(auck.end_time_wita, '2:00PM');
  assert.equal(auck.end_tanggal_wita, '12/12/26');

  const fury = rows.find((r) => r.event_id === '1687067');
  assert.equal(fury.home, 'Tyson Fury');
  assert.equal(fury.away, 'Anthony Joshua');
  assert.equal(fury.sport, 'Boxing');
  assert.equal(fury.channels, 'Netflix');
  assert.equal(fury.time_wita, '8:00AM');
  assert.equal(fury.end_time_wita, '10:00AM');
  for (const r of rows) {
    assert.ok(r.channels, 'every real card has a channel');
    assert.notEqual(r.home, r.away);
  }
}

{
  const rows = quiet(() => parseDayHtml(fixture('day-wed-2026-12.html'), 'wed'));
  assert.equal(rows.length, 2);
  const cairns = rows.find((r) => r.event_id === '1644073');
  assert.equal(cairns.sport, 'Basketball');
  assert.equal(cairns.competition, 'NBL');
  assert.equal(cairns.home, 'Cairns');
  assert.equal(cairns.away, 'Adelaide');
  assert.equal(cairns.channels, 'ESPN');
  assert.equal(cairns.end_time_wita, '6:30PM');
  const cricket = rows.find((r) => r.event_id === '1587783');
  assert.equal(cricket.sport, 'Cricket');
  assert.equal(cricket.away, 'New Zealand');
  assert.equal(cricket.end_time_wita, '', 'grouped card has no verified end');
}

{
  // Hot rows are included in a day page and carry the real instant.
  const rows = quiet(() => parseDayHtml(fixture('day-tue-2026-12.html'), 'tue'));
  const hot = rows.filter((r) => r.day === 'hot');
  assert.equal(hot.length, 7);
  assert.equal(rows.filter((r) => r.day !== 'hot').length, 1);
}

{
  // getCalendarEndWita: Sydney wall-clock via sourceLocalToUtc (AEDT/AEST).
  const end = (script) => getCalendarEndWita(cheerio.load(
    `<div><div class="flex-shrink-0"><script>${script}</script></div></div>`
  )('div').first());
  const aedt = end('const c = {endDate: "2026-12-12", endTime: "17:00", timeZone: "Australia\\/Sydney"};');
  assert.deepEqual(aedt, { endTimeWita: '2:00PM', endTanggalWita: '12/12/26' });
  const aest = end('const c = {endDate: "2026-08-25", endTime: "23:30", timeZone: "Australia\\/Sydney"};');
  assert.deepEqual(aest, { endTimeWita: '9:30PM', endTanggalWita: '25/08/26' });
  // Crosses midnight in WITA: 23:30 AEDT = 20:30 WITA same day; 03:00 AEDT = 00:00 WITA.
  assert.deepEqual(end('const c = {endDate: "2026-12-12", endTime: "03:00", timeZone: "Australia\\/Sydney"};'),
    { endTimeWita: '12:00AM', endTanggalWita: '12/12/26' });
  // No timeZone key -> assume the source zone (Sydney), not UTC.
  assert.equal(end('const c = {endDate: "2026-12-12", endTime: "17:00"};').endTimeWita, '2:00PM');
  // An explicit UTC zone is honoured.
  assert.equal(end('const c = {endDate: "2026-12-12", endTime: "17:00", timeZone: "UTC"};').endTimeWita, '1:00AM');
  assert.deepEqual(end('const c = {};'), { endTimeWita: '', endTanggalWita: '' });
}

console.log('test-scraper-markup.js: all assertions passed');

const liveFilter = require('./scraper').isEligibleLiveGuideRow;
if (typeof liveFilter !== 'function') throw new Error('live guide filter missing');
if (liveFilter({ title: 'Grand Final Replay', competition: '', home: '', away: '' })) throw new Error('replay leaked');
if (liveFilter({ title: 'Sports Highlights', competition: '', home: '', away: '' })) throw new Error('highlights leaked');
if (!liveFilter({ title: 'Grand Final', competition: 'AFL', home: 'A', away: 'B' })) throw new Error('match filtered');
