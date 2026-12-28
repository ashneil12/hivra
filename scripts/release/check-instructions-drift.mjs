#!/usr/bin/env node
/**
 * Deterministic, zero-dependency Silent Instructions-Drift Guard.
 *
 * Scans root instruction files (AGENTS.md, CLAUDE.md, following @includes)
 * and active in-repo markdown docs directly linked from them for:
 *   1. Dead or renamed repo-relative file/script paths in markdown links and inline code.
 *   2. Invalid or missing package.json script names in npm/pnpm/yarn commands.
 *   3. Stale .github/workflows/*.yml file, workflow-name, or job references, and .githooks/ paths.
 *   4. Optional `last-verified: YYYY-MM-DD` freshness markers (malformed or older than --max-age-days).
 *
 * Explicit opt-out markers for intentional negative-boundary mentions:
 *   <!-- instructions-drift:ignore-next-line -->
 *   <!-- instructions-drift:ignore-line -->
 *   <!-- instructions-drift:ignore-start --> ... <!-- instructions-drift:ignore-end -->
 *
 * Usage:
 *   node scripts/release/check-instructions-drift.mjs [--root <dir>] [--today YYYY-MM-DD] [--max-age-days <n>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MAX_AGE_DAYS = 180;
const MAX_TRAVERSAL_DEPTH = 1;
const MAX_FILES_TO_SCAN = 200;

const ENTRY_FILES = ['AGENTS.md', 'CLAUDE.md'];

const SKIPPED_ARCHIVE_PREFIXES = [
  'docs/release/',
  'docs/archive/',
  'docs/audits/',
  'docs/research/',
  'docs/superpowers/plans/',
];

const SKIPPED_TRAVERSAL_FILES = new Set([
  'CHANGELOG.md',
]);

const KNOWN_REPO_PREFIXES = [
  'dashboard/',
  'scripts/',
  'self-host/',
  'services/',
  'apps/',
  'docs/',
  '.github/',
  '.codex/',
  '.githooks/',
  'skills/',
  'agent-overlay/',
  'formal/',
];

const YARN_BUILTINS = new Set([
  'add',
  'audit',
  'autoclean',
  'bin',
  'cache',
  'check',
  'config',
  'create',
  'dedupe',
  'dlx',
  'exec',
  'explain',
  'generate-lock-entry',
  'global',
  'help',
  'import',
  'info',
  'init',
  'install',
  'licenses',
  'link',
  'list',
  'login',
  'logout',
  'node',
  'npm',
  'outdated',
  'owner',
  'pack',
  'patch',
  'patch-commit',
  'plugin',
  'policies',
  'publish',
  'rebuild',
  'remove',
  'search',
  'set',
  'stage',
  'tag',
  'team',
  'unlink',
  'unplug',
  'up',
  'upgrade',
  'upgrade-interactive',
  'version',
  'versions',
  'why',
  'workspace',
  'workspaces',
]);

const PACKAGE_JSON_SCAN_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.turbo',
]);

function toPosixPath(value) {
  return value.split(path.sep).join('/');
}

function stripTrailingChars(str, charSet) {
  let end = str.length;
  while (end > 0 && charSet.has(str[end - 1])) {
    end -= 1;
  }
  return str.slice(0, end);
}

function stripLeadingChars(str, charSet) {
  let start = 0;
  while (start < str.length && charSet.has(str[start])) {
    start += 1;
  }
  return str.slice(start);
}

function stripTrailingSlashes(str) {
  let end = str.length;
  while (end > 0 && str[end - 1] === '/') {
    end -= 1;
  }
  return str.slice(0, end);
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function stripInlineYamlComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && (i === 0 || raw[i - 1] !== '\\')) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t') {
        return raw.slice(0, i).trim();
      }
    }
  }
  return raw.trim();
}

export function parseStrictIsoDate(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const day = Number(trimmed.slice(8, 10));
  const utcMs = Date.UTC(year, month - 1, day);
  const dt = new Date(utcMs);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { iso: trimmed, utcMs };
}

/**
 * Zero-dependency linear parser for GitHub Actions workflow metadata:
 * extracts top-level `name:`, job IDs under `jobs:`, and each job's `name:`.
 */
