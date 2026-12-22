#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ZERO_SHA = /^0+$/;
const MIGRATION_NAME_RE = /^\d{14}_.+\.sql$/;

function die(lines, exitCode = 1) {
  for (const line of lines) {
    console.error(line);
  }
  process.exit(exitCode);
}

function sanitizedGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_PREFIX;
  return env;
}

function git(repoRoot, args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    env: sanitizedGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function parseArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--base" || arg === "--head") {
      const value = argv[index + 1];
      if (!value) {
        die([`Missing value for ${arg}.`]);
      }
      parsed[arg.slice(2)] = value;
      index += 1;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/check-supabase-migration-hygiene.cjs --base <sha> --head <sha>",
          "",
          "Fails if an existing migration under dashboard/supabase/migrations was modified, deleted, or renamed.",
          "Also validates migration filename format and duplicate timestamp prefixes.",
        ].join("\n"),
      );
      process.exit(0);
    }

    die([`Unknown argument: ${arg}`]);
  }

  return parsed;
}

function resolveRange(repoRoot, parsed) {
  let base = parsed.base || process.env.MIGRATION_BASE_SHA || "";
  const head = parsed.head || process.env.MIGRATION_HEAD_SHA || "HEAD";

  if (!base) {
    die([
      "Missing migration diff base.",
      "Pass --base <sha> --head <sha>, or set MIGRATION_BASE_SHA and MIGRATION_HEAD_SHA.",
    ]);
  }

  if (ZERO_SHA.test(base)) {
    base = EMPTY_TREE_SHA;
  } else {
    git(repoRoot, ["rev-parse", "--verify", base]);
  }

  git(repoRoot, ["rev-parse", "--verify", head]);

  return { base: resolveMergeBase(repoRoot, base, head), head };
}

// Diff from the point where head branched off base (three-dot semantics), so
// commits that landed on base after the branch point are not reported as
// changes in head. The empty tree has no history and is used as-is.
function resolveMergeBase(repoRoot, base, head) {
  if (base === EMPTY_TREE_SHA) {
    return base;
  }

  try {
    return git(repoRoot, ["merge-base", base, head]);
  } catch (error) {
    die([
      `Cannot find a merge base for migration diff ${base}...${head}.`,
      "The histories are unrelated or incomplete; CI must check out with fetch-depth: 0.",
      String(error.stderr || error.message).trim(),
    ]);
  }
}

function validateCurrentMigrations(migrationsDir) {
  const files = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();

  const errors = [];
  const timestamps = new Map();

  for (const file of files) {
    if (!MIGRATION_NAME_RE.test(file)) {
      errors.push(
        `Invalid migration filename: ${file}. Expected format YYYYMMDDHHMMSS_description.sql`,
      );
      continue;
    }

    const timestamp = file.slice(0, 14);
    if (timestamps.has(timestamp)) {
      errors.push(
        `Duplicate migration timestamp prefix ${timestamp}: ${timestamps.get(timestamp)} and ${file}`,
      );
      continue;
    }

    timestamps.set(timestamp, file);
  }

  if (errors.length > 0) {
    die(["Supabase migration hygiene check failed:", ...errors]);
  }
}

