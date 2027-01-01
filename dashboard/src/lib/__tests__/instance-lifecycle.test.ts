import {
  ALLOWED_TRANSITIONS,
  buildClearedArchivePointerPatch,
  buildInstanceLifecyclePatch,
  canTransitionInstanceLifecycle,
  getLifecycleStateForStatus,
  isInstanceProvisioningDisabled,
  isPausedLifecycleState,
} from "@/lib/instance-lifecycle";

describe("instance lifecycle helpers", () => {
  const originalDisabled = process.env.HERMES_PROVISIONING_DISABLED;
  const originalReason = process.env.HERMES_PROVISIONING_DISABLED_REASON;

  afterEach(() => {
    process.env.HERMES_PROVISIONING_DISABLED = originalDisabled;
    process.env.HERMES_PROVISIONING_DISABLED_REASON = originalReason;
  });

  it("maps current legacy statuses into v2 lifecycle states without changing public status strings", () => {
    expect(getLifecycleStateForStatus("provisioning")).toBe("provisioning");
    expect(getLifecycleStateForStatus("redeploying")).toBe("provisioning");
    expect(getLifecycleStateForStatus("running")).toBe("active");
    expect(getLifecycleStateForStatus("stopped")).toBe("paused");
    expect(getLifecycleStateForStatus("error")).toBe("failed");
    expect(getLifecycleStateForStatus("failed")).toBe("failed");
    expect(getLifecycleStateForStatus("deleted")).toBe("deleted");
    expect(getLifecycleStateForStatus("unknown")).toBe("failed");
  });

  it("builds compatible status updates with canonical lifecycle metadata", () => {
    // Transition to active also clears any pending auto-deletion schedule —
    // resuming a suspended agent is the explicit signal that the user wants
    // to keep it. See stale-suspended-sweep for the producer side.
    expect(
      buildInstanceLifecyclePatch("running", {
        now: "2026-04-24T12:00:00.000Z",
      })
    ).toEqual({
      status: "running",
      lifecycle_state: "active",
      scheduled_deletion_at: null,
      paused_reason: null,
      last_lifecycle_transition_at: "2026-04-24T12:00:00.000Z",
      updated_at: "2026-04-24T12:00:00.000Z",
    });

    expect(
      buildInstanceLifecyclePatch("deleted", {
        now: "2026-04-24T12:00:00.000Z",
      })
    ).toEqual({
      status: "deleted",
      lifecycle_state: "deleted",
      deleted_at: "2026-04-24T12:00:00.000Z",
      paused_reason: null,
      last_lifecycle_transition_at: "2026-04-24T12:00:00.000Z",
      updated_at: "2026-04-24T12:00:00.000Z",
    });
  });

  it("does not clear scheduled_deletion_at on non-active transitions", () => {
    // We only clear on transition to active (the unambiguous "user wants this"
    // signal). For other transitions we leave the column alone so the sweeper's
    // schedule, if any, stays in effect.
    expect(
      buildInstanceLifecyclePatch("stopped", {
        now: "2026-04-24T12:00:00.000Z",
      })
    ).toEqual({
      status: "stopped",
      lifecycle_state: "paused",
      paused_reason: null,
      last_lifecycle_transition_at: "2026-04-24T12:00:00.000Z",
      updated_at: "2026-04-24T12:00:00.000Z",
    });

    expect(
      buildInstanceLifecyclePatch("provisioning", {
        now: "2026-04-24T12:00:00.000Z",
      })
    ).toEqual({
      status: "provisioning",
      lifecycle_state: "provisioning",
      paused_reason: null,
      last_lifecycle_transition_at: "2026-04-24T12:00:00.000Z",
      updated_at: "2026-04-24T12:00:00.000Z",
    });
  });

  it("keeps deleted as a terminal lifecycle state", () => {
    expect(canTransitionInstanceLifecycle("provisioning", "active")).toBe(true);
    expect(canTransitionInstanceLifecycle("active", "paused")).toBe(true);
    expect(canTransitionInstanceLifecycle("active", "deleted")).toBe(true);
    expect(canTransitionInstanceLifecycle("deleted", "active")).toBe(false);
  });

  it("flags only lifecycle_state='paused' as intentionally paused, treating null/unknown as live", () => {
    // Every pause reason (inactivity / capacity_pressure / dormant_reclaimed /
    // ram_cap_hit) lands the row in lifecycle_state='paused', so the single
    // 'paused' check covers them all. NULL/unknown must be live so legacy rows
    // (and freshly-running boxes) are still probed/redeployed.
    expect(isPausedLifecycleState("paused")).toBe(true);
    expect(isPausedLifecycleState("active")).toBe(false);
    expect(isPausedLifecycleState("suspended")).toBe(false);
    expect(isPausedLifecycleState("provisioning")).toBe(false);
    expect(isPausedLifecycleState(null)).toBe(false);
    expect(isPausedLifecycleState(undefined)).toBe(false);
    expect(isPausedLifecycleState("")).toBe(false);
  });

  it("clears the cold-storage pointer on a confirmed-live restore", () => {
    // Regression: archive_uri is written only alongside lifecycle_state=
    // 'cold_archived', and every reader filters on cold_archived/
    // pending_deletion. A restored-then-re-paused row kept the stale pointer,
    // so the archive cron's `archive_uri IS NULL` filter could never select it
    // again and it held its thin-pool disk forever (25 rows by 2026-09-17).
    expect(buildClearedArchivePointerPatch()).toEqual({
      archive_uri: null,
      archive_sha256: null,
      archive_size_bytes: null,
      archived_at: null,
    });
  });

  it("keeps archive_count when clearing the pointer", () => {
    // archive_count is a lifetime counter that the archive write increments;
    // clearing it would misreport how many times the instance was archived.
    expect(buildClearedArchivePointerPatch()).not.toHaveProperty("archive_count");
  });

  it("supports a global admin provisioning kill switch", () => {
    process.env.HERMES_PROVISIONING_DISABLED = "true";
    process.env.HERMES_PROVISIONING_DISABLED_REASON = "maintenance window";

    expect(isInstanceProvisioningDisabled()).toEqual({
      disabled: true,
      reason: "maintenance window",
    });
  });

  it("keeps the database's lifecycle watch list in step with ALLOWED_TRANSITIONS", () => {
    const fs = jest.requireActual("fs") as typeof import("fs");
    const path = jest.requireActual("path") as typeof import("path");
    const stripSqlComments = (raw: string): string => {
      let out = "";
      let i = 0;
      while (i < raw.length) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (ch === "'") {
          out += ch;
          i += 1;
          while (i < raw.length) {
            out += raw[i];
            if (raw[i] === "'" && raw[i + 1] === "'") {
              out += raw[i + 1];
              i += 2;
              continue;
            }
            if (raw[i] === "'") {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (ch === "-" && next === "-") {
          while (i < raw.length && raw[i] !== "\n") i += 1;
          continue;
        }
        if (ch === "/" && next === "*") {
          let depth = 1;
          i += 2;
          while (i < raw.length && depth > 0) {
            if (raw[i] === "/" && raw[i + 1] === "*") {
              depth += 1;
              i += 2;
            } else if (raw[i] === "*" && raw[i + 1] === "/") {
              depth -= 1;
              i += 2;
            } else {
              i += 1;
            }
          }
          out += " ";
          continue;
        }
        out += ch;
        i += 1;
      }
      return out;
    };

    const migrationsDir = path.join(__dirname, "../../../supabase/migrations");
    const migrationFiles = fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const fnHeaderRe =
      /create\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\.)?"?hermes_instance_lifecycle_allowed"?\b/gi;
    const fnDefRe =
      /create\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\.)?"?hermes_instance_lifecycle_allowed"?\b[^;]*?\bas\s+(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)([\s\S]*?)\1[^;]*;/gi;

    let latestBody: string | null = null;
    for (const file of migrationFiles) {
      const stripped = stripSqlComments(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
      const headerMatches = [...stripped.matchAll(fnHeaderRe)];
      if (headerMatches.length === 0) continue;
      const defMatches = [...stripped.matchAll(fnDefRe)];
      expect(defMatches).toHaveLength(headerMatches.length);
      latestBody = defMatches[defMatches.length - 1][2];
    }
    expect(latestBody).not.toBeNull();
    const sqlPairs = [...latestBody!.matchAll(/\(\s*'([a-z_]+)'\s*,\s*'([a-z_]+)'\s*\)/g)].map(
      (m) => `${m[1]}->${m[2]}`
    );
    const tsPairs = Object.entries(ALLOWED_TRANSITIONS).flatMap(([from, tos]) =>
      tos.map((to) => `${from}->${to}`)
    );
    const inSql = new Set(sqlPairs);
    const inTs = new Set(tsPairs);
    expect(sqlPairs).toHaveLength(inSql.size);
    expect(tsPairs).toHaveLength(inTs.size);
    expect([...inSql].sort()).toEqual([...inTs].sort());
  });

  it("lets cold storage move forward and keeps deleted final", () => {
    expect(canTransitionInstanceLifecycle("paused", "archiving")).toBe(true);
    expect(canTransitionInstanceLifecycle("cold_archived", "restoring")).toBe(true);
    expect(canTransitionInstanceLifecycle("cold_archived", "deleting")).toBe(true);
    expect(canTransitionInstanceLifecycle("pending_deletion", "cold_archived")).toBe(true);
    expect(canTransitionInstanceLifecycle("pending_deletion", "deleting")).toBe(true);
    expect(canTransitionInstanceLifecycle("pending_deletion", "active")).toBe(false);
    expect(canTransitionInstanceLifecycle("deleted", "restoring")).toBe(false);
  });
});
