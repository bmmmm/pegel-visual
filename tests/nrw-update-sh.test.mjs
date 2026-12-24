// scripts/nrw-update.sh — the daily LANUK mirror as the home server runs it.
// The rig: the script copied into a temp root (so tmp-nrw/ is temp too), two
// local bare repos' worth of data branches behind NRW_DATA_URL, and `node` and
// `gh` as shims in a temp HOME's ~/.local/bin, which the script puts first on
// its PATH. git is the real one, without user config or hooks.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/nrw-update.sh', import.meta.url));
const DISPATCH = fileURLToPath(new URL('../scripts/dispatch-pages.sh', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('../.github/workflows/nrw-update.yml', import.meta.url));

const scratch = [];
after(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

function rig(branches = ['nrw', 'nrw-hires']) {
  const root = mkdtempSync(join(tmpdir(), 'nrw-update-'));
  scratch.push(root);
  const home = join(root, 'home'), bin = join(home, '.local/bin'), repo = join(root, 'repo'), log = join(root, 'calls');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  copyFileSync(SCRIPT, join(repo, 'scripts/nrw-update.sh'));
  copyFileSync(DISPATCH, join(repo, 'scripts/dispatch-pages.sh')); // keeps the mode
  writeFileSync(log, '');
  // the collector shim writes $VALUE into both trees; $FAIL names the script that exits 1
  writeFileSync(join(bin, 'node'), `#!/bin/sh
echo "node $*" >> '${log}'
case "$1" in
  scripts/fetch-nrw-archive.mjs) echo "$VALUE" > "$3/data.json"; echo "$VALUE" > "$5/data.json" ;;
esac
[ "$1" != "scripts/$FAIL" ]
`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "gh $*" >> '${log}'\n`, { mode: 0o755 });

  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => {
    const r = spawnSync('git', args, { encoding: 'utf8', env });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const bare = join(root, 'github.git');
  git('init', '--quiet', '--bare', bare);
  for (const b of branches) {
    const seed = join(root, `seed-${b}`);
    git('init', '--quiet', '-b', b, seed);
    mkdirSync(join(seed, b));
    writeFileSync(join(seed, b, 'data.json'), 'seed\n');
    git('-C', seed, 'add', '-A');
    git('-C', seed, 'commit', '--quiet', '-m', 'seed');
    git('-C', seed, 'push', '--quiet', bare, b);
  }
  return {
    repo, bare, git,
    head: b => git('-C', bare, 'rev-parse', b),
    data: b => git('-C', bare, 'show', `${b}:${b}/data.json`),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run: (extra = {}) => spawnSync('bash', [join(repo, 'scripts/nrw-update.sh')], {
      encoding: 'utf8', timeout: 60000, env: { ...env, NRW_DATA_URL: `file://${bare}`, VALUE: 'day1', FAIL: '', ...extra },
    }),
  };
}
const dispatches = t => t.calls().filter(c => c.startsWith('gh '));
const nothingMoved = (t, before) => {
  assert.deepEqual([t.head('nrw'), t.head('nrw-hires')], before, 'neither data branch moved');
  assert.deepEqual(dispatches(t), [], 'no deploy was dispatched');
};

test('a green run pushes both branches and dispatches one deploy', () => {
  const t = rig();
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(t.data('nrw'), 'day1');
  assert.equal(t.data('nrw-hires'), 'day1');
  assert.match(t.git('-C', t.bare, 'log', '-1', '--format=%s', 'nrw'), /^nrw: mirror \d{4}-\d\d-\d\d$/);
  assert.deepEqual(dispatches(t), ['gh workflow run pages.yml --repo bmmmm/pegel-visual --ref main']);
  assert.match(r.stderr, /^nrw-update\.sh: ok: nrw [0-9a-f]+, nrw-hires [0-9a-f]+$/m);
});

