/** @jest-environment node */
jest.mock("server-only", () => ({}));

const mockRunProxmoxHostScriptWithStdin = jest.fn();
const mockResolveContext = jest.fn();
const mockStartMultipartUpload = jest.fn();
const mockCompleteMultipartUpload = jest.fn();
const mockAbortMultipartUpload = jest.fn();
const mockPresignExportUrl = jest.fn();
const supabaseMockHolder: { current: unknown } = { current: null };

jest.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return supabaseMockHolder.current;
  },
}));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  runProxmoxHostScriptWithStdin: (...args: unknown[]) => mockRunProxmoxHostScriptWithStdin(...args),
}));
jest.mock("../../agent-execution-context", () => ({
  resolveHivraAgentExecutionContext: (...args: unknown[]) => mockResolveContext(...args),
}));
jest.mock("../r2", () => {
  const actual = jest.requireActual("../r2");
  return {
    ...actual,
    startMultipartUpload: (...args: unknown[]) => mockStartMultipartUpload(...args),
    completeMultipartUpload: (...args: unknown[]) => mockCompleteMultipartUpload(...args),
    abortMultipartUpload: (...args: unknown[]) => mockAbortMultipartUpload(...args),
    presignExportUrl: (...args: unknown[]) => mockPresignExportUrl(...args),
  };
});

import {
  computerExportEligible,
  getComputerExport,
  readComputerExportSettings,
  startComputerExport,
  validateExportPassphrase,
  type ComputerExportSettings,
} from "../service";
const COMPUTER_EXPORT_PREFIX = "HIVRA_EXPORT_RESULT ";

const USER_ID = "user_1";
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const EXPORT_ID = "22222222-2222-4222-8222-222222222222";
const SHA256 = "a".repeat(64);

const ENABLED_SETTINGS: ComputerExportSettings = {
  enabled: true,
  bucket: {
    accountId: "a".repeat(32),
    accessKeyId: "ak",
    secretAccessKey: "sk",
    bucket: "hivra-exports",
  },
  maxGiB: 2,
  keepDays: 7,
  cooldownHours: 24,
};

interface ExportRecord {
  id: string;
  user_id: string;
  agent_id: string;
  object_key: string;
  upload_id: string;
  part_size: number;
  part_limit: number;
  status: "running" | "ready" | "failed";
  byte_count: number | null;
  sha256: string | null;
  failure: string | null;
  created_at: string;
  completed_at: string | null;
  expires_at: string;
}

