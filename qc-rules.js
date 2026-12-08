'use strict';
/**
 * QC freshness rules for ausport-scraper (and shared by sky-tvguide QC).
 *
 * These encode the 2026-10-05 QC fixes that previously lived only in the
 * external Claude/Grok QC routine (historically ~02:30 UTC):
 *   B) Fresh if latest relevant commit age < 26 hours (not calendar "today")
 *   C) Do NOT trip >60% drop RISIKO on Monday when the drop is the Mon–Sun
 *      week-window reset from applyCurrentWeekFreshness
 *
 * Approach for (C): exclude Monday from the >60% RISIKO trip when the drop
 * coincides with the weekly window reset (preferred over changing the
 * Mon–Sun freshness window itself). Keep existing row/prefix checks elsewhere.
 *
 * External QC cron should move to 05:30 UTC (after 00:00 UTC scrapes settle);
 * that schedule is NOT in this repo's GitHub Actions.
 */

const COMMIT_FRESH_MAX_MS = 26 * 60 * 60 * 1000;
const DROP_RISK_RATIO = 0.6;

/** True when `commitTime` is younger than 26 hours relative to `now`. */
function isCommitFresh(commitTime, now = new Date()) {
  const t = commitTime instanceof Date ? commitTime.getTime() : Date.parse(commitTime);
  const n = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(t) || !Number.isFinite(n)) return false;
  const age = n - t;
  if (age < 0) return true; // clock skew / future stamp → treat as fresh
  return age < COMMIT_FRESH_MAX_MS;
}

/** Age of commit in hours (null if unparsable). */
function commitAgeHours(commitTime, now = new Date()) {
  const t = commitTime instanceof Date ? commitTime.getTime() : Date.parse(commitTime);
  const n = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(t) || !Number.isFinite(n)) return null;
  return (n - t) / (60 * 60 * 1000);
}

/**
 * UTC-Monday check for the freshness "today" date (Date at UTC midnight of
 * the WITA/target calendar day, same convention as targetWeekBounds).
 */
function isMondayWeekReset(today) {
  const d = today instanceof Date ? today : new Date(today);
  return d.getUTCDay() === 1;
}

/**
 * Should QC raise RISIKO for a row-count drop vs previous snapshot?
 *
 * @param {number} previousCount  prior results.csv (or comparable) row count
 * @param {number} currentCount   current row count after freshness gate
 * @param {Date}   today          target calendar day (UTC midnight)
 * @param {object} [opts]
 * @param {number} [opts.threshold=0.6]
 * @returns {{ trip: boolean, dropRatio: number|null, reason: string }}
 */
function evaluateDropRisk(previousCount, currentCount, today, opts = {}) {
  const threshold = opts.threshold ?? DROP_RISK_RATIO;
  if (!Number.isFinite(previousCount) || previousCount <= 0) {
    return { trip: false, dropRatio: null, reason: 'no-previous-baseline' };
  }
  if (!Number.isFinite(currentCount) || currentCount < 0) {
    return { trip: true, dropRatio: null, reason: 'invalid-current-count' };
  }
  const dropRatio = (previousCount - currentCount) / previousCount;
  if (dropRatio <= threshold) {
    return { trip: false, dropRatio, reason: 'within-threshold' };
  }
  // Monday Mon–Sun window reset: results.csv intentionally shrinks.
  if (isMondayWeekReset(today)) {
    return {
      trip: false,
      dropRatio,
      reason: 'monday-week-window-reset-excluded',
    };
  }
  return { trip: true, dropRatio, reason: 'drop-exceeds-threshold' };
}

/**
 * D) Empty-channels gate (2026-10-09). Flags a run when the share of rows
 * with an empty `channels` value exceeds the threshold (default 10%).
 *
 * Non-blocking by design: ausportguide.com fills channel data for far-out
 * days progressively, so a high ratio usually means "source not published
 * yet" rather than a scraper failure. The per-date breakdown lets QC see
 * whether the gap is near-term (real problem) or only the last days.
 *
 * @param {Array<{channels?: string, tanggal_wita?: string}>} rows
 * @param {object} [opts]
 * @param {number} [opts.threshold=0.10]
 * @returns {{ trip: boolean, total: number, empty: number, ratio: number|null,
 *             byDate: Array<{date: string, empty: number, total: number}> }}
 */
const EMPTY_CHANNELS_RATIO = 0.1;

function evaluateEmptyChannels(rows, opts = {}) {
  const threshold = opts.threshold ?? EMPTY_CHANNELS_RATIO;
  const list = Array.isArray(rows) ? rows : [];
  const isEmpty = (r) => !String((r && r.channels) || '').replace(/\[[A-Z]{2}\]/g, '').trim();
  const counts = new Map();
  let empty = 0;
  for (const r of list) {
    const date = String((r && r.tanggal_wita) || '?');
    const c = counts.get(date) || { date, empty: 0, total: 0 };
    c.total++;
    if (isEmpty(r)) {
      c.empty++;
      empty++;
    }
    counts.set(date, c);
  }
  const total = list.length;
  const ratio = total ? empty / total : null;
  const dateKey = (d) => d.split('/').reverse().join('');
  const byDate = [...counts.values()].sort((a, b) => dateKey(a.date).localeCompare(dateKey(b.date)));
  return { trip: ratio !== null && ratio > threshold, total, empty, ratio, byDate };
}

