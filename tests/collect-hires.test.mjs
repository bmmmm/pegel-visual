import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STATIONS, STEP_MS, byMonth, collectStation, foldLegacy, gapCount, main, merge, normalize, readAllPoints, writeShards,
} from '../scripts/forecast/collect-hires.mjs';

const KOELN = 'a6ee8177-107b-47dd-bcfd-30960ccc6e9c';
const T0 = Date.parse('2026-10-01T00:00:00Z'); // negative k = September, k >= 0 = October
const stamp = k => new Date(T0 + k * STEP_MS).toISOString();
const batch = (from, n) => Array.from({ length: n }, (_, i) => ({ timestamp: stamp(from + i), value: 300 + from + i }));

test('normalize: drops sentinels and bad stamps, sorts, last reading per stamp wins', () => {
  const pts = normalize([
    { timestamp: '2026-09-01T10:15:00+02:00', value: 250 },
    { timestamp: '2026-09-01T10:00:00+02:00', value: 249 },
    { timestamp: '2026-09-01T10:00:00+02:00', value: 251 }, // revision of the same stamp
    { timestamp: '2026-09-01T10:30:00+02:00', value: 99999 }, // sentinel
    { timestamp: 'not a date', value: 200 },
    { timestamp: '2026-09-01T10:45:00+02:00', value: null },
  ]);
  assert.deepEqual(pts, [
    ['2026-09-01T08:00:00.000Z', 251],
    ['2026-09-01T08:15:00.000Z', 250],
  ]);
});

test('normalize: negative NAP values are readings, not sentinels', () => {
  assert.deepEqual(normalize([{ timestamp: '2026-09-01T00:00:00Z', value: -300 }]), [['2026-09-01T00:00:00.000Z', -300]]);
});

test('merge: idempotent union by timestamp, fresh wins, chronological', () => {
  const a = [['2026-09-01T00:00:00.000Z', 1], ['2026-09-01T00:15:00.000Z', 2]];
  const b = [['2026-09-01T00:15:00.000Z', 3], ['2026-08-31T23:45:00.000Z', 0]];
  const m = merge(a, b);
  assert.deepEqual(m, [['2026-08-31T23:45:00.000Z', 0], ['2026-09-01T00:00:00.000Z', 1], ['2026-09-01T00:15:00.000Z', 3]]);
  assert.deepEqual(merge(m, b), m, 'a second merge changes nothing');
});

test('byMonth shards by the UTC month of the stamp', () => {
  const months = byMonth([['2026-09-30T23:45:00.000Z', 1], ['2026-10-01T00:00:00.000Z', 2], ['2026-10-01T00:15:00.000Z', 3]]);
  assert.deepEqual([...months.keys()], ['2026-09', '2026-10']);
  assert.equal(months.get('2026-10').length, 2);
});

test('gapCount counts holes wider than one 15-minute step', () => {
  const pts = [0, 1, 2, 4, 5, 9].map(k => [stamp(k), k]);
  assert.equal(gapCount(pts), 2);
  assert.equal(gapCount([]), 0);
});

test('writeShards: a month boundary splits into two files, an untouched shard is not rewritten', () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  const pts = normalize(batch(-4, 8)); // 4 steps in September, 4 in October
  assert.equal(writeShards(out, KOELN, 'KÖLN', pts, new Date('2026-10-01T02:00:00Z')), 8);
  const names = readdirSync(join(out, KOELN)).sort();
  assert.deepEqual(names, ['2026-09.json', '2026-10.json']);
  const sep = JSON.parse(readFileSync(join(out, KOELN, '2026-09.json'), 'utf8'));
  assert.equal(sep.points.length, 4);
  assert.equal(sep.month, '2026-09');
  const before = readFileSync(join(out, KOELN, '2026-09.json'), 'utf8');
  // a second run with the same September points and two new October ones
  assert.equal(writeShards(out, KOELN, 'KÖLN', normalize(batch(-4, 10)), new Date('2026-10-08T02:00:00Z')), 2);
  assert.equal(readFileSync(join(out, KOELN, '2026-09.json'), 'utf8'), before, 'September shard untouched byte for byte');
  assert.equal(readAllPoints(join(out, KOELN)).length, 10);
});

