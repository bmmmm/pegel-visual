// scripts/dispatch-pages.sh — the deploy dispatch after a data push. `gh` is a
// shim that logs its calls: the first $FAILS dispatches answer like GitHub did
// on 2026-12-11, and `gh run list` reports $RUNS runs since the start.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/dispatch-pages.sh', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../.github/workflows/', import.meta.url));

const scratch = [];
after(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

function run({ fails = 0, runs = '0' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-'));
  scratch.push(dir);
  const log = join(dir, 'calls');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
echo "$*" >> '${log}'
if [ "$1" = run ]; then [ -n "$RUNS" ] || exit 1; echo "$RUNS"; exit 0; fi
[ "$(grep -c '^workflow run' '${log}')" -gt "$FAILS" ] || { echo 'HTTP 500: Failed to run workflow dispatch' >&2; exit 1; }
`, { mode: 0o755 });
  const r = spawnSync(SCRIPT, [], { encoding: 'utf8', timeout: 30000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', DISPATCH_WAITS: '0 0 0', FAILS: String(fails), RUNS: runs } });
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  return { r, calls, dispatches: calls.filter(c => c.startsWith('workflow run')) };
}

test('a healthy dispatch is one call and asks nothing else', () => {
  const { r, calls } = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls, ['workflow run pages.yml --repo o/r --ref main']);
});

test('an HTTP 500 that created nothing is tried again', () => {
  const { r, calls, dispatches } = run({ fails: 2 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dispatches.length, 3);
  assert.match(calls[1], /^run list --repo o\/r --workflow pages\.yml --event workflow_dispatch --created >=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /);
});

test('an error answer whose run exists after all is not dispatched twice', () => {
  const { r, dispatches } = run({ fails: 9, runs: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dispatches.length, 1);
  assert.match(r.stderr, /created a run after all/);
});

test('a lasting error ends red after four tries, also when the run list fails too', () => {
  for (const runs of ['0', '']) {
    const { r, dispatches } = run({ fails: 9, runs });
    assert.equal(r.status, 1);
    assert.equal(dispatches.length, 4);
    assert.match(r.stderr, /failed: no deploy dispatched after 4 tries/);
  }
});

test('every workflow that dispatches the deploy does it through the script', () => {
  const users = [];
  for (const f of readdirSync(WORKFLOWS)) {
    const y = readFileSync(join(WORKFLOWS, f), 'utf8');
    assert.doesNotMatch(y, /^\s*(run:\s*)?gh workflow run pages\.yml/m, `${f} dispatches without a second try`);
    if (/^\s*run: scripts\/dispatch-pages\.sh$/m.test(y)) {
      users.push(f);
      assert.match(y, /^ {2}actions: write/m, `${f} may dispatch`);
    }
  }
  assert.deepEqual(users.sort(), ['archive-heal.yml', 'archive-update.yml', 'nrw-update.yml', 'snapshot-update.yml']);
});