export function parseWorkflowMetadata(filename, yamlText) {
  const lines = yamlText.split(/\r?\n/);
  let workflowName = null;
  const jobs = new Map();

  let inJobs = false;
  let jobsIndent = -1;
  let currentJobId = null;
  let jobPropIndent = -1;
  let inJobSteps = false;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) {
      continue;
    }

    let indent = 0;
    while (indent < rawLine.length && rawLine[indent] === ' ') {
      indent += 1;
    }
    const trimmed = rawLine.slice(indent);

    if (indent === 0) {
      inJobs = false;
      currentJobId = null;
      jobPropIndent = -1;
      inJobSteps = false;

      if (trimmed.startsWith('name:')) {
        const val = unquoteYamlScalar(stripInlineYamlComment(trimmed.slice(5)));
        if (val) workflowName = val;
      } else if (trimmed === 'jobs:' || trimmed.startsWith('jobs:')) {
        inJobs = true;
        jobsIndent = -1;
      }
      continue;
    }

    if (!inJobs) {
      continue;
    }

    if (jobsIndent === -1) {
      jobsIndent = indent;
    }

    if (indent === jobsIndent) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const key = unquoteYamlScalar(trimmed.slice(0, colonIdx));
        if (key && !key.startsWith('-')) {
          currentJobId = key;
          jobPropIndent = -1;
          inJobSteps = false;
          jobs.set(currentJobId, { id: currentJobId, name: null });
        }
      }
      continue;
    }

    if (currentJobId && indent > jobsIndent) {
      if (jobPropIndent === -1) {
        jobPropIndent = indent;
      }
      if (indent === jobPropIndent) {
        inJobSteps = trimmed === 'steps:' || trimmed.startsWith('steps:');
        if (trimmed.startsWith('name:')) {
          const val = unquoteYamlScalar(stripInlineYamlComment(trimmed.slice(5)));
          if (val) {
            jobs.get(currentJobId).name = val;
          }
        }
      } else if (inJobSteps) {
        continue;
      }
    }
  }

  return {
    file: filename,
    name: workflowName,
    jobs,
  };
}

function loadWorkflows(repoRoot) {
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  const workflows = new Map();
  if (!fs.existsSync(workflowsDir)) {
    return workflows;
  }
  const entries = fs.readdirSync(workflowsDir).sort();
  for (const entry of entries) {
    if (!entry.endsWith('.yml') && !entry.endsWith('.yaml')) {
      continue;
    }
    const fullPath = path.join(workflowsDir, entry);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    const text = fs.readFileSync(fullPath, 'utf8');
    workflows.set(entry, parseWorkflowMetadata(entry, text));
  }
  return workflows;
}

function loadPackageJsons(repoRoot) {
  const packages = new Map();

  function walk(absDir, relDir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name === 'package.json') {
        const pkgPath = path.join(absDir, 'package.json');
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          const scripts = new Set(
            parsed && typeof parsed.scripts === 'object' && parsed.scripts !== null
              ? Object.keys(parsed.scripts)
              : []
          );
          packages.set(relDir, {
            relPath: relDir ? `${relDir}/package.json` : 'package.json',
            scripts,
          });
        } catch {
          // Ignore malformed package.json here; other checks handle JSON validity.
        }
      } else if (entry.isDirectory() && !PACKAGE_JSON_SCAN_IGNORED_DIRS.has(entry.name)) {
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        walk(path.join(absDir, entry.name), nextRel, depth + 1);
      }
    }
  }

  walk(repoRoot, '', 0);
  return packages;
}

function isSkippedForTraversal(relPath) {
  if (SKIPPED_TRAVERSAL_FILES.has(relPath)) return true;
  for (const prefix of SKIPPED_ARCHIVE_PREFIXES) {
    if (relPath.startsWith(prefix)) return true;
  }
  return false;
}

function hasPlaceholderToken(raw) {
  if (!raw) return true;
  if (
    raw.includes('<') ||
    raw.includes('>') ||
    raw.includes('*') ||
    raw.includes('?') ||
    raw.includes('{') ||
    raw.includes('}') ||
    raw.includes('[') ||
    raw.includes(']') ||
    raw.includes('$') ||
    raw.includes('...') ||
    raw.includes('YYYY') ||
    raw.includes('XXXX')
  ) {
    return true;
  }
  return false;
}

function isExternalOrNonRepoTarget(target) {
  const lower = target.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('tel:') ||
    lower.startsWith('data:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('hivra://') ||
    lower.startsWith('file://') ||
    lower.startsWith('#')
  ) {
    return true;
  }
  // Leading slash in markdown docs denotes web/API routes (e.g. /pricing, /api/ops).
  if (target.startsWith('/')) {
    return true;
  }
  return false;
}

function stripFragmentAndQuery(target) {
  let end = target.length;
  const hashIdx = target.indexOf('#');
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  const qIdx = target.indexOf('?');
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  return target.slice(0, end);
}

function stripLineColSuffix(token) {
  // Strip :123 or :123:45 or :L123-L145 suffix from file paths linearly.
  const colonIdx = token.indexOf(':');
  if (colonIdx === -1) return token;
  const suffix = token.slice(colonIdx + 1);
  if (/^(?:L?\d+(?:-L?\d+)?|\d+:\d+)$/.test(suffix)) {
    return token.slice(0, colonIdx);
  }
  return token;
}

function resolveInsideRepo(repoRoot, fromFileRel, rawRelTarget) {
  const baseDir = path.posix.dirname(fromFileRel);
  const joined =
    baseDir === '.'
      ? path.posix.normalize(rawRelTarget)
      : path.posix.normalize(path.posix.join(baseDir, rawRelTarget));
  if (joined === '..' || joined.startsWith('../') || path.posix.isAbsolute(joined)) {
    return null;
  }
  const absPath = path.resolve(repoRoot, joined);
  const relBack = path.relative(repoRoot, absPath);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) {
    return null;
  }
  return { relPath: toPosixPath(relBack), absPath };
}

