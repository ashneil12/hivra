import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkInstructionsDrift,
  parseStrictIsoDate,
  parseWorkflowMetadata,
} from './check-instructions-drift.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT_PATH = path.join(__dirname, 'check-instructions-drift.mjs');

function makeFixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivra-instructions-drift-'));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('parseStrictIsoDate', () => {
  it('accepts valid ISO calendar dates and rejects malformed or impossible dates', () => {
    assert.equal(parseStrictIsoDate('2026-12-28')?.iso, '2026-12-28');
    assert.equal(parseStrictIsoDate('2024-02-29')?.iso, '2024-02-29');
    assert.equal(parseStrictIsoDate('2026-02-29'), null);
    assert.equal(parseStrictIsoDate('2026-02-30'), null);
    assert.equal(parseStrictIsoDate('2026-13-01'), null);
    assert.equal(parseStrictIsoDate('2026-12-1'), null);
    assert.equal(parseStrictIsoDate('not-a-date'), null);
    assert.equal(parseStrictIsoDate(''), null);
  });
});

describe('parseWorkflowMetadata', () => {
  it('extracts workflow name, job IDs, and job names without confusing step names', () => {
    const yaml = [
      'name: Public release safety',
      'on: [push, pull_request]',
      'jobs:',
      '  current-tree:',
      '    name: "Current tree safety"',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Checkout exact revision',
      '        uses: actions/checkout@v4',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Run linter',
      '        run: echo ok',
    ].join('\n');

    const meta = parseWorkflowMetadata('public-release-safety.yml', yaml);
    assert.equal(meta.name, 'Public release safety');
    assert.equal(meta.jobs.size, 2);
    assert.deepEqual(meta.jobs.get('current-tree'), {
      id: 'current-tree',
      name: 'Current tree safety',
    });
    assert.deepEqual(meta.jobs.get('lint'), {
      id: 'lint',
      name: null,
    });
  });
});

