'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseDayHtml } = require('./scraper');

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
  const rows = parseDayHtml(fixture('hot-events.html'), 'tue');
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

console.log('test-scraper-markup.js: all assertions passed');

const liveFilter = require('./scraper').isEligibleLiveGuideRow;
if (typeof liveFilter !== 'function') throw new Error('live guide filter missing');
if (liveFilter({ title: 'Grand Final Replay', competition: '', home: '', away: '' })) throw new Error('replay leaked');
if (liveFilter({ title: 'Sports Highlights', competition: '', home: '', away: '' })) throw new Error('highlights leaked');
if (!liveFilter({ title: 'Grand Final', competition: 'AFL', home: 'A', away: 'B' })) throw new Error('match filtered');