function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth += 1; i += 2; }
        else if (sql[i] === "*" && sql[i + 1] === "/") { depth -= 1; i += 2; }
        else { i += 1; }
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      out += "''";
      i += 1;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "$") {
      const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end >= 0) {
          out += " $$ ";
          i = end + tag.length;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

const stripSqlComments = stripSqlCommentsAndLiterals;

function stripParenthesizedLists(text) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

function extractRevokeClauses(strippedSqls) {
  const clauses = [];
  for (const sql of strippedSqls) {
    for (const rawStmt of sql.split(";")) {
      const stmt = rawStmt.trim();
      if (!stmt) continue;
      const prefixMatch = /^revoke\s+(all(?:\s+privileges)?|execute)\s+on\s+/i.exec(stmt);
      if (!prefixMatch) continue;
      const afterOn = stmt.slice(prefixMatch[0].length);
      const fromMatches = [...afterOn.matchAll(/\bfrom\b/gi)];
      if (fromMatches.length === 0) continue;
      const lastFrom = fromMatches[fromMatches.length - 1];
      const targets = afterOn.slice(0, lastFrom.index).trim();
      const grantees = afterOn
        .slice(lastFrom.index + lastFrom[0].length)
        .replace(/\b(?:cascade|restrict)\s*$/i, "")
        .trim();
      if (!targets || !grantees) continue;
      clauses.push({
        privilege: prefixMatch[1].toLowerCase().startsWith("all") ? "all" : "execute",
        targets,
        grantees,
      });
    }
  }
  return clauses;
}

const NON_TABLE_REVOKE_PREFIX_RE =
  /^(?:function|procedure|routine|sequence|schema|database|domain|foreign|language|large\s+object|parameter|tablespace|type|all)\b/i;

function matchPublicObjectName(entry, objName) {
  const trimmed = entry.trim();
  if (!trimmed) return false;
  const match = /^(?:(?:"?public"?)\.)?"?([a-z0-9_]+)"?$/i.exec(trimmed);
  return Boolean(match && match[1].toLowerCase() === objName);
}

function revokeTargetsObject(targets, objName, kind) {
  if (kind === "table") {
    if (/^all\s+tables\s+in\s+schema\s+(?:"?public"?)(?:\s|$)/i.test(targets)) {
      return true;
    }
    if (NON_TABLE_REVOKE_PREFIX_RE.test(targets)) {
      return false;
    }
    const listText = targets.replace(/^table\s+/i, "").trim();
    return listText.split(",").some((entry) => matchPublicObjectName(entry, objName));
  }

  if (kind === "procedure") {
    if (/^all\s+(?:procedures|routines)\s+in\s+schema\s+(?:"?public"?)(?:\s|$)/i.test(targets)) {
      return true;
    }
    const procPrefix = /^(?:procedure|routine)\s+/i.exec(targets);
    if (!procPrefix) {
      return false;
    }
    const listText = stripParenthesizedLists(targets.slice(procPrefix[0].length));
    return listText.split(",").some((entry) => matchPublicObjectName(entry, objName));
  }

  if (/^all\s+(?:functions|routines)\s+in\s+schema\s+(?:"?public"?)(?:\s|$)/i.test(targets)) {
    return true;
  }
  const funcPrefix = /^(?:function|routine)\s+/i.exec(targets);
  if (!funcPrefix) {
    return false;
  }
  const listText = stripParenthesizedLists(targets.slice(funcPrefix[0].length));
  return listText.split(",").some((entry) => matchPublicObjectName(entry, objName));
}

function validateAddedMigrationApiGrants(filename, sql, laterStrippedSqls = []) {
  if (/--\s*allow-api-role-grant\s*:\s*\S+/i.test(sql)) {
    return [];
  }
  const stripped = stripSqlCommentsAndLiterals(sql);
  const allStripped = [stripped, ...laterStrippedSqls];
  const violations = [];

  // (d) Explicit GRANT ... TO ... anon|authenticated|public
  const statements = stripped.split(";");
  const explicitApiGrants = [];
  for (const rawStmt of statements) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;
    const grantMatch = /^(?:grant\b|alter\s+default\s+privileges\b[^;]*\bgrant\b)([\s\S]*)$/i.exec(stmt);
    if (!grantMatch) continue;
    const afterGrant = grantMatch[1]
      .replace(/\b(?:with\s+(?:grant|admin|inherit|set)\s+option|granted\s+by\b[\s\S]*)$/i, "")
      .trim();
    const toMatches = [...afterGrant.matchAll(/\bto\b/gi)];
    if (toMatches.length === 0) continue;
    const lastTo = toMatches[toMatches.length - 1];
    const grantees = afterGrant.slice(lastTo.index + lastTo[0].length);
    const matchedRoles = [...new Set(
      [...grantees.matchAll(/\b(anon|authenticated|public)\b/gi)].map((m) => m[1].toLowerCase())
    )];
    if (matchedRoles.length > 0) {
      explicitApiGrants.push(matchedRoles.join(", "));
    }
  }
  if (explicitApiGrants.length > 0) {
    violations.push(
      `Added migration ${filename} explicitly grants privileges to API role(s) (${[...new Set(explicitApiGrants)].join(", ")}). ` +
        `Restrict grants to service_role, or annotate with "-- allow-api-role-grant: <reason>" when API role access is intentional.`
    );
  }

  const createdTables = [...stripped.matchAll(/\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:(?:"?([a-z0-9_]+)"?)\.)?"?([a-z0-9_]+)"?/gi)]
    .filter((m) => !m[1] || m[1].toLowerCase() === "public")
    .map((m) => m[2].toLowerCase());
  const createdRoutines = [...stripped.matchAll(/\bcreate\s+(?:or\s+replace\s+)?(function|procedure)\s+(?:(?:"?([a-z0-9_]+)"?)\.)?"?([a-z0-9_]+)"?/gi)]
    .filter((m) => !m[2] || m[2].toLowerCase() === "public")
    .map((m) => ({ kind: m[1].toLowerCase(), name: m[3].toLowerCase() }));

  if (createdTables.length === 0 && createdRoutines.length === 0) {
    return violations;
  }

  const revokeClauses = extractRevokeClauses(allStripped);

  const isRevoked = (objName, kind) => {
    const matching = revokeClauses.filter((clause) => {
      if (kind === "table" && clause.privilege !== "all") return false;
      return revokeTargetsObject(clause.targets, objName, kind);
    });
    const revPublic = matching.some((c) => /\bpublic\b/i.test(c.grantees));
    const revAnon = matching.some((c) => /\banon\b/i.test(c.grantees));
    const revAuth = matching.some((c) => /\bauthenticated\b/i.test(c.grantees));
    return revPublic && revAnon && revAuth;
  };

  const uniqueRoutines = new Map();
  for (const routine of createdRoutines) {
    uniqueRoutines.set(`${routine.kind}:${routine.name}`, routine);
  }

  const remainingTargets = [
    ...[...new Set(createdTables)].filter((t) => !isRevoked(t, "table")).map((t) => `table public.${t}`),
    ...[...uniqueRoutines.values()]
      .filter((r) => !isRevoked(r.name, r.kind))
      .map((r) => `${r.kind} public.${r.name}`),
  ];
  if (remainingTargets.length > 0) {
    violations.push(
      `Added migration ${filename} creates ${remainingTargets.join(", ")} without revoking anon/authenticated grants (explicit REVOKE ALL ... FROM public, anon, authenticated required). Add explicit ` +
        `"revoke all on <object> from public, anon, authenticated; grant ... to service_role;" (or annotate with "-- allow-api-role-grant: <reason>" when public API access is intentional).`,
    );
  }

  return violations;
}

