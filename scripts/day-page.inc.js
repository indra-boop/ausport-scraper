/* ============================================================
   DAY PAGE + FEATURED ("hot agenda") PARSING — ausportguide.com markup
   2026-12 (inserted by scripts/build-scraper.js, replaces the old
   parseHotEvents / getCalendarEndWita / parseDayHtml of the base commit).

   Markup facts (captured 2026-12-08, see test-fixtures/day-*.html):
   - Event card: h6 = event name, div.schedule-event-meta > div.schedule-
     event-league = competition. The meta block is NOT a home/away team.
   - Sport name: summary.schedule-sport-heading > span:first-child.
   - Channel badges: span.schedule-station.stationImg (see
     channel-merge-helpers.inc.js).
   - Featured block: .hotEvents .panel-body-desktop .hot-agenda-row
     (data-start epoch on .hot-agenda-time, data-event-id on the reminder
     button, .hot-agenda-name, .hot-agenda-station). Rows 6+ sit inside a
     <details> "More" element; they are still .hot-agenda-row descendants.
   - Calendar script: startTime/endTime are wall-clock in the zone given by
     `timeZone` (Australia/Sydney), NOT UTC.
   ============================================================ */

function compactText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** "…/event/live-…/1633823" -> "1633823" (empty string when absent). */
function eventIdFromUrl(url) {
  const m = /\/(\d{4,})(?:[/?#]|$)/.exec(String(url || ''));
  return m ? m[1] : '';
}

/**
 * Split an event heading "A - B" into home/away only when the reminder
 * title ("A vs B") confirms it is a fixture. Otherwise the heading is the
 * event name and goes in `home` with an empty `away`.
 */
function readEventTeams($el, eventText) {
  const heading = compactText(eventText.children('h6').first().text() || eventText.find('h6').first().text());
  const parts = heading.split(' - ');
  const reminderTitle = compactText($el.find('.web-push-schedule-reminder').first().attr('data-event-title'));
  const isFixture = parts.length === 2 && parts.every(Boolean) &&
    parts.join(' vs ').toLowerCase() === reminderTitle.toLowerCase();
  return {
    heading,
    home: isFixture ? parts[0] : heading,
    away: isFixture ? parts[1] : '',
    isFixture,
  };
}

/** Sport name from the sport block heading (new markup); '' when absent. */
function readSportFromBlock($el) {
  return compactText($el.closest('.schedule-sport-block')
    .children('.schedule-sport-heading').first().children('span').first().text());
}

/** Competition from the card's meta block (new markup); '' when absent. */
function readCompetitionFromMeta(eventText) {
  return compactText(eventText.find('.schedule-event-league').first().text());
}

/** Wall-clock time in an IANA zone -> UTC ms. Null when the zone is invalid. */
function zoneLocalToUtc(zone, year, monthIdx, day, hour, minute) {
  if (/^(UTC|GMT|Z|Etc\/UTC)$/i.test(zone)) return Date.UTC(year, monthIdx, day, hour, minute);
  if (zone === SOURCE_TZ) return sourceLocalToUtc(year, monthIdx, day, hour, minute);
  try {
    const naive = Date.UTC(year, monthIdx, day, hour, minute);
    let utc = naive - tzOffsetMinutes(naive, zone) * 60000;
    utc = naive - tzOffsetMinutes(utc, zone) * 60000;
    return utc;
  } catch (e) {
    return null;
  }
}

function formatClock12(p) {
  const ampm = p.hour >= 12 ? 'PM' : 'AM';
  const disp = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${disp}:${pad2(p.minute)}${ampm}`;
}

/**
 * End time from the calendar button config of a card. The script carries
 * wall-clock values in `timeZone` (Australia/Sydney on ausportguide.com), so
 * convert through the zone (AEDT/AEST aware) instead of treating them as UTC.
 *
 * ausportguide fills endTime with startTime + 120 min when it has no real end
 * (196/196 cards on 2026-12-08). That is a calendar default, not a source end
 * time: it is returned as an ESTIMATE (separate field) and endTimeWita stays
 * empty. Never fabricate an end time.
 */
function getCalendarEndWita($event) {
  const none = { endTimeWita: '', endTanggalWita: '', estimateWita: '', basis: '' };
  const script = $event.find('.flex-shrink-0 script').first().html() || '';
  const dateMatch = script.match(/\bendDate\s*:\s*["'](\d{4}-\d{2}-\d{2})["']/);
  const timeMatch = script.match(/\bendTime\s*:\s*["'](\d{1,2}:\d{2})["']/);
  if (!dateMatch || !timeMatch) return none;

  const zoneMatch = script.match(/\btimeZone\s*:\s*["']([^"']+)["']/);
  const zone = zoneMatch ? zoneMatch[1].replace(/\\\//g, '/') : SOURCE_TZ;
  const [y, m, d] = dateMatch[1].split('-').map(Number);
  const [hh, mm] = timeMatch[1].split(':').map(Number);
  const utc = zoneLocalToUtc(zone, y, m - 1, d, hh, mm);
  if (!Number.isFinite(utc)) return none;

  let startUtc = null;
  const sd = script.match(/\bstartDate\s*:\s*["'](\d{4}-\d{2}-\d{2})["']/);
  const st = script.match(/\bstartTime\s*:\s*["'](\d{1,2}:\d{2})["']/);
  if (sd && st) {
    const [sy, sm, sdd] = sd[1].split('-').map(Number);
    const [sh, smin] = st[1].split(':').map(Number);
    startUtc = zoneLocalToUtc(zone, sy, sm - 1, sdd, sh, smin);
  }

  const w = partsInTz(utc, TARGET_TZ);
  const endTimeWita = formatClock12(w);
  const endTanggalWita = fmtTanggal(new Date(Date.UTC(w.year, w.monthIdx, w.day)));
  if (Number.isFinite(startUtc) && utc - startUtc === CALENDAR_DEFAULT_DURATION_MS) {
    return { endTimeWita: '', endTanggalWita: '', estimateWita: `${endTanggalWita} ${endTimeWita}`, basis: 'SOURCE_CALENDAR_DEFAULT_120MIN' };
  }
  return { endTimeWita, endTanggalWita, estimateWita: '', basis: 'SOURCE_CALENDAR' };
}

const CALENDAR_DEFAULT_DURATION_MS = 120 * 60000;

/**
 * Featured block ("Hot events"): one row per .hot-agenda-row, deduped within
 * the page. Falls back to the pre-2026-12 list markup when the new block is
 * absent. Rows carry `event_id` (internal; stripped before CSV/ingest).
 */
function parseHotEvents($) {
  const agendaRows = $('.hotEvents .panel-body-desktop .hot-agenda-row');
  if (!agendaRows.length) return parseLegacyHotEvents($);

  const rows = [];
  const seen = new Set();
  agendaRows.each((idx, el) => {
    const r = $(el);
    const reminder = r.find('.web-push-schedule-reminder').first();
    const eventId = compactText(reminder.attr('data-event-id'));

    // Epoch seconds is the authoritative instant; ISO data-start-at is the fallback.
    const startSec = Number(r.find('[data-start]').first().attr('data-start'));
    let startMs = Number.isFinite(startSec) && startSec > 0 ? startSec * 1000 : NaN;
    if (!Number.isFinite(startMs)) startMs = Date.parse(compactText(reminder.attr('data-start-at')));
    if (!Number.isFinite(startMs)) {
      console.warn('  HotEvents: row without a valid start time skipped', eventId || '(no id)');
      return;
    }

    // The name block also contains the description ("Sport | League"): read
    // <strong> first, else the block's text without the description.
    const nameBlock = r.find('.hot-agenda-name').first();
    let name = compactText(nameBlock.children('strong').first().text());
    if (!name) {
      const clone = nameBlock.clone();
      clone.find('.hot-agenda-description').remove();
      name = compactText(clone.text());
    }
    if (!name) return;
    const key = eventId || `${startMs}|${name.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);

    const descParts = compactText(r.find('.hot-agenda-description').first().text())
      .split('|').map((v) => v.trim());
    const sport = descParts[0] || '';
    const league = descParts.slice(1).filter(Boolean).join(' | ');

    const stations = [];
    r.find('.hot-agenda-station').each((i, s) => {
      const t = cleanChannelName(compactText($(s).text()) || compactText($(s).attr('title')));
      if (t) stations.push(t);
    });

    const syd = partsInTz(startMs, SOURCE_TZ);
    const baseDate = new Date(Date.UTC(syd.year, syd.monthIdx, syd.day));
    const timeSource = formatClock12(syd);
    const wita = partsInTz(startMs, TARGET_TZ);
    const witaDate = new Date(Date.UTC(wita.year, wita.monthIdx, wita.day));

    const parts = name.split(' - ');
    const reminderTitle = compactText(reminder.attr('data-event-title'));
    const isFixture = parts.length === 2 && parts.every(Boolean) &&
      (!reminderTitle || parts.join(' vs ').toLowerCase() === reminderTitle.toLowerCase());

    const linkPath = compactText(r.find('[data-link]').first().attr('data-link'));
    const linkIsEvent = /(^|\/)event\//.test(linkPath);

    rows.push({
      day: 'hot',
      hari: fmtHari(baseDate),
      tanggal: fmtTanggal(baseDate),
      time_aedt: timeSource,
      time_wita: formatClock12(wita),
      hari_wita: fmtHari(witaDate),
      tanggal_wita: fmtTanggal(witaDate),
      end_time_wita: '',
      end_tanggal_wita: '',
      end_estimate_wita: '',
      end_time_basis: 'NONE',
      sport,
      competition: league || 'Hot Events',
      home: isFixture ? parts[0] : name,
      away: isFixture ? parts[1] : '',
      title: name,
      channels: uniqueChannels(stations).join(' | '),
      event_url: linkIsEvent ? buildEventUrl(linkPath) : '',
      event_id: eventId || eventIdFromUrl(linkPath)
    });
  });

  return rows;
}

