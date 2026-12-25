import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { loadApp } from './extract.mjs';

// builds a real (minimal) ZIP: local headers + central directory + EOCD —
// the same layout the WSV archive service emits, so the in-page reader is
// exercised against the honest byte format
function buildZip(files) {
  const parts = [], cd = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameB = Buffer.from(name);
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameB.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nameB.length, 28);
    c.writeUInt32LE(offset, 42);
    cd.push(Buffer.concat([c, nameB]));
    parts.push(local, nameB, data);
    offset += 30 + nameB.length + data.length;
  }
  const cdBuf = Buffer.concat(cd);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, cdBuf, eocd]));
}

// noon UTC: keeps isNight()'s no-coords fallback (local hours) out of the night
// window in both UTC CI runners and European local timezones
const NOON = Date.UTC(2026, 0, 15, 12);

// ---------- parseCommand ----------

test('parseCommand: flags, values, booleans', () => {
  const app = loadApp();
  const parse = raw => app.run(`parseCommand(${JSON.stringify(raw)})`);

  assert.equal(parse('--station BONN').station, 'BONN');
  assert.equal(parse('--STATION köln').station, 'köln', 'flag matching is case-insensitive, value case is kept');
  assert.equal(parse('--river ELDE MÜRITZ WASSERSTRASSE').river, 'ELDE MÜRITZ WASSERSTRASSE', 'multi-word values run to the next flag');
  assert.equal(parse('--history 7D').history, '7d', 'history value is lowercased');

  const combined = parse('--station KÖLN --history 7d');
  assert.equal(combined.station, 'KÖLN');
  assert.equal(combined.history, '7d');

  assert.equal(parse('--station').station, '', 'flag given without value means "given empty"');
  assert.equal(parse('--history 7d').station, undefined, 'absent flag stays undefined');

  const bools = parse('--export --clear --info --help');
  assert.equal(bools.export, true);
  assert.equal(bools.clear, true);
  assert.equal(bools.info, true);
  assert.equal(bools.help, true);

  assert.equal(parse('--bogus').unknownFlag, '--bogus');
  assert.equal(parse('BONN').station, undefined, 'bare names are not parsed as --station (applyPrompt handles them)');
});

test('helpText: the man page lists every flag parseCommand recognises, and every history range', () => {
  const app = loadApp();
  const man = app.run('helpText(null)');
  // derived, not hand-written: parseCommand('') returns one key per flag it parses
  // (unknownFlag is the catch-all, not a flag itself) — a flag added there without
  // a matching helpText line now fails this test instead of silently going undocumented
  const flags = app.run(`Object.keys(parseCommand('')).filter(k => k !== 'unknownFlag')`);
  assert.ok(flags.length >= 10, 'sanity: parseCommand recognises a realistic number of flags');
  for (const flag of flags) assert.ok(man.includes('--' + flag), `man page mentions --${flag}`);
  // same for the sparkline/archive range presets — 24h..30d live API, 1y..20y hosted archive
  const ranges = app.run('HISTORY_PRESETS.map(p => p.k)');
  assert.ok(ranges.length >= 8, 'sanity: HISTORY_PRESETS still covers both the API and archive ranges');
  for (const k of ranges) assert.ok(man.includes(k), `man page's --history line mentions ${k}`);
  assert.ok(app.run('helpText("--nope")').startsWith('unknown flag: --nope'));
});

test('loadWeather skips the request outside the station plate', async () => {
  // state.info survives a switch away, so the 15-minute tick used to fire an
  // open-meteo request from ?total and discard the answer on arrival
  const ask = view => {
    const app = loadApp();
    app.run(`mode = '${view}'; state.info = { latitude: 50.7, longitude: 7.1 }`);
    return app.run(`(async () => {
      let hits = 0;
      getJson = async () => { hits++; return { current: { precipitation: 0 } }; };
      await loadWeather();
      return { hits, weather: state.weather };
    })()`);
  };

  assert.equal((await ask('total')).hits, 0, 'no weather request outside the station plate');
  const at = await ask('station');
  assert.equal(at.hits, 1, 'the station plate still fetches weather');
  assert.ok(at.weather !== null);
});

// ---------- archive: merge, thin, dedupe, import ----------

test('mergeIntoArchive: dedupes, sorts, thins old points to hourly', () => {
  const app = loadApp({ now: NOON });
  const iso = ts => new Date(ts).toISOString();

  // recent points at 15-min cadence stay untouched, duplicates collapse
  const recent = [NOON - 45 * 60000, NOON - 30 * 60000, NOON - 15 * 60000];
  const measurements = [...recent, recent[0]].map(t => ({ timestamp: iso(t), value: 100 }));
  app.run(`mergeIntoArchive('T1', ${JSON.stringify(measurements)})`);
  const merged = app.run(`loadArchive('T1')`);
  assert.equal(merged.length, 3, 'duplicate timestamp collapsed');
  assert.deepEqual(merged.map(p => p[0]), recent, 'sorted ascending');

  // 20-day-old points at 15-min cadence over 3 h thin to one per hour bucket
  const oldBase = NOON - 20 * 864e5;
  const old = Array.from({ length: 13 }, (_, i) => ({ timestamp: iso(oldBase + i * 15 * 60000), value: 50 }));
  app.run(`mergeIntoArchive('T2', ${JSON.stringify(old)})`);
  const thinned = app.run(`loadArchive('T2')`);
  assert.ok(thinned.length === 4, `13 quarter-hour points span 4 hour buckets, got ${thinned.length}`);
});

test('mergeIntoArchive: quota errors never throw (best-effort)', () => {
  const app = loadApp({ now: NOON });
  app.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  assert.doesNotThrow(() =>
    app.run(`mergeIntoArchive('T', [{ timestamp: new Date(${NOON}).toISOString(), value: 1 }])`));
});

test('mergeIntoArchive: quota evicts the least-recently viewed station, not old points', () => {
  const app = loadApp({ now: NOON });
  const mk = (v, h) => `[{ "timestamp": "${new Date(NOON - h * 36e5).toISOString()}", "value": ${v} }]`;
  app.run(`mergeIntoArchive('OLDTOWN', ${mk(1, 1)})`);
  app.run(`mergeIntoArchive('CURRENT', ${mk(2, 2)})`);
  app.run(`localStorage.setItem('pegel.recent', '["CURRENT","OLDTOWN"]')`);
  // simulate a full store: writes fail while OLDTOWN's archive still exists
  const ls = app.localStorage;
  const orig = Object.getOwnPropertyDescriptor(ls, 'setItem').value;
  Object.defineProperty(ls, 'setItem', { value: (k, v) => {
    if (Object.prototype.hasOwnProperty.call(ls, 'pegel.archive.OLDTOWN')) throw new Error('QuotaExceededError');
    return orig(k, v);
  }, writable: true, configurable: true });
  app.run(`mergeIntoArchive('CURRENT', ${mk(3, 3)})`);
  assert.equal(app.run(`loadArchive('OLDTOWN')`).length, 0, 'stale station was evicted');
  assert.equal(app.run(`loadArchive('CURRENT')`).length, 2, 'current station kept its full history');
});

test('importArchiveFile: accepts export shapes, rejects junk, dedupes on re-import', () => {
  const app = loadApp({ now: NOON });
  const data = { bonn: [[NOON - 36e5, 100], [NOON - 18e5, 101]], KÖLN: [[NOON - 36e5, 200]] };
  assert.equal(app.run(`importArchiveFile(${JSON.stringify(data)})`), true);
  assert.equal(app.run(`loadArchive('BONN')`).length, 2, 'station names are uppercased on import');
  assert.equal(app.run(`loadArchive('KÖLN')`).length, 1);

  assert.equal(app.run(`importArchiveFile(${JSON.stringify(data)})`), true);
  assert.equal(app.run(`loadArchive('BONN')`).length, 2, 're-import adds nothing');

  assert.equal(app.run('importArchiveFile([1, 2])'), false, 'arrays rejected');
  assert.equal(app.run('importArchiveFile("nope")'), false, 'strings rejected');
  assert.equal(app.run('importArchiveFile(null)'), false);
  assert.equal(app.run('importArchiveFile({ X: "not a list" })'), false);
  assert.equal(app.run('importArchiveFile({ X: [["NaN", null], [1]] })'), false, 'all-invalid pairs count as no match');
});

test('mergeIntoArchive: multi-year points thin to 6-hourly', () => {
  const app = loadApp({ now: NOON });
  const base = NOON - 2 * 365 * 864e5; // two years back
  const old = Array.from({ length: 25 }, (_, i) => ({ timestamp: new Date(base + i * 36e5).toISOString(), value: 70 }));
  app.run(`mergeIntoArchive('T3', ${JSON.stringify(old)})`);
  const kept = app.run(`loadArchive('T3')`);
  assert.ok(kept.length >= 4 && kept.length <= 5, `25 hourly points over 24h thin to ~4-5 six-hour buckets, got ${kept.length}`);
});

test('importWsvArchive: unpacks the WSV historical ZIP into the right station', async () => {
  const app = loadApp({ now: NOON });
  app.run(`fillDatalist([{ n: 'KÖLN', w: 'RHEIN', km: 688 }, { n: 'BONN', w: 'RHEIN', km: 654.8 }])`);
  app.run(`station = 'BONN'`);
  const measurements = Array.from({ length: 8 }, (_, i) =>
    ({ timestamp: new Date(NOON - (8 - i) * 36e5).toISOString(), value: 300 + i }));
  // same entry layout as the real archive: json + terms + info text
  const zip = buildZip([
    ['pegelonline-koeln-W-20240101-20241231.json', JSON.stringify(measurements)],
    ['nutzungsbedingungen.txt', 'DL-DE Zero'],
    ['zeitreiheninformation.txt', 'info'],
  ]);
  const importWsvArchive = app.run('importWsvArchive');
  const target = await importWsvArchive(zip);
  assert.equal(target, 'KÖLN', 'station resolved from the file name, umlaut-folded');
  assert.equal(app.run(`loadArchive('KÖLN')`).length, 8);

  // a file name that matches no station falls back to the on-screen station
  const zip2 = buildZip([['pegelonline-atlantis-W-20240101-20241231.json', JSON.stringify(measurements)]]);
  assert.equal(await app.run('importWsvArchive')(zip2), 'BONN');

  // garbage bytes are rejected, not crashed on
  await assert.rejects(() => importWsvArchive(new Uint8Array([0x50, 0x4b, 1, 2, 3])), /zip/);
});

test('countGaps: a quarter-hourly gauge shows its outages', () => {
  const app = loadApp({ now: NOON });
  // 15-minutely across ten hours, with q 8..24 missing — a 4.5 h hole
  const pts = [];
  for (let q = 0; q <= 40; q++) {
    if (q >= 8 && q <= 24) continue;
    pts.push([NOON - 10 * 36e5 + q * 15 * 60000, 1]);
  }
  const g = app.run(`countGaps(${JSON.stringify(pts)})`);
  assert.equal(g.gaps, 1, 'the hole, and only the hole');
  assert.ok(Math.abs(g.maxGapH - 4.5) < 0.01, `and it names how long it was, got ${'${g.maxGapH}'}`);
  // the floor still holds: even at this cadence nothing under 90 min counts
  assert.equal(app.run(`windowGapLimit(${JSON.stringify(pts)})`), 90 * 60000);
});

// ---------- astronomy ----------

test('moonPhase: anchored to the known new moon, always in [0, 1)', () => {
  const newMoon = loadApp({ now: Date.UTC(2000, 0, 6, 18) }).run('moonPhase()');
  assert.ok(newMoon < 0.02 || newMoon > 0.98, `2000-01-06 was a new moon, got ${newMoon}`);
  const fullMoon = loadApp({ now: Date.UTC(2000, 0, 21, 5) }).run('moonPhase()');
  assert.ok(Math.abs(fullMoon - 0.5) < 0.03, `2000-01-21 was a full moon, got ${fullMoon}`);
  for (const now of [Date.UTC(2013, 6, 1), Date.UTC(2026, 1, 2, 3), Date.UTC(1999, 11, 31)]) {
    const f = loadApp({ now }).run('moonPhase()');
    assert.ok(f >= 0 && f < 1);
  }
});

test('isNight: real coordinates, polar guards, no-coords fallback', () => {
  const at = (now, info) => {
    const app = loadApp({ now });
    app.run(`state.info = ${JSON.stringify(info)}`);
    return app.run('isNight()');
  };
  const bonn = { latitude: 50.7, longitude: 7.1 };
  assert.equal(at(Date.UTC(2026, 0, 15, 12), bonn), false, 'Bonn, January noon UTC: day');
  assert.equal(at(Date.UTC(2026, 0, 15, 20), bonn), true, 'Bonn, January 20:00 UTC: night');
  assert.equal(at(Date.UTC(2026, 5, 15, 18), bonn), false, 'Bonn, June 18:00 UTC (20:00 local): still light');
  assert.equal(at(Date.UTC(2026, 5, 15, 21), bonn), true, 'Bonn, June 21:00 UTC: past the ~19:45 UTC sunset');

  const svalbard = { latitude: 78, longitude: 15 };
  assert.equal(at(Date.UTC(2026, 0, 15, 12), svalbard), true, 'polar night: dark even at noon');
  assert.equal(at(Date.UTC(2026, 5, 15, 0), svalbard), false, 'midnight sun: light even at midnight');

  assert.equal(at(Date.UTC(2026, 0, 15, 23), null), true, 'no coords, 23:00 UTC: fixed-window night');
  assert.equal(at(Date.UTC(2026, 0, 15, 10), null), false, 'no coords, 10:00 UTC: fixed-window day');
});

// ---------- name folding & resolution ----------

test('resolveStation / resolveWater: umlaut spellings fold both ways', () => {
  const app = loadApp();
  app.run(`fillDatalist([{ n: 'KÖLN', w: 'RHEIN', km: 688 }, { n: 'BONN', w: 'RHEIN', km: 654.8 }])`);
  app.run(`fillWaters(['RHEIN', 'MÜRITZSEE'])`);

  assert.equal(app.run(`foldAe('Straße')`), 'STRASSE');
  assert.equal(app.run(`foldStrip('KÖLN')`), 'KOLN');

  assert.equal(app.run(`resolveStation('koeln')`), 'KÖLN');
  assert.equal(app.run(`resolveStation('KOLN')`), 'KÖLN');
  assert.equal(app.run(`resolveStation('BONN')`), 'BONN');
  assert.equal(app.run(`resolveStation('XYZTOWN')`), 'XYZTOWN', 'unknown names pass through unchanged');

  assert.equal(app.run(`resolveWater('MUERITZSEE')`), 'MÜRITZSEE');
  assert.equal(app.run(`resolveWater('muritzsee')`), 'MÜRITZSEE');
  assert.equal(app.run(`resolveWater('ATLANTIS')`), null);
});

test('findMatches / applyPrompt: place names resolve via substring search', () => {
  const app = loadApp();
  app.run(`fillDatalist([
    { n: 'MAGDEBURG-BUCKAU', w: 'ELBE', km: 318 },
    { n: 'MAGDEBURG-STROMBRÜCKE', w: 'ELBE', km: 326.6 },
    { n: 'Trier OP', w: 'MOSEL', km: 195 },
    { n: 'Trier UP', w: 'MOSEL', km: 195 },
    { n: 'MINDEN', w: 'WESER', km: 204.5 },
    { n: 'BONN', w: 'RHEIN', km: 654.8 },
  ])`);
  app.run(`fillWaters(['MOSEL', 'ELBE'])`);

  const m = app.run(`findMatches('MAGDEBURG')`);
  assert.deepEqual(m.map(x => x.name), ['MAGDEBURG-BUCKAU', 'MAGDEBURG-STROMBRÜCKE']);
  assert.equal(app.run(`findMatches('trier')`).length, 2, 'case-insensitive');
  assert.equal(app.run(`findMatches('OSEL')`).find(x => x.river).name, 'MOSEL', 'rivers are found too');
  assert.deepEqual(app.run(`findMatches('XYZNOWHERE')`), []);

  // unique substring match switches directly
  app.run(`stationInput.value = 'MINDE'`);
  app.run(`applyPrompt()`);
  assert.equal(app.run('station'), 'MINDEN');
  assert.equal(app.run('state.suggest'), null);

  // ambiguous input opens the did-you-mean screen instead of a 404 sea monster
  app.run(`stationInput.value = 'MAGDEBURG'`);
  app.run(`applyPrompt()`);
  const suggest = app.run('state.suggest');
  assert.equal(suggest.q, 'MAGDEBURG');
  assert.equal(suggest.matches.length, 2);
  assert.equal(app.run('station'), 'MINDEN', 'no switch happened');

  // the suggest screen renders clickable rows (river rows use the river: prefix)
  const html = app.run(`(() => {
    state.suggest = { q: 'mosel', matches: [{ name: 'Trier OP', river: false }, { name: 'MOSEL', river: true }] };
    return renderSuggest(suggestViewModel(state.suggest));
  })()`);
  assert.ok(html.includes('data-nav="Trier OP"'));
  assert.ok(html.includes('data-nav="river:MOSEL"'));
  assert.ok(html.includes('Did you mean'), 'and says what it is asking');
});

test('search folds umlauts both ways: KOELN and KOLN both find KÖLN', () => {
  const app = loadApp();
  app.run(`fillDatalist([
    { n: 'KÖLN', w: 'RHEIN', km: 688 },
    { n: 'MÜNSTER', w: 'DORTMUND-EMS-KANAL', km: 70 },
    { n: 'BONN', w: 'RHEIN', km: 654.8 },
  ])`);
  app.run(`fillWaters(['RHEIN', 'MÜRITZSEE'])`);

  const names = expr => app.run(`${expr}.map(m => m.name)`);
  assert.deepEqual(names(`findMatches('KOELN')`), ['KÖLN'], 'the OE spelling the README promises');
  assert.deepEqual(names(`findMatches('KOLN')`), ['KÖLN'], 'the stripped spelling still works');
  assert.deepEqual(names(`findMatches('KÖLN')`), ['KÖLN'], 'and so does the real one');
  assert.deepEqual(names(`findMatches('MUENSTER')`), ['MÜNSTER']);
  assert.deepEqual(names(`findMatches('MUERITZ')`), ['MÜRITZSEE'], 'rivers fold too');
  assert.deepEqual(names(`matchNames('OELN', knownStations, () => '')`), ['KÖLN'], 'substring, not only prefix');
  // the finder dialog and the typeahead dropdown read the same matcher
  assert.deepEqual(names(`finderMatches('KOELN')`), ['KÖLN']);
});

// ---------- river mode data ----------

test('troubleKind: normalizes stateMnwMhw', () => {
  const app = loadApp();
  assert.equal(app.run(`troubleKind('low')`), 'low');
  assert.equal(app.run(`troubleKind('LOWEST')`), 'low');
  assert.equal(app.run(`troubleKind('HIGH')`), 'high');
  assert.equal(app.run(`troubleKind('highest')`), 'high');
  assert.equal(app.run(`troubleKind('normal')`), 'normal');
  assert.equal(app.run(`troubleKind('unknown')`), 'normal');
  assert.equal(app.run(`troubleKind(null)`), 'normal');
});

test('prepareRiverStations: filters, derives elevation, sorts by km', () => {
  const app = loadApp();
  const raw = [
    { shortname: 'A', km: 20, timeseries: [{ shortname: 'W', gaugeZero: { value: 30 }, currentMeasurement: { value: 250, stateMnwMhw: 'normal' } }] },
    { shortname: 'B', km: 5, timeseries: [{ shortname: 'W', gaugeZero: { value: 35 }, currentMeasurement: { value: 120, stateMnwMhw: 'low' } }] },
    { shortname: 'NO_KM', timeseries: [{ shortname: 'W', gaugeZero: { value: 1 }, currentMeasurement: { value: 1, stateMnwMhw: 'high' } }] },
    { shortname: 'NO_W', km: 9, timeseries: [{ shortname: 'Q' }] },
    { shortname: 'NO_ELEV_NORMAL', km: 11, timeseries: [{ shortname: 'W', currentMeasurement: { value: 90, stateMnwMhw: 'normal' } }] },
    { shortname: 'NO_ELEV_HIGH', km: 12, timeseries: [{ shortname: 'W', currentMeasurement: { value: 900, stateMnwMhw: 'highest' } }] },
  ];
  const out = app.run(`prepareRiverStations(${JSON.stringify(raw)})`);
  assert.deepEqual(out.map(s => s.name), ['B', 'NO_ELEV_HIGH', 'A'], 'km-sorted; unplottable & unflagged stations dropped');
  assert.equal(out[0].elev, 35 + 120 / 100, 'elev = gauge zero + W/100');
  assert.equal(out[1].elev, null, 'flagged station without gauge zero stays, trouble-list only');
  assert.equal(out[1].kind, 'high');
  assert.equal(out[2].kind, 'normal');
});

test('kmTicks: round steps, in range, 2-7 ticks', () => {
  const app = loadApp();
  for (const [lo, hi] of [[0, 100], [812.4, 865.1], [3, 9], [0, 1300]]) {
    const ticks = app.run(`kmTicks(${lo}, ${hi})`);
    assert.ok(ticks.length >= 2 && ticks.length <= 7, `${lo}-${hi}: got ${ticks.length} ticks`);
    for (const t of ticks) assert.ok(t >= lo - 1e-9 && t <= hi + 1e-9, `tick ${t} inside [${lo}, ${hi}]`);
    const step = ticks[1] - ticks[0];
    const mantissa = step / Math.pow(10, Math.floor(Math.log10(step)));
    assert.ok([1, 2, 5].some(m => Math.abs(mantissa - m) < 1e-9), `step ${step} is a 1/2/5 step`);
    for (let i = 2; i < ticks.length; i++) assert.ok(Math.abs(ticks[i] - ticks[i - 1] - step) < 1e-9, 'uniform steps');
  }
});

// ---------- drawProfile layout invariants ----------

// Floating labels used to overwrite each other: a name plus its elevation runs to
// 37 columns, and the plot is only 4 rows tall, so three of them shared rows — on
// 3 of 4 real profiles at 44 columns, and 1 in 6 at 84. The worst case below packs
// the longest real station names onto near-identical elevations and adjacent km,
// which is what forced the collision. Every label must survive intact at any width.
test('profileViewModel: every neighbour keeps its full name and its own row', () => {
  const neighbors = [
    { name: 'DUISBURG-MEIDERICH SCHLEUSE UW', km: 6.1, lat: 51.4, lon: 6.7, elev: 85.98 },
    { name: 'FRIEDRICHSTADT STRASSENBRÜCKE', km: 6.4, lat: 51.4, lon: 6.7, elev: 85.99 },
    { name: 'Niederbiel Schleuse Kanal OP', km: 6.9, lat: 51.4, lon: 6.7, elev: 86.01 },
  ];
  const app = loadApp({ now: NOON });
  const { vm, html } = app.run(`(() => {
    station = 'FRIEDRICHSTADT STRASSENBRÜCKE';
    state.info = { water: { shortname: 'RHEIN' } };
    state.neighbors = ${JSON.stringify(neighbors)};
    const vm = profileViewModel();
    return { vm, html: renderProfile(vm) };
  })()`);
  assert.equal(vm.pts.length, 3);
  // the 84-column grid had to ellipsize these; a real list does not
  for (const p of neighbors) {
    assert.ok(html.includes(p.name.replace(/&/g, '&amp;')), `"${p.name}" survives whole`);
    assert.ok(html.includes(p.elev.toFixed(2)), 'with its elevation');
  }
  // the label has to match the axis it labels: flowFrac puts upstream at x=0
  assert.match(html, /\u2190 upstream[\s\S]*downstream \u2192/, 'upstream is named on the left, downstream on the right');
  const self = vm.pts.find(p => p.self);
  assert.ok(self, 'the current gauge marks itself');
  assert.ok(html.includes('data-nav="river:RHEIN"'), 'and leads on to its whole river');
  assert.ok(html.includes('data-nav="Niederbiel Schleuse Kanal OP"'), 'neighbours are one click away');
  // ordered upstream→downstream by the fitted flow direction, not by raw km
  assert.deepEqual(vm.pts.map(p => p.x), [...vm.pts.map(p => p.x)].sort((a, b) => a - b));
});

// The Rhine counts its km downstream, the Neckar counts them upstream. Whichever
// way the numbers run, flowFrac puts the upstream gauge on the left — and the axis
// label under the drawing has to name that same direction.
test('profileViewModel: upstream stays on the left whichever way the km count runs', () => {
  const cases = [
    ['km rises downstream (Rhine)', 'BONN', [
      { name: 'OBERWINTER', km: 638.19, lat: 50.6, lon: 7.2, elev: 47.45 },
      { name: 'BONN', km: 654.8, lat: 50.7, lon: 7.1, elev: 43.66 },
      { name: 'K\u00d6LN', km: 688, lat: 50.9, lon: 6.9, elev: 35.88 },
    ]],
    ['km rises upstream (Neckar)', 'HEIDELBERG', [
      { name: 'MANNHEIM NECKAR', km: 3.1, lat: 49.5, lon: 8.5, elev: 86.34 },
      { name: 'HEIDELBERG', km: 25.0, lat: 49.4, lon: 8.7, elev: 105.0 },
      { name: 'PLOCHINGEN', km: 202.6, lat: 48.7, lon: 9.4, elev: 247.39 },
    ]],
  ];
  for (const [label, self, neighbors] of cases) {
    const app = loadApp({ now: NOON });
    const { vm, html } = app.run(`(() => {
      station = ${JSON.stringify(self)};
      state.flowLowKm = null;
      state.info = { water: { shortname: 'RHEIN' } };
      state.neighbors = ${JSON.stringify(neighbors)};
      const vm = profileViewModel();
      return { vm, html: renderProfile(vm) };
    })()`);
    const leftmost = vm.pts.reduce((a, b) => (a.x <= b.x ? a : b));
    const highest = vm.pts.reduce((a, b) => (a.elev >= b.elev ? a : b));
    assert.equal(leftmost.name, highest.name, `${label}: the upstream gauge is drawn leftmost`);
    assert.match(html, /\u2190 upstream[\s\S]*downstream \u2192/, `${label}: and the axis names it upstream`);
  }
});

// ---------- drawRiver layout invariants (worst case: 30 stations, 24 troubled) ----------

test('riverViewModel: a crowded river keeps every gauge, and names its troubled ones', () => {
  const app = loadApp({ now: NOON });
  const sts = Array.from({ length: 30 }, (_, i) => ({
    name: 'ST' + String(i).padStart(2, '0'),
    km: 100 + i * 0.8 + (i % 5 === 0 ? i : 0), // clusters with occasional jumps
    value: 150 + i,
    elev: 60 - i * 0.5 - (i % 3),
    kind: i % 5 === 4 ? 'normal' : (i % 2 ? 'low' : 'high'),
  }));
  app.run(`state.river = 'TESTFLUSS'`);
  const { vm, html } = app.run(`(() => {
    const vm = riverViewModel(${JSON.stringify(sts)});
    return { vm, html: renderRiver(vm) };
  })()`);
  assert.equal(vm.counts.low, 12);
  assert.equal(vm.counts.high, 12);
  assert.equal(vm.pts.length, 30, 'every gauge is plotted — the grid could only label a few');
  // the trouble list carries ALL 24, not 8 plus an overflow line
  assert.equal(vm.troubled.length, 24);
  assert.ok(!html.includes('… and 16 more'), 'nothing is truncated any more');
  assert.ok(html.includes('TROUBLE'), 'trouble list header present');
  for (const s of vm.troubled) assert.ok(html.includes(s.name), `${s.name} is listed`);
  // dots stay inside the plot box at any width — fractions, not columns
  for (const p of vm.pts) {
    assert.ok(p.x >= 0 && p.x <= 1, `${p.name} x in range`);
    assert.ok(p.y >= 0 && p.y <= 1, `${p.name} y in range`);
  }
  assert.ok(vm.gradient > 0, 'the mean fall is derived and reported');
  assert.ok(html.includes('mean fall'), 'and named on the plate');
});


// ---------- grid & escaping ----------

// ---------- responsive COLS breakpoint (Chrome desktop cannot shrink below ~500px,
// so the 84 ↔ 44 switch is pinned here instead of via window resizing) ----------

test('layout: density follows the measured plate width, with no hard tier fork', () => {
  // fitFont's two-tier 84/44-column fork is gone: the plate is CSS-sized and
  // only genuine CONTENT decisions still read a width
  const phone = loadApp({ width: 390 });
  assert.equal(phone.run('plateDensity()'), 'narrow');
  assert.equal(phone.run('typeof COLS'), 'undefined', 'no column count survives');
  assert.equal(phone.run('typeof fitFont'), 'undefined', 'and no font-fitting hack');

  const desktop = loadApp({ width: 1200 });
  assert.equal(desktop.run('plateDensity()'), 'wide');

  // crossing the breakpoint at runtime (rotate / window resize) is continuous
  desktop.document.documentElement.clientWidth = 390;
  assert.equal(desktop.run('plateDensity()'), 'narrow', 'shrinking re-reads the width');
  assert.equal(desktop.run('bucketCols()'), 130, 'and the data density follows it');
  desktop.document.documentElement.clientWidth = 1200;
  assert.equal(desktop.run('plateDensity()'), 'wide');
});


// ---------- repo-hosted WSV archive (scripts/fetch-wsv-archive.mjs + client) ----------

test('archive script: condense folds measurements into daily MEZ min/max', async () => {
  const { condense, daysInYear, unzipJsonEntry } = await import('../scripts/fetch-wsv-archive.mjs');
  const measurements = [
    { timestamp: '2024-03-05T00:15:00+01:00', value: 500 },
    { timestamp: '2024-03-05T13:00:00+01:00', value: 540 },
    { timestamp: '2024-03-05T23:45:00+01:00', value: 520 },
    { timestamp: '2024-12-31T23:30:00+01:00', value: 300 },
    { timestamp: '2025-01-01T00:15:00+01:00', value: 301 }, // next MEZ day → next year
    { timestamp: '2024-03-06T00:00:00+01:00', value: null }, // dropped
  ];
  const years = condense(measurements);
  assert.deepEqual([...years.keys()].sort(), [2024, 2025]);
  const y24 = years.get(2024);
  assert.equal(y24.min.length, daysInYear(2024));
  assert.equal(y24.min.length, 366, '2024 is a leap year');
  const mar5 = 31 + 29 + 4; // day index of March 5 in a leap year
  assert.equal(y24.min[mar5], 500);
  assert.equal(y24.max[mar5], 540);
  assert.equal(y24.min[365], 300, 'Dec 31 lands in the last slot');
  assert.equal(years.get(2025).min[0], 301);

  // the script's zip reader handles the same layout as the in-page one
  const zip = buildZip([['pegelonline-bonn-W-x.json', JSON.stringify(measurements.slice(0, 1))]]);
  assert.equal(JSON.parse(unzipJsonEntry(zip).toString())[0].value, 500);
});

test('archive script: buildManifest marks year ranges and none-stations', async () => {
  const { buildManifest } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const out = mkdtempSync(join(tmpdir(), 'pegel-manifest-'));
  mkdirSync(join(out, 'uuid-a'));
  // from/to now derive from the closed.json bundle + current.json, not filenames;
  // 2020 has one missing day (both null) so it shows up as a gap count
  writeFileSync(join(out, 'uuid-a', 'closed.json'), JSON.stringify([
    { y: 2020, min: [10, null], max: [20, null] },
    { y: 2024, min: [15], max: [25] },
  ]));
  writeFileSync(join(out, 'uuid-a', 'current.json'), JSON.stringify({ y: 2099, min: [1], max: [2] }));
  const stations = [
    { uuid: 'uuid-a', shortname: 'BONN', water: { shortname: 'RHEIN' } },
    { uuid: 'uuid-b', shortname: 'Marburg', water: { shortname: 'LAHN' } },
  ];
  const m = buildManifest(stations, out);
  assert.equal(m.stations['uuid-a'].from, 2020, 'earliest bundle year');
  assert.equal(m.stations['uuid-a'].to, new Date().getUTCFullYear(), 'current.json counts as the running year');
  assert.equal(m.stations['uuid-a'].gaps, 1, 'the one all-null day is reported as a gap');
  assert.equal(m.stations['uuid-a'].none, undefined);
  assert.deepEqual(m.stations['uuid-b'], { n: 'Marburg', w: 'LAHN', none: true });
  assert.ok(JSON.parse(readFileSync(join(out, 'manifest.json'))).stations['uuid-b'].none, 'written to disk');
  assert.equal(m.stations['uuid-a'].source, undefined, 'no meta.json source → no source field (WSV default)');
});

test('archive script: buildManifest carries a station meta.json source into the manifest', async () => {
  const { buildManifest } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const out = mkdtempSync(join(tmpdir(), 'pegel-src-'));
  mkdirSync(join(out, 'uuid-r'));
  writeFileSync(join(out, 'uuid-r', 'closed.json'), JSON.stringify([{ y: 1990, min: [5], max: [9] }]));
  writeFileSync(join(out, 'uuid-r', 'meta.json'), JSON.stringify({ name: 'LOBITH', source: 'Rijkswaterstaat' }));
  // the WSV rebuild runs over the full station list, so it must preserve a
  // source a sibling adapter wrote (order-independent with the RWS refresh)
  const m = buildManifest([{ uuid: 'uuid-r', shortname: 'LOBITH', water: { shortname: 'RHEIN' } }], out);
  assert.equal(m.stations['uuid-r'].source, 'Rijkswaterstaat');
  assert.equal(m.stations['uuid-r'].from, 1990);
});

test('loadRepoArchive: a manifest none-entry skips archive fetches and flags the station', async () => {
  const app = loadApp({ now: NOON });
  app.run(`state.info = { uuid: 'gap-uuid' }`);
  app.run(`getJson = async url => {
    if (url === 'archive/manifest.json') return { stations: { 'gap-uuid': { n: 'Marburg', w: 'LAHN', none: true } } };
    globalThis.__unexpected = url;
    throw new Error('unexpected fetch ' + url);
  }`);
  await app.run('loadRepoArchive()');
  assert.equal(app.run('state.repoArchive'), 'none');
  assert.equal(globalThis.__unexpected, undefined, 'no year files were requested');
  delete globalThis.__unexpected;
});

// The test that would have caught the 2026-09 regression, and the reason it is
// shaped like this: every OTHER manifest test feeds the client a hand-written
// entry and feeds buildManifest a directory shape production never has (a dir
// with no data files at all). Both sides stayed green for weeks while the
// deployed manifest marked 0 of 739 stations and the client's no-archive
// caveat was dead code for every gauge on the site. So this one runs the REAL
// buildManifest over Neuwied Stadt's REAL on-disk shape and hands its output to
// the client unedited — producer and consumer meet exactly once, here.
test('manifest seam: a REST-only gauge survives buildManifest and reaches the client as rest-only', async () => {
  const { buildManifest } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const out = mkdtempSync(join(tmpdir(), 'pegel-seam-'));
  const year = new Date(NOON).getUTCFullYear();
  const days = 365 + (((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0) ? 1 : 0);

  // Neuwied Stadt as it actually sits on the archive branch: a running year
  // built purely from the ~31-day REST window, no closed.json ever, and
  // meta.json carrying the ZIP endpoint's 303 verdict.
  // one archived day, placed before the harness clock (mid-January): the real
  // gauge's days sit in July, but loadRepoArchive drops anything dated past
  // now, and which day it is has no bearing on the seam under test
  const min = Array(days).fill(null), max = Array(days).fill(null);
  min[5] = -34; max[5] = 91;
  mkdirSync(join(out, 'neuwied'));
  const current = { y: year, min, max };
  writeFileSync(join(out, 'neuwied', 'current.json'), JSON.stringify(current));
  writeFileSync(join(out, 'neuwied', 'meta.json'),
    JSON.stringify({ name: 'Neuwied Stadt', fetchedThrough: 0, noArchive: true }));

  const manifest = buildManifest(
    [{ uuid: 'neuwied', shortname: 'Neuwied Stadt', water: { shortname: 'RHEIN' } }], out);
  const entry = manifest.stations.neuwied;
  assert.equal(entry.noArchive, true, 'the ZIP endpoint verdict survives into the manifest');
  assert.equal(entry.none, undefined, 'but it is not `none` — there IS a running year worth fetching');
  assert.equal(entry.from, year, 'and the year range still describes what we hold');

  // the real manifest, unedited, straight into the client
  const app = loadApp({ now: NOON });
  app.run(`state.info = { uuid: 'neuwied' }`);
  app.run('globalThis.__asked = []');
  app.run(`getJson = async url => {
    __asked.push(url);
    if (url === 'archive/manifest.json') return ${JSON.stringify(manifest)};
    if (url === 'archive/neuwied/current.json') return ${JSON.stringify(current)};
    throw new Error('404 ' + url);
  }`);
  await app.run('loadRepoArchive()');
  assert.equal(app.run('state.repoArchive'), 'rest-only',
    'the client names the state the manifest actually describes');
  assert.ok(globalThis.__asked.includes('archive/neuwied/current.json'),
    'and still fetches the days that DO exist — collapsing this into `none` would blank the chart');
  assert.ok(app.run('state.archive.length') > 0, 'which land in the archive');
  delete globalThis.__asked;
});

test('loadRepoArchive: lazily merges current.json into the local archive', async () => {
  const app = loadApp({ now: NOON });
  const year = new Date(NOON).getUTCFullYear();
  const days = 365 + (((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0) ? 1 : 0);
  const min = Array(days).fill(null), max = Array(days).fill(null);
  min[9] = 110; max[9] = 190; // one archived day in the current year
  app.run(`state.info = { uuid: 'test-uuid' }`);
  app.run(`getJson = async url => {
    if (url === 'archive/test-uuid/current.json') return { y: ${year}, min: ${JSON.stringify(min)}, max: ${JSON.stringify(max)} };
    throw new Error('404 ' + url); // every other year file is missing — must not break the merge
  }`);
  await app.run('loadRepoArchive()');
  const arch = app.run(`loadArchive('BONN')`);
  assert.equal(arch.length, 2, 'one archived day → daily min + max as two points');
  assert.deepEqual(arch.map(p => p[1]), [110, 190]);
  const mezBase = Date.UTC(year, 0, 1) - 36e5 + 9 * 864e5;
  assert.deepEqual(arch.map(p => p[0]), [mezBase + 6 * 36e5, mezBase + 18 * 36e5]);

  // a second call is a no-op (per-session fetch guard), even with new data
  await app.run('loadRepoArchive()');
  assert.equal(app.run(`loadArchive('BONN')`).length, 2);
});

// The running year's current.json now reaches up to TODAY, so its last day's
// synthetic 18:00 point would sit in the future — and a future point in the
// archive is what made loadData() ask the API for a start it cannot serve.
test('loadRepoArchive: the running day contributes no point past the clock', async () => {
  const app = loadApp({ now: NOON }); // 2026-01-15 12:00 UTC
  const year = new Date(NOON).getUTCFullYear();
  const days = 366;
  const min = Array(days).fill(null), max = Array(days).fill(null);
  for (let d = 0; d <= 14; d++) { min[d] = 100 + d; max[d] = 200 + d; } // Jan 1 … Jan 15 (today)
  app.run(`state.info = { uuid: 'today-uuid' }`);
  app.run(`getJson = async url => {
    if (url === 'archive/today-uuid/current.json') return { y: ${year}, min: ${JSON.stringify(min)}, max: ${JSON.stringify(max)} };
    throw new Error('404 ' + url);
  }`);
  await app.run('loadRepoArchive()');
  const arch = app.run(`loadArchive('BONN')`);
  const future = arch.filter(p => p[0] > NOON);
  assert.deepEqual(future, [], 'no archived point may be dated after the clock');
  // …and only that one point is dropped: today's 06:00 low is at 05:00 UTC, past.
  assert.equal(arch.length, 29, '15 days × 2 points, minus today\'s 18:00 maximum');
  assert.equal(arch[arch.length - 1][1], 114, 'the last point kept is today\'s daily low');
});

test('loadRepoArchive: merges the closed bundle + current.json in exactly 3 requests', async () => {
  const app = loadApp({ now: NOON });
  const year = new Date(NOON).getUTCFullYear();
  // closed.json: two past years, one archived day each; current.json: one day
  const oneDay = (idx, lo, hi, len) => {
    const min = Array(len).fill(null), max = Array(len).fill(null);
    min[idx] = lo; max[idx] = hi; return { min, max };
  };
  const closed = [
    { y: 2001, ...oneDay(0, 300, 340, 365) },
    { y: 2002, ...oneDay(0, 200, 260, 365) },
  ];
  const curY = year, cur = { y: curY, ...oneDay(0, 110, 190, 366) };
  app.run(`globalThis.__reqs = []`);
  app.run(`state.info = { uuid: 'bundle-uuid' }`);
  app.run(`getJson = async url => {
    globalThis.__reqs.push(url);
    if (url === 'archive/manifest.json') return { stations: { 'bundle-uuid': { n: 'BONN', w: 'RHEIN', from: 2001, to: ${curY} } } };
    if (url === 'archive/bundle-uuid/closed.json') return ${JSON.stringify(closed)};
    if (url === 'archive/bundle-uuid/current.json') return ${JSON.stringify(cur)};
    throw new Error('unexpected fetch ' + url);
  }`);
  await app.run('loadRepoArchive()');
  assert.equal(app.run('state.repoArchive'), 'available');
  const reqs = app.run('globalThis.__reqs');
  assert.deepEqual(reqs, ['archive/manifest.json', 'archive/bundle-uuid/closed.json', 'archive/bundle-uuid/current.json'],
    'exactly 3 archive requests: manifest, closed, current');
  const arch = app.run(`loadArchive('BONN')`);
  assert.equal(arch.length, 6, 'three archived days across bundle + current → two points each');
  assert.deepEqual(arch.map(p => p[1]), [300, 340, 200, 260, 110, 190]);
  delete globalThis.__reqs;
});

test('archiveSource: defaults to WSV, else the manifest source', () => {
  const app = loadApp({ now: NOON });
  assert.equal(app.run('archiveSource()'), 'WSV', 'no source → WSV');
  app.run(`state.archiveSource = 'Rijkswaterstaat'`);
  assert.equal(app.run('archiveSource()'), 'Rijkswaterstaat');
});

test('loadRepoArchive: an available entry carries its source through to state', async () => {
  const app = loadApp({ now: NOON });
  const year = new Date(NOON).getUTCFullYear();
  app.run(`state.info = { uuid: 'rws-uuid' }`);
  app.run(`getJson = async url => {
    if (url === 'archive/manifest.json') return { stations: { 'rws-uuid': { n: 'LOBITH', w: 'RHEIN', from: 1989, to: ${year}, source: 'Rijkswaterstaat' } } };
    if (url === 'archive/rws-uuid/closed.json') return [];
    if (url === 'archive/rws-uuid/current.json') return { y: ${year}, min: [100], max: [110] };
    throw new Error('unexpected fetch ' + url);
  }`);
  await app.run('loadRepoArchive()');
  assert.equal(app.run('state.repoArchive'), 'available');
  assert.equal(app.run('state.archiveSource'), 'Rijkswaterstaat', 'source flows from the manifest entry');
});

test('yearsViewModel: attributes the hosted archive to its manifest source', () => {
  for (const [source, label] of [[null, 'WSV'], ['Rijkswaterstaat', 'Rijkswaterstaat']]) {
    const app = loadApp({ now: NOON });
    const { vm, html } = app.run(`(() => {
      station = 'LOBITH';
      state.info = { uuid: 'u', water: { shortname: 'RHEIN' } };
      state.repoArchive = 'available';
      state.archiveSource = ${JSON.stringify(source)};
      state.archive = []; // too little history -> the "fetching the ..." line
      const vm = yearsViewModel();
      return { vm, html: renderYears(vm) };
    })()`);
    assert.equal(vm.thin, true);
    assert.ok(vm.reason.includes(`fetching the ${label} archive`), `${label} attribution shown`);
    assert.ok(html.includes(label), 'and it reaches the plate');
  }
});


// ---------- Rijkswaterstaat adapter (scripts/fetch-rws-archive.mjs) ----------

test('rws adapter: station registry is well-formed (10 unique gauges, kept raw)', async () => {
  const { STATIONS } = await import('../scripts/fetch-rws-archive.mjs');
  assert.equal(STATIONS.length, 10);
  assert.equal(new Set(STATIONS.map(s => s.uuid)).size, 10, 'unique uuids');
  assert.equal(new Set(STATIONS.map(s => s.code)).size, 10, 'unique RWS codes');
  for (const s of STATIONS) assert.equal(s.offsetCm, 0, `${s.name} kept raw (no datum shift)`);
  // TIEL is the one gauge whose RWS code changed mid-life; both codes are fetched
  const tiel = STATIONS.find(s => s.name === 'TIEL');
  assert.deepEqual(tiel.histCodes, ['tiel.sluis.waal'], 'TIEL keeps its retired historical code');
});

test('rws adapter: fetchYear parses observations, drops gap sentinels and nulls', async () => {
  const { fetchYear } = await import('../scripts/fetch-rws-archive.mjs');
  const fake = async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(body.Locatie.Code, 'lobith.bovenrijn.tolkamer');
    assert.equal(body.AquoPlusWaarnemingMetadata.AquoMetadata.Grootheid.Code, 'WATHTE');
    return { status: 200, json: async () => ({ Succesvol: true, WaarnemingenLijst: [{ MetingenLijst: [
      { Tijdstip: '2024-06-01T12:00:00+02:00', Meetwaarde: { Waarde_Numeriek: 705 } },
      { Tijdstip: '2024-06-01T12:10:00+02:00', Meetwaarde: { Waarde_Numeriek: 999999999 } }, // sentinel
      { Tijdstip: '2024-06-01T12:20:00+02:00', Meetwaarde: { Waarde_Numeriek: null } },       // gap
    ] }] }) };
  };
  const pts = await fetchYear('lobith.bovenrijn.tolkamer', 2024, fake);
  assert.deepEqual(pts, [{ timestamp: '2024-06-01T12:00:00+02:00', value: 705 }], 'only the real value survives');
  assert.deepEqual(await fetchYear('x', 2024, async () => ({ status: 204 })), [], '204 = no data');
  await assert.rejects(() => fetchYear('x', 2024,
    async () => ({ status: 200, json: async () => ({ Succesvol: false, Foutmelding: 'boom' }) })), /boom/);
});

test("rws adapter: fetchStation unions a gauge's multiple codes per day", async () => {
  const { fetchStation } = await import('../scripts/fetch-rws-archive.mjs');
  const byCode = {
    live: [{ Tijdstip: '2024-01-02T12:00:00+01:00', Meetwaarde: { Waarde_Numeriek: 300 } }],
    hist: [
      { Tijdstip: '2024-01-02T12:00:00+01:00', Meetwaarde: { Waarde_Numeriek: 500 } }, // same day → union
      { Tijdstip: '2024-01-03T12:00:00+01:00', Meetwaarde: { Waarde_Numeriek: 200 } }, // day the live code lacks
    ],
  };
  const fake = async (url, opts) => {
    const code = JSON.parse(opts.body).Locatie.Code;
    return { status: 200, json: async () => ({ Succesvol: true, WaarnemingenLijst: [{ MetingenLijst: byCode[code] || [] }] }) };
  };
  const waits = [];
  const { years } = await fetchStation({ code: 'live', histCodes: ['hist'], offsetCm: 0 }, 2024, 2024, fake, ms => waits.push(ms));
  assert.deepEqual(waits, [1200, 1200], 'throttle both codes');
  const y = years.get(2024);
  assert.equal(y.max[1], 500, 'Jan 2 unions both codes → higher value wins');
  assert.equal(y.min[1], 300, 'Jan 2 lower value across both codes');
  assert.equal(y.min[2], 200, 'Jan 3 comes from the historical code alone');
});

test('rws adapter: updateManifest upserts source, leaves WSV entries intact', async () => {
  const { updateManifest } = await import('../scripts/fetch-rws-archive.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const out = mkdtempSync(join(tmpdir(), 'pegel-rws-'));
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ generated: 'x', stations: {
    'wsv-1': { n: 'BONN', w: 'RHEIN', from: 2000, to: 2025 } } }));
  mkdirSync(join(out, 'rws-1'));
  writeFileSync(join(out, 'rws-1', 'closed.json'), JSON.stringify([{ y: 1989, min: [10], max: [20] }]));
  writeFileSync(join(out, 'rws-1', 'meta.json'), JSON.stringify({ name: 'LOBITH', source: 'Rijkswaterstaat' }));
  const m = updateManifest(out, [{ uuid: 'rws-1', name: 'LOBITH', water: 'RHEIN' }]);
  assert.deepEqual(m.stations['wsv-1'], { n: 'BONN', w: 'RHEIN', from: 2000, to: 2025 }, 'WSV entry untouched');
  assert.equal(m.stations['rws-1'].source, 'Rijkswaterstaat');
  assert.equal(m.stations['rws-1'].from, 1989);
  assert.equal(JSON.parse(readFileSync(join(out, 'manifest.json'))).stations['rws-1'].source, 'Rijkswaterstaat');
});

// ---------- the January year-freeze (script clock pinned via PEGEL_NOW) ----------

// PEGEL_NOW is read at module load, so each scenario runs in its own process
function runWithClock(nowIso, code) {
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, PEGEL_NOW: nowIso },
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
  }));
}

test('archive script: January --current run freezes the completed year', () => {
  const out = runWithClock('2027-01-03T04:23:00Z', `
    import { currentRunPlan, condense, writeStation } from './scripts/fetch-wsv-archive.mjs';
    import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const plan = currentRunPlan();
    const measurements = [
      { timestamp: '2026-12-30T10:00:00+01:00', value: 250 },
      { timestamp: '2026-12-31T23:45:00+01:00', value: 260 },
      { timestamp: '2027-01-01T00:15:00+01:00', value: 261 },
      { timestamp: '2027-01-02T12:00:00+01:00', value: 270 },
    ];
    const dir = mkdtempSync(join(tmpdir(), 'pegel-jan-'));
    // 2026 is what graduateCompletedYear claims after a successful freeze —
    // the plan itself no longer carries a fetchedThrough
    writeStation(dir, 'BONN', condense(measurements), plan.startYear, 2026);
    const files = readdirSync(dir).sort();
    const closed = JSON.parse(readFileSync(join(dir, 'closed.json')));
    const frozen = closed.find(yr => yr.y === 2026);
    const current = JSON.parse(readFileSync(join(dir, 'current.json')));
    console.log(JSON.stringify({ plan, files, bundleYears: closed.map(yr => yr.y),
      frozenLastMax: frozen.max[364], currentY: current.y, currentFirstMin: current.min[0],
      meta: JSON.parse(readFileSync(join(dir, 'meta.json'))) }));
  `);
  assert.equal(out.plan.startYear, 2026, 'January re-pulls the completed year');
  assert.deepEqual(out.files, ['closed.json', 'current.json', 'meta.json']);
  assert.deepEqual(out.bundleYears, [2026], 'completed year lands in the immutable bundle');
  assert.equal(out.frozenLastMax, 260, 'Dec 31 (MEZ) is the last slot of the frozen year');
  assert.equal(out.currentY, 2027, 'current.json restarts with the new year');
  assert.equal(out.currentFirstMin, 261);
  assert.equal(out.meta.fetchedThrough, 2026);
});

test('archive script: mid-year --current run touches only the running year', () => {
  const out = runWithClock('2026-07-16T12:00:00Z', `
    import { currentRunPlan } from './scripts/fetch-wsv-archive.mjs';
    console.log(JSON.stringify(currentRunPlan()));
  `);
  assert.equal(out.startYear, 2026);
});

test('archive script: a backfill folds every completed year into one closed.json bundle', async () => {
  const { writeStation, condense } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, readdirSync, readFileSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pegel-bundle-'));
  // three past years, out of chronological order in the source measurements
  const years = condense([
    { timestamp: '2011-06-01T12:00:00+01:00', value: 111 },
    { timestamp: '2010-06-01T12:00:00+01:00', value: 100 },
    { timestamp: '2012-06-01T12:00:00+01:00', value: 122 },
  ]);
  writeStation(dir, 'BONN', years, 2010, 2012);
  assert.deepEqual(readdirSync(dir).sort(), ['closed.json', 'meta.json'], 'no per-year files, no current.json');
  const bundle = JSON.parse(readFileSync(join(dir, 'closed.json')));
  assert.deepEqual(bundle.map(yr => yr.y), [2010, 2011, 2012], 'bundle sorted ascending');
  assert.ok(!existsSync(join(dir, 'current.json')));
});

test('archive script: monthly --current upserts into current.json, closed.json untouched', async () => {
  const { writeStation, condense } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const Y = new Date().getUTCFullYear(); // writeStation's running year (real clock)
  const dir = mkdtempSync(join(tmpdir(), 'pegel-cur-'));
  // an immutable closed bundle already on disk, plus a partial running year
  const closedBefore = JSON.stringify([{ y: 2000, min: [50], max: [60] }]);
  writeFileSync(join(dir, 'closed.json'), closedBefore);
  const seed = { min: Array(366).fill(null), max: Array(366).fill(null) };
  seed.min[0] = 80; seed.max[0] = 90; // Jan 1 already archived from an earlier run
  writeFileSync(join(dir, 'current.json'), JSON.stringify({ y: Y, ...seed }));
  // a fresh 30-day fetch condensed to one new day (day index 40 this year)
  const fresh = new Map([[Y, { min: Array(366).fill(null), max: Array(366).fill(null) }]]);
  fresh.get(Y).min[40] = 70; fresh.get(Y).max[40] = 130;
  writeStation(dir, 'BONN', fresh, Y, Y - 1);
  const cur = JSON.parse(readFileSync(join(dir, 'current.json')));
  assert.equal(cur.y, Y);
  assert.equal(cur.min[0], 80, 'earlier day preserved'); assert.equal(cur.max[0], 90);
  assert.equal(cur.min[40], 70, 'new day merged in'); assert.equal(cur.max[40], 130);
  assert.equal(readFileSync(join(dir, 'closed.json'), 'utf8'), closedBefore, 'closed.json byte-identical (not rewritten)');
});

test('archive script: the January freeze graduates a pre-accumulated current.json into the bundle', () => {
  const out = runWithClock('2027-01-03T04:23:00Z', `
    import { writeStation, condense } from './scripts/fetch-wsv-archive.mjs';
    import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const dir = mkdtempSync(join(tmpdir(), 'pegel-freeze-'));
    // current.json holds 2026, accumulated month by month all year (summer day set)
    const acc = { y: 2026, min: Array(365).fill(null), max: Array(365).fill(null) };
    acc.min[180] = 42; acc.max[180] = 88; // a July value only this file has
    writeFileSync(join(dir, 'current.json'), JSON.stringify(acc));
    // the Jan-3 REST fetch spans late Dec 2026 into early Jan 2027
    const fresh = condense([
      { timestamp: '2026-12-31T23:45:00+01:00', value: 260 },
      { timestamp: '2027-01-01T00:15:00+01:00', value: 261 },
    ]);
    writeStation(dir, 'BONN', fresh, 2026, 2026);
    const closed = JSON.parse(readFileSync(join(dir, 'closed.json')));
    const frozen = closed.find(yr => yr.y === 2026);
    const current = JSON.parse(readFileSync(join(dir, 'current.json')));
    console.log(JSON.stringify({ files: readdirSync(dir).sort(), bundleYears: closed.map(yr => yr.y),
      frozenJuly: frozen.max[180], frozenDec31: frozen.max[364], currentY: current.y, currentJan1: current.min[0] }));
  `);
  assert.deepEqual(out.files, ['closed.json', 'current.json', 'meta.json']);
  assert.deepEqual(out.bundleYears, [2026], 'the completed year graduated into the bundle');
  assert.equal(out.frozenJuly, 88, 'the accumulated July value survived the graduation');
  assert.equal(out.frozenDec31, 260, 'the fresh December day merged into the frozen year');
  assert.equal(out.currentY, 2027, 'current.json restarts at the new running year');
  assert.equal(out.currentJan1, 261);
});

test('client in January: a not-yet-frozen current.json still maps to its own year', async () => {
  // Jan 5, 2027: the CI freeze has not run yet, current.json still carries 2026
  const app = loadApp({ now: Date.UTC(2027, 0, 5, 12) });
  const min = Array(365).fill(null), max = Array(365).fill(null);
  min[363] = 250; max[363] = 260; // Dec 30, 2026
  app.run(`state.info = { uuid: 'jan-uuid' }`);
  app.run(`getJson = async url => {
    if (url === 'archive/jan-uuid/current.json') return { y: 2026, min: ${JSON.stringify(min)}, max: ${JSON.stringify(max)} };
    throw new Error('404 ' + url);
  }`);
  await app.run('loadRepoArchive()');
  const arch = app.run(`loadArchive('BONN')`);
  assert.equal(arch.length, 2);
  const dec30 = Date.UTC(2026, 0, 1) - 36e5 + 363 * 864e5;
  assert.deepEqual(arch.map(p => p[0]), [dec30 + 6 * 36e5, dec30 + 18 * 36e5],
    'points land on Dec 30, 2026 — the file year wins, not the wall clock');
});

test('historyViewModel: the time axis is labelled from real timestamps', () => {
  const app = loadApp({ now: NOON });
  // two years of daily points ending at NOON — multi-year span → YYYY-MM ticks
  const days = 730;
  const pts = Array.from({ length: days }, (_, i) => [NOON - (days - 1 - i) * 864e5, 100 + (i % 40)]);
  app.run(`state.archive = ${JSON.stringify(pts)}`);
  app.run(`historyKey = 'all'`);
  const h = app.run('historyViewModel()');
  assert.equal(h.empty, false);
  assert.ok(h.ticks.slice(0, -1).every(t => /^\d{4}-\d{2}$/.test(t.text)), `YYYY-MM ticks: ${h.ticks.map(t => t.text)}`);
  assert.equal(h.ticks[0].text, '2024-01', 'the first tick sits at the two-years-ago start (NOON is 2026-01-15)');
  assert.equal(h.ticks.at(-1).text, '2026-01-15', 'the last tick writes its day out — it is the window end, not a month boundary');
  assert.ok(h.ticks.every(t => t.frac >= 0 && t.frac <= 1), 'ticks are positioned as fractions, not columns');
  assert.ok(h.ticks[0].frac < h.ticks.at(-1).frac, 'and run left to right');
  // The assurance the whole change exists for: frac IS elapsed time. Every tick
  // must sit where its own instant sits in the window, whatever the reading
  // density happens to be on either side of it.
  const span = h.to - h.from;
  h.ticks.forEach((t, i) => {
    const cut = i === h.ticks.length - 1 ? 10 : 7;
    const at = new Date(h.from + t.frac * span).toISOString().slice(0, cut);
    assert.equal(t.text, at, `the tick at ${(t.frac * 100).toFixed(0)}% of the window is labelled with that instant`);
  });
});

// Six ticks sit on six equal SHARES of the window, not on year boundaries — so
// at 5Y the last one read "2026" while it actually stood on 2026-09-03, and the
// chart looked as if the record stopped in January. A year label that is not a
// year boundary has to say which day it means.
test('historyViewModel: the axis writes out the day it ends on', () => {
  const app = loadApp({ now: NOON });
  const day = new Date(NOON).toISOString().slice(0, 10);
  const seed = days => {
    const pts = [];
    for (let d = 0; d < days; d++) {
      const ts = NOON - (days - 1 - d) * 864e5;
      pts.push([ts - 6 * 36e5, 200 - (d % 7)], [ts, 260 + (d % 7)]);
    }
    return pts;
  };
  for (const [key, days] of [['1y', 365], ['5y', 1825], ['10y', 3650], ['all', 3650]]) {
    app.run(`state.archive = ${JSON.stringify(seed(days))}`);
    app.run(`historyKey = ${JSON.stringify(key)}`);
    const h = app.run('historyViewModel()');
    assert.match(h.ticks.at(-1).text, /^\d{4}-\d{2}-\d{2}$/, `${key}: the end tick carries a full date`);
    assert.equal(h.ticks.at(-1).text, new Date(h.to).toISOString().slice(0, 10),
      `${key}: and it is the day the window actually ends on`);
    assert.equal(h.ticks.at(-1).text, day, `${key}: which is today`);
    assert.equal(h.ticks.length, 6, `${key}: the end tick is never deduped away`);
  }
  // Below the day-coarse threshold nothing changes: the labels already name days.
  app.run(`state.archive = ${JSON.stringify(seed(30))}`);
  app.run(`historyKey = '30d'`);
  assert.match(app.run('historyViewModel()').ticks.at(-1).text, /^\d{2}-\d{2}$/, '30D keeps MM-DD');
  app.run(`historyKey = '24h'`);
  assert.match(app.run('historyViewModel()').ticks.at(-1).text, /^\d{2}:\d{2}$/, '24H keeps HH:MM');
});

// t1 is the last point there IS, never the clock, so an archive that stopped
// months ago is stretched across the full width and looks complete. The only
// warning measured the START (coveredDays from arch[0]), so a window missing its
// whole right end still reported a reassuring "unvalidated raw data". A plate
// that cannot name that does not ship.
test('historyViewModel: a record that stops short of the clock says so', () => {
  const app = loadApp({ now: NOON });
  // 400 days, two points a day — cadence 12 h, so windowGapLimit lands at 48 h
  const seed = endTs => {
    const pts = [];
    for (let d = 399; d >= 0; d--) {
      pts.push([endTs - d * 864e5 - 12 * 36e5, 200], [endTs - d * 864e5, 260]);
    }
    return pts;
  };
  const runWith = endTs => {
    app.run(`state.archive = ${JSON.stringify(seed(endTs))}`);
    app.run(`historyKey = 'all'`);
    const h = app.run('historyViewModel()');
    return { h, html: app.run('renderHistory(historyViewModel())') };
  };

  const stopped = NOON - 90 * 864e5;
  const { h, html } = runWith(stopped);
  const day = new Date(stopped).toISOString().slice(0, 10);
  assert.ok(h.stale, 'a record 90 days behind the clock is named');
  assert.ok(h.stale.text.includes(day), `the note carries the last reading's date: ${h.stale.text}`);
  // anchored to its own <dd>, not to the class: the "unvalidated raw data" note
  // is a warning too, and a bare class match would pass on that one instead
  assert.ok(html.includes(`<dd class="warn">${h.stale.text}</dd>`),
    'and it reaches the key as its own warning entry, date and all');
  assert.ok(html.includes('unvalidated raw data'), 'beside the start-of-window note, not instead of it');

  // The threshold is the readings' own cadence, not a fixed number of hours: at
  // 12 h spacing a one-day silence is still inside the gauge's normal rhythm.
  assert.equal(runWith(NOON - 864e5).h.stale, null, 'one day at a 12-hourly cadence is not a stale record');
  const fresh = runWith(NOON);
  assert.equal(fresh.h.stale, null, 'a current record carries no note at all');
  assert.ok(!fresh.html.includes('no reading after'), 'and nothing about a stale edge in the key');
});

// The start-of-window note had no test at all, which is how a caveat could go
// dead site-wide unnoticed. All three branches, anchored to the rendered <dd>.
test('historyViewModel: the start-of-window note names the right reason', () => {
  const app = loadApp({ now: NOON });
  // 56 days at two points a day — Neuwied Stadt's real depth against a 10Y ask
  const pts = [];
  for (let d = 55; d >= 0; d--) pts.push([NOON - d * 864e5 - 12 * 36e5, 20], [NOON - d * 864e5, 60]);
  const run = repoArchive => {
    app.run(`state.archive = ${JSON.stringify(pts)}`);
    app.run(`state.repoArchive = ${JSON.stringify(repoArchive)}`);
    app.run(`historyKey = '10y'`);
    const h = app.run('historyViewModel()');
    return { h, html: app.run('renderHistory(historyViewModel())') };
  };

  const restOnly = run('rest-only');
  assert.equal(restOnly.h.note.kind, 'rest-only');
  assert.ok(restOnly.h.note.text.includes('keeps no multi-year archive'),
    `the reason is named, not the symptom: ${restOnly.h.note.text}`);
  const first = new Date(pts[0][0]).toISOString().slice(0, 10);
  assert.ok(restOnly.h.note.text.includes(first),
    `and the record's own first day: ${restOnly.h.note.text}`);
  assert.ok(!restOnly.h.note.text.includes('import the WSV archive'),
    'never an import that cannot deliver — that was the whole bug');
  assert.ok(restOnly.html.includes(`<dd class="warn">${restOnly.h.note.text}</dd>`),
    'and it reaches the key as its own warning entry');

  // a gauge whose archive is merely still filling gets the opposite advice
  const short = run('available');
  assert.equal(short.h.note.kind, 'short');
  assert.ok(short.html.includes('import the WSV archive below'));

  // nothing on disk at all: no date to name, because there is no record
  const none = run('none');
  assert.equal(none.h.note.kind, 'none');
  assert.ok(none.html.includes('keeps no multi-year archive'));
  assert.ok(!none.h.note.text.includes(first), 'and no start date it cannot honestly claim');
});

// The archive changes cadence inside a window — 15-minutely for 16 days, hourly
// to a year, 6-hourly beyond — and by index that dense stretch claimed as many
// columns as a sparse one, so the same days were drawn at different slopes
// depending on which window you opened them in.
test('historyViewModel: the same days keep their slope in a wider window', () => {
  const app = loadApp({ now: NOON });
  // 40 days: the last 8 sampled 16× as often as the first 32, one straight
  // ramp of 4 cm a day throughout, so every honest drawing of it is a straight
  // line no matter where the readings bunch up
  const pts = app.run(`(() => {
    const pts = [];
    const level = ts => 100 + (ts - (${NOON} - 40 * 864e5)) / 864e5 * 4;
    for (let d = 0; d < 32; d++) {
      const ts = ${NOON} - (40 - d) * 864e5;
      pts.push([ts, level(ts)]);
    }
    for (let q = 0; q < 8 * 16; q++) {
      const ts = ${NOON} - 8 * 864e5 + q * (864e5 / 16);
      pts.push([ts, level(ts)]);
    }
    state.archive = pts;
    return pts.length;
  })()`);
  assert.equal(pts, 32 + 128, 'the fixture really is lopsided: 128 readings in the last fifth');

  const at = key => app.run(`(() => { historyKey = '${key}'; const h = historyViewModel();
    return { lo: h.series.lo, from: h.from, to: h.to, gaps: h.gaps }; })()`);
  const all = at('all');
  assert.equal(all.gaps, 0, 'daily readings are never an outage');

  // a straight ramp drawn on a time axis has a constant rise per column
  const cols = all.lo.filter(v => v != null);
  const steps = cols.slice(1).map((v, i) => v - cols[i]);
  const lo = Math.min(...steps), hi = Math.max(...steps);
  assert.ok(hi - lo < 0.5,
    `a constant ramp rises by a constant amount per column, got ${lo.toFixed(2)}..${hi.toFixed(2)}`);

  // and the 7-day window through the dense end has the same real slope
  const week = at('7d');
  const wCols = week.lo.filter(v => v != null);
  const allPerDay = (cols.at(-1) - cols[0]) / ((all.to - all.from) / 864e5);
  const weekPerDay = (wCols.at(-1) - wCols[0]) / ((week.to - week.from) / 864e5);
  assert.ok(Math.abs(allPerDay - 4) < 0.3, `the 40-day window reads ~4 cm/day, got ${allPerDay.toFixed(2)}`);
  assert.ok(Math.abs(weekPerDay - 4) < 0.3, `and so does the 7-day one, got ${weekPerDay.toFixed(2)}`);
});

test('history presets: 1Y/5Y exist, API backfill stays within its 30-day reach', () => {
  const app = loadApp();
  const presets = app.run('HISTORY_PRESETS');
  assert.deepEqual(presets.map(p => p.k), ['24h', '3d', '7d', '15d', '30d', '1y', '5y', '10y', '20y', 'all']);
  assert.equal(presets.find(p => p.k === '1y').d, 365);
  assert.equal(presets.find(p => p.k === '10y').d, 3650);
  assert.equal(presets.find(p => p.k === '20y').d, 7300);
  assert.equal(app.run('API_MAX_DAYS'), 30);
});

test('boot: ?river= wins over ?station=, plain boot is station mode', () => {
  const river = loadApp({ search: '?river=RHEIN&station=BONN' });
  assert.equal(river.run('mode'), 'river');
  assert.equal(river.run('state.river'), 'RHEIN');
  const station = loadApp({ search: '?station=MARBURG' });
  assert.equal(station.run('mode'), 'station');
  assert.equal(station.run('station'), 'MARBURG');
});

test('first-visit ASCII ?station= link self-corrects once the station list arrives', async () => {
  const app = loadApp({ search: '?station=KOELN' });
  assert.equal(app.run('station'), 'KOELN');
  app.run('state.error = \'station "KOELN" failed: 404 /stations/KOELN.json\'');
  app.run(`fetch = url => url.includes('stations.json')
    ? Promise.resolve({ ok: true, json: () => Promise.resolve([{ shortname: 'KÖLN', water: { shortname: 'RHEIN' }, km: 688 }]) })
    : Promise.reject(new Error('offline (test stub)'))`);
  app.run(`history.pushState = () => { globalThis.__pushed = true; };
    history.replaceState = () => { globalThis.__replaced = true; }`);
  await app.run('loadStationList()');
  assert.equal(app.run('station'), 'KÖLN', 'error screen self-corrected to the canonical station');
  assert.equal(globalThis.__replaced, true, 'canonical URL replaces the broken one');
  assert.equal(globalThis.__pushed, undefined, 'Back must not land on the 404 URL again');
  delete globalThis.__replaced; delete globalThis.__pushed;
});

// a returning visitor's cached station names, so boot resolves without the network
const WARM_STATIONS = {
  'pegel.stations': JSON.stringify({
    v: 2,
    t: Date.now(),
    list: [
      { n: 'MAGDEBURG-BUCKAU', w: 'ELBE', km: 318 },
      { n: 'MAGDEBURG-STROMBRÜCKE', w: 'ELBE', km: 326.6 },
      { n: 'KÖLN', w: 'RHEIN', km: 688 },
      { n: 'BONN', w: 'RHEIN', km: 654.8 },
    ],
  }),
};

test('deep link: an ambiguous ?station= opens the did-you-mean list, not a 404', () => {
  const app = loadApp({ search: '?station=MAGDEBURG', storage: WARM_STATIONS });
  const sg = app.run('state.suggest');
  assert.ok(sg, 'the shared link takes the same resolution path the prompt takes');
  assert.equal(sg.q, 'MAGDEBURG');
  assert.deepEqual(sg.matches.map(m => m.name), ['MAGDEBURG-BUCKAU', 'MAGDEBURG-STROMBRÜCKE']);
  assert.equal(app.run('station'), 'MAGDEBURG', 'no gauge is picked on the reader’s behalf');
});

test('deep link: only an ambiguous name gets the list — unknown, unique and folded stay as they were', () => {
  const nope = loadApp({ search: '?station=XXXXNOPE', storage: WARM_STATIONS });
  assert.equal(nope.run('state.suggest'), null, 'nothing resembles it — the error plate is the honest answer');
  assert.equal(nope.run('station'), 'XXXXNOPE');

  const one = loadApp({ search: '?station=BUCKAU', storage: WARM_STATIONS });
  assert.equal(one.run('state.suggest'), null);
  assert.equal(one.run('station'), 'MAGDEBURG-BUCKAU', 'a single substring match is adopted outright');

  const ascii = loadApp({ search: '?station=KOELN', storage: WARM_STATIONS });
  assert.equal(ascii.run('state.suggest'), null);
  assert.equal(ascii.run('station'), 'KÖLN', 'the exact fold still wins before any search');

  const river = loadApp({ search: '?river=RHEIN&station=MAGDEBURG', storage: WARM_STATIONS });
  assert.equal(river.run('state.suggest'), null, 'river mode owns the plate — no suggest screen over it');
});

test('recent chips: only a gauge that actually answered is remembered', async () => {
  const dead = loadApp({ search: '?station=MAGDEBURG', storage: WARM_STATIONS });
  assert.equal(dead.localStorage['pegel.recent'], undefined, 'a deep link that never loaded leaves no chip');
  dead.run(`switchStation('XXXXNOPE')`);
  assert.equal(dead.localStorage['pegel.recent'], undefined, 'nor does switching to a name that fails');

  const app = loadApp({ search: '?station=BONN', storage: WARM_STATIONS });
  app.run(`fetch = url => {
    const body =
      url.includes('/stations/BONN.json') ? { shortname: 'BONN', water: { shortname: 'RHEIN' }, km: 654.8, timeseries: [{ shortname: 'W' }] } :
      url.includes('/stations/BONN/W.json') ? { currentMeasurement: { timestamp: new Date().toISOString(), value: 250 } } :
      url.includes('measurements.json') ? [] : null;
    return body === null
      ? Promise.reject(new Error('offline (test stub)'))
      : Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
  }`);
  await app.run('loadData()');
  assert.ok(app.localStorage['pegel.recent'], 'a reading arrived — now it earns its chip');
  assert.deepEqual(JSON.parse(app.localStorage['pegel.recent']), ['BONN']);
});

// The freshness test that picks the delta window had no lower bound: a future
// lastTs makes (now - lastTs) negative, negative is always < 29 days, so the
// point counted as "fresh" and became the start — and the API answers 400
// ("Start datetime … not before end datetime …"), swallowed by .catch(() => []).
test('loadData: the delta window never starts in the future', async () => {
  const seeStart = async pt => {
    const app = loadApp({ search: '?station=BONN', now: NOON, storage: WARM_STATIONS });
    app.run(`mergeIntoArchive('BONN', [{ timestamp: ${JSON.stringify(new Date(pt).toISOString())}, value: 250 }])`);
    app.run(`globalThis.__urls = []`);
    app.run(`fetch = url => {
      globalThis.__urls.push(url);
      const body =
        url.includes('/stations/BONN.json') ? { shortname: 'BONN', water: { shortname: 'RHEIN' }, km: 654.8, timeseries: [{ shortname: 'W' }] } :
        url.includes('/stations/BONN/W.json') ? { currentMeasurement: { timestamp: new Date().toISOString(), value: 250 } } :
        url.includes('measurements.json') ? [] : null;
      return body === null
        ? Promise.reject(new Error('offline (test stub)'))
        : Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    }`);
    await app.run('loadData()');
    const urls = app.run('globalThis.__urls');
    delete globalThis.__urls;
    const m = urls.find(u => u.includes('measurements.json'));
    return decodeURIComponent(m.slice(m.indexOf('start=') + 6));
  };
  assert.equal(await seeStart(NOON + 5 * 36e5), 'P30D',
    'a point dated after the clock is not a valid delta anchor — seed the full window instead');
  assert.equal(await seeStart(NOON - 2 * 864e5), new Date(NOON - 2 * 864e5 + 1000).toISOString(),
    'a recent point still yields its delta — the guard must not disable the delta path');
});

// ---------- report issue ----------

test('buildReportBody: covers everything the renderer branches on', () => {
  const now = Date.UTC(2026, 0, 15, 12);
  const app = loadApp({ now, search: '?station=BONN' });
  app.run(`state.info = { water: { shortname: 'RHEIN' }, km: 654.8 }`);
  app.run(`state.gauge = { currentMeasurement: { value: 250, timestamp: ${now}, stateMnwMhw: 'normal' } }`);
  app.run('state.wt = 12.3');
  app.run('state.q = 500');
  app.run('state.neighbors = [1, 2, 3]');
  app.run('state.flowLowKm = true');
  app.run(`state.archive = [[${now} - 2 * 3600000, 230], [${now}, 250]]`);
  app.run('state.repoArchive = "available"');
  app.run(`historyKey = '7d'`);

  const body = app.run(`buildReportBody(${JSON.stringify('the river should be blue, not on fire')})`);

  assert.match(body, /station: BONN/);
  assert.match(body, /mode: station/);
  assert.match(body, /water: RHEIN/);
  assert.match(body, /river km: 654\.8/);
  assert.match(body, /history range: 7d/);
  assert.match(body, /points in local archive: 2/);
  assert.match(body, /hosted archive: available \(source: WSV\)/);
  assert.match(body, /plate: \d+px (narrow|wide)/);
  assert.match(body, /flowLowKm: true/);
  assert.match(body, /neighbors: 3/);
  assert.match(body, /W: 250 cm/);
  assert.match(body, /WT: 12\.3 °C/);
  assert.match(body, /Q: 500 m³\/s/);
  assert.match(body, /trend: 10\.0 cm\/h/);
  assert.match(body, /state: normal/);
  assert.match(body, /app commit: dev/, 'unreplaced __COMMIT__ placeholder falls back to dev');
  assert.match(body, /the river should be blue, not on fire/);
});

test('buildReportBody: state.error reports honestly', () => {
  const app = loadApp({ search: '?station=BONN' });
  app.run('state.error = \'station "BONN" failed: 500 /stations/BONN/W/measurements.json\'');

  const body = app.run(`buildReportBody('')`);

  assert.match(body, /error: station "BONN" failed: 500/);
  assert.match(body, /W: n\/a/);
  assert.match(body, /trend: n\/a/);
  assert.match(body, /_\(no note provided\)_/);
});

test('the report quotes only the parameters the page reads', () => {
  // A bookmark can carry anything — a retired feature's param, a tracking tag, a
  // private address. The report goes into a public issue, so it quotes only what
  // the page itself reads, in the form it was written (a bare ?rising stays bare).
  const search = '?station=BONN&rising&d7&adsb=10.0.0.5:8080&utm_source=x&view=years';
  const app = loadApp({ search });
  const body = app.run(`buildReportBody('')`);
  const url = body.match(/- URL: ([^\n]*)/)[1];
  assert.match(url, /\?station=BONN&rising&d7&view=years$/, `every read param survives: ${url}`);
  assert.ok(!/adsb|utm_|10\.0\.0/.test(body), 'nothing the page does not read reaches the report');

  // read the way the page reads it: a flag goes out bare, a value only once, a
  // percent-encoded key is still the key the page decodes
  const quoted = s => { app.run(`location.search = ${JSON.stringify(s)}`); return app.run('reportSearch()'); };
  assert.equal(quoted('?rising=10.0.0.5&d7=x'), '?rising&d7', 'a flag carries no value into the report');
  assert.equal(quoted('?station=BONN&station=10.0.0.5'), '?station=BONN', 'only the copy .get() reads');
  assert.equal(quoted('?st%61tion=KOELN'), '?station=KOELN', 'the key as the page decodes it');
  assert.equal(quoted(''), '');

  // drift guard: a param the page starts reading must join the list, or the
  // report silently stops quoting it — and a flag is one the page only .has()es
  const src = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
  const legendSets = new Set(['mean', 'record', 'above', 'below']);   // .has() on mark sets, not on the URL
  const reads = how => new Set([...src.matchAll(new RegExp(`\\.${how}\\('([a-z0-9]+)'\\)`, 'g'))].map(m => m[1]).filter(k => !legendSets.has(k)));
  const got = reads('get'), had = reads('has');
  assert.deepEqual([...new Set([...got, ...had])].sort(), [...app.run('REPORT_PARAMS')].sort());
  assert.deepEqual([...had].filter(k => !got.has(k)).sort(), [...app.run('REPORT_FLAGS')].sort());
});

test('buildReportUrl: trims an oversized note to stay under the GitHub URL limit', () => {
  const app = loadApp({ search: '?station=BONN' });
  app.run(`state.info = { water: { shortname: 'RHEIN' }, km: 654.8 }`);
  const hugeNote = 'x'.repeat(20000);

  const url = app.run(`buildReportUrl(${JSON.stringify(hugeNote)})`);

  assert.ok(url.length <= 8000, `expected url <= 8000 chars, got ${url.length}`);
  assert.ok(url.startsWith('https://github.com/bmmmm/pegel-visual/issues/new?'));
  const body = decodeURIComponent(new URL(url).searchParams.get('body'));
  assert.match(body, /station: BONN/, 'required context section survives trimming');
  assert.match(body, /water: RHEIN/, 'required context section survives trimming');
  assert.match(body, /\[trimmed\]/, 'a dropped section leaves a visible marker, not a silent cut');
  assert.ok(!body.includes(hugeNote), 'the oversized value is dropped whole, never truncated mid-value');
});

test('buildReportUrl: small reports pass through untrimmed', () => {
  const app = loadApp({ search: '?station=BONN' });
  const url = app.run(`buildReportUrl('short note')`);
  assert.ok(url.length <= 8000);
  const body = decodeURIComponent(new URL(url).searchParams.get('body'));
  assert.match(body, /short note/);
  assert.ok(!body.includes('[trimmed]'), 'nothing needed trimming at this size');
});

test('pages stamp: only the APP_COMMIT const line carries the __COMMIT__ literal', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const lines = html.split('\n').filter(l => l.includes('__COMMIT__'));
  assert.equal(lines.length, 1, 'the pages sed stamps every matching line — a second literal turns the dev guard always-true');
  assert.match(lines[0], /const APP_COMMIT = '__COMMIT__'/);
});

test('archive script: January freeze prefers ZIP days, REST fills only ZIP gaps', async () => {
  const { freezeFromZip } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pegel-freeze-'));
  const n = 365; // 2026
  const cur = { y: 2026, min: Array(n).fill(null), max: Array(n).fill(null) };
  cur.min[10] = 80; cur.max[10] = 300; // monthly snapshot caught a since-corrected spike
  cur.min[20] = 120; cur.max[20] = 130; // day the ZIP archive is missing
  writeFileSync(join(dir, 'current.json'), JSON.stringify(cur));
  const zy = { min: Array(n).fill(null), max: Array(n).fill(null) };
  zy.min[10] = 81; zy.max[10] = 95; // the archive's corrected day
  const frozen = await freezeFromZip(dir, 'uuid-x', 2026, async () => ({ years: new Map([[2026, zy]]) }));
  assert.equal(frozen, true);
  const out = JSON.parse(readFileSync(join(dir, 'current.json')));
  assert.equal(out.max[10], 95, 'ZIP day wins — the REST outlier does not survive into the bundle');
  assert.equal(out.min[10], 81);
  assert.equal(out.min[20], 120, 'REST fills only ZIP-null days');
  assert.equal(out.max[20], 130);
});

test('archive script: ZIP freeze skips without fetching and fails loudly without clobbering', async () => {
  const { freezeFromZip } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  // no current.json -> nothing to freeze, the ZIP endpoint must not even be hit
  const empty = mkdtempSync(join(tmpdir(), 'pegel-freeze-skip-'));
  assert.equal(await freezeFromZip(empty, 'u', 2026, async () => { throw new Error('must not fetch'); }), false);
  // ZIP path down -> throws (caller falls back), REST accumulation left untouched
  const dir = mkdtempSync(join(tmpdir(), 'pegel-freeze-fail-'));
  const cur = { y: 2026, min: [100], max: [110] };
  writeFileSync(join(dir, 'current.json'), JSON.stringify(cur));
  await assert.rejects(
    () => freezeFromZip(dir, 'u', 2026, async () => { throw new Error('prepare failed (503)'); }),
    /prepare failed/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'current.json'))), cur, 'accumulation preserved for the fallback graduation');
  // ZIP reachable but empty for the year -> false, accumulation graduates as-is
  assert.equal(await freezeFromZip(dir, 'u', 2026, async () => ({ years: new Map() })), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'current.json'))), cur);
});

test("archive script: a --current run leaves meta.fetchedFrom untouched (regression: collided with the gap sweep's resumability check)", async () => {
  const { writeStation, condense } = await import('../scripts/fetch-wsv-archive.mjs');
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const Y = new Date().getUTCFullYear();
  const fresh = condense([{ timestamp: `${Y}-03-01T12:00:00+01:00`, value: 100 }]);
  // a station whose backfill finished long ago but predates the fetchedFrom field
  // (exactly the state every seeded/migrated station is in on disk today)
  const dir = mkdtempSync(join(tmpdir(), 'pegel-cur-meta-'));
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ name: 'BONN', fetchedThrough: Y - 1 }));
  writeStation(dir, 'BONN', fresh, null, 0); // the CURRENT_ONLY call shape: no backfill claim, no fetchedThrough claim
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json')));
  assert.equal(meta.fetchedFrom, undefined, 'a --current run has no backfill-start claim to make');
  assert.equal(meta.fetchedThrough, Y - 1, 'unaffected');
  // a station whose backfill DID record fetchedFrom must keep it across --current runs too
  const dir2 = mkdtempSync(join(tmpdir(), 'pegel-cur-meta-2-'));
  writeFileSync(join(dir2, 'meta.json'), JSON.stringify({ name: 'BONN', fetchedFrom: 2000, fetchedThrough: Y - 1 }));
  writeStation(dir2, 'BONN', fresh, null, 0);
  const meta2 = JSON.parse(readFileSync(join(dir2, 'meta.json')));
  assert.equal(meta2.fetchedFrom, 2000, 'an existing backfill-start year survives a --current run');
});

// ---------- years view (multi-year statistics) ----------

// mid-July noon: the current year has ~half a year of data in the fixtures below
const JULY = Date.UTC(2026, 6, 15, 12);

// three years of daily points, two per day like the hosted archive: a seasonal
// sine (high winter, low summer) plus per-year offsets injected by `tweak`
const seedArchive = (app, tweak = '0') => app.run(`(() => {
  const pts = [];
  for (let y = 2024; y <= 2026; y++) {
    const end = y === 2026 ? Date.UTC(2026, 6, 15) : Date.UTC(y + 1, 0, 1);
    for (let ts = Date.UTC(y, 0, 1); ts < end; ts += 864e5) {
      const doy = Math.floor((ts - Date.UTC(y, 0, 1)) / 864e5);
      const m = new Date(ts).getUTCMonth();
      const v = 200 + Math.round(100 * Math.cos(2 * Math.PI * doy / 365)) + (${tweak});
      pts.push([ts + 6 * 36e5, v - 5], [ts + 18 * 36e5, v + 5]);
    }
  }
  state.archive = pts;
  histCache = null;
  return pts.length;
})()`);

test('dailyMeans: groups points into per-UTC-day means, in order', () => {
  const app = loadApp();
  const d0 = Date.UTC(2026, 0, 1);
  const out = app.run(`dailyMeans([[${d0} + 6 * 36e5, 100], [${d0} + 18 * 36e5, 200], [${d0} + 864e5, 300]])`);
  assert.equal(out.length, 2);
  assert.equal(out[0].v, 150, 'two same-day points average');
  assert.equal(out[1].v, 300);
  assert.equal(out[1].d, out[0].d + 1);
});

test('buildHistStats: climatology comes from past years only, leap days index cleanly', () => {
  const app = loadApp({ now: JULY });
  seedArchive(app);
  const st = app.run(`(() => { const s = histStats(); return {
    years: s.years, curYear: s.curYear, climYears: s.climYears,
    jan: s.clim[0], dec31: s.byYear.get(2024)[365], nov: s.byYear.get(2026).slice(304, 366).filter(v => v != null).length,
  }; })()`);
  assert.deepEqual(st.years, [2024, 2025, 2026]);
  assert.equal(st.curYear, 2026);
  assert.equal(st.climYears, 2, '2026 is judged, not part of the baseline');
  assert.ok(st.jan.mean > 280, 'january climatology sits near the winter crest');
  assert.equal(st.dec31, 200 + Math.round(100 * Math.cos(2 * Math.PI * 365 / 365)), '2024 is a leap year: Dec 31 lands on day-of-year 365');
  assert.equal(st.nov, 0, 'the current year has no data after mid-July');
});

test('heatBinAbs / heatBinAnom: lightness bins, direction as its own channel', () => {
  const app = loadApp();
  // the ramp stays a LIGHTNESS ramp (one hue, dark = more), which is safe by
  // construction; the CSS turns the bin into a colour-mix step
  assert.equal(app.run(`heatBinAbs(0, 0, 100)`), 0);
  assert.equal(app.run(`heatBinAbs(99, 0, 100)`), 3);
  assert.equal(app.run(`heatBinAbs(-50, 0, 100)`), 0, 'below-range clamps');
  assert.equal(app.run(`heatBinAbs(500, 0, 100)`), 3, 'above-range clamps');
  // anomaly keeps magnitude in the bin and puts direction in its OWN field, so
  // the renderer can hatch it rather than relying on hue
  assert.deepEqual(app.run(`heatBinAnom(0.1)`), { bin: -1, dir: 0 }, 'near-normal is the neutral midpoint');
  assert.deepEqual(app.run(`heatBinAnom(3)`), { bin: 3, dir: 1 }, 'very wet: densest bin, wet direction');
  assert.deepEqual(app.run(`heatBinAnom(-3)`), { bin: 3, dir: -1 }, 'very dry: densest bin, dry direction');
  assert.equal(app.run(`heatBinAnom(1).bin`), 1);
  assert.equal(app.run(`heatBinAnom(1).dir`), 1);
});


test('renderYears: heatmap, monthly range and the year overlay all render', () => {
  const app = loadApp({ now: JULY });
  seedArchive(app);
  const { vm, html } = app.run(`(() => {
    const vm = yearsViewModel();
    return { vm, html: renderYears(vm) };
  })()`);
  assert.equal(vm.thin, false);
  for (const y of [2024, 2025, 2026]) {
    assert.ok(vm.rows.some(r => r.y === y), `year row ${y}`);
    assert.ok(html.includes(`>${y}<`), `${y} is printed`);
  }
  // a real table: rows and columns are announced, cells carry their own label
  assert.ok(html.includes('<table class="heat">'), 'the heatmap is a real table');
  assert.ok(html.includes('<th scope="row">') && html.includes('<th scope="col">'), 'with real headers');
  assert.ok(html.includes('aria-label="July 2026'), 'and every cell says what it is');
  assert.ok(html.includes('data-nav="cmd:hy:2024"'), 'year rows stay pickable');
  assert.ok(html.includes('data-nav="cmd:hm:2026:6"'), 'month cells too');
  assert.ok(html.includes('data-nav="cmd:live"'), 'back target');
  // all three sections
  assert.ok(html.includes('MONTHLY HEAT'), 'section 1');
  assert.ok(html.includes('LONG-TERM MONTHLY RANGE'), 'section 2');
  assert.ok(html.includes('EVERY YEAR BY DAY OF YEAR'), 'section 3');
  // at the overlay DRAWING: the key's own swatch carries the same class, so a
  // page-wide grep would pass with the bold line gone
  const overlay = svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart overlay"')));
  assert.match(overlay, /<polyline class="ov-sel" points="[\d.,]+ /, 'the picked year is drawn bold in the overlay');
});


test('renderYears: the "pick a month cell" hint is printed once, not twice', () => {
  const app = loadApp({ now: JULY });
  seedArchive(app);
  const html = app.run('renderYears(yearsViewModel())');
  const hint = app.run('T.yearsHint');
  const hits = html.split(hint).length - 1;
  // it belongs to the readout panel's empty state; the key names marks only
  assert.equal(hits, 1, `"${hint}" appears ${hits} times`);
  assert.ok(html.includes(`class="p-dim p-readout">${hint}`), 'and the survivor is the readout');
});


test('renderYears: anomaly mode marks direction with a hatch, not just a hue', () => {
  const app = loadApp({ now: JULY });
  // 2026: January +150 (wet), May/June -150 (dry) against the 2024/25 baseline
  seedArchive(app, `y === 2026 && m === 0 ? 150 : y === 2026 && (m === 4 || m === 5) ? -150 : 0`);
  const { vm, html } = app.run(`(() => {
    histMode = 'anom';
    const vm = yearsViewModel();
    const html = renderYears(vm);
    histMode = 'abs';
    return { vm, html };
  })()`);
  const row = vm.rows.find(r => r.y === 2026);
  assert.equal(row.cells[0].dir, 1, 'january reads wet');
  assert.equal(row.cells[5].dir, -1, 'june reads dry');
  // direction is a CLASS the CSS hatches, so it survives greyscale and CVD
  assert.ok(html.includes(' wet"'), 'wet cells carry the wet class');
  assert.ok(html.includes(' dry"'), 'dry cells carry the dry class');
  assert.ok(html.includes('−2 σ') && html.includes('+2 σ'), 'the diverging legend labels its zero');
  assert.ok(html.includes('standard deviation'), 'and glosses sigma instead of assuming it');
});


test('yearsViewModel: too little data says so instead of drawing noise', () => {
  const app = loadApp({ now: JULY });
  app.run(`state.archive = [[${JULY} - 864e5, 100], [${JULY}, 110]]; histCache = null; state.repoArchive = 'none'`);
  const { vm, html } = app.run(`(() => {
    const vm = yearsViewModel();
    return { vm, html: renderYears(vm) };
  })()`);
  assert.equal(vm.thin, true);
  assert.ok(vm.reason.includes('no multi-year archive'), 'the none-manifest case is named');
  assert.ok(html.includes('no multi-year archive'));
  assert.ok(html.includes('grows with every visit'), 'and points at what does help');
});


// ---------- wave view (river station × day heatmap) ----------

test('foldYearsIntoWindow: maps archive days into the window across a year boundary', () => {
  const app = loadApp();
  const day0 = app.run(`epochDay(Date.UTC(2025, 11, 30))`); // window starts Dec 30
  const vals = app.run(`(() => {
    const vals = Array(6).fill(null);
    foldYearsIntoWindow([
      { y: 2025, min: Array(363).fill(null).concat([100, 120]), max: Array(363).fill(null).concat([110, 130]) },
      { y: 2026, min: [200, null, 220], max: [210, null, 230] },
    ], vals, ${day0});
    return vals;
  })()`);
  assert.deepEqual(vals, [105, 125, 205, null, 225, null], 'daily mid = (min+max)/2, gaps stay null');
});

test('waveViewModel: rows are scaled per gauge, labelled and disclosed', () => {
  const app = loadApp({ now: JULY });
  const { vm, html } = app.run(`(() => {
    const nDays = WAVE_FETCH_DAYS;
    const day0 = epochDay(Date.now()) - (nDays - 1);
    const mk = (name, kind, base) => ({ name, km: 0, kind,
      vals: Array.from({ length: nDays }, (_, i) => base + (i % 20)) });
    const w = { river: 'TESTFLUSS', day0, nDays, shown: 3, total: 5, rows: [
      mk('OBEN', 'normal', 100), mk('MITTE', 'high', 500),
      { name: 'FLAT', km: 0, kind: 'low', vals: Array(nDays).fill(42) },
    ]};
    const vm = waveViewModel(w);
    return { vm, html: renderWave(vm) };
  })()`);
  assert.deepEqual(vm.rows.map(r => r.name), ['OBEN', 'MITTE', 'FLAT']);
  assert.ok(html.includes('OBEN') && html.includes('MITTE'), 'station names');
  assert.ok(html.includes('3 of 5 gauges sampled'), 'the sampling is disclosed');
  // the caveat that used to be a clipped fragment is now a full sentence
  assert.ok(html.includes('scaled to its OWN gauge'), 'per-gauge scaling explained');
  assert.ok(html.includes('compare shape, not absolute level'), 'and why it matters');
  assert.ok(html.includes('data-nav="OBEN"'), 'rows are click targets');
  assert.ok(html.includes('data-nav="cmd:live"'), 'back target');
  // a dead-flat gauge takes a mid bin rather than reading as noise or as a peak
  const flat = vm.rows.find(r => r.name === 'FLAT');
  assert.ok(flat.cells.every(c => c.bin === 1), 'a flat gauge sits mid-ramp');
  const oben = vm.rows.find(r => r.name === 'OBEN');
  assert.ok(oben.cells.some(c => c.bin === 0) && oben.cells.some(c => c.bin === 3),
    'a varying gauge uses its own full range');
  assert.ok(html.includes('<table class="heat wave">'), 'a real table');
  assert.ok(html.includes('no reading') || vm.rows.every(r => r.cells.every(c => c.v != null)),
    'gaps are named rather than blank');
});


test('renderWave: the key names the row glyph it prefixes every station with', () => {
  const app = loadApp({ now: JULY });
  const { html, glyphs, labels } = app.run(`(() => {
    const nDays = WAVE_FETCH_DAYS;
    const day0 = epochDay(Date.now()) - (nDays - 1);
    const mk = (name, kind) => ({ name, km: 0, kind,
      vals: Array.from({ length: nDays }, (_, i) => 100 + (i % 20)) });
    const w = { river: 'TESTFLUSS', day0, nDays, shown: 3, total: 3, rows: [
      mk('OBEN', 'normal'), mk('MITTE', 'high'), mk('UNTEN', 'low') ]};
    return { html: renderWave(waveViewModel(w)),
      glyphs: RIVER_GLYPH, labels: [T.kindLow, T.kindNormal, T.kindHigh] };
  })()`);
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  // a legend for every mark it uses: all three states, each named
  for (const kind of ['low', 'normal', 'high']) {
    assert.ok(key.includes(`class="k-${kind}"`), `the key carries the ${kind} glyph`);
  }
  for (const g of [glyphs.low, glyphs.normal, glyphs.high]) {
    assert.ok(key.includes(`>${g}</span>`), `the key draws ${g}`);
  }
  for (const label of labels) assert.ok(key.includes(label), `the key names "${label}"`);
});


// ---------- sub-view switching ----------

test('setView: mode guards, URL round-trip, wrong-mode boot normalizes', () => {
  const app = loadApp({ search: '?station=BONN&view=years' });
  assert.equal(app.run('viewMode'), 'years', 'boots into the years view from the URL');
  app.run(`setView('wave')`);
  assert.equal(app.run('viewMode'), 'years', 'wave is river-only and bounces off station mode');
  app.run(`setView('live')`);
  assert.equal(app.run('viewMode'), 'live');

  const river = loadApp({ search: '?river=RHEIN&view=years' });
  assert.equal(river.run('viewMode'), 'live', 'years is station-only: normalized away at boot');
  river.run(`setView('wave')`);
  assert.equal(river.run('viewMode'), 'wave');

  const junk = loadApp({ search: '?station=BONN&view=nonsense' });
  assert.equal(junk.run('viewMode'), 'live');
});

test('parseCommand / helpText: --view is a first-class flag', () => {
  const app = loadApp();
  assert.equal(app.run(`parseCommand('--view YEARS').view`), 'years', 'value is lowercased');
  assert.equal(app.run(`parseCommand('--station X').view`), undefined);
  assert.ok(app.run('helpText(null)').includes('--view'), 'man page mentions --view');
});

test('cropWaveWindow: cuts leading days until half the rows have data', () => {
  const app = loadApp();
  const rows = JSON.stringify([
    { vals: [null, null, 1, 1, 1] },
    { vals: [null, 2, 2, 2, 2] },
    { vals: [null, null, null, 3, 3] },
  ]);
  assert.equal(app.run(`cropWaveWindow(${rows}, 5)`), 2, 'day 2 is the first with >= 2 of 3 rows covered');
  assert.equal(app.run(`cropWaveWindow([{ vals: [1, 1] }], 2)`), 0, 'full coverage cuts nothing');
  assert.equal(app.run(`cropWaveWindow([], 5)`), 0, 'no rows, no cut');
  assert.equal(app.run(`cropWaveWindow([{ vals: [null, null] }], 2)`), 0, 'never-covered window stays uncut');
});

test('waveViewModel: a short window keeps every day it has', () => {
  const app = loadApp({ now: JULY });
  const vm = app.run(`(() => {
    const nDays = 20;
    const day0 = epochDay(Date.now()) - (nDays - 1);
    const w = { river: 'X', day0, nDays, shown: 1, total: 1, rows: [
      { name: 'OBEN', km: 0, kind: 'normal', vals: Array.from({ length: nDays }, (_, i) => i) },
    ]};
    return waveViewModel(w);
  })()`);
  // the character grid had to right-align a short window against the last
  // column; a table just carries all 20 days
  assert.equal(vm.days, 20);
  assert.equal(vm.rows[0].cells.length, 20);
  assert.equal(vm.rows[0].cells.at(-1).bin, 3, 'the newest day is the highest of its own range');
  assert.equal(vm.rows[0].cells[0].bin, 0);
});


test('plate controls: the range chips ride the history block, as real links', () => {
  const live = loadApp({ search: '?station=BONN' });
  const ctl = live.run('historyCtl()');
  for (const k of ['24h', '3d', '7d', '15d', '30d', '1y', '5y', '10y', '20y', 'all']) {
    assert.ok(ctl.includes(`data-nav="cmd:h:${k}"`), `${k} is offered`);
  }
  assert.ok(ctl.includes('▦ YEARS') && ctl.includes('data-nav="cmd:years"'), 'and the way into the years view');
  assert.ok(ctl.includes('class="on" href="?station=BONN" data-nav="cmd:h:30d"'),
    'the default window is lit and its link drops the redundant param');
  assert.ok(ctl.includes('href="?station=BONN&amp;history=24h" data-nav="cmd:h:24h"'),
    'every other window is a shareable URL');

  // and the block that draws the chart carries them — not a bar past the prompt
  const empty = live.run(`renderHistory({ empty: true, label: '30D' })`);
  assert.ok(empty.includes('data-nav="cmd:h:24h"'), 'even an empty window keeps its range chips');
  assert.equal(live.run(`typeof renderHistoryBar`), 'undefined', 'the standalone chip bar is gone');
});

// ---------- four audit findings of 2026-09-09 on the screen swap and the loaders ----------

test('the screen swap hands focus back to the same target, and keeps the wave where it was', () => {
  // innerHTML replacement dropped the reader on <body> — eleven Tabs back after
  // every chip, and every five minutes on its own when a reading moved
  const app = loadApp();
  const out = app.run(`(() => {
    const calls = []; let focused = null;
    const chip = { dataset: { nav: 'cmd:years' }, id: '', focus: o => { focused = o; } };
    document.activeElement = chip;
    screen.contains = el => el === chip;
    const wave = { scrollLeft: 120, scrollWidth: 900, clientWidth: 300 };
    screen.querySelector = sel => { calls.push(sel); return sel === '.wave-wrap' ? wave : sel.includes('cmd:years') ? chip : null; };
    setScreenHtml('<p>first</p>');
    const left1 = wave.scrollLeft;
    return { calls, focused, left1 };
  })()`);
  assert.ok(out.calls.includes('[data-nav="cmd:years"]'), `looks the target up by its nav id: ${out.calls}`);
  assert.deepEqual(out.focused, { preventScroll: true }, 'and focuses it without scrolling the page');
  assert.equal(out.left1, 120, 'a wave grid already scrolled stays where the reader left it');
  // a grid appearing for the first time still starts at its newest day
  const fresh = app.run(`(() => {
    document.activeElement = { id: '', dataset: {} };
    const wave = { scrollLeft: 0, scrollWidth: 900, clientWidth: 300 };
    let first = true;
    screen.querySelector = sel => sel === '.wave-wrap' ? (first ? (first = false, null) : wave) : null;
    setScreenHtml('<p>second</p>');
    return wave.scrollLeft;
  })()`);
  assert.equal(fresh, 900, 'first appearance: scrolled to the right edge');
});

test('the status line outside the plate says what the plate says, once per change', () => {
  const app = loadApp({ search: '?station=BONN' });
  const out = app.run(`(() => {
    let writes = 0, val = '';
    Object.defineProperty(screenStatus, 'textContent', { get: () => val, set: v => { writes++; val = v; } });
    state.help = 'MAN';
    setScreenAria();
    const a = val, w1 = writes;
    setScreenAria();          // unchanged summary: no rewrite, so no re-announcement
    const b = writes;
    state.help = null;
    setScreenAria();
    return { a, w1, b, c: val, name: screen.getAttribute('aria-label') };
  })()`);
  assert.equal(out.a, 'command help');
  assert.equal(out.w1, 1);
  assert.equal(out.b, 1, 'the same text is not written again');
  assert.equal(out.c, app.run('screenSummary()'), 'and it follows the plate');
  assert.equal(out.name, null, '#screen no longer names itself');
});

test('getJson gives every request a deadline, so a silent network reaches the error plate', async () => {
  // measured: a withheld response left "one moment" standing 25 s later, with
  // no retry chip and no refresh timer to try again in ?rain and ?total
  const app = loadApp();
  const opts = await app.run(`(() => {
    let seen = null;
    fetch = (url, o) => { seen = o; return Promise.resolve({ ok: true, json: () => ({}) }); };
    return getJson('x.json').then(() => seen);
  })()`);
  assert.ok(opts && opts.signal && typeof opts.signal.aborted === 'boolean', 'an AbortSignal rides on the fetch');
  assert.equal(app.run('FETCH_TIMEOUT_MS >= 10000 && FETCH_TIMEOUT_MS <= 60000'), true, 'a deadline in the tens of seconds');
  // the three fleet-sized reads carry the longer budget, and the budget is
  // what reaches AbortSignal.timeout — measured at the call, not at the constant
  const ms = await app.run(`(() => {
    const seen = [];
    const orig = AbortSignal.timeout;
    AbortSignal.timeout = ms => { seen.push(ms); return orig.call(AbortSignal, ms); };
    fetch = () => Promise.resolve({ ok: true, json: () => ({}) });
    return getJson('x.json').then(() => getJson('y.json', undefined, { timeout: FETCH_TIMEOUT_LONG_MS }))
      .then(() => { AbortSignal.timeout = orig; return seen; });
  })()`);
  assert.deepEqual(ms, [app.run('FETCH_TIMEOUT_MS'), app.run('FETCH_TIMEOUT_LONG_MS')]);
  assert.equal(app.run('FETCH_TIMEOUT_LONG_MS > FETCH_TIMEOUT_MS && FETCH_TIMEOUT_LONG_MS <= 120000'), true);
  // anchored to the call sites: the list, the list with timeseries, the manifest
  const src = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const url of ['${API}/stations.json?includeTimeseries=true&includeCurrentMeasurement=true&includeCharacteristicValues=true', '${API}/stations.json', 'archive/manifest.json']) {
    const at = src.indexOf(`getJson(\`${url}\``) >= 0 ? src.indexOf(`getJson(\`${url}\``) : src.indexOf(`getJson('${url}'`);
    assert.ok(at >= 0, `call site for ${url}`);
    assert.match(src.slice(at, at + 220), /FETCH_TIMEOUT_LONG_MS/, `${url} reads with the long budget`);
  }
});

test('a second loadData for the same station supersedes the first: the newest run wins', async () => {
  // the station !== forStation guards catch a SWITCH, not a second run for the
  // same gauge: a visibilitychange during the 5-min poll doubled every endpoint,
  // and the last to ARRIVE won, not the last started
  const app = loadApp({ search: '?station=BONN', now: NOON });
  const out = await app.run(`(() => {
    const signals = [];
    let n = 0;
    // run 1 answers SLOWLY with value 1, run 2 quickly with value 2
    getJson = (url, signal) => {
      signals.push(signal);
      const run = Math.ceil(signals.length / 3);
      const v = run === 1 ? 1 : 2;
      const wait = run === 1 ? 20 : 0;
      return new Promise((res, rej) => {
        globalThis.setTimeout(() => {   // the real timer: the app-scope one is a stub that never fires
          if (url.endsWith('/stations/BONN.json?includeTimeseries=true')) res({ shortname: 'BONN', water: { shortname: 'RHEIN' }, timeseries: [{ shortname: 'W' }] });
          else if (url.includes('/W.json')) res({ unit: 'cm', currentMeasurement: { value: v, timestamp: ${NOON} }, characteristicValues: [] });
          else res([]);
        }, wait);
      });
    };
    const p1 = loadData();
    const p2 = loadData();
    return Promise.all([p1, p2]).then(() => ({
      value: state.gauge && state.gauge.currentMeasurement.value,
      firstAborted: signals[0].aborted, secondAborted: signals[3].aborted, requests: signals.length,
    }));
  })()`);
  // six for the two runs; whatever follows (neighbours) belongs to the winner
  assert.ok(out.requests >= 6, `both runs asked — the first was already on the wire (${out.requests})`);
  assert.equal(out.firstAborted, true, 'but the first run was aborted by the second');
  assert.equal(out.secondAborted, false);
  assert.equal(out.value, 2, 'and the value on the plate is the newest run’s, though it arrived first');
});

test('setScreenHtml: the screen only swaps when the content changed', () => {
  const app = loadApp();
  const stable = app.run(`(() => {
    state.help = 'MAN PAGE';
    render();
    const first = screen.innerHTML;
    screen.innerHTML = 'SENTINEL'; // a repaint would overwrite this
    render();
    return { first, second: screen.innerHTML };
  })()`);
  assert.match(stable.first, /MAN PAGE/);
  assert.equal(stable.second, 'SENTINEL', 'unchanged content leaves the DOM alone');
  const changed = app.run(`(() => {
    state.help = 'NEW PAGE';
    render();
    return screen.innerHTML;
  })()`);
  assert.match(changed, /NEW PAGE/, 'changed content still repaints');
});


test('year paging + month readout: chips step and clamp, cells report numbers', () => {
  const app = loadApp({ width: 1200, now: JULY });
  seedArchive(app);
  // the pager does not step blindly: each chip names the year it lands on, so
  // clamping is a chip that is simply not drawn at the end of the list
  assert.equal(app.run(`(runGridCmd('hy:2024'), histSelYear(histStats()))`), 2024);
  assert.equal(app.run(`(runGridCmd('hy:2025'), histSelYear(histStats()))`), 2025);
  // the pager sits in the heat block's own control row, beside ABSOLUTE/ANOMALY
  const pager = app.run(`(viewMode = 'years', renderYears(yearsViewModel()))`);
  assert.ok(pager.includes('>◂<') && pager.includes('>▸<'), 'year pager chips present');
  assert.ok(pager.includes('data-nav="cmd:hy:2025"'), 'and each step names the year it lands on');
  assert.ok(pager.indexOf('cmd:abs') < pager.indexOf('cmd:hy:'), 'one row: shading mode, then the year');
  // and it is a real link, so the picked year is shareable and Back works
  assert.match(pager, /<a[^>]*href="[^"]*year=2025[^"]*"[^>]*data-nav="cmd:hy:2025"/,
    'the year chip carries its own URL');
  // picking a heatmap cell focuses the month AND puts its year on top
  app.run(`runGridCmd('hm:2024:3')`);
  assert.deepEqual(app.run('histFocus'), { y: 2024, m: 3 });
  assert.equal(app.run('histSelYear(histStats())'), 2024);
  const { vm, html } = app.run(`(() => {
    const vm = yearsViewModel();
    return { vm, html: renderYears(vm) };
  })()`);
  assert.equal(vm.readout.empty, false);
  assert.equal(vm.readout.y, 2024);
  assert.equal(vm.readout.m, 3);
  // the readout is a sentence now, not a glyph-prefixed one-liner
  assert.match(vm.readout.say, /^April 2024 averaged \d+ cm, ranging \d+–\d+ cm\./, vm.readout.say);
  assert.match(vm.readout.say, /σ (above|below) the long-term April mean of \d+ cm/, 'and names what it is measured against');
  assert.ok(html.includes(vm.readout.say.slice(0, 20)), 'and it reaches the plate');
  assert.ok(html.includes('data-nav="cmd:hm:2025:0"'), 'month cells are pick targets');
  // paging the year drags the readout month along
  app.run(`runGridCmd('hy:2025')`);
  assert.deepEqual(app.run('histFocus'), { y: 2025, m: 3 });
});


// ---------- regression tests for the QA-sweep findings ----------

test('switchRiver folds ASCII umlaut spellings like the station path', () => {
  const app = loadApp();
  app.run(`fillWaters(['MÜRITZSEE'])`);
  app.run(`switchRiver('mueritzsee')`);
  assert.equal(app.run('state.river'), 'MÜRITZSEE');
  assert.equal(app.run('mode'), 'river');
});

test('mergeIntoArchive rejects non-numeric values instead of poisoning min/max', () => {
  const app = loadApp({ now: NOON });
  const iso = ts => new Date(ts).toISOString();
  app.run(`mergeIntoArchive('BONN', [
    { timestamp: '${iso(NOON - 30 * 60000)}', value: 100 },
    { timestamp: '${iso(NOON - 15 * 60000)}', value: 'n/a' },
    { timestamp: '${iso(NOON - 10 * 60000)}', value: NaN },
    { timestamp: '${iso(NOON - 5 * 60000)}', value: 110 },
  ])`);
  assert.deepEqual(app.run(`loadArchive('BONN').map(p => p[1])`), [100, 110]);
});

// The hosted bundle stores two points a day, 12 h apart, at EVERY age. Judged
// against a fixed 9 h for anything past a year, BONN's gapless 26-year archive
// reported 3999 gaps in its first 4000 points — one per night, on data with no
// hole in it at all. The threshold is the archive's own cadence now.
test('countGaps reads the archive cadence instead of the clock', () => {
  const app = loadApp({ now: NOON });
  const old = NOON - 400 * 864e5;
  // the real shape of the hosted archive: min at 06:00, max at 18:00, forever
  const daily = [];
  for (let d = 0; d < 60; d++) {
    daily.push([old + d * 864e5 + 6 * 36e5, 100], [old + d * 864e5 + 18 * 36e5, 140]);
  }
  assert.equal(app.run(`countGaps(${JSON.stringify(daily)})`).gaps, 0,
    'a gapless daily bundle has no gaps, whatever its age');
  // punch one week out of it and that IS a gap
  const holed = daily.filter(p => p[0] < old + 20 * 864e5 || p[0] > old + 27 * 864e5);
  const g = app.run(`countGaps(${JSON.stringify(holed)})`);
  assert.equal(g.gaps, 1, 'a week of silence is one gap');
  assert.ok(g.maxGapH > 24 * 7, `and it is a week long, got ${g.maxGapH}h`);
});

test('renderHistory: a flat series draws at half height, not as an empty chart', () => {
  const app = loadApp({ now: NOON });
  const { h, html } = app.run(`(() => {
    state.archive = Array.from({ length: 50 }, (_, i) => [${NOON} - (50 - i) * 36e5, 77]);
    historyKey = 'all';
    const h = historyViewModel();
    return { h, html: renderHistory(h) };
  })()`);
  assert.equal(h.series.min, 77);
  assert.equal(h.series.max, 77);
  assert.ok(html.includes('77 cm'), 'the scale still names the level');
  // a flat window normalises to mid-box rather than collapsing every point to
  // zero fill, which used to read as "no data"
  assert.match(histChart(html), /<polygon class="h-fill"/, 'the water body is still drawn');
  assert.ok(/48\.0|48 /.test(html), 'the surface sits at half of the 96-unit box');
});

test('bucketSeries: columns tile TIME, not the point array', () => {
  const app = loadApp({ now: NOON });
  const H = 36e5;
  const run = (pts, cols, t0, t1) =>
    app.run(`bucketSeries(${JSON.stringify(pts)}, ${cols}, ${t0}, ${t1})`);

  // 12 readings, evenly spaced over 12 h, into 4 columns: three each
  const even = Array.from({ length: 12 }, (_, i) => [NOON + i * H, [5, 1, 9, 4, 4, 4, 7, 2, 8, 0, 6, 3][i]]);
  const b = run(even, 4, NOON, NOON + 11 * H);
  assert.deepEqual(b.lo, [1, 4, 2, 0]);
  assert.deepEqual(b.hi, [9, 4, 8, 6]);
  assert.equal(b.min, 0, 'window min is the smallest reading, not the smallest sampled one');
  assert.equal(b.max, 9);
  assert.equal(b.gaps, 0);

  // THE POINT OF THE CHANGE: half the readings crammed into a tenth of the
  // window. By index those eleven would have claimed half the width; by time
  // they may claim only the tenth they actually happened in.
  const skewed = [];
  for (let i = 0; i < 11; i++) skewed.push([NOON + i * 5 * 60000, 100]);   // 11 inside the first hour
  for (let i = 1; i <= 10; i++) skewed.push([NOON + i * H, 200]);          // 10 over ten hours
  const s = run(skewed, 10, NOON, NOON + 10 * H);
  assert.equal(s.lo[0], 100, 'the dense hour is the first column');
  assert.deepEqual(s.lo.slice(1), [200, 200, 200, 200, 200, 200, 200, 200, 200],
    'and it gets exactly the one column its hour is worth');

  // a silence longer than the live cadence allows (90 min) breaks the columns,
  // and counts ONCE however many columns it blanks — the real BONN archive has
  // a single eight-month hole that empties 71 of 121 columns, and "71 breaks"
  // in the key would be a lie about what happened
  const silent = [[NOON, 50], [NOON + 10 * 60000, 55], [NOON + 6 * H, 60], [NOON + 6.1 * H, 62]];
  const g = run(silent, 12, NOON, NOON + 6.1 * H);
  assert.equal(g.gaps, 1, 'one silence is one gap, not one per blanked column');
  assert.ok(g.lo.filter(v => v == null).length > 1, 'even though it blanks several columns');
  assert.equal(g.lo[0], 50, 'the readings on either side still land');
  assert.equal(g.lo.at(-1), 60, 'both of them');

  // two separate silences are two gaps: a quarter-hourly day with two three-hour
  // holes punched in it
  const twice = [];
  for (let q = 0; q <= 96; q++) {
    const t = NOON + q * 15 * 60000;
    if ((q > 20 && q < 32) || (q > 60 && q < 72)) continue;
    twice.push([t, 100 + q]);
  }
  assert.equal(run(twice, 60, NOON, NOON + 24 * H).gaps, 2, 'two outages, two gaps');

  // a column merely finer than the data is NOT a gap: 30 min apart is well
  // inside the cadence, so the empty columns are drawn through
  const fine = [[NOON, 10], [NOON + 30 * 60000, 40]];
  const f = run(fine, 6, NOON, NOON + 30 * 60000);
  assert.equal(f.gaps, 0, 'no outage here — the chart is just finer than the readings');
  assert.equal(f.lo.includes(null), false, 'so every column carries a value');
  assert.ok(f.lo[2] > 10 && f.lo[2] < 40, 'interpolated between the two readings');
});

// the hosted archive merges as two synthetic points per day (min 06:00, max
// 18:00), so one sample per column used to be a coin flip between the two — and
// the caption described that subsample rather than the window
test('historyViewModel: the scale reports the window extremes, not a subsample', () => {
  const app = loadApp({ now: NOON });
  const { h, html } = app.run(`(() => {
    const pts = [];
    for (let d = 0; d < 900; d++) {
      const ts = ${NOON} - (900 - d) * 864e5;
      pts.push([ts + 6 * 36e5, 200 - (d % 7)], [ts + 18 * 36e5, 260 + (d % 7)]);
    }
    // the record low and the record high sit on one single day in the middle
    pts[900][1] = 12;
    pts[901][1] = 987;
    state.archive = pts;
    historyKey = 'all';
    const h = historyViewModel();
    return { h, html: renderHistory(h) };
  })()`);
  assert.equal(h.series.min, 12, 'the real window low, not the low of whatever a column sampled');
  assert.equal(h.series.max, 987);
  assert.ok(html.includes('987 cm') && html.includes('12 cm'), 'and the scale prints them');
  assert.equal(h.banded, true, 'columns that merged more than one point carry a band');
  assert.match(histChart(html), /<polygon class="h-band"/, 'which is drawn as its own polygon');
  assert.ok(html.includes('min–max inside one pixel column'), 'and named in the legend');
});

test('historyViewModel: windows with fewer points than columns carry no band', () => {
  for (const width of [390, 1200]) {
    const app = loadApp({ now: NOON, width });
    const { h, html } = app.run(`(() => {
      // 20 hourly readings — fewer than either width's bucket count
      state.archive = Array.from({ length: 20 }, (_, i) => [${NOON} - (20 - i) * 36e5, 100 + i * 3]);
      historyKey = '24h';
      const h = historyViewModel();
      return { h, html: renderHistory(h) };
    })()`);
    assert.equal(h.banded, false, `${width}px: no band when every bucket holds one point`);
    assert.doesNotMatch(histChart(html), /class="h-band"/, `${width}px: and none is drawn`);
    assert.ok(!html.includes('min–max inside'), `${width}px: no band legend either`);
    assert.equal(h.series.min, 100, `${width}px: extremes are the window's`);
    assert.equal(h.series.max, 157);
    assert.match(histChart(html), /<polygon class="h-fill"/, `${width}px: the water body is still there`);
  }
});

// ---------- "is this unusual?" line ----------

// a station's stats stand-in: `n` archived daily means 1..n, and a climatology
// for the month under test
const fakeStats = (n, clim = null, years = 26) => ({
  allSorted: Array.from({ length: n }, (_, i) => i + 1),
  clim: Array.from({ length: 12 }, (_, m) => (m === 7 ? clim : null)),
  years: Array.from({ length: years }, (_, i) => 2000 + i),
});

test('unusualStats: percentile rank over the archived distribution, edges included', () => {
  const app = loadApp();
  const st = JSON.stringify(fakeStats(100));
  const pct = cm => app.run(`unusualStats(${st}, ${cm}, 7)`).pct;
  assert.equal(pct(0.5), 0, 'below every archived day → 0th percentile');
  assert.equal(pct(1), 1, 'equal to the single lowest day');
  assert.equal(pct(50), 50);
  assert.equal(pct(100), 100, 'equal to the highest day → 100th percentile');
  assert.equal(pct(9999), 100, 'above every archived day stays capped at 100');
  assert.equal(app.run(`unusualStats(${st}, 91, 7)`).years, 26);
  assert.equal(app.run(`unusualStats(${st}, 91, 7)`).cm, 91, 'the level is rounded, not reformatted');
});

test('unusualStats: null without an archive, without a reading, or below the noise floor', () => {
  const app = loadApp();
  assert.equal(app.run('unusualStats(null, 342, 7)'), null, 'no stats at all');
  assert.equal(app.run(`unusualStats({ allSorted: [], clim: [], years: [] }, 342, 7)`), null, 'empty archive');
  assert.equal(app.run(`unusualStats(${JSON.stringify(fakeStats(44))}, 20, 7)`), null,
    'one day short of HIST_MIN_DAYS stays silent');
  assert.ok(app.run(`unusualStats(${JSON.stringify(fakeStats(45))}, 20, 7)`), 'exactly HIST_MIN_DAYS speaks');
  assert.equal(app.run(`unusualStats(${JSON.stringify(fakeStats(100))}, NaN, 7)`), null, 'no numeric reading');
  // an archive that reaches back far enough but has no completed year for this
  // month yet: rank still works, the climatology half is simply absent
  const noClim = app.run(`unusualStats(${JSON.stringify(fakeStats(100))}, 50, 7)`);
  assert.equal(noClim.climMean, null);
  assert.equal(noClim.z, null);
  assert.equal(app.run(`unusualText(${JSON.stringify(noClim)}, false)`), '50 cm · 50th pct of 26y');
});

test('unusualStats: σ distance, incl. the sd floor that keeps tiny samples sane', () => {
  const app = loadApp();
  const st = n => JSON.stringify(fakeStats(60, { mean: 268, sd: n, min: 1, max: 2, med: 1 }));
  const u = app.run(`unusualStats(${st(50)}, 338, 7)`);
  assert.equal(u.climMean, 268);
  assert.equal(u.z.toFixed(2), '1.40', '(338 - 268) / 50');
  // buildHistStats floors sd at 1 cm; a floored sd must still produce a finite z
  const tiny = app.run(`unusualStats(${st(1)}, 271, 7)`);
  assert.equal(tiny.z, 3, 'a 1 cm sd gives a large but finite σ distance');
  assert.ok(Number.isFinite(app.run(`unusualStats(${st(1)}, 268, 7)`).z), 'zero deviation stays finite');
  assert.equal(app.run(`unusualStats(${st(50)}, 218, 7)`).z.toFixed(1), '-1.0', 'below the mean goes negative');
});

test('unusualText: terminal one-liner, compact variant fits 44 columns', () => {
  const app = loadApp();
  const u = { cm: 342, pct: 91, years: 26, month: 7, climMean: 268, z: 1.42 };
  assert.equal(app.run(`unusualText(${JSON.stringify(u)}, false)`),
    '342 cm · 91st pct of 26y · AUG mean 268 (+1.4σ)');
  const compact = app.run(`unusualText(${JSON.stringify(u)}, true)`);
  assert.equal(compact, '91st pct of 26y · AUG ⌀268 +1.4σ');
  assert.ok(compact.length <= 44, `compact line fits the 44-column grid (${compact.length})`);
  // widest plausible numbers must still fit the compact grid
  const wide = app.run(`unusualText(${JSON.stringify({ cm: 1234, pct: 100, years: 26, month: 11, climMean: -100, z: -12.34 })}, true)`);
  assert.ok(wide.length <= 44, `worst case still fits (${wide.length}): "${wide}"`);
  assert.equal(app.run('unusualText(null, false)'), '');
  // ordinals: the 11/12/13 exception and the plain cases
  const pctText = p => app.run(`unusualText(${JSON.stringify({ ...u, pct: p })}, true)`).split(' ')[0];
  assert.deepEqual([0, 1, 2, 3, 4, 11, 12, 13, 21, 42, 100].map(pctText),
    ['0th', '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '42nd', '100th']);
});

test('the insight sentence: spelled out for everyone, terse line kept for the fluent', () => {
  const mk = search => {
    const app = loadApp({ now: JULY, search });
    seedArchive(app);
    app.run(`historyKey = 'all';`);
    return app;
  };
  // no gauge reading yet -> no verdict, and no readout block
  const bare = mk('?station=BONN');
  assert.equal(bare.run('unusualNow()'), null, 'no current measurement, no verdict');

  const app = mk('?station=BONN');
  app.run(`state.gauge = { currentMeasurement: { value: 342, timestamp: ${JULY} } }`);
  const u = app.run('unusualNow()');
  assert.ok(u, 'three seeded years are enough archive to judge against');
  assert.equal(u.month, 6, 'JULY fixture -> the July climatology');
  assert.ok(u.fromYear, 'and the model carries the first archived year');

  const say = app.run(`insightSentence(unusualNow(), 342)`);
  // this is the line the feedback was about: "91st pct of 26y" told nobody anything
  assert.match(say, /342 cm/, 'names the reading');
  assert.match(say, /higher than/, 'in words, not jargon');
  // said from whichever end is the short one: "higher than 1 %" is true of a
  // record low but reads like good news
  const recordLow = app.run(`insightSentence({ pct: 1, fromYear: 1999, years: 27, month: 7, climMean: 250, z: -1.9 }, 96)`);
  assert.match(recordLow, /lower than <b>99 %<\/b>/, 'a record low is said as a record low');
  assert.match(recordLow, /clearly dry/, 'and the season comparison agrees');
  // and from whichever end is the short one — "higher than 1 %" reads like good
  // news when it is actually a record low
  const low = app.run(`insightSentence({ pct: 1, fromYear: 1999, years: 27, month: 7, climMean: 250, z: -1.9 }, 96)`);
  assert.match(low, /lower than <b>99 %<\/b>/, 'a record low is said as a record low');
  assert.match(say, /of all days recorded here since/, 'and says what it is compared against');
  assert.match(say, /since <b>\d{4}<\/b>/, 'naming the first archived year, not "26y"');
  assert.match(say, /July/, 'the month is spelled out, not JUL');
  assert.ok(!/pct|sigma|\bσ\b/.test(say), 'no unexplained abbreviations in the spoken line');

  // the terse mono line survives underneath it, unchanged, for people who read it fluently
  const terse = app.run('unusualText(unusualNow(), false)');
  assert.match(terse, /^342 cm · \d+(st|nd|rd|th) pct of 3y · JUL mean \d+ \([+-][\d.]+σ\)$/,
    `terse line unchanged: "${terse}"`);

  // a station WSV keeps no archive for still says nothing rather than guessing
  const none = loadApp({ now: JULY, search: '?station=BONN' });
  none.run(`state.archive = [[${JULY} - 36e5, 300], [${JULY}, 342]]; histCache = null;`);
  none.run(`state.gauge = { currentMeasurement: { value: 342, timestamp: ${JULY} } }; state.repoArchive = 'none';`);
  assert.equal(none.run('unusualNow()'), null, 'two local points are not a distribution');
  assert.equal(none.run('insightSentence(unusualNow(), 342)'), null, 'and no sentence is invented');
});
test('histStats cache: switching stations never serves the old station\'s stats', () => {
  const mk = v => { const pts = []; for (let d = 0; d < 365; d++) { const ts = Date.UTC(2025, 0, 1) + d * 864e5; pts.push([ts + 6 * 36e5, v], [ts + 18 * 36e5, v]); } return pts; };
  const app = loadApp({ now: JULY, search: '?station=BONN&view=years' });
  app.run(`state.archive = ${JSON.stringify(mk(300))}; histCache = null;`);
  app.run(`localStorage.setItem('pegel.archive.KOELN', JSON.stringify(${JSON.stringify(mk(500))}))`);
  app.run(`histStats()`); // warm the cache with BONN's shape
  app.run(`switchStation('KOELN')`);
  assert.equal(app.run(`histStats().byYear.get(2025)[0]`), 500, 'identical archive shape must not collide in the cache');
});

test('years view: no backwards range title without a completed year', () => {
  const app = loadApp({ now: JULY });
  const html = app.run(`(() => {
    const pts = [];
    for (let d = 0; d < 60; d++) { const ts = Date.UTC(2026, 0, 1) + d * 864e5; pts.push([ts + 6 * 36e5, 200]); }
    state.archive = pts; histCache = null;
    return renderYears(yearsViewModel());
  })()`);
  assert.ok(!html.includes('2026–2025'), 'no end-before-start range');
  assert.ok(html.includes('LONG-TERM MONTHLY RANGE'), 'section title survives');
  assert.ok(html.includes('at least one completed year'));
});


test('foldYearsIntoWindow survives malformed archive years without throw or NaN', () => {
  const app = loadApp();
  const day0 = app.run(`epochDay(Date.UTC(2026, 0, 1))`);
  const out = app.run(`(() => {
    const vals = Array(4).fill(null);
    foldYearsIntoWindow([
      { y: 2026, min: [1, 2, 3] },                    // max missing entirely
      { y: 2026, min: [10, 20, 30], max: [12] },      // max shorter than min
      null, { y: 'x', min: [], max: [] },             // garbage entries
    ], vals, ${day0});
    return vals;
  })()`);
  assert.deepEqual(out, [11, null, null, null], 'only the fully-valid day lands; no throw, no NaN');
});

test('wave cache: the 5-min river poll refreshes the state badges on cached rows', async () => {
  const app = loadApp({ now: JULY, search: '?river=RHEIN&view=wave' });
  await app.run(`(async () => {
    state.riverStations = [{ name: 'A', uuid: 'u1', km: 0, elev: 10, kind: 'normal', value: 100 }];
    waveData = { river: 'RHEIN', rows: [{ name: 'A', km: 0, kind: 'normal', vals: [] }], day0: 0, nDays: 1, shown: 1, total: 1 };
    state.riverStations[0].kind = 'high'; // the next poll sees a flood
    await loadWave();
  })()`);
  assert.equal(app.run('waveData.rows[0].kind'), 'high', 'badge follows the live state without a refetch');
});

test('year overlay: reference levels are drawn and named on their own rules', () => {
  const app = loadApp({ now: JULY });
  seedArchive(app);
  const { vm, html } = app.run(`(() => {
    state.gauge = { currentMeasurement: { value: 200 }, characteristicValues: [
      { shortname: 'MHW', value: 212 }, { shortname: 'MNW', value: 210 },
    ]};
    const vm = yearsViewModel();
    const html = renderYears(vm);
    state.gauge = null;
    return { vm, html };
  })()`);
  // the character grid had to merge two labels that landed on one row
  // ("MHW+MNW"); a continuous scale gives each its own rule and label
  assert.deepEqual(vm.overlay.marks.map(m => m.k), ['MHW', 'MNW']);
  // each level gets its own rule, and both are named in the key — the axis text
  // itself stays out of the SVG so it cannot scale with the viewBox
  assert.equal((html.match(/class="href-line"/g) || []).length >= 2, true, 'each gets its own rule');
  assert.ok(html.includes('MHW 212') && html.includes('MNW 210'), 'both named with their values');
});


// ---------- trend ----------

// quarter-hourly points over `hours`, valued by a callback taking hours-ago
const trendArchive = (hours, expr) => `(() => {
  const pts = [];
  for (let i = ${hours} * 4; i >= 0; i--) {
    const hoursAgo = i / 4;
    pts.push([${NOON} - i * 9e5, (${expr})]);
  }
  state.archive = pts;
  return trendPerHour();
})()`;

test('trendPerHour: a 6 h window sees a fall that an hourly one rounds away', () => {
  const app = loadApp({ now: NOON });
  // the real low-water shape: dead flat for the last hour, quietly falling before it.
  // Sampling only the last hour is what used to print a flat "0 cm/h" all day.
  const shape = 'hoursAgo <= 1 ? 77 : 77 + Math.round((hoursAgo - 1) * 0.6)';
  assert.equal(app.run(trendArchive(7, shape)), -0.5, 'reports the 6 h slope, not the flat hour');

  const flat = loadApp({ now: NOON });
  assert.equal(flat.run(trendArchive(7, '77')), 0, 'a genuinely flat river still reads zero');
});

test('trendPerHour: under an hour of history is unknown, not steady', () => {
  const app = loadApp({ now: NOON });
  const short = app.run(`(() => {
    state.archive = [[${NOON} - 30 * 60000, 80], [${NOON}, 77]];
    return trendPerHour();
  })()`);
  assert.equal(short, null, '30 min of data yields no slope at all');

  const app2 = loadApp({ now: NOON });
  const hour = app2.run(`(() => {
    state.archive = [[${NOON} - 60 * 60000, 80], [${NOON}, 77]];
    return trendPerHour();
  })()`);
  assert.equal(hour, -3, 'exactly an hour is enough');
});

test('the station head: prints the trend with a decimal and an em dash when unknown', () => {
  const render = archive => {
    const app = loadApp({ now: NOON });
    return app.run(`(() => {
      station = 'BONN';
      state.info = { water: { shortname: 'RHEIN' }, km: 654.8 };
      state.gauge = { currentMeasurement: { value: 77, timestamp: ${NOON}, stateMnwMhw: 'low' } };
      state.archive = ${archive};
      state.neighbors = [];
      return renderStation(stationViewModel());
    })()`);
  };
  const falling = render(`[[${NOON} - 6 * 36e5, 80], [${NOON}, 77]]`);
  assert.ok(falling.includes('▼ -0.5 cm/h'), 'decimal slope with a falling arrow');

  const steady = render(`[[${NOON} - 6 * 36e5, 77], [${NOON}, 77]]`);
  assert.ok(steady.includes('▬ 0.0 cm/h'), 'a flat river reads 0.0 without a sign');

  // -0.04 cm/h is steady; "-0.0" would read like a rendering fault
  const creep = render(`[[${NOON} - 6 * 36e5, 77.24], [${NOON}, 77]]`);
  assert.ok(creep.includes('▬ 0.0 cm/h'), 'sub-0.05 drift prints unsigned');

  assert.ok(render(`[[${NOON} - 30 * 60000, 80], [${NOON}, 77]]`).includes('<dd title'),
    'too little history shows an em dash rather than a fabricated zero');
  assert.ok(render(`[[${NOON} - 30 * 60000, 80], [${NOON}, 77]]`).includes('>—<'), 'literally an em dash');

  // the hero reading and its unit are real selectable text now, not block glyphs
  const h = render(`[[${NOON} - 6 * 36e5, 80], [${NOON}, 77]]`);
  assert.ok(h.includes('<span class="hero-n">77</span>'), 'the level is text');
  assert.ok(h.includes('above this gauge’s own zero mark'), 'and says what the number means');
  assert.ok(h.includes('class="km-sign"') && h.includes('654.8'), 'the km board survives as a real sign');
});
// ---------- characteristic values ----------

test('charRecord: reads the API\'s bare date strings as well as the object form', () => {
  const app = loadApp({ now: NOON });
  const year = shape => app.run(`(() => {
    state.gauge = { characteristicValues: [{ shortname: 'HHW', value: 1013, occurrences: ${shape} }] };
    return charRecord('HHW').year;
  })()`);
  // PEGELONLINE sends occurrences as flat strings; reading only .date/.timestamp
  // silently dropped every record year the page ever tried to show
  assert.equal(year(`['1993-12-23']`), 1993, 'bare string form');
  assert.equal(year(`[{ date: '1993-12-23' }]`), 1993, 'object form still works');
  assert.equal(year(`['1988-03-29', '1993-12-23']`), 1993, 'newest occurrence wins');
  assert.equal(year(`[]`), null, 'no occurrences, no year');

  const span = app.run(`(() => {
    state.gauge = { characteristicValues: [{ shortname: 'NNW', value: 81, timespanEnd: '2020-10-31' }] };
    return charRecord('NNW').year;
  })()`);
  assert.equal(span, 2020, 'timespan fallback survives');
});

test('sceneModel: low water keeps every mark visible and strictly in order', () => {
  const app = loadApp({ now: NOON });
  // BONN's real values on 2026-08-09: the level sits below its own record low, so
  // NNW, MNW and the water line all land within a hair of each other
  const s = app.run(`(() => {
    station = 'BONN';
    state.info = { water: { shortname: 'RHEIN' }, km: 654.8, latitude: 50.736, longitude: 7.108 };
    state.gauge = { currentMeasurement: { value: 77, timestamp: ${NOON}, stateMnwMhw: 'low' },
      characteristicValues: [
        { shortname: 'HHW', value: 1013, occurrences: ['1993-12-23'] },
        { shortname: 'NNW', value: 81, occurrences: ['2018-10-22'] },
        { shortname: 'MNW', value: 121 }, { shortname: 'MW', value: 290 }, { shortname: 'MHW', value: 680 },
      ] };
    state.archive = [];
    state.neighbors = [];
    return sceneModel();
  })()`);

  const all = [...s.marks, ...s.above, ...s.below];
  for (const key of ['MHW', 'MW', 'MNW', 'NNW']) {
    assert.ok(all.some(m => m.key === key), `${key} is accounted for`);
  }
  // fractions grow downwards, so a higher value must sit at a smaller fraction —
  // asserted on the model itself instead of inferred from character rows
  const drawn = s.marks.slice().sort((a, b) => b.cm - a.cm);
  for (let i = 1; i < drawn.length; i++) {
    assert.ok(drawn[i].frac > drawn[i - 1].frac,
      `mark order inverted: ${JSON.stringify(drawn.map(m => [m.key, m.cm, m.frac]))}`);
  }
  // the water line keeps its place in that ranking too
  for (const m of s.marks) {
    if (m.cm >= s.value) assert.ok(m.frac <= s.surface, `${m.key} (${m.cm}) must not sit below the water line`);
    else assert.ok(m.frac >= s.surface, `${m.key} (${m.cm}) must not sit above the water line`);
  }
  assert.equal(s.flags.drought, true, '77 cm is below MNW 121');
  assert.ok(s.band, 'the normal range band spans MNW to MHW');
  assert.ok(s.band.top < s.band.bottom, 'with high water at the top of the box');
});
// ---------- rivers map (?rivers) ----------

const seedRivers = (app, list) => app.run(`(() => {
  fillDatalist(${JSON.stringify(list)});
  return riversOverview();
})()`);

// a grid of waters packed into a few degrees, so the placer runs out of room and
// has to spill — the crowded case is the one that used to corrupt labels
const crowd = (count, per = 3) => Array.from({ length: count * per }, (_, i) => {
  const w = Math.floor(i / per);
  return { n: `S${i}`, w: `W${String(w).padStart(2, '0')}`, km: i,
           la: 48.4 + (w % 8) * 0.55, lo: 7.4 + Math.floor(w / 8) * 0.62 };
});

test('riversOverview: counts every gauge, anchors only on the located ones', () => {
  const app = loadApp({ search: '?rivers' });
  // PEGELONLINE lists foreign gauges (Austrian Donau, Czech Elbe) without coordinates.
  // Folding that gap into the count would advertise a river as smaller than it opens.
  const out = seedRivers(app, [
    { n: 'A', w: 'DONAU', km: 1, la: 48.5, lo: 13.0 },
    { n: 'B', w: 'DONAU', km: 2, la: null, lo: null },
    { n: 'C', w: 'DONAU', km: 3, la: null, lo: null },
    { n: 'D', w: 'MOLDAU', km: 1, la: null, lo: null },
  ]);
  const donau = out.find(r => r.name === 'DONAU');
  assert.equal(donau.n, 3, 'every gauge counted, coordinates or not');
  assert.equal(donau.la, 48.5, 'anchored on the only gauge that has a position');
  const moldau = out.find(r => r.name === 'MOLDAU');
  assert.equal(moldau.n, 1, 'counted even with nothing to anchor on');
  assert.equal(moldau.la, null, 'and left unanchored rather than placed at 0,0');
});

const seedRiversPlate = (app, list, view = 'live') => app.run(`(() => {
  fillDatalist(${JSON.stringify(list)});
  viewMode = ${JSON.stringify(view)};
  const vm = riversViewModel();
  return { vm, html: renderRivers(vm) };
})()`);

test('riversViewModel: every water is either placed or spilled, counts conserved', () => {
  const app = loadApp({ search: '?rivers' });
  const list = crowd(40);
  const { vm, html } = seedRiversPlate(app, list);
  assert.ok(vm.placed.length > 0, 'something must reach the map');
  // the real invariant the old character-collision test was a proxy for:
  // nothing is silently dropped between the map and the index
  assert.equal(vm.placed.length + vm.spilled.length, vm.waters, 'placed + spilled = every water');
  assert.equal(vm.gauges, list.length, 'the gauge count is the whole list');
  const named = new Set([...vm.placed, ...vm.spilled].map(r => r.name));
  assert.equal(named.size, vm.waters, 'no water appears twice');
  assert.equal(vm.all.length, vm.waters, 'and the A–Z index carries all of them');
  assert.ok(html.includes('data-nav="river:W00"'), 'a mapped water links to its profile');
});

test('placeRiverLabels: no label overlaps another at any label cap', () => {
  const app = loadApp({ search: '?rivers' });
  app.run(`fillDatalist(${JSON.stringify(crowd(40))})`);
  for (const cap of [6, 14, 26]) {
    const placed = app.run(`placeRiverLabels(riversOverview(), ${cap}).placed`);
    assert.ok(placed.length <= cap, `cap ${cap} is respected`);
    // real bounding-box check, which the character grid could only approximate
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = app.run(`mapLabelBox(${placed[i].lx}, ${placed[i].ly}, ${JSON.stringify(placed[i].text)}, ${placed[i].anchor === 'end'})`);
        const b = app.run(`mapLabelBox(${placed[j].lx}, ${placed[j].ly}, ${JSON.stringify(placed[j].text)}, ${placed[j].anchor === 'end'})`);
        assert.equal(app.run(`boxHit(${JSON.stringify(a)}, ${JSON.stringify(b)})`), false,
          `cap ${cap}: "${placed[i].text}" overlaps "${placed[j].text}"`);
      }
    }
  }
});

test('renderRivers: the map projects Germany, not a squashed grid', () => {
  const app = loadApp({ search: '?rivers' });
  // a degree of longitude is ~0.63 of a degree of latitude at 51 N; ignoring
  // that is what flattened the character-grid map
  const scale = app.run('MAP_LON_SCALE');
  assert.ok(scale > 0.6 && scale < 0.65, `cos(51.15) ≈ 0.627, got ${scale}`);
  const h = app.run('MAP_H'), w = app.run('MAP_W');
  assert.ok(h > w, 'Germany comes out portrait, which also suits a phone');
  const { html } = seedRiversPlate(app, crowd(12));
  assert.ok(html.includes('<polygon points='), 'the border is one real polygon');
  assert.ok(html.includes('class="mdot"'), 'gauges cluster into dots');
  assert.ok(html.includes('30+'), 'the legend names the dot sizes');
});

test('riversViewModel: the A–Z index is the browsable list the map cannot be', () => {
  const app = loadApp({ search: '?rivers&view=list' });
  assert.equal(app.run('viewMode'), 'list', 'the index is its own URL state');
  const { vm, html } = seedRiversPlate(app, crowd(40), 'list');
  assert.equal(vm.tab, 'list');
  assert.deepEqual(vm.all.map(r => r.name), [...vm.all.map(r => r.name)].sort(), 'sorted A–Z');
  assert.ok(html.includes('<ol class="a-z">'), 'a real ordered list');
  assert.ok(html.includes('data-nav="river:W00"'));
  assert.ok(!html.includes('<polygon'), 'the map steps aside for the index');
  assert.equal(app.run(`navHref('cmd:rlist')`), '?rivers&view=list', 'the tab is a shareable link');
  assert.equal(app.run(`navHref('cmd:rmap')`), '?rivers');
});

test('rivers map: ?rivers boots into the map and --rivers switches into it', () => {
  const app = loadApp({ search: '?rivers' });
  assert.equal(app.run('mode'), 'rivers', '?rivers selects the map on load');
  assert.equal(app.run('viewMode'), 'live', 'the map has no sub-views');

  // ?rivers wins over ?river=, which wins over ?station=
  assert.equal(loadApp({ search: '?rivers&river=RHEIN&station=BONN' }).run('mode'), 'rivers');
  assert.equal(loadApp({ search: '?river=RHEIN&station=BONN' }).run('mode'), 'river');
  assert.equal(loadApp({ search: '?station=BONN' }).run('mode'), 'station');

  const cmd = loadApp({}).run(`parseCommand('--rivers')`);
  assert.equal(cmd.rivers, true, '--rivers parses as its own flag');
  assert.equal(cmd.unknownFlag, null, 'and is not mistaken for a typo of --river');
  // the singular must not be swallowed by the plural
  const one = loadApp({}).run(`parseCommand('--river RHEIN')`);
  assert.equal(one.river, 'RHEIN');
  assert.equal(one.rivers, false);
});

test('currentModeQuery: the share link follows whatever mode is actually on screen', () => {
  // used to hard-code ?station=<gauge> regardless of mode, so sharing from ?total,
  // ?rising, ?rivers or ?river= silently shared the last-viewed gauge instead
  assert.equal(loadApp({ search: '?station=BONN' }).run('currentModeQuery()'), '?station=BONN');
  assert.equal(loadApp({ search: '?station=KÖLN&view=years' }).run('currentModeQuery()'),
    '?station=' + encodeURIComponent('KÖLN') + '&view=years', 'umlaut-encoded, sub-view preserved');
  assert.equal(loadApp({ search: '?river=RHEIN' }).run('currentModeQuery()'), '?river=RHEIN');
  assert.equal(loadApp({ search: '?river=MÜRITZSEE&view=wave' }).run('currentModeQuery()'),
    '?river=' + encodeURIComponent('MÜRITZSEE') + '&view=wave');
  assert.equal(loadApp({ search: '?rivers' }).run('currentModeQuery()'), '?rivers');
  assert.equal(loadApp({ search: '?rising' }).run('currentModeQuery()'), '?rising');
  assert.equal(loadApp({ search: '?total' }).run('currentModeQuery()'), '?total');
  assert.equal(loadApp({ search: '?total&y=2024&m=5' }).run('currentModeQuery()'), '?total&y=2024&m=5', 'zoom level round-trips');
  assert.equal(loadApp({ search: '?total&y=2024&d=2024-05-12' }).run('currentModeQuery()'), '?total&y=2024&d=2024-05-12');

  // and it tracks a live mode switch, not just the URL a page happened to boot from
  const app = loadApp({ search: '?station=BONN' });
  app.run('switchTotal()');
  assert.equal(app.run('currentModeQuery()'), '?total', 'follows the switch into ?total');
  app.run('switchRising()');
  assert.equal(app.run('currentModeQuery()'), '?rising', 'and into ?rising');
});

test('a mode switch under a view transition renders once, inside the transition', () => {
  // every switch* and setView called scheduleRender() AND
  // startViewTransition(renderNow): two full renders, the second without a
  // DOM write (measured 2026-09-09) — and the frame render swapped the DOM
  // before the transition captured its "old" snapshot
  const app = loadApp({ search: '?station=BONN' });
  app.run(`
    globalThis.__renders = 0; globalThis.__inVt = 0;
    const realRender = render;
    render = () => { globalThis.__renders++; realRender(); };
    document.startViewTransition = cb => {
      globalThis.__inVt++; cb();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    };
    renderQueued = false;
  `);
  app.run('switchTotal()');
  assert.equal(app.run('globalThis.__inVt'), 1, 'the switch cross-fades');
  assert.equal(app.run('globalThis.__renders'), 1, 'and renders exactly once, inside it');
  assert.equal(app.run('renderQueued'), false, 'with no second render left queued on the frame');
  app.run('globalThis.__renders = 0; globalThis.__inVt = 0');
  app.run(`setView('years')`);   // wrong mode for the view: a no-op, nothing renders
  app.run('switchRising()');
  assert.equal(app.run('globalThis.__inVt'), 1);
  assert.equal(app.run('globalThis.__renders'), 1, 'the same holds for every global mode');
});

test('applyModeChrome: marks the active nav item, footer label matches the mode', () => {
  const rivers = loadApp({ search: '?rivers' });
  assert.equal(rivers.el('rivers-btn').className, 'on', 'the active item gets .on');
  assert.equal(rivers.el('rivers-btn').getAttribute('aria-current'), 'page');
  assert.equal(rivers.el('rising-btn').className, '', 'the other two stay plain');
  assert.equal(rivers.el('rising-btn').getAttribute('aria-current'), 'false');
  assert.equal(rivers.el('total-btn').className, '');
  assert.equal(rivers.el('footer-perma-label').textContent, 'rivers link:');

  const rising = loadApp({ search: '?rising' });
  assert.equal(rising.el('rising-btn').className, 'on');
  assert.equal(rising.el('footer-perma-label').textContent, 'rising link:');

  const total = loadApp({ search: '?total' });
  assert.equal(total.el('total-btn').className, 'on');
  assert.equal(total.el('footer-perma-label').textContent, 'total link:');

  // station mode: the station item is current, the three global views are not.
  // Station-mode boot never calls applyModeChrome() itself (the static markup's
  // default class is already correct there), so call it explicitly, same as the
  // "back button" test above does for the same reason.
  const station = loadApp({ search: '?station=BONN' });
  station.run('applyModeChrome()');
  for (const id of ['rivers-btn', 'rising-btn', 'total-btn']) {
    assert.equal(station.el(id).className, '', `${id} unmarked in station mode`);
    assert.equal(station.el(id).getAttribute('aria-current'), 'false');
  }
  assert.equal(station.el('home-btn').getAttribute('aria-current'), 'page');
  assert.equal(station.el('footer-perma-label').textContent, 'station link:');

  const river = loadApp({ search: '?river=RHEIN' });
  assert.equal(river.el('footer-perma-label').textContent, 'river link:');
});

test('applyTotalChrome: the tab title carries the zoom scope, so history entries differ', () => {
  const app = loadApp({ search: '?total' });
  const all = app.document.title;
  app.run('totalSetZoom(2024, null, null)');
  const year = app.document.title;
  app.run('totalSetZoom(2024, 4, null)');
  const month = app.document.title;
  app.run('totalSetZoom(2024, 4, 12)');
  const day = app.document.title;
  assert.equal(all, 'PEGEL://TOTAL · ALL');
  assert.equal(year, 'PEGEL://TOTAL · 2024');
  assert.equal(month, 'PEGEL://TOTAL · MAY 2024');
  assert.equal(day, 'PEGEL://TOTAL · MAY 2024 · 12');
  assert.equal(new Set([all, year, month, day]).size, 4, 'all four zoom levels are distinguishable');
});

test('boot: a deep link straight into a ?total month/day zoom titles the tab without crashing', () => {
  // applyTotalChrome runs at boot, before `state` (and originally MONTH_ABBR) exist —
  // a direct ?total&y=…&m=… / &d=… link used to be the only way to reach that code
  // path with totalMonth already set, so it is the one that would have caught the TDZ
  assert.equal(loadApp({ search: '?total&y=2024&m=5' }).document.title, 'PEGEL://TOTAL · MAY 2024');
  assert.equal(loadApp({ search: '?total&y=2024&d=2024-05-12' }).document.title, 'PEGEL://TOTAL · MAY 2024 · 12');
});

test('station nav item: names the way back in river and map mode', () => {
  // Neither view shows the station you came from, so without this the only way
  // back is remembering a name and typing it.
  for (const [search, where] of [['?rivers', 'the map'], ['?river=RHEIN', 'the river profile']]) {
    const app = loadApp({ search });
    const btn = app.run(`(() => {
      station = 'KÖLN';
      applyModeChrome();
      const b = document.getElementById('home-btn');
      return { hidden: b.hidden, text: b.textContent, title: b.title, nav: b.dataset.nav, href: b.href };
    })()`);
    assert.equal(btn.hidden, false, `shown on ${where}`);
    assert.equal(btn.text, '← KÖLN', `${where}: names its target, not a generic "home"`);
    assert.match(btn.title, /KÖLN/, `${where}: title names the target too`);
    assert.equal(btn.nav, 'KÖLN', `${where}: dispatches through the nav grammar`);
    assert.equal(btn.href, '?station=K%C3%96LN', `${where}: the href is honest`);
  }

  // on the gauge itself it is the current page, named plainly
  const station = loadApp({ search: '?station=BONN' });
  const self = station.run(`(() => {
    applyModeChrome();
    const b = document.getElementById('home-btn');
    return { hidden: b.hidden, text: b.textContent, current: b.getAttribute('aria-current') };
  })()`);
  assert.equal(self.hidden, false, 'always present in the nav');
  assert.equal(self.text, 'BONN');
  assert.equal(self.current, 'page');
});

test('back button: leaving the map redraws the station even if it never changed', () => {
  // switchStation used to bail out when the target matched the current station,
  // which left the map on screen and made the button look broken.
  const app = loadApp({ search: '?rivers' });
  const after = app.run(`(() => {
    const before = mode;
    switchStation(station, false);
    return { before, after: mode, station };
  })()`);
  assert.equal(after.before, 'rivers');
  assert.equal(after.after, 'station', 'the mode actually changes back');
  assert.equal(after.station, 'BONN', 'landing on the station the button named');
});

test('sceneModel: marks off the scale become margin arrows instead of being clipped', () => {
  const seed = (app, value) => app.run(`(() => {
    station = 'BONN';
    state.info = { water: { shortname: 'RHEIN' }, km: 654.8, latitude: 50.736, longitude: 7.108 };
    state.gauge = { currentMeasurement: { value: ${value}, timestamp: ${NOON}, stateMnwMhw: 'low' },
      characteristicValues: [
        { shortname: 'HHW', value: 1013, occurrences: ['1993-12-23'] },
        { shortname: 'NNW', value: 81, occurrences: ['2018-10-22'] },
        { shortname: 'MNW', value: 121 }, { shortname: 'MW', value: 290 }, { shortname: 'MHW', value: 680 },
      ] };
    state.archive = [];
    state.neighbors = [];
    const vm = stationViewModel();
    return { scene: vm.scene, html: renderStation(vm) };
  })()`);

  // low water: HHW 1013 sits far above the MHW-pinned scale, so it belongs in
  // the top margin rather than clipped off the chart
  const low = seed(loadApp({ now: NOON }), 77);
  assert.ok(low.scene.above.some(m => m.key === 'HHW'), 'HHW is reported above the box');
  assert.ok(low.html.includes('↑ HHW'), 'as an explicit up arrow');
  assert.ok(low.html.includes('1013'), 'carrying its value');
  assert.ok(low.html.includes('1993'), 'and the year it happened');

  // at the record level itself the scale grows to hold it, so no arrow is needed
  const high = seed(loadApp({ now: NOON }), 1013);
  assert.ok(high.scene.topCm > 1013, 'the flood scale makes room above the level');
  assert.equal(high.scene.above.some(m => m.key === 'HHW'), false, 'HHW is on the chart now');
  assert.equal(high.scene.flags.flood, true, 'and the scene knows it is a flood');

  // every label lives in an HTML gutter, so nothing can be clipped by a column count
  assert.ok(low.html.includes('class="gutter"'), 'labels sit on paper beside the drawing');
  for (const key of ['MHW', 'MW', 'MNW']) {
    assert.ok(low.html.includes(`<b>${key}</b>`), `${key} is named in full in the gutter`);
  }
});
// ---------- rising board ----------

// raw bulk-endpoint station entry, same shape the live API returns
const bulk = (uuid, n, w, value, cvs = [], state = null) => ({
  uuid, shortname: n, water: { shortname: w },
  timeseries: [{
    shortname: 'W',
    ...(value == null ? {} : { currentMeasurement: { timestamp: 'x', value, stateMnwMhw: state } }),
    characteristicValues: cvs.map(([shortname, value]) => ({ shortname, value, unit: 'cm' })),
  }],
});
const SPAN = [['MNW', 100], ['MHW', 400]];
// snapshot shard with a single usable day at `dayIdx`; a value may be a bare
// number or { v, t } to carry the job's tidal flag
const shardWith = (y, m, len, dayIdx, iso, values) => ({
  y, m,
  days: Array.from({ length: len }, (_, i) => i === dayIdx ? iso : null),
  stations: Object.fromEntries(Object.entries(values).map(([uuid, val]) => {
    const { v, t } = typeof val === 'object' ? val : { v: val };
    const arr = Array(len).fill(null);
    arr[dayIdx] = v;
    return [uuid, { n: uuid.toUpperCase(), w: 'X', v: arr, ...(t ? { t: 1 } : {}) }];
  })),
});

test('parseBulkStations: keeps live W stations with tidal flag, span and kind', () => {
  const app = loadApp({});
  const raw = [
    bulk('a', 'BONN', 'RHEIN', 76, [['MNW', 121], ['MHW', 680]], 'low'),
    bulk('b', 'HERBRUM', 'EMS', 250, [['MThw', 300], ['MTnw', 50]]),
    bulk('c', 'NO-MEASUREMENT', 'X', null),
    { uuid: 'd', shortname: 'NO-W', water: { shortname: 'X' }, timeseries: [{ shortname: 'Q' }] },
  ];
  const out = app.run(`parseBulkStations(${JSON.stringify(raw)})`);
  assert.equal(out.length, 2, 'stations without a live W value are dropped');
  assert.deepEqual(out[0], { uuid: 'a', n: 'BONN', w: 'RHEIN', v: 76, unit: 'cm', tidal: false, mnw: 121, mhw: 680, kind: 'low' });
  assert.equal(out[1].tidal, true, 'MThw marks the tidal gauge');
  assert.equal(out[1].mnw, null, 'a tidal gauge has no MNW span');
});

test('risingOverview: ranks by cm/day, excludes tidal, skips baseline-less stations', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString(); // exactly one day old → dayIdx 13 (Jan 14)
  const shard = shardWith(2026, 1, 31, 13, iso, { a: 100, b: 100, d: 100, f: { v: 100, t: 1 } });
  const raw = [
    bulk('a', 'UP', 'X', 120, SPAN),        // +20 cm/d
    bulk('b', 'DOWN', 'X', 90, SPAN),       // -10 cm/d
    bulk('c', 'TIDE', 'X', 500, [['MThw', 600]]), // excluded by its MThw mark
    bulk('d', 'FLAT', 'X', 100.4, SPAN),    // steady
    bulk('e', 'NEW', 'X', 200, SPAN),       // no snapshot entry → skipped silently
    bulk('f', 'ROTTERDAM', 'X', 300),       // no marks at all — excluded by the shard's t flag
  ];
  const d = app.run(`risingOverview(parseBulkStations(${JSON.stringify(raw)}), ${JSON.stringify(shard)}, ${NOON})`);
  assert.equal(d.noBaseline, false);
  assert.deepEqual(d.counts, { rising: 1, falling: 1, steady: 1, tidal: 2 });
  assert.equal(d.risers.length, 1);
  assert.equal(d.risers[0].n, 'UP');
  assert.equal(d.risers[0].cmPerDay.toFixed(1), '20.0');
  assert.equal(d.fallers[0].n, 'DOWN');
  assert.equal(d.fallers[0].cmPerDay.toFixed(1), '-10.0');
  assert.equal(d.baselineTs, NOON - 864e5);
});

test('risingOverview: a missed cron day does not double the rate', () => {
  const app = loadApp({ now: NOON });
  // the only usable capture is 3 days old — +30 cm since then is +10 cm/day
  const iso = new Date(NOON - 3 * 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 11, iso, { a: 100 });
  const raw = [bulk('a', 'UP', 'X', 130, SPAN)];
  const d = app.run(`risingOverview(parseBulkStations(${JSON.stringify(raw)}), ${JSON.stringify(shard)}, ${NOON})`);
  assert.equal(d.risers[0].cmPerDay.toFixed(1), '10.0');
});

test('risingOverview: RISING_FLAT boundary and a too-young capture', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 13, iso, { a: 100, b: 100 });
  const raw = [bulk('a', 'EDGE', 'X', 101, SPAN), bulk('b', 'UNDER', 'X', 100.9, SPAN)];
  const d = app.run(`risingOverview(parseBulkStations(${JSON.stringify(raw)}), ${JSON.stringify(shard)}, ${NOON})`);
  assert.deepEqual(d.counts, { rising: 1, falling: 0, steady: 1, tidal: 0 }, 'exactly 1 cm/d is rising, just under is steady');

  // a capture from 2 hours ago is "today", not a baseline
  const young = shardWith(2026, 1, 31, 14, new Date(NOON - 2 * 36e5).toISOString(), { a: 100 });
  const dy = app.run(`risingOverview(parseBulkStations(${JSON.stringify(raw)}), ${JSON.stringify(young)}, ${NOON})`);
  assert.equal(dy.noBaseline, true);
  assert.deepEqual(dy.live, { high: 0, low: 0, normal: 2, tidal: 0 }, 'live-only counts still render');
});

test('risingBadge: HIGH/LOW override the ETA, spanless stations get none', () => {
  const app = loadApp({});
  const badge = r => app.run(`risingBadge(${JSON.stringify(r)})`);
  assert.equal(badge({ mnw: 100, mhw: 400, v: 300, kind: 'normal', cmPerDay: 10 }).text, '→MHW ~10d');
  assert.equal(badge({ mnw: 100, mhw: 400, v: 150, kind: 'normal', cmPerDay: -10 }).text, '→MNW ~5d');
  assert.equal(badge({ mnw: 100, mhw: 400, v: 450, kind: 'high', cmPerDay: 10 }).text, 'HIGH');
  assert.equal(badge({ mnw: 100, mhw: 400, v: 90, kind: 'low', cmPerDay: -2 }).text, 'LOW');
  assert.equal(badge({ mnw: null, mhw: null, v: 300, kind: 'normal', cmPerDay: 50 }), null, 'no span, no badge');
  assert.equal(badge({ mnw: 100, mhw: 400, v: 399, kind: 'normal', cmPerDay: 0.001 }), null, 'an ETA beyond 99 days is noise, not a forecast');
});

// the plate renderers read state.rising (data + the shard the sparklines use),
// so every rising view-model test goes through the same seam the app does
function risingPlate(app, raw, shard, nowTs, lookback = 1) {
  return app.run(`(() => {
    mode = 'rising';
    const d = risingOverview(parseBulkStations(${JSON.stringify(raw)}), ${JSON.stringify(shard)}, ${nowTs}, ${lookback});
    state.rising = { data: d, snapshot: ${JSON.stringify(shard)}, error: null };
    const vm = risingViewModel();
    return { vm, html: renderRising(vm) };
  })()`);
}

test('risingViewModel: ranks, caps at the top 20, counts the overflow', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const values = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s${i}`, 100]));
  const shard = shardWith(2026, 1, 31, 13, iso, values);
  // 25 risers (overflow past the top 20), 4 fallers, 1 steady
  const raw = Array.from({ length: 30 }, (_, i) => {
    const v = i < 25 ? 110 + i : i < 29 ? 90 - i : 100;
    return bulk(`s${i}`, `ST${String(i).padStart(2, '0')}`, 'RIVER', v, SPAN);
  });
  const { vm } = risingPlate(app, raw, shard, NOON);
  assert.equal(vm.risers.length, 20, 'capped at the top 20');
  assert.equal(vm.counts.rising, 25);
  assert.equal(vm.moreRising, 5, 'the overflow is counted, not silently dropped');
  assert.equal(vm.risers[0].rank, 1);
  assert.equal(vm.risers[0].n, 'ST24', 'the fastest riser leads');
  assert.ok(vm.risers.every(r => r.dir === 'up'), 'risers are marked as rising');
  assert.ok(vm.fallers.every(r => r.dir === 'down'));
  // risers and fallers share one bar scale, so a steeper fall visibly outweighs
  // a gentler rise instead of both maxing out their own half of the board
  assert.equal(vm.fallers[0].pct, 100, 'the biggest absolute mover sets the scale');
  assert.equal(vm.risers[0].pct, 89, '+34 cm/d against the -38 cm/d leader');
  assert.ok([...vm.risers, ...vm.fallers].every(r => r.pct >= 0 && r.pct <= 100), 'bar widths stay in range');
});

test('renderRising: every row is a link carrying its rate, no COLS in sight', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 13, iso, { a: 100, b: 100 });
  const raw = [bulk('a', 'UP', 'RHEIN', 150, SPAN), bulk('b', 'DOWN', 'MAIN', 60, SPAN)];
  const { html } = risingPlate(app, raw, shard, NOON);
  assert.ok(html.includes('href="?station=UP"'), 'the gauge is an honest link');
  assert.ok(html.includes('data-nav="UP"'), 'and dispatches through the nav grammar');
  assert.ok(html.includes('href="?river=RHEIN"'), 'the river column links to its profile');
  assert.ok(html.includes('<ol class="board">'), 'a ranked list is a real ordered list');
  assert.match(html, /\+50\.0 cm\/d/, 'the rate is spelled out with its unit');
  assert.ok(html.includes('150 cm'), 'the absolute level rides along — new next to the ASCII board');
  assert.ok(html.includes('class="p-key"'), 'the legend is in the plate, not in a modal');
  assert.ok(html.includes('tidal gauges are excluded'), 'the caveat survives the redesign');
});

test('renderRising: the key names the sparkline and the rate bar it draws', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 13, iso, { a: 100, b: 100 });
  const raw = [bulk('a', 'UP', 'RHEIN', 150, SPAN), bulk('b', 'DOWN', 'MAIN', 60, SPAN)];
  const { html } = risingPlate(app, raw, shard, NOON);
  const board = html.slice(0, html.indexOf('<dl class="p-key">'));
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  // both marks are drawn in the board, so both have to be named in the key
  assert.ok(board.includes('class="b-spark"'), 'the board draws sparklines');
  assert.ok(board.includes('--pct:'), 'and a magnitude bar behind each rate');
  assert.ok(key.includes('class="b-spark lg-spark"'), 'the key shows the same spark mark');
  assert.ok(key.includes('class="lg-bar up"') && key.includes('class="lg-bar down"'),
    'and the bar in both directions');
  assert.ok(key.includes(app.run('T.risingSparkKey')), 'the spark is explained');
  assert.ok(key.includes(app.run('T.risingBarKey')), 'the bar is explained');
});

// WSV passes three waters through as raw tokens (NEUE_MAAS). Those read as their
// longname — ITTER_DIEMEL is "ITTER ZUR DIEMEL", so underscore-to-space would be
// wrong — while short codes stay codes and the shortname stays the identity.
test('waterLabel: only underscored waters swap, and only for display', () => {
  const app = loadApp({ now: NOON });
  const out = app.run(`(() => {
    fillWaters(['NEUE_MAAS', 'ITTER_DIEMEL', 'MLK'], { NEUE_MAAS: 'NEUE MAAS', ITTER_DIEMEL: 'ITTER ZUR DIEMEL' });
    return { neue: waterLabel('NEUE_MAAS'), itter: waterLabel('ITTER_DIEMEL'),
             mlk: waterLabel('MLK'), plain: waterLabel('RHEIN'), blank: waterLabel('') };
  })()`);
  assert.equal(out.neue, 'NEUE MAAS');
  assert.equal(out.itter, 'ITTER ZUR DIEMEL', 'the longname, not underscore-to-space');
  assert.equal(out.mlk, 'MLK', 'a short code stays a short code');
  assert.equal(out.plain, 'RHEIN');
  assert.equal(out.blank, '');

  const iso = new Date(NOON - 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 13, iso, { s0: 100 });
  const raw = [bulk('s0', 'ROTTERDAM', 'NEUE_MAAS', 140, SPAN)];
  const { html } = risingPlate(app, raw, shard, NOON);
  assert.ok(html.includes('>NEUE MAAS<'), 'the board row reads the display name');
  assert.ok(html.includes('data-nav="river:NEUE_MAAS"'), 'while the link still carries the identity');
});

// a quiet river is a real state, not a half-loaded view: without this the counts
// and the key sit either side of a gap that names nothing
test('renderRising: a baseline with nothing moving still says so', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const values = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`s${i}`, 100]));
  const shard = shardWith(2026, 1, 31, 13, iso, values);
  const raw = Array.from({ length: 6 }, (_, i) => bulk(`s${i}`, `ST${i}`, 'RIVER', 100, SPAN));
  const { vm, html } = risingPlate(app, raw, shard, NOON);
  assert.equal(vm.risers.length, 0, 'nobody rose');
  assert.equal(vm.fallers.length, 0, 'nobody fell');
  assert.equal(vm.counts.steady, 6, 'and the baseline was there all along');
  assert.ok(!html.includes('<ol class="board">'), 'no empty board list is drawn');
  assert.match(html, /Nothing moved/, 'the quiet is named instead of left blank');
});

test('renderRising: a hostile gauge name never reaches markup unescaped', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 13, iso, { a: 100 });
  const raw = [bulk('a', '"><img src=x onerror=1>', 'R<X', 150, SPAN)];
  const { html } = risingPlate(app, raw, shard, NOON);
  assert.ok(!html.includes('<img'), 'no injected element');
  assert.ok(!html.includes('R<X'), 'the river name is escaped too');
  assert.ok(html.includes('&lt;img'), 'it renders as visible text instead');
});

test('sparkPath: normalises per row, skips gaps, needs two points', () => {
  const app = loadApp();
  assert.equal(app.run('sparkPath([100])'), '', 'a single point is no shape');
  assert.equal(app.run('sparkPath([null, null])'), '', 'gaps alone are no shape');
  const p = app.run('sparkPath([100, 200], 60, 14)');
  assert.match(p, /^M/, 'starts with a move');
  assert.equal(p.split('L').length, 2, 'two points, one line segment');
  // the low value sits at the bottom of the box, the high at the top
  const ys = p.match(/[\d.]+ ([\d.]+)/g).map(s => parseFloat(s.split(' ')[1]));
  assert.ok(ys[0] > ys[1], 'a rising series draws upward (SVG y grows downward)');
  const gapped = app.run('sparkPath([100, null, 200])');
  assert.equal(gapped.split(/[ML]/).length - 1, 2, 'the null slot is skipped, not drawn as zero');
});

test('risingViewModel: without a baseline it carries the live counts and the reason', () => {
  const app = loadApp({ now: NOON });
  const raw = [bulk('a', 'A', 'X', 500, SPAN, 'high'), bulk('b', 'B', 'X', 90, SPAN, 'low'), bulk('c', 'C', 'X', 250, [['MThw', 300]])];
  const { vm, html } = risingPlate(app, raw, null, NOON);
  assert.equal(vm.noBaseline, true);
  assert.match(vm.reason, /no baseline yet/, 'names the missing piece');
  assert.deepEqual({ high: vm.live.high, low: vm.live.low, tidal: vm.live.tidal }, { high: 1, low: 1, tidal: 1 });
  assert.ok(html.includes('1 high') && html.includes('1 low') && html.includes('1 tidal'), 'live counts still render');
});

test('rising board: ?rising boots into it and --rising switches into it', () => {
  const app = loadApp({ search: '?rising' });
  assert.equal(app.run('mode'), 'rising', '?rising selects the board on load');
  assert.equal(app.run('viewMode'), 'live', 'the board has no sub-views');
  // ?rising wins over everything else
  assert.equal(loadApp({ search: '?rising&rivers&river=RHEIN&station=BONN' }).run('mode'), 'rising');

  const cmd = loadApp({}).run(`parseCommand('--rising')`);
  assert.equal(cmd.rising, true, '--rising parses as its own flag');
  assert.equal(cmd.unknownFlag, null);
  assert.equal(loadApp({}).run(`parseCommand('--river RHEIN')`).rising, false, 'the singular river flag is not mistaken for it');

  const sw = loadApp({ search: '?station=BONN' });
  sw.run(`runCommand('--rising')`);
  assert.equal(sw.run('mode'), 'rising', 'the REPL flag switches the mode');

  const back = loadApp({ search: '?rising' });
  back.run(`actOnGridTarget('BONN')`);
  assert.equal(back.run('mode'), 'station', 'a board row leads to its station');
  const entry = loadApp({ search: '?rivers' });
  entry.run(`actOnGridTarget('rising')`);
  assert.equal(entry.run('mode'), 'rising', "the map's entry link opens the board");
});

test('loadRising: bulk + snapshot happy path, and a missing snapshot is not an error', async () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const shard = shardWith(2026, 1, 31, 13, iso, { a: 100 });
  const raw = [bulk('a', 'UP', 'X', 120, SPAN)];
  app.run(`mode = 'rising'`);
  app.run(`getJson = async url => {
    if (url.includes('stations.json')) return ${JSON.stringify(raw)};
    if (url === 'archive/snapshots/2026-01.json') return ${JSON.stringify(shard)};
    throw new Error('404 ' + url);
  }`);
  await app.run('loadRising()');
  assert.equal(app.run('state.rising.error'), null);
  assert.equal(app.run('state.rising.data.risers[0].n'), 'UP');

  // snapshot 404s (fresh deploy, local checkout): degraded, not broken
  const bare = loadApp({ now: NOON });
  bare.run(`mode = 'rising'`);
  bare.run(`getJson = async url => {
    if (url.includes('stations.json')) return ${JSON.stringify(raw)};
    throw new Error('404 ' + url);
  }`);
  await bare.run('loadRising()');
  assert.equal(bare.run('state.rising.error'), null);
  assert.equal(bare.run('state.rising.data.noBaseline'), true);
});

test('loadRising: early in a month the baseline comes from the previous shard', async () => {
  const feb1 = Date.UTC(2026, 1, 1, 12);
  const app = loadApp({ now: feb1 });
  // current month: only a 2h-old capture; previous month: yesterday's
  const cur = shardWith(2026, 2, 28, 0, new Date(feb1 - 2 * 36e5).toISOString(), { a: 115 });
  const prev = shardWith(2026, 1, 31, 30, new Date(feb1 - 864e5).toISOString(), { a: 100 });
  app.run(`mode = 'rising'`);
  app.run(`getJson = async url => {
    if (url.includes('stations.json')) return ${JSON.stringify([bulk('a', 'UP', 'X', 120, SPAN)])};
    if (url === 'archive/snapshots/2026-02.json') return ${JSON.stringify(cur)};
    if (url === 'archive/snapshots/2026-01.json') return ${JSON.stringify(prev)};
    throw new Error('404 ' + url);
  }`);
  await app.run('loadRising()');
  assert.equal(app.run('state.rising.data.baselineTs'), feb1 - 864e5, 'January 31 is the baseline');
  assert.equal(app.run('state.rising.data.risers[0].cmPerDay').toFixed(1), '20.0');
});

// ---------- rising board: the 7-day lookback ----------

// the timestamp the daily snapshot cron writes for that day (the Aug 13-19
// backfill slots carry exactly this 11:30Z shape)
const capture = (y, m, d) => new Date(Date.UTC(y, m - 1, d, 11, 30)).toISOString();
// snapshot shard with several captured days: `days` maps day index -> iso,
// `values` maps uuid -> { <day index>: cm } (plus t: 1 for the tidal flag)
const shardOf = (y, m, len, days, values) => ({
  y, m,
  days: Array.from({ length: len }, (_, i) => days[i] || null),
  stations: Object.fromEntries(Object.entries(values).map(([uuid, slots]) => {
    const v = Array(len).fill(null);
    for (const [i, cm] of Object.entries(slots)) if (i !== 't') v[+i] = cm;
    return [uuid, { n: uuid.toUpperCase(), w: 'X', v, ...(slots.t ? { t: 1 } : {}) }];
  })),
});
// Jan 7..15 2026 captured daily, NOON = Jan 15 12:00 → yesterday is index 13
const JAN_DAYS = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i + 6, capture(2026, 1, i + 7)]));

test('risingBaselineIndex: 1D takes the newest capture, 7D aims at the day a week back', () => {
  const app = loadApp({ now: NOON });
  const full = shardOf(2026, 1, 31, JAN_DAYS, { a: {} });
  const idx = (shard, n) => app.run(`risingBaselineIndex(${JSON.stringify(shard)}, ${NOON}, ${n})`);
  assert.equal(app.run(`newestUsableDayIndex(${JSON.stringify(full)}, ${NOON})`), 13,
    "today's own capture is half an hour old — yesterday's is the baseline");
  assert.equal(idx(full, 1), 13, 'the 1-day view is unchanged: the newest usable capture');
  assert.equal(idx(full, 7), 7,
    'Jan 8 — the capture nearest 7×24h back, not seven slots back from the newest (which would be Jan 7, eight days out)');

  // the cron missed that day: the nearest capture on either side wins
  const gap = shardOf(2026, 1, 31, { ...JAN_DAYS, 7: null }, { a: {} });
  assert.equal(idx(gap, 7), 8, 'Jan 9 (6.0 days) beats Jan 7 (8.0 days) by half a day');
  assert.equal(idx(gap, 1), 13, 'the 1-day baseline is untouched by a hole a week back');

  // a young archive has nothing a week back — the view says so instead of
  // passing a three-day-old capture off as a week
  const young = shardOf(2026, 1, 31, { 11: capture(2026, 1, 12) }, { a: {} });
  assert.equal(idx(young, 1), 11);
  assert.equal(idx(young, 7), -1, 'three days back is not "a week ago"');
});

test('mergeSnapshotShards: two months as one day axis, padded and tidal-flag preserving', () => {
  const app = loadApp({});
  const jul = shardOf(2026, 7, 31, { 30: capture(2026, 7, 31) }, { a: { 30: 100 }, b: { 30: 50, t: 1 } });
  const aug = shardOf(2026, 8, 31, { 0: capture(2026, 8, 1) }, { a: { 0: 110 }, c: { 0: 7 } });
  const m = app.run(`mergeSnapshotShards(${JSON.stringify(jul)}, ${JSON.stringify(aug)})`);
  assert.equal(m.days.length, 62, 'July then August, one continuous day axis');
  assert.deepEqual([m.days[30], m.days[31]], [capture(2026, 7, 31), capture(2026, 8, 1)]);
  assert.equal(m.stations.a.v.length, 62);
  assert.deepEqual([m.stations.a.v[30], m.stations.a.v[31]], [100, 110]);
  assert.equal(m.stations.b.v[31], null, 'a station missing from August keeps null slots there');
  assert.equal(m.stations.b.t, 1, "the snapshot job's tidal flag survives the merge");
  assert.equal(m.stations.c.v[30], null, 'a station new in August has no July values');
  assert.deepEqual([m.y, m.m], [2026, 8], 'the merged shard is named after the newer month');
  assert.equal(app.run(`mergeSnapshotShards(null, ${JSON.stringify(aug)}).days.length`), 31, 'a missing half is not a merge');
  assert.equal(app.run(`mergeSnapshotShards(${JSON.stringify(jul)}, null).days.length`), 31);
});

test('risingOverview: the 7-day view normalises over the real span and skips week-less stations', () => {
  const app = loadApp({ now: NOON });
  const shard = shardOf(2026, 1, 31, JAN_DAYS, {
    a: { 7: 100, 13: 160 }, // +70 over the week, +10 since yesterday
    b: { 13: 200 },         // no slot a week back — rankable in 1D only
  });
  const raw = [bulk('a', 'WEEK', 'X', 170, SPAN), bulk('b', 'FRESH', 'X', 220, SPAN)];
  const over = n => app.run(`risingOverview(parseBulkStations(${JSON.stringify(raw)}), ${JSON.stringify(shard)}, ${NOON}, ${n})`);

  const d1 = over(1);
  assert.deepEqual(d1.risers.map(r => r.n), ['FRESH', 'WEEK'], 'both rank against yesterday');
  assert.equal(d1.lookbackDays, 1);

  const d7 = over(7);
  assert.deepEqual(d7.risers.map(r => r.n), ['WEEK'], 'the station without a week-old slot is skipped, not zeroed');
  assert.deepEqual(d7.counts, { rising: 1, falling: 0, steady: 0, tidal: 0 }, 'and counts in no bucket at all');
  assert.equal(d7.elapsedDays.toFixed(2), '7.02', 'the span is the real one: 7 days plus the half hour of capture drift');
  assert.equal(d7.risers[0].cmPerDay.toFixed(1), '10.0', '70 cm over 7.02 days, not 70 cm/day');
  assert.equal(d7.risers[0].deltaCm, 70, 'the row also carries the whole span in centimetres');
  assert.equal(d7.baselineTs, Date.parse(capture(2026, 1, 8)));
  assert.equal(d7.lookbackDays, 7);
});

test('risingViewModel: the 7-day view carries the span it really measured', () => {
  const shard = shardOf(2026, 1, 31, { ...JAN_DAYS, 7: null }, { a: { 8: 105, 13: 160 } });
  const raw = [bulk('a', 'WEEK', 'RHEIN', 170, SPAN)];
  const app = loadApp({ now: NOON });
  const { vm, html } = risingPlate(app, raw, shard, NOON, 7);
  assert.equal(vm.elapsedDays.toFixed(1), '6.0', 'the missed Jan 8 leaves a six-day span');
  assert.ok(html.includes('Δ6.0 d back'), 'the header states the real span, not the nominal seven');
  assert.equal(vm.risers[0].deltaCm, 65, 'the row carries the centimetres of the whole span');
  assert.ok(html.includes('(+65 cm)'), 'and prints them next to the rate');
  assert.ok(html.includes('+10.8 cm/d'), '65 cm over 6.02 days');
  assert.ok(vm.risers[0].spark.length > 1, 'the row gets its 7-day shape from the same shard');
});

test('risingViewModel: without a week-old baseline the empty state names the week', () => {
  const app = loadApp({ now: NOON });
  const shard = shardOf(2026, 1, 31, { 11: capture(2026, 1, 12) }, { a: { 11: 100 } });
  const raw = [bulk('a', 'A', 'X', 500, SPAN, 'high'), bulk('b', 'B', 'X', 90, SPAN, 'low')];
  const { vm, html } = risingPlate(app, raw, shard, NOON, 7);
  assert.equal(vm.noBaseline, true);
  assert.match(vm.reason, /a week back/, 'the empty state is about the week, not the day');
  assert.ok(html.includes('1-day view'), 'and points at the view that does work');
  assert.ok(html.includes('1 high') && html.includes('1 low'), 'live counts still render');
});

test('loadRising: the 7-day baseline crosses into the previous month\'s shard', async () => {
  const aug5 = Date.UTC(2026, 7, 5, 12);
  const jul = shardOf(2026, 7, 31, Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i + 24, capture(2026, 7, i + 25)])),
    { a: { 28: 100, 30: 150 } });
  const aug = shardOf(2026, 8, 31, Object.fromEntries(Array.from({ length: 4 }, (_, i) => [i, capture(2026, 8, i + 1)])),
    { a: { 0: 160, 1: 162, 2: 165, 3: 168 } });
  const raw = [bulk('a', 'UP', 'X', 170, SPAN)];
  const stub = `getJson = async url => {
    globalThis.__fetched.push(url);
    if (url.includes('stations.json')) return ${JSON.stringify(raw)};
    if (url === 'archive/snapshots/2026-08.json') return ${JSON.stringify(aug)};
    if (url === 'archive/snapshots/2026-07.json') return ${JSON.stringify(jul)};
    throw new Error('404 ' + url);
  }`;

  const week = loadApp({ now: aug5, search: '?rising&d7' });
  week.run('globalThis.__fetched = []');
  week.run(stub);
  await week.run('loadRising()');
  assert.equal(week.run('state.rising.error'), null);
  assert.equal(week.run('state.rising.data.baselineTs'), Date.parse(capture(2026, 7, 29)),
    'July 29 is the baseline, seven days back across the month boundary');
  assert.equal(week.run('state.rising.data.risers[0].cmPerDay').toFixed(1), '10.0', '70 cm over 7.02 days');
  assert.equal(week.run('state.rising.data.risers[0].deltaCm'), 70);
  assert.deepEqual(week.run('globalThis.__fetched').filter(u => u.includes('snapshots')),
    ['archive/snapshots/2026-08.json', 'archive/snapshots/2026-07.json'], 'the current shard first, the previous one only because the week reaches into it');
  await week.run('loadRising()');
  assert.deepEqual(week.run('globalThis.__fetched').filter(u => u.includes('snapshots')).length, 2,
    'the auto-refresh reuses both cached shards');

  // the 1-day path on the same day never touches the previous shard
  const day = loadApp({ now: aug5, search: '?rising' });
  day.run('globalThis.__fetched = []');
  day.run(stub);
  await day.run('loadRising()');
  assert.equal(day.run('state.rising.data.baselineTs'), Date.parse(capture(2026, 8, 4)));
  assert.equal(day.run('state.rising.data.risers[0].cmPerDay').toFixed(1), '2.0');
  assert.deepEqual(day.run('globalThis.__fetched').filter(u => u.includes('snapshots')), ['archive/snapshots/2026-08.json']);
});

test('rising board: the 1D/7D toggle rides the URL and sits on the board', () => {
  // the lookback chips are rendered by the board itself, above the ranking
  const chips = app => app.run(`(() => {
    state.rising = { data: { lookbackDays: risingDays, noBaseline: true,
      live: { high: 0, low: 0, normal: 0, tidal: 0 } }, error: null };
    return renderRising(risingViewModel());
  })()`);
  const boot = loadApp({ search: '?rising&d7' });
  assert.equal(boot.run('risingDays'), 7, '?rising&d7 boots into the week view');
  assert.equal(boot.run('currentModeQuery()'), '?rising&d7', 'and shares as that link');
  assert.equal(boot.el('station-link').textContent, '?rising&d7');
  assert.equal(boot.document.title, 'PEGEL://RISING · 7D', 'the tab says which board this is');
  const bootHtml = chips(boot);
  assert.ok(bootHtml.includes('href="?rising" data-nav="cmd:rd:1"'), '1D is a real link');
  assert.ok(bootHtml.includes('class="on" href="?rising&amp;d7" data-nav="cmd:rd:7"'), 'the active lookback is lit');

  const plain = loadApp({ search: '?rising' });
  assert.equal(plain.run('risingDays'), 1, 'the default stays 1D');
  assert.equal(plain.run('currentModeQuery()'), '?rising');
  assert.ok(chips(plain).includes('class="on" href="?rising" data-nav="cmd:rd:1"'));
  plain.run(`state.rising = { data: { noBaseline: true }, error: null }`);
  plain.run(`runGridCmd('rd:7')`);
  assert.equal(plain.run('currentModeQuery()'), '?rising&d7', 'flipping the chip rewrites the link');
  assert.equal(plain.run('state.rising'), null, 'and drops the board built on the other baseline');
  assert.ok(chips(plain).includes('class="on" href="?rising&amp;d7" data-nav="cmd:rd:7"'));
  plain.run('risingSetDays(1)');
  assert.equal(plain.run('currentModeQuery()'), '?rising');
  plain.run('risingSetDays(3)');
  assert.equal(plain.run('risingDays'), 1, 'only the two offered lookbacks are reachable');

  // entering the board from a station carries the current lookback into the URL
  const from = loadApp({ search: '?station=BONN' });
  from.run('risingDays = 7; switchRising()');
  assert.equal(from.run('currentModeQuery()'), '?rising&d7');
});

test('loadRising: a hard bulk failure reports, switching away mid-fetch discards', async () => {
  const app = loadApp({ now: NOON });
  app.run(`mode = 'rising'`);
  app.run(`getJson = async () => { throw new Error('WSV down'); }`);
  await app.run('loadRising()');
  assert.match(app.run('state.rising.error'), /WSV down/);

  const away = loadApp({ now: NOON });
  away.run(`mode = 'rising'`);
  away.run(`getJson = async url => url.includes('stations.json') ? [] : (() => { throw new Error('404'); })()`);
  await away.run(`(() => { const p = loadRising(); mode = 'station'; return p; })()`);
  assert.equal(away.run('state.rising'), null, 'a stale response never lands in another mode');
});

// ---------- total overview (?total) ----------

// 7 rivers with fixed per-day sums (2nd field) and net deltas (3rd field):
// R1..R5 become the bands, R6+R7 fold into OTHER. Two overview years (2024
// leap, 2025 current). Per-month deltas across all rivers net to +11.
const TOTAL_RIVERS = [['R1', 700, 12], ['R2', 600, -6], ['R3', 500, 4], ['R4', 400, 0],
  ['R5', 300, 2], ['R6', 200, -2], ['R7', 100, 1]];

const totalOverviewFix = (() => {
  const rivers = {}, diff = {};
  for (const [name, v, dv] of TOTAL_RIVERS) { rivers[name] = Array(24).fill(v); diff[name] = Array(24).fill(dv); }
  rivers.R1[13] = null; diff.R1[13] = null; // Feb 2025: R1 has no data
  return { generated: 'g-ov', fromYear: 2024, months: 24, currentYear: 2025, excludedStations: 68, rivers, diff };
})();

const totalShardFix = (() => {
  const rivers = {};
  TOTAL_RIVERS.forEach(([name, val, dval], i) => {
    rivers[name] = { v: Array(365).fill(val), n: Array(365).fill(i + 1),
      dv: Array(365).fill(dval), dn: Array(365).fill(i + 1) };
  });
  rivers.R1.v[130] = null; rivers.R1.n[130] = null; // May 11: R1 silent
  rivers.R1.dv[130] = null; rivers.R1.dn[130] = null;
  return { y: 2025, generated: 'g-25', provisionalFrom: 300, rivers };
})();

const seedTotal = (app, zoom = 'null, null, null') => app.run(`(() => {
  state.total = { overview: ${JSON.stringify(totalOverviewFix)}, top: totalTopRivers(${JSON.stringify(totalOverviewFix)}), error: null };
  totalShardCache.set(2025, ${JSON.stringify(totalShardFix)});
  [totalYear, totalMonth, totalDay] = [${zoom}];
  const vm = totalPlateModel();
  return { vm, html: renderTotal(vm), level: vm.level };
})()`);

test('totalTopRivers: fixed all-time ranking, exactly K bands', () => {
  const app = loadApp({ search: '?total' });
  assert.deepEqual(app.run(`totalTopRivers(${JSON.stringify(totalOverviewFix)})`), ['R1', 'R2', 'R3', 'R4', 'R5']);
});

test('total bars: bands stack to the column total, OTHER folds the tail', () => {
  const app = loadApp({ search: '?total' });
  const out = app.run(`(() => {
    const ov = ${JSON.stringify(totalOverviewFix)};
    const top = totalTopRivers(ov);
    const years = totalYearBars(ov, top);
    const months = totalMonthBars(ov, top, 2025);
    const days = totalDayBars(${JSON.stringify(totalShardFix)}, top, 2025, 4);
    return { years, months, days };
  })()`);
  assert.equal(out.years.length, 2);
  assert.equal(out.years[0].total, 2800, '2024: all seven rivers, every month');
  assert.equal(out.years[0].bands.at(-1).name, 'OTHER');
  assert.equal(out.years[0].bands.at(-1).v, 300, 'OTHER = R6 + R7');
  assert.equal(out.years[0].cmd, 'cmd:ty:2024');
  // 2025: R1's null February must not drag its yearly mean down
  assert.equal(out.years[1].bands[0].v, 700, 'mean over the non-null months only');
  assert.equal(out.months.length, 12);
  assert.equal(out.months[1].bands[0].v, 0, 'R1 contributes nothing to its null month');
  assert.equal(out.months[1].total, 2100);
  assert.equal(out.months[4].cmd, 'cmd:tm:2025:4');
  assert.equal(out.days.length, 31, 'May has 31 day bars');
  assert.equal(out.days[11].cmd, 'cmd:td:2025:4:12');
  assert.equal(out.days[10].total, 2100, 'May 11: R1 silent');
  assert.equal(out.days[11].total, 2800);
});

test('totalDayBreakdown: full ranked list, shares and the provisional flag', () => {
  const app = loadApp({ search: '?total' });
  const bd = app.run(`totalDayBreakdown(${JSON.stringify(totalShardFix)}, 2025, 4, 12)`);
  assert.equal(bd.rows.length, 7);
  assert.deepEqual(bd.rows.map(r => r.name), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'], 'sorted by sum, desc');
  assert.equal(bd.total, 2800);
  assert.equal(bd.gauges, 1 + 2 + 3 + 4 + 5 + 6 + 7);
  assert.ok(Math.abs(bd.rows.reduce((a, r) => a + r.v / bd.total, 0) - 1) < 1e-9, 'shares sum to 1');
  assert.equal(bd.provisional, false);
  const prov = app.run(`totalDayBreakdown(${JSON.stringify(totalShardFix)}, 2025, 10, 7)`);
  assert.equal(prov.provisional, true, 'day 310 sits past provisionalFrom 300');
  const gap = app.run(`totalDayBreakdown(${JSON.stringify(totalShardFix)}, 2025, 4, 11)`);
  assert.equal(gap.rows.length, 6, 'a silent river leaves the list, not a zero row');
});

test('humanizeSum: metres, then kilometres', () => {
  const app = loadApp({ search: '?total' });
  assert.equal(app.run('humanizeSum(4200)'), '42m');
  assert.equal(app.run('humanizeSum(1000000)'), '10.0km');
});

test('humanizeDiff: always signed, cm-fine below a metre', () => {
  const app = loadApp({ search: '?total' });
  assert.equal(app.run('humanizeDiff(0)'), '+0cm');
  assert.equal(app.run('humanizeDiff(-42)'), '-42cm');
  assert.equal(app.run('humanizeDiff(431)'), '+4.3m');
  assert.equal(app.run('humanizeDiff(-25000)'), '-250m');
  assert.equal(app.run('humanizeDiff(-1234567)'), '-12.3km');
});

test('total diff bars: net change summed across rivers, signs preserved', () => {
  const app = loadApp({ search: '?total&diff' });
  const out = app.run(`(() => {
    const ov = ${JSON.stringify(totalOverviewFix)};
    return {
      years: totalDiffYearBars(ov),
      months: totalDiffMonthBars(ov, 2025),
      days: totalDiffDayBars(${JSON.stringify(totalShardFix)}, 2025, 4),
    };
  })()`);
  assert.equal(out.years.length, 2);
  assert.equal(out.years[0].v, 132, '2024: 12 months × net +11');
  assert.equal(out.years[0].cmd, 'cmd:ty:2024');
  assert.equal(out.years[1].v, 120, "2025: R1's null February drops its +12");
  assert.equal(out.months[1].v, -1, 'Feb 2025 without R1 nets negative');
  assert.equal(out.months[4].cmd, 'cmd:tm:2025:4');
  assert.equal(out.days.length, 31, 'May has 31 day bars');
  assert.equal(out.days[10].v, -1, 'May 11: R1 silent, the rest nets negative');
  assert.equal(out.days[11].v, 11);
  assert.equal(out.days[11].cmd, 'cmd:td:2025:4:12');
});

test('totalDiffDayBreakdown: risers first, paired-gauge counts, signs kept', () => {
  const app = loadApp({ search: '?total&diff' });
  const bd = app.run(`totalDiffDayBreakdown(${JSON.stringify(totalShardFix)}, 2025, 4, 12)`);
  assert.deepEqual(bd.rows.map(r => r.name), ['R1', 'R3', 'R5', 'R7', 'R4', 'R6', 'R2'], 'sorted by delta, desc');
  assert.equal(bd.total, 11);
  assert.equal(bd.pairs, 1 + 2 + 3 + 4 + 5 + 6 + 7);
  assert.equal(bd.provisional, false);
  const gap = app.run(`totalDiffDayBreakdown(${JSON.stringify(totalShardFix)}, 2025, 4, 11)`);
  assert.equal(gap.rows.length, 6, 'a silent river leaves the list, not a zero row');
});

test('boot: ?total&diff routes and the deep link round-trips', () => {
  const app = loadApp({ search: '?total&diff&y=2024&d=2024-05-12' });
  assert.equal(app.run('mode'), 'total');
  assert.equal(app.run('totalDiff'), true);
  assert.equal(app.run('totalQuery()'), '?total&diff&y=2024&d=2024-05-12');
  assert.equal(loadApp({ search: '?total' }).run('totalDiff'), false, 'sum stays the default');
  const rt = loadApp({ search: '?total' });
  const q = rt.run(`(() => {
    totalSyncFromUrl(new URLSearchParams('?total&diff&y=2024&m=5'));
    return totalQuery();
  })()`);
  assert.equal(q, '?total&diff&y=2024&m=5');
});

test('tsum/tdiff: the grid command flips the metric and rewrites the URL', () => {
  const app = loadApp({ search: '?total' });
  app.run(`runGridCmd('tdiff')`);
  assert.equal(app.run('totalDiff'), true);
  assert.equal(app.run('totalQuery()'), '?total&diff');
  app.run(`runGridCmd('tsum')`);
  assert.equal(app.run('totalDiff'), false);
  assert.equal(app.run('totalQuery()'), '?total');
});

const seedTotalDiff = (app, zoom = 'null, null, null', overview = totalOverviewFix, shard = totalShardFix) => app.run(`(() => {
  totalDiff = true;
  state.total = { overview: ${JSON.stringify(overview)}, top: totalTopRivers(${JSON.stringify(overview)}), error: null };
  totalShardCache.set(2025, ${JSON.stringify(shard)});
  [totalYear, totalMonth, totalDay] = [${zoom}];
  const vm = totalPlateModel();
  return { vm, html: renderTotal(vm), level: vm.level };
})()`);

test('renderTotal diff: diverging bars around a labelled zero, rivers linked', () => {
  const all = seedTotalDiff(loadApp({ search: '?total&diff' }));
  assert.equal(all.level, 'all');
  assert.ok(all.html.includes('href="?total&amp;diff&amp;y=2024"'), 'a year bar is a real link that keeps Δ');
  // 2024 nets +132, 2025 +120 — both positive, so both sit above the zero line
  assert.ok(all.vm.bars.every(b => b.frac > 0), 'the fixture rises in both years');
  assert.ok(all.html.includes('class="db rose"'), 'rising bars are marked as risen');
  assert.ok(all.html.includes('>0</text>'), 'the zero line is labelled');
  // The class is only a colour. What makes the direction survive greyscale is
  // the pattern fill on THE BAR — this test used to pass on the class name alone
  // while no hatch existed at all, and a plain includes() would now pass on the
  // legend's own swatch instead, so match the rect and read its fill.
  assert.ok(/<rect[^>]*fill="url\(#tb-rose\)"[^>]*class="db rose"/.test(all.html), 'the rising BAR carries the hatch');
  assert.ok(all.html.includes('id="tb-rose"'), 'and that pattern is defined on the plate');
  assert.ok(all.html.includes('the summed stage rose that day'), 'the Δ view names its rise mark');
  assert.ok(all.html.includes('>it fell<'), 'and its fall mark');

  const month = seedTotalDiff(loadApp({ search: '?total&diff' }), '2025, 4, null');
  assert.equal(month.level, 'month');
  assert.ok(month.html.includes('href="?total&amp;diff&amp;y=2025&amp;d=2025-05-12"'), 'a day bar deep-links');
  assert.ok(month.html.includes('class="db fell"'), 'falling days are marked as fallen');
  assert.ok(/<rect[^>]*fill="url\(#tb-fell\)"[^>]*class="db fell"/.test(month.html), 'the falling BAR is hatched the other way');
  assert.ok(month.html.includes('id="tb-fell"'), 'and that pattern is defined too');

  const day = seedTotalDiff(loadApp({ search: '?total&diff' }), '2025, 4, 12');
  assert.equal(day.level, 'day');
  assert.ok(day.html.includes('href="?river=R1"'), 'ranked rows link to their river');
  assert.ok(day.html.includes('paired'), 'the paired-gauge caveat is on screen');
  assert.ok(day.html.includes('never counts'), 'and the reason it matters');
});

test('renderTotal diff: data built before the diff series degrades to a note', () => {
  const { diff, ...ovNoDiff } = totalOverviewFix;
  const preDiff = seedTotalDiff(loadApp({ search: '?total&diff' }), 'null, null, null', ovNoDiff);
  assert.equal(preDiff.level, 'missing');
  assert.ok(preDiff.html.includes('not built yet'));
  const shardNoDv = JSON.parse(JSON.stringify(totalShardFix));
  for (const rv of Object.values(shardNoDv.rivers)) { delete rv.dv; delete rv.dn; }
  const oldShard = seedTotalDiff(loadApp({ search: '?total&diff' }), '2025, 4, null', totalOverviewFix, shardNoDv);
  assert.equal(oldShard.level, 'missing');
});

test('totalPlateModel: every level carries its zoom links and its crumb trail', () => {
  const all = seedTotal(loadApp({ search: '?total' }));
  assert.equal(all.level, 'all');
  assert.ok(all.html.includes('href="?total&amp;y=2024"'), 'year bars are links');
  assert.deepEqual(all.vm.crumbs.map(c => c.label), ['ALL']);
  assert.equal(all.vm.crumbs[0].current, true, 'the top level is where we are');

  const year = seedTotal(loadApp({ search: '?total' }), '2025, null, null');
  assert.equal(year.level, 'year');
  assert.ok(year.html.includes('href="?total&amp;y=2025&amp;m=5"'), 'month bars are links');
  assert.deepEqual(year.vm.crumbs.map(c => c.label), ['ALL', '2025']);

  const month = seedTotal(loadApp({ search: '?total' }), '2025, 4, null');
  assert.equal(month.level, 'month');
  assert.ok(month.html.includes('href="?total&amp;y=2025&amp;d=2025-05-12"'), 'day bars deep-link');
  assert.deepEqual(month.vm.crumbs.map(c => c.label), ['ALL', '2025', 'MAY']);

  const day = seedTotal(loadApp({ search: '?total' }), '2025, 4, 12');
  assert.equal(day.level, 'day');
  assert.ok(day.html.includes('href="?river=R1"'), 'ranked rows link to rivers');
  assert.ok(!day.html.includes('href="?river=OTHER"'), 'OTHER is a band, never a river link');
  assert.deepEqual(day.vm.crumbs.map(c => c.label), ['ALL', '2025', 'MAY', '12']);
});

test('renderTotal: every band carries a hatch as well as a colour', () => {
  const all = seedTotal(loadApp({ search: '?total' }));
  // five named bands + OTHER, each with its own pattern — meaning never rides
  // on hue alone, so the chart survives greyscale and colour blindness
  assert.equal(all.vm.bands.length, 6);
  assert.equal(all.vm.bands.at(-1).name, 'OTHER');
  const pats = all.vm.bands.map(b => b.pattern);
  assert.equal(new Set(pats).size, 6, 'every band has a distinct hatch');
  for (const p of pats) assert.ok(all.html.includes(`id="tb-${p}"`), `${p} pattern is defined`);
  assert.ok(all.html.includes('url(#tb-solid)'), 'and actually used as a fill');
  assert.ok(all.html.includes('greyscale'), 'the legend says why the hatching is there');
  // legend shares are computed over the whole visible range, not one column
  assert.ok(all.vm.bands.every(b => b.pct >= 0 && b.pct <= 100));
  assert.ok(Math.abs(all.vm.bands.reduce((a, b) => a + b.pct, 0) - 100) <= 2, 'shares add up');
});

test('renderTotal: the day breakdown ranks every river that reported', () => {
  const day = seedTotal(loadApp({ search: '?total' }), '2025, 4, 12');
  const rows = day.vm.breakdown.rows;
  assert.equal(rows.length, 7, 'no truncation — the plate has room the 84 columns did not');
  assert.deepEqual(rows.map(r => r.name), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']);
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[0].pct, 100, 'the biggest sets the bar scale');
  assert.equal(rows.reduce((a, r) => a + r.share, 0), 100, 'shares are whole percents of the day');
  assert.ok(day.html.includes('×1'), 'the gauge count per river rides along');
});

test('boot: ?total routes by deep link, day clamped to the real month length', () => {
  assert.equal(loadApp({ search: '?total' }).run('mode'), 'total');
  assert.equal(loadApp({ search: '?total' }).run('totalYear'), null);
  const y = loadApp({ search: '?total&y=2024' });
  assert.equal(y.run('totalYear'), 2024);
  assert.equal(y.run('totalMonth'), null);
  const d = loadApp({ search: '?total&y=2024&d=2024-05-12' });
  assert.deepEqual([d.run('totalYear'), d.run('totalMonth'), d.run('totalDay')], [2024, 4, 12]);
  const clamp = loadApp({ search: '?total&d=2024-02-31' });
  assert.equal(clamp.run('totalDay'), 29, 'leap February caps at 29');
  assert.equal(loadApp({ search: '?rising&total' }).run('mode'), 'rising', '?rising wins');
});

test('totalQuery/totalSyncFromUrl: the deep link round-trips', () => {
  const app = loadApp({ search: '?total' });
  const q = app.run(`(() => {
    totalYear = 2024; totalMonth = 4; totalDay = 12;
    return totalQuery();
  })()`);
  assert.equal(q, '?total&y=2024&d=2024-05-12');
  assert.deepEqual(app.run(`(() => {
    totalSyncFromUrl(new URLSearchParams('${q}'));
    return [totalYear, totalMonth, totalDay];
  })()`), [2024, 4, 12]);
  assert.equal(app.run(`(() => { totalDay = null; return totalQuery(); })()`), '?total&y=2024&m=5');
});

test('prompt: --total switches, the man page names it', () => {
  const app = loadApp();
  assert.equal(app.run(`parseCommand('--total').total`), true);
  assert.ok(app.run('helpText()').includes('--total'));
  app.run(`runCommand('--total')`);
  assert.equal(app.run('mode'), 'total');
});

test('total chrome: the plate owns the zoom trail', () => {
  const app = loadApp({ search: '?total&y=2025&d=2025-05-12' });
  // the breadcrumb and the metric switch are real links inside the plate;
  // a second set of chips outside it would be two controls for one state
  assert.equal(app.el('home-btn').hidden, false, 'the way back to the station stays');
  const crumbs = app.run('totalCrumbs()');
  assert.deepEqual(crumbs.map(c => c.label), ['ALL', '2025', 'MAY', '12']);
  assert.equal(crumbs.at(-1).current, true, 'the deepest level is where we are');
  assert.equal(app.run(`navHref('cmd:ty:2025')`), '?total&y=2025', 'each crumb is a real URL');
});

// ---------- plate helpers (display redesign, stage 0) ----------

test('harness guard: index.html holds exactly one bare script block', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // the loader regex-extracts the first <script>…</script>; a renderer that
  // ever emits the literal closing tag would silently truncate the suite's
  // view of the app, and a second bare <script> would shadow half the code
  assert.equal(html.split('<script>').length, 2, 'exactly one bare <script> tag');
  assert.equal(html.split('</script').length, 2, 'exactly one closing script tag');
});

test('navHref: the click-target grammar maps to honest hrefs', () => {
  const app = loadApp();
  assert.equal(app.run(`navHref('BONN')`), '?station=BONN');
  assert.equal(app.run(`navHref('river:ELDE MÜRITZ WASSERSTRASSE')`),
    '?river=ELDE%20M%C3%9CRITZ%20WASSERSTRASSE');
  assert.equal(app.run(`navHref('rising')`), '?rising');
  assert.equal(app.run(`navHref('cmd:abs')`), null, 'in-view toggles with no URL stay buttons');
  assert.ok(app.run(`navAttrs('cmd:abs')`).includes('data-nav="cmd:abs"'));
  assert.ok(!app.run(`navAttrs('cmd:abs')`).includes('href'), 'no href on a URL-less cmd target');
  const a = app.run(`navAttrs('B<ONN"')`);
  assert.ok(!a.includes('<'), 'hostile names never reach markup unescaped');
});

test('navTo: routes through the same switches as the grid layer', () => {
  const app = loadApp();
  app.run(`navTo('river:RHEIN')`);
  assert.equal(app.run('mode'), 'river');
  app.run(`navTo('rising')`);
  assert.equal(app.run('mode'), 'rising');
});

test('plateDensity/bucketCols: scale with the measured width, clamped', () => {
  const phone = loadApp({ width: 390 });
  assert.equal(phone.run('plateDensity()'), 'narrow');
  assert.equal(phone.run('bucketCols()'), 130);
  const desk = loadApp({ width: 1200 });
  assert.equal(desk.run('plateDensity()'), 'wide');
  assert.equal(desk.run('bucketCols()'), 320, 'clamped: 1200/3 = 400 caps at 320');
  assert.equal(desk.run('bucketCols(60)'), 40, 'floor at 40 buckets');
});

// ---------- shell (display redesign, stage 1) ----------

test('navHref: the global views are URL targets too', () => {
  const app = loadApp();
  assert.equal(app.run(`navHref('rivers')`), '?rivers');
  assert.equal(app.run(`navHref('total')`), '?total');
  app.run(`navTo('total')`);
  assert.equal(app.run('mode'), 'total');
  app.run(`navTo('rivers')`);
  assert.equal(app.run('mode'), 'rivers');
});

test('watersIndex: groups gauges under their water, biggest first, by km', () => {
  const app = loadApp();
  app.run(`fillDatalist([
    { n: 'EMMERICH', w: 'RHEIN', km: 851.9 },
    { n: 'BONN', w: 'RHEIN', km: 654.8 },
    { n: 'KÖLN', w: 'RHEIN', km: 688 },
    { n: 'HANN.MÜNDEN', w: 'WESER', km: 0.9 },
    { n: 'NIRGENDWO', w: '', km: null },
  ])`);
  const idx = app.run('watersIndex()');
  assert.equal(idx[0].w, 'RHEIN', 'most gauges first');
  assert.deepEqual(idx[0].stations.map(s => s.n), ['BONN', 'KÖLN', 'EMMERICH'], 'stations ordered by km');
  assert.equal(idx[1].w, 'WESER');
  assert.equal(idx[2].w, '', 'waterless gauges collect under the blank key (skipped by the tree)');
});

test('finderMatches: one ranked list, gauges before waters, waters marked', () => {
  const app = loadApp();
  app.run(`fillDatalist([{ n: 'WESEL', w: 'RHEIN', km: 814 }])`);
  app.run(`fillWaters(['WESER', 'WERRA'])`);
  const m = app.run(`finderMatches('WES')`);
  assert.equal(m[0].name, 'WESEL');
  assert.equal(m[0].water, undefined);
  assert.ok(m.some(x => x.name === 'WESER' && x.water === true), 'the river is offered as a river');
});

test('renderCrumbs: All waters ▸ water ▸ gauge, with honest hrefs', () => {
  const app = loadApp({ search: '?station=BONN' });
  const html = app.run(`(() => {
    state.info = { water: { shortname: 'RHEIN' } };
    lastCrumbs = null;
    renderCrumbs();
    return document.getElementById('crumbs').innerHTML;
  })()`);
  assert.ok(html.includes('data-nav="rivers"'), 'All waters is a link to the map');
  assert.ok(html.includes('href="?river=RHEIN"'), 'the water is a link to its profile');
  assert.ok(html.includes('aria-current="page">BONN'), 'the gauge is the current page');

  const rising = loadApp({ search: '?rising' });
  const rhtml = rising.run(`(() => {
    lastCrumbs = null;
    renderCrumbs();
    return document.getElementById('crumbs').innerHTML;
  })()`);
  assert.ok(rhtml.includes('rising board'), 'boards name themselves');
});

// ---------- keyboard layer (display redesign, stage 8) ----------

test('KEYMAP: the help sheet is rendered from the same list the handler uses', () => {
  const app = loadApp({ search: '?station=BONN' });
  const map = app.run('KEYMAP');
  assert.ok(map.length >= 6, 'a real map, not a token gesture');
  for (const [k, what] of map) {
    assert.equal(typeof k, 'string');
    assert.ok(what.length > 3, `${k} explains itself`);
  }
  // the sheet is filled from KEYMAP, so it cannot drift from the bindings
  const sheet = app.el('keymap').innerHTML;
  for (const [k] of map) assert.ok(sheet.includes(k.trim()), `${k.trim()} reaches the help sheet`);
});

test('stepNeighbour: [ and ] walk the river without leaving the keyboard', () => {
  const app = loadApp({ search: '?station=BONN', now: NOON });
  // the Rhine: km counts downstream, so elevation falls as km rises
  const seed = at => app.run(`(() => {
    station = ${JSON.stringify(at)};
    state.flowLowKm = false;
    state.neighbors = [
      { name: 'KÖLN', km: 688, lat: 50.9, lon: 6.9, elev: 45.3 },
      { name: 'BONN', km: 654.8, lat: 50.7, lon: 7.1, elev: 51.8 },
      { name: 'OBERWINTER', km: 637, lat: 50.6, lon: 7.2, elev: 55.1 },
    ];
  })()`);

  seed('BONN');
  app.run('stepNeighbour(1)');
  assert.equal(app.run('station'), 'OBERWINTER', '] goes one gauge upstream');

  seed('BONN');
  app.run('stepNeighbour(-1)');
  assert.equal(app.run('station'), 'KÖLN', '[ goes one gauge downstream');

  // at the end of the list it stays put rather than wrapping into a surprise
  seed('KÖLN');
  app.run('stepNeighbour(-1)');
  assert.equal(app.run('station'), 'KÖLN', 'the end of the list is a stop, not a wrap');
});

// ---------- the legend gate: a plate names every mark it draws ----------

// Mechanical, so it cannot go stale the way prose can: pull the classes out of
// the drawing, pull them out of that plate's <dl class="p-key"> blocks, and
// demand the second set covers the first. A renderer that gains a mark without
// gaining a legend entry turns this red.
const classesIn = html => {
  const out = new Set();
  for (const m of html.matchAll(/class="([^"]+)"/g)) {
    for (const c of m[1].split(/\s+/)) if (c) out.add(c);
  }
  return out;
};
const keyClasses = html => classesIn([...html.matchAll(/<dl class="p-key">[\s\S]*?<\/dl>/g)]
  .map(m => m[0]).join(''));
const svgAt = (html, from = 0) => {
  const a = html.indexOf('<svg', from);
  return a < 0 ? '' : html.slice(a, html.indexOf('</svg>', a));
};
// the history DRAWING: the section's first <svg> may be a chip swatch, so
// start at the chart and step back to its own <svg>
const histChart = html => svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart hist"')));
// svgAt's sibling for the plates whose drawing is a table, not an SVG: anchor
// the assertion to the element it is about. A class-name grep over the whole
// page would pass on the legend's own swatches and prove nothing.
const tableAt = (html, cls) => {
  const a = html.indexOf(`<table class="${cls}"`);
  return a < 0 ? '' : html.slice(a, html.indexOf('</table>', a));
};

// Not marks: the drawings' own container classes (`hist` is the history
// chart's), invisible hit targets, and the two boat states the key spells out
// in words instead.
const NOT_A_MARK = new Set(['scene', 'chart', 'hist', 'profile', 'precip', 'raingauge', 'response', 'wtemp', 'hit', 'stuck', 'aground']);

// The chip machinery a key is built from — <span class="lg">, the name, the
// percentage, the swatch <svg> — none of it is a mark.
// `warn` marks a NOTE in the key (<dd class="warn">), not a mark in the drawing.
const KEY_CHROME = new Set(['p-key', 'lg', 'lgn', 'lgp', 'lg-bar', 'sw', 'swr', 'hsw', 'ksw', 'note', 'warn', 'diverge']);

// `both` also asserts the way back: every mark the key NAMES is really drawn.
// Checking one direction only let a mark fall out of the drawing while the key
// kept promising it — measured 2026-09-09: dropping the history band from the
// chart and leaving its swatch in the key kept the whole suite green (238/0).
// It is opt-in for two reasons. A key may spell out a VOCABULARY rather than an
// inventory: ?river=ERFT names k-low and k-high so the reader knows the glyphs,
// on a day when no gauge stands low or high — the reverse check would call that
// a bug and it is not. And keyClasses() reads EVERY <dl class="p-key"> on the
// page while svgAt() returns one drawing, so on a plate carrying several (the
// LANUK station plate draws scene, rain and response) it hands the scene the
// rain chart's marks and calls them undrawn — measured 2026-09-09. Pass `both`
// only where the key on the page belongs to the one drawing being checked.
const assertNamed = (drawing, key, what, both = false) => {
  const drawn = classesIn(drawing);
  const missing = [...drawn].filter(c => !NOT_A_MARK.has(c) && !key.has(c));
  assert.deepEqual(missing, [], `${what}: every mark drawn is named in the key`);
  if (!both) return;
  // KEY_CHROME excuses a class from the reverse check, so a mark wearing one of
  // those names would slip through it. No drawing uses one today — assert that,
  // and the allowlist can never quietly start covering a real mark.
  const disguised = [...drawn].filter(c => KEY_CHROME.has(c));
  assert.deepEqual(disguised, [], `${what}: a drawn mark wears a key-chrome class name`);
  const unkept = [...key].filter(c => !KEY_CHROME.has(c) && !drawn.has(c));
  assert.deepEqual(unkept, [], `${what}: every mark the key names is really drawn`);
};

test('the scene names every mark it draws, in every weather it draws', () => {
  const seed = (app, value, extra) => app.run(`(() => {
    station = 'BONN';
    state.info = { water: { shortname: 'RHEIN' }, km: 654.8, latitude: 50.736, longitude: 7.108 };
    state.gauge = { currentMeasurement: { value: ${value}, timestamp: ${NOON}, stateMnwMhw: 'low' },
      characteristicValues: [
        { shortname: 'HHW', value: 1013, occurrences: ['1993-12-23'] },
        { shortname: 'NNW', value: 81, occurrences: ['2018-10-22'] },
        { shortname: 'MNW', value: 121 }, { shortname: 'MW', value: 290 }, { shortname: 'MHW', value: 680 },
      ] };
    state.archive = []; state.neighbors = [];
    ${extra}
    const vm = stationViewModel();
    return { html: renderStation(vm), flags: vm.scene.flags, moon: vm.scene.moon };
  })()`);

  // 1. a clear winter night over a drought: stars, the moon, the dry bank
  const night = seed(loadApp({ now: Date.UTC(2026, 0, 15, 20) }), 100,
    'state.weather = { cloud_cover: 5, precipitation: 0, snowfall: 0, wind_speed_10m: 4 };');
  assert.equal(night.flags.night, true, 'the fixture really is a night');
  assert.equal(night.flags.drought, true, 'and really is below mean low water');
  assert.ok(night.moon != null, 'so the moon is drawn');
  assertNamed(svgAt(night.html), keyClasses(night.html), 'clear night, low water', true);

  // 2. a bright dry noon: the sun instead of the sky
  const sun = seed(loadApp({ now: NOON }), 100,
    'state.weather = { cloud_cover: 5, precipitation: 0, snowfall: 0, wind_speed_10m: 4 };');
  assert.equal(sun.flags.night, false);
  assert.match(svgAt(sun.html), /<g class="sun">/, 'the sun is on the drawing');
  assertNamed(svgAt(sun.html), keyClasses(sun.html), 'clear dry noon', true);

  // 3. a flood in the rain, blowing hard: clouds, rain, waves, a boat
  const flood = seed(loadApp({ now: NOON }), 900,
    'state.weather = { cloud_cover: 90, precipitation: 3, snowfall: 0, wind_speed_10m: 40 };');
  assert.equal(flood.flags.flood, true);
  assert.equal(flood.flags.windy, true);
  assertNamed(svgAt(flood.html), keyClasses(flood.html), 'windy flood', true);

  // 4. a frozen river under snow: floes instead of waves
  const ice = seed(loadApp({ now: NOON }), 300,
    'state.wt = 0.2; state.weather = { cloud_cover: 70, precipitation: 0, snowfall: 2, wind_speed_10m: 10 };');
  assert.equal(ice.flags.icy, true);
  assert.equal(ice.flags.snow, true);
  assert.match(svgAt(ice.html), /<rect class="floe"/, 'floes are on the drawing');
  assertNamed(svgAt(ice.html), keyClasses(ice.html), 'iced over, snowing', true);

  // and the key does not invent marks the drawing never made: no sun at night
  assert.equal(night.html.includes('class="sun"'), false, 'no sun in the night key');
  assert.equal(sun.html.includes('class="star"'), false, 'no stars at noon');
});

test('the neighbours profile names its marks and owns up to its axes', () => {
  const html = loadApp({ now: NOON }).run(`(() => {
    station = 'BONN';
    state.info = { water: { shortname: 'RHEIN' }, km: 654.8 };
    state.neighbors = [
      { name: 'ANDERNACH', km: 613.8, elev: 55.2 },
      { name: 'BONN', km: 654.8, elev: 44.1 },
      { name: 'KÖLN', km: 688.0, elev: 36.4 },
    ];
    return renderProfile(profileViewModel());
  })()`);
  const key = keyClasses(html);
  for (const c of ['pf-line', 'pf-dot', 'self']) {
    assert.ok(key.has(c), `${c} is named in the key`);
  }
  assert.ok(html.includes('neither starts at zero'), 'and the stretched axes are admitted to');
});

// The history plate was the one plate renderer outside this gate (2026-09-03 to
// 2026-09-06), and the first run found the water body drawn under every line
// without a key entry. Each fixture proves it IS the case it claims before the
// gate reads it, the way the scene test checks its weather.
test('the history plate names every mark it draws, in every window it draws', () => {
  const H = 36e5, D = 864e5;
  const render = (points, key, extra = '') => loadApp({ now: NOON }).run(`(() => {
    state.archive = ${JSON.stringify(points)};
    historyKey = ${JSON.stringify(key)};
    ${extra}
    const h = historyViewModel();
    return { h, html: renderHistory(h) };
  })()`);
  const hourly = (n, from, f) => Array.from({ length: n }, (_, i) => [from + i * H, f(i)]);
  const daily = (n, f) => Array.from({ length: n }, (_, i) => [NOON - (n - i) * D, f(i)]);
  // the section's first <svg> may be a chip swatch, so start at the drawing
  const histSvg = html => svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart hist"')));
  const gate = (r, what) => {
    assert.equal(r.h.empty, false, `${what}: the fixture draws a chart`);
    assert.match(histSvg(r.html), /<polygon class="h-fill"/, `${what}: the water body is drawn`);
    assertNamed(histSvg(r.html), keyClasses(r.html), what, true);
  };

  // 1. thirty days of hourly readings: more readings than columns, so a band
  const dense = render(hourly(720, NOON - 720 * H, i => 200 + Math.round(40 * Math.sin(i / 20))), '30d');
  assert.equal(dense.h.banded, true, 'the fixture really is denser than the columns');
  gate(dense, '30 days, hourly');
  // 2. one and five years of daily readings
  for (const [key, days] of [['1y', 365], ['5y', 1825]]) {
    const r = render(daily(days, i => 250 + (i % 50)), key);
    assert.equal(r.h.points, days, `${key}: the window holds the whole fixture`);
    gate(r, `${key}, daily`);
  }
  // 3. a real silence: a hundred hours of nothing inside hourly readings — the
  //    line breaks and the key says so
  const silent = render([...hourly(50, NOON - 200 * H, i => 300 + i), ...hourly(50, NOON - 50 * H, i => 300 - i)], '30d');
  assert.ok(silent.h.gaps >= 1, 'the fixture really has an outage');
  gate(silent, 'a silent stretch');
  // 4. a resolution gap: two readings half an hour apart are drawn through
  const fine = render([[NOON - 30 * 60000, 100], [NOON, 120]], '24h');
  assert.equal(fine.h.gaps, 0, 'no outage here — the chart is just finer than the readings');
  gate(fine, 'finer than the readings');
  // 5. a flat series
  gate(render(hourly(50, NOON - 50 * H, () => 77), 'all'), 'a flat series');
  // 6. a reference level inside the window draws a dashed rule
  const marked = render(daily(365, i => 250 + (i % 50)), '1y',
    `state.gauge = { currentMeasurement: { value: 260, timestamp: ${NOON} }, characteristicValues: [{ shortname: 'MW', value: 270 }] };`);
  assert.equal(marked.h.marks.length, 1, 'MW lies inside the window, so it is drawn');
  assert.match(histSvg(marked.html), /<line class="href-line"/, 'as a rule on the chart');
  gate(marked, 'with a reference level');

  // and the gate can go red: the drawing's line comes before the key's swatch,
  // so the first rename hits the chart and only that class goes missing
  const ghost = marked.html.replace('class="h-line"', 'class="h-ghost"');
  const missing = [...classesIn(histSvg(ghost))].filter(c => !NOT_A_MARK.has(c) && !keyClasses(ghost).has(c));
  assert.deepEqual(missing, ['h-ghost']);
});

test('the year-against-climate chart gives its outliers a shape, not just a hue', () => {
  const app = loadApp({ now: NOON });
  const marks = app.run(`[climMark('', 6, 6), climMark('above', 6, 6), climMark('below', 6, 6)]`);
  assert.ok(marks[0].startsWith('<circle'), 'an ordinary month is a dot');
  assert.ok(marks[1].startsWith('<path'), 'above the range is a shape of its own');
  assert.ok(marks[2].startsWith('<path'), 'below it too');
  assert.notEqual(marks[1], marks[2], 'and the two point opposite ways');
  // the apex is what distinguishes them: up for above, down for below
  const apexY = d => Number(d.match(/d="M[\d.]+ ([\d.]+)/)[1]);
  assert.ok(apexY(marks[1]) < 6, 'the above mark points up');
  assert.ok(apexY(marks[2]) > 6, 'the below mark points down');
});

// ---------- reachability: nothing steers the page by typing alone ----------

test('the manual has a key, not only a typed flag', () => {
  const app = loadApp({ now: NOON });
  assert.ok(app.run(`KEYMAP.some(([k]) => k === 'h')`), 'h is documented in the key list');
  app.fire('keydown', { key: 'h' });
  const shown = app.run('state.help');
  assert.ok(shown && shown.includes('PEGEL(1)'), 'and it opens the manual page');
});

test('the archive bar is reachable from every mode, its per-station link is not', () => {
  const app = loadApp({ search: '?rivers' });
  const state = app.run(`(() => {
    applyModeChrome();
    return { bar: !!document.getElementById('localbar').hidden,
             wsv: !!document.getElementById('wsv-archive-item').hidden,
             recent: !!document.getElementById('recent').hidden };
  })()`);
  assert.equal(state.bar, false, 'export/import/clear act on the whole archive, so they stay');
  assert.equal(state.wsv, true, 'the one-gauge WSV download link does not');
  assert.equal(state.recent, true, 'nor do the per-station recent chips');
});

test('a year chip and a range chip are both real links, and Back restores both', () => {
  const app = loadApp({ search: '?station=BONN&history=7d&year=2019', now: NOON });
  assert.equal(app.run('historyKey'), '7d', 'the range comes out of the URL');
  assert.equal(app.run('histYear'), 2019, 'and so does the picked year');
  assert.match(app.run(`navHref('cmd:hy:2021')`), /year=2021/, 'a year chip has a URL');
  assert.match(app.run(`navHref('cmd:h:1y')`), /history=1y/, 'and so does a range chip');
  // the default range is the absence of the param, not the param spelled out
  assert.equal(/history=/.test(app.run(`navHref('cmd:h:' + HISTORY_DEFAULT)`)), false);

  // Back onto an entry whose URL says 30D/2021 must move the drawing too — the
  // popstate handler used to restore mode and view and leave these two behind
  app.location.search = '?station=BONN&history=30d&year=2021';
  app.fire('popstate');
  assert.equal(app.run('historyKey'), '30d', 'the range follows the address bar');
  assert.equal(app.run('histYear'), 2021, 'and so does the year');
});

test('no dead command targets: every cmd: the dispatcher knows is emitted somewhere', () => {
  const app = loadApp({ now: NOON });
  const src = app.source;
  // the strings the dispatcher and navHref branch on
  const handled = new Set();
  for (const m of src.matchAll(/c === '([a-z]+)'/g)) handled.add(m[1]);
  for (const m of src.matchAll(/c\.startsWith\('([a-z]+):'\)/g)) handled.add(m[1] + ':');
  // a dispatcher rewritten as a switch would leave this set empty and the
  // test green over nothing — the sister test has the same floor
  assert.ok(handled.size >= 10, `sanity: the regex still finds the dispatcher (${handled.size})`);
  const emitted = new Set();
  for (const m of src.matchAll(/'cmd:([a-z]+):?/g)) emitted.add(m[1]);
  for (const m of src.matchAll(/`cmd:([a-z]+):?/g)) emitted.add(m[1]);
  const dead = [...handled].map(h => h.replace(':', '')).filter(h => !emitted.has(h));
  assert.deepEqual(dead, [], `handled but never emitted: ${dead.join(', ')}`);
});

// ---------- the phone-width work ----------

test('the river profile carries a browsable index, in flow order', () => {
  const app = loadApp({ search: '?river=RHEIN', width: 390 });
  const { vm, html } = app.run(`(() => {
    // km rises downstream here, so upstream is the low km — the drawing reads
    // left to right and the list must agree with it
    const stations = [
      { name: 'BASEL', km: 164, elev: 245, value: 489, kind: 'normal' },
      { name: 'MAXAU', km: 362, elev: 98, value: 340, kind: 'low' },
      { name: 'BONN', km: 654, elev: 44, value: 122, kind: 'normal' },
      { name: 'EMMERICH', km: 851, elev: 10, value: 47, kind: 'high' },
    ];
    const vm = riverViewModel(stations);
    return { vm, html: renderRiver(vm) };
  })()`);
  assert.deepEqual(vm.index.map(s => s.name), ['BASEL', 'MAXAU', 'BONN', 'EMMERICH'],
    'upstream first, the way the chart reads');
  assert.equal(vm.index.length, 4, 'every gauge, not only the flagged ones');
  for (const n of ['BASEL', 'MAXAU', 'BONN', 'EMMERICH']) {
    assert.ok(html.includes(`>${n}<`), `${n} is a row`);
    assert.ok(html.includes(`data-nav="${n}"`), `and ${n} is tappable`);
  }
  // the rows carry the drawing's own state marks, so the key above names them
  assert.ok(html.includes('class="sw river"'), 'rows use the chart mark, not a second vocabulary');
  assert.ok(html.includes('rv-dot k-low') && html.includes('rv-dot k-high'),
    'and low/high keep their own shapes in the list');
});

// The stub has no CSSOM, so these read the stylesheet as text. Weaker than a
// rendered measurement (which is why both were verified in a real browser at
// 390 px) but strong enough to catch a deletion.
test('the wave grid keeps its name column when it scrolls to the newest day', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // both grids on this chassis, or scrolling right leaves a wall of colour
  assert.match(page, /\.heat\.wave th\[scope="row"\], \.heat\.rain th\[scope="row"\]\s*\{[^}]*position: sticky/s,
    'the row labels are sticky in the wave AND the rain grid');
  assert.match(page, /@container plate \(max-width: 34rem\)[^}]*--wave-name: 5rem/s,
    'and the name column narrows on a phone');
  assert.match(page, /wave\.scrollLeft = waveLeft == null \? wave\.scrollWidth : waveLeft/,
    'and the grid opens on its newest day — the first time; a scrolled grid stays put');
});

test('the PWA declares what an install prompt looks for, and the shell is honest', () => {
  const dir = new URL('../', import.meta.url);
  const mf = JSON.parse(readFileSync(new URL('manifest.webmanifest', dir), 'utf8'));
  const sizes = new Set(mf.icons.map(i => i.sizes));
  assert.ok(sizes.has('192x192') && sizes.has('512x512'), 'Android looks for 192 and 512');
  assert.ok(mf.icons.some(i => i.purpose === 'maskable'), 'and a maskable one for its own mask');
  for (const i of mf.icons) {
    assert.ok(existsSync(new URL(i.src, dir)), `${i.src} exists`);
  }
  const sw = readFileSync(new URL('sw.js', dir), 'utf8');
  // network-first is the whole design: a cache-first worker pins readers to
  // the build they installed, on a page whose readings move every five minutes
  assert.ok(sw.indexOf('fetch(req)') < sw.indexOf('caches.match('),
    'the network is tried before the cache');
  assert.match(sw, /includes\('\/archive\/'\)\) return/, 'and readings are never cached as shell');
  // Two ways this worker could spend the reader's quota on one 421 KB file.
  // Listing './' beside './index.html' really did fetch the document twice per
  // cold start — counted server-side, reproducible. Keying the cache on the
  // full URL let every ?station=… keep its own copy in one run and in none of
  // the four after it; that one is a shape rule, held here so the question
  // cannot come back, not a fix for a measured symptom.
  const shell = sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];', sw.indexOf('const SHELL')));
  assert.ok(!/^\s*'\.\/',/m.test(shell), "the shell does not list './' beside './index.html'");
  assert.match(sw, /req\.mode === 'navigate' \? new Request\(url\.origin \+ url\.pathname\)/,
    'and a navigation is cached under its path, not its query');
  assert.match(readFileSync(new URL('index.html', dir), 'utf8'),
    /navigator\.serviceWorker\.register\('sw\.js'\)/, 'the page registers it');
});

// ---------- the gauge's own unit ----------

// 69 of PEGELONLINE's 737 water-level series report metres above a datum
// (67 m+NN, 2 m+PNP, measured 2026-09-02). The page printed "cm" for all of
// them, so WALTROP's real 56.54 m+NN was drawn, titled and read out as "57 cm".
test('a metre gauge is printed in metres, everywhere it is printed', () => {
  const app = loadApp({ now: NOON });
  const out = app.run(`(() => {
    station = 'WALTROP';
    state.info = { water: { shortname: 'DHK' }, km: 2.144, latitude: 51.64, longitude: 7.38 };
    state.gauge = {
      unit: 'm+NN',
      currentMeasurement: { value: 56.54, timestamp: ${NOON}, stateMnwMhw: 'unknown' },
      characteristicValues: [],
    };
    state.archive = [[${NOON} - 2 * 36e5, 56.5], [${NOON}, 56.54]];
    state.neighbors = [];
    const vm = stationViewModel();
    applyLiveChrome();
    return { vm, html: renderStation(vm), title: document.title, aria: screenSummary() };
  })()`);

  assert.equal(out.vm.unit, 'm+NN', 'the view model carries the unit off the W series');
  assert.match(out.html, />56\.54</, 'the hero reading keeps its hundredths');
  assert.match(out.html, />m\+NN</, 'and names the unit it is in');
  assert.equal(out.html.includes('>57<'), false, 'not rounded to a centimetre count');
  assert.match(out.title, /56\.54m\+NN/, 'the tab title agrees');
  assert.match(out.html, /absolute elevation/, 'and the caption stops calling it a height above the gauge zero');
  assert.equal(out.html.includes('own zero mark'), false);
  assert.match(out.aria, /56\.54 m\+NN/, 'and so does the screen-reader line');
  // The RATE stays centimetres per hour on purpose: TREND_FLAT is a noise floor
  // for a gauge that ticks in whole centimetres, and "0.02 m/h" tells nobody
  // anything. A level is a level, a rate is a rate.
  assert.match(out.aria, /rising 2\.0 cm per hour/, 'the rate is comparable across gauges');
  assert.equal(/level [\d.]+ cm/.test(out.aria), false, `no level in cm: ${out.aria}`);
});

// The test above never reached the archive-fed blocks: two archive points stay
// under HIST_MIN_DAYS, so the readout, the terse line and the years plate were
// never rendered — and all of them still said "57 cm · … JUL mean 56". With a
// three-year archive in metres, every printed level must carry the metres,
// and every "at least 1" floor (sd, pixel span, heat span) must mean one
// hundredth, not one whole metre.
test('a metre gauge stays in metres once the archive is deep enough to judge it', () => {
  const app = loadApp({ now: JULY, search: '?station=WALTROP' });
  const out = app.run(`(() => {
    state.info = { water: { shortname: 'DHK' }, km: 2.144, latitude: 51.64, longitude: 7.38 };
    state.gauge = {
      unit: 'm+NN',
      currentMeasurement: { value: 56.54, timestamp: ${JULY}, stateMnwMhw: 'unknown' },
      characteristicValues: [],
    };
    const pts = [];
    for (let y = 2024; y <= 2026; y++) {
      const end = y === 2026 ? ${JULY} : Date.UTC(y + 1, 0, 1);
      for (let ts = Date.UTC(y, 0, 1); ts < end; ts += 864e5) {
        const doy = Math.floor((ts - Date.UTC(y, 0, 1)) / 864e5);
        // a canal reach: 56.20 … 56.60 m+NN over the year, a 0.4 m range
        const v = 56.4 + 0.2 * Math.cos(2 * Math.PI * doy / 365);
        pts.push([ts + 6 * 36e5, v - 0.01], [ts + 18 * 36e5, v + 0.01]);
      }
    }
    state.archive = pts; histCache = null;
    state.neighbors = [];
    historyKey = 'all';
    const st = histStats();
    const u = unusualNow();
    const vm = stationViewModel();
    const html = renderStation(vm);
    histFocus = { y: 2025, m: 6 };
    const yvm = yearsViewModel();
    const yhtml = renderYears(yvm);
    return { u, terse: unusualText(u, false), compact: unusualText(u, true), say: insightSentence(u, 56.54),
      html, yhtml, sd: st.clim[6].sd, lo: st.lo, hi: st.hi, readout: yvm.readout,
      bins: new Set(yvm.rows.flatMap(r => r.cells.map(c => c.bin)).filter(b => b >= 0)).size,
      minMax: { min: vm.history.series.min, max: vm.history.series.max } };
  })()`);

  assert.ok(out.u, 'three archived years are enough to judge against');
  assert.equal(out.u.cm, 56.54, 'the level keeps its hundredths, it is not rounded to a whole metre');
  assert.match(out.terse, /^56\.54 m\+NN · \d+(st|nd|rd|th) pct of 3y · JUL mean 56\.\d\d \([+-][\d.]+σ\)$/,
    `the terse line prints the gauge's unit: "${out.terse}"`);
  assert.match(out.compact, /⌀56\.\d\d /, `so does the compact one: "${out.compact}"`);
  assert.ok(!/ cm\b/.test(out.terse) && !/ cm\b/.test(out.say), 'nothing on the readout says cm');
  // the July mean of the fixture is ~56.20; the anomaly is 0.34 m, which a
  // mean rounded to "56" would have stretched to 0.54
  assert.match(out.say, /<b>0\.3\d m\+NN<\/b> above the usual <b>56\.2\d m\+NN<\/b>/, out.say);
  assert.ok(out.sd < 0.05, `the σ floor is one hundredth of a metre, not one metre: sd ${out.sd}`);
  assert.ok(Math.abs(out.u.z) >= 1, `0.34 m above a ~0.01 m σ is clearly wet, z ${out.u.z}`);
  assert.match(out.say, /clearly wet/);
  // the history drawing: min and max are 0.4 m apart, so the highest reading
  // must sit at the top of the drawing, not half way up a 1 m span
  // anchored to the drawing's own polyline, not the key's swatch (whose
  // sample points reach y=2 whatever the data does)
  const at = out.html.indexOf('class="chart hist"');
  const chart = out.html.slice(at, out.html.indexOf('</svg>', at));
  const line = chart.match(/<polyline class="h-line" points="([^"]+)"/);
  assert.ok(line, 'the history plots a polyline');
  const ys = line[1].split(' ').map(p => +p.split(',')[1]);
  assert.ok(ys.length > 10, 'over more than ten columns');
  assert.ok(Math.min(...ys) < 2, `the top reading reaches the top edge (y=${Math.min(...ys)})`);
  // the heat table: a 0.4 m range fills all four bins, not one
  assert.equal(out.bins, 4, 'the years heat table spreads a 0.4 m range over four bins');
  assert.match(out.readout.say, /^July 2025 averaged 56\.\d\d m\+NN, ranging 56\.\d\d–56\.\d\d m\+NN\./, out.readout.say);
  assert.ok(!/\b5[67] cm\b/.test(out.yhtml), 'the years plate prints no whole-metre "cm" anywhere');
  assert.match(out.yhtml, /56\.\d\d m\+NN/, 'and names the unit');
  // the two other charts of the plate: their v-scales printed "57" over "56" —
  // whole metres, a 1 m span claimed over 0.4 m of data — and the bold year
  // sat in the bottom 40 % of its box (reviewer, 2026-09-09)
  const scales = [...out.yhtml.matchAll(/<div class="v-scale"><span>([^<]*)<\/span><span>([^<]*)<\/span>/g)].map(m => [m[1], m[2]]);
  assert.equal(scales.length, 2, 'the range chart and the overlay each carry a v-scale');
  for (const [hi, lo] of scales) assert.ok(/^56\.\d\d$/.test(hi) && /^56\.\d\d$/.test(lo) && hi > lo, `v-scale in hundredths: ${hi} / ${lo}`);
  const overlay = svgAt(out.yhtml, out.yhtml.lastIndexOf('<svg', out.yhtml.indexOf('class="chart overlay"')));
  const oys = [...overlay.matchAll(/<polyline class="ov-(?:sel|year)" points="([^"]+)"/g)]
    .flatMap(m => m[1].split(' ').map(p => +p.split(',')[1]));
  assert.ok(Math.min(...oys) < 8, `the highest day reaches the top of the overlay (y=${Math.min(...oys)})`);
  const clim = svgAt(out.yhtml, out.yhtml.lastIndexOf('<svg', out.yhtml.indexOf('class="chart clim"')));
  const cys = [...clim.matchAll(/y1="([\d.]+)"/g)].map(m => +m[1]);
  assert.ok(Math.min(...cys) < 8, `the highest monthly max reaches the top of the range chart (y=${Math.min(...cys)})`);
});

test('a centimetre gauge is unchanged by any of it', () => {
  const app = loadApp({ now: NOON });
  const out = app.run(`(() => {
    station = 'BONN';
    state.info = { water: { shortname: 'RHEIN' }, km: 654.8, latitude: 50.7, longitude: 7.1 };
    state.gauge = {
      unit: 'cm',
      currentMeasurement: { value: 122.4, timestamp: ${NOON}, stateMnwMhw: 'low' },
      characteristicValues: [{ shortname: 'MNW', value: 121 }, { shortname: 'MHW', value: 680 }],
    };
    state.archive = [[${NOON} - 2 * 36e5, 120], [${NOON}, 122.4]];
    state.neighbors = [];
    const vm = stationViewModel();
    applyLiveChrome();
    return { vm, html: renderStation(vm), title: document.title };
  })()`);
  assert.match(out.html, />122</, 'whole centimetres, as gauges report them');
  assert.match(out.html, />cm</);
  assert.match(out.title, /122cm/);
});

test('the rising board ranks metre gauges on the same scale it prints cm on', () => {
  const app = loadApp({ now: NOON });
  const iso = new Date(NOON - 864e5).toISOString();
  const out = app.run(`(() => {
    const raw = [
      { uuid: 'a', shortname: 'CM-GAUGE', water: { shortname: 'X' }, timeseries: [{ shortname: 'W', unit: 'cm',
        currentMeasurement: { value: 120, stateMnwMhw: 'normal' }, characteristicValues: [] }] },
      { uuid: 'b', shortname: 'M-GAUGE', water: { shortname: 'X' }, timeseries: [{ shortname: 'W', unit: 'm+NN',
        currentMeasurement: { value: 57.2, stateMnwMhw: 'normal' }, characteristicValues: [] }] },
    ];
    const shard = { days: ['${'${iso}'}'], stations: { a: { v: [100] }, b: { v: [57.0] } } };
    const d = risingOverview(parseBulkStations(raw), shard, ${NOON});
    state.rising = { data: d, snapshot: shard, error: null };
    return { d, html: renderRising(risingViewModel()) };
  })()`.replace('${iso}', iso));

  const byName = Object.fromEntries(out.d.risers.map(r => [r.n, r]));
  assert.ok(byName['CM-GAUGE'], 'the cm gauge rose 20 cm in a day');
  assert.ok(byName['M-GAUGE'], 'and the metre gauge rose 0.2 m — which is 20 cm, not 0.2');
  assert.ok(Math.abs(byName['CM-GAUGE'].cmPerDay - 20) < 0.5);
  assert.ok(Math.abs(byName['M-GAUGE'].cmPerDay - 20) < 0.5,
    `the metre gauge must rank at 20 cm/day, got ${'${byName["M-GAUGE"].cmPerDay}'}`);
  // …while the reading itself is still printed in the unit it was published in
  assert.match(out.html, /57\.20 m\+NN/, 'the row prints metres');
  assert.match(out.html, /120 cm/, 'and the cm row prints centimetres');
});

test('elevOf: a metre gauge needs no gauge zero to have an elevation', () => {
  const app = loadApp({});
  const elev = (w, v) => app.run(`elevOf(${JSON.stringify(w)}, ${JSON.stringify({ value: v })})`);
  // a cm gauge is a height above its own zero — both halves required
  assert.equal(elev({ unit: 'cm', gaugeZero: { value: 44.0 } }, 122), 45.22);
  assert.equal(elev({ unit: 'cm' }, 122), null, 'no zero, no elevation');
  // a metre gauge IS the elevation. The eleven Dortmund-Ems-Kanal gauges publish
  // m+NN and no gaugeZero at all, and demanding one discarded every one of them:
  // ?river=DEK drew "fewer than 2 usable stations" over a canal with eleven.
  assert.equal(elev({ unit: 'm+NN' }, 56.54), 56.54);
  assert.equal(elev({ unit: 'm+NN', gaugeZero: { value: 0 } }, 56.54), 56.54);
  // m+PNP carries a small datum offset, which does add on
  assert.ok(Math.abs(elev({ unit: 'm+PNP', gaugeZero: { value: 0.041 } }, 240.1) - 240.141) < 1e-9);
  assert.equal(elev({ unit: 'm+NN' }, null), null);
});

// ---------- LANUK NRW: the second gauge source, wired in at the loader layer ----------

// 2026-09-04 12:00 UTC — two days after the mirror's newest day (2026-09-02), the
// way a reader meets the deployed site the morning after the daily run
const NRW_NOW = Date.UTC(2026, 8, 4, 12);
const NRW_MANIFEST = {
  schema: 1, generated: '2026-09-03T17:41:00Z', sourceExportAt: '2026-09-03T14:11:00Z',
  license: 'dl-de/zero-2.0', window: { from: '2024-09-04', to: '2026-09-02',
    // the collector's own per-product spans: the wave hangs its right edge on
    // `gauges.to`, the areal plate on `rain`'s — never on the clock
    // ...and `gauges.to` is one day past the newest DRAWABLE day, exactly as
    // the real manifest is: the export's own partial last day comes with a
    // maximum and no mean at all
    gauges: { from: '2024-09-04T00:00:00.000+01:00', to: '2026-09-03T00:00:00.000+01:00' },
    // the areal plate reads THIS window's right edge, not the clock
    rain: { from: '2024-09-04T07:00:00.000+01:00', to: '2026-09-02T07:00:00.000+01:00' },
    // the temperature product's own span. The WATER TEMPERATURE plate hangs its
    // right edge on neither this nor the clock — it hangs it on the STATION's
    // own `to` in manifest.temp, which is why they differ here.
    temp: { from: '2024-09-10T01:15:00.000+01:00', to: '2026-09-09T00:07:00.000+01:00' } },
  // which gauges have a baked areal-rain product, and why the others do not
  precip: {
    2729100000100: { n: 5, up: 3, series: true },
    2741500000100: { n: 2, up: 1, series: false, why: 'only 2 rain gauges upstream <b>(needs 3)</b>' },
  },
  // Which gauges the mirror carries a water-temperature record for, and how far
  // each runs — read before any /temp/ fetch, so a gauge without one costs no
  // request. Menden_1's record stops on 2026-08-20: 13 days before the mirror's
  // newest rain day and 15 before the clock, so a right edge taken from either
  // would be wrong. Neubrueck is the collector's `empty` case (a station in the
  // index with no day in it); Weidenau and Arloff are absent altogether.
  temp: {
    2729100000100: { n: 'Menden_1', w: 'Sieg', b: '272', la: 50.7979, lo: 7.1591,
      from: '2025-06-15', to: '2026-08-20', days: 428 },
    2747900000200: { n: 'Neubrueck', w: 'Erft', b: '274', la: 51.1, lo: 6.7, empty: true },
  },
  gauges: {
    2729100000100: { n: 'Menden_1', w: 'Sieg', b: '272', site: '100', src: 'bulk', from: '2024-09-04', to: '2026-09-02', days: 729 },
    2721390000100: { n: 'Weidenau', w: 'Sieg', b: '272', from: '2024-09-04', to: '2026-09-02', days: 729 },
    2747900000200: { n: 'Neubrueck', w: 'Erft', b: '274', from: '2024-09-04', to: '2026-09-02', days: 729 },
    2741500000100: { n: 'Arloff', w: 'Erft', b: '274', from: '2024-09-04', to: '2026-09-02', days: 729 },
    4711: { n: 'Warmwasser', w: 'Erft', b: '274', noSeries: true },
  },
  // The RAIN gauges (manifest.rain). They are not stations of this app: no
  // level, no river, no ladder — `?rain=<no>` addresses them instead, and the
  // finder never learns their names. HENNEF carries the hostile name because
  // the ?rain=<no> title block prints it; WILNSDORF's own `to` stops thirteen
  // days short of the mirror's, which is what makes the right edge PER GAUGE
  // rather than the mirror's own newest day.
  rain: {
    51089370: { n: 'Hennef<script>', b: '272', la: 50.7734, lo: 7.2841, from: '2025-01-01', to: '2026-09-02', days: 610 },
    51141131: { n: 'Wilnsdorf_KA_NRW', b: '272', la: 50.8630, lo: 8.0794, from: '2025-01-01', to: '2026-08-20', days: 597 },
    // a rain gauge the collector's own coverage counts as unassigned: no field
    // reaches it, so a missing used-by file is the EXPECTED state
    44075066: { n: 'Bottrop-Eigen', b: '2772', la: 51.5372, lo: 6.9281, from: '2025-01-01', to: '2026-09-02', days: 610 },
    // …against one that is not, where the same 404 means the mirror carries no
    // reverse index at all. Two facts, two sentences.
    42170036: { n: 'Paderborn-Kernstadt', b: '4', la: 51.7189, lo: 8.7575, from: '2025-01-01', to: '2026-09-02', days: 610 },
    // a registry entry with no window at all — the source's two registries are
    // not supersets of each other, so this is a finding, not a failed fetch
    43120089: { n: 'Registry only', b: '4' },
  },
  // the collector's own words about its coverage. `lastRainDay` is the right
  // edge every rain drawing hangs on (never window.rain.to), and
  // `stationsInNoSetIds` names the rain gauges its rule leaves out.
  coverage: { precip: { lastRainDay: '2026-09-02', stationsInNoSetIds: ['44075066'] } },
};
const NRW_META = {
  2729100000100: { id: '2729100000100', name: 'Menden_1', water: 'Sieg', siteNo: '100', lat: 50.7979, lon: 7.1591,
    catchmentNo: '272', catchmentName: 'Siegeinzugsgebiet Westlich', catchmentKm2: 2825, distToConflKm: 8.6,
    unit: 'cm', info: [250, 410, 440], mw: 66, mnw: 18, mhw: 364, gaugeDatum: null,
    note: 'Aufgrund der Bildung einer Kiesbank vor dem Pegel kommt es bei Wasserständen von weniger als 30 cm zu Fehlwerten',
    dayBoundary: '00:00+01:00', src: 'bulk', down: null },
  2721390000100: { id: '2721390000100', name: 'Weidenau', water: 'Sieg', lat: 50.9, lon: 8.0, distToConflKm: 130.83,
    unit: 'cm', mw: 27, mnw: 6, mhw: 129, down: '2729100000100' },
  2747900000200: { id: '2747900000200', name: 'Neubrueck', water: 'Erft', lat: 51.1, lon: 6.7, distToConflKm: 9.75,
    catchmentKm2: 1595.43, unit: 'cm', mw: 77, mnw: 57, mhw: 150, info: [145, null, null] },
  2741500000100: { id: '2741500000100', name: 'Arloff', water: 'Erft', lat: 50.6, lon: 6.8, distToConflKm: 88.6,
    catchmentKm2: 114.39, unit: 'cm', mw: 31, mnw: 22, mhw: 91 },
};
// a 2026 shard: Jul 20 … Sep 2 (day 200 … 244) carry readings; the minimum is
// null before day 240 (seed rows) and real from Aug 29 on. Menden_1 gets the
// realistic level, the other gauges a flat one that stays inside MNW…MHW.
function nrwShard(no, y = 2026, level = 40) {
  const n = 365;
  const min = Array(n).fill(null), mean = Array(n).fill(null), max = Array(n).fill(null), cnt = Array(n).fill(null);
  for (let d = 200; d <= 244; d++) {
    mean[d] = level + (d - 200) * 0.1;
    max[d] = mean[d] + 3;
    cnt[d] = 96;
    if (d >= 240) min[d] = mean[d] - 2;
  }
  // Menden_1 rose 2.4 cm from Sep 1 to Sep 2 → +0.1 cm/h day-over-day
  if (no === '2729100000100') { mean[244] = mean[243] + 2.4; max[244] = mean[244] + 3; min[244] = mean[244] - 2; }
  return { id: no, y, min, mean, max, n: cnt, acc: {} };
}
// ---------- the water-temperature record (nrw/temp/) ----------

// Menden_1's temperature year. Two things the real branch has and a flat series
// would not: a stretch the station reported nothing over (a real gap, so the
// band and the line have to break), and a day the source aggregated from less
// than a full day of samples (`acc` below 100, sparse and keyed by day index —
// measured shape 2026-09-10: { id, y, mean[], max[], acc{} }, no minimum at all).
function nrwTempShard(no, y) {
  const n = y % 4 === 0 ? 366 : 365;
  const mean = Array(n).fill(null), max = Array(n).fill(null), acc = {};
  const first = y === 2025 ? 165 : 0;              // 2025-06-15, the record's start
  const last = y === 2026 ? 231 : n - 1;           // 2026-08-20, this station's own right edge
  for (let d = first; d <= last; d++) {
    if (y === 2026 && d >= 200 && d <= 203) continue; // four days nobody reported
    mean[d] = Math.round((12 + 6 * Math.sin(d / 58)) * 100) / 100;
    max[d] = Math.round((mean[d] + 1.4) * 100) / 100;
    if (y === 2026 && d === 228) acc[d] = 62.5;    // aggregated from part of a day
  }
  return { id: no, y, mean, max, acc };
}
// The TEMP meta, which is where the unit comes from: the same site's
// gauges/<no>/meta.json says `cm`, because that is the unit of the LEVEL.
// Hostile in both fields that could reach the plate — `note` is printed
// verbatim in the key, `name` is not printed at all and must stay that way.
const NRW_TEMP_META = {
  id: '2729100000100', name: 'Menden_1<script>', water: 'Sieg', siteNo: '100',
  lat: 50.7979, lon: 7.1591, catchmentNo: '272', catchmentName: 'Siegeinzugsgebiet Westlich',
  unit: '°C', info: [null, null, null], mw: null, mnw: null, mhw: null, gaugeDatum: null,
  note: 'Austausch Messtechnik<img src=x onerror=1>', dayBoundary: '00:00+01:00', src: 'bulk',
};

// ---------- the areal-rain product (nrw/precip/) ----------

// Menden_1's rain year: mostly 2 mm, one wet day, one day nobody reported
// (mm null AND n 0 — the collector's invariant), and a dry stretch of real
// zeros so the plate has to tell "0 mm" from "no day".
function nrwPrecipShard(no, y) {
  const n = y % 4 === 0 ? 366 : 365;
  const mm = Array(n).fill(null), cnt = Array(n).fill(0), med = Array(n).fill(null), mx = Array(n).fill(null);
  for (let d = 0; d < n; d++) {
    if (y === 2026 && d > 244) break;            // the mirror stops at Sep 2
    if (d % 37 === 0) continue;                  // a day no gauge stood behind
    const v = d % 11 === 0 ? 0 : d % 23 === 0 ? 18.5 : 2;
    mm[d] = v; cnt[d] = 5; med[d] = v; mx[d] = v + 1;
  }
  return { id: no, y, mm, n: cnt, med, mx };
}
// ONE rain gauge's own daily record (nrw/rain/<no>/<Y>.json). Same shape the
// mirror writes: a full-length year array whatever the window does, `null` for a
// day this gauge reported nothing, real zeros for dry days. `lastDay` is the
// 0-based day-of-year that gauge's own record ends on.
function nrwRainShard(no, y, lastDay) {
  const n = y % 4 === 0 ? 366 : 365;
  const mm = Array(n).fill(null), imax = Array(n).fill(null);
  for (let d = 0; d < n; d++) {
    if (y === 2026 && d > lastDay) break;   // this gauge's own right edge
    if (d % 29 === 0) continue;             // a day it reported nothing at all
    const v = d % 13 === 0 ? 0 : d % 19 === 0 ? 21.5 : 1.5;
    mm[d] = v; imax[d] = Math.round(v * 25) / 100;
  }
  return { id: no, y, mm, imax, cov: {} };
}
// the last day of 2026 each fixture rain gauge holds, as a 0-based day of year:
// 2026-09-02 is 244, 2026-08-20 is 231
const NRW_RAIN_LAST = { 51089370: 244, 51141131: 231, 44075066: 244, 42170036: 244 };
// nrw/precip/used-by/<no>.json — the reverse of a station plate's member list.
// The first entry's `km` is the distance to the gauge the rain is ROUTED to
// (Weidenau), not to Menden_1, which is exactly the claim the row has to keep
// straight; the second is routed to itself. Menden_1 carries the hostile name
// here, because this list prints the FILE's name, not the index's.
// DELIBERATELY out of the plate's reading order — the fallback first, the
// measurement last. A fixture already in order cannot tell a working sort from
// a missing one (measured: dropping the sort left the suite green).
const NRW_USED_BY = {
  51089370: [
    { no: '9999999', name: 'A gauge this app cannot name', via: 'knn', km: 27.4, at: '9999999' },
    { no: '2747900000200', name: 'Neubrueck', via: 'local', km: 8.2, at: '2747900000200' },
    { no: '2729100000100', name: 'Menden_1<img src=x onerror=1>', via: 'basin', km: 3.13, at: '2721390000100' },
  ],
  // a gauge nobody uses: the file exists and is empty, which is a different
  // fact from "this mirror has no used-by/ at all"
  51141131: [],
};
const NRW_PRECIP_META = {
  schema: 1, id: '2729100000100', name: 'Menden_1', water: 'Sieg', basin: '272', km2: 2825,
  unit: 'mm/d', method: 'unweighted mean over the reporting rain gauges of the upstream closure',
  dayBoundary: '07:00+01:00', levelDayBoundary: '00:00+01:00',
  // markup in the two fields that reach the plate: `align` is printed in the key
  // verbatim, and `set[].name` is printed once per member since the member list
  // landed (2026-09-10). Until then the set was read for its LENGTH alone and
  // this name proved nothing — the row it feeds is now the anchor of its own test
  align: 'rain day d = [d 07:00, d+1 07:00) MEZ<img src=x onerror=1>; overlaps level day d 17 h, d+1 7 h',
  minCoveragePct: 50, maxMmPerDay: 400, nRain: 5, nUpstream: 3,
  upstream: ['2721390000100', '2729100000100'],
  set: [{ no: '51089370', name: 'Hennef<script>', km: 3.13, via: 'orphan', at: '2729100000100' }],
};
const NRW_RESPONSE = {
  schema: 1, id: '2729100000100', window: { from: '2024-09-04', to: '2026-09-02', days: 729 },
  nRain: 5, minCoveragePct: 50,
  align: 'rain day d = [d 07:00, d+1 07:00) MEZ; overlaps level day d 17 h, d+1 7 h',
  lags: [{ lag: 0, r: 0.12, n: 700 }, { lag: 1, r: 0.59, n: 700 }, { lag: 2, r: 0.31, n: 700 },
    { lag: 3, r: 0.1, n: 700 }, { lag: 4, r: -0.08, n: 700 }, { lag: 5, r: -0.21, n: 700 },
    { lag: 6, r: -0.05, n: 700 }, { lag: 7, r: 0.01, n: 700 }],
  peakLag: 1, rPeak: 0.59, nPeak: 700,
  events: { thresholdMm: 10, n: 58, risePer10mm: 13.4 },
  unit: { r: 'pearson', rise: 'cm per 10 mm of rain around the gauge' },
};
// The fleet-wide hourly response class (nrw/hourly/lag.json). MENDEN_1 is in it
// at class 1; the second id is there so `gauges` is not a one-entry object that
// every lookup would find by accident.
const NRW_LAG = {
  schema: 1, generated: '2026-09-08', ruleVersion: 2, lagRuleVersion: 1,
  rule: {
    classes: [[0, 1], [2, 8], [9, null]], minR: 0.25, rotations: 99, fdrQ: 0.05,
    rotationGuardH: 168, maxLagH: 48, minPairFrac: 0.3, minRainHourFrac: 0.05, rainHourMm: 0.1,
  },
  window: { from: '2026-07-03T15:00Z', to: '2026-09-08T03:00Z', hours: 1597 },
  inputs: { sha256: 'f'.repeat(64), files: 1674 },
  counts: {
    daily: 275, notInHires: 24, noDailySet: 0, attempted: 251, withPeak: 224,
    // 27 of the 29 that reached no peak did so for want of wet hours; the other
    // two stand for the three OTHER codes `noPeak` aggregates, which the plate
    // must not print as "too few hours of rain"
    noPeak: 29, noPeakWhy: { wetHours: 27, pairs: 1, noPositiveLag: 1, noPair: 0 },
    weak: 56, notSignificant: 6, unclassed: 0, published: 162, byClass: [101, 49, 12],
  },
  note: 'a class describes this rolling window, not the gauge.',
  gauges: { 2729100000100: 1, 2821530000200: 0 },
};
// 16 basins in the real file; three is enough to carry every case the plate has
// to draw: a linked basin, a thin one, and one with no gauged river at all.
const NRW_RAIN_OVERVIEW = (() => {
  const day = i => (i % 13 === 0 ? null : i % 7 === 0 ? 0 : i % 5 === 0 ? 12.5 : 1.5);
  const mm = Array.from({ length: 90 }, (_, i) => day(i));
  const n = mm.map(v => (v == null ? 0 : 4));
  return {
    schema: 1, generated: '2026-09-03', sourceExportAt: '2026-09-03T14:11:00Z',
    window: { from: '2026-06-05', to: '2026-09-02', days: 90 },
    align: 'rain day d = [d 07:00, d+1 07:00) MEZ; overlaps level day d 17 h, d+1 7 h',
    bins: [0.5, 3.5, 9.5],
    basins: [
      { no: '272', name: 'Sieg', river: 'SIEG', km2: 2825, set: 32, gauges: 27, mm, n, sum7: 19, n7: 7 },
      { no: '274', name: 'Erft<script>', river: 'ERFT', km2: 1595, set: 3, gauges: 14, mm, n, sum7: 9.8, n7: 7 },
      { no: '2772', name: 'Emschereinzugsgebiet', river: null, km2: null, set: 2, gauges: 0,
        mm: Array(90).fill(null), n: Array(90).fill(0), sum7: null, n7: 0 },
    ],
  };
})();

// serve the mirror (and nothing else) through getJson; every URL asked is recorded
const nrwStub = `
  globalThis.__nrw = [];
  getJson = async url => {
    globalThis.__nrw.push(url);
    if (url === 'nrw/manifest.json') return ${JSON.stringify(NRW_MANIFEST)};
    if (url === 'archive/manifest.json') return { stations: { 'bonn-uuid': { n: 'BONN', w: 'RHEIN', from: 2000, to: 2026 } } };
    let m = /^nrw\\/gauges\\/(\\d+)\\/meta\\.json$/.exec(url);
    if (m) { const meta = ${JSON.stringify(NRW_META)}[m[1]]; if (meta) return meta; }
    m = /^nrw\\/gauges\\/(\\d+)\\/(\\d{4})\\.json$/.exec(url);
    if (m && ${JSON.stringify(NRW_META)}[m[1]]) {
      if (m[2] === '2026') return (${nrwShard.toString()})(m[1], 2026, m[1] === '2729100000100' ? 40 : 60);
      if (m[2] === '2024' || m[2] === '2025') { const s = (${nrwShard.toString()})(m[1], +m[2], 50); return s; }
    }
    m = /^nrw\\/precip\\/(\\d+)\\/meta\\.json$/.exec(url);
    if (m && m[1] === '2729100000100') return ${JSON.stringify(NRW_PRECIP_META)};
    m = /^nrw\\/precip\\/(\\d+)\\/response\\.json$/.exec(url);
    if (m && m[1] === '2729100000100') return ${JSON.stringify(NRW_RESPONSE)};
    m = /^nrw\\/precip\\/(\\d+)\\/(\\d{4})\\.json$/.exec(url);
    if (m && m[1] === '2729100000100') return (${nrwPrecipShard.toString()})(m[1], +m[2]);
    m = /^nrw\\/temp\\/(\\d+)\\/meta\\.json$/.exec(url);
    if (m && m[1] === '2729100000100') return ${JSON.stringify(NRW_TEMP_META)};
    m = /^nrw\\/temp\\/(\\d+)\\/(\\d{4})\\.json$/.exec(url);
    if (m && m[1] === '2729100000100') return (${nrwTempShard.toString()})(m[1], +m[2]);
    if (url === 'nrw/precip/overview.json') return ${JSON.stringify(NRW_RAIN_OVERVIEW)};
    m = /^nrw\\/precip\\/used-by\\/(\\d+)\\.json$/.exec(url);
    if (m && ${JSON.stringify(NRW_USED_BY)}[m[1]]) return ${JSON.stringify(NRW_USED_BY)}[m[1]];
    m = /^nrw\\/rain\\/(\\d+)\\/(\\d{4})\\.json$/.exec(url);
    if (m && ${JSON.stringify(NRW_RAIN_LAST)}[m[1]] != null) {
      return (${nrwRainShard.toString()})(m[1], +m[2], ${JSON.stringify(NRW_RAIN_LAST)}[m[1]]);
    }
    if (url === 'nrw/hourly/lag.json') return ${JSON.stringify(NRW_LAG)};
    const e = new Error('404 ' + url); e.status = 404; throw e;
  };
  lanukManifestP = null; // the boot's attempt ran against the offline stub — start over`;
const nrwApp = (opts = {}) => {
  const app = loadApp({ now: NRW_NOW, ...opts });
  app.run(nrwStub);
  return app;
};
const nrwUrls = app => app.run('globalThis.__nrw');

test('lanuk ids: the predicate, the number, and the one place the two layouts differ', () => {
  const app = loadApp({ now: NRW_NOW });
  assert.equal(app.run(`isLanukId('lanuk-2729100000100')`), true);
  assert.equal(app.run(`isLanukId('a6ee8177-107b-47dd-bcfd-30960ccc6e9c')`), false, 'a WSV uuid is not a LANUK id');
  assert.equal(app.run(`isLanukId(null)`), false);
  assert.equal(app.run(`lanukNo('lanuk-2729100000100')`), '2729100000100');
  assert.equal(app.run(`seriesBase('lanuk-2729100000100')`), 'nrw/gauges/2729100000100/');
  assert.equal(app.run(`seriesBase('bonn-uuid')`), 'archive/bonn-uuid/', 'the WSV bundle keeps its uuid directory');
  assert.equal(app.run('stationId()'), null, 'a WSV station (or an unknown name) has no id — it is addressed by name');
});

test('lanuk adapter: MNW/MW/MHW become characteristic values, the state is synthesised', () => {
  const app = loadApp({ now: NRW_NOW });
  const meta = NRW_META['2729100000100'];
  const gauge = v => app.run(`lanukGaugeFrom(${JSON.stringify(meta)}, { timestamp: '2026-09-01T23:00:00.000Z', value: ${v} })`);
  const g = gauge(48);
  assert.deepEqual(g.characteristicValues.map(c => c.shortname), ['MNW', 'MW', 'MHW']);
  assert.equal(g.currentMeasurement.stateMnwMhw, 'normal');
  assert.equal(gauge(10).currentMeasurement.stateMnwMhw, 'low', 'below MNW');
  assert.equal(gauge(400).currentMeasurement.stateMnwMhw, 'high', 'above MHW');
  assert.equal(g.unit, 'cm');
  assert.equal(g.gaugeZero, null, 'the source publishes no gauge datum');
  // …and the existing readers work on it unchanged
  app.run(`state.gauge = ${JSON.stringify(g)}`);
  assert.equal(app.run(`charValue('MHW')`), 364);
  assert.equal(app.run(`elevOf(state.gauge, state.gauge.currentMeasurement)`), null, 'no datum → no elevation, no throw');
  assert.equal(app.run(`troubleKind(state.gauge.currentMeasurement.stateMnwMhw)`), 'normal');
  // a station without an MNW/MHW pair says so instead of guessing
  assert.equal(app.run(`lanukGaugeFrom({ name: 'X', mw: 30 }, { timestamp: 't', value: 20 }).currentMeasurement.stateMnwMhw`), 'unknown');
  const info = app.run(`lanukInfoFrom(${JSON.stringify(meta)}, 'lanuk-2729100000100')`);
  assert.equal(info.water.shortname, 'SIEG', 'the water is UPPERCASE like every WSV water, so river: links resolve');
  assert.equal(info.km, 8.6, 'the distance to the mouth stands in for the km');
  assert.deepEqual(info.timeseries.map(t => t.shortname), ['W'], 'so noWaterLevelError never fires');
  assert.equal(info.uuid, undefined, 'no uuid — the id is the key');
});

test('dayLow: the minimum where stored, else the daily mean, else nothing', () => {
  const app = loadApp({ now: NRW_NOW });
  assert.equal(app.run(`dayLow({ min: [5], mean: [7], max: [9] }, 0)`), 5);
  assert.equal(app.run(`dayLow({ min: [null], mean: [7], max: [9] }, 0)`), 7, 'a seed day: mean as the low');
  assert.equal(app.run(`dayLow({ max: [9] }, 0)`), null, 'the WSV bundle has no mean — a missing min stays missing');
  assert.equal(app.run(`dayLow({ min: [null], mean: [null], max: [9] }, 0)`), null);
});

test('lanuk index: names join the finder sets, a WSV name is never overwritten', () => {
  const app = loadApp({ now: NRW_NOW, storage: WARM_STATIONS });
  const before = app.run(`JSON.stringify(stationMeta.get('BONN'))`);
  const added = app.run(`mergeLanukIndex(${JSON.stringify({
    ...NRW_MANIFEST,
    gauges: {
      ...NRW_MANIFEST.gauges,
      1: { n: 'Bonn', w: 'Rhein', from: '2024-09-04', to: '2026-09-02' },
      // advertised S, delivered without a value (four Rur gauges, 2026-09-06): not a gauge here
      123456: { n: 'St. Obermaubach UW', w: 'Rur', b: '282', site: '104', src: 'station', empty: true },
    },
  })})`);
  assert.equal(added, 4, 'four gauges with a series; the temperature-only site, the empty series and the WSV collision stay out');
  assert.equal(app.run(`knownStations.has('ST. OBERMAUBACH UW')`), false, 'an empty series never reaches the finder');
  assert.equal(app.run(`JSON.stringify(stationMeta.get('BONN'))`), before, 'BONN is still the WSV entry');
  assert.equal(app.run(`knownStations.has('MENDEN_1')`), true);
  assert.equal(app.run(`stationMeta.get('MENDEN_1').id`), 'lanuk-2729100000100');
  assert.equal(app.run(`stationMeta.get('MENDEN_1').w`), 'SIEG');
  assert.equal(app.run(`resolveStation('menden_1')`), 'MENDEN_1', 'the folded name resolves to the UPPERCASE key');
  // the colliding gauge is WSV's, so its water is not registered as a LANUK water either
  assert.deepEqual(app.run(`[...lanukWaters.keys()].sort()`), ['ERFT', 'SIEG']);
  assert.equal(app.run(`knownWaters.has('SIEG')`), true, 'typing a LANUK water opens river mode');
  assert.equal(app.run(`wsvWaters.has('SIEG')`), false);
  // the finder ranks them like any other gauge
  assert.ok(app.run(`finderMatches('mend')`).some(m => m.name === 'MENDEN_1'));
  // the WSV list arriving AFTER the merge still wins its own names
  app.run(`fillDatalist([{ n: 'MENDEN_1', w: 'RUHR', km: 1 }])`);
  assert.equal(app.run(`stationMeta.get('MENDEN_1').id`), undefined, 'fillDatalist writes without an id: the name is WSV\'s now');
  assert.equal(app.run(`mergeLanukIndex(${JSON.stringify(NRW_MANIFEST)})`), 3, 'and the merge no longer touches it');
});

// the live lists a cold cache has to fetch: WESEL is on the Rhine for WSV and
// on the Lippe for LANUK (measured 2026-09-06, BRAKE collides the same way)
const coldLists = `
  const live = getJson;
  getJson = async url => {
    globalThis.__nrw.push(url);
    if (url === API + '/stations.json') return [
      { shortname: 'WESEL', water: { shortname: 'RHEIN' }, km: 814, latitude: 51.6, longitude: 6.6 },
      { shortname: 'BONN', water: { shortname: 'RHEIN' }, km: 654.8 },
    ];
    if (url === API + '/waters.json') return [{ shortname: 'RHEIN' }];
    if (url === 'nrw/manifest.json') {
      const m = await live(url);
      return { ...m, gauges: { ...m.gauges, 39899002: { n: 'Wesel', w: 'Lippe', b: '278', site: '100', src: 'bulk', from: '2024-09-04', to: '2026-09-02', days: 729 } } };
    }
    return live(url);
  };`;

test('cold cache: the LANUK merge waits for the WSV names, and a shared name stays WSV\'s', async () => {
  const app = nrwApp({ search: '?station=WESEL' });
  app.run(coldLists);
  assert.equal(app.run('knownStations.size'), 0, 'nothing cached, nothing fetched yet');
  await app.run('lanukIndex()');
  assert.equal(app.run(`knownStations.has('WESEL') && stationMeta.get('WESEL').id === undefined`), true, 'the merge pulled the WSV list in first');
  const order = nrwUrls(app);
  assert.ok(order.indexOf(`${app.run('API')}/stations.json`) < order.indexOf('nrw/manifest.json'), `stations.json before the manifest: ${order.join(', ')}`);
  assert.equal(app.run(`stationMeta.get('WESEL').w`), 'RHEIN', 'the Rhine gauge keeps its name');
  assert.equal(app.run('stationId()'), null, 'WESEL is addressed by name — the WSV gauge, never lanuk-39899002');
  assert.equal(app.run(`knownStations.has('BONN')`), true, 'the whole WSV list is in, not only the collision');
  assert.deepEqual(app.run(`[...lanukWaters.keys()].sort()`), ['ERFT', 'SIEG'], 'the colliding gauge registers no LANUK water either');
  // one list per session: the finder, the map and the merge share the fetch
  await app.run('loadStationList()');
  await app.run('loadStationList()');
  assert.equal(nrwUrls(app).filter(u => u.endsWith('/stations.json')).length, 1, 'one stations.json fetch per session');
});

test('river fallback: a water the WSV list is not in yet is never handed to the mirror', async () => {
  const app = nrwApp({ search: '?river=RHEIN' });
  app.run(`const live = getJson; getJson = async url => {
    globalThis.__nrw.push(url);
    if (url === API + '/waters.json' || url === API + '/stations.json') { const e = new Error('503'); e.status = 503; throw e; }
    return live(url);
  }`);
  app.run(`wsvWaters.clear()`);
  await app.run('lanukIndex()');
  app.run(`lanukWaters.set('RHEIN', ['lanuk-39899002'])`); // the mirror knows Rhine gauges of its own
  assert.equal(await app.run(`lanukRiverFallback('RHEIN')`), null, 'the WSV water list is unknown: no fallback, the error stands');
  app.run(`wsvWaters.add('EMS'); state.river = 'ERFT'`); // the list is in, and it has no ERFT
  const erft = await app.run(`lanukRiverFallback('ERFT')`);
  assert.ok(Array.isArray(erft) && erft.length === 2 && erft.every(id => id.startsWith('lanuk-')), `the two mirrored Erft gauges: ${JSON.stringify(erft)}`);
  app.run(`wsvWaters.add('ERFT'); state.river = 'ERFT'`);
  assert.equal(await app.run(`lanukRiverFallback('ERFT')`), null, 'a water WSV names stays WSV\'s');
});

test('switching to a mirrored gauge leaves no poll timer behind', async () => {
  const app = nrwApp();
  app.run(coldLists);
  await app.run('lanukIndex()');
  app.run(`switchStation('MENDEN_1')`);
  // the mirrored loader disarms the poll synchronously, so the switch's own
  // arming has to come first — checked right here, before any fetch settles
  assert.equal(app.run('refreshTimer'), null, 'the loader disarmed the poll and the switch did not re-arm it');
  await app.run('loadData()');
  assert.equal(app.run('state.feed && state.feed.live'), false, 'the mirrored loader answered');
  assert.equal(app.run('refreshTimer'), null, 'and a second loader run leaves it disarmed');
});

// ---------- three audit findings of 2026-09-09, each a line or three ----------

test('turning the phone repaints the plate at the density breakpoint', () => {
  // the only resize listener closed the autocomplete; a rotation left the
  // desktop plate standing until the next data tick — never, in ?rain/?total
  const app = loadApp({ width: 1200 });
  assert.ok(app.mediaQueries().includes('(max-width: 544px)'),
    `the page listens at the breakpoint plateDensity() reads (${app.mediaQueries()})`);
  app.run('renderQueued = false');
  app.fireMedia('(max-width: 544px)', { matches: true });
  assert.equal(app.run('renderQueued'), true, 'crossing it schedules a render');
});

test('going Back restores the range without overwriting the remembered preference', () => {
  // setHistory wrote localStorage before looking at `push`, so the popstate
  // restore path (push=false) silently turned a 1Y habit into 30D
  const app = loadApp({ storage: { 'pegel.history': '1y' } });
  app.run(`historyKey = '1y'`);
  app.run(`setHistory('30d', false)`);
  assert.equal(app.run('historyKey'), '30d', 'the view follows the URL being restored');
  assert.equal(app.localStorage['pegel.history'], '1y', 'the preference does not');
  app.run(`setHistory('7d')`);
  assert.equal(app.localStorage['pegel.history'], '7d', 'a click still saves it');
});

test('loadRepoManifest: concurrent callers share one fetch, not one each', async () => {
  // the guard compared the VALUE (undefined until the await resolved), so three
  // callers in the same tick sent three requests for the 737-station index
  const app = nrwApp();
  await app.run('Promise.all([loadRepoManifest(), loadRepoManifest(), loadRepoManifest()])');
  assert.equal(nrwUrls(app).filter(u => u === 'archive/manifest.json').length, 1, `${nrwUrls(app)}`);
  const m = await app.run('loadRepoManifest()');
  assert.ok(m['bonn-uuid'], 'and the value is still the value');
});

test('loadRepoManifest: one map over both mirrors, LANUK gauges keyed by their id', async () => {
  const app = nrwApp();
  await app.run('lanukIndex()');
  const m = await app.run('loadRepoManifest()');
  assert.ok(m['bonn-uuid'], 'the WSV entries are still there');
  const e = m['lanuk-2729100000100'];
  assert.equal(e.n, 'Menden_1');
  assert.equal(e.w, 'SIEG');
  assert.equal(e.source, 'LANUK NRW');
  assert.equal(e.none, false);
  assert.equal(m['lanuk-4711'].none, true, 'a temperature-only site is a known gap, like a WSV none-entry');
  assert.equal(nrwUrls(app).filter(u => u === 'nrw/manifest.json').length, 1, 'one index fetch per session');
});

test('loadRepoArchive: a LANUK station reads its year shards, mean-as-low on seed days', async () => {
  const app = nrwApp({ search: '?station=MENDEN_1' });
  await app.run('lanukIndex()');
  app.run(`station = 'MENDEN_1'; state.info = lanukInfoFrom(${JSON.stringify(NRW_META['2729100000100'])}, 'lanuk-2729100000100')`);
  await app.run('loadRepoArchive()');
  const urls = nrwUrls(app).filter(u => u.startsWith('nrw/gauges/'));
  assert.deepEqual(urls, ['nrw/gauges/2729100000100/2024.json', 'nrw/gauges/2729100000100/2025.json', 'nrw/gauges/2729100000100/2026.json'],
    'one shard per year the manifest lists, under the LANUK path');
  assert.equal(app.run('state.repoArchive'), 'available');
  assert.equal(app.run('archiveSource()'), 'LANUK NRW');
  const arch = app.run(`loadArchive('MENDEN_1')`);
  assert.equal(arch.length, 3 * 45 * 2, 'two points per archived day, every year');
  // day 200 of 2026 is a seed day: its low is the mean, its high the maximum
  const day200 = Date.UTC(2026, 0, 1) - 36e5 + 200 * 864e5;
  const lo = arch.find(p => p[0] === day200 + 6 * 36e5), hi = arch.find(p => p[0] === day200 + 18 * 36e5);
  assert.equal(lo[1], 40, 'seed day: the mean stands in for the missing minimum');
  assert.equal(hi[1], 43);
  // day 240 has a real minimum
  const day240 = Date.UTC(2026, 0, 1) - 36e5 + 240 * 864e5;
  assert.equal(arch.find(p => p[0] === day240 + 6 * 36e5)[1], 42, 'a real minimum is used as is');
  assert.equal(app.run('state.lowIsMeanUntil'), Date.UTC(2026, 0, 1) - 36e5 + 239 * 864e5,
    'the newest seed day is remembered, so the plates can say where the real minimum starts');
  // the foot follows the feed the station loader sets (lanukFeed): mirrored, not live
  app.run(`state.feed = { name: LANUK, live: false }`);
  assert.equal(app.run('yearsViewModel().source'), 'LANUK NRW daily archive · unvalidated raw data · no live feed',
    'the years foot says there is no live feed, like every other LANUK plate');
  app.run(`state.feed = null`);
  assert.equal(app.run('yearsViewModel().source'), 'LANUK NRW daily archive · unvalidated raw data');
  // the heat key prints the range in the gauge's unit through fmtLevel — LANUK
  // means carry three decimals and once read "195.76999999999998 cm" in a browser
  const key = app.run('renderYearsLegend(yearsViewModel())');
  assert.match(key, /\d+ cm → \d+ cm — darker is higher water/, key);
  assert.ok(!/\d\.\d{3,}/.test(key), 'no float noise in the key');
});

test('history key: the mean-as-low caveat is bound to seed days inside the window', async () => {
  const app = nrwApp({ search: '?station=MENDEN_1' });
  await app.run('lanukIndex()');
  app.run(`station = 'MENDEN_1'; state.info = lanukInfoFrom(${JSON.stringify(NRW_META['2729100000100'])}, 'lanuk-2729100000100')`);
  await app.run('loadRepoArchive()');
  app.run(`state.archive = loadArchive('MENDEN_1')`);
  const at = key => app.run(`(() => { historyKey = '${key}'; const h = historyViewModel(); return { seed: h.seed, html: renderHistory(h) }; })()`);
  const wide = at('30d');
  assert.ok(wide.seed, 'a 30-day window reaches into the seed rows');
  assert.ok(wide.seed.text.startsWith('Before 2026-08-29'), `names the first day with a real minimum: ${wide.seed.text}`);
  assert.ok(wide.html.includes(`<dd class="warn">${wide.seed.text}</dd>`), 'and the key carries it as a warning');
  const narrow = at('7d');
  assert.equal(narrow.seed, null, 'a window of real-minimum days only carries no caveat');
  assert.ok(!narrow.html.includes('Before 2026-08-29'));
  // the years view draws day mids from the same points, so its key says it too
  app.run(`state.gauge = lanukGaugeFrom(${JSON.stringify(NRW_META['2729100000100'])}, { timestamp: '2026-09-01T23:00:00.000Z', value: 48 })`);
  assert.ok(app.run('renderYears(yearsViewModel())').includes('Before 2026-08-29'), 'the years key names the seed rows as well');
  app.run(`state.lowIsMeanUntil = null`);
  assert.ok(!app.run('renderYears(yearsViewModel())').includes('Before 2026-'), 'and drops it for a station with real minima throughout');
});

test('?station=MENDEN_1: the seam loads a full station plate off the mirror, with no live feed', async () => {
  const app = nrwApp({ search: '?station=MENDEN_1' });
  await app.run('lanukIndex()');
  app.run(`refreshTimer = setInterval(loadData, REFRESH_MS)`); // what the boot armed before it knew
  await app.run('loadData()');
  assert.equal(app.run('state.error'), null);
  assert.equal(app.run('state.info.shortname'), 'Menden_1');
  assert.equal(app.run('state.info.water.shortname'), 'SIEG');
  const cur = app.run('state.gauge.currentMeasurement');
  assert.equal(cur.value, 44.3 + 2.4, 'the newest daily mean is the reading');
  assert.equal(cur.timestamp, '2026-09-01T23:00:00.000Z', 'stamped at the MEZ start of its day — a day old, honestly');
  assert.equal(cur.stateMnwMhw, 'normal');
  assert.deepEqual(app.run('state.lanuk.stages'), [250, 410, 440], 'the alert stages ride beside the gauge, not in it');
  assert.equal(app.run('state.gauge.stages'), undefined);
  assert.equal(app.run('state.feed.live'), false);
  assert.equal(app.run('refreshTimer'), null, 'no live feed → the 5-minute poll is disarmed');
  assert.equal(app.run('state.repoArchive'), 'available');
  assert.ok(app.run(`JSON.parse(localStorage.getItem('pegel.recent'))`).includes('MENDEN_1'), 'a gauge that answered earns its chip');
  // the session-level name lists (stations.json, waters.json) are the merge's price on a cold
  // cache; the GAUGE itself never touches the live API, and there is no weather request
  const liveCalls = nrwUrls(app).filter(u => (u.includes('pegelonline') && !/\/(stations|waters)\.json$/.test(u)) || u.includes('open-meteo'));
  assert.deepEqual(liveCalls, [], 'no live API for the gauge, no weather request');
  // the trend is day-over-day, not the low-to-high spread of the stored day
  assert.ok(Math.abs(app.run('trendPerHour()') - 0.1) < 1e-9, `+2.4 cm over one day → +0.1 cm/h: ${app.run('trendPerHour()')}`);
  // the loader kicked the shard backfill off without waiting for it — let it land
  await new Promise(r => setTimeout(r, 20));
  assert.ok(app.run('state.archive.length') > 0, 'the mirrored shards are the history');
  // the plate says what the number is and where it came from
  const html = app.run('renderStation(stationViewModel())');
  const vm = app.run('stationViewModel()');
  assert.equal(vm.history.empty, false, 'a 30-day window off the mirror is not empty');
  assert.equal(vm.source, 'LANUK NRW · daily mean · 2026-09-02 · mirrored 2026-09-03 17:41 UTC · no live feed');
  assert.ok(!vm.source.includes('refreshes every 5 min'));
  assert.ok(html.includes('<dt>reading</dt>'), 'the facts row names the reading as a daily mean');
  assert.ok(html.includes('daily mean · 2026-09-02'));
  assert.ok(html.includes('Kiesbank'), 'the operator\'s own caveat is on the plate');
  // the operator's MNW/MW/MHW feed the scene's marks (and would ride on the
  // history chart the moment the window's range reaches them — at 40–50 cm
  // none of 18 / 66 / 364 is inside it, exactly like a WSV gauge)
  assert.ok(html.includes('long-term mean low / mean / high water'), 'the scene key names the operator\'s means');
  assert.deepEqual(vm.history.marks, [], 'reference lines outside the drawn range stay off the chart');
  assert.deepEqual(vm.scene.marks.map(m => m.key).sort(), ['MHW', 'MNW', 'MW']);
  assert.ok(!html.includes('>24H<') && !html.includes('>3D<') && html.includes('>7D<'), 'one value a day: no 24 h window on offer');
  assert.ok(html.includes('no elevation profile'), 'the neighbour block says why it is empty');
  assertNamed(svgAt(html), keyClasses(html), 'the LANUK station scene');
  // the weather poll returns before it asks anything
  const hits = await app.run(`(async () => { let n = 0; const g = getJson; getJson = async () => { n++; return {}; }; await loadWeather(); getJson = g; return n; })()`);
  assert.equal(hits, 0);
  // the years view is the same plate off the same points
  app.run(`viewMode = 'years'`);
  const years = app.run('renderYears(yearsViewModel())');
  assert.ok(years.includes('LANUK NRW') || app.run('yearsViewModel()').source.includes('LANUK NRW'), 'the years foot names the source');
  // switching away resets every feed-owned slot
  app.run(`switchStation('BONN')`);
  assert.equal(app.run('state.feed'), null);
  assert.equal(app.run('state.lanuk'), null);
  assert.equal(app.run('state.lowIsMeanUntil'), null);
});

test('a cold boot on a LANUK deep link routes through the live API\'s 404 to the mirror', async () => {
  // no index yet: loadData goes to PEGELONLINE first, which does not know the
  // name; the 404 path then waits for the index and re-routes
  const app = loadApp({ now: NRW_NOW, search: '?station=MENDEN_1' });
  app.run(nrwStub);
  app.run(`const live = getJson; getJson = async url => {
    if (url.startsWith('${'https://www.pegelonline.wsv.de'}')) { const e = new Error('404'); e.status = 404; throw e; }
    return live(url);
  }`);
  await app.run('loadData()');
  assert.equal(app.run('state.error'), null, 'no error stands');
  assert.equal(app.run('state.info && state.info.shortname'), 'Menden_1');
  assert.equal(app.run('state.feed && state.feed.name'), 'LANUK NRW');
});

test('?river=ERFT: the LANUK river plate lists every gauge in flow order, mouth last', async () => {
  const app = nrwApp({ search: '?river=ERFT' });
  app.run(`lanukWaters.clear(); wsvWaters.clear(); wsvWaters.add('RHEIN')`); // the WSV water list is in, and it has no ERFT
  await app.run('lanukIndex()');
  app.run(`refreshTimer = setInterval(loadRiver, REFRESH_MS)`);
  await app.run('loadRiver()');
  assert.equal(app.run('state.error'), null);
  assert.equal(app.run('refreshTimer'), null, 'no poll for a mirrored river');
  // the session-level list fetches (stations.json, waters.json) are the cold cache's price;
  // the RIVER itself is never requested from the live API
  assert.ok(!nrwUrls(app).some(u => u.includes('waters=ERFT')), 'a water only the mirror knows never asks the live API for its gauges');
  const st = app.run('state.riverStations');
  assert.deepEqual(st.map(s => s.name), ['Neubrueck', 'Arloff'], 'km-sorted like every river (km = distance to the mouth)');
  assert.ok(st.every(s => s.elev === null), 'no gauge datum anywhere → nothing to plot');
  assert.ok(st.every(s => s.id && s.id.startsWith('lanuk-')), 'each row carries the id the wave view fetches by');
  const { vm, html } = app.run(`(() => { const vm = riverViewModel(state.riverStations); return { vm, html: renderRiver(vm) }; })()`);
  assert.equal(vm.lowKmDown, true, 'downstream is the low km, so the mouth is on the right');
  assert.deepEqual(vm.index.map(s => s.name), ['Arloff', 'Neubrueck'], 'the list runs upstream first: Arloff (88.6 km) before Neubrueck (9.75 km)');
  assert.equal(vm.source, 'LANUK NRW · mirrored 2026-09-03 17:41 UTC · no live feed');
  assert.equal(vm.mirrored, true);
  assert.ok(html.includes('mirrored, no live feed') && !html.includes('live water-surface elevation'),
    'the subtitle promises neither a live reading nor an elevation for a mirrored water');
  assert.ok(html.includes('no elevation profile to draw'), 'the profile block says why there is no chart');
  assert.ok(!html.includes('class="chart river"'), 'and draws none');
  assert.ok(html.includes('km counts DOWN to the mouth'), 'the key explains what km means here');
  assert.ok(html.includes('data-nav="Arloff"') && html.includes('data-nav="Neubrueck"'), 'every gauge is tappable');
  assertNamed(svgAt(html), keyClasses(html), 'the LANUK river plate');
  // the wave view draws the mirrored days — mean per day — and asks no live API
  app.run(`viewMode = 'wave'; waveData = null`);
  await app.run('loadWave()');
  const wave = app.run('waveData');
  assert.ok(wave.rows && wave.rows.length === 2, `two rows: ${JSON.stringify(wave)}`);
  assert.ok(!nrwUrls(app).some(u => u.includes('measurements.json')), 'no REST call for a mirrored gauge');
  const neu = wave.rows.find(r => r.name === 'Neubrueck');
  const present = neu.vals.filter(v => v != null);
  assert.ok(present.length >= 40, 'the window is filled from the shards');
  assert.ok(Math.abs(present[present.length - 1] - 64.4) < 1e-9, 'the newest cell is the daily MEAN of Sep 2, not a min/max mid');
  assert.equal(app.run('waveViewModel(waveData)').source, 'LANUK NRW daily archive · no live feed');
});

test('the prompt promises a refresh only where there is a feed to refresh', async () => {
  const wsv = loadApp({ search: '?station=BONN' });
  wsv.run('applyModeChrome()');
  assert.equal(wsv.el('cmd-deco').textContent, ' --refresh 300s', 'a WSV gauge IS polled every 5 minutes');

  const station = nrwApp({ search: '?station=MENDEN_1' });
  await station.run('loadData()');
  assert.equal(station.run('state.feed && state.feed.live'), false, 'the mirror is not a live feed');
  assert.equal(station.el('cmd-deco').textContent, ' --mirror daily',
    'a mirrored gauge says what it really is: a daily export');

  // a mirrored river learns its feed only once the gauges are in, so the
  // chrome has to be reapplied there rather than at the mode switch
  const river = nrwApp({ search: '?river=ERFT' });
  river.run(`lanukWaters.clear(); wsvWaters.clear(); wsvWaters.add('RHEIN')`);
  await river.run('lanukIndex()');
  await river.run('loadRiver()');
  assert.equal(river.el('cmd-deco').textContent, ' --mirror daily', 'and so does a mirrored river');
});

test('a mirrored wave ends at the mirror\'s own edge, not at the clock', async () => {
  // the export is ~24 h old and the workflow runs daily, so the clock leaves
  // days on the right that no mirrored gauge can ever fill
  const later = Date.UTC(2026, 8, 8, 12); // six days past the newest mirrored gauge day
  const app = nrwApp({ search: '?river=ERFT', now: later });
  app.run(`lanukWaters.clear(); wsvWaters.clear(); wsvWaters.add('RHEIN')`);
  await app.run('lanukIndex()');
  await app.run('loadRiver()');
  app.run(`viewMode = 'wave'; waveData = null`);
  await app.run('loadWave()');
  const vm = app.run('waveViewModel(waveData)');
  assert.equal(app.run('waveRightEdge()'), Math.floor(Date.UTC(2026, 8, 3) / 864e5),
    "the window stops at the mirror's stated edge rather than the clock");
  assert.equal(vm.to, '2026-09-02', 'and the DRAWING stops one day earlier still, where the means end');
  for (const r of vm.rows) {
    const last = r.cells[r.cells.length - 1];
    assert.ok(last.v != null, `${r.name}: the newest column carries a reading, not the export lag`);
  }
  // A live feed still reaches today, and it KEEPS its empty newest column: a
  // gap there means the feed is down. Its own clock, one day past the data, so
  // the crop that trims the mirror's partial day WOULD reach it.
  const day = Date.UTC(2026, 8, 3, 12);
  const wsv = nrwApp({ search: '?river=ERFT', now: day });
  wsv.run(`lanukWaters.clear(); wsvWaters.clear(); wsvWaters.add('RHEIN')`);
  await wsv.run('lanukIndex()');
  await wsv.run('loadRiver()');
  wsv.run(`state.feed = { name: 'WSV', live: true }; viewMode = 'wave'; waveData = null`);
  await wsv.run('loadWave()');
  const live = wsv.run('waveViewModel(waveData)');
  assert.equal(wsv.run('waveRightEdge()'), Math.floor(day / 864e5), 'a live-fed river keeps the clock as its right edge');
  assert.equal(live.to, '2026-09-03', 'and draws every day up to it');
  assert.equal(live.rows[0].cells[live.rows[0].cells.length - 1].v, null,
    'a dead live feed stays visible as a no-data column, uncropped');

  // a manifest edge AHEAD of the reader's clock (a device clock running behind)
  // may not push the grid into the future
  assert.equal(app.run(`(() => { const w = lanukManifestInfo.window.gauges.to; ` +
    `lanukManifestInfo.window.gauges.to = '2027-01-01T00:00:00.000+01:00'; state.feed = { live: false }; ` +
    `const d = waveRightEdge(); lanukManifestInfo.window.gauges.to = w; return d; })()`),
    Math.floor(later / 864e5), 'the clock still caps the mirror edge');
});

test('cropWaveTail: it takes the export\'s own partial day and never a real outage', () => {
  const app = loadApp({ search: '?river=ERFT' });
  // rows as loadWave leaves them: one `vals` array per gauge, newest day last
  const crop = rows => app.run(`cropWaveTail(${JSON.stringify(rows.map(vals => ({ vals })))}, ${rows[0].length})`);
  const N = null;
  assert.equal(crop([[1, 1, 1], [1, 1, 1]]), 0, 'a complete newest day is not cropped');
  assert.equal(crop([[1, 1, N], [1, 1, N]]), 1, 'the export\'s partial last day is');
  assert.equal(crop([[1, N, N], [1, N, N]]), 0,
    'two empty days are not an export lag but a gap in the mirror — the reader has to see it');
  assert.equal(crop([[1, 1, 1], [1, 1, N], [1, 1, N], [1, 1, N]]), 1, 'one row of four covering the day is not coverage');
  assert.equal(crop([[1, 1, 1], [1, 1, 1], [1, 1, N], [1, 1, N]]), 0, 'half of them is');
  assert.equal(crop([[N, N, N]]), 0, 'a river with nothing in it is drawn empty, not cropped away');
});

test('?river=SIEG on a cold cache: the live API is asked first, the mirror is the fallback', async () => {
  const app = nrwApp({ search: '?river=SIEG' });
  app.run(`lanukWaters.clear(); wsvWaters.clear()`); // no WSV water list yet — the API is reachable, the cache is cold
  app.run(`const mirror = getJson; getJson = async url => {
    if (url.includes('stations.json?waters=SIEG')) return []; // PEGELONLINE: no such water
    if (url.endsWith('/waters.json')) return [{ shortname: 'RHEIN' }]; // the WSV water list: no SIEG on it
    return mirror(url);
  }`);
  await app.run('loadRiver()');
  assert.equal(app.run(`wsvWaters.has('RHEIN')`), true, 'the fallback pulled the WSV water list in before deciding');
  assert.equal(app.run('state.error'), null);
  assert.deepEqual(app.run('state.riverStations').map(s => s.name), ['Menden_1', 'Weidenau']);
  assert.ok(nrwUrls(app).some(u => u === 'nrw/manifest.json'), 'the fallback waited for the index');
});

test('a water both sources name stays WSV\'s: the mirror is never consulted for it', async () => {
  const app = nrwApp({ search: '?river=RHEIN' });
  app.run(`lanukWaters.clear(); wsvWaters.clear(); wsvWaters.add('RHEIN'); lanukWaters.set('RHEIN', ['lanuk-2729100000100'])`);
  let asked = 0;
  app.run(`getJson = async url => {
    if (url.includes('stations.json?waters=RHEIN')) return [
      { shortname: 'BONN', uuid: 'u1', km: 654, timeseries: [{ shortname: 'W', gaugeZero: { value: 40 }, currentMeasurement: { value: 100, stateMnwMhw: 'normal' } }] },
      { shortname: 'KÖLN', uuid: 'u2', km: 688, timeseries: [{ shortname: 'W', gaugeZero: { value: 35 }, currentMeasurement: { value: 120, stateMnwMhw: 'normal' } }] },
    ];
    globalThis.__asked = (globalThis.__asked || 0) + 1; throw new Error('unexpected ' + url);
  }`);
  // let the boot's own loadRiver (fired against the offline stub) settle first,
  // so only the call under test is counted
  await new Promise(r => setTimeout(r, 10));
  app.run('globalThis.__asked = 0');
  await app.run('loadRiver()');
  asked = app.run('globalThis.__asked || 0');
  delete globalThis.__asked;
  assert.deepEqual(app.run('state.riverStations').map(s => s.name), ['BONN', 'KÖLN']);
  assert.equal(asked, 0, 'no mirror file was requested');
  assert.equal(app.run('state.feed'), null, 'a WSV river carries no feed descriptor');
});

test('foldYearsIntoWindow: a shard with a daily mean is drawn from it, the WSV bundle from its mid', () => {
  const app = loadApp({ now: NRW_NOW });
  const day0 = app.run(`epochDay(Date.UTC(2026, 0, 1))`);
  const out = app.run(`(() => {
    const vals = Array(3).fill(null);
    foldYearsIntoWindow([
      { y: 2026, min: [null, 10, null], mean: [7, 12, null], max: [9, 14, 20] },
    ], vals, ${day0});
    return vals;
  })()`);
  assert.deepEqual(out, [7, 12, null], 'the mean where stored — even on a seed day without a minimum; a max alone is not a level');
});

test('lanuk plates: a hostile gauge or water name never reaches markup unescaped', async () => {
  const app = loadApp({ now: NRW_NOW });
  const bad = '<img src=x onerror=alert(1)>&"';
  const meta = { ...NRW_META['2729100000100'], name: bad, water: 'Sieg' + bad, note: 'note ' + bad };
  const html = app.run(`(() => {
    station = 'X';
    state.info = lanukInfoFrom(${JSON.stringify(meta)}, 'lanuk-1');
    state.gauge = lanukGaugeFrom(${JSON.stringify(meta)}, { timestamp: '2026-09-01T23:00:00.000Z', value: 48 });
    state.lanuk = { stages: [], note: ${JSON.stringify('note ' + bad)} };
    state.feed = lanukFeed({ isoDay: '2026-09-02', trend: 0.1 });
    state.archive = []; state.neighbors = [];
    return renderStation(stationViewModel());
  })()`);
  assert.ok(!html.includes('<img'), 'station plate: the name and the operator note are escaped');
  const river = app.run(`(() => {
    state.river = 'SIEG';
    state.feed = { name: 'LANUK NRW', live: false, kmNote: T.lanukKmNote };
    const vm = riverViewModel([
      { name: ${JSON.stringify(bad)}, id: 'lanuk-1', km: 10, elev: null, value: 48, unit: 'cm', kind: 'high' },
      { name: 'B', id: 'lanuk-2', km: 5, elev: null, value: 48, unit: 'cm', kind: 'normal' },
    ]);
    return renderRiver(vm);
  })()`);
  assert.ok(!river.includes('<img'), 'river plate: the name is escaped in the trouble list and the index');
});

// ---------- B2: Meldestufen, the operator's own alert ladder ----------

test('alertStage: the highest rung reached, read in the gauge’s own unit', () => {
  const app = loadApp({ now: NRW_NOW });
  const ms = (v, st) => app.run(`alertStage(${JSON.stringify(v)}, ${JSON.stringify(st)})`);
  const full = [250, 410, 440]; // Menden_1's published ladder
  assert.equal(ms(44, full), 0, 'a normal day reaches nothing');
  assert.equal(ms(249.9, full), 0);
  assert.equal(ms(250, full), 1, 'reaching the threshold IS the stage the operator declares');
  assert.equal(ms(411, full), 2);
  assert.equal(ms(9999, full), 3, 'and it never runs past the ladder');
  assert.equal(ms(null, full), null, 'no reading, no stage');
  assert.equal(ms(300, []), null, 'no ladder, no stage — a WSV gauge is not MS0');
  assert.equal(ms(300, undefined), null);
  // Neubrueck publishes the first threshold only: [145, null, null]
  assert.equal(ms(200, [145, null, null]), 1);
  assert.equal(ms(100, [145, null, null]), 0);
  assert.equal(app.run(`alertTop([145, null, null])`), 1, 'and its ladder tops out at MS1');

  // A LADDER WITH A HOLE is where "highest rung reached" and "how many rungs
  // reached" part company, and only the first agrees with what the plate draws
  // beside the number: at 500 the chart rules a line labelled MS3, so the head
  // must not print MS2 and the glyph must not be the two-thirds sector.
  assert.deepEqual(app.run(`alertLadder([250, null, 440]).map(r => r.key)`), ['MS1', 'MS3']);
  assert.equal(ms(500, [250, null, 440]), 3, 'two thresholds reached, and the top one is MS3');
  assert.equal(ms(300, [250, null, 440]), 1);
  assert.equal(app.run(`alertTop([250, null, 440])`), 3);
  // a hole lower down never renumbers the rungs above it under the reader
  assert.deepEqual(app.run(`alertLadder([null, 410, null]).map(r => r.key)`), ['MS2']);
  assert.equal(ms(420, [null, 410, null]), 2, 'the only published rung is MS2, so reaching it is MS2');

  // the thresholds arrive in the unit the gauge is calibrated in: a gauge that
  // reports metres above a datum is compared raw, or it reads three stages high
  assert.equal(ms(4.2, [3.5, 4.1, 4.4]), 2, 'metres against metres');
  assert.equal(app.run(`/toCm\\(/.test(String(alertStage) + String(alertLadder))`), false,
    'and no conversion is reachable from either function');
});

test('msMark: the sector is the ordinal channel, and no ladder means no mark', () => {
  const app = loadApp({ now: NRW_NOW });
  const mark = (s, o) => app.run(`msMark(${JSON.stringify(s)}${o ? ', ' + JSON.stringify(o) : ''})`);
  // A count of paths is not a check of geometry: the arc's END POINT is what
  // says a third from a half. Anchored on the whole `d`, with the endpoints
  // spelled out — a sweep of s/4 instead of s/3 turns stage 1 into a quarter
  // and stage 2 into a half, and every softer assertion stays green.
  assert.equal(mark(1), '<g class="ms-dot k-ms1">' +
    '<circle class="ms-bg" cx="6.0" cy="6.0" r="5.0" fill="url(#ms-none)"/>' +
    '<path class="ms-sec" fill="url(#ms-dots)" d="M6.0 6.0L6.0 1.0A5.0 5.0 0 0 1 10.3 8.5Z"/>' +
    '<circle class="ms-ring" cx="6.0" cy="6.0" r="5.0"/></g>');
  assert.match(mark(2), /d="M6\.0 6\.0L6\.0 1\.0A5\.0 5\.0 0 1 1 1\.7 8\.5Z"/, 'two thirds, the long way round');
  assert.match(mark(3), /<circle class="ms-sec" cx="6\.0" cy="6\.0" r="5\.0" fill="url\(#ms-cross\)"\/>/, 'three thirds is the whole disc');
  assert.ok(!/ms-sec/.test(mark(0)), 'stage 0 is the bare ring — nothing exceeded, nothing filled');

  // each stage takes its OWN rung of the hatch ramp, in order
  const secHatch = n => {
    const m = /class="ms-sec"[^>]*fill="url\(#ms-(\w+)\)"/.exec(mark(n));
    return m ? m[1] : null;
  };
  assert.deepEqual([0, 1, 2, 3].map(secHatch), [null, 'dots', 'fslash', 'cross'],
    'none → dots → fslash → cross, one rung per stage');

  // no ladder is NOT stage 0: a gauge with no thresholds cannot say "the first
  // one is not reached", so it gets no mark at all
  assert.equal(mark(null), '', 'null draws nothing');
  assert.equal(mark(undefined), '', 'and so does a missing argument');
  // the signature the net view depends on: opts places and sizes it
  assert.match(mark(2, { cx: 40, cy: 12, r: 8 }), /<circle class="ms-ring" cx="40\.0" cy="12\.0" r="8\.0"\/>/);
  assert.match(mark(2, { cx: 40, cy: 12, r: 8 }), /M40\.0 12\.0L40\.0 4\.0A8\.0 8\.0 0 1 1/);
  assert.equal(app.run('typeof msMark'), 'function');
  assert.equal(app.run('typeof msPatternDefs'), 'function');
});

test('the alert-stage key labels are the ladder, in order', () => {
  const app = loadApp({ now: NRW_NOW });
  const keys = app.run('T.msKeys');
  assert.equal(keys.length, 4);
  // every class assertion in this file would survive MS0 and MS1 being swapped;
  // the labels are the one thing only a string check holds
  assert.match(keys[0], /^MS0 — no alert stage/);
  for (const n of [1, 2, 3]) assert.ok(keys[n].startsWith(`MS${n} — `), `${n}: ${keys[n]}`);
  assert.match(keys[1], /first/);
  assert.match(keys[2], /second/);
  assert.match(keys[3], /third/);
});

test('Meldestufen: the station plate prints the stage, and the ladder replaces the means on the chart', () => {
  const app = loadApp({ now: NRW_NOW });
  const meta = NRW_META['2729100000100'];
  const plate = (value, stages) => app.run(`(() => {
    station = 'MENDEN_1';
    state.info = lanukInfoFrom(${JSON.stringify(meta)}, 'lanuk-2729100000100');
    state.gauge = lanukGaugeFrom(${JSON.stringify(meta)}, { timestamp: '2026-09-01T23:00:00.000Z', value: ${value} });
    state.lanuk = { stages: ${JSON.stringify(stages)}, note: null };
    state.feed = lanukFeed({ isoDay: '2026-09-02', trend: 0.1 });
    state.neighbors = []; histCache = null;
    // a window wide enough that every rung of the ladder lands inside the drawing
    state.archive = [[${NRW_NOW} - 5 * 864e5, 200], [${NRW_NOW} - 864e5, 460], [${NRW_NOW}, ${value}]];
    const vm = stationViewModel();
    return { vm, html: renderStation(vm) };
  })()`);

  const hi = plate(420, [250, 410, 440]);
  assert.equal(hi.vm.alert, 2, '420 cm has reached two of the three thresholds');
  assert.equal(hi.vm.alertOf, 3);
  assert.ok(hi.html.includes('<dt>alert</dt>'), 'the title block carries the stage');
  assert.ok(hi.html.includes('MS2 of 3'), 'as a word, not as a mark — the head owes no key');
  assert.deepEqual(hi.vm.history.marks.map(m => m.key), ['MS1', 'MS2', 'MS3'],
    'the ladder rides the history chart');
  assert.deepEqual(hi.vm.history.marks.map(m => m.cm), [250, 410, 440]);
  assert.equal(hi.vm.history.msRefs, true);
  // one family at a time: MS2 and MHW answer different questions, and a chart
  // carrying both would invite the reader to compare them
  assert.deepEqual(hi.vm.history.marks.filter(m => ['MHW', 'MW', 'MNW'].includes(m.key)), []);
  // …and the scene keeps the means it always drew: only the history swapped
  assert.deepEqual(hi.vm.scene.marks.map(m => m.key).sort(), ['MHW', 'MNW', 'MW']);

  // anchored at the HISTORY block's own key — the page carries four of them
  const histBlock = hi.html.slice(hi.html.lastIndexOf('<section class="p-block"',
    hi.html.indexOf('class="chart hist"')));
  const histKey = histBlock.slice(histBlock.indexOf('<dl class="p-key">'),
    histBlock.indexOf('</dl>', histBlock.indexOf('<dl class="p-key">')));
  assert.ok(histKey.includes('<dl class="p-key">'), 'the history block really has a key');
  assert.match(histKey, /<b>MS1<\/b>\s*250/, 'the refs row names MS1 and prints its level');
  assert.match(histKey, /<b>MS3<\/b>/, 'and the top rung too');
  assert.match(histKey, /alert stages/, 'the key says what MS means — a threshold, not a mean');
  assert.ok(!/<b>MHW<\/b>/.test(histKey), 'and never promises a mean the chart no longer draws');

  // the control: no ladder → no fact, and the long-term means come back
  const wsv = plate(420, []);
  assert.equal(wsv.vm.alert, null, 'a gauge without a ladder gets no stage');
  assert.ok(!wsv.html.includes('<dt>alert</dt>'), 'and no fact row for it');
  assert.deepEqual(wsv.vm.history.marks.map(m => m.key), ['MHW'], 'MHW 364 is back inside the window');
  assert.equal(wsv.vm.history.msRefs, false);
  const wsvHist = wsv.html.slice(wsv.html.lastIndexOf('<section class="p-block"',
    wsv.html.indexOf('class="chart hist"')));
  assert.ok(!/alert stages/.test(wsvHist.slice(0, wsvHist.indexOf('</dl>', wsvHist.indexOf('<dl class="p-key">')))),
    'and the MS caveat is not printed under a chart that draws no MS line');
});

test('Meldestufen: a ladder out of range gives the chart back to the means', () => {
  const app = loadApp({ now: NRW_NOW });
  const meta = NRW_META['2729100000100']; // mnw 18, mw 66, mhw 364; ladder 250/410/440
  const marks = (value, lo, hi) => app.run(`(() => {
    station = 'MENDEN_1';
    state.info = lanukInfoFrom(${JSON.stringify(meta)}, 'lanuk-2729100000100');
    state.gauge = lanukGaugeFrom(${JSON.stringify(meta)}, { timestamp: '2026-09-01T23:00:00.000Z', value: ${value} });
    state.lanuk = { stages: [250, 410, 440], note: null };
    state.feed = lanukFeed({ isoDay: '2026-09-02', trend: 0.1 });
    state.neighbors = []; histCache = null;
    state.archive = [[${NRW_NOW} - 5 * 864e5, ${lo}], [${NRW_NOW} - 864e5, ${hi}], [${NRW_NOW}, ${value}]];
    const h = historyViewModel();
    return { keys: h.marks.map(m => m.key), msRefs: h.msRefs, html: renderStation(stationViewModel()) };
  })()`);

  // An alert threshold sits at flood level by construction, so on an ordinary
  // day NONE of the rungs is inside the window. A straight swap then left the
  // chart with no reference line at all — three marks traded for nothing, at
  // every LANUK gauge, on every normal day (caught in review).
  const calm = marks(44, 18, 70);
  assert.deepEqual(calm.keys, ['MW', 'MNW'], 'the means the window does reach are drawn');
  assert.equal(calm.msRefs, false, 'and the key is told it is looking at means');
  assert.ok(!calm.html.includes('alert stages, in this gauge'),
    'so the MS caveat does not explain a family the chart is not showing');
  assert.ok(calm.html.includes('MS0 of 3'), 'the title block still says where the ladder stands');

  // one rung inside the window is enough to hand the chart to the ladder, and
  // the means step aside — the reader never meets both families at once
  const rising = marks(300, 240, 320);
  assert.deepEqual(rising.keys, ['MS1'], 'only the rung the window reaches');
  assert.equal(rising.msRefs, true);
  assert.ok(rising.html.includes('alert stages, in this gauge'), 'and now the caveat is due');

  // a gauge with no ladder is untouched by any of it: the same calm window
  // that the LANUK gauge above fell back into, reached from the WSV path
  const wsv = app.run(`(() => {
    state.lanuk = null; histCache = null;
    state.archive = [[${NRW_NOW} - 5 * 864e5, 18], [${NRW_NOW} - 864e5, 70], [${NRW_NOW}, 44]];
    return historyViewModel().marks.map(m => m.key);
  })()`);
  assert.deepEqual(wsv, ['MW', 'MNW'], 'the means, in the order the chart has always drawn them');
});

// the two gauges the river index is built from: one with a ladder, one without
const MS_RIVER = `(() => {
  state.river = 'SIEG';
  state.feed = { name: 'LANUK NRW', live: false, kmNote: T.lanukKmNote };
  const mA = ${JSON.stringify(NRW_META['2729100000100'])}, mB = ${JSON.stringify(NRW_META['2721390000100'])};
  const raw = [
    { ...lanukInfoFrom(mA, 'lanuk-1'), timeseries: [lanukGaugeFrom(mA, { timestamp: 't', value: 420 })] },
    { ...lanukInfoFrom(mB, 'lanuk-2'), timeseries: [lanukGaugeFrom(mB, { timestamp: 't', value: 30 })] },
  ];
  const vm = riverViewModel(prepareRiverStations(raw, { keepUnplottable: true }));
  return { vm, html: renderRiver(vm) };
})()`;

const pfList = html => {
  const a = html.indexOf('<ol class="pf-list">');
  return a < 0 ? '' : html.slice(a, html.indexOf('</ol>', a));
};

test('Meldestufen: the river index draws the stage mark, and the key names every rung', () => {
  const app = loadApp({ now: NRW_NOW });
  const { vm, html } = app.run(MS_RIVER);
  assert.equal(vm.hasStages, true);
  assert.deepEqual(vm.index.map(s => [s.name, s.stage]),
    [['Weidenau', null], ['Menden_1', 2]], 'upstream first; only the gauge with a ladder has a stage');

  // anchored at the DRAWING (the flow-ordered index IS the view for a source
  // with no gauge datum), never at the page: the key's own swatches are the
  // same call and would make the check circular
  const list = pfList(html);
  assert.ok(list, 'the plate really has an index list');
  assert.match(list, /class="ms-dot k-ms2"/, 'the gauge at two thresholds carries the stage-2 mark');
  assert.equal((list.match(/class="ms-dot /g) || []).length, 1, 'the gauge without a ladder carries none');
  // ordinal on three channels, none of them hue: sector, hatch, lightness
  assert.match(list, /fill="url\(#ms-fslash\)"/, 'stage 2 takes the second rung of the hatch ramp');
  assert.match(list, /<path class="ms-sec"[^>]*A5\.0 5\.0 0 1 1/, 'and a two-thirds sector, drawn the long way round');

  const drawn = [...classesIn(list)].filter(c => /^(ms-|k-ms)/.test(c));
  const keyed = keyClasses(html);
  assert.deepEqual(drawn.sort(), ['k-ms2', 'ms-bg', 'ms-dot', 'ms-ring', 'ms-sec'], 'what the list draws');
  assert.deepEqual(drawn.filter(c => !keyed.has(c)), [], 'every stage mark drawn is named in the key');
  // the key spells the VOCABULARY, not the inventory: a reader meeting MS3
  // tomorrow can read it today
  assert.deepEqual([0, 1, 2, 3].filter(n => !keyed.has('k-ms' + n)), [], 'all four rungs are named');
  assert.ok(html.includes('MS3 — third alert stage reached'));
  assert.ok(html.includes('a gauge can be high and still MS0'),
    'and the key says the stage is not the statistic beside it');
  // the fills must resolve: every pattern the marks point at is on this plate
  for (const id of ['none', 'dots', 'fslash', 'cross']) {
    assert.ok(html.includes(`id="ms-${id}"`), `the ${id} pattern is defined on the plate`);
  }
  assert.ok(html.indexOf('id="ms-none"') > html.indexOf('<ol class="pf-list">'),
    'the defs sit at the foot, so the plate’s first <svg> is a drawn mark');

  // the control: a river without a ladder anywhere gains neither mark nor defs
  const plain = app.run(`(() => {
    state.river = 'RHEIN'; state.feed = null;
    const vm = riverViewModel([
      { name: 'A', km: 10, elev: 50, value: 200, unit: 'cm', kind: 'normal', stage: null, stages: null },
      { name: 'B', km: 5, elev: 40, value: 210, unit: 'cm', kind: 'high', stage: null, stages: null },
    ]);
    return { hasStages: vm.hasStages, html: renderRiver(vm) };
  })()`);
  assert.equal(plain.hasStages, false);
  assert.ok(!plain.html.includes('ms-dot'), 'no stage mark on a WSV river');
  assert.ok(!plain.html.includes('id="ms-none"'), 'and no unused pattern defs either');
  assert.ok(!plain.html.includes('MS0'), 'nor a key entry for a mark it never draws');
});

test('Meldestufen: a hostile gauge name never reaches markup unescaped on either plate', () => {
  const app = loadApp({ now: NRW_NOW });
  const bad = '<img src=x onerror=alert(1)>&"';
  const meta = { ...NRW_META['2729100000100'], name: bad, water: 'Sieg' + bad, info: [250, 410, 440] };
  const station = app.run(`(() => {
    station = 'X';
    state.info = lanukInfoFrom(${JSON.stringify(meta)}, 'lanuk-1');
    state.gauge = lanukGaugeFrom(${JSON.stringify(meta)}, { timestamp: '2026-09-01T23:00:00.000Z', value: 420 });
    state.lanuk = { stages: [250, 410, 440], note: ${JSON.stringify('note ' + bad)} };
    state.feed = lanukFeed({ isoDay: '2026-09-02', trend: 0.1 });
    state.neighbors = []; histCache = null;
    state.archive = [[${NRW_NOW} - 5 * 864e5, 200], [${NRW_NOW} - 864e5, 460], [${NRW_NOW}, 420]];
    return renderStation(stationViewModel());
  })()`);
  assert.ok(station.includes('MS2 of 3'), 'the stage really is on this plate');
  assert.ok(station.includes('<b>MS1</b>'), 'and so are the reference lines');
  assert.ok(!station.includes('<img'), 'station plate with the ladder live: still escaped');

  const river = app.run(`(() => {
    state.river = 'SIEG';
    state.feed = { name: 'LANUK NRW', live: false, kmNote: T.lanukKmNote };
    const vm = riverViewModel([
      { name: ${JSON.stringify(bad)}, id: 'lanuk-1', km: 10, elev: null, value: 420, unit: 'cm',
        kind: 'high', stage: 2, stages: [250, 410, 440] },
      { name: 'B', id: 'lanuk-2', km: 5, elev: null, value: 48, unit: 'cm',
        kind: 'normal', stage: 0, stages: [250, 410, 440] },
    ]);
    return renderRiver(vm);
  })()`);
  assert.match(pfList(river), /class="ms-dot k-ms2"/, 'the stage mark really is on this plate');
  assert.ok(!river.includes('<img'), 'river plate with the ladder live: still escaped');
});

// ---------- PRECIPITATION and RESPONSE: the rain field on the station plate ----------

const precipApp = async (search = '?station=MENDEN_1', opts = {}) => {
  const app = nrwApp({ search, ...opts });
  await app.run('lanukIndex()');
  await app.run('loadData()');
  return app;
};

test('PRECIPITATION: the window follows the history chips and ends on the mirror’s newest rain day', async () => {
  const app = await precipApp();
  const vm = k => app.run(`(() => { historyKey = '${k}'; return precipViewModel(); })()`);
  const wide = vm('30d');
  assert.equal(wide.empty, false);
  // Anchored to the LAST DRAWN COLUMN, not to `to`: `to` is assigned from the
  // edge directly, so an assertion on it survives every column moving. The
  // reviewer proved that by shifting the whole grid three days and watching
  // this test stay green.
  assert.equal(app.run(`rainDayISO(precipViewModel().cols.at(-1).to)`), '2026-09-02',
    'the newest column drawn IS the mirror’s newest rain day, not today');
  assert.equal(app.run(`rainDayISO(precipViewModel().to)`), '2026-09-02', 'and the model agrees with its own drawing');
  // …and the printed edge in the key is that same column
  const html30 = app.run('renderPrecip(precipViewModel())');
  assert.ok(html30.includes('not today: 2026-09-02'), 'the key prints the day the last column stands for');
  assert.equal(wide.cols.length, 30, '30 days, one column each at this width');
  assert.equal(wide.step, 1);
  const narrow = vm('1y');
  assert.ok(narrow.step > 1, 'a year of days is bucketed');
  assert.equal(narrow.cols.length, Math.ceil(365 / narrow.step));
  // every column covers WHOLE days and no day is in two columns
  const spans = narrow.cols.map(c => c.to - c.from + 1);
  assert.deepEqual([...new Set(spans)], [narrow.step], 'every column is exactly `step` days wide');
  for (let i = 1; i < narrow.cols.length; i++) {
    assert.equal(narrow.cols[i].from, narrow.cols[i - 1].to + 1, 'columns tile the window without a gap or an overlap');
  }
  app.run(`historyKey = '30d'`);
});

test('PRECIPITATION: the printed sum and the bar scale come off the drawn row', async () => {
  const app = await precipApp();
  const vm = app.run(`(() => { historyKey = '30d'; return precipViewModel(); })()`);
  const drawn = vm.cols.filter(c => c.mm != null);
  const sum = Math.round(drawn.reduce((s, c) => s + c.mm, 0) * 10) / 10;
  assert.equal(vm.sumMm, sum, 'Σ is the sum of the columns that are drawn');
  assert.equal(vm.maxCol, Math.max(...drawn.map(c => c.mm)), 'and the scale is their maximum');
  const html = app.run(`renderPrecip(precipViewModel())`);
  assert.ok(html.includes(`Σ ${vm.sumMm} mm · max ${vm.maxCol} mm`), `the key prints both: ${html.slice(0, 300)}`);
});

test('PRECIPITATION: a column no gauge reported is a mark of its own, not a zero-height bar', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const svg = svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart precip"')));
  // the fixture puts a no-data day every 37 days and real zeros every 11
  assert.match(svg, /class="pr-nd"/, 'a no-data column is drawn');
  assert.match(svg, /class="pr-bar"/, 'and a real bar is too');
  // the two must not be the same element type with different fills: pr-nd is an
  // outline over the full field, pr-bar a filled rect that starts at the base
  const nd = /<rect class="pr-nd"[^>]*height="([\d.]+)"/.exec(svg);
  assert.ok(nd && Number(nd[1]) > 40, `the no-data column spans the field, not a value: height ${nd && nd[1]}`);
});

test('PRECIPITATION: every mark it draws is named in its own key, and a new one goes red', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const svg = svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart precip"')));
  assertNamed(svg, keyClasses(html), 'the precipitation plate', true);
  // put the fix back out: a mark the key does not carry must fail
  const broken = svg.replace('class="pr-bar"', 'class="pr-ghost"');
  assert.throws(() => assertNamed(broken, keyClasses(html), 'x'), /every mark drawn is named/);
});

test('PRECIPITATION: the key names both clocks, both units and the nesting', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  assert.match(key, /rain day runs 07:00 → 07:00 MEZ, a gauge day 00:00 → 24:00/, 'two clocks, in the key, not in prose elsewhere');
  // the mirror's own `align` string reaches the key — escaped, whatever it holds
  assert.ok(key.includes('&lt;img src=x onerror=1&gt;'), 'align is escaped on its way in');
  assert.ok(!key.includes('<img src=x'), 'and never arrives as markup');
  assert.match(key, /two units and two scales/);
  assert.match(key, /inherits every rain gauge above it/, 'the nesting is stated where the set size is');
  assert.match(key, /5 gauges/, 'real numbers, from the product’s own meta');
  // THE AREA AND THE DENIAL MAY NOT SHARE A SENTENCE. "…not areal rain over its
  // catchment: 5 gauges over 2825 km²" reads as one statement and undoes the
  // denial — which is the exact misreading the wording exists to prevent, and
  // the shape this key had until 2026-09-08.
  assert.match(key, /a rain field around the gauge — not areal rain over its catchment/);
  assert.match(key, /the gauge's own catchment is 2825 km², which is NOT what the mean above covers/);
  assert.doesNotMatch(key, /not areal rain over its catchment[:,]\s*\d/, 'the area is on its own line');
  assert.doesNotMatch(key, /\d+ gauges over 2825 km²/, 'and the glued form is gone');
  assert.match(key, /right edge is the mirror’s newest rain day, not today: 2026-09-02/);
});

test('PRECIPITATION: the key never promises 15 km for a set the knn floor built', async () => {
  // The floor reaches to MAX_KNN_KM = 45 (measured max 29.05 on the mirror), so
  // on the 28 gauges it built, "plus every rain gauge within 15 km" is FALSE.
  // The product carries `via` and `km` per member precisely so a fallback
  // cannot pass for a measurement — and until 2026-09-08 the plate read
  // neither, which put the claim on screen anyway.
  const app = await precipApp();
  const plain = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  assert.doesNotMatch(plain, /nothing lay within 15 km/, 'no floor, no floor line');

  const floored = app.run(`(() => {
    historyKey = '30d';
    state.precip.meta.set = [
      { no: 'a', via: 'knn', km: 17.75, at: state.precip.no },
      { no: 'b', via: 'knn', km: 29.05, at: state.precip.no },
      { no: 'c', via: 'knn', km: 12.1, at: state.precip.no },
    ];
    state.precip.n = 3;
    return renderPrecip(precipViewModel());
  })()`);
  assert.match(floored, /nothing lay within 15 km, so the nearest gauges stand in — a fallback, not a measurement; furthest 29\.05 km/,
    'it says the floor fired, and how far it actually reached');
  assert.match(floored, /3 gauges \(0 draining here, 0 within 15 km, 3 standing in\)/,
    'and the breakdown adds up to the count beside it');
});

test('PRECIPITATION: a gauge with too few rain gauges says why, and fetches nothing', async () => {
  const app = await precipApp('?station=ARLOFF');
  const p = app.run('state.precip');
  assert.equal(p.reason, 'only 2 rain gauges upstream <b>(needs 3)</b>', 'the manifest’s own reason, verbatim');
  const html = app.run('renderPrecip(precipViewModel())');
  assert.match(html, /only 2 rain gauges upstream/);
  assert.ok(!html.includes('<b>(needs 3)</b>'), 'and the mirror’s own text is escaped on its way to the plate');
  assert.ok(html.includes('&lt;b&gt;'));
  assert.match(html, /class="p-dim"/, 'a degradation, not an empty box');
  assert.deepEqual(nrwUrls(app).filter(u => u.startsWith('nrw/precip/')), [],
    'the manifest said no, so not one byte of /precip/ was asked for');
  assert.equal(app.run('renderResponse(responseViewModel())'), '', 'and no RESPONSE block either');
});

// ---------- RESPONSE: the hourly response class (nrw/hourly/lag.json) ----------
// The third estimator on this plate, and the one that comes off a different
// file, a different branch and a different resolution. Every assertion is
// anchored at the RESPONSE section — a bare `html.includes` would pass on the
// precipitation plate's own key three blocks up.

const respSection = html => {
  const i = html.indexOf('RESPONSE · rain → level');
  assert.ok(i > 0, 'the response plate has to be on the page at all');
  return html.slice(i);
};

test('RESPONSE: the class is printed with the hour bounds the FILE defines, not with words this page keeps', async () => {
  const app = await precipApp();
  const html = respSection(app.run('renderResponse(responseViewModel())'));
  // MENDEN_1 is class 1 in the fixture, and rule.classes says class 1 is 2-8 h
  assert.match(html, /class="say rs-class">the level answers the rain: a few hours \(2–8 h\)</);
  // the key names all three classes, each with its own span
  assert.match(html, /response time, three classes: within the hour \(0–1 h\) · a few hours \(2–8 h\) · the next day \(9\+ h\)/);
  // …and says where it came from, which is not where the bars came from
  assert.match(html, /measured on hourly data over a rolling window of 67 days, ending 2026-09-08/);
});

test('RESPONSE: move the class bounds in the file and the plate moves with them', async () => {
  // The bounds are READ, never restated. If this page kept its own copy, the
  // sentence below would still say "2–8 h" after the rule moved.
  const app = await precipApp();
  const html = app.run(`(() => {
    state.precip.lag = { ...state.precip.lag, rule: { ...state.precip.lag.rule, classes: [[0, 3], [4, 11], [12, null]] } };
    return renderResponse(responseViewModel());
  })()`);
  const s = respSection(html);
  assert.match(s, /the level answers the rain: a few hours \(4–11 h\)/);
  assert.match(s, /within the hour \(0–3 h\) · a few hours \(4–11 h\) · the next day \(12\+ h\)/);
});

test('RESPONSE: a gauge with no class says so, and names how the fleet splits instead of inventing a reason', async () => {
  const app = await precipApp();
  const s = respSection(app.run(`(() => {
    state.precip.lag = { ...state.precip.lag, gauges: {} };
    return renderResponse(responseViewModel());
  })()`));
  assert.match(s, /class="p-dim rs-class">no response time for this gauge</);
  assert.doesNotMatch(s, /the level answers the rain/);
  // The counts come out of the file, so they cannot drift from the product —
  // and `noPeak` is SPLIT by its own reason rather than labelled with one of
  // them. Printing all 29 as "too few hours of rain" states a cause the product
  // did not measure: it is true by accident whenever the other three codes are
  // zero, and false about real gauges the first window in which they are not.
  assert.match(s, /of the gauges with a rain field, this many have no response time — 56 rain explains too little, 27 too few hours of rain, 2 no peak to read, 24 no hourly series, 6 peak not clear of chance/);
});

test('RESPONSE: with no reason split in the file the plate falls back to the total, and never invents the remainder', async () => {
  const app = await precipApp();
  const s = respSection(app.run(`(() => {
    const c = { ...state.precip.lag.counts }; delete c.noPeakWhy;
    state.precip.lag = { ...state.precip.lag, counts: c, gauges: {} };
    return renderResponse(responseViewModel());
  })()`));
  assert.match(s, /29 too few hours of rain/, 'the whole total, under the only label there is');
  assert.doesNotMatch(s, /no peak to read/, 'and no remainder conjured out of a missing field');
});

test('RESPONSE: a build with more classes than this page has words for prints NO class', async () => {
  // The failure this prevents is a fourth class rendering as "undefined" — or,
  // worse, as one of the three words, which would be a plausible wrong answer.
  const app = await precipApp();
  const s = respSection(app.run(`(() => {
    state.precip.lag = { ...state.precip.lag,
      rule: { ...state.precip.lag.rule, classes: [[0, 1], [2, 4], [5, 8], [9, null]] },
      gauges: { ...state.precip.lag.gauges, 2729100000100: 3 } };
    return renderResponse(responseViewModel());
  })()`));
  assert.match(s, /this build publishes classes this page has no words for/);
  assert.doesNotMatch(s, /the level answers the rain/);
  assert.doesNotMatch(s, /response time, three classes/);
});

test('RESPONSE: a value that is not a class id prints no class, whatever it looks like', async () => {
  // N9(c) makes this red in CI, but a stale CDN copy or a half-finished deploy
  // reaches the browser without passing the gate — and 7 here is the worst case
  // of all: it is a plausible LAG IN HOURS, and an unchecked index would print
  // it as a fourth class or as "undefined".
  const app = await precipApp();
  for (const bad of ['7', '-1', '1.5', '"fast"', 'null', 'true']) {
    const s = respSection(app.run(`(() => {
      state.precip.lag = { ...state.precip.lag, gauges: { ...state.precip.lag.gauges, 2729100000100: ${bad} } };
      return renderResponse(responseViewModel());
    })()`));
    assert.match(s, /no response time for this gauge/, `${bad}: says it has none`);
    assert.doesNotMatch(s, /the level answers the rain/, `${bad}: and prints no class`);
    assert.doesNotMatch(s, /undefined/, `${bad}: and never the word "undefined"`);
  }
});

test('RESPONSE: a truncated or missing lag file costs the class and nothing else', async () => {
  const app = await precipApp();
  for (const broken of ['null', '{}', '{ rule: { classes: "three" }, gauges: {} }', '{ rule: { classes: [[0]] }, gauges: {} }']) {
    const s = respSection(app.run(`(() => {
      state.precip.lag = ${broken};
      return renderResponse(responseViewModel());
    })()`));
    assert.doesNotMatch(s, /rs-class/, `${broken}: no class line at all`);
    assert.doesNotMatch(s, /response time, three classes/, `${broken}: and no vocabulary for one`);
    // the two estimators that do not depend on it are untouched
    assert.match(s, /per 10 mm of rain around the gauge/, `${broken}: the slope survives`);
    assert.match(s, /class="chart response"/, `${broken}: and so do the bars`);
  }
});

test('RESPONSE: the class survives a plate whose DAILY statistic could not be computed', async () => {
  // The two estimators fail independently. A gauge with too few rain events has
  // no slope and no peak — and may still have a response time, which is exactly
  // the case where the new estimator earns its place.
  const app = await precipApp();
  const s = respSection(app.run(`(() => {
    state.precip.response = { ...state.precip.response, lags: [], peakLag: null, rPeak: null,
      events: { thresholdMm: 10, n: 2, risePer10mm: null }, reason: 'too few rain events (2 < 10)' };
    return renderResponse(responseViewModel());
  })()`));
  assert.match(s, /too few rain events \(2 &lt; 10\)/, 'the daily estimator says why it failed');
  assert.match(s, /the level answers the rain: a few hours \(2–8 h\)/, 'and the hourly one still answers');
  assert.match(s, /response time, three classes/, 'with its own key, since the plate has no other');
});

test('RESPONSE: the fleet file is fetched once for the whole session, not once per station', async () => {
  const app = await precipApp();
  await app.run(`loadPrecip(station, '2729100000100', (lanukPrecipIndex || {})['2729100000100'])`);
  const urls = nrwUrls(app).filter(u => u === 'nrw/hourly/lag.json');
  assert.equal(urls.length, 1, `one request, got ${urls.length}`);
});

test('PRECIPITATION: a WSV station shows nothing and asks the mirror for nothing', async () => {
  const app = nrwApp({ search: '?station=BONN' });
  await app.run('lanukIndex()');
  app.run(`state.precip = null`);
  assert.equal(app.run('renderPrecip(precipViewModel())'), '');
  assert.equal(app.run('renderResponse(responseViewModel())'), '');
  assert.deepEqual(nrwUrls(app).filter(u => u.includes('/precip/')), [], 'BONN asks the mirror for nothing');
});

// ---------- the member list: WHICH rain gauges the field is made of ----------

// The <li> of the member list that carries a given distance — never the whole
// page and never the whole plate. A bare includes() would match the key's own
// breakdown line three rows up and prove nothing about the row it is about.
const setRows = html => {
  const a = html.indexOf('<ol class="pf-list precip-set">');
  assert.ok(a > 0, 'the precipitation plate carries a member list at all');
  const ol = html.slice(a, html.indexOf('</ol>', a));
  return [...ol.matchAll(/<li>[\s\S]*?<\/li>/g)].map(m => m[0]);
};
const setRowAtKm = (html, km) => {
  const rows = setRows(html);
  const row = rows.find(r => r.includes(`km ${km}<`));
  assert.ok(row, `no member row at km ${km} — ${rows.length} rows drawn`);
  return row;
};
// a 32-member set the way the real product writes one: MENDEN_1 carries exactly
// 32 on the mirror, which is what makes "first 12 of 32" the real phone case
const SET_32 = JSON.stringify(Array.from({ length: 32 }, (_, i) => ({
  no: `m${i}`, name: `Rain_${i}`, km: 1 + i * 0.5,
  via: i < 20 ? 'basin' : 'local', at: '2729100000100',
})));

test('PRECIPITATION: the member list names every gauge in the set, measurement before fallback', async () => {
  const app = await precipApp();
  const rows = app.run(`(() => {
    state.precip.meta.set = [
      { no: 'k1', name: 'Far', km: 29.05, via: 'knn', at: '2729100000100' },
      { no: 'l1', name: 'Near', km: 12.1, via: 'local', at: '2729100000100' },
      { no: 'b2', name: 'Up', km: 8.4, via: 'basin', at: '2729100000100' },
      { no: 'b1', name: 'Mouth', km: 0.5, via: 'orphan', at: '2729100000100' },
      { no: 'l2', name: 'Beside', km: 3.2, via: 'local', at: '2729100000100' },
    ];
    return precipViewModel().set;
  })()`);
  assert.equal(rows.length, 5, 'one row per member of the set, none dropped');
  // basin and orphan are one route to a reader; inside a route, the nearest first
  assert.deepEqual(rows.map(r => r.no), ['b1', 'b2', 'l2', 'l1', 'k1'],
    'via-rank first, then distance — a fallback never opens the list');
  assert.deepEqual(rows.map(r => r.word),
    ['draining here', 'draining here', 'within 15 km', 'within 15 km', 'standing in']);
});

test('PRECIPITATION: the key’s breakdown and the member rows read from ONE word table', async () => {
  // Two copies of this vocabulary is how a key ends up promising a route the
  // list below it contradicts. Move the table and BOTH have to move with it.
  const app = await precipApp();
  const html = app.run(`(() => {
    historyKey = '30d';
    state.precip.meta.set = [
      { no: 'a', name: 'A', km: 17.75, via: 'knn', at: '2729100000100' },
      { no: 'b', name: 'B', km: 29.05, via: 'knn', at: '2729100000100' },
      { no: 'c', name: 'C', km: 12.1, via: 'knn', at: '2729100000100' },
    ];
    state.precip.n = 3;
    return renderPrecip(precipViewModel());
  })()`);
  assert.match(html, /3 gauges \(0 draining here, 0 within 15 km, 3 standing in\)/, 'the key says the route');
  const rows = setRows(html);
  assert.equal(rows.length, 3);
  for (const r of rows) assert.match(r, /<span class="via">standing in<\/span>/, 'and every row says the same one');
  const words = app.run('[VIA_WORD.basin, VIA_WORD.orphan, VIA_WORD.local, VIA_WORD.knn]');
  assert.deepEqual(words, ['draining here', 'draining here', 'within 15 km', 'standing in'],
    'one table, and both readers above are quoting it');
  // Pinning both literals only catches drift BETWEEN them; a second hardcoded
  // copy in the key would keep this test green while the table stopped being
  // the source. So move the table and watch both readers move with it.
  const moved = app.run(`(() => {
    const was = VIA_WORD.knn;
    VIA_WORD.knn = 'a gauge standing in';
    try { return renderPrecip(precipViewModel()); } finally { VIA_WORD.knn = was; }
  })()`);
  assert.match(moved, /3 gauges \(0 draining here, 0 within 15 km, 3 a gauge standing in\)/,
    'the key reads the table, it does not keep a copy');
  for (const r of setRows(moved)) {
    assert.match(r, /<span class="via">a gauge standing in<\/span>/, 'and so does every row');
  }
});

test('PRECIPITATION: a hostile station name in the rain set never reaches the markup raw', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  assert.ok(!html.includes('<script>'), 'the set carries Hennef<script> — it must arrive escaped or not at all');
  // …anchored at the row it is about: the fixture's one member sits at km 3.13,
  // and it is the NAME in that row that has to be escaped, not something else
  // on a 30 kB page that happens to have no <script> in it
  const row = setRowAtKm(html, '3.13');
  assert.match(row, /<a class="name" href="\?rain=51089370" data-nav="rain-51089370">Hennef&lt;script&gt;<\/a>/,
    'the name arrives escaped — and, since 2026-09-10, as the link to its own page');
  assert.ok(!row.includes('Hennef<script>'), 'and never raw');
});

test('PRECIPITATION: every member row links to the gauge its rain is routed to', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const row = setRowAtKm(html, '3.13');
  assert.match(row, /drains to <a href="\?station=lanuk-2729100000100" data-nav="lanuk-2729100000100">MENDEN_1<\/a>/,
    'the mirror id is the target, never the display name — LANUK names collide with WSV’s');
  // …and the target is one this app can actually reach. Until 2026-09-10 every
  // such link resolved to the literal "LANUK-2729100000100", a station nobody
  // has, and landed on the did-you-mean screen.
  app.run(`station = 'BONN'; navTo('lanuk-2729100000100')`);
  assert.equal(app.run('station'), 'MENDEN_1', 'clicking it lands on the gauge');
  assert.equal(app.run('stationId()'), 'lanuk-2729100000100', 'with the id its loader fetches by');
});

test('PRECIPITATION: a mirror without `at` gets an em dash, never a link that goes nowhere', async () => {
  const app = await precipApp();
  const html = app.run(`(() => {
    historyKey = '30d';
    state.precip.meta.set = [
      { no: 'old', name: 'Written before the field existed', km: 4.2, via: 'basin' },
      { no: 'gone', name: 'Routed to a gauge this app cannot name', km: 5.5, via: 'basin', at: '9999999' },
    ];
    return renderPrecip(precipViewModel());
  })()`);
  // anchored at the `at` CELL, not at the row: since the member list links its
  // names to ?rain=<no> the row always carries one <a>, and "no link anywhere in
  // this row" would now be a check about the wrong link
  const atCell = r => { const m = /<span class="at[^"]*">[\s\S]*?<\/span>\s*<\/li>|<span class="at nolink">[\s\S]*?<\/span>/.exec(r); assert.ok(m, `no at cell in ${r}`); return m[0]; };
  const noAt = setRowAtKm(html, '4.2');
  assert.match(noAt, /<span class="at nolink">—<\/span>/, 'no `at`, no claim about one');
  assert.ok(!atCell(noAt).includes('<a '), 'and no link to one');
  const unknown = setRowAtKm(html, '5.5');
  assert.match(unknown, /<span class="nolink">9999999<\/span>/, 'an id the index cannot name stays a number');
  assert.ok(!atCell(unknown).includes('<a '), 'and stays plain text rather than becoming a dead link');
});

test('PRECIPITATION: on a phone the list is cut to 12 rows and the chip says so', async () => {
  const narrow = await precipApp('?station=MENDEN_1', { width: 380 });
  const html = k => narrow.run(`(() => {
    historyKey = '30d';
    state.precip.meta.set = ${SET_32}; state.precip.n = 32;
    return renderPrecip(precipViewModel());
  })()`);
  const cut = html();
  assert.equal(setRows(cut).length, 12, 'twelve rows, not thirty-two — there is no <details> on a plate');
  assert.match(cut, /<button type="button" data-nav="cmd:rset"[^>]*>first 12 of 32<\/button>/,
    'and the chip states what is on the plate, counting the rows it is NOT showing');

  // the chip is a real control, not a label: it opens the list and closes it again
  narrow.run(`runGridCmd('rset')`);
  const open = html();
  assert.equal(setRows(open).length, 32, 'opened, every member is on the plate');
  assert.match(open, /data-nav="cmd:rset"[^>]*>all 32<\/button>/, 'and the chip says so');
  narrow.run(`runGridCmd('rset')`);
  assert.equal(setRows(html()).length, 12, 'and it closes again');

  // on a desktop plate the default is the other way round: nothing is hidden
  const wide = await precipApp('?station=MENDEN_1', { width: 1200 });
  const wideHtml = wide.run(`(() => {
    historyKey = '30d';
    state.precip.meta.set = ${SET_32}; state.precip.n = 32;
    return renderPrecip(precipViewModel());
  })()`);
  assert.equal(setRows(wideHtml).length, 32, 'a wide plate has room for all of them');
  assert.match(wideHtml, /data-nav="cmd:rset"[^>]*>all 32<\/button>/);
});

test('a shared link that carries the mirror id lands on the gauge, not on did-you-mean', async () => {
  // Every in-plate link to a mirrored gauge emits `?station=lanuk-<no>`, so the
  // URL it produces has to come back COLD as the same view. Before 2026-09-10 it
  // did not: resolveStation uppercased the id into "LANUK-2729100000100", the
  // live API 404ed on it, and the index could not name it either.
  const app = nrwApp({ search: '?station=lanuk-2729100000100' });
  assert.equal(app.run('station'), 'LANUK-2729100000100', 'nothing can resolve it before the index is in');
  await app.run('loadData()');
  assert.equal(app.run('station'), 'MENDEN_1', 'the index names it and the address bar follows');
  assert.equal(app.run('stationId()'), 'lanuk-2729100000100', 'with the id its loader fetches by');
  assert.equal(app.run('state.error'), null, 'and no error plate on the way');
});

test('the id→name map is a CACHE, and both writers of stationMeta drop it', async () => {
  // `stationNameOfId` is what makes every `lanuk-<no>` link in the app work,
  // and it is memoised. Nothing else pins the two invalidations: remove both
  // and the whole suite stays green (measured 2026-09-10), while a reader who
  // types into the finder during the one second nrw/manifest.json is in flight
  // freezes a map built before the mirror existed — for the rest of the session.
  const app = nrwApp({ search: '?station=BONN' });
  assert.equal(app.run(`resolveStation('lanuk-2729100000100')`), 'LANUK-2729100000100',
    'nothing to resolve it against yet — and this call is what builds the map');
  await app.run('lanukIndex()');
  assert.equal(app.run(`resolveStation('lanuk-2729100000100')`), 'MENDEN_1',
    'mergeLanukIndex threw the stale map away');
  // …and when the WSV list later claims that very name, the id must STOP
  // resolving: stationMeta's entry no longer carries one, and a map that
  // survived would go on pointing at a station the loaders cannot fetch.
  app.run(`fillDatalist([{ n: 'MENDEN_1', w: 'RHEIN', km: 1 }])`);
  assert.equal(app.run(`stationMeta.get('MENDEN_1').id`), undefined, 'the WSV list overwrote the entry');
  assert.equal(app.run(`resolveStation('lanuk-2729100000100')`), 'LANUK-2729100000100',
    'so fillDatalist threw the map away too');
});

test('PRECIPITATION: a hostile `via` cannot reach the word table through its prototype', async () => {
  // The value comes from the mirror. On a plain object literal `via:
  // "constructor"` would answer with a Function, esc() would throw on it, and
  // the throw lands in the rAF that swallows it — the plate stops with no word.
  const app = await precipApp();
  const html = app.run(`(() => {
    historyKey = '30d';
    state.precip.meta.set = [{ no: 'x', name: 'X', km: 1, via: 'constructor', at: '2729100000100' }];
    state.precip.n = 1;
    return renderPrecip(precipViewModel());
  })()`);
  const row = setRowAtKm(html, '1');
  assert.match(row, /<span class="via">draining here<\/span>/, 'an unknown route falls back to the hydrological word');
  assert.ok(!row.includes('function'), 'and never to something off Object.prototype');
});

test('PRECIPITATION: a set that fits gets a readout, not a chip that changes nothing', async () => {
  // The fixture set is one member — there is nothing to cut, on any width. A
  // control that cannot change what is under it is a control the reader learns
  // to distrust, so it is ctlRow's plain readout instead.
  const narrow = await precipApp('?station=MENDEN_1', { width: 380 });
  const html = narrow.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  assert.equal(setRows(html).length, 1, 'the one member is on the plate');
  assert.match(html, /<span class="p-tabs-val">all 1<\/span>/, 'the count is stated…');
  assert.ok(!html.includes('data-nav="cmd:rset"'), '…and no chip pretends it could hide it');
});

test('PRECIPITATION: the member list is a mark of the plate, and the key names its order', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  assert.match(key, /listed by how each one got in — draining here first, then within 15 km, then standing in — and by distance inside each group/,
    'the one thing about the list a reader cannot see by looking at it');
  // …and a plate with no set at all draws no list and promises no order
  const none = app.run(`(() => {
    historyKey = '30d'; state.precip.meta.set = []; return renderPrecip(precipViewModel());
  })()`);
  assert.ok(!none.includes('precip-set'), 'no members, no list');
  assert.ok(!none.includes('listed by how each one got in'), 'and no legend entry for one');
});

// ---------- ?rain=<no>: one rain gauge as its own page ----------

// The boot ran its own loadRainGauge against the offline stub before nrwStub was
// installed; awaiting the index drains that attempt, and the reset then makes
// the load under test the deterministic one.
const rainGaugeApp = async (search = '?rain=51089370', opts = {}) => {
  const app = nrwApp({ search, ...opts });
  await app.run('lanukIndex()');
  app.run('state.rainGauge = null');
  await app.run('loadRainGauge()');
  return app;
};
// the used-by <li> that carries a given distance — anchored at THIS list, never
// at the page and never at the precipitation plate's own member list
const usedByRows = html => {
  const a = html.indexOf('<ol class="pf-list rain-usedby">');
  assert.ok(a > 0, 'the rain-gauge plate carries a used-by list at all');
  const ol = html.slice(a, html.indexOf('</ol>', a));
  return [...ol.matchAll(/<li>[\s\S]*?<\/li>/g)].map(m => m[0]);
};
const usedByRowAtKm = (html, km) => {
  const rows = usedByRows(html);
  const row = rows.find(r => r.includes(`km ${km}<`));
  assert.ok(row, `no used-by row at km ${km} — ${rows.length} rows drawn`);
  return row;
};

test('?rain=<no>: a rain gauge is a MODE, not a station, and the finder never learns its name', async () => {
  const app = await rainGaugeApp();
  assert.equal(app.run('mode'), 'rain', 'the URL puts the page in rain mode');
  assert.equal(app.run('rainGaugeNo'), '51089370', 'kept as a STRING — these numbers carry leading zeros');
  // Rain-gauge names collide with gauge names exactly as LANUK's collide with
  // WSV's, and 319 of them would bury the gauges a reader is looking for.
  assert.equal(app.run(`knownStations.has('HENNEF<SCRIPT>')`), false, 'no rain gauge in the finder');
  assert.equal(app.run(`[...knownStations].some(n => n.includes('WILNSDORF'))`), false, 'nor the other one');
  assert.equal(app.run(`Object.keys(lanukRainIndex).length`), 5, 'the index carries them all the same');
  // the share link is the mode's own query, not ?station=
  assert.equal(app.run('currentModeQuery()'), '?rain=51089370');
  assert.equal(app.run(`MODE_CHROME.rain.title()`), 'PEGEL://RAIN · Hennef<script>',
    'and the tab title carries the gauge, not the window');
  // …and it is really ON the tab. The chrome is dressed at boot, before the
  // index exists, so without the loader re-dressing it the title stays the
  // NUMBER for the rest of the session (measured in Chrome 2026-09-10).
  assert.equal(app.run('document.title'), 'PEGEL://RAIN · Hennef<script>',
    'the loader re-dressed the chrome once the gauge had a name');
});

test('?rain=<no>: a non-numeric or absent gauge leaves the board addressed', () => {
  const board = loadApp({ now: NRW_NOW, search: '?rain' });
  assert.equal(board.run('rainGaugeNo'), null);
  assert.equal(board.run('rainQuery()'), '?rain');
  const junk = loadApp({ now: NRW_NOW, search: '?rain=SIEG' });
  assert.equal(junk.run('rainGaugeNo'), null, 'only /^\\d+$/ addresses a gauge');
  assert.equal(junk.run('mode'), 'rain', 'and the mode is still the board');
  const windowed = loadApp({ now: NRW_NOW, search: '?rain=51089370&w=90' });
  assert.equal(windowed.run('rainDays'), 90);
  assert.equal(windowed.run('rainQuery()'), '?rain=51089370&w=90', 'both halves of the URL survive');
  assert.equal(windowed.run(`navHref('rain')`), '?rain&w=90', 'the bare word is the BOARD, window and all');
  assert.equal(windowed.run(`navHref('rain-51141131')`), '?rain=51141131&w=90');
});

test('?rain=<no>: the member list is the way in, and Back is the way out', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const row = setRowAtKm(html, '3.13');
  assert.match(row, /<a class="name" href="\?rain=51089370" data-nav="rain-51089370">/,
    'the member name is the link to its own page');
  app.run(`navTo('rain-51089370')`);
  assert.equal(app.run('mode'), 'rain', 'clicking it leaves the station');
  assert.equal(app.run('rainGaugeNo'), '51089370');
  // the switch already started the load; the reset makes the awaited one the
  // deterministic version of the same work (both read the same stub)
  app.run('state.rainGauge = null');
  await app.run('loadRainGauge()');
  assert.equal(app.run('state.rainGauge.entry.n'), 'Hennef<script>', 'and the gauge is loaded');
  // A popstate from one rain gauge to ANOTHER stays inside the mode, so it
  // reaches switchGlobalMode's `again` branch — which re-chromes and repaints
  // and never calls enter(). Without the handler asking for the load itself the
  // plate would go on drawing gauge A under gauge B's URL. This step has to come
  // while mode is already 'rain': from station mode the full switch enters for
  // you, and the assertion proves nothing (measured — deleting the call from the
  // handler left the whole suite green).
  assert.equal(app.run('mode'), 'rain', 'still in rain mode, which is what makes the next step a real check');
  app.location.search = '?rain=51141131';
  app.fire('popstate');
  assert.equal(app.run('rainGaugeNo'), '51141131');
  assert.equal(app.run('state.rainGauge.no'), '51141131',
    'popstate asked for the load itself — the `again` branch never calls enter()');
  app.run('state.rainGauge = null');
  await app.run('loadRainGauge()');
  assert.equal(app.run('state.rainGauge.entry.n'), 'Wilnsdorf_KA_NRW', 'and it is the gauge the URL named');
  // …and Back out of the mode altogether
  app.location.search = '?station=MENDEN_1';
  app.fire('popstate');
  assert.equal(app.run('mode'), 'station', 'Back lands on the gauge again');
  assert.equal(app.run('station'), 'MENDEN_1');
});

test('?rain=<no>: both edges — the newest column is the GAUGE’s own last rain day', async () => {
  // The mirror's newest rain day is 2026-09-02; this gauge's own record stops on
  // 2026-08-20. Hanging the right edge on the mirror would paint thirteen days
  // of somebody else's freshness onto a gauge that has been silent since August.
  const app = await rainGaugeApp('?rain=51141131');
  const vm = app.run('rainGaugeViewModel()');
  assert.equal(vm.empty, false);
  assert.equal(app.run(`rainDayISO(rainGaugeViewModel().cols.at(-1).to)`), '2026-08-20',
    'the newest column drawn IS this gauge’s own last rain day');
  assert.equal(app.run(`rainDayISO(rainGaugeViewModel().to)`), '2026-08-20', 'and the model agrees with its drawing');
  assert.equal(app.run(`rainDayISO(newestRainDay())`), '2026-09-02', 'while the mirror itself runs further');
  // …and the oldest column against the window, not against whatever the shard
  // happens to start on: 30 days back from the edge, inclusive
  assert.equal(vm.cols.length, 30, 'the default window is 30 days');
  assert.equal(app.run(`rainDayISO(rainGaugeViewModel().cols[0].from)`), '2026-07-22');
  assert.equal(vm.clamped, false, 'the mirror holds more than the chip asks for');
  // the other gauge runs to the mirror's own edge, so the cap is not a floor
  const fresh = await rainGaugeApp();
  assert.equal(fresh.run(`rainDayISO(rainGaugeViewModel().to)`), '2026-09-02');
});

test('?rain=<no>: the window chips move the drawing and stay shareable', async () => {
  const app = await rainGaugeApp();
  assert.equal(app.run('rainGaugeViewModel().cols.length'), 30);
  assert.equal(app.run(`navHref('cmd:rw:90')`), '?rain=51089370&w=90', 'the chip keeps the gauge');
  app.run(`runGridCmd('rw:90')`);
  assert.equal(app.run('rainDays'), 90);
  assert.equal(app.run('rainGaugeViewModel().cols.length'), 90, 'and the drawing follows');
  assert.equal(app.run('currentModeQuery()'), '?rain=51089370&w=90');
});

test('?rain=<no>: the plate names every mark it draws, and its foot names source and age', async () => {
  const app = await rainGaugeApp();
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  const chart = svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart precip raingauge"')));
  assert.ok(chart.includes('class="pr-bar"'), 'the gauge’s own rainfall is drawn as bars');
  assert.ok(chart.includes('class="pr-nd"'), 'and a day it reported nothing is a KIND of its own');
  assertNamed(chart, keyClasses(html), 'the rain-gauge page', true);
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  assert.match(key, /a rain day runs \[d 07:00, d\+1 07:00\) MEZ/, 'the key names the clock it is on');
  assert.match(key, /right edge is this gauge’s own newest rain day, not today: 2026-09-02/,
    'the edge named is THIS gauge’s, not the mirror’s — the two part on a silent gauge');
  assert.ok(!key.includes('right edge is the mirror’s newest rain day'),
    'and the station plate’s wording, which names the mirror’s day, is not reused here');
  assert.match(key, /coordinates: 50\.7734, 7\.2841/, 'and where the gauge stands');
  // the foot: source, the mirror's export stamp, the drawn edge, no live feed
  app.run('renderNow()');
  const foot = app.run(`document.getElementById('source-line').textContent`);
  assert.match(foot, /LANUK NRW/);
  assert.match(foot, /mirrored 2026-09-03/);
  assert.match(foot, /2026-09-02/);
  assert.match(foot, /no live feed/);
});

test('?rain=<no>: the used-by list names the gauges, and says which pair a distance is about', async () => {
  const app = await rainGaugeApp();
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  assert.equal(usedByRows(html).length, 3, 'one row per gauge in the reverse index');
  // measurement before fallback, nearest first inside a route — the member
  // list's own order, read the other way round
  assert.deepEqual(app.run('rainGaugeViewModel().usedBy.map(r => r.no)'),
    ['2729100000100', '2747900000200', '9999999']);
  const routed = usedByRowAtKm(html, '3.13');
  assert.match(routed, /data-nav="lanuk-2729100000100"/, 'the gauge is a link to its own station page');
  assert.match(routed, /<span class="via">draining here<\/span>/, 'with the shared word table’s word');
  assert.match(routed, /<span class="at">routed via <a[^>]*data-nav="lanuk-2721390000100">WEIDENAU<\/a><\/span>/,
    'and km 3.13 is stated as the distance to Weidenau, which is where the rain is routed');
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  assert.match(key, /the km in each row is the distance to the gauge this rain is ROUTED to/,
    'the label is short because the claim it stands for is one key note — not repeated on every row');
  // The relation runs the other way here, and the station plate's own reach
  // sentence ("draining to THIS gauge…") reads backwards on this list.
  assert.match(key, /a gauge takes this rain gauge in if the rain drains to it or to one gauge upstream of it/);
  assert.ok(!key.includes('in reach = draining to this gauge'),
    'the station plate’s wording is not reused — on this plate "this gauge" is the rain gauge');
  const self = usedByRowAtKm(html, '8.2');
  assert.match(self, /<span class="at nolink">routed to it directly<\/span>/);
  // a gauge this app cannot name keeps the file's name and gets no link at all
  const unknown = usedByRowAtKm(html, '27.4');
  assert.ok(!unknown.includes('<a '), 'no link to a station nobody has');
  assert.match(unknown, /<span class="name nolink">A gauge this app cannot name<\/span>/);
});

test('?rain=<no>: a hostile name never reaches the markup raw, in the title OR in the used-by list', async () => {
  const app = await rainGaugeApp();
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  assert.ok(!html.includes('<script>'), 'manifest.rain[no].n carries Hennef<script>');
  assert.ok(!html.includes('<img src=x'), 'and used-by[].name carries an <img> payload');
  // anchored at the two elements they are about, not at a 30 kB page
  const h1 = /<h1>([\s\S]*?)<\/h1>/.exec(html);
  assert.ok(h1, 'the plate has a title block');
  assert.equal(h1[1], 'rain gauge · Hennef&lt;script&gt;', 'the title block escapes the mirror’s name');
  const row = usedByRowAtKm(html, '3.13');
  assert.match(row, /Menden_1&lt;img src=x onerror=1&gt;<\/a>/, 'and so does the row that prints it');
});

test('?rain=<no>: an unknown number is a STATED failure, not an empty plate', async () => {
  const app = await rainGaugeApp('?rain=99999999');
  assert.equal(app.run('state.rainGauge.reason'), app.run('T.rainGaugeUnknown'));
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(html, /<p class="p-dim">the mirror carries no rain gauge with this number<\/p>/);
  assert.ok(!html.includes('<svg'), 'and nothing is drawn for it');
  // …and it costs no shard request: the index already said no
  assert.deepEqual(nrwUrls(app).filter(u => u.startsWith('nrw/rain/')), []);
});

test('?rain=<no>: a mirror without used-by/ says so; an empty one says something else', async () => {
  // The reverse index is written by the rain-field builder, so a branch
  // collected before it existed simply has none. "Nobody uses this gauge" and
  // "this mirror cannot say" are different facts and must not collapse.
  const none = await rainGaugeApp('?rain=51141131');
  assert.deepEqual(none.run('rainGaugeViewModel().usedBy'), [], 'the file is there and empty');
  const emptyHtml = none.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(emptyHtml, /no gauge on this mirror takes this rain gauge into its field/);
  assert.ok(!emptyHtml.includes('rain-usedby'), 'and no empty list is drawn');

  const app = await rainGaugeApp();
  app.run(`state.rainGauge = { ...state.rainGauge, usedBy: null }`);
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(html, /this mirror does not carry nrw\/precip\/used-by\//);
  assert.ok(!html.includes('rain-usedby'), 'no list, and no claim about one');
});

test('?rain=<no>: a reshaped shard is a stated reason, not a plate that stops halfway', async () => {
  // render() runs inside a rAF callback that swallows what it throws, so a
  // truncated or reshaped year file has to be caught at the loader.
  const app = await rainGaugeApp();
  assert.equal(app.run(`isRainShard({ id: 'x', mm: Array(365).fill(0) }, 2026)`), true);
  assert.equal(app.run(`isRainShard({ id: 'x', mm: Array(200).fill(0) }, 2026)`), false, 'a short year is not a year');
  assert.equal(app.run(`isRainShard({ id: 'x', mm: Array(365).fill('2.5') }, 2026)`), false, 'nor are strings readings');
  assert.equal(app.run(`isRainShard({ id: 'x' }, 2026)`), false);
  assert.equal(app.run(`isRainShard(null, 2026)`), false);
  assert.equal(app.run(`isRainShard({ id: 'x', mm: Array(366).fill(null) }, 2024)`), true, 'a leap year has 366');
  app.run(`state.rainGauge = { no: '51089370', entry: lanukRainIndex['51089370'], years: {}, usedBy: [], reason: T.rainGaugeUnreadable }`);
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(html, /<p class="p-dim">the rainfall of this gauge is mirrored, but not in the shape this page reads<\/p>/);
  // …and an entry whose window is unreadable has no edge at all. The spoken
  // summary runs out of setScreenAria, which catches nothing, so it must not
  // reach rainDayISO(undefined) — that throws a RangeError off the Date.
  // an entry with no `to` still draws — the mirror's own edge stands in
  app.run(`state.rainGauge = { no: '51089370', entry: { n: 'X', from: '2025-01-01' }, years: {}, usedBy: [], reason: null }`);
  assert.equal(app.run(`rainDayISO(rainGaugeViewModel().to)`), '2026-09-02', 'the mirror’s edge stands in for a missing one');
  // …and with neither, there is no edge at all
  app.run(`lanukPrecipEdge = null; lanukManifestInfo = { ...lanukManifestInfo, window: null }`);
  assert.equal(app.run('rainGaugeViewModel().empty'), true, 'no window, no drawing');
  assert.match(app.run('screenSummary()'), /has no drawing/, 'and the summary says so instead of throwing');
  assert.match(app.run('renderRainGauge(rainGaugeViewModel())'), /the mirror does not say which day its rain record ends on/);
});

test('?rain=<no>: the loader ends in scheduleRender, or the page never appears', async () => {
  // Every loader on this page must; one that forgets simply never draws.
  const src = loadApp().source;
  const body = src.slice(src.indexOf('async function loadRainGauge()'));
  const end = body.indexOf('\nfunction switchRainGauge');
  assert.ok(end > 0, 'loadRainGauge is followed by switchRainGauge');
  const fn = body.slice(0, end);
  assert.equal((fn.match(/scheduleRender\(\)/g) || []).length, 3,
    'every exit that writes state.rainGauge ends in a render');
});

test('?rain=<no>: a gauge that fell silent keeps its OWN edge, and the key names the mirror’s too', async () => {
  // 9 of 319 rain gauges on the real mirror stand behind the collector's own
  // last rain day, one of them by sixteen months and reachable from 23 station
  // plates. Naming the mirror's day there is a claim about a gauge that has
  // reported nothing since.
  const app = await rainGaugeApp('?rain=51141131');
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  const key = html.slice(html.indexOf('<dl class="p-key">'));
  assert.match(key, /right edge is this gauge’s own newest rain day, not today: 2026-08-20/);
  assert.match(key, /it has reported nothing since — the mirror’s own newest rain day is 2026-09-02/,
    'and the gap is named, so the short edge cannot read as the mirror being late');
  // …while a gauge level with the mirror says nothing of the kind
  const fresh = await rainGaugeApp();
  const freshKey = fresh.run('renderRainGauge(rainGaugeViewModel())');
  assert.ok(!freshKey.includes('it has reported nothing since'),
    'no caveat where there is no gap — a note that is always printed says nothing');
});

test('?rain=<no>: a registry entry with no series is a FINDING, and costs no request', async () => {
  // The source's two rain registries are not supersets of each other — 11 gauges
  // exist in only one of them. "did not load" would send the reader after a
  // network problem that is not there.
  const app = await rainGaugeApp('?rain=43120089');
  assert.equal(app.run('state.rainGauge.reason'), app.run('T.rainGaugeNoSeries'));
  assert.match(app.run('renderRainGauge(rainGaugeViewModel())'),
    /the mirror carries this rain gauge in its registry but no daily series for it — a finding of the source, not a failed fetch/);
  assert.deepEqual(app.run(`globalThis.__nrw.filter(u => u.startsWith('nrw/rain/43120089'))`), [],
    'the index already said so: no shard was fetched');
  assert.deepEqual(app.run(`globalThis.__nrw.filter(u => u.includes('used-by/43120089'))`), [],
    'and no reverse entry was asked for either');
});

test('?rain=<no>: "no field reaches it" and "this mirror has no reverse index" are two sentences', async () => {
  // One 404 on used-by/<no>.json, two entirely different facts. The collector's
  // own coverage names the gauges its rule leaves out, so the plate can tell
  // them apart instead of making a claim about the whole branch.
  const noSet = await rainGaugeApp('?rain=44075066');
  assert.equal(noSet.run('state.rainGauge.usedBy'), null);
  assert.equal(noSet.run('state.rainGauge.noSet'), true, 'the collector’s own coverage names it');
  const a = noSet.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(a, /the collector’s own coverage counts this rain gauge as unassigned/);
  assert.ok(!a.includes('this mirror does not carry nrw/precip/used-by/'),
    'and it says nothing about the branch, which carries the index perfectly well');

  const noIndex = await rainGaugeApp('?rain=42170036');
  assert.equal(noIndex.run('state.rainGauge.usedBy'), null);
  assert.equal(noIndex.run('state.rainGauge.noSet'), false);
  const b = noIndex.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(b, /this mirror does not carry nrw\/precip\/used-by\//);
  assert.ok(!b.includes('counts this rain gauge as unassigned'));

  // …and the loader really is what tells the two absences from the empty file:
  // `[]` must not be reachable from a 404
  assert.deepEqual(noSet.run(`Array.isArray(state.rainGauge.usedBy)`), false,
    'a missing file is null, never an empty list — the plate’s two sentences hang on that');
});

test('?rain=<no>: a year that did not load is not a gauge that reported nothing', async () => {
  // Drawn through `at`'s `undefined` a missing shard becomes a run of `pr-nd`
  // columns, which say "this gauge reported nothing on these days" about a
  // failed request of ours. precipViewModel guards the analogous case already.
  const app = await rainGaugeApp();
  app.run(`(() => { rainDays = 90; const g = state.rainGauge; delete g.years[2026]; })()`);
  const vm = app.run('rainGaugeViewModel()');
  assert.equal(vm.empty, true, 'the window touches 2026, which is not there');
  assert.match(vm.reason, /a year of this gauge’s record did not load/);
  assert.match(vm.reason, /2026$/, 'and it names the year');
  const html = app.run('renderRainGauge(rainGaugeViewModel())');
  assert.ok(!html.includes('pr-nd'), 'nothing is drawn, least of all a no-report column');
  // …and a year OUTSIDE the drawn window is not withheld: the 30D window never
  // reaches 2025, so losing that shard must not blank the plate
  app.run(`(() => { rainDays = 30; const g = state.rainGauge; g.years[2026] = ${JSON.stringify(nrwRainShard('51089370', 2026, 244))}; delete g.years[2025]; })()`);
  assert.equal(app.run('rainGaugeViewModel().empty'), false, 'an old shard nobody looks at withholds nothing');
});

test('the precipitation chart keeps its two-row viewBox even with no level line', async () => {
  // The factoring made the lower row conditional on the level DATA rather than
  // on the plate's shape. `.precip { height: 7.2rem }` does not move, and
  // preserveAspectRatio="none", so the bars would silently double in height on
  // every plate whose archive has not landed yet.
  const app = await precipApp();
  const tall = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  assert.match(tall, /viewBox="0 0 320 132"/, 'the level row is there');
  const flat = app.run(`(() => {
    historyKey = '30d'; state.archive = [];
    return renderPrecip(precipViewModel());
  })()`);
  assert.equal(app.run('precipViewModel().level'), null, 'no readings, no line');
  assert.match(flat, /viewBox="0 0 320 132"/, 'and the viewBox does not move when the line cannot be drawn');
  assert.match(flat, /the gauge’s own readings are still loading/, 'the key says why it is empty');
  // the rain-gauge page is the one that really has no lower row
  const rain = await rainGaugeApp();
  assert.match(rain.run('renderRainGauge(rainGaugeViewModel())'), /viewBox="0 0 320 56"/);
});

test('?rain=<no>: on a narrow plate a column is a SUM, and the key stops claiming otherwise', async () => {
  // 90 days over 60 columns is two rain days a bar — arithmetic of this page's
  // own, which the wide-plate wording denies.
  const narrow = await rainGaugeApp('?rain=51089370&w=90', { width: 380 });
  assert.equal(narrow.run('rainGaugeViewModel().step'), 2);
  const html = narrow.run('renderRainGauge(rainGaugeViewModel())');
  assert.match(html, /a column wider than a day is their sum, which is this page’s arithmetic/);
  assert.ok(!html.includes('no aggregation of this repo’s own'));
  const wide = await rainGaugeApp('?rain=51089370&w=90', { width: 1200 });
  assert.equal(wide.run('rainGaugeViewModel().step'), 1);
  assert.match(wide.run('renderRainGauge(rainGaugeViewModel())'), /mm per rain day, as the source publishes it — no aggregation of this repo’s own/);
});

test('RESPONSE: the peak is marked, and the sentence names the other estimator', async () => {
  const app = await precipApp();
  const html = app.run('renderResponse(responseViewModel())');
  const svg = svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart response"')));
  assert.match(svg, /class="rs-peak"/, 'the peak lag carries its own glyph');
  assert.match(svg, /class="rs-neg"/, 'lag 4-6 are negative in the fixture and draw as the other kind');
  assert.equal((svg.match(/class="rs-bar"|class="rs-neg"/g) || []).length, 8, 'one bar per lag, 0 through 7');
  assert.match(html, /\+13\.4 cm per 10 mm of rain around the gauge, peaking at lag 1 \(58 events ≥ 10 mm\)/);
  assert.match(html, /three estimators: the bars are Pearson r over DAYS, the sentence is a slope per rain event, and the response time is a class measured on HOURLY data/);
  assert.match(html, /r = 0\.59 over 700 days/);
  assertNamed(svg, keyClasses(html), 'the response plate', true);
});

test('RESPONSE: a weak or thin relationship warns instead of reading as a measurement', async () => {
  const app = await precipApp();
  const weak = app.run(`(() => {
    state.precip.response = { ...state.precip.response, rPeak: 0.11, nPeak: 12,
      lags: state.precip.response.lags.map(l => ({ ...l, r: l.r * 0.2 })) };
    return renderResponse(responseViewModel());
  })()`);
  assert.match(weak, /class="warn">weak at every lag/);
  assert.match(weak, /class="warn">few days behind the peak/);
});

test('RESPONSE: no statistic at all is a stated reason, never a blank block', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { state.precip.response = null; return renderResponse(responseViewModel()); })()`);
  assert.match(html, /no response statistic for this gauge/);
  const withReason = app.run(`(() => {
    state.precip.response = { lags: [], peakLag: null, rPeak: null, nPeak: 0,
      events: { thresholdMm: 10, n: 3, risePer10mm: null }, reason: 'too few rain events (3 < 10)' };
    return renderResponse(responseViewModel());
  })()`);
  assert.match(withReason, /too few rain events \(3 &lt; 10\)|too few rain events \(3 < 10\)/);
});

// ---------- WATER TEMPERATURE: the mirror's daily record for the same site ----------
// Every assertion here is anchored at the temperature SECTION. A bare
// `html.includes` would pass on the precipitation plate's key two blocks up,
// which carries a note about units and an escaped hostile string of its own.

const tempSection = html => {
  const i = html.indexOf('WATER TEMPERATURE');
  assert.ok(i > 0, 'the temperature plate has to be on the page at all');
  const j = html.indexOf('<section class="p-block"', i);
  return html.slice(i, j > 0 ? j : undefined);
};
const tempChart = html => svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart wtemp"')));

test('WATER TEMPERATURE: both edges — the newest column is this station’s own last day, not the clock', async () => {
  const app = await precipApp();
  const vm = app.run(`(() => { historyKey = '30d'; return tempViewModel(); })()`);
  assert.equal(vm.empty, false);
  // RIGHT edge, against the manifest entry rather than the clock (2026-09-04)
  // or the mirror's rain edge (2026-09-02). Anchored to the last DRAWN column,
  // so moving the whole grid cannot leave this green.
  assert.equal(app.run(`rainDayISO(tempViewModel().cols.at(-1).to)`), '2026-08-20',
    'the newest column drawn IS this station’s newest temperature day');
  assert.equal(app.run(`rainDayISO(tempViewModel().to)`), '2026-08-20', 'and the model agrees with its own drawing');
  // …and the VALUE in that column is the day the label names, so a shift in the
  // day index shows up here as a wrong reading rather than as a column count
  const shard = nrwTempShard('2729100000100', 2026);
  assert.equal(vm.cols.at(-1).mean, shard.mean[231], 'the newest column carries day 231’s own mean');
  assert.equal(vm.cols.at(-1).hi, shard.max[231], 'and its band reaches that day’s MAXIMUM, not its mean');
  assert.ok(shard.max[231] > shard.mean[231], 'which the fixture keeps apart on purpose');
  assert.equal(vm.cols.at(-1).lo, shard.mean[231], 'while the band’s floor is the mean');
  // LEFT edge: the oldest column may start up to step-1 days early, but never
  // before the station's own record begins by more than that
  assert.equal(vm.cols.length, 30);
  assert.equal(vm.step, 1);
  assert.ok(vm.cols[0].from >= vm.windowFrom, 'the oldest column is inside the record the mirror holds');
  assert.equal(app.run(`rainDayISO(tempViewModel().windowFrom)`), '2025-06-15', 'and the record starts where the manifest says');
  // the key prints the right edge it drew
  const key = tempSection(app.run(`renderTemp(tempViewModel())`));
  assert.match(key, /right edge is this station’s newest temperature day, not today: 2026-08-20/);
  assert.ok(!key.includes('2026-09-04') && !key.includes('2026-09-02'),
    'and neither the clock nor the mirror’s rain edge appears on this plate');
});

test('WATER TEMPERATURE: a window longer than the record says so, and names the day it starts', async () => {
  const app = await precipApp();
  const long = app.run(`(() => { historyKey = '5y'; return tempViewModel(); })()`);
  assert.equal(long.clamped, true, '5 years asked, 14 months held');
  const html = tempSection(app.run(`(() => { historyKey = '5y'; return renderTemp(tempViewModel()); })()`));
  assert.match(html, /the window is shorter than the chip asks: this station’s temperature record starts 2025-06-15/);
  const short = app.run(`(() => { historyKey = '30d'; return tempViewModel(); })()`);
  assert.equal(short.clamped, false, '30 days fit inside it');
  assert.ok(!/the window is shorter than the chip asks/.test(tempSection(app.run('renderTemp(tempViewModel())'))),
    'and then the note is gone');
});

test('WATER TEMPERATURE: the unit is the temperature record’s own, not the level’s', async () => {
  const app = await precipApp();
  assert.equal(app.run('state.temp.meta.unit'), '°C');
  assert.equal(app.run(`(() => { historyKey = '30d'; return tempViewModel(); })().unit`), '°C');
  // the same SITE reports its level in cm — the two units must not be confused
  assert.equal(app.run('state.lanuk.unit || gaugeUnit()'), 'cm');
  const html = tempSection(app.run('renderTemp(tempViewModel())'));
  assert.match(html, /the unit is the temperature record’s own, not the level’s — °C/);
  // …and it really is READ, not spelled out: every meta on the branch says °C
  // today, so an assertion against °C alone passes on a hardcoded fallback too
  const other = tempSection(app.run(`(() => {
    state.temp.meta = { ...state.temp.meta, unit: '°F' };
    return renderTemp(tempViewModel());
  })()`));
  assert.match(other, /not the level’s — °F/, 'the unit follows the meta, whatever it says');
  assert.ok(!other.includes('— °C'), 'and the old one is gone with it');
});

test('WATER TEMPERATURE: the drawing has no axis, so the key prints the range it drew', async () => {
  const app = await precipApp();
  const vm = app.run(`(() => { historyKey = '30d'; return tempViewModel(); })()`);
  const drawn = vm.cols.filter(c => c.mean != null);
  // the pair has to come off the SAME columns the marks are built from
  assert.equal(vm.lo, Math.min(...drawn.map(c => c.lo)));
  assert.equal(vm.hi, Math.max(...drawn.map(c => c.hi)));
  const key = tempSection(app.run('renderTemp(tempViewModel())'));
  // the pair is named for what it IS — a mean floor and a MAXIMUM ceiling — so
  // the low number cannot be read as a daily minimum, which this source never
  // publishes at all
  assert.ok(key.includes(`the drawn row runs, lowest daily mean to highest daily maximum: ${vm.lo.toFixed(1)} … ${vm.hi.toFixed(1)} °C`),
    `the key prints the drawn row's own low and high: ${key.slice(key.indexOf('<dl'), key.indexOf('<dl') + 400)}`);
  // a wider window is a different row, and the printed pair has to follow it
  const year = app.run(`(() => { historyKey = '1y'; return tempViewModel(); })()`);
  assert.ok(year.lo < vm.lo || year.hi > vm.hi, 'a year of days is a wider spread than 30');
  assert.ok(tempSection(app.run('renderTemp(tempViewModel())')).includes(`${year.lo.toFixed(1)} … ${year.hi.toFixed(1)}`),
    'and the key moved with it');
  app.run(`historyKey = '30d'`);
});

test('WATER TEMPERATURE: a flat row is drawn in the field, not pinned to its floor', async () => {
  // Measured on the mirror 2026-09-10: Arloff's impaired sensor writes a real
  // 0 °C for its last four days. The source publishes it, so it is drawn — but
  // a row with no spread at all must not land on the edge of the field, where
  // the position reads as a value.
  const app = await precipApp();
  const html = app.run(`(() => {
    historyKey = '30d';
    const s = state.temp.years[2026];
    for (let d = 0; d < s.mean.length; d++) if (s.mean[d] != null) { s.mean[d] = 0; s.max[d] = 0; }
    return renderTemp(tempViewModel());
  })()`);
  const vm = app.run('tempViewModel()');
  assert.equal(vm.lo, 0);
  assert.equal(vm.hi, 0, 'the whole drawn row is one value');
  const line = /<polyline class="wt-mean" points="([^"]+)"/.exec(tempChart(html));
  assert.ok(line, 'the mean line is still drawn');
  const ys = line[1].split(' ').map(p => Number(p.split(',')[1]));
  assert.deepEqual([...new Set(ys)].length, 1, 'flat, as the data is');
  assert.ok(ys[0] > 20 && ys[0] < 50, `and inside the 70-unit field rather than on its edge: y=${ys[0]}`);
  assert.match(tempSection(html), /lowest daily mean to highest daily maximum: 0\.0 … 0\.0 °C/, 'the key says what the flat row is');
  // a row where every maximum equals its mean has no band to draw, and the key
  // stops promising one rather than naming a mark that is not there
  assert.ok(!tempChart(html).includes('wt-band'), 'and no zero-height band is drawn under the line');
});

test('WATER TEMPERATURE: a gap breaks band and line together, and both marks are named', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderTemp(tempViewModel()); })()`);
  const svg = tempChart(html);
  // the fixture's four unreported days sit at day 200-203 = 2026-07-20…07-23,
  // outside a 30-day window ending 08-20, so ask for a year and meet them
  const year = app.run(`(() => { historyKey = '1y'; return renderTemp(tempViewModel()); })()`);
  const ysvg = tempChart(year);
  assert.match(svg, /class="wt-band"/, 'the band is drawn');
  assert.match(svg, /class="wt-mean"/, 'and the mean line is');
  // The break itself, not just "both marks broke equally often" — which is true
  // by construction (one polygon and one polyline per run) and stayed green
  // when the renderer was sabotaged to draw straight through every silence.
  // Blank three days INSIDE the 30-day window and demand two runs of each.
  const cut = app.run(`(() => {
    historyKey = '30d';
    const s = state.temp.years[2026];
    for (const d of [220, 221, 222]) { s.mean[d] = null; s.max[d] = null; }
    return renderTemp(tempViewModel());
  })()`);
  const csvg = tempChart(cut);
  assert.equal((csvg.match(/class="wt-band"/g) || []).length, 2, 'the band stops at the silence and starts again after it');
  assert.equal((csvg.match(/class="wt-mean"/g) || []).length, 2, 'and so does the line — one run each side, never one run across');
  // …and no run may span the hole: every x in a polyline is on one side of it
  // the column index of the days blanked just above — not simply the first
  // empty column, which is the window's own leading silence
  // day index 220 of 2026 is 2026-08-09; the columns carry absolute day numbers
  const gapX = app.run(`(() => tempViewModel().cols.findIndex(c => c.mean == null && c.from >= rainDayNum('2026-08-09')))()`);
  assert.ok(gapX > 0, 'the blanked days really are inside the drawn window');
  for (const m of csvg.matchAll(/<polyline class="wt-mean" points="([^"]+)"/g)) {
    const xs = m[1].split(' ').map(p => Number(p.split(',')[0]));
    const cw = 320 / app.run('tempViewModel().cols.length');
    const left = xs.every(x => x < gapX * cw), right = xs.every(x => x > (gapX + 3) * cw);
    assert.ok(left || right, `a run drawn across the silence: ${m[1].slice(0, 80)}`);
  }
  assert.equal((ysvg.match(/class="wt-band"/g) || []).length, (ysvg.match(/class="wt-mean"/g) || []).length,
    'over a year with a silence in it, band and line break the same number of times');
  assert.ok((ysvg.match(/class="wt-mean"/g) || []).length >= 1);
  // both marks named, in both directions — a band without a key entry is red
  assertNamed(svg, keyClasses(html), 'the water-temperature plate', true);
  const broken = svg.replace('class="wt-band"', 'class="wt-ghost"');
  assert.throws(() => assertNamed(broken, keyClasses(html), 'x'), /every mark drawn is named/);
  app.run(`historyKey = '30d'`);
});

test('WATER TEMPERATURE: a column with no daily mean is a mark of its own, not a cold day', async () => {
  const app = await precipApp();
  const html = app.run(`(() => {
    historyKey = '30d';
    // blank three days inside the drawn window, the way a station that fell
    // silent does — the export writes null, never a zero
    const s = state.temp.years[2026];
    for (const d of [225, 226, 227]) { s.mean[d] = null; s.max[d] = null; }
    return renderTemp(tempViewModel());
  })()`);
  const svg = tempChart(html);
  assert.match(svg, /class="wt-nd"/, 'the silence is drawn as its own mark');
  const nd = /<rect class="wt-nd"[^>]*height="([\d.]+)"/.exec(svg);
  assert.ok(nd && Number(nd[1]) > 50, `the no-data column spans the field, not a value: height ${nd && nd[1]}`);
  const key = tempSection(html);
  assert.match(key, /no daily mean stood behind this column — not a cold day/, 'and the key names it');
  // FIVE empty columns in this window — the two the fixture's own four-day gap
  // reaches into at the very start, and the three blanked above — but only ONE
  // break: a break is a silence with a line on both sides of it, and the window
  // OPENS on the other two, where there is no line to stop.
  assert.equal((svg.match(/class="wt-nd"/g) || []).length, 5, 'one outline per empty column');
  assert.equal(app.run(`(() => {
    const s = state.temp.years[2026];
    for (const d of [225, 226, 227]) { s.mean[d] = null; s.max[d] = null; }
    return tempViewModel().cols.slice(0, 2).every(c => c.mean == null);
  })()`), true, 'and the window really does open on empty columns');
  assert.match(key, /1 break — the station reported nothing here/, 'so the leading silence is not counted as one');
  assertNamed(svg, keyClasses(html), 'the water-temperature plate with a gap', true);
});

test('WATER TEMPERATURE: the key names the clock, the partial days and the fact that it is not live', async () => {
  const app = await precipApp();
  const key = tempSection(app.run(`(() => { historyKey = '30d'; return renderTemp(tempViewModel()); })()`));
  // the counterpart of the rain plate's two-clocks note: this one is the SAME
  // day the level is read on, and saying so is the whole point of the line
  assert.match(key, /one clock here: a temperature day runs 00:00 → 24:00 MEZ, the same day the level above is read on/);
  assert.match(key, /not a live water temperature — this source has no live feed/);
  // the fixture's acc day (62.5 %) sits at day 228 = 2026-08-17, inside 30 days
  assert.match(key, /days in this window the source aggregated from less than a full day of samples: 1/);
  // it counts DAYS, not columns: over a year the same one day is still one,
  // though it now sits inside a column several days wide
  const year = app.run(`(() => { historyKey = '1y'; return tempViewModel(); })()`);
  assert.ok(year.step > 1, 'a year of days is bucketed');
  assert.equal(year.partial, 1, 'and the partial day is counted once, not once per column');
  app.run(`historyKey = '30d'`);
});

test('WATER TEMPERATURE: the operator’s note arrives as text, in plain ink, and only once on the plate', async () => {
  const app = await precipApp();
  const html = app.run(`(() => { historyKey = '30d'; return renderTemp(tempViewModel()); })()`);
  const key = tempSection(html);
  assert.match(key, /<dd>the operator’s note on this station: Austausch Messtechnik/,
    `the note is its own plain row: ${key.slice(key.indexOf('<dl'), key.indexOf('<dl') + 400)}`);
  // NOT a warning row. Measured on the mirror 2026-09-10: 13 of the 20 notes
  // are "Informationswerte in Abstimmung mit den Bezirksregierungen", an
  // administrative note about the LEVEL's alert values — warning ink there
  // tells the reader a healthy station is broken.
  assert.ok(!/<dd class="warn">the operator’s note/.test(key), 'and not in warning ink');
  // …and it is suppressed where the plate already carries it: all 20 temp notes
  // on the branch are byte-identical to the same station's gauge note, which the
  // scene key prints. Printing it here too says the same sentence twice.
  const dup = tempSection(app.run(`(() => {
    state.lanuk = { ...(state.lanuk || {}), note: state.temp.meta.note };
    return renderTemp(tempViewModel());
  })()`));
  assert.ok(!dup.includes('the operator’s note on this station'), 'the same sentence is not printed a second time');
  assert.ok(key.includes('&lt;img src=x onerror=1&gt;'), 'escaped on its way in');
  assert.ok(!key.includes('<img src=x'), 'and never arrives as markup');
  // the station NAME is not printed by this plate at all, and hostile markup in
  // it must not reach the section by some other route either
  assert.ok(!key.includes('<script'), 'no markup from the meta’s name reaches the section');
  assert.ok(!/Menden_1&lt;script&gt;/.test(key), 'and the temp meta’s name is not printed here at all');
});

test('WATER TEMPERATURE: a station with no maximum draws no band, and the key stops promising one', async () => {
  // Measured 2026-09-10: Bad-Honnef (104) has 368 daily means and not one
  // maximum in the whole mirror. A polygon there is a zero-height shape lying
  // on the line — one mark drawn twice under a key promising a span.
  const app = await precipApp();
  const html = app.run(`(() => {
    historyKey = '30d';
    const s = state.temp.years[2026];
    for (let d = 0; d < s.max.length; d++) s.max[d] = null;
    return renderTemp(tempViewModel());
  })()`);
  const svg = tempChart(html);
  assert.equal(app.run('tempViewModel().hasBand'), false);
  assert.ok(!svg.includes('wt-band'), 'no band is drawn');
  const key = tempSection(html);
  assert.ok(!key.includes('the day’s span'), 'and the key does not name one');
  assert.match(key, /no band over this window: the daily maxima never rise above the daily means here/, 'it says why instead');
  // the reverse direction of the mark rule: nothing named that is not drawn
  assertNamed(svg, keyClasses(html), 'the water-temperature plate without maxima', true);
});

test('WATER TEMPERATURE: the loader ends in a repaint, on both its paths', async () => {
  // No render loop: the page repaints only when data changes. loadPrecip
  // happens to repaint just before, so a missing scheduleRender here would
  // simply never show the block for a real reader — and no assertion on the
  // rendered HTML can see it (this suite calls the renderers directly).
  const app = await precipApp();
  const counts = await app.run(`(async () => {
    const real = scheduleRender;
    let n = 0;
    scheduleRender = () => { n++; };
    await loadTemp(station, '2729100000100', lanukTempIndex['2729100000100']);
    const withRecord = n;
    n = 0;
    await loadTemp(station, '2747900000200', lanukTempIndex['2747900000200']);
    const without = n;
    scheduleRender = real;
    return [withRecord, without];
  })()`);
  assert.deepEqual(counts, [1, 1], 'the record path and the reason path each repaint exactly once');
});

test('WATER TEMPERATURE: a station the mirror has no record for costs no request and says so', async () => {
  // NEUBRUECK is in manifest.temp with `empty: true` and no days — the
  // collector's own "in the index, nothing in it" case
  const app = await precipApp('?station=NEUBRUECK');
  assert.equal(app.run('state.temp.reason'), 'no water temperature for this gauge: the mirror carries no record for this station');
  const html = app.run('renderTemp(tempViewModel())');
  assert.match(html, /class="p-dim"/, 'a degradation, not an empty box');
  assert.match(html, /the mirror carries no record for this station/);
  assert.deepEqual(nrwUrls(app).filter(u => u.startsWith('nrw/temp/')), [],
    'the manifest said no, so not one byte of /temp/ was asked for');
});

test('WATER TEMPERATURE: a gauge absent from manifest.temp, and a WSV station, ask for nothing', async () => {
  // WEIDENAU, not ARLOFF: on the real mirror ARLOFF is the station that HAS a
  // temperature record (and it is the browser gate's temperature fixture), so
  // using it here as "the gauge without one" would leave the two gates meaning
  // opposite things by the same name.
  const weidenau = await precipApp('?station=WEIDENAU');
  assert.equal(weidenau.run('state.temp.reason'), 'no water temperature for this gauge: the mirror carries no record for this station');
  assert.deepEqual(nrwUrls(weidenau).filter(u => u.startsWith('nrw/temp/')), [],
    'a LANUK gauge the index does not list costs no request');
  const bonn = await precipApp('?station=BONN');
  assert.equal(bonn.run('state.temp'), null, 'a WSV station never reaches the LANUK loader');
  assert.deepEqual(nrwUrls(bonn).filter(u => u.startsWith('nrw/temp/')), [],
    'and asks the mirror for no temperature at all');
  assert.equal(bonn.run('renderTemp(tempViewModel())'), '', 'so it draws no block either');
});

test('WATER TEMPERATURE: a shapeless shard is a stated reason, never a throw', async () => {
  // render() runs inside a rAF callback that swallows what it throws, so a
  // truncated or renamed file must not reach it as an exception: the reader
  // would sit on the previous frame with no word about why.
  const app = await precipApp();
  const shapes = ['"nope"', 'null', '[1, 2, 3]', `{ id: 'x', y: 2026, mean: 'nope', max: 7, acc: 'nope' }`];
  for (const shard of shapes) {
    const out = app.run(`(() => {
      try {
        historyKey = '30d';
        state.temp = { no: '1', meta: { unit: null, note: { a: 1 } },
          entry: { from: '2025-06-15', to: '2026-08-20', days: 428 }, years: { 2026: ${shard} } };
        const vm = tempViewModel();
        return vm.empty ? 'reason: ' + vm.reason : 'drew ' + vm.cols.length;
      } catch (e) { return 'THREW ' + e.message; }
    })()`);
    assert.equal(out, 'reason: no daily mean in this window for this station', `shard ${shard}`);
    assert.match(app.run('renderTemp(tempViewModel())'), /class="p-dim"/, `shard ${shard}: and it renders as a reason`);
  }
});

test('WATER TEMPERATURE: a fetch that failed is not a station without a record', async () => {
  const app = await precipApp();
  const failed = await app.run(`(async () => {
    state.temp = null;
    tempMetaCache.clear();
    const real = getJson;
    getJson = async url => { if (url.startsWith('nrw/temp/')) { const e = new Error('500'); throw e; } return real(url); };
    await loadTemp(station, '2729100000100', lanukTempIndex['2729100000100']);
    getJson = real;
    return state.temp.reason;
  })()`);
  assert.equal(failed, 'the water-temperature record for this gauge did not load');
  assert.match(app.run('renderTemp(tempViewModel())'), /did not load/);
});

// ---------- ?rain: the basin overview ----------

// The boot fires its own loadRain() against the offline stub before nrwStub is
// installed; its rejection lands AFTER the test's own load unless it is let
// through first. Same shape as nrwStub's `lanukManifestP = null`.
const rainApp = async (search = '?rain') => {
  const app = loadApp({ now: NRW_NOW, search });
  app.run(nrwStub);
  await app.run(`(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); state.rain = null; await loadRain(); })()`);
  return app;
};

test('?rain: a deep link opens the mode, a bad window clamps, and ?rising&rain stays rising', () => {
  const at = search => loadApp({ now: NRW_NOW, search }).run('[mode, rainDays]');
  assert.deepEqual(at('?rain'), ['rain', 30]);
  assert.deepEqual(at('?rain&w=90'), ['rain', 90]);
  assert.deepEqual(at('?rain&w=999'), ['rain', 30], 'an unknown window falls back to the default');
  assert.deepEqual(at('?rain&w=abc'), ['rain', 30]);
  assert.deepEqual(at('?rising&rain')[0], 'rising', 'the older mode wins — a shared link never changes meaning');
  assert.deepEqual(at('?total&rain')[0], 'total');
});

test('?rain: the window chip is a real link and the query round-trips', () => {
  const app = loadApp({ now: NRW_NOW, search: '?rain&w=60' });
  assert.equal(app.run(`rainHref(30)`), '?rain', 'the default carries no w=');
  assert.equal(app.run(`rainHref(90)`), '?rain&w=90');
  assert.equal(app.run(`currentModeQuery()`), '?rain&w=60');
  assert.equal(app.run(`navHref('cmd:rw:90')`), '?rain&w=90', 'the chip has an href, so it can be shared and middle-clicked');
  assert.equal(app.run(`navHref('rain')`), '?rain&w=60', 'the app-bar link carries the window you are in');
});

test('?rain: the Back button undoes a window change', async () => {
  const app = await rainApp();
  app.run(`rainSetDays(90)`);
  assert.equal(app.run('rainDays'), 90);
  assert.equal(app.run('rainQuery()'), '?rain&w=90', 'the pushed entry carries the window');
  // the harness's history is a no-op, so Back is modelled the way the handler
  // sees it: the address bar moved, then popstate fired
  app.location.search = '?rain';
  app.fire('popstate');
  assert.equal(app.run('rainDays'), 30, 'and going back lands on the window the link said');
  assert.equal(app.run('mode'), 'rain', 'without leaving the mode');
});

test('?rain: the table draws the collector’s numbers and never recomputes them', async () => {
  const app = await rainApp();
  const vm = app.run('rainViewModel()');
  assert.equal(vm.rows.length, 3);
  assert.equal(vm.days, 30, 'the default window');
  assert.equal(vm.to, '2026-09-02', 'the newest column is the export’s rain day, not today');
  assert.deepEqual(vm.bins, [0.5, 3.5, 9.5]);
  // Σ7d is the file's number: the fixture has a null day in the last seven, so
  // recomputing here would come out different from the collector's own sum
  assert.equal(vm.rows[0].sum7, 19);
  assert.equal(vm.rows[0].n7, 7);
  const html = app.run('renderRain(rainViewModel())');
  assert.ok(html.includes('>19</td>'), 'and the cell prints exactly that');
});

test('?rain: the ramp is fixed in mm and the key prints its real edges', async () => {
  const app = await rainApp();
  assert.equal(app.run(`precipBin(null, [0.5, 3.5, 9.5])`), -1, 'no day is its own bin');
  assert.equal(app.run(`precipBin(0, [0.5, 3.5, 9.5])`), 0);
  assert.equal(app.run(`precipBin(0.5, [0.5, 3.5, 9.5])`), 0, 'the edge belongs to the lower bin');
  assert.equal(app.run(`precipBin(0.51, [0.5, 3.5, 9.5])`), 1);
  assert.equal(app.run(`precipBin(9.5, [0.5, 3.5, 9.5])`), 2);
  assert.equal(app.run(`precipBin(9.51, [0.5, 3.5, 9.5])`), 3);
  const html = app.run('renderRain(rainViewModel())');
  assert.match(html, /daily rainfall: ≤0\.5 · ≤3\.5 · ≤9\.5 · &gt;9\.5 mm/, 'the ramp names the mm it actually stands for');
  assert.match(html, /the ramp is fixed in mm across every basin and window, unlike WAVE/);
});

test('?rain: every mark in the grid is named in the key, and a new bin goes red', async () => {
  const app = await rainApp();
  const html = app.run('renderRain(rainViewModel())');
  const table = tableAt(html, 'heat rain');
  const ignore = new Set(['heat', 'rain', 'c-name', 'c-sum', 'rsum', 'rsum-h', 'vh', 'nolink']);
  const drawn = [...classesIn(table)].filter(c => !ignore.has(c));
  const key = keyClasses(html);
  assert.ok(drawn.length >= 3, `the grid draws several bins: ${drawn.join(',')}`);
  for (const c of drawn) assert.ok(key.has(c), `${c} is drawn but not in the key`);
  // put it back out: a bin the ramp does not carry has to show up as missing
  const broken = table.replace('<td class="', '<td class="b9 ');
  const missing = [...classesIn(broken)].filter(c => !ignore.has(c) && !key.has(c));
  assert.deepEqual(missing, ['b9'], 'a bin with no swatch must be visible as missing');
});

test('?rain: a basin with no gauged river is text, not a link', async () => {
  const app = await rainApp();
  const html = app.run('renderRain(rainViewModel())');
  const table = tableAt(html, 'heat rain');
  const links = (table.match(/data-nav="river:/g) || []).length;
  assert.equal(links, 2, 'two of the three basins have a river; the Emscher does not');
  assert.match(table, /class="nolink"[^>]*title="[^"]*no gauged river of its own/);
  assert.match(html, /a basin name that is not a link has no gauged river of its own/, 'and the key says so');
});

test('?rain: an empty basin row is drawn as no-day cells with no sum', async () => {
  const app = await rainApp();
  const vm = app.run('rainViewModel()');
  const emscher = vm.rows.find(r => r.no === '2772');
  assert.ok(emscher.cells.every(c => c.bin === -1), 'two rain gauges never reach the floor of three');
  assert.equal(emscher.sum7, null);
  const html = app.run('renderRain(rainViewModel())');
  assert.ok(html.includes('>—</td>'), 'and the sum cell says so rather than printing 0');
});

test('?rain: a hostile basin name is escaped, and the foot says there is no live feed', async () => {
  const app = await rainApp();
  const html = app.run('renderRain(rainViewModel())');
  assert.ok(!html.includes('<script>'), 'Erft<script> must not reach the markup raw');
  assert.ok(html.includes('Erft&lt;script&gt;'));
  await app.run('render()');
  const foot = app.run(`document.getElementById('source-line').textContent`);
  assert.match(foot, /LANUK NRW · mirrored 2026-09-03 · rain day starts 07:00 MEZ · no live feed/);
});

test('?rain: a missing overview is an error with a retry, not a blank plate', async () => {
  const app = loadApp({ now: NRW_NOW, search: '?rain' });
  app.run(`getJson = async url => { const e = new Error('404 ' + url); e.status = 404; throw e; };`);
  await app.run(`(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); state.rain = null; await loadRain(); })()`);
  assert.match(app.run('state.rain.error'), /the rainfall overview isn't mirrored yet/);
  await app.run('render()');
  assert.match(app.run(`document.getElementById('screen').innerHTML`), /isn't mirrored yet/);
});

test('?rain: the mode has a key, a flag and a manual entry', () => {
  const app = loadApp({ now: NRW_NOW, search: '?rain' });
  assert.equal(app.run(`parseCommand('--rain').rain`), true);
  assert.match(app.run('helpText()'), /--rain\s+rainfall per NRW basin/);
  assert.match(app.run('helpText()'), /p the rain/, 'the key sheet and the manual read the same KEYMAP');
});

test('?rain: the p key and the app bar reach the same mode', async () => {
  const app = loadApp({ now: NRW_NOW, search: '?station=BONN' });
  app.run(nrwStub);
  app.fire('keydown', { key: 'p' });
  assert.equal(app.run('mode'), 'rain');
  assert.equal(app.run('rainQuery()'), '?rain');
  assert.equal(app.run(`document.getElementById('rain-btn').className`), 'on', 'the app bar marks where you are');
  assert.equal(app.run(`document.title`), 'PEGEL://RAIN · 30D');
  assert.match(app.run(`document.getElementById('crumbs').innerHTML`), /rainfall per basin/);
});

test('the rain grid gets its own width, and the wave chassis it borrows still fits a phone', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(page, /\.rain-wrap[^}]*--wave-min/s, 'the rain grid widens the chassis it shares with the wave');
  assert.match(page, /\.heat\.wave, \.heat\.rain \{[^}]*min-width: var\(--wave-min\)/s);
});

// ---------- what the WP2 review found, each with the test that was missing ----------

test('?rain: the spoken summary is about the rain, not about a WSV connection', async () => {
  const app = await rainApp();
  const say = app.run('screenSummary()');
  assert.match(say, /^Rainfall per NRW basin, 30 days to 2026-09-02: 3 basins/);
  assert.match(say, /no live feed/);
  assert.ok(!/PEGELONLINE/.test(say), 'the plate draws a LANUK mirror; the summary must not name the live WSV API');
  assert.match(say, /Wettest week: Sieg 19 mm/, 'and it names what the reader would look for');
  // it must not recurse into the view model that reads it
  assert.equal(app.run('rainViewModel().summary'), say);
  // …and the same sentence reaches the plate and the screen-reader label
  await app.run('render()');
  assert.ok(app.run(`document.getElementById('screen').innerHTML`).includes('Rainfall per NRW basin'));
});

test('?rain: the basin count in the foot is the number of rows drawn', async () => {
  const app = await rainApp();
  const html = app.run('renderRain(rainViewModel())');
  assert.ok(html.includes('<span>3 basins</span>'), `the fixture has three basins: ${html.slice(html.indexOf('pf-flow'), html.indexOf('pf-flow') + 90)}`);
  // one row, singular — a hardcoded count would say "16 basins" over one row
  const one = app.run(`(() => {
    state.rain = { data: { ...state.rain.data, basins: state.rain.data.basins.slice(0, 1) }, error: null };
    return renderRain(rainViewModel());
  })()`);
  assert.ok(one.includes('<span>1 basin</span>'), 'and it counts, and it agrees on the plural');
});

test('?rain: a row without its arrays is a stated failure, not a page that hangs', async () => {
  const app = await rainApp();
  const vm = app.run(`(() => {
    const bad = JSON.parse(JSON.stringify(state.rain.data));
    delete bad.basins[1].mm;             // one malformed row out of three
    state.rain = { data: bad, error: null };
    return rainViewModel();
  })()`);
  assert.equal(vm, null, 'the view model refuses the shape rather than throwing out of render()');
  // …and render() then shows the stated error instead of sitting on "loading…"
  await app.run('render()');
  const screen = app.run(`document.getElementById('screen').innerHTML`);
  assert.match(screen, /not shaped the way this page reads it/);
  assert.ok(!/Reading the mirror/.test(screen), 'not the loading state, which never ends');
});

test('PRECIPITATION: a gauge the collector never routed says so, not "too few rain gauges"', async () => {
  const app = await precipApp();
  // a WSV relay: it forwards rain downstream and receives none, so the manifest
  // has no entry for it at all — and no `why` either
  const html = app.run(`(() => {
    state.precip = null;
    loadPrecip('MENDEN_1', '2710080', undefined);
    return renderPrecip(precipViewModel());
  })()`);
  assert.match(html, /forwards rain downstream but is not a receiving node/);
  assert.ok(!/fewer than three rain gauges/.test(html), 'a routing claim the code never measured must not be printed');
  // and a fetch that failed is its own reason, not either of those
  const failed = app.run(`(() => {
    state.precip = { no: 'x', n: 5, reason: T.precipFetchFailed };
    return renderPrecip(precipViewModel());
  })()`);
  assert.match(failed, /did not load/);
});

test('PRECIPITATION: the window never reaches past the mirror’s own rain record', async () => {
  const app = await precipApp();
  // the fixture's rain window opens 2024-09-04; ALL must not draw January 2024
  const vm = app.run(`(() => { historyKey = 'all'; return precipViewModel(); })()`);
  // the window opens 2024-09-04; the oldest COLUMN may start up to step-1 days
  // earlier, because a column covers whole days — but it must not start in
  // January, which is where the oldest SHARD begins
  const from = app.run(`rainDayISO(precipViewModel().cols[0].from)`);
  assert.ok(from >= '2024-08-29' && from <= '2024-09-04', `the oldest column starts at the window, not at the shard: ${from}`);
  assert.equal(app.run(`rainDayISO(precipViewModel().windowFrom)`), '2024-09-04', 'and the model knows the window itself');
  // no column stands ENTIRELY for days the mirror does not hold: that is what
  // used to be drawn as `pr-nd`, blaming the rain gauges for the source window
  const outside = vm.cols.filter(c => c.seen === 0);
  assert.deepEqual(outside, [], 'no column is drawn for days no shard covers');
  app.run(`historyKey = '30d'`);
});

test('PRECIPITATION: a window wider than the record says so instead of drawing gaps', async () => {
  const app = await precipApp();
  const wide = app.run(`(() => { historyKey = '5y'; return precipViewModel(); })()`);
  assert.equal(wide.clamped, true, 'five years over a two-year mirror is clamped');
  const html = app.run(`(() => { historyKey = '5y'; return renderPrecip(precipViewModel()); })()`);
  assert.match(html, /the window is shorter than the chip asks: the mirror’s rain record starts 2024-09-04/,
    'and it names the WINDOW, not the oldest column, which may start a few days earlier');
  const narrow = app.run(`(() => { historyKey = '30d'; return precipViewModel(); })()`);
  assert.equal(narrow.clamped, false, 'and a window the mirror can fill is not');
});

test('PRECIPITATION: the level line is named as the midrange it is, and only when drawn', async () => {
  const app = await precipApp();
  // before the archive lands there is no line: no swatch for it, and no "break"
  // blaming the gauge for a fetch that has not finished
  const cold = app.run(`(() => { state.archive = []; historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  assert.match(cold, /own readings are still loading, so no level line is drawn yet/);
  assert.ok(!cold.includes('class="pr-level"'), 'and no swatch advertises a line that is nowhere in the drawing');
  assert.ok(!/break — the gauge reported nothing/.test(cold), 'an absent line has no breaks in it');

  await app.run('loadRepoArchive()');
  app.run(`state.archive = loadArchive('MENDEN_1')`);
  const html = app.run(`(() => { historyKey = '30d'; return renderPrecip(precipViewModel()); })()`);
  const precipSvg = svgAt(html, html.lastIndexOf('<svg', html.indexOf('class="chart precip"')));
  assert.match(precipSvg, /<polyline class="pr-level" points="[\d.,]+ /, 'with readings, the line is drawn');
  assert.ok(keyClasses(html).has('pr-level'), 'and its swatch is in the key');
  assert.match(html, /midrange over the same columns — \(min\+max\)\/2, the same series HISTORY draws/,
    'the line is the archive’s two points a day averaged, and the key says which figure that is');
  assert.ok(!/daily mean over the same columns/.test(html), 'never "the daily mean", which is a third figure the shard also carries');
  // and where the source published no minimum, the line is (mean+max)/2 — said, not hidden
  const seeded = app.run(`(() => {
    state.lowIsMeanUntil = Date.now();
    return renderPrecip(precipViewModel());
  })()`);
  assert.match(seeded, /the midrange is \(mean\+max\)\/2, so the line sits high there/);
  app.run('state.lowIsMeanUntil = null');
});

test('RESPONSE: a truncated artefact is a stated reason, not a page that hangs', async () => {
  const app = await precipApp();
  for (const bad of ['{}', '{"lags":[]}', '{"lags":[],"events":null}', '{"lags":"nope","events":{}}']) {
    const vm = app.run(`(() => { state.precip.response = ${bad}; return responseViewModel(); })()`);
    assert.equal(vm.empty, true, `${bad} must degrade, not throw`);
    assert.ok(vm.reason, 'and say why');
  }
  // a non-numeric rPeak does not reach toFixed()
  const html = app.run(`(() => {
    state.precip.response = { lags: [{ lag: 0, r: 0.5, n: 200 }], peakLag: 0, rPeak: 'nope', nPeak: 200,
      events: { thresholdMm: 10, n: 30, risePer10mm: 4 } };
    return renderResponse(responseViewModel());
  })()`);
  assert.ok(!/r = /.test(html), 'a string rPeak is not printed as a correlation');
  assert.match(html, /\+4 per 10 mm of rain around the gauge/, 'an artefact without a unit falls back to the bare one');
});

test('RESPONSE: the sentence names the fixed lag the rise was read at, or the peak lag for an older file', async () => {
  const app = await precipApp();
  const withLag = app.run(`(() => {
    state.precip.response = { ...state.precip.response, peakLag: 3, events: { thresholdMm: 10, n: 30, risePer10mm: 2.5, lagDays: 1 } };
    return renderResponse(responseViewModel());
  })()`);
  assert.match(withLag, /\+2\.5 cm per 10 mm of rain around the gauge, read 1 day after the rain \(30 events/);
  assert.ok(!/at lag 3 \(/.test(withLag), 'the rise is not attributed to the peak lag');
  const older = app.run(`(() => {
    state.precip.response = { ...state.precip.response, peakLag: 3, events: { thresholdMm: 10, n: 30, risePer10mm: 2.5 } };
    return renderResponse(responseViewModel());
  })()`);
  assert.match(older, /\+2\.5 cm per 10 mm of rain around the gauge, .*3 \(30 events/, 'a pre-2026-09-10 file keeps its own sentence');
});

test('RESPONSE: a falling catchment prints a minus, not "+-"', async () => {
  const app = await precipApp();
  const html = app.run(`(() => {
    state.precip.response = { ...state.precip.response, events: { thresholdMm: 10, n: 30, risePer10mm: -1.2 } };
    return renderResponse(responseViewModel());
  })()`);
  assert.match(html, /-1\.2 cm per 10 mm of rain around the gauge/);
  assert.ok(!html.includes('+-'), 'the sign is read off the number, not prepended');
});

test('RESPONSE: the collector’s own reason survives instead of one generic sentence', async () => {
  const app = await precipApp();
  const html = app.run(`(() => {
    state.precip.response = { lags: [{ lag: 1, r: 0.4, n: 200 }], peakLag: 1, rPeak: 0.4, nPeak: 200,
      events: { thresholdMm: 10, n: 3, risePer10mm: null },
      reason: 'too few pairs at the peak lag (64 < 120)' };
    return renderResponse(responseViewModel());
  })()`);
  assert.match(html, /too few pairs at the peak lag \(64 &lt; 120\)/,
    'the collector distinguishes two reasons; the plate must not flatten them into one');
});

test('?rain: a chip wider than the mirror says how much there is', async () => {
  const app = await rainApp();
  const html = app.run('renderRain(rainViewModel())');
  // the fixture holds 90 days, so no chip is over it
  assert.ok(!/the mirror holds/.test(html), 'a window the mirror can fill needs no caveat');
  const short = app.run(`(() => {
    const d = JSON.parse(JSON.stringify(state.rain.data));
    d.window.days = 40;
    for (const b of d.basins) { b.mm = b.mm.slice(0, 40); b.n = b.n.slice(0, 40); }
    state.rain = { data: d, error: null };
    rainDays = 90;
    return renderRain(rainViewModel());
  })()`);
  assert.match(short, /90 days — the mirror holds 40/, 'and one it cannot says so on the chip itself');
  app.run('rainDays = 30');
});

// ---------- ?river=…&view=net: the basin's gauge network ----------

// The real file, cut down to the two basins the display filter names. Cutting
// it in the repo rather than hand-writing a graph is the point: the shapes that
// break a drawing (a gauge with no down at all, a null km², a tributary whose
// distKm is measured to its OWN confluence) are all in here because they are in
// the source.
const NET_TOPO = readFileSync(new URL('fixtures/nrw/topology-erft-sieg.json', import.meta.url), 'utf8');

const netApp = (river = 'ERFT') => {
  const app = loadApp({ search: `?river=${river}&view=net` });
  app.run(`netData = { river: '${river}', topo: ${NET_TOPO} }`);
  return app;
};
const netRun = (river, expr) => netApp(river).run(expr);

test('net: the basin total is the basin, not the gauges on the river itself', () => {
  const erft = netRun('ERFT', 'netViewModel(netData)');
  assert.equal(erft.total, 14, 'the Erft BASIN carries 14 gauges');
  assert.equal(erft.basin, 'Erft');
  const sieg = netRun('SIEG', 'netViewModel(netData)');
  assert.equal(sieg.total, 27, 'and the Sieg basin 27');
  // the drawing can only carry the ones the file gives a downstream chain for
  assert.equal(erft.nodes.length + erft.unplaced.length, 14, 'every gauge is either drawn or listed as unplaced');
  assert.equal(sieg.nodes.length + sieg.unplaced.length, 27);
  assert.equal(erft.unplaced.length, 3, 'three Erft gauges have no down at all');
  assert.equal(sieg.unplaced.length, 2);
  // and the header must SAY both numbers, or the plate cannot name itself
  const html = netRun('ERFT', 'renderNet(netViewModel(netData))');
  assert.match(html, /14 gauges in the basin · 11 on the drawn network/,
    'the title block prints the basin total and the drawn total, separately');
});

test('net: x accumulates along the delivered chain, and a tributary hangs at the gauge below its mouth', () => {
  const vm = netRun('ERFT', 'netViewModel(netData)');
  const at = n => vm.nodes.find(x => x.name === n);
  // Bliesheim and Glesch are both on the Erft: their distKm is measured to the
  // SAME mouth, so it carries straight through
  assert.equal(at('Neubrueck').dist, 9.75, 'the mouth gauge keeps its own distKm');
  assert.equal(at('Glesch').dist, 33.91, 'a gauge on the same water keeps its own too');
  // Weilerswist sits on the Swistbach, 1.45 km above ITS mouth; the gauge below
  // it is Bliesheim on the Erft at 62.53 — so it lands 1.45 further out
  assert.equal(at('Bliesheim').dist, 62.53);
  assert.ok(Math.abs(at('Weilerswist').dist - 63.98) < 1e-9,
    'a tributary gauge is its own distKm PLUS where the gauge below it sits');
  // flow order: upstream first, the way the drawing reads left to right
  const dists = vm.nodes.map(n => n.dist);
  assert.deepEqual(dists, [...dists].sort((a, b) => b - a), 'the list is in flow order');
  assert.equal(vm.nodes[vm.nodes.length - 1].name, 'Neubrueck', 'and ends at the mouth');
  // x is a fraction with the mouth on the RIGHT, aligned with the pf-flow strip
  assert.ok(at('Neubrueck').x > at('Glesch').x, 'downstream is further right');
  assert.equal(at(vm.nodes[0].name).x, 0, 'the most upstream gauge sits on the left edge');
});

test('net: every edge is an elbow, and every elbow joins two gauges the file names', () => {
  const { vm, html } = netRun('SIEG', '(() => { const vm = netViewModel(netData); return { vm, html: renderNet(vm) }; })()');
  // an edge exists only where the file gave a `down` that is itself drawn
  for (const e of vm.edges) {
    assert.equal(e.from.down, e.to.id, 'the edge is the file\'s own down pointer');
    assert.ok(e.from.dist > e.to.dist || e.from.water !== e.to.water,
      `${e.from.name} must not sit downstream of the gauge it drains into`);
  }
  assert.equal(vm.edges.length, vm.nodes.length - 1, 'a tree of n drawn gauges has n-1 edges');
  // three points per polyline, and the middle one shares x with the end and y
  // with the start: that IS the elbow
  const draw = svgAt(html);
  const lines = [...draw.matchAll(/<polyline class="net-edge" points="([^"]+)"/g)].map(m => m[1]);
  assert.equal(lines.length, vm.edges.length, 'one polyline per edge, in the drawing itself');
  for (const pts of lines) {
    const [a, b, c] = pts.split(' ').map(p => p.split(',').map(Number));
    assert.equal(pts.split(' ').length, 3, 'an elbow has three points, not two');
    assert.equal(b[1], a[1], 'it runs along its own track first');
    assert.equal(b[0], c[0], 'then drops onto the track of the gauge below');
  }
});

test('net: the key names every mark the drawing draws, and draws every mark it names', () => {
  for (const river of ['ERFT', 'SIEG']) {
    const html = netRun(river, 'renderNet(netViewModel(netData))');
    assertNamed(svgAt(html), keyClasses(html), `${river} net`, true);
    // the size ladder is an ordinal claim: the key must spell the thresholds out
    assert.match(html, /500 km² and up/);
    assert.match(html, /100–499 km²/);
    assert.match(html, /under 100 km²/);
    assert.match(html, /flows into/, 'the edge is a mark and gets its own entry');
    // and the plate says whose picture this is and how old it is
    const vm = netRun(river, 'netViewModel(netData)');
    assert.match(vm.source, /LANUK NRW · topology 2026-09-10/, 'the foot names source and age');
  }
  // the unknown-area mark is an INVENTORY entry, not a vocabulary one: the Sieg
  // has two gauges without km², the Erft none, and the key must differ
  const sieg = netRun('SIEG', 'renderNet(netViewModel(netData))');
  const erft = netRun('ERFT', 'renderNet(netViewModel(netData))');
  assert.match(sieg, /catchment area not in the file/, 'the Sieg draws hollow nodes and names them');
  assert.ok(!/catchment area not in the file/.test(erft), 'the Erft draws none and must not promise one');
  assert.match(svgAt(sieg), /class="net-dot no-area"/, 'and the hollow mark really is on the drawing');
});

test('net: a hostile gauge name never leaves the escaper', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const html = app.run(`(() => {
    const topo = ${NET_TOPO};
    topo.gauges['2747900000200'].name = '<img src=x onerror=alert(1)>"';
    topo.gauges['2747390000100'].water = '" onmouseover="alert(2)';
    netData = { river: 'ERFT', topo };
    return renderNet(netViewModel(netData));
  })()`);
  // esc() does not touch `=`, so "onerror=alert" survives as TEXT — the claim
  // is about executable position, and the anchor for that is the tag opener and
  // the attribute quote, not the handler's name
  assert.ok(!html.includes('<img'), 'the name never opens a tag');
  assert.ok(!html.includes('onmouseover="'), 'and the watercourse never closes an attribute to start one');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, 'it is printed, escaped, as itself');
  // both the list row and the drawing's own <title> carry it, both escaped
  assert.equal([...html.matchAll(/&lt;img src=x/g)].length, 2, 'row and tooltip, once each');
  assert.match(html, /&quot; onmouseover=&quot;alert\(2\)/, 'the attribute payload is inert');
});

test('net: view=net and cmd:net are the same door', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  assert.equal(app.run('viewMode'), 'net', 'the URL boots straight into the view');
  assert.equal(app.run(`navHref('cmd:net')`), '?river=ERFT&view=net', 'and the chip points back at that URL');
  app.run(`setView('live')`);
  assert.equal(app.run('viewMode'), 'live');
  app.run(`runGridCmd('net')`);
  assert.equal(app.run('viewMode'), 'net', 'the dispatcher takes the chip back');
  assert.match(app.run('location.search'), /view=net/, 'and the address bar followed');

  // net is river-only, exactly like wave
  const station = loadApp({ search: '?station=BONN&view=net' });
  assert.equal(station.run('viewMode'), 'live', 'a station URL asking for net is normalized away');
  station.run(`runGridCmd('net')`);
  assert.equal(station.run('viewMode'), 'live', 'and the chip bounces off station mode');
});

test('net: the chip is offered on a mirrored river and withheld where no topology exists', () => {
  const app = loadApp({ search: '?river=ERFT' });
  const mirrored = app.run(`riverTabs('live', true)`);
  assert.match(mirrored, /data-nav="cmd:net"/, 'a mirrored (LANUK) water offers the net chip');
  const live = app.run(`riverTabs('live', false)`);
  assert.ok(!/cmd:net/.test(live), 'a WSV water has no topology file and is offered nothing');
  assert.match(live, /data-nav="cmd:wave"/, 'the other two chips are untouched');
});

test('net: the list is the view on a phone — every gauge tappable, unplaced ones marked', () => {
  const html = netRun('ERFT', 'renderNet(netViewModel(netData))');
  const list = html.slice(html.indexOf('<ol class="pf-list net-list">'), html.indexOf('</ol>'));
  assert.equal([...list.matchAll(/<li/g)].length, 14, 'all 14 basin gauges are rows, drawn or not');
  assert.equal([...list.matchAll(/data-nav="lanuk-/g)].length, 14, 'and every one is a link to its own station');
  assert.match(list, /<li class="off"><a[^>]*><span class="name">Bliesheim_2/,
    'a gauge the file cannot place is still a row, marked as off the drawing');
  assert.match(list, /data-nav="lanuk-2747900000200"/, 'the mirror id is the target, never the display name');
});

// ---------- net, round two: the holes a fresh reviewer walked through ----------

test('net: a mirrored water with no basin of its own is a PLATE, not a crash', () => {
  // 150 of the mirror's 165 waters are a tributary inside somebody else's
  // basin. The empty view model used to carry no `summary`, so renderNet threw
  // out of render() and froze the plate for the rest of the session.
  const app = loadApp({ search: '?river=LENNE&view=net' });
  const vm = app.run(`(() => { netData = { river: 'LENNE', topo: ${NET_TOPO} }; return netViewModel(netData); })()`);
  assert.equal(vm.empty, true, 'the Lenne is in no basin of this fixture');
  assert.equal(typeof vm.summary, 'string', 'an empty view model still carries a summary');
  assert.match(vm.source, /topology 2026-09-10/, 'and still names source and age');
  const html = app.run('renderNet(netViewModel(netData))');
  assert.match(html, /LENNE · NETWORK/, 'it is still a titled plate');
  assert.match(html, /carry no network of their own/, 'that says why there is nothing to draw');
  assert.ok(!html.includes('svg class="chart net"'), 'and draws nothing');

  // and the whole way through the real render(), which is where it threw
  const live = loadApp({ search: '?river=LENNE&view=net' });
  const out = live.run(`(() => {
    state.river = 'LENNE';
    state.riverStations = [{ name: 'X', km: 1, elev: null, value: 10, kind: 'normal' }];
    state.feed = { live: false };
    netData = { river: 'LENNE', topo: ${NET_TOPO} };
    try { render(); return { ok: true, html: document.getElementById('screen').innerHTML }; }
    catch (e) { return { ok: false, err: String(e) }; }
  })()`);
  assert.equal(out.ok, true, `render() must not throw: ${out.err || ''}`);
  assert.match(out.html, /NETWORK/, 'and it really painted the empty plate');
});

test('net: switching river drops the old basin instead of showing it under the new name', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const after = app.run(`(() => {
    netData = { river: 'ERFT', topo: ${NET_TOPO} };
    switchRiver('SIEG');
    return { river: state.river, net: netData };
  })()`);
  assert.equal(after.river, 'SIEG', 'the reader asked for the Sieg');
  assert.equal(after.net, null, 'so the Erft topology must not survive the switch');
});

test('net: the size ladder cannot drift away from the labels the key prints', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const steps = app.run('NET_DOT_STEPS.map((s, i) => ({ min: s.min, r: s.r, label: netStepLabel(i) }))');
  // radius must fall as the catchment falls — an ordinal claim, checked as one
  for (let i = 1; i < steps.length; i++) {
    assert.ok(steps[i].r < steps[i - 1].r, `step ${i} must be smaller than step ${i - 1}`);
    assert.ok(steps[i].min < steps[i - 1].min, `and cover a smaller catchment`);
  }
  // every label must contain its OWN threshold, so a moved threshold moves the
  // words with it instead of leaving the key stating a number that is not true
  for (const s of steps) assert.ok(s.label.includes(String(s.min === 0 ? steps[steps.length - 2].min : s.min)),
    `"${s.label}" must name its own threshold ${s.min}`);
  // and the drawing must really use the radius the ladder names
  const drawn = app.run(`(() => {
    netData = { river: 'ERFT', topo: ${NET_TOPO} };
    const vm = netViewModel(netData);
    return vm.nodes.map(n => ({ km2: n.km2, r: n.step.r }));
  })()`);
  for (const n of drawn) {
    const want = steps.find(s => (n.km2 == null ? 0 : n.km2) >= s.min);
    assert.equal(n.r, want.r, `a ${n.km2} km² gauge must be drawn at ${want.r}`);
  }
});

test('net: the unknown-area node is drawn at the size its own legend promises', () => {
  const app = loadApp({ search: '?river=SIEG&view=net' });
  const html = app.run(`(() => { netData = { river: 'SIEG', topo: ${NET_TOPO} }; return renderNet(netViewModel(netData)); })()`);
  const small = app.run('netSmallestR()');
  const draw = svgAt(html);
  const radii = [...draw.matchAll(/<circle class="net-dot no-area"[^>]*r="([\d.]+)"/g)].map(m => +m[1]);
  assert.ok(radii.length > 0, 'the Sieg really has gauges without a catchment area');
  // the key says "drawn at the smallest size" — so it must BE the smallest
  assert.deepEqual([...new Set(radii)], [small], `the hollow nodes must all be r=${small}`);
  assert.match(html, /drawn at the smallest size/, 'and the key is what makes that a promise');
  const biggest = app.run('NET_DOT_STEPS[0].r');
  assert.ok(small < biggest, 'sanity: the smallest step really is smaller than the largest');
});

test('net: loadNet ends in scheduleRender, or the view never appears', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const r = app.run(`(async () => {
    let renders = 0;
    const realSchedule = scheduleRender;
    scheduleRender = () => { renders++; };
    getJson = async () => (${NET_TOPO});
    state.river = 'ERFT';
    netData = null;
    await loadNet();
    scheduleRender = realSchedule;
    return { renders, basins: netData && netData.topo ? Object.keys(netData.topo.basins).length : 0 };
  })()`);
  return r.then(v => {
    assert.equal(v.basins, 2, 'the loader really parsed the topology');
    assert.ok(v.renders > 0, 'and asked for a repaint — without this the plate never appears');
  });
});

test('net: loadNet discards a topology the reader has already navigated away from', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const r = app.run(`(async () => {
    getJson = async () => { state.river = 'SIEG'; return (${NET_TOPO}); };
    state.river = 'ERFT';
    netData = null;
    await loadNet();
    return netData && netData.river;
  })()`);
  return r.then(v => {
    // not merely "not installed": the loading marker must go too, or the river
    // we switched TO inherits a spinner and render() never retries
    assert.equal(v, null, 'the discarded load leaves no state behind at all');
  });
});

test('net: a cycle in the delivered chain is unplaced, never an infinite walk', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const out = app.run(`(() => {
    const gauges = {
      A: { id: 'A', name: 'A', water: 'W', distKm: 10, km2: 5, down: 'B' },
      B: { id: 'B', name: 'B', water: 'W', distKm: 5, km2: 5, down: 'A' },
      C: { id: 'C', name: 'C', water: 'W', distKm: 2, km2: 5, down: null, downSrc: 'mouth' },
    };
    const d = netDistances(['A', 'B', 'C'], gauges);
    return { a: d.get('A'), b: d.get('B'), c: d.get('C') };
  })()`);
  assert.equal(out.a, null, 'a gauge in a cycle reaches no mouth');
  assert.equal(out.b, null);
  assert.equal(out.c, 2, 'and the gauge that does is unaffected');
});

test('net: the km column marks which numbers the file delivered and which it summed', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const { vm, html } = app.run(`(() => {
    netData = { river: 'ERFT', topo: ${NET_TOPO} };
    const vm = netViewModel(netData);
    return { vm, html: renderNet(vm) };
  })()`);
  const at = n => vm.nodes.find(x => x.name === n);
  // Glesch is on the Erft the whole way down: its distKm IS the answer
  assert.equal(at('Glesch').exact, true, 'a main-stem gauge keeps a delivered river km');
  // Weilerswist is on the Swistbach: 1.45 to its own mouth + 62.53 for Bliesheim
  assert.equal(at('Weilerswist').exact, false, 'a tributary gauge is a sum across a confluence');
  const list = html.slice(html.indexOf('<ol class="pf-list net-list">'), html.indexOf('</ol>'));
  assert.match(list, /Glesch<\/span><span class="elev">Erft<\/span><span class="km">km 33\.9</,
    'the delivered one prints bare');
  assert.match(list, /Weilerswist<\/span><span class="elev">Swistbach<\/span><span class="km">≈ km 64\.0</,
    'the summed one prints with a ≈');
  assert.match(html, /prints with a ≈/, 'and the key says which is which');
  // the claim that used to sit in the key was false and must not come back
  assert.ok(!html.includes('derives nothing'), 'the plate must not claim it derives nothing');
});

test('net: a WSV river never draws the mirror’s basin under its own name', () => {
  const app = loadApp({ search: '?river=RHEIN&view=net' });
  const out = app.run(`(() => {
    state.river = 'RHEIN';
    state.riverStations = [
      { name: 'BASEL', km: 164, elev: 245, value: 489, kind: 'normal' },
      { name: 'BONN', km: 654, elev: 44, value: 122, kind: 'normal' },
    ];
    state.feed = { live: true };  // PEGELONLINE: not a mirrored water
    netData = { river: 'RHEIN', topo: ${NET_TOPO} };
    render();
    return { view: viewMode, html: document.getElementById('screen').innerHTML };
  })()`);
  assert.equal(out.view, 'live', 'net is normalized away on a WSV water');
  assert.ok(!out.html.includes('chart net'), 'and no network is drawn');
  assert.ok(!out.html.includes('cmd:net'), 'nor is the chip offered');
});

// ---------- the seam: stage 10's alert mark on stage 11's network ----------

// The same fixture with loadNet's SECOND pass attached: id -> the mirror's
// newest daily value and the operator's own ladder. Written out here rather
// than fetched, so the tests below are about the drawing and not about the
// loader — `net: loadNet gives the drawing real readings` covers that seam.
const NET_LADDER = [250, 410, 440];
const NET_READINGS = {
  '2747900000200': { value: 500, stages: NET_LADDER },  // Neubrueck, past the top rung
  '2747390000100': { value: 300, stages: NET_LADDER },  // Glesch, the first rung reached
  '2743000000100': { value: 100, stages: NET_LADDER },  // Bliesheim, none of them
  '2741500000100': { value: 200, stages: null },        // Arloff: a reading, no ladder
  '2742510000100': { value: null, stages: NET_LADDER }, // Morenhoven: a ladder, no reading
};
const netReadApp = (river, readings, readingsAt) => {
  const app = loadApp({ search: `?river=${river}&view=net` });
  app.run(`netData = { river: '${river}', topo: ${NET_TOPO}, readings: ${JSON.stringify(readings)}` +
    (readingsAt ? `, readingsAt: '${readingsAt}'` : '') + ' }');
  return app;
};

test('net: a stage mark lands on exactly the gauges with a reading AND a ladder', () => {
  const app = netReadApp('ERFT', NET_READINGS);
  const vm = app.run('netViewModel(netData)');
  const at = n => vm.nodes.find(x => x.name === n);
  assert.equal(at('Neubrueck').stage, 3, 'the highest published rung is reached');
  assert.equal(at('Glesch').stage, 1);
  assert.equal(at('Bliesheim').stage, 0, 'a reading below every rung IS a reading: MS0');
  assert.equal(at('Arloff').stage, null, 'a reading without a ladder cannot claim MS0');
  assert.equal(at('Morenhoven').stage, null, 'and a ladder without a reading cannot either');
  assert.equal(vm.hasStages, true);
  const draw = svgAt(app.run('renderNet(netViewModel(netData))'));
  assert.equal([...draw.matchAll(/<g class="ms-dot k-ms\d"/g)].length, 3,
    'three discs on the drawing — one per gauge that can really say a stage');
  assert.equal([...draw.matchAll(/<circle class="net-dot/g)].length, vm.nodes.length - 3,
    'and every other node keeps the plain circle');
  assert.equal([...draw.matchAll(/<rect class="hit"/g)].length, vm.nodes.length,
    'the swap costs no node its touch target');
});

test('net: a stage disc is drawn at its node, not at msMark’s default origin', () => {
  const app = netReadApp('ERFT', NET_READINGS);
  const vm = app.run('netViewModel(netData)');
  const draw = svgAt(app.run('renderNet(netViewModel(netData))'));
  // where renderNetChart really puts that node — derived, never typed twice
  const mouth = vm.nodes.find(n => n.name === 'Neubrueck');
  const wantX = Number((10 + mouth.x * (320 - 10 - 10)).toFixed(1));
  // msMark reads cx/cy/r; fed x/y it silently falls back to (6, 6) and r 5, and
  // every disc on the drawing would pile up in the top-left corner
  const m = draw.match(/<g class="ms-dot k-ms3"><circle class="ms-bg" cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/);
  assert.ok(m, 'the MS3 disc is on the drawing at all');
  assert.equal(Number(m[1]), wantX, 'the disc sits where the chart puts its node, not at x = 6');
  assert.ok(wantX > 200, 'and that node really is far from msMark’s default origin');
  assert.equal(Number(m[3]), 4.2, 'and at the radius its catchment area earns, not msMark’s default 5');
  // the ring, the ground and the sector all share that centre, or the mark is
  // three marks at two places
  const centres = [...draw.matchAll(/class="ms-(?:bg|ring)" cx="([\d.]+)" cy="([\d.]+)"/g)]
    .map(x => `${x[1]},${x[2]}`);
  assert.equal(new Set(centres).size, 3, 'three discs, each drawn at one centre of its own');
});

test('net: with stages the key names all four rungs and the plate carries the hatch defs', () => {
  const staged = netReadApp('ERFT', NET_READINGS).run('renderNet(netViewModel(netData))');
  for (const n of [0, 1, 2, 3]) {
    assert.match(staged, new RegExp(`MS${n} — `), `the key names MS${n}, drawn today or not`);
  }
  assert.match(staged, /id="ms-cross"/, 'the hatch ramp’s defs are on the plate');
  assert.equal([...staged.matchAll(/class="defs-only"/g)].length, 1, 'emitted once, not per mark');
  assert.match(staged, /counts the operator’s alert thresholds/, 'and a note says what the mark counts');
  assertNamed(svgAt(staged), keyClasses(staged), 'ERFT net with stages');
  // without readings none of it may appear — a plate that promises a stage
  // vocabulary it cannot draw is a plate lying about its own marks
  const plain = netRun('ERFT', 'renderNet(netViewModel(netData))');
  assert.ok(!/MS0 — /.test(plain), 'no readings, no stage vocabulary');
  assert.ok(!/ms-dot/.test(plain), 'no disc anywhere on the plate');
  assert.ok(!/defs-only/.test(plain), 'and no hatch defs to resolve');
});

test('net: an unknown catchment area survives the swap to a disc, as a dashed halo', () => {
  // Betzdorf and Heimborn are the two Sieg gauges the file gives no km²; only
  // one of them gets a reading here, so BOTH carriers are on the same plate
  const app = netReadApp('SIEG', { 27200500: { value: 300, stages: NET_LADDER } });
  const vm = app.run('netViewModel(netData)');
  assert.equal(vm.anyNoAreaStaged, true, 'Betzdorf: no area, and now a stage');
  assert.equal(vm.anyNoAreaPlain, true, 'Heimborn: no area and no stage');
  const html = app.run('renderNet(netViewModel(netData))');
  const draw = svgAt(html);
  assert.match(draw, /<circle class="net-halo" cx="[\d.]+" cy="[\d.]+" r="3\.6"\/><g class="ms-dot/,
    'the halo is concentric with the disc it rings, one radius further out');
  assert.equal([...draw.matchAll(/class="net-halo"/g)].length, 1, 'and only on the node that has one');
  assert.match(draw, /class="net-dot no-area"/, 'the gauge without a stage keeps the hollow dot');
  // two carriers of one fact, and they look different — so the key names both
  assert.match(html, /the dashed ring around the disc/);
  assert.match(html, /catchment area not in the file — drawn at the smallest size/);
  assertNamed(draw, keyClasses(html), 'SIEG net with a staged arealess node');
});

test('net: once every node is a disc, the size ladder’s own swatches become discs too', () => {
  // The key must show the form the plate REALLY draws. While one node is still
  // plain the ladder is drawn as plain circles; the day the mirror answers for
  // every gauge, a ladder of plain circles would be the key promising a mark
  // that is nowhere on the drawing — the direction of assertNamed that caught a
  // band left in a key after it fell out of the chart.
  const all = {};
  for (const id of ['2741490000200', '2741500000100', '2741870000100', '2742510000100',
    '2742990000200', '2743000000100', '2744910000100', '2746310000100', '2746790000100',
    '2747390000100', '2747900000200']) all[id] = { value: 300, stages: NET_LADDER };
  const app = netReadApp('ERFT', all);
  const vm = app.run('netViewModel(netData)');
  assert.equal(vm.anyPlain, false, 'every placed gauge can say a stage');
  assert.equal(vm.nodes.every(n => n.stage === 1), true);
  const html = app.run('renderNet(netViewModel(netData))');
  const draw = svgAt(html);
  assert.equal([...draw.matchAll(/<circle class="net-dot/g)].length, 0, 'no plain node is drawn…');
  assert.ok(!/net-dot/.test(html), '…so the key must not name one either');
  // and the ladder still says the sizes it is there to say
  assert.match(html, /500 km² and up/);
  assert.match(html, /under 100 km²/);
  assertNamed(draw, keyClasses(html), 'ERFT net, every node staged');
});

test('net: the second pass stops when the reader leaves the view, and leaves no half-filled plate', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const r = app.run(`(async () => {
    getJson = async url => {
      if (url === 'nrw/topology.json') return (${NET_TOPO});
      if (url === 'archive/manifest.json') return { stations: {} };
      viewMode = 'live';  // the reader taps the profile chip mid-fetch
      return { name: 'g', water: 'Erft', unit: 'cm', info: [250, 410, 440] };
    };
    state.river = 'ERFT';
    netData = null;
    await loadNet();
    return netData;
  })()`);
  return r.then(v => {
    // NOT merely "no readings installed": a topology-only netData is exactly the
    // shape loadNet's own early return reads as a finished load, so leaving it
    // would keep the plate on plain nodes for the rest of the session
    assert.equal(v, null, 'the abandoned pass leaves nothing behind at all');
  });
});

test('net: the foot names the readings’ own age only when it differs from the topology’s', () => {
  const same = netReadApp('ERFT', NET_READINGS, '2026-09-10').run('netViewModel(netData)');
  const later = netReadApp('ERFT', NET_READINGS, '2026-09-11').run('netViewModel(netData)');
  assert.match(same.source, /topology 2026-09-10 · no live feed$/, 'one clock, named once');
  assert.match(later.source, /topology 2026-09-10 · readings 2026-09-11 · no live feed$/,
    'two clocks in one plate, both named');
});

test('net: loadNet gives the drawing real readings, and one broken gauge costs only its own stage', () => {
  const app = loadApp({ search: '?river=ERFT&view=net' });
  const r = app.run(`(async () => {
    const fetched = [];
    getJson = async url => {
      fetched.push(url);
      if (url === 'nrw/topology.json') return (${NET_TOPO});
      if (url === 'archive/manifest.json') return { stations: {} };
      const meta = url.match(/^nrw\\/gauges\\/(\\d+)\\/meta\\.json$/);
      if (meta) {
        if (meta[1] === '2747390000100') throw new Error('meta 500');
        return { name: 'g', water: 'Erft', unit: 'cm', info: [250, 410, 440] };
      }
      const shard = url.match(/^nrw\\/gauges\\/(\\d+)\\/\\d+\\.json$/);
      if (shard) return { max: [shard[1] === '2747900000200' ? 500 : 300] };
      throw new Error('unexpected ' + url);
    };
    state.river = 'ERFT';
    netData = null;
    // the MIRROR's own run stamp — the readings' age, and a different clock
    // from the topology file's 2026-09-10
    lanukManifestInfo = { generated: '2026-09-11' };
    await loadNet();
    const vm = netViewModel(netData);
    return {
      stages: Object.fromEntries(vm.nodes.map(n => [n.name, n.stage])),
      metaCalls: fetched.filter(u => /meta\\.json$/.test(u)).length,
      hasStages: vm.hasStages,
      readingsAt: netData.readingsAt,
      source: vm.source,
      summary: vm.summary,
      read: Object.keys(netData.readings).length,
    };
  })()`);
  return r.then(v => {
    assert.equal(v.hasStages, true, 'the second pass really reached the drawing');
    assert.equal(v.stages.Neubrueck, 3, '500 cm stands above the top rung');
    assert.equal(v.stages.Bliesheim, 1, '300 cm has reached the first');
    assert.equal(v.stages.Glesch, null, 'the gauge whose meta threw keeps the plain node');
    assert.equal(v.metaCalls, 14, 'one meta per gauge in the BASIN — 14, not the 11 drawn');
    assert.equal(v.read, 13, 'thirteen gauges answered; the one whose meta threw is simply absent');
    // the readings' age is the MIRROR's run stamp, not the topology file's and
    // not the source's export stamp — and the foot has to print that one
    assert.equal(v.readingsAt, '2026-09-11');
    assert.match(v.source, /topology 2026-09-10 · readings 2026-09-11 · no live feed$/,
      'two clocks stand behind this plate and the foot names both');
    // the spoken headline names the drawing's loudest fact, as the profile does
    // …over the DRAWN nodes, not over the readings map: 13 gauges answered, but
    // three of them are unplaced and are not on the drawing this sentence names
    assert.match(v.summary, /10 of 10 gauges with an alert ladder stand at an alert stage, the highest MS3\./);
  });
});