function extractInlineCodeSpans(line) {
  const spans = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let tickCount = 0;
    while (i + tickCount < line.length && line[i + tickCount] === '`') {
      tickCount += 1;
    }
    const contentStart = i + tickCount;
    let j = contentStart;
    let foundClose = -1;
    while (j < line.length) {
      if (line[j] === '`') {
        let closeCount = 0;
        while (j + closeCount < line.length && line[j + closeCount] === '`') {
          closeCount += 1;
        }
        if (closeCount === tickCount) {
          foundClose = j;
          break;
        }
        j += closeCount;
      } else {
        j += 1;
      }
    }
    if (foundClose !== -1) {
      spans.push(line.slice(contentStart, foundClose));
      i = foundClose + tickCount;
    } else {
      i = contentStart;
    }
  }
  return spans;
}

function extractMarkdownLinks(line) {
  const links = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      // Skip inline code spans so `[a](b)` inside backticks isn't parsed as a link.
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      let j = i + ticks;
      let closed = false;
      while (j < line.length) {
        if (line[j] === '`') {
          let c = 0;
          while (j + c < line.length && line[j + c] === '`') c += 1;
          if (c === ticks) {
            i = j + c;
            closed = true;
            break;
          }
          j += c;
        } else {
          j += 1;
        }
      }
      if (!closed) i += ticks;
      continue;
    }
    if (line[i] === '[') {
      const isImage = i > 0 && line[i - 1] === '!';
      let closeBracket = -1;
      let depth = 0;
      for (let j = i; j < line.length; j += 1) {
        if (line[j] === '\\') {
          j += 1;
          continue;
        }
        if (line[j] === '[') depth += 1;
        else if (line[j] === ']') {
          depth -= 1;
          if (depth === 0) {
            closeBracket = j;
            break;
          }
        }
      }
      if (closeBracket !== -1 && line[closeBracket + 1] === '(') {
        let closeParen = -1;
        let pDepth = 0;
        for (let k = closeBracket + 1; k < line.length; k += 1) {
          if (line[k] === '\\') {
            k += 1;
            continue;
          }
          if (line[k] === '(') pDepth += 1;
          else if (line[k] === ')') {
            pDepth -= 1;
            if (pDepth === 0) {
              closeParen = k;
              break;
            }
          }
        }
        if (closeParen !== -1) {
          const text = line.slice(i + 1, closeBracket);
          let rawTarget = line.slice(closeBracket + 2, closeParen).trim();
          // Strip optional title: `(path "title")`
          const spaceIdx = rawTarget.indexOf(' ');
          if (spaceIdx !== -1 && !rawTarget.startsWith('<')) {
            rawTarget = rawTarget.slice(0, spaceIdx);
          }
          if (rawTarget.startsWith('<') && rawTarget.endsWith('>')) {
            rawTarget = rawTarget.slice(1, -1);
          }
          links.push({ text, target: rawTarget, isImage });
          i = closeParen + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return links;
}

function startsWithKnownRepoPrefix(token) {
  for (const prefix of KNOWN_REPO_PREFIXES) {
    if (token.startsWith(prefix)) return true;
  }
  return false;
}

function extractRepoPathTokensFromCode(codeText) {
  const results = [];
  const rawTokens = codeText.split(/[\s;|&()]+/);
  const trimLead = new Set(['"', "'", '(', '[', ',']);
  const trimTrail = new Set(['"', "'", ')', ']', ',', ';', '.']);

  for (let tok of rawTokens) {
    if (!tok) continue;
    tok = stripLeadingChars(tok, trimLead);
    tok = stripTrailingChars(tok, trimTrail);
    if (!tok) continue;

    // Handle KEY=value or --flag=value
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0 && !startsWithKnownRepoPrefix(tok)) {
      const rhs = tok.slice(eqIdx + 1);
      if (rhs.startsWith('./') || startsWithKnownRepoPrefix(rhs)) {
        tok = rhs;
      }
    }

    if (tok.startsWith('./')) {
      tok = tok.slice(2);
    }

    if (!startsWithKnownRepoPrefix(tok)) {
      continue;
    }

    tok = stripFragmentAndQuery(tok);
    tok = stripLineColSuffix(tok);
    tok = stripTrailingChars(tok, trimTrail);
    if (!tok || hasPlaceholderToken(tok)) {
      continue;
    }

    const normalized = stripTrailingSlashes(tok);
    if (!normalized) continue;
    results.push({ raw: tok, normalized });
  }
  return results;
}

function defaultPackageScopeForFile(fileRel, packages) {
  let dir = path.posix.dirname(fileRel);
  if (dir === '.') dir = '';
  while (true) {
    if (packages.has(dir)) {
      return dir;
    }
    if (!dir) break;
    const parent = path.posix.dirname(dir);
    dir = parent === '.' ? '' : parent;
  }
  return '';
}

function normalizeScopeDir(baseScope, cdTarget) {
  if (!cdTarget || cdTarget.startsWith('~') || cdTarget.startsWith('/') || cdTarget.startsWith('$')) {
    return null;
  }
  if (hasPlaceholderToken(cdTarget)) {
    return null;
  }
  const cleanTarget = stripTrailingSlashes(cdTarget.replace(/^\.\//, ''));
  const joined = baseScope
    ? path.posix.normalize(path.posix.join(baseScope, cleanTarget))
    : path.posix.normalize(cleanTarget);
  if (joined === '.' || joined === '') return '';
  if (joined === '..' || joined.startsWith('../')) return '';
  return joined;
}

/**
 * Parse a shell command string (from inline code or a fenced code line) for
 * `cd <dir>` transitions and `npm run <script>` / `pnpm run <script>` / `yarn [run] <script>`.
 */
function extractPackageScriptCalls(commandText, initialScope, defaultScope, options = {}) {
  const calls = [];
  const isInlineSpan = options.isInlineSpan === true;

  // Split by shell command separators while keeping order.
  const segments = commandText.split(/&&|\|\||;/);
  let hasCdInSpan = false;
  if (isInlineSpan) {
    for (const seg of segments) {
      const firstWord = seg.trim().split(/\s+/)[0];
      if (firstWord === 'cd') {
        hasCdInSpan = true;
        break;
      }
    }
  }
  let currentScope = isInlineSpan && hasCdInSpan ? defaultScope : initialScope;

  for (const seg of segments) {
    const tokens = seg
      .trim()
      .split(/\s+/)
      .map((t) => stripTrailingChars(stripLeadingChars(t, new Set(['"', "'", '('])), new Set(['"', "'", ')'])))
      .filter(Boolean);

    if (tokens.length === 0) continue;

    // Skip leading env assignments (FOO=bar)
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx += 1;
    }
    if (idx >= tokens.length) continue;

    const cmd = tokens[idx];
    if (cmd === 'cd' && idx + 1 < tokens.length) {
      const next = normalizeScopeDir(currentScope, tokens[idx + 1]);
      if (next !== null) {
        currentScope = next;
      }
      continue;
    }

    if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
      let callScope = currentScope;
      let cursor = idx + 1;

      // Consume package-manager scope flags before the subcommand.
      while (cursor < tokens.length && tokens[cursor].startsWith('-')) {
        const flag = tokens[cursor];
        if (
          (flag === '--prefix' || flag === '-C' || flag === '--dir' || flag === '--cwd') &&
          cursor + 1 < tokens.length
        ) {
          const scoped = normalizeScopeDir(defaultScope, tokens[cursor + 1]);
          if (scoped !== null) callScope = scoped;
          cursor += 2;
        } else if (flag.startsWith('--prefix=')) {
          const scoped = normalizeScopeDir(defaultScope, flag.slice('--prefix='.length));
          if (scoped !== null) callScope = scoped;
          cursor += 1;
        } else if (flag.startsWith('--dir=')) {
          const scoped = normalizeScopeDir(defaultScope, flag.slice('--dir='.length));
          if (scoped !== null) callScope = scoped;
          cursor += 1;
        } else if (flag.startsWith('--cwd=')) {
          const scoped = normalizeScopeDir(defaultScope, flag.slice('--cwd='.length));
          if (scoped !== null) callScope = scoped;
          cursor += 1;
        } else {
          cursor += 1;
        }
      }

      if (cursor >= tokens.length) continue;

      let scriptName = null;
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (tokens[cursor] === 'run' || tokens[cursor] === 'run-script') {
          cursor += 1;
          while (cursor < tokens.length && tokens[cursor].startsWith('-')) {
            cursor += 1;
          }
          if (cursor < tokens.length) {
            scriptName = tokens[cursor];
          }
        }
      } else if (cmd === 'yarn') {
        if (tokens[cursor] === 'run') {
          cursor += 1;
          if (cursor < tokens.length) {
            scriptName = tokens[cursor];
          }
        } else if (!YARN_BUILTINS.has(tokens[cursor]) && !tokens[cursor].startsWith('-')) {
          scriptName = tokens[cursor];
        }
      }

      if (scriptName && !hasPlaceholderToken(scriptName) && scriptName !== '--') {
        calls.push({
          manager: cmd,
          script: scriptName,
          scope: callScope,
        });
      }
    }
  }

  return { calls, endScope: currentScope };
}

