'use strict';
/**
 * Per-date publication guard for ausport-scraper (2026-12-08 mitigation).
 *
 * Pure functions (no I/O) used by main() in the assembled scraper:
 *  - validateRow                 row-level timestamp / end-time / duration checks
 *  - canonicalEventKey           sport + competition + participants + start + session
 *  - dedupeCanonical             one row per canonical event, channels unioned
 *  - carryKnownChannels          an empty channel never overwrites a known one
 *  - planPublication             per-date status + Last Known Good (LKG) fallback
 *  - applyReferenceChecks        flag/quarantine rows that conflict with reviewed
 *                                reference times (never silently trust the source)
 *  - evaluateRunGates            run-level gates (channel coverage, duplicates,
 *                                majority-of-dates failure)
 *
 * Date-level statuses (source_status column):
 *   FRESH            scraped and validated this run
 *   SOURCE_EMPTY     page had no events although the last good snapshot had some
 *   FETCH_FAILED     timeout / HTTP error
 *   SCHEMA_DRIFT     primary selectors missing (markup changed) and no events read
 *   PARTIAL_SCRAPE   events dropped > 25% vs the last good snapshot of that date
 *   INVALID_ROWS     >= 1 row with invalid timestamp / end <= start / implausible duration
 * Any status other than FRESH on a row means the row is the previous snapshot of
 * that date (LKG), kept so the aggregator (which replaces the whole WITA window
 * per source) does not delete it. last_verified_at tells when it was last seen.
 */

const THRESHOLDS = Object.freeze({
  channelCoverageWarn: 0.99,   // < 99% -> WARN
  channelCoverageBlock: 0.95,  // < 95% -> BLOCK (run)
  dateDropWarn: 0.10,          // > 10% -> WARN
  dateDropBlock: 0.25,         // > 25% -> date falls back to LKG
  referenceConflictMinutes: 360, // > 6h from a reviewed reference -> quarantine
});

const LKG_STATUSES = ['SOURCE_EMPTY', 'FETCH_FAILED', 'SCHEMA_DRIFT', 'PARTIAL_SCRAPE', 'INVALID_ROWS'];

const LONG_SPORTS = /cricket|golf|tennis|cycling|motor|formula|f1|nascar|supercars|athletic|sailing|rowing|darts|snooker|wrestling|wwe|multi|olympic|esports|horse|racing|triathlon|marathon/i;

