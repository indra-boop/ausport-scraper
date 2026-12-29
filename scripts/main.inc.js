async function collectDay(day) {
  const expectedDate = fmtTanggal(fallbackDateForDay(day));
  try {
    const rows = await scrapeDay(day);
    const meta = rows.meta || { date: expectedDate, drift: [], empty: false };
    return { day, date: meta.date || expectedDate, rows, error: null, drift: meta.drift || [], empty: !!meta.empty, meta };
  } catch (error) {
    console.error(`Day ${day} failed:`, error.message);
    return { day, date: expectedDate, rows: [], error: classifyHttpError(error), drift: [], empty: false };
  }
}

async function main() {
  const cfg = readConfig();
  const guard = require('./publication-guard');
  const nowIso = new Date(Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');

  console.log(`Source TZ: ${SOURCE_TZ}  ->  Target TZ: ${TARGET_TZ}`);
  console.log(`Today in ${SOURCE_TZ}: ${fmtTanggal(todayInSourceTz())}`);
  console.log(`Current source offset: UTC${
    tzOffsetMinutes(Date.now(), SOURCE_TZ) >= 0 ? '+' : ''
  }${tzOffsetMinutes(Date.now(), SOURCE_TZ) / 60}`);
  console.log('');

  const csvPath = `${process.cwd()}/results.csv`;
  const previousRows = fs.existsSync(csvPath)
    ? parseCsv(fs.readFileSync(csvPath, 'utf8')).map(guard.repairPreviousEnd)
    : [];
  const baselinePath = `${process.cwd()}/${BASELINE_FILE}`;
  const baseline = readBaseline(baselinePath);
  const previousVerifiedAt = baseline.runs.length ? baseline.runs[baseline.runs.length - 1].at : '';

  // 1) Scrape every day page independently. A failing page never aborts the run.
  const pages = [];
  for (const day of DAY_ORDER) pages.push(await collectDay(day));

  // A short outage can cover all seven pages and exhaust their individual retries.
  // Probe one page after a cooldown before sending another week's requests.
  if (pages.every((page) => page.error === 'upstream-server-error')) {
    console.warn('Ausport returned server errors for all days; retrying one page in 120 seconds.');
    await sleep(120_000);
    pages[0] = await collectDay(DAY_ORDER[0]);
    if (!pages[0].error) {
      for (let i = 1; i < DAY_ORDER.length; i++) pages[i] = await collectDay(DAY_ORDER[i]);
    }
  }

  // A source can return a valid HTTP 200 page with missing channel badges.
  // Retry only the affected day once, before reconciliation or LKG carry.
  // Never weaken the production coverage gate or copy channels across events.
  const coverageOf = (page) => {
    const regular = page.rows.filter((r) => r.day !== 'hot');
    const filled = regular.filter((r) => String(r.channels || '').trim()).length;
    return { total: regular.length, filled, ratio: regular.length ? filled / regular.length : 1 };
  };
  for (let i = 0; i < pages.length; i++) {
    const first = pages[i];
    const firstCoverage = coverageOf(first);
    console.log(`Channel coverage ${first.day} ${first.date}: ${firstCoverage.filled}/${firstCoverage.total}`);
    if (first.error || !firstCoverage.total || firstCoverage.ratio >= guard.THRESHOLDS.channelCoverageBlock) continue;
    console.warn(`Low channel coverage on ${first.day}; retrying once in 2 seconds`);
    await sleep(2_000);
    const retry = await collectDay(first.day);
    const secondCoverage = coverageOf(retry);
    console.log(`Channel coverage retry ${first.day} ${retry.date}: ${secondCoverage.filled}/${secondCoverage.total}`);
    // Do not trade a fuller event list for coverage, accept an unexpected date,
    // or select a response with a detected structural regression.
    if (!retry.error && !retry.drift.length && retry.date === first.date &&
        secondCoverage.total >= firstCoverage.total && secondCoverage.ratio > firstCoverage.ratio) {
      pages[i] = retry;
    }
  }

  // 2) Featured rows: dedupe across the 7 pages and merge into listings by event id.
  const featured = reconcileFeaturedRows(pages.flatMap((p) => p.rows), require('./reference/reviewed-sessions.json'));
  console.log(`Featured events: ${featured.merged} merged into listings, ${featured.kept} featured-only kept`);
  const featuredConflicts = featured.conflicts.map((c) => `featured/listing time mismatch: ${c}`);
  for (const c of featuredConflicts) console.warn(`  ${c}`);
  const keptHot = new Set(featured.rows.filter((r) => r.day === 'hot'));
  for (const p of pages) p.rows = p.rows.filter((r) => r.day !== 'hot');
  for (const r of keptHot) {
    const page = pages.find((p) => p.date === r.tanggal) || pages[0];
    page.rows.push(r);
  }
  // Channel unions done by reconcile mutate listing rows in place, so pages see them.

  // 3) Canonical dedupe per page (sport + competition + participants + start + session).
  for (const p of pages) p.rows = guard.dedupeCanonical(dedupeRows(p.rows));
  const freshRows = pages.flatMap((p) => p.rows);
  console.log(`\nTOTAL fresh rows: ${freshRows.length}`);

  // 4) Absolute floor + baseline ratio (unchanged), on fresh rows only.
  const counts = baselineCounts(baseline, cfg.baselineWindow);
  const verdict = evaluateRowGuard({
    scrapedRows: freshRows.length,
    counts,
    minimumRows: cfg.minimumRows,
    baselineMinRatio: cfg.baselineMinRatio
  });
  console.log(
    `Row guard: ${verdict.scrapedRows} row(s) vs threshold ${verdict.threshold} ` +
    `(floor ${verdict.floor}, baseline median ${verdict.baselineMedian ?? 'n/a'} ` +
    `over ${verdict.samples} run(s), ratio ${cfg.baselineMinRatio}).`
  );

  // 5) Per-date plan with Last Known Good fallback.
  const plan = guard.planPublication({ pages, previousRows, nowIso, previousVerifiedAt });
  for (const d of plan.dates) {
    console.log(`  Date ${d.day} ${d.date}: ${d.status}${d.reason ? ' (' + d.reason + ')' : ''} ` +
      `fresh=${d.fresh} previous=${d.previous} published=${d.published}${d.lkg ? ' [LKG]' : ''}`);
  }

  // 6) Channels: an empty channel never overwrites a known one.
  let planned = guard.carryKnownChannels(plan.rows, previousRows);

  // 7) Reviewed reference times: flag differences, quarantine conflicts.
  const refs = readEventReferences();
  const checked = guard.applyReferenceChecks(planned, refs, nowIso);
  planned = checked.rows;
  const quarantined = [...plan.quarantined, ...checked.quarantined];

  // 8) Live filter + current-week freshness (unchanged semantics).
  const eligibleRows = planned.filter(isEligibleLiveGuideRow);
  const eligiblePrevious = previousRows.filter(isEligibleLiveGuideRow).map((r) => ({ ...r, _archived: true }));
  console.log(`Live guide filter: ${eligibleRows.length}/${planned.length} rows eligible`);
  const freshness = applyCurrentWeekFreshness(eligibleRows, eligiblePrevious);
  // An archived row (today/past, from the previous CSV) is superseded by a row
  // of this run for the same source event (event id in the URL), e.g. rows
  // written by the broken 2026-12-07 parser (home = league name).
  const currentIds = new Set(freshness.rows.filter((r) => !r._archived)
    .map((r) => eventIdFromUrl(r.event_url)).filter(Boolean));
  const superseded = freshness.rows.filter((r) => r._archived && currentIds.has(eventIdFromUrl(r.event_url)));
  if (superseded.length) console.log(`Archive: ${superseded.length} archived row(s) superseded by this run's rows (same event id)`);
  const publishable = freshness.rows
    .filter((r) => !(r._archived && currentIds.has(eventIdFromUrl(r.event_url))))
    .map(({ _archived, ...r }) => (_archived ? { ...r, source_status: r.source_status || 'ARCHIVED' } : r));
  let allRows = guard.dedupeCanonical(publishable).map((row) => ({
    ...row,
    channels: prefixChannelList(uniqueChannels(splitChannels(row.channels).map(stripCountryPrefix)).join(' | ')),
    source_status: row.source_status || 'ARCHIVED',
    last_verified_at: row.last_verified_at || previousVerifiedAt,
    channel_status: row.channel_status || (String(row.channels || '').trim() ? 'SOURCE' : 'CHANNEL_UNKNOWN'),
    verification_status: row.verification_status || 'UNVERIFIED',
    start_at_utc: guard.witaToIsoUtc(row.tanggal_wita, row.time_wita),
    end_at_utc: row.end_time_wita ? guard.witaToIsoUtc(row.end_tanggal_wita, row.end_time_wita) : '',
    end_estimate_wita: row.end_estimate_wita || '',
    end_time_basis: row.end_time_basis || (row.end_time_wita ? 'SOURCE_CALENDAR' : 'NONE'),
    source_timezone: SOURCE_TZ
  }));
  console.log(
    `Freshness gate: WITA ${fmtTanggal(freshness.start)}-${fmtTanggal(freshness.end)}, ` +
    `${freshness.dropped} out-of-week row(s) dropped, ` +
    `${freshness.archived} archived current/past row(s) considered, ` +
    `${allRows.length} row(s) ready.`
  );

  // 9) Run-level gates.
  const freshPublished = planned.filter((r) => r.source_status === 'FRESH');
  const gates = guard.evaluateRunGates({
    freshRows: freshPublished.map((r) => (r.channel_status === 'CARRIED_FROM_LKG' ? { ...r, channels: '' } : r)),
    finalRows: allRows,
    dates: plan.dates,
    totalDays: DAY_ORDER.length
  });
  if (!verdict.ok) {
    gates.gates.push({ gate: 'baseline_row_guard', value: verdict.reason, status: 'BLOCK' });
  } else {
    gates.gates.push({ gate: 'baseline_row_guard', value: `${verdict.scrapedRows} >= ${verdict.threshold}`, status: 'GO' });
  }
  const warnings = [...plan.warnings, ...checked.flags, ...featuredConflicts];
  const report = {
    at: nowIso,
    dates: plan.dates,
    gates: gates.gates,
    reviewedSessions: featured.reviewedSessions,
    warnings,
    quarantined: quarantined.map((q) => ({
      date: q.date || q.row.tanggal_wita, issues: q.issues, reason: q.reason,
      event: `${q.row.home || q.row.title || ''}${q.row.away ? ' - ' + q.row.away : ''} ${q.row.tanggal_wita} ${q.row.time_wita}`
    })),
    published: allRows.length,
    lkgRows: allRows.filter((r) => guard.LKG_STATUSES.includes(r.source_status)).length
  };
  const blockers = gates.gates.filter((g) => g.status === 'BLOCK');
  report.status = blockers.length ? 'BLOCKED' : (gates.degraded || warnings.length || quarantined.length ? 'DEGRADED' : 'OK');
  writeQualityReport(report);
  for (const g of gates.gates) console.log(`Gate ${g.gate}: ${g.status} (${g.value})`);
  for (const w of warnings) console.log(`::warning title=Ausport quality::${w}`);
  for (const q of report.quarantined) console.log(`::warning title=Ausport quarantine::${q.event} -> ${q.issues.join(',')} (${q.reason})`);
  for (const d of plan.dates.filter((x) => x.lkg)) {
    console.log(`::error title=Ausport STALE_SOURCE::${d.day} ${d.date} ${d.status} (${d.reason}); kept ${d.previous} row(s) from the last good snapshot`);
  }

  if (blockers.length) {
    const why = blockers.map((g) => `${g.gate} ${g.value}`).join('; ');
    const baselineOnly = blockers.every((g) => g.gate === 'baseline_row_guard');
    if (baselineOnly && cfg.overrideBaselineGuard && verdict.scrapedRows >= cfg.minimumRows) {
      console.warn(`OVERRIDE_BASELINE_GUARD set — proceeding despite: ${why}`);
    } else if (!baselineOnly && cfg.overrideQualityGuard && verdict.scrapedRows >= verdict.floor) {
      console.warn(`OVERRIDE_QUALITY_GUARD set — proceeding despite: ${why}`);
    } else {
      throw new Error(`Safety guard blocked production sync: ${why}. results.csv and the dashboard were NOT updated.`);
    }
  }

  // event_id is an internal join key only: the aggregator uses event_id as
  // sourceEventKey when present, so sending it would change event identities.
  allRows = allRows.map(({ event_id, ...row }) => row);

  fs.writeFileSync(csvPath, toCsv(allRows));
  console.log('CSV written:', csvPath);

  appendBaselineRun(
    baselinePath,
    baseline,
    {
      at: new Date(Date.now()).toISOString(),
      scrapedRows: verdict.scrapedRows,
      publishedRows: allRows.length,
      failedDays: plan.dates.filter((d) => d.status !== 'FRESH').length
    },
    cfg.baselineWindow
  );
  console.log('Baseline updated:', baselinePath);

  await sendToSheets(cfg.webappUrl, allRows);
  await sendToDashboard(cfg.dashboardUrl, cfg.dashboardToken, allRows);

  console.log(`\nDone. Quality status: ${report.status}`);
}

/** Reviewed reference times (reference/event-references.json); [] when absent. */
function readEventReferences() {
  const file = require('path').join(__dirname, 'reference', 'event-references.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed.references) ? parsed.references : [];
  } catch (e) {
    return [];
  }
}

/** quality-report.json (cwd) + GitHub job summary. Never contains secrets. */
function writeQualityReport(report) {
  const out = process.env.QUALITY_REPORT_PATH || `${process.cwd()}/quality-report.json`;
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const lines = [
    `### Ausport quality — ${report.status}`,
    '',
    '| Gate | Status | Value |', '|---|---|---|',
    ...report.gates.map((g) => `| ${g.gate} | ${g.status} | ${g.value} |`),
    '',
    '| Day | Date | Status | Fresh | Previous | Published |', '|---|---|---|---:|---:|---:|',
    ...report.dates.map((d) => `| ${d.day} | ${d.date} | ${d.status}${d.lkg ? ' (LKG)' : ''} | ${d.fresh} | ${d.previous} | ${d.published} |`),
    '',
    ...report.reviewedSessions.map((note) => `- Reviewed session: ${note}`),
    ...report.warnings.map((w) => `- ${w}`),
    ...report.quarantined.map((q) => `- QUARANTINE ${q.event}: ${q.issues.join(',')} (${q.reason})`),
    ''
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}