/**
 * Merge featured rows (day === 'hot') with the regular listing rows of the
 * whole run. A featured event that also appears in a day listing (same
 * event id) only contributes missing channels; the listing row stays the
 * source of truth for time/date. Featured events absent from every listing
 * (e.g. a fight shown only in the featured block) are kept, once.
 * @returns {{rows: object[], merged: number, kept: number, conflicts: string[]}}
 */
function reconcileFeaturedRows(rows, sessions = []) {
  const reviewedSessions = [];
  const regularById = new Map();
  for (const r of rows) {
    if (r.day === 'hot') continue;
    const id = r.event_id || eventIdFromUrl(r.event_url);
    if (id && !regularById.has(id)) regularById.set(id, r);
  }

  const out = [];
  const seen = new Set();
  const conflicts = [];
  let merged = 0;
  let kept = 0;
  for (const r of rows) {
    if (r.day !== 'hot') { out.push(r); continue; }
    const id = r.event_id || eventIdFromUrl(r.event_url);
    const key = id || [r.tanggal_wita, r.time_wita, r.home, r.away].join('|').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const match = id ? regularById.get(id) : null;
    if (match) {
      merged++;
      if (match.time_wita !== r.time_wita || match.tanggal_wita !== r.tanggal_wita) {
        const detail = `${id} listing ${match.tanggal_wita} ${match.time_wita} vs featured ${r.tanggal_wita} ${r.time_wita}`;
        // A team tie may have separate not-before times. Match only the reviewed
        // order, edition, teams and exact source ID. Never rewrite a clock.
        const session = sessions.find((s) =>
          s.event_id === id && s.sport === match.sport && s.competition === match.competition &&
          s.home === match.home && s.away === match.away &&
          s.day_wita === match.tanggal_wita && s.day_wita === r.tanggal_wita &&
          s.first_wita === match.time_wita && s.second_wita === r.time_wita &&
          (!r.sport || r.sport === s.sport) &&
          (!r.away || (r.home === s.home && r.away === s.away)));
        if (session) reviewedSessions.push(detail + ' (session order only) ' + session.source);
        else conflicts.push(detail);
      }
      match.channels = uniqueChannels(
        splitChannels(match.channels).concat(splitChannels(r.channels))
      ).join(' | ');
      continue;
    }
    kept++;
    out.push(r);
  }
  return { rows: out, merged, kept, conflicts, reviewedSessions };
}

