import {
  archiveOpsEvents,
  computeOpsEventsMttrSummary,
  getOpsEventsMttr,
  isMttrEligibleResolutionReason,
  reportOpsEvent,
  resolveOpsEvents,
} from '../ops-events';
import { sanitizeOpsActorId, sanitizeReleaseSha } from '../ops-event-mttr';
import { supabaseAdmin } from '../supabase';

jest.mock('../supabase', () => ({
  supabaseAdmin: {
    from: jest.fn(),
    rpc: jest.fn(),
  },
}));

jest.mock('../email/ops-fatal-admin', () => ({
  sendOpsFatalAdminAlert: jest.fn().mockResolvedValue({
    emailSent: false,
    telegramSent: false,
    webhookSent: false,
  }),
}));

const VALID_UUID_1 = '00000000-0000-4000-8000-000000000001';
const VALID_OCI_DIGEST = `sha256:${'a'.repeat(64)}`;

describe('ops-event MTTR helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('classifies MTTR-eligible vs excluded resolution reasons accurately', () => {
    expect(isMttrEligibleResolutionReason('fixed')).toBe(true);
    expect(isMttrEligibleResolutionReason('rollback')).toBe(true);
    expect(isMttrEligibleResolutionReason('auto_recovered')).toBe(true);
    expect(isMttrEligibleResolutionReason('manual_archive')).toBe(true);
    expect(isMttrEligibleResolutionReason('false_positive')).toBe(false);
    expect(isMttrEligibleResolutionReason('superseded_verdict')).toBe(false);
    expect(isMttrEligibleResolutionReason('quota_counter')).toBe(false);
    expect(isMttrEligibleResolutionReason('expired_unresolved')).toBe(false);
    expect(isMttrEligibleResolutionReason('stale_no_new_receipts')).toBe(false);
    expect(isMttrEligibleResolutionReason('unknown_reason')).toBe(false);
  });

  it('strictly allowlists Git SHAs, 71-char OCI sha256 digests, and semver tags while rejecting secrets/PII/URLs', () => {
    expect(sanitizeReleaseSha('  2543BB47E6C2  ')).toBe('2543bb47e6c2');
    expect(sanitizeReleaseSha(VALID_OCI_DIGEST)).toBe(VALID_OCI_DIGEST);
    expect(sanitizeReleaseSha('v2027.1.2-canary.1')).toBe('v2027.1.2-canary.1');
    expect(sanitizeReleaseSha('')).toBeNull();
    expect(sanitizeReleaseSha(null)).toBeNull();
    expect(sanitizeReleaseSha('admin@example.com')).toBeNull();
    expect(sanitizeReleaseSha('https://internal.host/path')).toBeNull();
    expect(sanitizeReleaseSha('abc; DROP TABLE ops_events;')).toBeNull();
    expect(sanitizeReleaseSha('REDACTED')).toBeNull();
    expect(sanitizeReleaseSha(['ghp', '_', 'A'.repeat(24)].join(''))).toBeNull();
  });

  it('sanitizes actor IDs and rejects emails, URLs, secrets, whitespace, and oversized strings', () => {
    expect(sanitizeOpsActorId('user_ops_1')).toBe('user_ops_1');
    expect(sanitizeOpsActorId('  system:auto-healer  ')).toBe('system:auto-healer');
    expect(sanitizeOpsActorId('ops@example.com')).toBeNull();
    expect(sanitizeOpsActorId('https://evil.test/x')).toBeNull();
    expect(sanitizeOpsActorId('Bearer ' + 'x'.repeat(24))).toBeNull();
    expect(sanitizeOpsActorId('user\nwith\nnewlines')).toBeNull();
    expect(sanitizeOpsActorId('a'.repeat(129))).toBeNull();
    expect(sanitizeOpsActorId(null)).toBeNull();
  });

  it('computes pure MTTR summary matching SQL half-away-from-zero rounding and explicit exclusions', () => {
    const summary = computeOpsEventsMttrSummary([
      {
        openedAt: '2027-01-02T00:00:00.000Z',
        resolvedAt: '2027-01-02T00:00:01.000Z',
        resolutionReason: 'fixed',
      },
      {
        openedAt: '2027-01-02T01:00:00.000Z',
        resolvedAt: '2027-01-02T01:00:01.001Z',
        resolutionReason: 'rollback',
      },
      {
        openedAt: '2027-01-02T02:00:00.000Z',
        resolvedAt: '2027-01-02T04:00:00.000Z',
        resolutionReason: 'false_positive',
      },
      {
        openedAt: '2027-01-02T03:00:00.000Z',
        resolvedAt: '2027-01-02T03:05:00.000Z',
        resolutionReason: 'expired_unresolved',
      },
      {
        openedAt: '2027-01-02T03:00:00.000Z',
        resolvedAt: '2027-01-02T03:05:00.000Z',
        resolutionReason: 'stale_no_new_receipts',
      },
      {
        openedAt: '2027-01-02T03:00:00.000Z',
        resolvedAt: '2027-01-02T03:05:00.000Z',
        resolutionReason: 'unknown_bogus' as never,
      },
    ]);

    expect(summary).toEqual({
      resolvedCount: 2,
      excludedCount: 3,
      meanMttrMs: 1001,
      p50MttrMs: 1001,
      p95MttrMs: 1001,
      minMttrMs: 1000,
      maxMttrMs: 1001,
    });
  });

  it('resolves open ops_events idempotently with both archived_at and resolved_at NULL guards and 71-char OCI digest', async () => {
    const select = jest.fn().mockResolvedValue({ data: [{ id: VALID_UUID_1 }], error: null });
    const isResolved = jest.fn().mockReturnValue({ select });
    const isArchived = jest.fn().mockReturnValue({ is: isResolved });
    const inMock = jest.fn().mockReturnValue({ is: isArchived });
    const update = jest.fn().mockReturnValue({ in: inMock });
    (supabaseAdmin!.from as jest.Mock).mockReturnValue({ update });

    const res = await resolveOpsEvents({
      ids: [VALID_UUID_1, VALID_UUID_1, ' '],
      resolvedBy: 'user_ops_1',
      resolutionReason: 'rollback',
      resolvedAt: '2027-01-02T04:00:00.000Z',
      releaseSha: VALID_OCI_DIGEST,
    });

    expect(res).toEqual({ resolvedCount: 1 });
    expect(update).toHaveBeenCalledWith({
      resolved_at: '2027-01-02T04:00:00.000Z',
      resolved_by: 'user_ops_1',
      resolution_reason: 'rollback',
      release_sha: VALID_OCI_DIGEST,
      archived_at: '2027-01-02T04:00:00.000Z',
      archived_by_user_id: 'user_ops_1',
    });
    expect(inMock).toHaveBeenCalledWith('id', [VALID_UUID_1]);
    expect(isArchived).toHaveBeenCalledWith('archived_at', null);
    expect(isResolved).toHaveBeenCalledWith('resolved_at', null);
  });

  it('rejects bad UUIDs, oversized batches, out-of-bounds resolvedAt, and invalid reasons without echoing input', async () => {
    const badUuid = await resolveOpsEvents({
      ids: ['not-a-uuid'],
      resolvedBy: 'user_ops_1',
      resolutionReason: 'fixed',
    });
    expect(badUuid).toEqual({ resolvedCount: 0, error: 'invalid event id format' });

    const oversized = await resolveOpsEvents({
      ids: Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`),
      resolvedBy: 'user_ops_1',
      resolutionReason: 'fixed',
    });
    expect(oversized.error).toMatch(/too many ids/i);

    const futureDate = await resolveOpsEvents({
      ids: [VALID_UUID_1],
      resolvedBy: 'user_ops_1',
      resolutionReason: 'fixed',
      resolvedAt: '2099-01-01T00:00:00.000Z',
    });
    expect(futureDate).toEqual({ resolvedCount: 0, error: 'invalid resolvedAt timestamp' });

    const badReason = await resolveOpsEvents({
      ids: [VALID_UUID_1],
      resolvedBy: 'user_ops_1',
      resolutionReason: 'secret_reason_value' as never,
    });
    expect(badReason).toEqual({ resolvedCount: 0, error: 'invalid resolution reason' });
    expect(badReason.error).not.toContain('secret_reason_value');
    expect(supabaseAdmin!.from).not.toHaveBeenCalled();
  });

  it('guards archiveOpsEvents on archived_at IS NULL and sanitizes actor IDs', async () => {
    const select = jest.fn().mockResolvedValue({ data: [{ id: VALID_UUID_1 }], error: null });
    const isMock = jest.fn().mockReturnValue({ select });
    const inMock = jest.fn().mockReturnValue({ is: isMock });
    const update = jest.fn().mockReturnValue({ in: inMock });
    (supabaseAdmin!.from as jest.Mock).mockReturnValue({ update });

    const res = await archiveOpsEvents({
      ids: [VALID_UUID_1],
      archivedByUserId: 'operator@example.com',
    });

    expect(res).toEqual({ archivedCount: 1 });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        archived_by_user_id: null,
        resolved_by: null,
        resolution_reason: 'manual_archive',
      }),
    );
    expect(isMock).toHaveBeenCalledWith('archived_at', null);
  });

  it('pins last_seen_at and restores occurrence_count + resolution fields on verdictGuard reopen compensation', async () => {
    const lookupMaybeSingle = jest.fn().mockResolvedValue({
      data: {
        id: VALID_UUID_1,
        occurrence_count: 2,
        archived_at: '2027-01-02T01:00:00.000Z',
        archived_by_user_id: 'user_ops',
        first_seen_at: '2027-01-02T00:45:00.000Z',
        last_seen_at: '2027-01-02T00:50:00.000Z',
        incident_opened_at: '2027-01-02T00:45:00.000Z',
        resolved_at: '2027-01-02T01:00:00.000Z',
        resolved_by: 'user_ops',
        resolution_reason: 'fixed',
        release_sha: 'abc1234',
      },
      error: null,
    });
    const select = jest.fn().mockReturnThis();
    const eq = jest.fn().mockReturnThis();
    const reopenUpdate = jest.fn().mockReturnThis();
    const reopenEq = jest.fn().mockReturnThis();
    const reopenMaybeSingle = jest.fn().mockResolvedValue({ data: { id: VALID_UUID_1 }, error: null });
    const guardEq = jest.fn().mockReturnThis();
    const guardIs = jest.fn().mockReturnThis();
    const guardLimit = jest.fn().mockResolvedValue({ data: [], error: null });
    const compensateUpdate = jest.fn().mockReturnThis();
    const compensateEq = jest.fn().mockReturnThis();
    const compensateIs = jest.fn().mockResolvedValue({ data: null, error: null });

    (supabaseAdmin!.from as jest.Mock)
      .mockReturnValueOnce({ select, eq, maybeSingle: lookupMaybeSingle })
      .mockReturnValueOnce({ update: reopenUpdate, eq: reopenEq, select, maybeSingle: reopenMaybeSingle })
      .mockReturnValueOnce({ select, eq: guardEq, is: guardIs, limit: guardLimit })
      .mockReturnValueOnce({ update: compensateUpdate, eq: compensateEq, is: compensateIs });

    const res = await reportOpsEvent({
      source: 'incident.box_unreachable',
      severity: 'fatal',
      title: 'Outage',
      message: 'Unreachable',
      instanceId: 'agent_1',
      observedAt: '2027-01-02T02:00:00.000Z',
      verdictGuard: {
        source: 'box.public_probe.unreachable',
        instanceId: 'agent_1',
        firstSeenAt: '2027-01-02T01:45:00.000Z',
      },
    });

    expect(res).toEqual({ fingerprint: expect.any(String), superseded: true });
    expect(compensateUpdate).toHaveBeenCalledWith({
      archived_at: '2027-01-02T01:00:00.000Z',
      archived_by_user_id: 'user_ops',
      incident_opened_at: '2027-01-02T00:45:00.000Z',
      resolved_at: '2027-01-02T01:00:00.000Z',
      resolved_by: 'user_ops',
      resolution_reason: 'fixed',
      release_sha: 'abc1234',
      last_seen_at: '2027-01-02T00:50:00.000Z',
      occurrence_count: 2,
    });
    expect(compensateEq).toHaveBeenCalledWith('id', VALID_UUID_1);
    expect(compensateEq).toHaveBeenCalledWith('last_seen_at', expect.any(String));
    expect(compensateIs).toHaveBeenCalledWith('archived_at', null);
  });

  it('validates window bounds and normalizes get_ops_events_mttr RPC output', async () => {
    const inverted = await getOpsEventsMttr({
      since: '2027-01-02T00:00:00.000Z',
      until: '2027-01-01T00:00:00.000Z',
    });
    expect(inverted).toEqual({ summary: null, error: 'since must be before or equal to until' });

    const tooWide = await getOpsEventsMttr({
      since: '2025-01-01T00:00:00.000Z',
      until: '2027-01-02T00:00:00.000Z',
    });
    expect(tooWide.error).toMatch(/366 days/i);
    expect(supabaseAdmin!.rpc).not.toHaveBeenCalled();

    (supabaseAdmin!.rpc as jest.Mock).mockResolvedValue({
      data: [
        {
          resolved_count: '3',
          excluded_count: '1',
          mean_mttr_ms: '900000',
          p50_mttr_ms: '600000',
          p95_mttr_ms: '1800000',
          min_mttr_ms: '300000',
          max_mttr_ms: '1800000',
          open_count: '2',
        },
      ],
      error: null,
    });

    const result = await getOpsEventsMttr({
      since: '2027-01-01T00:00:00.000Z',
      until: '2027-01-02T00:00:00.000Z',
      severity: 'fatal',
      environment: 'production',
    });

    expect(result).toEqual({
      summary: {
        resolvedCount: 3,
        excludedCount: 1,
        meanMttrMs: 900000,
        p50MttrMs: 600000,
        p95MttrMs: 1800000,
        minMttrMs: 300000,
        maxMttrMs: 1800000,
        openCount: 2,
      },
    });
  });
});