describe('checkInstructionsDrift fixtures', () => {
  it('passes on a clean fixture with @includes, linked docs, scoped scripts, workflows, hooks, placeholders, and opt-outs', () => {
    const root = makeFixtureRepo({
      'CLAUDE.md': '@AGENTS.md\n',
      'AGENTS.md': [
        '# Working Instructions',
        '',
        '<!-- last-verified: 2026-12-01 -->',
        '',
        'See [Runbook](docs/RUNBOOK.md) and `docs/STATUS.md`.',
        'Historical archive is in `docs/release/OLD.md` (not traversed).',
        '',
        '- Build: `cd dashboard && npm run build` and `npm run verify:artifact`.',
        '- Separate spans: `cd services/cli && node scripts/check.mjs`, `cd dashboard && npm run test`.',
        '- Root scripts: `npm run root-check`, `pnpm run root-check`, `yarn root-check`, `yarn install`.',
        '- Workflow: `.github/workflows/ci.yml` (`Current tree safety`) and job `current-tree` in `.github/workflows/ci.yml`.',
        '- Hook: `.githooks/pre-commit`.',
        '- Placeholders: `scripts/<name>.mjs`, `docs/*.md`, `services/.../test.mjs`.',
        '<!-- instructions-drift:ignore-next-line: lists private-only path -->',
        '- Blocked private path: `apps/macos/PrivateApp/` and `PRIVATE_ONLY.md`.',
        '<!-- instructions-drift:ignore-start: private block -->',
        '- Also excluded: `scripts/private-sync.sh` and `npm run nonexistent-private-script`.',
        '<!-- instructions-drift:ignore-end -->',
        '- Inline ignore: `scripts/missing-ignored.mjs` <!-- instructions-drift:ignore-line -->',
      ].join('\n'),
      'docs/RUNBOOK.md': [
        '---',
        'title: Runbook',
        'last-verified: 2026-10-15',
        '---',
        'Back to [AGENTS](../AGENTS.md) (cycle test).',
        '```bash',
        'cd dashboard',
        'npm run build',
        '```',
      ].join('\n'),
      'docs/STATUS.md': [
        '# Status',
        '- **last-verified:** 2026-07-01',
        'Everything is current.',
      ].join('\n'),
      'docs/release/OLD.md': [
        '# Historical Archive',
        'Dead link inside archive that must not be traversed: `scripts/does-not-exist.mjs`.',
      ].join('\n'),
      'package.json': JSON.stringify({
        name: 'fixture-root',
        scripts: { 'root-check': 'echo ok' },
      }),
      'dashboard/package.json': JSON.stringify({
        name: 'fixture-dashboard',
        scripts: { build: 'echo build', test: 'echo test', 'verify:artifact': 'echo ok' },
      }),
      'services/cli/package.json': JSON.stringify({
        name: 'fixture-cli',
        scripts: { test: 'echo cli' },
      }),
      'scripts/check.mjs': '// ok\n',
      '.githooks/pre-commit': '#!/bin/sh\nexit 0\n',
      '.github/workflows/ci.yml': [
        'name: CI Pipeline',
        'on: [push]',
        'jobs:',
        '  current-tree:',
        '    name: Current tree safety',
        '    runs-on: ubuntu-latest',
      ].join('\n'),
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28', maxAgeDays: 180 });
      assert.equal(result.status, 'pass', JSON.stringify(result.violations, null, 2));
      assert.deepEqual(result.checkedFiles.sort(), ['AGENTS.md', 'CLAUDE.md', 'docs/RUNBOOK.md', 'docs/STATUS.md']);
      assert.equal(result.verifiedMarkers.length, 3);
      assert.equal(result.violations.length, 0);
    } finally {
      cleanupDir(root);
    }
  });

  it('flags missing file paths, broken markdown links, and missing @includes', () => {
    const root = makeFixtureRepo({
      'CLAUDE.md': '@AGENTS.md\n@MISSING_INCLUDE.md\n',
      'AGENTS.md': [
        '# Instructions',
        'Broken link: [Guide](docs/MISSING.md).',
        'Missing script: `scripts/release/removed-script.mjs`.',
        'Missing root doc: `DELETED_DOC.md`.',
      ].join('\n'),
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28' });
      assert.equal(result.status, 'fail');
      const rules = result.violations.map((v) => `${v.rule}:${v.ref}`);
      assert.ok(rules.includes('missing-include:@MISSING_INCLUDE.md'));
      assert.ok(rules.includes('missing-path:docs/MISSING.md'));
      assert.ok(rules.includes('missing-path:scripts/release/removed-script.mjs'));
      assert.ok(rules.includes('missing-path:DELETED_DOC.md'));
    } finally {
      cleanupDir(root);
    }
  });

  it('flags invalid or renamed package.json scripts across npm, pnpm, and yarn', () => {
    const root = makeFixtureRepo({
      'AGENTS.md': [
        '# Instructions',
        '- Bad dashboard script: `cd dashboard && npm run renamed:script`.',
        '- Bad pnpm script: `cd dashboard && pnpm run ghost-task`.',
        '- Bad yarn script: `cd dashboard && yarn missing-yarn-cmd`.',
        '- Missing root package.json: `npm run orphan-script`.',
      ].join('\n'),
      'dashboard/package.json': JSON.stringify({
        name: 'fixture-dashboard',
        scripts: { build: 'echo build' },
      }),
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28' });
      assert.equal(result.status, 'fail');
      assert.equal(result.violations.length, 4);
      assert.ok(result.violations.every((v) => v.rule === 'invalid-npm-script'));
      const refs = result.violations.map((v) => v.ref);
      assert.deepEqual(refs, [
        'npm run renamed:script',
        'pnpm run ghost-task',
        'yarn run missing-yarn-cmd',
        'npm run orphan-script',
      ]);
    } finally {
      cleanupDir(root);
    }
  });

  it('flags stale .github/workflows/ files, mismatched workflow/job names, and missing .githooks/', () => {
    const root = makeFixtureRepo({
      'AGENTS.md': [
        '# Instructions',
        '- Missing workflow: `.github/workflows/deleted-workflow.yml`.',
        '- Stale job name: `.github/workflows/ci.yml` (`Old Job Name`) and job `deleted-job` in `.github/workflows/ci.yml`.',
        '- Missing hook: `.githooks/post-merge`.',
      ].join('\n'),
      '.github/workflows/ci.yml': [
        'name: Active CI',
        'on: [push]',
        'jobs:',
        '  build:',
        '    name: Build Check',
        '    runs-on: ubuntu-latest',
      ].join('\n'),
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28' });
      assert.equal(result.status, 'fail');
      const pairs = result.violations.map((v) => `${v.rule}:${v.ref}`);
      assert.ok(pairs.includes('stale-workflow-ref:.github/workflows/deleted-workflow.yml'));
      assert.ok(pairs.includes('stale-workflow-job-ref:Old Job Name'));
      assert.ok(pairs.includes('stale-workflow-job-ref:deleted-job'));
      assert.ok(pairs.includes('stale-hook-ref:.githooks/post-merge'));
    } finally {
      cleanupDir(root);
    }
  });

  it('flags stale (>180d) and malformed last-verified markers and enforces exact day boundary', () => {
    const root = makeFixtureRepo({
      'AGENTS.md': [
        '---',
        'last-verified: 2026-06-30',
        '---',
        '# Instructions',
        '<!-- last-verified: 2026-02-30 -->',
        '- last-verified: not-a-date',
        'See [Fresh](docs/FRESH.md).',
      ].join('\n'),
      'docs/FRESH.md': [
        '<!-- last-verified: 2026-07-01 -->',
        '# Exactly 180 days old on 2026-12-28',
      ].join('\n'),
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28', maxAgeDays: 180 });
      assert.equal(result.status, 'fail');
      const pairs = result.violations.map((v) => `${v.rule}:${v.file}:${v.ref}`);
      assert.ok(pairs.includes('stale-last-verified:AGENTS.md:2026-06-30'));
      assert.ok(pairs.includes('malformed-last-verified:AGENTS.md:2026-02-30'));
      assert.ok(pairs.includes('malformed-last-verified:AGENTS.md:not-a-date'));
      // 2026-07-01 to 2026-12-28 is exactly 180 days -> allowed.
      assert.equal(
        result.violations.some((v) => v.file === 'docs/FRESH.md'),
        false
      );
    } finally {
      cleanupDir(root);
    }
  });

  it('fails closed on unclosed instructions-drift:ignore-start blocks', () => {
    const root = makeFixtureRepo({
      'AGENTS.md': [
        '# Instructions',
        '<!-- instructions-drift:ignore-start -->',
        'Some ignored line `scripts/nonexistent.mjs`',
      ].join('\n'),
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28' });
      assert.equal(result.status, 'fail');
      assert.equal(result.violations.length, 1);
      assert.equal(result.violations[0].rule, 'unclosed-ignore-block');
    } finally {
      cleanupDir(root);
    }
  });

  it('supports --json, --root, --today, and --max-age-days via CLI and rejects unknown flags', () => {
    const root = makeFixtureRepo({
      'AGENTS.md': '# Minimal\n<!-- last-verified: 2026-12-20 -->\n',
    });

    try {
      const out = execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--root', root, '--today', '2026-12-28', '--max-age-days', '30', '--json'],
        { encoding: 'utf8' }
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.status, 'pass');
      assert.equal(parsed.today, '2026-12-28');
      assert.equal(parsed.maxAgeDays, 30);

      assert.throws(() => {
        execFileSync(process.execPath, [SCRIPT_PATH, '--bogus-flag'], {
          encoding: 'utf8',
          stdio: 'pipe',
        });
      });

      assert.throws(() => {
        checkInstructionsDrift({ root: path.join(root, 'does-not-exist'), today: '2026-12-28' });
      }, /does not exist/);
    } finally {
      cleanupDir(root);
    }
  });
});

describe('live repository instructions-drift check', () => {
  it('passes with zero drift violations on ashneil12/hivra', () => {
    const result = checkInstructionsDrift({ root: REPO_ROOT });
    assert.equal(result.status, 'pass', JSON.stringify(result.violations, null, 2));
    assert.ok(result.checkedFiles.includes('AGENTS.md'));
    assert.ok(result.checkedFiles.includes('CLAUDE.md'));
    assert.ok(result.workflowCount > 0);
    assert.ok(result.packageCount > 0);
  });
});