function parseDayHtml(html, pathSuffix) {
  const $ = cheerio.load(html);
  const dateInfo = resolveDateForPage($, pathSuffix);

  const rows = [];
  let currentCompetition = '';

  $('h3, .leagueTitle, div.list-group-item.d-flex.gap-3.shadow-sm').each((idx, el) => {
    const $el = $(el);

    if ($el.hasClass('leagueTitle')) {
      currentCompetition = $el.find('span.align-middle').first().text().trim();
      return;
    }

    if (!$el.hasClass('list-group-item')) return;

    const timeSource = $el.find('.eventTime, .eventTimePast').first().text().trim();
    if (!timeSource) return;

    const eventText = $el.find('.eventText').first();

    // Legacy markup: two team <div>s. New markup: no team divs; the
    // schedule-event-meta block holds league info and must NOT be read as
    // home/away.
    const teamDivs = eventText.children('div').filter((i, e) => {
      const cls = $(e).attr('class') || '';
      return !cls.includes('gameSpacer') && !cls.includes('fs-10') && !cls.includes('schedule-event-meta');
    });

    let home = (teamDivs.eq(0).text() || '').replace(/\s+/g, ' ').trim();
    let away = (teamDivs.eq(1).text() || '').replace(/\s+/g, ' ').trim();

    let title = eventText.find('div.fs-10 i').first()
      .text().replace(/\s+/g, ' ').trim();

    // Cards with h6 (+ optional p): h6 is the event name, p a description.
    if (!home && !away) {
      const teams = readEventTeams($el, eventText);
      home = teams.home;
      away = teams.away;
      const description = eventText.find('p').first().text().replace(/\s+/g, ' ').trim();
      if (!title) title = description || teams.heading;
    }

    const channels = mergeEventChannels($, $el);
    const witaDate = getWitaDateFromBase(dateInfo.baseDate, timeSource);
    const grouped = eventText.parent().hasClass('au-grouped-event');
    // The grouped card has a calendar reminder, not a verified fixture end.
    const calendarEnd = grouped
      ? { endTimeWita: '', endTanggalWita: '', estimateWita: '', basis: '' }
      : getCalendarEndWita($el);
    const competition = readCompetitionFromMeta(eventText) || currentCompetition;
    const eventPath = ($el.find('.openUrl').first().attr('data-link') || '').trim();
    const eventId = compactText($el.find('.web-push-schedule-reminder').first().attr('data-event-id')) ||
      eventIdFromUrl(eventPath);

    rows.push({
      day: pathSuffix,
      hari: dateInfo.hariIndo,
      tanggal: dateInfo.tanggalFormatted,
      time_aedt: timeSource,
      time_wita: convertSourceTimeToWita(timeSource, dateInfo.baseDate),
      hari_wita: witaDate.hariWita,
      tanggal_wita: witaDate.tanggalWita,
      end_time_wita: calendarEnd.endTimeWita,
      end_tanggal_wita: calendarEnd.endTanggalWita,
      end_estimate_wita: calendarEnd.estimateWita,
      end_time_basis: calendarEnd.basis || 'NONE',
      sport: readSportFromBlock($el) || findSportForEvent($, $el),
      competition,
      home,
      away,
      title: sanitizeAusportTitle(title, home, away, competition),
      channels: channels.join(' | '),
      event_url: buildEventUrl(eventPath),
      event_id: eventId
    });
  });

  const hotRows = parseHotEvents($);
  if (hotRows.length) {
    console.log(`  HotEvents: ${hotRows.length}`);
    rows.push(...hotRows);
  }

  const filtered = rows.filter((row) => !isEmptyGrandPrixSundayPreview(row));
  if (filtered.length !== rows.length) {
    console.log('  Dropped ' + (rows.length - filtered.length) + ' empty Grand Prix Sunday preview row(s)');
  }
  filtered.meta = detectDayPageMeta($, filtered, dateInfo);
  if (filtered.meta.drift.length) {
    console.warn(`  SCHEMA_DRIFT_DETECTED ${pathSuffix}: ${filtered.meta.drift.join('; ')}`);
  }
  console.log(`  Rows for ${pathSuffix}: ${filtered.length}`);
  return filtered;
}

