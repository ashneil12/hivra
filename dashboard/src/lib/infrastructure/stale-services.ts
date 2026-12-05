export const SYSTEMD_UNIT_PATTERN = /^[A-Za-z0-9@._:\-]{1,248}\.service$/;

export const DEFAULT_DISRUPTIVE_UNITS = new Set([
  "docker.service",
  "containerd.service",
  "sshd.service",
  "ssh.service",
  "postgresql.service",
]);

export interface StaleServiceEntry {
  unit: string;
  processes: number;
  deletedFiles: string[];
  disruptive: boolean;
}

export interface StaleServiceReport {
  services: StaleServiceEntry[];
  rebootReasons: Array<{ kind: string; detail: string }>;
  runningKernel: string | null;
  newestKernel: string | null;
}

export function parseStaleServiceReport(raw: unknown): StaleServiceReport | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.services)) return null;

  const services: StaleServiceEntry[] = [];
  for (const item of rec.services.slice(0, 200)) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const unit = typeof s.unit === "string" ? s.unit.trim() : "";
    if (!SYSTEMD_UNIT_PATTERN.test(unit)) continue;
    const deletedFiles = Array.isArray(s.files)
      ? s.files.filter((f): f is string => typeof f === "string").slice(0, 5).map((f) => f.slice(0, 300))
      : [];
    services.push({
      unit,
      processes: typeof s.processes === "number" && s.processes >= 1 ? Math.floor(s.processes) : 1,
      deletedFiles,
      disruptive: s.disruptive === true || DEFAULT_DISRUPTIVE_UNITS.has(unit),
    });
  }

  const rebootReasons: Array<{ kind: string; detail: string }> = [];
  if (Array.isArray(rec.reboot)) {
    for (const r of rec.reboot.slice(0, 20)) {
      if (r && typeof r === "object") {
        const rr = r as Record<string, unknown>;
        if (typeof rr.kind === "string" && typeof rr.detail === "string") {
          rebootReasons.push({ kind: rr.kind.slice(0, 40), detail: rr.detail.slice(0, 200) });
        }
      }
    }
  }

  return {
    services,
    rebootReasons,
    runningKernel: typeof rec.kernel === "string" && rec.kernel.trim() ? rec.kernel.trim().slice(0, 120) : null,
    newestKernel: typeof rec.newestKernel === "string" && rec.newestKernel.trim() ? rec.newestKernel.trim().slice(0, 120) : null,
  };
}

export function planStaleServiceRestart(
  report: StaleServiceReport,
  options: { includeDisruptive?: readonly string[] } = {},
): { restartUnits: string[]; deferredDisruptiveUnits: string[]; rebootRecommended: boolean } {
  const allowedDisruptive = new Set(options.includeDisruptive ?? []);
  const restartUnits: string[] = [];
  const deferredDisruptiveUnits: string[] = [];

  for (const svc of report.services) {
    if (svc.disruptive && !allowedDisruptive.has(svc.unit)) {
      deferredDisruptiveUnits.push(svc.unit);
    } else {
      restartUnits.push(svc.unit);
    }
  }

  const rebootRecommended =
    report.rebootReasons.length > 0 ||
    (Boolean(report.runningKernel) && Boolean(report.newestKernel) && report.runningKernel !== report.newestKernel);

  return { restartUnits, deferredDisruptiveUnits, rebootRecommended };
}