function extractLastVerifiedMarker(line, inFrontmatter) {
  const trimmed = line.trim();

  // HTML comment: <!-- last-verified: YYYY-MM-DD -->
  const commentStart = trimmed.indexOf('<!--');
  if (commentStart !== -1) {
    const commentEnd = trimmed.indexOf('-->', commentStart + 4);
    if (commentEnd !== -1) {
      const inner = trimmed.slice(commentStart + 4, commentEnd).trim();
      if (/^last-verified\s*:/i.test(inner)) {
        const colonIdx = inner.indexOf(':');
        return inner.slice(colonIdx + 1).trim();
      }
    }
  }

  if (inFrontmatter) {
    if (/^last-verified\s*:/i.test(trimmed)) {
      const colonIdx = trimmed.indexOf(':');
      return unquoteYamlScalar(trimmed.slice(colonIdx + 1));
    }
    return null;
  }

  // Markdown metadata line: `last-verified: ...`, `- last-verified: ...`, `> last-verified: ...`, `**last-verified:** ...`
  let normalized = trimmed;
  if (normalized.startsWith('- ') || normalized.startsWith('* ') || normalized.startsWith('> ')) {
    normalized = normalized.slice(2).trim();
  }
  normalized = normalized.replace(/^\*\*last-verified:?\*\*(?:\s*:\s*|\s+)/i, 'last-verified: ');
  if (/^last-verified\s*:/i.test(normalized)) {
    const colonIdx = normalized.indexOf(':');
    return unquoteYamlScalar(normalized.slice(colonIdx + 1));
  }
  return null;
}