/* ------------------------------------------------------------------
 * E) BLOCKING pre-publish guards (2026-12-08).
 *
 * Context: on 2026-12-07 ausportguide.com changed its markup. The scraper
 * kept "succeeding" while the Sunday page parsed to 0 rows and most channel
 * badges were lost, and the result was committed + ingested. These guards
 * run INSIDE scraper.js, after parsing/freshness and BEFORE results.csv is
 * written, committed or ingested. A tripped guard aborts the run (non-zero
 * exit -> the workflow opens/updates the `sync-failure` issue) and leaves
 * results.csv / the live schedule on the last good state.
 *
 * Fail-closed was chosen over "carry forward stale rows": the CSV/ingest
 * schema has no "stale" marker, so carried rows would be published as if
 * current (a cancelled or moved event would stay live), and the failure
 * would be invisible. Override: OVERRIDE_QUALITY_GUARD=1 (manual dispatch).
 * ------------------------------------------------------------------ */

const MIN_CHANNEL_FILL = 0.5;       // fresh rows with >=1 channel
const MAX_ROW_DROP = 0.3;           // vs previous results.csv row count
const MIN_PREVIOUS_DAY_ROWS = 5;    // a day with >= this many rows last run must not go empty

const hasChannel = (r) =>
  Boolean(String((r && r.channels) || '').replace(/\[[A-Z]{2}\]/g, '').trim());

/** Channel fill of freshly scraped rows. Trips when fill < minFill. */
function evaluateChannelFill(rows, opts = {}) {
  const minFill = opts.minFill ?? MIN_CHANNEL_FILL;
  const list = Array.isArray(rows) ? rows : [];
  const filled = list.filter(hasChannel).length;
  const fill = list.length ? filled / list.length : null;
  return { trip: fill !== null && fill < minFill, total: list.length, filled, fill, minFill };
}

function parseDmy(value) {
  const m = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{2})$/);
  return m ? Date.UTC(2000 + Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
}

/**
 * Day pages that had >= MIN_PREVIOUS_DAY_ROWS regular (non-featured) rows in
 * the previous results.csv for a date >= `sourceToday`, but 0 regular rows in
 * this scrape. Featured ("hot") rows are ignored on purpose: they appear on
 * every page and would mask a collapsed day.
 * @param {object[]} previousRows rows of the previous results.csv
 * @param {object[]} scrapedRows  freshly scraped rows (before freshness merge)
 * @param {string[]} days         day-page suffixes scraped this run
 * @param {Date}     sourceToday  today in the source timezone (UTC midnight)
 */
function findEmptyDayRegressions(previousRows, scrapedRows, days, sourceToday, opts = {}) {
  const minPrev = opts.minPreviousRows ?? MIN_PREVIOUS_DAY_ROWS;
  const todayMs = sourceToday instanceof Date ? sourceToday.getTime() : Date.parse(sourceToday);
  const regular = (r) => r && r.day !== 'hot';
  const out = [];
  for (const day of days) {
    const now = (scrapedRows || []).filter((r) => regular(r) && r.day === day).length;
    if (now > 0) continue;
    const prev = (previousRows || []).filter((r) => {
      if (!regular(r) || r.day !== day) return false;
      const t = parseDmy(r.tanggal);
      return t !== null && t >= todayMs;
    });
    if (prev.length >= minPrev) out.push({ day, previous: prev.length, current: 0 });
  }
  return out;
}

/**
 * Combined verdict. `rowDrop` reuses evaluateDropRisk (Monday week-reset
 * exemption) with the stricter MAX_ROW_DROP threshold.
 * @returns {{ trip: boolean, reasons: string[], channelFill: object, rowDrop: object, emptyDays: object[] }}
 */
function evaluateQualityGuards(input) {
  const {
    previousRows = [], scrapedRows = [], finalCount, days = [],
    sourceToday, targetToday,
  } = input;
  const channelFill = evaluateChannelFill(scrapedRows);
  const rowDrop = evaluateDropRisk(previousRows.length, finalCount, targetToday, { threshold: MAX_ROW_DROP });
  const emptyDays = findEmptyDayRegressions(previousRows, scrapedRows, days, sourceToday);
  const reasons = [];
  if (channelFill.trip) {
    reasons.push(
      `channel fill ${(channelFill.fill * 100).toFixed(1)}% (${channelFill.filled}/${channelFill.total}) ` +
      `< ${(channelFill.minFill * 100).toFixed(0)}%`
    );
  }
  if (rowDrop.trip) {
    reasons.push(
      `row count ${finalCount} vs previous ${previousRows.length} ` +
      `(drop ${rowDrop.dropRatio === null ? 'n/a' : (rowDrop.dropRatio * 100).toFixed(1) + '%'} > ${MAX_ROW_DROP * 100}%)`
    );
  }
  for (const d of emptyDays) {
    reasons.push(`day page "${d.day}" has 0 regular rows (previous run: ${d.previous})`);
  }
  return { trip: reasons.length > 0, reasons, channelFill, rowDrop, emptyDays };
}

module.exports = {
  COMMIT_FRESH_MAX_MS,
  DROP_RISK_RATIO,
  EMPTY_CHANNELS_RATIO,
  evaluateEmptyChannels,
  isCommitFresh,
  commitAgeHours,
  isMondayWeekReset,
  evaluateDropRisk,
  MIN_CHANNEL_FILL,
  MAX_ROW_DROP,
  MIN_PREVIOUS_DAY_ROWS,
  evaluateChannelFill,
  findEmptyDayRegressions,
  evaluateQualityGuards,
};
