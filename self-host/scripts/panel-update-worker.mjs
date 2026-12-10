#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_VERSION = /^[0-9A-Za-z._-]{1,64}$/;
const VALID_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function runPsql(sql) {
  return execFileSync(
    "psql",
    ["-q", "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
    { encoding: "utf8", env: process.env },
  ).trim();
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function claim() {
  // Recover stale running jobs older than 30 minutes if a previous updater process crashed.
  runPsql(`
    update public.self_host_panel_updates
    set status = 'failed',
        finished_at = now(),
        error_message = 'Marked failed after updater stalled for more than 30 minutes.'
    where status = 'running'
      and started_at < now() - interval '30 minutes';
  `);
  const row = runPsql(`
    with next_req as (
      select id, target_version
      from public.self_host_panel_updates
      where status = 'requested'
      order by requested_at asc
      limit 1
      for update skip locked
    )
    update public.self_host_panel_updates u
    set status = 'running', started_at = now()
    from next_req
    where u.id = next_req.id
    returning u.id::text || ' ' || u.target_version;
  `);
  if (!row) return;
  const firstLine = row
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return;
  const [id, version] = firstLine.split(/\s+/);
  if (VALID_UUID.test(id || "") && VALID_VERSION.test(version || "")) {
    process.stdout.write(`${id} ${version}\n`);
  } else if (VALID_UUID.test(id || "")) {
    finish(id, "failed", "Invalid target version.");
  }
}

function finish(id, status, message = "") {
  if (!VALID_UUID.test(id || "")) throw new Error("Invalid update id.");
  if (status !== "succeeded" && status !== "failed") {
    throw new Error("Status must be succeeded or failed.");
  }
  const errSql = status === "failed" ? sqlLiteral(message.slice(0, 500) || "Update failed.") : "null";
  runPsql(`
    update public.self_host_panel_updates
    set status = ${sqlLiteral(status)},
        finished_at = now(),
        error_message = ${errSql}
    where id = ${sqlLiteral(id)}::uuid;
  `);
}

function backupSchedule() {
  const raw = runPsql(`
    select coalesce(backup_schedule::text, '')
    from public.self_host_operator_settings
    where operator_id = 'hivra-local-operator'
    limit 1;
  `);
  if (!raw) return;
  const parsed = JSON.parse(raw);
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(parsed?.time || ""));
  if (!match) return;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const weekday = parsed?.frequency === "weekly" && Number.isInteger(parsed?.weekday) && parsed.weekday >= 0 && parsed.weekday <= 6 ? String(parsed.weekday) : "*";
  const keep = Number.isInteger(parsed?.keep) && parsed.keep >= 1 && parsed.keep <= 365 ? parsed.keep : 14;
  process.stdout.write(`${minute} ${hour} ${weekday} ${keep}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "claim") claim();
    else if (cmd === "finish") finish(rest[0], rest[1], rest.slice(2).join(" "));
    else if (cmd === "backup-schedule") backupSchedule();
    else {
      process.stderr.write("Usage: panel-update-worker.mjs <claim|finish <id> <succeeded|failed> [msg]|backup-schedule>\n");
      process.exitCode = 2;
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