test('writeShards: a revised reading on a known stamp does rewrite its shard', () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  writeShards(out, KOELN, 'KÖLN', [[stamp(0), 300]], new Date());
  assert.equal(writeShards(out, KOELN, 'KÖLN', [[stamp(0), 301]], new Date()), 0);
  assert.equal(readAllPoints(join(out, KOELN))[0][1], 301);
});

test('foldLegacy: the first runs single file is folded into shards once and removed', () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  writeFileSync(join(out, `${KOELN}.json`), JSON.stringify({ name: 'KÖLN', updated: '2026-09-02T00:00:00Z', points: normalize(batch(-2, 4)) }));
  assert.equal(foldLegacy(out, KOELN), 4);
  assert.equal(existsSync(join(out, `${KOELN}.json`)), false);
  assert.equal(readAllPoints(join(out, KOELN)).length, 4);
  assert.equal(foldLegacy(out, KOELN), 0, 'nothing left to fold');
});

test('collectStation: writes shards, merges across runs, records each run (no network)', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  const calls = [];
  const fetchImpl = async url => { calls.push(url); return { ok: true, json: async () => batch(calls.length === 1 ? 0 : 5, 10) }; };
  const r1 = await collectStation(KOELN, { out, fetchImpl, now: new Date('2026-09-29T12:00:00Z') });
  assert.equal(r1.fetched, 10);
  assert.equal(r1.added, 10);
  const r2 = await collectStation(KOELN, { out, fetchImpl, now: new Date('2026-10-06T12:00:00Z') });
  assert.equal(r2.added, 5, 'overlap is merged, not duplicated');
  assert.equal(r2.total, 15);
  const runs = JSON.parse(readFileSync(join(out, KOELN, 'runs.json'), 'utf8'));
  assert.equal(runs.name, 'KÖLN');
  assert.equal(runs.runs.length, 2);
  assert.match(calls[0], /\/stations\/a6ee8177-107b-47dd-bcfd-30960ccc6e9c\/W\/measurements\.json\?start=P35D$/);
});

test('collectStation: an HTTP error throws and leaves no file', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  await assert.rejects(collectStation(KOELN, { out, fetchImpl: async () => ({ ok: false, status: 503 }) }), /HTTP 503/);
  assert.equal(existsSync(join(out, KOELN)), false);
});

test('the collected set is addressed by UUID and names the Rhine KOBLENZ, not the Mosel one', () => {
  assert.equal(STATIONS['4c7d796a-39f2-4f26-97a9-3aad01713e29'], 'KOBLENZ');
  assert.equal(Object.keys(STATIONS).length, 8);
  for (const uuid of Object.keys(STATIONS)) assert.match(uuid, /^[0-9a-f-]{36}$/);
});

// The summary line is what the wrapper puts on the wall. On 2026-09-05 a run
// into a dead network read `0 stations · 0 points on disk · 8 failed` while
// 67 310 points sat untouched on disk — the count came from the fetch, not the
// disk, so a failed fetch looked like data loss.
const capture = () => {
  const lines = [], errs = [];
  return { log: { log: s => lines.push(s), error: s => errs.push(s) }, lines, errs };
};

test('main: a run that fails every fetch still reports the points already on disk', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  writeShards(out, KOELN, 'KÖLN', normalize(batch(0, 10)), new Date('2026-10-01T03:00:00Z'));
  const { log, lines, errs } = capture();
  const fetchImpl = async () => { throw new Error('fetch failed'); };
  const code = await main(['--out', out, '--stations', KOELN], { fetchImpl, log });
  assert.equal(code, 1);
  assert.deepEqual(errs, ['KÖLN: fetch failed']);
  assert.equal(lines.at(-1), 'done · 0 stations · 10 points on disk (unchanged) · 1 failed');
  assert.equal(readAllPoints(join(out, KOELN)).length, 10, 'and the disk really is untouched');
});

