'use strict';
const assert = require('node:assert/strict');
const g = require('./publication-guard');

const row = (o = {}) => ({
  day: 'sat', tanggal: '12/12/26', tanggal_wita: '12/12/26', time_wita: '3:00PM',
  end_time_wita: '', end_tanggal_wita: '', sport: 'Soccer', competition: 'A-league',
  home: 'Auckland FC', away: 'Sydney FC', title: 'Auckland FC - Sydney FC', channels: 'Paramount Australia',
  ...o,
});

// ---- validateRow: timestamps, end > start, plausible duration, empty end is fine
assert.deepEqual(g.validateRow(row()), []);
assert.deepEqual(g.validateRow(row({ time_wita: '25:00PM' })), ['INVALID_TIMESTAMP']);
assert.deepEqual(g.validateRow(row({ tanggal_wita: '31/02/26' })), ['INVALID_TIMESTAMP']);
assert.deepEqual(g.validateRow(row({ end_time_wita: '3:00PM', end_tanggal_wita: '12/12/26' })), ['END_NOT_AFTER_START']);
assert.deepEqual(g.validateRow(row({ end_time_wita: '1:00PM', end_tanggal_wita: '12/12/26' })), ['END_NOT_AFTER_START']);
assert.deepEqual(g.validateRow(row({ end_time_wita: '3:05PM', end_tanggal_wita: '12/12/26' })), ['IMPLAUSIBLE_DURATION']);
assert.deepEqual(g.validateRow(row({ end_time_wita: '11:30PM', end_tanggal_wita: '12/12/26' })), ['IMPLAUSIBLE_DURATION']); // 8.5h soccer
assert.deepEqual(g.validateRow(row({ sport: 'Cricket', end_time_wita: '11:30PM', end_tanggal_wita: '12/12/26' })), []); // test cricket day
assert.deepEqual(g.validateRow(row({ end_time_wita: '1:00AM', end_tanggal_wita: '13/12/26' })), ['IMPLAUSIBLE_DURATION']);
assert.deepEqual(g.validateRow(row({ end_time_wita: '5:00PM', end_tanggal_wita: '12/12/26' })), []);
assert.equal(g.witaToIsoUtc('12/12/26', '8:00AM'), '2026-12-12T00:00:00Z');

// ---- canonical identity + dedupe
{
  const a = row({ channels: 'Paramount Australia' });
  const b = row({ channels: 'Kayo Sports', title: '' });
  assert.equal(g.canonicalEventKey(a), g.canonicalEventKey(b));
  const d = g.dedupeCanonical([a, b]);
  assert.equal(d.length, 1);
  assert.equal(d[0].channels, 'Paramount Australia | Kayo Sports');
  assert.equal(g.countIdenticalDuplicates([a, b]), 1);
  // Different sessions never merge.
  const fp = row({ sport: 'Motorsport', competition: 'Formula 1', home: 'Abu Dhabi Grand Prix', away: '', title: 'Practice 1' });
  const q = { ...fp, title: 'Qualifying' };
  const race = { ...fp, title: 'Race' };
  const replay = { ...fp, title: 'Race Replay' };
  assert.equal(g.dedupeCanonical([fp, q, race, replay]).length, 4);
  // Unsplit "A - B" heading is the same participants as home/away.
  assert.equal(g.canonicalEventKey(row({ home: 'Auckland FC - Sydney FC', away: '' })), g.canonicalEventKey(row()));
  assert.equal(g.sessionType({ title: 'Day 2 Session 1' }), 'day-2');
}

// ---- channel carry: empty never overwrites a known channel; unknown is labelled, never guessed
{
  const prev = [row({ channels: '[AU] Paramount Australia' })];
  const [carried] = g.carryKnownChannels([row({ channels: '' })], prev);
  assert.equal(carried.channels, '[AU] Paramount Australia');
  assert.equal(carried.channel_status, 'CARRIED_FROM_LKG');
  const [unknown] = g.carryKnownChannels([row({ home: 'X', away: 'Y', channels: '' })], prev);
  assert.equal(unknown.channels, '');
  assert.equal(unknown.channel_status, 'CHANNEL_UNKNOWN');
  const [src] = g.carryKnownChannels([row()], prev);
  assert.equal(src.channel_status, 'SOURCE');
}

// ---- per-date plan + LKG
{
  const prev = Array.from({ length: 10 }, (_, i) => row({ home: `H${i}`, day: 'sun', tanggal: '13/12/26', tanggal_wita: '13/12/26' }));
  const fresh = (n, o = {}) => Array.from({ length: n }, (_, i) => row({ home: `H${i}`, day: 'sun', tanggal: '13/12/26', tanggal_wita: '13/12/26', ...o }));
  const plan = (page) => g.planPublication({ pages: [{ day: 'sun', date: '13/12/26', drift: [], error: null, rows: [], ...page }], previousRows: prev, nowIso: '2026-12-08T02:00:00Z', previousVerifiedAt: '2026-12-07T05:08:45Z' });

  let p = plan({ empty: true });
  assert.equal(p.dates[0].status, 'SOURCE_EMPTY');
  assert.equal(p.rows.length, 10);
  assert.ok(p.rows.every((r) => r.source_status === 'SOURCE_EMPTY' && r.last_verified_at === '2026-12-07T05:08:45Z'));
  p = plan({ error: 'network-timeout' });
  assert.equal(p.dates[0].status, 'FETCH_FAILED');
  assert.equal(p.rows.length, 10);
  p = plan({ drift: ['missing #schedule-events'] });
  assert.equal(p.dates[0].status, 'SCHEMA_DRIFT');
  assert.ok(p.warnings.some((w) => /SCHEMA_DRIFT_DETECTED/.test(w)));
  p = plan({ rows: fresh(7) });                                      // 30% drop
  assert.equal(p.dates[0].status, 'PARTIAL_SCRAPE');
  assert.equal(p.rows.length, 10);
  p = plan({ rows: fresh(8) });                                      // 20% drop: warn, publish fresh
  assert.equal(p.dates[0].status, 'FRESH');
  assert.equal(p.rows.length, 8);
  assert.ok(p.warnings.some((w) => /event drop 20.0%/.test(w)));
  p = plan({ rows: [...fresh(9), row({ home: 'Bad', day: 'sun', tanggal: '13/12/26', tanggal_wita: '13/12/26', end_time_wita: '1:00PM', end_tanggal_wita: '13/12/26' })] });
  assert.equal(p.dates[0].status, 'INVALID_ROWS');
  assert.equal(p.rows.length, 10, 'date with an invalid row falls back to LKG');
  assert.equal(p.quarantined.length, 1);
  p = plan({ rows: fresh(10) });
  assert.equal(p.dates[0].status, 'FRESH');
  assert.ok(p.rows.every((r) => r.source_status === 'FRESH' && r.last_verified_at === '2026-12-08T02:00:00Z'));
  // No snapshot for the date: nothing to keep, nothing invented.
  const none = g.planPublication({ pages: [{ day: 'mon', date: '14/12/26', rows: [], drift: [], error: null, empty: true }], previousRows: prev, nowIso: 'x' });
  assert.equal(none.rows.length, 0);
  assert.equal(none.dates[0].lkg, false);
}