test('a second run with the same data pushes nothing and deploys nothing', () => {
  const t = rig();
  assert.equal(t.run().status, 0);
  const before = [t.head('nrw'), t.head('nrw-hires')];
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([t.head('nrw'), t.head('nrw-hires')], before);
  assert.equal(dispatches(t).length, 1, 'only the first run deployed');
  assert.match(r.stderr, /^nrw-update\.sh: ok: no changes$/m);
});

for (const [script, step] of [
  ['fetch-nrw-archive.mjs', 'collect'],
  ['build-nrw-precip.mjs', 'bake the rain field'],
  ['build-nrw-hourly-lag.mjs', 'bake the response class'],
  ['check-nrw-consistency.mjs', 'consistency gate'],
]) {
  test(`a red "${step}" pushes nothing, and the next green run starts clean`, () => {
    const t = rig();
    const before = [t.head('nrw'), t.head('nrw-hires')];
    const r = t.run({ FAIL: script, VALUE: 'broken' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`^nrw-update\\.sh: failed: ${step} \\(exit 1\\); pushed before that: nothing$`, 'm'));
    assert.doesNotMatch(r.stderr, /nrw-update\.sh: ok/);
    nothingMoved(t, before);
    writeFileSync(join(t.repo, 'tmp-nrw/nrw-branch/nrw/leftover.json'), 'x\n');
    assert.equal(t.run().status, 0);
    assert.equal(t.data('nrw'), 'day1');
    assert.doesNotMatch(t.git('-C', t.bare, 'ls-tree', '-r', '--name-only', 'nrw'), /leftover/);
  });
}

test('a refused push fails the run, skips what follows and never reads as ok', () => {
  const t = rig();
  const before = [t.head('nrw'), t.head('nrw-hires')];
  writeFileSync(join(t.bare, 'hooks/pre-receive'), '#!/bin/sh\necho "refused by the test hook" >&2\nexit 1\n', { mode: 0o755 });
  const r = t.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused by the test hook/);
  assert.match(r.stderr, /^nrw-update\.sh: failed: push nrw \(exit \d+\); pushed before that: nothing$/m);
  nothingMoved(t, before);
});

test('a missing data branch stops the run instead of starting an empty one', () => {
  const t = rig(['nrw']);
  const before = t.head('nrw');
  const r = t.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^nrw-update\.sh: failed: mount nrw-hires /m);
  assert.deepEqual(t.calls(), [], 'the collector never ran');
  assert.equal(t.head('nrw'), before);
  assert.equal(t.git('-C', t.bare, 'branch', '--list', 'nrw-hires'), '');
  assert.ok(!existsSync(join(t.repo, 'tmp-nrw/nrw-hires-branch/nrw-hires')));
});

// Two copies of one recipe: the workflow is the manual fallback, so a flag
// added to only one of them would make the two mirrors differ.
test('the script runs the same node steps as the workflow, in the same order', () => {
  const steps = text => [...text.matchAll(/^\s*(?:run: )?node (scripts\/\S+\.mjs)(.*)$/gm)].map(m => (m[1] + m[2]).trim())
    .filter(s => !s.includes('--raw ') && !s.startsWith('scripts/report-nrw-fine-status.mjs'));
  const script = steps(readFileSync(SCRIPT, 'utf8').replaceAll('"$NRW"', 'nrw-branch').replaceAll('"$NRW/nrw"', 'nrw-branch/nrw')
    .replaceAll('"$HIRES/nrw-hires"', 'nrw-hires-branch/nrw-hires'));
  assert.equal(script.length, 4);
  assert.deepEqual(script, steps(readFileSync(WORKFLOW, 'utf8')));
});

test('the workflow has no schedule: GitHub cannot reach the source, and two daily writers would race', () => {
  const on = /^on:\n([\s\S]*?)^permissions:/m.exec(readFileSync(WORKFLOW, 'utf8'))[1];
  assert.match(on, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(on, /^\s*(schedule|- cron):?/m);
});