function clean(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

/** "dd/mm/yy" + "h:mmAM" (WITA wall clock) -> minutes since epoch (UTC+8 removed). Null if invalid. */
function witaToEpochMinutes(tanggal, clock) {
  const d = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(clean(tanggal));
  const t = /^(\d{1,2}):([0-5]\d)\s*(AM|PM)$/i.exec(clean(clock));
  if (!d || !t) return null;
  let h = Number(t[1]);
  if (h < 1 || h > 12) return null;
  if (/PM/i.test(t[3]) && h !== 12) h += 12;
  if (/AM/i.test(t[3]) && h === 12) h = 0;
  const day = Number(d[1]);
  const month = Number(d[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(2000 + Number(d[3]), month - 1, day, h, Number(t[2])) - 8 * 3600000;
  const back = new Date(ms + 8 * 3600000);
  if (back.getUTCDate() !== day) return null; // 31/02 etc.
  return ms / 60000;
}

function witaToIsoUtc(tanggal, clock) {
  const m = witaToEpochMinutes(tanggal, clock);
  return m === null ? '' : new Date(m * 60000).toISOString().replace('.000Z', 'Z');
}

function maxDurationMinutes(sport) {
  return LONG_SPORTS.test(clean(sport)) ? 14 * 60 : 6 * 60;
}

/**
 * Row-level validation. Only source-provided end times are validated; an empty
 * end time is valid (never fabricate one).
 * @returns {string[]} issue codes
 */
function validateRow(row) {
  const issues = [];
  const start = witaToEpochMinutes(row.tanggal_wita, row.time_wita);
  if (start === null) issues.push('INVALID_TIMESTAMP');
  const hasEnd = clean(row.end_time_wita) || clean(row.end_tanggal_wita);
  if (hasEnd) {
    const end = witaToEpochMinutes(row.end_tanggal_wita, row.end_time_wita);
    if (end === null) issues.push('INVALID_TIMESTAMP');
    else if (start !== null) {
      const dur = end - start;
      if (dur <= 0) issues.push('END_NOT_AFTER_START');
      else if (dur < 10 || dur > maxDurationMinutes(row.sport)) issues.push('IMPLAUSIBLE_DURATION');
    }
  }
  return [...new Set(issues)];
}

function normalizeName(v) {
  return clean(v).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Session type from the title/competition text. Different sessions never merge. */
function sessionType(row) {
  const t = `${clean(row.title)} ${clean(row.competition)}`.toLowerCase();
  if (/\b(replay|re-?run|highlights?|delayed)\b/.test(t)) return 'replay';
  if (/\b(practice|fp[123]|free practice)\b/.test(t)) return 'practice';
  if (/\b(qualifying|quali|shootout|sprint qualifying)\b/.test(t)) return 'qualifying';
  if (/\bsprint\b/.test(t)) return 'sprint';
  if (/\b(preview|pre-?game|pre-?race|build-?up|countdown)\b/.test(t)) return 'preview';
  if (/\bmain card\b/.test(t)) return 'main-card';
  if (/\bprelim/.test(t)) return 'prelims';
  const day = /\bday (\d+)\b/.exec(t);
  if (day) return `day-${day[1]}`;
  return 'main';
}

/** [home, away]; an unsplit "A - B" / "A vs B" heading in `home` is split. */
function participantNames(row) {
  const home = clean(row.home);
  const away = clean(row.away);
  if (home && !away) {
    const parts = home.split(/\s+(?:-|vs\.?|v)\s+/i);
    if (parts.length === 2 && parts.every(Boolean)) return parts;
  }
  return [home, away].filter(Boolean);
}

function participants(row) {
  const names = participantNames(row).map(normalizeName).filter(Boolean);
  return names.length ? names.join(' v ') : normalizeName(row.title);
}

/** sport | competition | participants | start (UTC ISO) | session */
function canonicalEventKey(row) {
  return [
    normalizeName(row.sport),
    normalizeName(row.competition),
    participants(row),
    witaToIsoUtc(row.tanggal_wita, row.time_wita) || `${clean(row.tanggal_wita)} ${clean(row.time_wita)}`,
    sessionType(row),
  ].join('|');
}

function splitCh(s) {
  return clean(s).split('|').map((x) => clean(x)).filter(Boolean);
}

function unionChannels(a, b) {
  const seen = new Set();
  const out = [];
  for (const c of [...splitCh(a), ...splitCh(b)]) {
    const k = c.replace(/^\[[A-Z]{2}\]\s*/i, '').toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out.join(' | ');
}

/** Count identical duplicates (same canonical key). */
function countIdenticalDuplicates(rows) {
  const seen = new Set();
  let dup = 0;
  for (const r of rows) {
    const k = canonicalEventKey(r);
    if (seen.has(k)) dup++;
    else seen.add(k);
  }
  return dup;
}

/** One row per canonical event; channels unioned; empty fields filled from the duplicate. */
function dedupeCanonical(rows) {
  const byKey = new Map();
  for (const r of rows) {
    const k = canonicalEventKey(r);
    const cur = byKey.get(k);
    if (!cur) { byKey.set(k, { ...r }); continue; }
    cur.channels = unionChannels(cur.channels, r.channels);
    for (const f of ['title', 'event_url', 'end_time_wita', 'end_tanggal_wita', 'event_id']) {
      if (!clean(cur[f]) && clean(r[f])) cur[f] = r[f];
    }
  }
  return [...byKey.values()];
}

/**
 * Channel status + carry: an empty channel never overwrites a known one. When a
 * fresh row has no channel and the previous snapshot has the same canonical
 * event WITH channels, keep those (channel_status=CARRIED_FROM_LKG). Otherwise
 * channel_status=CHANNEL_UNKNOWN and channels stays empty (never guessed).
 */
function carryKnownChannels(rows, previousRows) {
  const prev = new Map();
  for (const p of previousRows || []) {
    if (clean(p.channels)) prev.set(canonicalEventKey(p), p.channels);
  }
  return rows.map((r) => {
    if (clean(r.channels)) return { ...r, channel_status: r.channel_status || 'SOURCE' };
    const known = prev.get(canonicalEventKey(r));
    if (known) return { ...r, channels: known, channel_status: 'CARRIED_FROM_LKG' };
    return { ...r, channel_status: 'CHANNEL_UNKNOWN' };
  });
}

/**
 * Per-date plan.
 * @param {object} p
 * @param {Array<{day, date, rows, error, drift, empty}>} p.pages  one entry per day page
 *        date = source date "dd/mm/yy"; rows = fresh rows of the page (incl. hot);
 *        error = fetch error code or null; drift = SCHEMA_DRIFT_DETECTED reasons;
 *        empty = page explicitly says "no events".
 * @param {object[]} p.previousRows   previous results.csv
 * @param {string}   p.nowIso         run timestamp (last_verified_at for fresh rows)
 * @param {string}   p.previousVerifiedAt fallback last_verified_at for legacy rows
 * @returns {{rows, dates, quarantined, warnings}}
 */
function planPublication({ pages, previousRows = [], nowIso, previousVerifiedAt = '' }) {
  const dates = [];
  const warnings = [];
  const quarantined = [];
  const out = [];
  const regular = (r) => r && r.day !== 'hot';

  for (const page of pages) {
    const freshRegular = (page.rows || []).filter(regular);
    const prevRows = previousRows.filter((r) => regular(r) && clean(r.tanggal) === page.date);
    const prevValid = prevRows.filter((r) => validateRow(r).length === 0);

    const invalid = [];
    const valid = [];
    for (const r of freshRegular) {
      const issues = validateRow(r);
      if (issues.length) invalid.push({ row: r, issues });
      else valid.push(r);
    }

    let status = 'FRESH';
    let reason = '';
    const drop = prevValid.length ? (prevValid.length - valid.length) / prevValid.length : 0;
    if (page.error) { status = 'FETCH_FAILED'; reason = page.error; }
    else if (!freshRegular.length && (page.drift || []).length) { status = 'SCHEMA_DRIFT'; reason = page.drift.join(','); }
    else if (!freshRegular.length) { status = 'SOURCE_EMPTY'; reason = page.empty ? 'page says no events' : 'no event cards'; }
    else if (invalid.length) { status = 'INVALID_ROWS'; reason = [...new Set(invalid.flatMap((i) => i.issues))].join(','); }
    else if (drop > THRESHOLDS.dateDropBlock) { status = 'PARTIAL_SCRAPE'; reason = `drop ${(drop * 100).toFixed(1)}%`; }

    if ((page.drift || []).length) {
      warnings.push(`SCHEMA_DRIFT_DETECTED ${page.day} (${page.date}): ${page.drift.join(', ')}`);
    }
    if (status === 'FRESH' && drop > THRESHOLDS.dateDropWarn) {
      warnings.push(`event drop ${(drop * 100).toFixed(1)}% on ${page.day} (${page.date}) vs last good snapshot`);
    }

    const useLkg = status !== 'FRESH' && prevValid.length > 0;
    if (useLkg) {
      for (const r of prevValid) {
        out.push({
          ...r,
          source_status: status,
          last_verified_at: clean(r.last_verified_at) || previousVerifiedAt,
        });
      }
      for (const i of invalid) quarantined.push({ ...i, date: page.date, reason: 'date fell back to LKG' });
    } else {
      // FRESH, or no previous snapshot to fall back to: publish what validated.
      for (const r of valid) out.push({ ...r, source_status: 'FRESH', last_verified_at: nowIso });
      for (const i of invalid) quarantined.push({ ...i, date: page.date, reason: 'invalid row (no LKG for date)' });
    }
    // Featured rows are verified by the featured block itself and always pass through validation.
    for (const r of (page.rows || []).filter((x) => !regular(x))) {
      const issues = validateRow(r);
      if (issues.length) quarantined.push({ row: r, issues, date: page.date, reason: 'invalid featured row' });
      else out.push({ ...r, source_status: 'FRESH', last_verified_at: nowIso });
    }

    dates.push({
      day: page.day,
      date: page.date,
      status,
      reason,
      fresh: valid.length,
      previous: prevValid.length,
      published: useLkg ? prevValid.length : valid.length,
      lkg: useLkg,
      drop: prevValid.length ? Number(drop.toFixed(3)) : null,
    });
  }

  return { rows: out, dates, quarantined, warnings };
}

/**
 * Reference checks. `references` are reviewed reference times (e.g. official
 * promoter / audit report). A row of the same sport + participants:
 *   - same instant             -> verification_status MATCHES_REFERENCE
 *   - within 6h                -> TIME_DIFFERS_FROM_REFERENCE (published, flagged)
 *   - more than 6h away        -> CONFLICT_QUARANTINED (not published)
 * Rows without a reference stay UNVERIFIED. Expired references are ignored.
 */
function applyReferenceChecks(rows, references = [], nowIso = new Date().toISOString()) {
  const active = (references || []).filter((ref) => !ref.valid_until || ref.valid_until >= nowIso.slice(0, 10));
  const keyOf = (names) => names.map(normalizeName).filter(Boolean).sort().join(' v ');
  const kept = [];
  const quarantined = [];
  const flags = [];
  const scored = rows.map((r) => {
    const rowKey = keyOf(participantNames(r));
    const ref = active.find((x) => keyOf(x.participants) === rowKey &&
      (!x.sport || !clean(r.sport) || normalizeName(x.sport) === normalizeName(r.sport)));
    if (!ref) return { r, ref: null };
    const rowMin = witaToEpochMinutes(r.tanggal_wita, r.time_wita);
    const refMin = Date.parse(ref.reference_start_wita + ':00+08:00') / 60000;
    return { r, ref, diff: rowMin === null ? Infinity : Math.abs(rowMin - refMin) };
  });
  // When one row of an event matches the reference exactly, other rows of the
  // same event (other times) are conflicting copies: quarantine them.
  const exact = new Set(scored.filter((x) => x.ref && x.diff === 0).map((x) => x.ref));
  for (const { r, ref, diff } of scored) {
    if (!ref) { kept.push({ ...r, verification_status: r.verification_status || 'UNVERIFIED' }); continue; }
    const label = `${participantNames(r).join(' - ')} ${r.tanggal_wita} ${r.time_wita} WITA vs reference ${ref.reference_kind} ${ref.reference_start_wita} WITA`;
    if (diff === 0) kept.push({ ...r, verification_status: 'MATCHES_REFERENCE' });
    else if (exact.has(ref) || diff > (ref.conflict_minutes || THRESHOLDS.referenceConflictMinutes)) {
      quarantined.push({ row: r, issues: ['REFERENCE_CONFLICT'], reason: label });
      flags.push(`QUARANTINED ${label} (${diff === Infinity ? 'invalid time' : diff + ' min'})`);
    } else {
      kept.push({ ...r, verification_status: 'TIME_DIFFERS_FROM_REFERENCE' });
      flags.push(`REVIEW ${label} (${diff} min)`);
    }
  }
  return { rows: kept, quarantined, flags };
}

/**
 * Run-level gates. Returns GO/WARN/BLOCK per gate. BLOCK stops the run before
 * the CSV write, commit and ingest (override: OVERRIDE_QUALITY_GUARD).
 */
function evaluateRunGates({ freshRows = [], finalRows = [], dates = [], totalDays = 7 }) {
  const gates = [];
  const sourced = freshRows.filter((r) => clean(r.channels));
  const coverage = freshRows.length ? sourced.length / freshRows.length : 1;
  gates.push({
    gate: 'channel_coverage',
    value: `${sourced.length}/${freshRows.length} (${(coverage * 100).toFixed(1)}%)`,
    status: coverage < THRESHOLDS.channelCoverageBlock ? 'BLOCK'
      : coverage < THRESHOLDS.channelCoverageWarn ? 'WARN' : 'GO',
  });
  const dups = countIdenticalDuplicates(finalRows);
  gates.push({ gate: 'identical_duplicates', value: String(dups), status: dups >= 1 ? 'BLOCK' : 'GO' });
  const invalid = finalRows.filter((r) => validateRow(r).length).length;
  gates.push({ gate: 'invalid_timestamps_published', value: String(invalid), status: invalid >= 1 ? 'BLOCK' : 'GO' });
  const failed = dates.filter((d) => d.status !== 'FRESH');
  gates.push({
    gate: 'dates_failed',
    value: `${failed.length}/${totalDays}${failed.length ? ' (' + failed.map((d) => `${d.day}:${d.status}`).join(', ') + ')' : ''}`,
    status: failed.length > totalDays / 2 ? 'BLOCK' : failed.length ? 'WARN' : 'GO',
  });
  const lost = dates.filter((d) => d.status !== 'FRESH' && !d.lkg && d.previous === 0 && d.status !== 'SOURCE_EMPTY');
  gates.push({ gate: 'dates_without_snapshot', value: String(lost.length), status: lost.length ? 'WARN' : 'GO' });
  return { gates, blocked: gates.some((g) => g.status === 'BLOCK'), degraded: gates.some((g) => g.status !== 'GO') };
}

/**
 * Previous-snapshot rows are re-published (LKG / archive). End times written
 * before 2026-12-08 were computed by treating Sydney wall-clock as UTC (wrong
 * by +11h on 192/224 rows) and carry no end_time_basis: clear them instead of
 * re-publishing a wrong value. Rows with a basis keep it unless invalid.
 */
function repairPreviousEnd(row) {
  const hasEnd = clean(row.end_time_wita) || clean(row.end_tanggal_wita);
  if (!clean(row.end_time_basis)) {
    return { ...row, end_time_wita: '', end_tanggal_wita: '', end_time_basis: hasEnd ? 'CLEARED_LEGACY_UNTRUSTED' : 'NONE' };
  }
  const startOk = witaToEpochMinutes(row.tanggal_wita, row.time_wita) !== null;
  if (hasEnd && startOk && validateRow(row).length) {
    return { ...row, end_time_wita: '', end_tanggal_wita: '', end_time_basis: 'CLEARED_INVALID' };
  }
  return row;
}

module.exports = {
  repairPreviousEnd,
  THRESHOLDS,
  LKG_STATUSES,
  witaToEpochMinutes,
  witaToIsoUtc,
  validateRow,
  normalizeName,
  sessionType,
  canonicalEventKey,
  participantNames,
  countIdenticalDuplicates,
  dedupeCanonical,
  carryKnownChannels,
  planPublication,
  applyReferenceChecks,
  evaluateRunGates,
};