test('main: a run that succeeds counts the disk too, without calling it unchanged', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hires-'));
  writeShards(out, KOELN, 'KÖLN', normalize(batch(0, 10)), new Date('2026-10-01T03:00:00Z'));
  const { log, lines, errs } = capture();
  const fetchImpl = async () => ({ ok: true, json: async () => batch(5, 10) });
  const code = await main(['--out', out, '--stations', KOELN], { fetchImpl, log });
  assert.equal(code, 0);
  assert.deepEqual(errs, []);
  assert.equal(lines.at(-1), 'done · 1 stations · 15 points on disk · 0 failed');
});

// A temp HOME for the wrapper. Its ~/.local/bin comes first on the wrapper's own
// PATH, so the `uname` in it decides which machine the wrapper believes it is on
// (it refuses on a Mac, and this suite runs on one too).
const wrapperHome = (os = 'Linux') => {
  const home = mkdtempSync(join(tmpdir(), 'hires-home-'));
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(join(home, '.local/bin/uname'), `#!/bin/sh\necho ${os}\n`, { mode: 0o755 });
  return home;
};

// The wrapper waits for the network before it lets node run. The rig: an
// unreachable probe host, a one-second budget, HOME moved so the wrapper's own
// PATH prefix (~/.local/bin) finds nothing, and a wallii shim in front that
// records a call: wallii is retired (2026-10-28), so the shim must stay unused.
test('wrapper: a dead network is waited for and reported as a skip, before node ever runs', () => {
  const shim = mkdtempSync(join(tmpdir(), 'hires-shim-'));
  const wall = join(shim, 'wall.log');
  writeFileSync(join(shim, 'wallii'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(wall)}\n`, { mode: 0o755 });
  const script = fileURLToPath(new URL('../scripts/forecast/collect-hires.sh', import.meta.url));
  const r = spawnSync('bash', [script], {
    encoding: 'utf8', timeout: 60000,
    env: { ...process.env, HOME: wrapperHome(), PATH: `${shim}:${process.env.PATH}`,
      NET_PROBE_URL: 'https://nonexistent.invalid/', NET_WAIT_MAX: '1', NET_WAIT_STEP: '1' },
  });
  assert.equal(r.status, 1, `exit 1, got ${r.status}; stderr: ${r.stderr}`);
  assert.match(r.stdout, /waiting for the network: curl/, 'the wait is logged, with curl’s own reason');
  assert.doesNotMatch(r.stdout, /collect-hires start/, 'node never ran');
  assert.match(r.stderr, /network unreachable for 1s, giving up/);
  assert.match(r.stderr, /collect-hires\.sh: failed: .*network unreachable for 1s, nothing on disk touched/);
  assert.ok(!existsSync(wall), 'wallii is never called');
});

// The wrapper's mirror half. The rig: the wrapper copied into a temp root (so
// REPO, DATA and SINK are all temp and the real tmp-forecast/ is never touched),
// a stub collector module, a file:// probe, and a local bare repo as the data
// branch. git and rsync are the real ones; no user or system git config, so no
// user hooks either.
function wrapperRig(os) {
  const root = mkdtempSync(join(tmpdir(), 'hires-wrap-'));
  const env = { ...process.env, HOME: wrapperHome(os), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => {
    const r = spawnSync('git', args, { encoding: 'utf8', env });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(join(root, 'scripts/forecast'), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../scripts/forecast/collect-hires.sh', import.meta.url)), join(root, 'scripts/forecast/collect-hires.sh'));
  writeFileSync(join(root, 'scripts/forecast/collect-hires.mjs'),
    "console.log('done · 1 stations · 1 points on disk · 0 failed');\n");
  writeFileSync(join(root, 'probe'), 'up\n');
  mkdirSync(join(root, 'tmp-forecast/hires', KOELN), { recursive: true });
  writeFileSync(join(root, 'tmp-forecast/hires', KOELN, '2026-11.json'), '[]\n');

  const bare = join(root, 'remote.git');
  const seed = join(root, 'seed');
  git('init', '--quiet', '--bare', '-b', 'hires', bare);
  git('init', '--quiet', '-b', 'hires', seed);
  writeFileSync(join(seed, 'README.md'), 'hires\n');
  git('-C', seed, 'add', 'README.md');
  git('-C', seed, 'commit', '--quiet', '-m', 'seed');
  git('-C', seed, 'push', '--quiet', bare, 'hires');

  const shim = mkdtempSync(join(tmpdir(), 'hires-shim-'));
  writeFileSync(join(shim, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // only the tool check asks for gh
  const run = (sinkUrl = bare) => spawnSync('bash', [join(root, 'scripts/forecast/collect-hires.sh')], {
    encoding: 'utf8', timeout: 60000,
    env: { ...env, PATH: `${process.env.PATH}:${shim}`, NET_PROBE_URL: `file://${join(root, 'probe')}`, HIRES_SINK_URL: sinkUrl },
  });
  return { root, bare, git, run, sink: join(root, 'tmp-forecast/hires-branch'), head: () => git('-C', bare, 'rev-parse', 'hires') };
}

