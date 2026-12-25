// Read-only Proxmox template audit. Produces a report that says which
// templates must be kept as linked-clone parents and which are safe prune
// candidates. This script never destroys anything.
//
// Usage:
//   npm run ops:proxmox:template-audit
//   npm run ops:proxmox:template-audit -- --out /tmp/hermes-template-audit.json
//   npm run ops:proxmox:template-audit -- --skip-db  (host-only; disables DB rollback provenance)

import path from "path";
import * as dotenv from "dotenv";
import { mkdir, writeFile } from "fs/promises";
import { dirname } from "path";
import { createClient } from "@supabase/supabase-js";

dotenv.config({ path: path.join(__dirname, "../.env.local"), quiet: true });

import {
  buildProxmoxTemplateAuditScript,
  isProxmoxProvisioningConfigured,
  parseProxmoxTemplateAuditOutput,
  runProxmoxHostScript,
} from "../src/lib/services/proxmox-instance-service";

interface Args {
  outPath: string | null;
  skipDb: boolean;
}

interface InstanceTemplateReference {
  id: string;
  name: string | null;
  status: string | null;
  proxmox_template_vmid?: number | null;
  config?: Record<string, unknown> | null;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf("--out");
  return {
    outPath: outIdx >= 0 ? argv[outIdx + 1] || null : null,
    skipDb: argv.includes("--skip-db"),
  };
}

function optionalPositiveInt(value: string | undefined): number | null {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function createSupabaseOrNull() {
  const url = resolveSupabaseUrl();
  const key = resolveSupabaseServiceRoleKey();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function resolveSupabaseUrl(): string | null {
  return process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || process.env.SUPABASE_URL?.trim() || null;
}

function resolveSupabaseServiceRoleKey(): string | null {
  return process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null;
}

async function loadDbTemplateVmids(skipDb: boolean): Promise<number[]> {
  if (skipDb) {
    console.warn("[template-audit] --skip-db set: skipping DB template provenance (rollback candidates may be marked SAFE_TO_DELETE).");
    return [];
  }
  const supabase = createSupabaseOrNull();
  if (!supabase) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) or SUPABASE_SERVICE_ROLE_KEY. Refusing to audit without DB provenance (pass --skip-db to override)."
    );
  }

  const baseQuery = supabase
    .from("hermes_instances")
    .select("id, name, status, proxmox_template_vmid, config")
    .eq("infrastructure_provider", "proxmox")
    .not("status", "in", '("deleted")');

  const { data, error } = await baseQuery;
  if (error) {
    const fallback = await supabase
      .from("hermes_instances")
      .select("id, name, status, config")
      .eq("infrastructure_provider", "proxmox")
      .not("status", "in", '("deleted")');
    if (fallback.error) {
      console.warn(`[template-audit] Supabase provenance query failed: ${fallback.error.message}`);
      return [];
    }
    return collectDbTemplateVmids((fallback.data || []) as InstanceTemplateReference[]);
  }

  return collectDbTemplateVmids((data || []) as InstanceTemplateReference[]);
}

function collectDbTemplateVmids(rows: InstanceTemplateReference[]): number[] {
  const vmids = new Set<number>();
  for (const row of rows) {
    if (typeof row.proxmox_template_vmid === "number" && row.proxmox_template_vmid > 0) {
      vmids.add(row.proxmox_template_vmid);
      continue;
    }
    const infrastructure = row.config?.infrastructure;
    if (typeof infrastructure === "object" && infrastructure) {
      const templateVmid = (infrastructure as Record<string, unknown>).templateVmid;
      if (typeof templateVmid === "number" && templateVmid > 0) {
        vmids.add(templateVmid);
      }
    }
  }
  return Array.from(vmids).sort((a, b) => a - b);
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (!isProxmoxProvisioningConfigured(process.env)) {
    throw new Error("Proxmox SSH is not configured in dashboard/.env.local.");
  }

  const currentTemplateVmid = optionalPositiveInt(process.env.PROXMOX_TEMPLATE_ID);
  const dbTemplateVmids = await loadDbTemplateVmids(args.skipDb);
  const hostResult = await runProxmoxHostScript(
    buildProxmoxTemplateAuditScript(),
    process.env,
    { timeoutMs: 60_000 }
  );

  if (!hostResult.ok) {
    throw new Error(hostResult.stderr || hostResult.error || "Proxmox template audit failed.");
  }

  const report = parseProxmoxTemplateAuditOutput(hostResult.stdout, {
    currentTemplateVmid,
    dbTemplateVmids,
  });

  console.log("=== Proxmox template audit ===");
  console.log(`current template: ${report.currentTemplateVmid ?? "(not set)"}`);
  console.log(`db provenance templates: ${report.dbTemplateVmids.join(", ") || "(none recorded)"}`);
  console.log("");

  if (report.templates.length === 0) {
    console.log("No Proxmox templates found.");
  } else {
    for (const template of report.templates) {
      const deps = template.dependentVmids.length
        ? ` deps=${template.dependentVmids.join(",")}`
        : "";
      console.log(
        `${template.decision.padEnd(18)} vmid=${template.vmid} name=${template.name}${deps} reason=${template.reasons.join("; ")}`
      );
    }
  }

  const safe = report.templates.filter((template) => template.decision === "SAFE_TO_DELETE");
  console.log("");
  console.log(`safe prune candidates: ${safe.map((template) => template.vmid).join(", ") || "(none)"}`);

  if (args.outPath) {
    await mkdir(dirname(args.outPath), { recursive: true });
    await writeFile(args.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`wrote ${args.outPath}`);
  }
}

main().catch((err) => {
  console.error("[template-audit] fatal:", err);
  process.exit(1);
});