function parseIgnoreDirective(line) {
  const trimmed = line.trim();
  const idx = trimmed.indexOf('<!--');
  if (idx === -1) return null;
  const end = trimmed.indexOf('-->', idx + 4);
  if (end === -1) return null;
  const inner = trimmed.slice(idx + 4, end).trim();
  if (!inner.startsWith('instructions-drift:')) return null;
  const directive = inner.slice('instructions-drift:'.length).trim();
  if (directive === 'ignore-next-line' || directive.startsWith('ignore-next-line:') || directive.startsWith('ignore-next-line ')) {
    return 'ignore-next-line';
  }
  if (directive === 'ignore-line' || directive.startsWith('ignore-line:') || directive.startsWith('ignore-line ')) {
    return 'ignore-line';
  }
  if (directive === 'ignore-start' || directive.startsWith('ignore-start:') || directive.startsWith('ignore-start ')) {
    return 'ignore-start';
  }
  if (directive === 'ignore-end' || directive.startsWith('ignore-end:') || directive.startsWith('ignore-end ')) {
    return 'ignore-end';
  }
  return null;
}

function workflowHasNameOrJob(workflowMeta, candidate) {
  if (!workflowMeta || !candidate) return false;
  if (workflowMeta.name && workflowMeta.name === candidate) return true;
  if (workflowMeta.jobs.has(candidate)) return true;
  for (const job of workflowMeta.jobs.values()) {
    if (job.name && job.name === candidate) return true;
  }
  return false;
}

/**
 * Check workflow/job name citations appearing alongside a `.github/workflows/<file>.yml`
 * reference on the same line, e.g.:
 *   `.github/workflows/public-release-safety.yml` (`Current tree safety`)
 *   job `current-tree` in `.github/workflows/public-release-safety.yml`
 *   workflow `Public release safety` (`.github/workflows/public-release-safety.yml`)
 */