// ---- reference checks: Lara-Tszyu and Fury-Joshua
{
  const refs = [
    { sport: 'Boxing', participants: ['Erislandy Lara', 'Tim Tszyu'], reference_kind: 'event_start', reference_start_wita: '2026-12-13T10:00', valid_until: '2026-12-14' },
    { sport: 'Boxing', participants: ['Tyson Fury', 'Anthony Joshua'], reference_kind: 'main_card_start', reference_start_wita: '2026-12-12T07:00', valid_until: '2026-12-13' },
  ];
  const lara = (tanggal, time) => row({ sport: 'Boxing', home: 'Erislandy Lara', away: 'Tim Tszyu', tanggal_wita: tanggal, time_wita: time });
  let r = g.applyReferenceChecks([lara('13/12/26', '10:00AM'), lara('12/12/26', '5:00PM')], refs, '2026-12-08T02:00:00Z');
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].tanggal_wita, '13/12/26');
  assert.equal(r.rows[0].verification_status, 'MATCHES_REFERENCE');
  assert.equal(r.quarantined.length, 1);
  assert.equal(r.quarantined[0].row.time_wita, '5:00PM');
  // Saturday 17:00 alone (17h away) is a conflict too.
  r = g.applyReferenceChecks([lara('12/12/26', '5:00PM')], refs, '2026-12-08T02:00:00Z');
  assert.equal(r.rows.length, 0);
  // Fury-Joshua: source 08:00 vs main card 07:00 -> published, flagged for review.
  const fury = row({ sport: 'Boxing', home: 'Tyson Fury', away: 'Anthony Joshua', time_wita: '8:00AM' });
  r = g.applyReferenceChecks([fury], refs, '2026-12-08T02:00:00Z');
  assert.equal(r.rows[0].verification_status, 'TIME_DIFFERS_FROM_REFERENCE');
  assert.ok(r.flags[0].startsWith('REVIEW Tyson Fury - Anthony Joshua 12/12/26 8:00AM WITA vs reference main_card_start'));
  // Expired references are ignored.
  r = g.applyReferenceChecks([fury], refs, '2026-12-20T00:00:00Z');
  assert.equal(r.rows[0].verification_status, 'UNVERIFIED');
}

// ---- run gates (thresholds)
{
  const rows = (n, filled) => Array.from({ length: n }, (_, i) => row({ home: `H${i}`, channels: i < filled ? 'X' : '' }));
  const gate = (n, filled) => g.evaluateRunGates({ freshRows: rows(n, filled), finalRows: rows(n, n), dates: [] }).gates[0].status;
  assert.equal(gate(100, 100), 'GO');
  assert.equal(gate(100, 98), 'WARN');
  assert.equal(gate(100, 95), 'WARN');
  assert.equal(gate(100, 94), 'BLOCK');
  const dup = g.evaluateRunGates({ freshRows: [], finalRows: [row(), row()], dates: [] });
  assert.equal(dup.gates.find((x) => x.gate === 'identical_duplicates').status, 'BLOCK');
  const many = g.evaluateRunGates({ freshRows: [], finalRows: [], totalDays: 7,
    dates: ['a', 'b', 'c', 'd'].map((day) => ({ day, status: 'FETCH_FAILED', lkg: true, previous: 1 })) });
  assert.equal(many.gates.find((x) => x.gate === 'dates_failed').status, 'BLOCK');
}

// ---- previous-snapshot end times
{
  const legacy = g.repairPreviousEnd(row({ end_time_wita: '11:00PM', end_tanggal_wita: '13/12/26' }));
  assert.equal(legacy.end_time_wita, '');
  assert.equal(legacy.end_time_basis, 'CLEARED_LEGACY_UNTRUSTED');
  const ok = g.repairPreviousEnd(row({ end_time_wita: '5:00PM', end_tanggal_wita: '12/12/26', end_time_basis: 'SOURCE_CALENDAR' }));
  assert.equal(ok.end_time_wita, '5:00PM');
  const bad = g.repairPreviousEnd(row({ end_time_wita: '1:00PM', end_tanggal_wita: '12/12/26', end_time_basis: 'SOURCE_CALENDAR' }));
  assert.equal(bad.end_time_basis, 'CLEARED_INVALID');
}

console.log('test-publication-guard.js: all assertions passed');