function validateAddedMigrationSecurityHardening(filename, sql, laterStrippedSqls = []) {
  const stripped = stripSqlCommentsAndLiterals(sql);
  const allStripped = [stripped, ...laterStrippedSqls];
  const statements = stripped.split(";");
  const violations = [];

  // (a) Every created public table must enable Row Level Security
  if (!/--\s*allow-no-rls\s*:\s*\S+/i.test(sql)) {
    const createdTables = [
      ...new Set(
        [...stripped.matchAll(/\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:(?:"?([a-z0-9_]+)"?)\.)?"?([a-z0-9_]+)"?/gi)]
          .filter((m) => !m[1] || m[1].toLowerCase() === "public")
          .map((m) => m[2].toLowerCase())
      ),
    ];

    const missingRls = createdTables.filter((table) => {
      const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const enableRlsRe = new RegExp(
        `\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:(?:"?public"?)\\.)?"?${escaped}"?(?=\\s|$)[^;]*\\benable\\s+row\\s+level\\s+security\\b`,
        "i"
      );
      return !allStripped.some((s) => enableRlsRe.test(s));
    });

    if (missingRls.length > 0) {
      violations.push(
        `Added migration ${filename} creates ${missingRls.map((t) => `table public.${t}`).join(", ")} without ENABLE ROW LEVEL SECURITY. ` +
          `Add "alter table public.<table> enable row level security;" (or annotate with "-- allow-no-rls: <reason>").`
      );
    }
  }

  // (b) Every newly created function/procedure (both SECURITY INVOKER and SECURITY DEFINER),
  // any ALTER FUNCTION|PROCEDURE|ROUTINE ... SECURITY DEFINER, and any unpinning clause
  // (RESET search_path|ALL, SET search_path = DEFAULT|TO DEFAULT|FROM CURRENT) must
  // explicitly pin a non-DEFAULT SET search_path.
  if (!/--\s*allow-mutable-search-path\s*:\s*\S+/i.test(sql)) {
    const unpinnedFunctions = [];
    for (let stmtIdx = 0; stmtIdx < statements.length; stmtIdx += 1) {
      const stmt = statements[stmtIdx].trim();
      if (!stmt) continue;
      const createFnMatch = /\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure)\s+(?:(?:"?([a-z0-9_]+)"?)\.)?"?([a-z0-9_]+)"?/i.exec(stmt);
      const isUnpin = /\b(?:reset\s+(?:search_path|all)|set\s+search_path\s*(?:(?:=|\bto\b)\s*default|\bfrom\s+current))\b/i.test(stmt);
      const alterMutableMatch = !createFnMatch && (/\bsecurity\s+definer\b/i.test(stmt) || isUnpin)
        ? /\balter\s+(?:function|procedure|routine)\s+(?:(?:"?([a-z0-9_]+)"?)\.)?"?([a-z0-9_]+)"?/i.exec(stmt)
        : null;
      const fnMatch = createFnMatch || alterMutableMatch;
      if (!fnMatch) continue;
      if (!isUnpin && /\bset\s+search_path\s*(?:=|\bto\b)(?!\s*default\b)/i.test(stmt)) {
        continue;
      }

      const schema = (fnMatch[1] || "public").toLowerCase();
      if (schema === "pg_catalog" || schema === "information_schema") continue;
      const name = fnMatch[2].toLowerCase();
      const escapedSchema = schema.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const alterPinRe = new RegExp(
        `\\balter\\s+(?:function|procedure|routine)\\s+(?:${schema === "public" ? `(?:(?:"?${escapedSchema}"?)\\.)?` : `(?:"?${escapedSchema}"?)\\.`}"?${escapedName}"?)(?=\\s*\\(|\\s)[^;]*\\bset\\s+search_path\\s*(?:=|\\bto\\b)(?!\\s*default\\b)`,
        "i"
      );
      const subsequentStripped = [statements.slice(stmtIdx + 1).join(";"), ...laterStrippedSqls];
      if (!subsequentStripped.some((s) => alterPinRe.test(s))) {
        unpinnedFunctions.push(`${schema}.${name}`);
      }
    }

    if (unpinnedFunctions.length > 0) {
      violations.push(
        `Added migration ${filename} defines function(s) ${[...new Set(unpinnedFunctions)].join(", ")} without SET search_path. ` +
          `Add "set search_path = ''" or "set search_path = pg_catalog, pg_temp" (or annotate with "-- allow-mutable-search-path: <reason>").`
      );
    }
  }

  // (c) Every created public view must set security_invoker = true
  if (!/--\s*allow-security-definer-view\s*:\s*\S+/i.test(sql)) {
    const definerViews = [];
    for (const rawStmt of statements) {
      const stmt = rawStmt.trim();
      if (!stmt) continue;
      const viewMatch = /\bcreate\s+(?:or\s+replace\s+)?view\s+(?:(?:"?([a-z0-9_]+)"?)\.)?"?([a-z0-9_]+)"?/i.exec(stmt);
      if (!viewMatch) continue;
      if (viewMatch[1] && viewMatch[1].toLowerCase() !== "public") continue;
      const viewName = viewMatch[2].toLowerCase();
      if (/\bwith\s*\([^)]*\bsecurity_invoker\s*=\s*(?:true|on|1)\b/i.test(stmt)) {
        continue;
      }
      const escaped = viewName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const alterViewRe = new RegExp(
        `\\balter\\s+view\\s+(?:if\\s+exists\\s+)?(?:(?:"?public"?)\\.)?"?${escaped}"?(?=\\s|$)[^;]*\\bset\\s*\\([^)]*\\bsecurity_invoker\\s*=\\s*(?:true|on|1)\\b`,
        "i"
      );
      if (!allStripped.some((s) => alterViewRe.test(s))) {
        definerViews.push(`view public.${viewName}`);
      }
    }

    if (definerViews.length > 0) {
      violations.push(
        `Added migration ${filename} creates ${[...new Set(definerViews)].join(", ")} without security_invoker = true. ` +
          `Add "with (security_invoker = true)" or "alter view public.<view> set (security_invoker = true);" (or annotate with "-- allow-security-definer-view: <reason>").`
      );
    }
  }

  return violations;
}

