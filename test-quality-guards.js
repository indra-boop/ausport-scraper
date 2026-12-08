'use strict';
const assert = require('node:assert/strict');
const {
  evaluateChannelFill, findEmptyDayRegressions, evaluateQualityGuards,
  MIN_CHANNEL_FILL, MAX_ROW_DROP,
} = require('./qc-rules');

assert.equal(MIN_CHANNEL_FILL, 0.5);
assert.equal(MAX_ROW_DROP, 0.3);

// channel fill
{
  const rows = [{ channels: 'ESPN' }, { channels: '[AU] Kayo' }, { channels: '' }, { channels: '[AU]' }];
  const r = evaluateChannelFill(rows);
  assert.equal(r.filled, 2);
  assert.equal(r.fill, 0.5);
  assert.equal(r.trip, false, '50% exactly is allowed');
  assert.equal(evaluateChannelFill([{ channels: 'A' }, {}, {}]).trip, true);
  assert.equal(evaluateChannelFill([]).trip, false, 'empty input is handled by the row guards');
}

// empty-day regression
{
  const today = new Date(Date.UTC(2026, 11, 8));
  const prev = (day, date, n, dayField = day) =>
    Array.from({ length: n }, () => ({ day: dayField, tanggal: date }));
  const previous = [...prev('sun', '13/12/26', 59), ...prev('mon', '07/12/26', 33), ...prev('sat', '12/12/26', 3)];
  const scrapedHotOnly = [{ day: 'hot', tanggal: '13/12/26' }, ...prev('sat', '12/12/26', 40)];
  const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const r = findEmptyDayRegressions(previous, scrapedHotOnly, days, today);
  // sun: collapsed (featured rows do not count); mon: last run's rows are in the past; sat: has rows.
  assert.deepEqual(r, [{ day: 'sun', previous: 59, current: 0 }]);
  // a day that was already tiny is not a regression
  assert.deepEqual(findEmptyDayRegressions(prev('sun', '13/12/26', 3), [], ['sun'], today), []);
  // healthy
  assert.deepEqual(findEmptyDayRegressions(previous, [...prev('sun', '13/12/26', 50)], ['sun'], today), []);
}

// combined verdict + Monday exemption
{
  const common = {
    previousRows: Array.from({ length: 100 }, () => ({ day: 'tue', tanggal: '09/12/26' })),
    scrapedRows: Array.from({ length: 60 }, () => ({ day: 'tue', tanggal: '09/12/26', channels: 'X' })),
    days: ['tue'],
    sourceToday: new Date(Date.UTC(2026, 11, 8)),
  };
  const tue = evaluateQualityGuards({ ...common, finalCount: 60, targetToday: new Date(Date.UTC(2026, 11, 8)) });
  assert.equal(tue.trip, true);
  assert.match(tue.reasons[0], /row count 60 vs previous 100/);
  const mon = evaluateQualityGuards({ ...common, finalCount: 60, targetToday: new Date(Date.UTC(2026, 11, 14)) });
  assert.equal(mon.trip, false, 'Monday week reset is exempt from the row-drop guard');
  const ok = evaluateQualityGuards({ ...common, finalCount: 75, targetToday: new Date(Date.UTC(2026, 11, 8)) });
  assert.equal(ok.trip, false);
}

console.log('test-quality-guards.js: all assertions passed');