function makeFakeSupabase(opts: {
  exports?: ExportRecord[];
  insertError?: { code?: string; message?: string } | null;
  insertThrow?: Error | null;
  onUpdateExports?: (patch: Record<string, unknown>, filters: Array<[string, string, unknown]>) => void;
} = {}) {
  const agentRow = {
    id: AGENT_ID,
    user_id: USER_ID,
    status: "running",
    operation_id: null,
    computer_substrate: "proxmox-kvm",
    infrastructure_binding_token_enforced: true,
    vmid: 101,
    ip: "192.0.2.2",
  };
  const exports = [...(opts.exports ?? [])];

  function matches(row: Record<string, unknown>, filters: Array<[string, string, unknown]>): boolean {
    return filters.every(([op, col, val]) => {
      const cell = row[col];
      if (op === "eq") return cell === val;
      if (op === "neq") return cell !== val;
      if (op === "gte") return String(cell) >= String(val);
      return true;
    });
  }

  const client = {
    exports,
    from(table: string) {
      if (table === "hivra_agents") {
        const filters: Array<[string, string, unknown]> = [];
        const q = {
          select: () => q,
          eq: (col: string, val: unknown) => { filters.push(["eq", col, val]); return q; },
          neq: (col: string, val: unknown) => { filters.push(["neq", col, val]); return q; },
          maybeSingle: async () => ({ data: matches(agentRow, filters) ? agentRow : null, error: null }),
        };
        return q;
      }
      if (table === "hivra_computer_exports") {
        return {
          select() {
            const filters: Array<[string, string, unknown]> = [];
            const q = {
              eq: (col: string, val: unknown) => { filters.push(["eq", col, val]); return q; },
              neq: (col: string, val: unknown) => { filters.push(["neq", col, val]); return q; },
              gte: (col: string, val: unknown) => { filters.push(["gte", col, val]); return q; },
              order: () => q,
              limit: async (n: number) => ({
                data: exports.filter((r) => matches(r as unknown as Record<string, unknown>, filters)).slice(0, n).map((r) => ({ ...r })),
                error: null,
              }),
              maybeSingle: async () => {
                const found = exports.find((r) => matches(r as unknown as Record<string, unknown>, filters));
                return { data: found ? { ...found } : null, error: null };
              },
            };
            return q;
          },
          insert(value: Record<string, unknown>) {
            return {
              select: () => ({
                single: async () => {
                  if (opts.insertThrow) throw opts.insertThrow;
                  if (opts.insertError) return { data: null, error: opts.insertError };
                  const row = {
                    byte_count: null,
                    sha256: null,
                    failure: null,
                    completed_at: null,
                    created_at: new Date().toISOString(),
                    ...(value as Partial<ExportRecord>),
                  } as ExportRecord;
                  exports.push(row);
                  return { data: { ...row }, error: null };
                },
              }),
            };
          },
          update(patch: Record<string, unknown>) {
            const filters: Array<[string, string, unknown]> = [];
            const apply = () => {
              opts.onUpdateExports?.(patch, filters);
              const matched = exports.filter((r) => matches(r as unknown as Record<string, unknown>, filters));
              for (const row of matched) Object.assign(row, patch);
              return matched;
            };
            const q = {
              eq: (col: string, val: unknown) => { filters.push(["eq", col, val]); return q; },
              select: () => ({
                maybeSingle: async () => {
                  const matched = apply();
                  return { data: matched[0] ? { ...matched[0] } : null, error: null };
                },
              }),
              then: (resolve: (v: unknown) => void) => {
                const matched = apply();
                resolve({ data: matched, error: null });
              },
            };
            return q;
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return client;
}

describe("computer export service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    supabaseMockHolder.current = null;
    mockResolveContext.mockResolvedValue({
      infrastructureBindingTagEnforced: true,
      infrastructureBindingTag: `hivra-bind-${"b".repeat(32)}`,
      paths: { vmSshKeyPath: "/etc/hivra/keys/vm" },
      env: {},
    });
    mockPresignExportUrl.mockImplementation((_b: unknown, input: { method: string; key: string }) =>
      `https://r2.test/${input.method}/${input.key}`);
    mockStartMultipartUpload.mockResolvedValue("upload-new-1");
    mockAbortMultipartUpload.mockResolvedValue(undefined);
    mockCompleteMultipartUpload.mockResolvedValue(undefined);
  });

  it("is off unless switched on, and clamps its limits", () => {
    expect(readComputerExportSettings({}).enabled).toBe(false);
    const s = readComputerExportSettings({ HIVRA_COMPUTER_EXPORT_ENABLED: "1", HIVRA_COMPUTER_EXPORT_KEEP_DAYS: "30", HIVRA_COMPUTER_EXPORT_MAX_GIB: "5" });
    expect(s).toMatchObject({ enabled: true, keepDays: 7, maxGiB: 5, cooldownHours: 24, bucket: null });
  });

  it("refuses to start while switched off", async () => {
    await expect(startComputerExport("user_1", "x", "long enough phrase", readComputerExportSettings({})))
      .rejects.toMatchObject({ status: 404 });
  });

  it("accepts only bound Proxmox computers", () => {
    const row = { computer_substrate: "proxmox-kvm", infrastructure_binding_token_enforced: true, vmid: 101, ip: "192.0.2.2" };
    expect(computerExportEligible(row)).toBe(true);
    expect(computerExportEligible({ ...row, infrastructure_binding_token_enforced: false })).toBe(false);
    expect(computerExportEligible({ ...row, computer_substrate: "gvisor" })).toBe(false);
  });

  it("wants a one-line passphrase of at least 12 characters", () => {
    expect(validateExportPassphrase("twelve chars")).toBe("twelve chars");
    expect(() => validateExportPassphrase("short")).toThrow();
    expect(() => validateExportPassphrase("long enough\nphrase")).toThrow();
  });

  it("reaps a stale >12h running export during startComputerExport instead of blocking cooldown", async () => {
    const staleCreatedAt = new Date(Date.now() - 13 * 3_600_000).toISOString();
    const db = makeFakeSupabase({
      exports: [{
        id: EXPORT_ID,
        user_id: USER_ID,
        agent_id: AGENT_ID,
        object_key: `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
        upload_id: "upload-stale-1",
        part_size: 64 * 1024 * 1024,
        part_limit: 32,
        status: "running",
        byte_count: null,
        sha256: null,
        failure: null,
        created_at: staleCreatedAt,
        completed_at: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }],
    });
    supabaseMockHolder.current = db;
    mockRunProxmoxHostScriptWithStdin.mockResolvedValue({
      ok: true,
      stdout: `${COMPUTER_EXPORT_PREFIX}${JSON.stringify({ ok: true })}\n`,
      stderr: "",
    });

    const created = await startComputerExport(USER_ID, AGENT_ID, "a very strong passphrase", ENABLED_SETTINGS);

    expect(created.status).toBe("running");
    expect(created.id).not.toBe(EXPORT_ID);
    expect(mockAbortMultipartUpload).toHaveBeenCalledWith(
      ENABLED_SETTINGS.bucket,
      `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
      "upload-stale-1",
    );
    expect(db.exports.find((r) => r.id === EXPORT_ID)?.status).toBe("failed");
  });

  it("reaps a stale >12h running export even when cooldownHours is 0", async () => {
    const staleCreatedAt = new Date(Date.now() - 13 * 3_600_000).toISOString();
    const db = makeFakeSupabase({
      exports: [{
        id: EXPORT_ID,
        user_id: USER_ID,
        agent_id: AGENT_ID,
        object_key: `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
        upload_id: "upload-stale-zero-cooldown",
        part_size: 64 * 1024 * 1024,
        part_limit: 32,
        status: "running",
        byte_count: null,
        sha256: null,
        failure: null,
        created_at: staleCreatedAt,
        completed_at: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }],
    });
    supabaseMockHolder.current = db;
    mockRunProxmoxHostScriptWithStdin.mockResolvedValue({
      ok: true,
      stdout: `${COMPUTER_EXPORT_PREFIX}${JSON.stringify({ ok: true })}\n`,
      stderr: "",
    });

    const created = await startComputerExport(USER_ID, AGENT_ID, "a very strong passphrase", {
      ...ENABLED_SETTINGS,
      cooldownHours: 0,
    });

    expect(created.status).toBe("running");
    expect(created.id).not.toBe(EXPORT_ID);
    expect(mockAbortMultipartUpload).toHaveBeenCalledWith(
      ENABLED_SETTINGS.bucket,
      `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
      "upload-stale-zero-cooldown",
    );
    expect(db.exports.find((r) => r.id === EXPORT_ID)?.status).toBe("failed");
  });

  it("still enforces 429 cooldown for a fresh (<12h) running export", async () => {
    const db = makeFakeSupabase({
      exports: [{
        id: EXPORT_ID,
        user_id: USER_ID,
        agent_id: AGENT_ID,
        object_key: `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
        upload_id: "upload-fresh-1",
        part_size: 64 * 1024 * 1024,
        part_limit: 32,
        status: "running",
        byte_count: null,
        sha256: null,
        failure: null,
        created_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        completed_at: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }],
    });
    supabaseMockHolder.current = db;

    await expect(startComputerExport(USER_ID, AGENT_ID, "a very strong passphrase", ENABLED_SETTINGS))
      .rejects.toMatchObject({ status: 429 });
    expect(mockAbortMultipartUpload).not.toHaveBeenCalled();
  });

  it("aborts the opened R2 multipart upload on insert failure and maps 23505 to 429", async () => {
    supabaseMockHolder.current = makeFakeSupabase({
      insertError: { code: "23505", message: "duplicate active export" },
    });

    await expect(startComputerExport(USER_ID, AGENT_ID, "a very strong passphrase", ENABLED_SETTINGS))
      .rejects.toMatchObject({ status: 429 });
    expect(mockAbortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(mockAbortMultipartUpload.mock.calls[0][2]).toBe("upload-new-1");

    mockAbortMultipartUpload.mockClear();
    supabaseMockHolder.current = makeFakeSupabase({
      insertThrow: new Error("connection reset"),
    });
    await expect(startComputerExport(USER_ID, AGENT_ID, "a very strong passphrase", ENABLED_SETTINGS))
      .rejects.toMatchObject({ status: 503 });
    expect(mockAbortMultipartUpload).toHaveBeenCalledTimes(1);
  });

  it("returns ready cleanly when a concurrent getComputerExport wins completeMultipartUpload (NoSuchUpload race)", async () => {
    const row: ExportRecord = {
      id: EXPORT_ID,
      user_id: USER_ID,
      agent_id: AGENT_ID,
      object_key: `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
      upload_id: "upload-race-1",
      part_size: 64 * 1024 * 1024,
      part_limit: 32,
      status: "running",
      byte_count: null,
      sha256: null,
      failure: null,
      created_at: new Date(Date.now() - 60_000).toISOString(),
      completed_at: null,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const db = makeFakeSupabase({ exports: [row] });
    supabaseMockHolder.current = db;
    mockRunProxmoxHostScriptWithStdin.mockResolvedValue({
      ok: true,
      stdout: `${COMPUTER_EXPORT_PREFIX}${JSON.stringify({
        state: "uploaded",
        bytes: 4096,
        sha256: SHA256,
        parts: [{ partNumber: 1, etag: "\"deadbeef01\"" }],
      })}\n`,
      stderr: "",
    });
    mockCompleteMultipartUpload.mockImplementationOnce(async () => {
      db.exports[0].status = "ready";
      db.exports[0].byte_count = 4096;
      db.exports[0].sha256 = SHA256;
      throw new Error("Export bucket did not complete the upload (404): NoSuchUpload");
    });

    const result = await getComputerExport(USER_ID, EXPORT_ID, ENABLED_SETTINGS);

    expect(result).toMatchObject({
      id: EXPORT_ID,
      status: "ready",
      byteCount: 4096,
      sha256: SHA256,
      downloadUrl: `https://r2.test/GET/exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
    });
  });

  it("re-reads authoritative state when CAS update loses to a concurrent completion or failure", async () => {
    const row: ExportRecord = {
      id: EXPORT_ID,
      user_id: USER_ID,
      agent_id: AGENT_ID,
      object_key: `exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
      upload_id: "upload-cas-1",
      part_size: 64 * 1024 * 1024,
      part_limit: 32,
      status: "running",
      byte_count: null,
      sha256: null,
      failure: null,
      created_at: new Date(Date.now() - 60_000).toISOString(),
      completed_at: null,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const db = makeFakeSupabase({
      exports: [row],
      onUpdateExports: () => {
        db.exports[0].status = "ready";
        db.exports[0].byte_count = 8192;
        db.exports[0].sha256 = SHA256;
      },
    });
    supabaseMockHolder.current = db;
    mockRunProxmoxHostScriptWithStdin.mockResolvedValue({
      ok: true,
      stdout: `${COMPUTER_EXPORT_PREFIX}${JSON.stringify({
        state: "uploaded",
        bytes: 4096,
        sha256: SHA256,
        parts: [{ partNumber: 1, etag: "\"deadbeef01\"" }],
      })}\n`,
      stderr: "",
    });

    const result = await getComputerExport(USER_ID, EXPORT_ID, ENABLED_SETTINGS);
    expect(result).toMatchObject({
      status: "ready",
      byteCount: 8192,
      downloadUrl: `https://r2.test/GET/exports/${AGENT_ID}/${EXPORT_ID}.tar.gpg`,
    });
  });
});