function parseNameStatus(output) {
  if (!output) {
    return [];
  }

  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const dashboardRoot = path.resolve(__dirname, "..");
  const repoRoot = git(dashboardRoot, ["rev-parse", "--show-toplevel"]);
  const migrationsDir = path.join(dashboardRoot, "supabase", "migrations");
  const migrationsPath = path.relative(repoRoot, migrationsDir).replace(/\\/g, "/");

  validateCurrentMigrations(migrationsDir);

  const { base, head } = resolveRange(repoRoot, parsed);
  const diffOutput = git(repoRoot, [
    "diff",
    "--name-status",
    "--find-renames",
    `${base}`,
    `${head}`,
    "--",
    migrationsPath,
  ]);

  const changes = parseNameStatus(diffOutput);
  const violations = [];

  const addedEntries = [];
  for (const fields of changes) {
    if (fields[0][0] === "A") {
      const addedPath = fields[1];
      const addedName = path.basename(addedPath);
      if (MIGRATION_NAME_RE.test(addedName)) {
        const addedSql = git(repoRoot, ["show", `${head}:${addedPath}`]);
        addedEntries.push({ addedName, addedSql, stripped: stripSqlComments(addedSql) });
      }
    }
  }
  addedEntries.sort((a, b) => a.addedName.localeCompare(b.addedName));

  for (const fields of changes) {
    const status = fields[0];
    const kind = status[0];

    if (kind === "A") {
      const addedPath = fields[1];
      const addedName = path.basename(addedPath);
      if (!MIGRATION_NAME_RE.test(addedName)) {
        violations.push(
          `Added migration has invalid filename: ${addedName}. Expected format YYYYMMDDHHMMSS_description.sql`,
        );
      } else {
        const idx = addedEntries.findIndex((e) => e.addedName === addedName);
        const laterStripped = idx >= 0 ? addedEntries.slice(idx + 1).map((e) => e.stripped) : [];
        const grantViolations = validateAddedMigrationApiGrants(addedName, addedEntries[idx].addedSql, laterStripped);
        const securityViolations = validateAddedMigrationSecurityHardening(addedName, addedEntries[idx].addedSql, laterStripped);
        violations.push(...grantViolations, ...securityViolations);
      }
      continue;
    }

    if (kind === "R") {
      violations.push(
        `Existing migration was renamed: ${fields[1]} -> ${fields[2]}. Migrations must be append-only.`,
      );
      continue;
    }

    if (kind === "M") {
      violations.push(
        `Existing migration was modified: ${fields[1]}. Create a new migration instead of editing history.`,
      );
      continue;
    }

    if (kind === "D") {
      violations.push(
        `Existing migration was deleted: ${fields[1]}. Migrations must be append-only.`,
      );
      continue;
    }

    violations.push(
      `Unsupported migration change detected (${status}): ${fields.slice(1).join(" -> ")}`,
    );
  }

  if (violations.length > 0) {
    die([
      "Supabase migration hygiene check failed:",
      ...violations,
      "",
      "Allowed change:",
      "  - add a brand-new migration file under dashboard/supabase/migrations",
      "",
      "Disallowed changes:",
      "  - modify, rename, or delete an existing migration",
    ]);
  }

  console.log(
    `Supabase migration hygiene check passed for ${migrationsPath} (${base}...${head}).`,
  );
}

module.exports = {
  stripSqlCommentsAndLiterals,
  validateAddedMigrationApiGrants,
  validateAddedMigrationSecurityHardening,
};

if (require.main === module) {
  main();
}
