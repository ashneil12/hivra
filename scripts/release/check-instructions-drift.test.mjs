import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkInstructionsDrift,
  extractMarkdownLinks,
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

  it('tracks YAML block-scalar indentation so heredocs in run: | cannot overwrite workflow name or drop jobs', () => {
    const yaml = [
      'name: Real Workflow',
      'on: [push]',
      'jobs:',
      '  first:',
      '    name: First Job',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Emit fixture',
      '        run: |',
      '          cat <<EOF > fixture.yml',
      '          name: Fake Workflow Name',
      '          jobs:',
      '            ghost:',
      '              name: Ghost Job',
      '          EOF',
      '  second:',
      '    name: Second Job',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: >-',
      '          echo "name: Also Fake"',
    ].join('\n');

    const meta = parseWorkflowMetadata('heredoc.yml', yaml);
    assert.equal(meta.name, 'Real Workflow');
    assert.deepEqual([...meta.jobs.keys()], ['first', 'second']);
    assert.deepEqual(meta.jobs.get('first'), { id: 'first', name: 'First Job' });
    assert.deepEqual(meta.jobs.get('second'), { id: 'second', name: 'Second Job' });
  });
});

describe('extractMarkdownLinks', () => {
  it('runs in linear time on adversarial unclosed brackets and parens', () => {
    const t0 = performance.now();
    assert.deepEqual(extractMarkdownLinks('['.repeat(50_000)), []);
    assert.deepEqual(extractMarkdownLinks('[a]('.repeat(10_000)), []);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `Expected <500ms, took ${elapsedMs.toFixed(1)}ms`);
  });

  it('extracts links with nested parens and skips inline code spans', () => {
    const line = 'See `[ignored](docs/NO.md)` and [Guide](docs/guide_(v1).md "title") and [`[code]`](docs/OK.md).';
    const links = extractMarkdownLinks(line);
    assert.deepEqual(
      links.map((l) => l.target),
      ['docs/guide_(v1).md', 'docs/OK.md']
    );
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

  it('rejects symlink containment escapes out of --root and handles @include pointing to a directory without EISDIR', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivra-drift-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.md');
    const outsideScript = path.join(outsideDir, 'escape.mjs');
    const outsideHook = path.join(outsideDir, 'pre-commit');
    const outsideWorkflow = path.join(outsideDir, 'escape.yml');
    fs.writeFileSync(outsideFile, '# Outside Secret\n`scripts/missing-outside.mjs`\n', 'utf8');
    fs.writeFileSync(outsideScript, '// outside\n', 'utf8');
    fs.writeFileSync(outsideHook, '#!/bin/sh\nexit 0\n', 'utf8');
    fs.writeFileSync(outsideWorkflow, 'name: Escape\njobs:\n  x:\n    runs-on: ubuntu-latest\n', 'utf8');

    const root = makeFixtureRepo({
      'CLAUDE.md': '@AGENTS.md\n@escape-include.md\n@dir-include.md\n',
      'AGENTS.md': [
        '# Instructions',
        '- Link via symlinked parent dir: [Outside](docs/linked/secret.md).',
        '- Inline code via symlinked parent dir: `docs/linked/secret.md`.',
        '- Direct symlinked script: `scripts/escape.mjs`.',
        '- Direct symlinked hook: `.githooks/pre-commit`.',
        '- Direct symlinked workflow: `.github/workflows/escape.yml`.',
      ].join('\n'),
    });

    try {
      // 1. @include symlink escape
      fs.symlinkSync(outsideFile, path.join(root, 'escape-include.md'));
      // 2. @include pointing to a directory (must report missing-include, never throw EISDIR)
      fs.mkdirSync(path.join(root, 'dir-include.md'));
      // 3. Parent-dir symlink escape (used by both markdown link and inline code)
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.symlinkSync(outsideDir, path.join(root, 'docs', 'linked'));
      // 4. validateRepoPathToken symlink escapes (script, hook, workflow)
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.symlinkSync(outsideScript, path.join(root, 'scripts', 'escape.mjs'));
      fs.mkdirSync(path.join(root, '.githooks'), { recursive: true });
      fs.symlinkSync(outsideHook, path.join(root, '.githooks', 'pre-commit'));
      fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
      fs.symlinkSync(outsideWorkflow, path.join(root, '.github', 'workflows', 'escape.yml'));

      const result = checkInstructionsDrift({ root, today: '2026-12-28' });
      assert.equal(result.status, 'fail');
      const pairs = result.violations.map((v) => `${v.rule}:${v.ref}`);
      assert.ok(pairs.includes('missing-include:@escape-include.md'), JSON.stringify(pairs));
      assert.ok(pairs.includes('missing-include:@dir-include.md'), JSON.stringify(pairs));
      assert.ok(pairs.includes('missing-path:docs/linked/secret.md'), JSON.stringify(pairs));
      assert.ok(pairs.includes('missing-path:scripts/escape.mjs'), JSON.stringify(pairs));
      assert.ok(pairs.includes('stale-hook-ref:.githooks/pre-commit'), JSON.stringify(pairs));
      assert.ok(pairs.includes('stale-workflow-ref:.github/workflows/escape.yml'), JSON.stringify(pairs));
      // Must never traverse into escaped outside file
      assert.equal(result.checkedFiles.includes('escape-include.md'), false);
      assert.equal(result.checkedFiles.includes('docs/linked/secret.md'), false);
    } finally {
      cleanupDir(root);
      cleanupDir(outsideDir);
    }
  });

  it('rejects future last-verified dates beyond 1-day UTC skew tolerance and handles URI schemes, scoped paths, inline ignore comments, unclosed ---, non-shell fences, and subshells', () => {
    const root = makeFixtureRepo({
      'AGENTS.md': [
        '---',
        '# Unclosed leading horizontal rule (not frontmatter) must still be scanned',
        '<!-- last-verified: 2026-12-29 -->',
        '<!-- last-verified: 2026-12-30 -->',
        '- URI schemes skipped: [A](vbscript:msgbox(1)) [B](javascript:void(0)) [C](custom+proto://example).',
        '- Scoped script path fallback: `cd dashboard && node scripts/check-foo.cjs`.',
        '- Inline backtick ignore mention must not open block: use `<!-- instructions-drift:ignore-start -->` in docs.',
        '- Multi-comment ignore line: <!-- note --> `scripts/missing-multi.mjs` <!-- instructions-drift:ignore-line -->',
        '- Subshell scope isolation:',
        '```bash',
        '(cd dashboard && npm run build)',
        'npm run root-check',
        '```',
        '- Non-shell fences skip yarn prose:',
        '```text',
        'yarn not-a-script-in-prose',
        '```',
        '```diff',
        'yarn also-not-a-script',
        '```',
      ].join('\n'),
      'package.json': JSON.stringify({
        name: 'fixture-root',
        scripts: { 'root-check': 'echo ok' },
      }),
      'dashboard/package.json': JSON.stringify({
        name: 'fixture-dashboard',
        scripts: { build: 'echo build' },
      }),
      'dashboard/scripts/check-foo.cjs': '// ok\n',
    });

    try {
      const result = checkInstructionsDrift({ root, today: '2026-12-28', maxAgeDays: 180 });
      assert.equal(result.status, 'fail');
      assert.equal(result.violations.length, 1, JSON.stringify(result.violations, null, 2));
      assert.equal(result.violations[0].rule, 'future-last-verified');
      assert.equal(result.violations[0].ref, '2026-12-30');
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
  it('passes with zero drift violations on hivra-cloud/hivra', () => {
    const result = checkInstructionsDrift({ root: REPO_ROOT });
    assert.equal(result.status, 'pass', JSON.stringify(result.violations, null, 2));
    assert.ok(result.checkedFiles.includes('AGENTS.md'));
    assert.ok(result.checkedFiles.includes('CLAUDE.md'));
    assert.ok(result.workflowCount > 0);
    assert.ok(result.packageCount > 0);
  });
});