// A refused push must end as `partial`, never `ok`: sink_push runs inside an
// `if`, where bash ignores set -e, and on 2026-11-30 a push refused by a
// pre-push gate still printed `sink: pushed` and `ok`.
test('wrapper: a refused push to the data branch is reported as partial, never ok', () => {
  const { bare, git, run, sink, head } = wrapperRig();
  const before = head();
  git('clone', '--quiet', '--origin', 'github', '--branch', 'hires', bare, sink);
  writeFileSync(join(bare, 'hooks/pre-receive'), '#!/bin/sh\necho "refused by the test hook" >&2\nexit 1\n', { mode: 0o755 });
  const r = run();
  assert.equal(r.status, 1, `exit 1, got ${r.status}; stdout: ${r.stdout}; stderr: ${r.stderr}`);
  assert.match(r.stdout, /done · 1 stations/, 'the collector ran');
  assert.match(r.stderr, /refused by the test hook/, 'the run got as far as the push');
  assert.match(r.stderr, /collect-hires\.sh: partial: hires collected, mirror to hires failed: /);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /sink: pushed|collect-hires\.sh: ok/);
  assert.equal(head(), before, 'the data branch did not move');
});

// Until 2026-12-24 any error while looking for the branch read as "there is no
// such branch": the wrapper founded an orphan, and every later push from it was
// refused as not fast-forward. So the second run is the point of this test.
test('wrapper: a first clone that fails is partial and leaves nothing behind, so the next run recovers', () => {
  const { root, bare, git, run, sink, head } = wrapperRig();
  const before = head();
  const r = run(join(root, 'unreachable.git'));
  assert.equal(r.status, 1, `exit 1, got ${r.status}; stdout: ${r.stdout}; stderr: ${r.stderr}`);
  assert.match(r.stderr, /collect-hires\.sh: partial: hires collected, mirror to hires failed: /);
  assert.doesNotMatch(r.stderr, /cannot change to/, 'it stops at the clone, not at the step after it');
  assert.ok(!existsSync(sink), 'no half-made clone and no orphan');
  assert.equal(head(), before, 'the data branch did not move');

  const again = run();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /collect-hires\.sh: ok: .*sink: pushed [0-9a-f]+/);
  git('-C', bare, 'merge-base', '--is-ancestor', before, 'hires');
  assert.match(git('-C', bare, 'ls-tree', '-r', '--name-only', 'hires'), new RegExp(`^README\\.md\\nhires/${KOELN}/2026-11\\.json$`));

  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stderr, /sink: nothing new on hires/);
});

// The Mac handed the job over on 2026-11-30 and still has the script, the shards
// and a clone of the branch. A run there would push its shorter shards.
test('wrapper: on a Mac it refuses before it collects or touches the branch', () => {
  const { run, sink, head } = wrapperRig('Darwin');
  const before = head();
  const r = run();
  assert.equal(r.status, 1, `exit 1, got ${r.status}; stdout: ${r.stdout}`);
  assert.match(r.stderr, /collect-hires\.sh: failed: the home server is the only writer of hires/);
  assert.doesNotMatch(r.stdout, /collect-hires start/, 'node never ran');
  assert.ok(!existsSync(sink), 'no clone of the branch');
  assert.equal(head(), before, 'the data branch did not move');
});