function checkWorkflowInlineCitations(line, workflowFilesOnLine, workflows, fileRel, lineNum, violations) {
  if (workflowFilesOnLine.length === 0) return;

  const patterns = [
    /\b(?:job|workflow)\s+`([^`]+)`/gi,
    /\b(?:job|workflow)\s+"([^"]+)"/gi,
    /\.ya?ml`\s*\(\s*`([^`]+)`\s*\)/gi,
    /`([^`]+)`\s*\(\s*`\.github\/workflows\/[^`]+\.ya?ml`\s*\)/gi,
  ];

  const citedNames = new Set();
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      const candidate = m[1].trim();
      if (candidate && !hasPlaceholderToken(candidate) && !candidate.startsWith('.github/')) {
        citedNames.add(candidate);
      }
    }
  }

  for (const cited of citedNames) {
    const matched = workflowFilesOnLine.some((wfFile) =>
      workflowHasNameOrJob(workflows.get(wfFile), cited)
    );
    if (!matched) {
      violations.push({
        rule: 'stale-workflow-job-ref',
        file: fileRel,
        line: lineNum,
        ref: cited,
        message: `Cited workflow/job name "${cited}" does not match workflow name or any job id/name in ${workflowFilesOnLine.map((f) => `.github/workflows/${f}`).join(', ')}.`,
      });
    }
  }
}

export function checkInstructionsDrift(options = {}) {
  const repoRoot = path.resolve(options.root || DEFAULT_REPO_ROOT);
  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    throw new Error(`Repository root directory does not exist: ${repoRoot}`);
  }
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const todayStr = options.today || new Date().toISOString().slice(0, 10);
  const parsedToday = parseStrictIsoDate(todayStr);
  if (!parsedToday) {
    throw new Error(`Invalid --today date "${todayStr}" (expected YYYY-MM-DD).`);
  }
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 0) {
    throw new Error(`Invalid --max-age-days "${maxAgeDays}" (expected non-negative integer).`);
  }

  const workflows = loadWorkflows(repoRoot);
  const packages = loadPackageJsons(repoRoot);
  const violations = [];
  const checkedFiles = [];
  const verifiedMarkers = [];

  const visited = new Set();
  const queue = [];

  for (const entry of ENTRY_FILES) {
    const abs = path.join(repoRoot, entry);
    if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
      queue.push({ relPath: entry, depth: 0 });
      visited.add(entry);
    }
  }

  while (queue.length > 0 && checkedFiles.length < MAX_FILES_TO_SCAN) {
    const { relPath: fileRel, depth } = queue.shift();
    const absPath = path.join(repoRoot, fileRel);
    if (!fs.existsSync(absPath)) continue;

    checkedFiles.push(fileRel);
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = content.split(/\r?\n/);

    const fileDefaultScope = defaultPackageScopeForFile(fileRel, packages);

    let inFrontmatter = lines.length > 0 && lines[0].trim() === '---';
    let inCodeFence = false;
    let fenceMarker = '';
    let fenceScope = fileDefaultScope;
    let ignoreBlockDepth = 0;
    let ignoreBlockStartLine = -1;
    let ignoreNextLine = false;

    for (let i = 0; i < lines.length; i += 1) {
      const lineNum = i + 1;
      const line = lines[i];
      const trimmed = line.trim();

      if (inFrontmatter) {
        if (i > 0 && (trimmed === '---' || trimmed === '...')) {
          inFrontmatter = false;
          continue;
        }
        const rawDate = extractLastVerifiedMarker(line, true);
        if (rawDate !== null) {
          validateFreshnessMarker(rawDate, fileRel, lineNum, parsedToday, maxAgeDays, verifiedMarkers, violations);
        }
        continue;
      }

      // Check ignore directives (outside code fences)
      if (!inCodeFence) {
        const directive = parseIgnoreDirective(line);
        if (directive === 'ignore-start') {
          ignoreBlockDepth += 1;
          if (ignoreBlockStartLine === -1) ignoreBlockStartLine = lineNum;
          continue;
        }
        if (directive === 'ignore-end') {
          if (ignoreBlockDepth > 0) {
            ignoreBlockDepth -= 1;
            if (ignoreBlockDepth === 0) ignoreBlockStartLine = -1;
          }
          continue;
        }
        if (directive === 'ignore-next-line') {
          ignoreNextLine = true;
          continue;
        }
        if (directive === 'ignore-line') {
          ignoreNextLine = false;
          continue;
        }
      }

      const lineIgnored = ignoreBlockDepth > 0 || ignoreNextLine;
      if (ignoreNextLine) {
        ignoreNextLine = false;
      }

      // Track fenced code blocks
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        const marker = trimmed.slice(0, 3);
        if (!inCodeFence) {
          inCodeFence = true;
          fenceMarker = marker;
          fenceScope = fileDefaultScope;
        } else if (marker === fenceMarker) {
          inCodeFence = false;
          fenceMarker = '';
          fenceScope = fileDefaultScope;
        }
        continue;
      }

      if (lineIgnored) {
        continue;
      }

      if (inCodeFence) {
        // Inside fenced code blocks: validate npm/pnpm/yarn scripts and explicit .github/workflows/ or .githooks/ paths.
        const { calls, endScope } = extractPackageScriptCalls(trimmed, fenceScope, fileDefaultScope);
        fenceScope = endScope;
        for (const call of calls) {
          validatePackageScriptCall(call, packages, fileRel, lineNum, violations);
        }

        const codeTokens = extractRepoPathTokensFromCode(trimmed);
        for (const tok of codeTokens) {
          if (tok.normalized.startsWith('.github/workflows/') || tok.normalized.startsWith('.githooks/')) {
            validateRepoPathToken(tok.normalized, repoRoot, workflows, fileRel, lineNum, violations);
          }
        }
        continue;
      }

      // 1. Freshness marker check (HTML comment or markdown metadata line)
      const rawDate = extractLastVerifiedMarker(line, false);
      if (rawDate !== null) {
        validateFreshnessMarker(rawDate, fileRel, lineNum, parsedToday, maxAgeDays, verifiedMarkers, violations);
      }

      // 2. Standalone `@FILE.md` include directive (e.g., CLAUDE.md -> @AGENTS.md)
      if (/^@[A-Za-z0-9._/-]+\.md$/.test(trimmed)) {
        const includeTarget = trimmed.slice(1);
        const resolved = resolveInsideRepo(repoRoot, fileRel, includeTarget);
        if (!resolved || !fs.existsSync(resolved.absPath)) {
          violations.push({
            rule: 'missing-include',
            file: fileRel,
            line: lineNum,
            ref: trimmed,
            message: `Included instruction file "${includeTarget}" does not exist.`,
          });
        } else if (!visited.has(resolved.relPath) && !isSkippedForTraversal(resolved.relPath)) {
          visited.add(resolved.relPath);
          queue.push({ relPath: resolved.relPath, depth });
        }
        continue;
      }

      const workflowFilesOnLine = [];

      // 3. Markdown links: [text](target)
      const links = extractMarkdownLinks(line);
      for (const link of links) {
        if (!link.target || isExternalOrNonRepoTarget(link.target)) continue;
        const withoutFrag = stripFragmentAndQuery(link.target);
        if (!withoutFrag || hasPlaceholderToken(withoutFrag)) continue;

        const resolved = resolveInsideRepo(repoRoot, fileRel, withoutFrag);
        if (!resolved) {
          violations.push({
            rule: 'missing-path',
            file: fileRel,
            line: lineNum,
            ref: link.target,
            message: `Markdown link "${link.target}" resolves outside the repository root.`,
          });
          continue;
        }

        if (!fs.existsSync(resolved.absPath)) {
          violations.push({
            rule: 'missing-path',
            file: fileRel,
            line: lineNum,
            ref: link.target,
            message: `Linked path "${resolved.relPath}" does not exist.`,
          });
          continue;
        }

        if (resolved.relPath.startsWith('.github/workflows/') && /\.ya?ml$/i.test(resolved.relPath)) {
          workflowFilesOnLine.push(path.posix.basename(resolved.relPath));
        }

        // Enqueue directly linked active markdown docs for bounded traversal
        if (
          depth < MAX_TRAVERSAL_DEPTH &&
          resolved.relPath.endsWith('.md') &&
          !visited.has(resolved.relPath) &&
          !isSkippedForTraversal(resolved.relPath) &&
          fs.lstatSync(resolved.absPath).isFile()
        ) {
          visited.add(resolved.relPath);
          queue.push({ relPath: resolved.relPath, depth: depth + 1 });
        }
      }

      // 4. Inline code spans: repo paths, package.json scripts, workflow/hook refs
      const spans = extractInlineCodeSpans(line);
      let lineScope = fileDefaultScope;
      for (const span of spans) {
        const trimmedSpan = span.trim();
        if (!trimmedSpan) continue;

        // Check npm/pnpm/yarn script calls in inline code
        const { calls, endScope } = extractPackageScriptCalls(trimmedSpan, lineScope, fileDefaultScope, {
          isInlineSpan: true,
        });
        lineScope = endScope;
        for (const call of calls) {
          validatePackageScriptCall(call, packages, fileRel, lineNum, violations);
        }

        // Check repo-relative paths in inline code
        const tokens = extractRepoPathTokensFromCode(trimmedSpan);
        for (const tok of tokens) {
          const exists = validateRepoPathToken(tok.normalized, repoRoot, workflows, fileRel, lineNum, violations);
          if (exists) {
            if (tok.normalized.startsWith('.github/workflows/') && /\.ya?ml$/i.test(tok.normalized)) {
              workflowFilesOnLine.push(path.posix.basename(tok.normalized));
            }
            if (
              depth < MAX_TRAVERSAL_DEPTH &&
              tok.normalized.endsWith('.md') &&
              !visited.has(tok.normalized) &&
              !isSkippedForTraversal(tok.normalized)
            ) {
              const absTarget = path.join(repoRoot, tok.normalized);
              if (fs.existsSync(absTarget) && fs.lstatSync(absTarget).isFile()) {
                visited.add(tok.normalized);
                queue.push({ relPath: tok.normalized, depth: depth + 1 });
              }
            }
          }
        }

        // Direct root-level markdown doc references in depth-0 instruction files (e.g. `VISION.md`, `ROADMAP.md`)
        if (
          depth === 0 &&
          /^[A-Z0-9][A-Za-z0-9._-]*\.md$/.test(trimmedSpan) &&
          !hasPlaceholderToken(trimmedSpan)
        ) {
          const absTarget = path.join(repoRoot, trimmedSpan);
          if (!fs.existsSync(absTarget)) {
            violations.push({
              rule: 'missing-path',
              file: fileRel,
              line: lineNum,
              ref: trimmedSpan,
              message: `Referenced root markdown file "${trimmedSpan}" does not exist.`,
            });
          } else if (
            !visited.has(trimmedSpan) &&
            !isSkippedForTraversal(trimmedSpan) &&
            fs.lstatSync(absTarget).isFile()
          ) {
            visited.add(trimmedSpan);
            queue.push({ relPath: trimmedSpan, depth: depth + 1 });
          }
        }
      }

      // 5. Workflow/job name citations on lines referencing a workflow file
      if (workflowFilesOnLine.length > 0) {
        checkWorkflowInlineCitations(line, workflowFilesOnLine, workflows, fileRel, lineNum, violations);
      }
    }

    if (ignoreBlockDepth > 0) {
      violations.push({
        rule: 'unclosed-ignore-block',
        file: fileRel,
        line: ignoreBlockStartLine,
        ref: '<!-- instructions-drift:ignore-start -->',
        message: `Unclosed instructions-drift:ignore-start block (opened at line ${ignoreBlockStartLine}).`,
      });
    }
  }

  return {
    status: violations.length === 0 ? 'pass' : 'fail',
    root: repoRoot,
    today: parsedToday.iso,
    maxAgeDays,
    checkedFiles,
    workflowCount: workflows.size,
    packageCount: packages.size,
    verifiedMarkers,
    violations,
  };
}

function validateRepoPathToken(normalizedPath, repoRoot, workflows, fileRel, lineNum, violations) {
  const absPath = path.resolve(repoRoot, normalizedPath);
  const relBack = path.relative(repoRoot, absPath);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) {
    violations.push({
      rule: 'missing-path',
      file: fileRel,
      line: lineNum,
      ref: normalizedPath,
      message: `Path "${normalizedPath}" resolves outside the repository root.`,
    });
    return false;
  }

  if (normalizedPath.startsWith('.github/workflows/') && /\.ya?ml$/i.test(normalizedPath)) {
    const wfFile = path.posix.basename(normalizedPath);
    if (!workflows.has(wfFile)) {
      violations.push({
        rule: 'stale-workflow-ref',
        file: fileRel,
        line: lineNum,
        ref: normalizedPath,
        message: `Referenced GitHub Actions workflow "${normalizedPath}" does not exist.`,
      });
      return false;
    }
    return true;
  }

  if (normalizedPath.startsWith('.githooks/')) {
    if (!fs.existsSync(absPath)) {
      violations.push({
        rule: 'stale-hook-ref',
        file: fileRel,
        line: lineNum,
        ref: normalizedPath,
        message: `Referenced git hook "${normalizedPath}" does not exist.`,
      });
      return false;
    }
    return true;
  }

  if (!fs.existsSync(absPath)) {
    violations.push({
      rule: 'missing-path',
      file: fileRel,
      line: lineNum,
      ref: normalizedPath,
      message: `Referenced path "${normalizedPath}" does not exist.`,
    });
    return false;
  }
  return true;
}

function validatePackageScriptCall(call, packages, fileRel, lineNum, violations) {
  const pkg = packages.get(call.scope);
  if (!pkg) {
    violations.push({
      rule: 'invalid-npm-script',
      file: fileRel,
      line: lineNum,
      ref: `${call.manager} run ${call.script}`,
      message: `No package.json found for scope "${call.scope || '.'}" when validating "${call.manager} run ${call.script}".`,
    });
    return;
  }
  if (!pkg.scripts.has(call.script)) {
    violations.push({
      rule: 'invalid-npm-script',
      file: fileRel,
      line: lineNum,
      ref: `${call.manager} run ${call.script}`,
      message: `Script "${call.script}" does not exist in ${pkg.relPath}.`,
    });
  }
}

function validateFreshnessMarker(rawDate, fileRel, lineNum, parsedToday, maxAgeDays, verifiedMarkers, violations) {
  const parsed = parseStrictIsoDate(rawDate);
  if (!parsed) {
    violations.push({
      rule: 'malformed-last-verified',
      file: fileRel,
      line: lineNum,
      ref: rawDate,
      message: `Malformed last-verified marker "${rawDate}" (expected YYYY-MM-DD).`,
    });
    return;
  }
  const ageDays = Math.floor((parsedToday.utcMs - parsed.utcMs) / 86_400_000);
  verifiedMarkers.push({
    file: fileRel,
    line: lineNum,
    date: parsed.iso,
    ageDays,
  });
  if (ageDays > maxAgeDays) {
    violations.push({
      rule: 'stale-last-verified',
      file: fileRel,
      line: lineNum,
      ref: parsed.iso,
      message: `last-verified date ${parsed.iso} is ${ageDays} days old (exceeds max age of ${maxAgeDays} days as of ${parsedToday.iso}).`,
    });
  }
}

export function formatReport(result) {
  if (result.status === 'pass') {
    return (
      `PASS instructions-drift (${result.checkedFiles.length} doc files, ` +
      `${result.workflowCount} workflows, ${result.packageCount} package.json files, ` +
      `${result.verifiedMarkers.length} freshness markers checked; 0 violations).`
    );
  }
  const lines = [
    `FAIL instructions-drift (${result.violations.length} violation(s) across ${result.checkedFiles.length} doc files):`,
  ];
  for (const v of result.violations) {
    lines.push(`  - [${v.rule}] ${v.file}:${v.line} (${v.ref}): ${v.message}`);
  }
  return lines.join('\n');
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    today: null,
    maxAgeDays: DEFAULT_MAX_AGE_DAYS,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --root <dir>.');
      }
      opts.root = path.resolve(next);
      i += 1;
    } else if (arg === '--today') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --today YYYY-MM-DD.');
      }
      opts.today = next;
      i += 1;
    } else if (arg === '--max-age-days') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --max-age-days <n>.');
      }
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid --max-age-days value "${next}" (expected non-negative integer).`);
      }
      opts.maxAgeDays = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      'Usage: node scripts/release/check-instructions-drift.mjs [--root <dir>] [--today YYYY-MM-DD] [--max-age-days <n>] [--json]'
    );
    return 0;
  }
  const result = checkInstructionsDrift({
    root: opts.root,
    today: opts.today || undefined,
    maxAgeDays: opts.maxAgeDays,
  });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.status === 'pass') {
    console.log(formatReport(result));
  } else {
    console.error(formatReport(result));
  }
  return result.status === 'pass' ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`instructions-drift error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