/**
 * Page-level facts for the per-date publication guard: page date, whether the
 * source explicitly says "no events", and SCHEMA_DRIFT_DETECTED reasons when
 * a primary selector is missing or yields nothing it should.
 */
function detectDayPageMeta($, rows, dateInfo) {
  const drift = [];
  const regular = rows.filter((r) => r.day !== 'hot');
  const hot = rows.filter((r) => r.day === 'hot');
  if (!$('h2.dayInfo').length) drift.push('missing h2.dayInfo');
  const container = $('#schedule-events, .sportEvents');
  if (!container.length) drift.push('missing #schedule-events');
  const cards = $('div.list-group-item.d-flex.gap-3.shadow-sm');
  if (cards.length && !regular.length) drift.push(`${cards.length} event card(s) but 0 parsed (.eventTime missing?)`);
  if (regular.length >= 5 && !regular.some((r) => r.channels)) drift.push('no channel selector matched any card');
  const agendaRows = $('.hotEvents .panel-body-desktop .hot-agenda-row').length;
  if (agendaRows && hot.length < agendaRows) drift.push(`featured rows parsed ${hot.length}/${agendaRows}`);
  if ($('.hotEvents').length && !agendaRows && !$('.hotEvents .panel-body-desktop .list-group-item').length) {
    drift.push('featured block markup unknown');
  }
  const empty = /no live events/i.test(container.find('.alert').text());
  return {
    date: dateInfo.tanggalFormatted,
    empty,
    drift,
    cards: cards.length,
    featuredRows: agendaRows,
    featuredParsed: hot.length,
  };
}
