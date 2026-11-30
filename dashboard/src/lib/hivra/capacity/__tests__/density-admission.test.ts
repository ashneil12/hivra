import {
  DEFAULT_MAX_ACTIVE_VCPU_PER_CORE,
  DEFAULT_MAX_THIN_DATA_PERCENT,
  DEFAULT_MAX_THIN_METADATA_PERCENT,
  MIN_HOST_MEM_AVAILABLE_RESERVE_MIB,
  OVERCOMMIT_RATIO_CONSERVATIVE_RECLAIMED,
  OVERCOMMIT_RATIO_HARD_CEILING,
  OVERCOMMIT_RATIO_STOCK,
  computeServerDensityReport,
  evaluateDensityAdmission,
  isReclaimAwareAdmissionEnabled,
  resolveDensityAdmissionConfig,
  summarizeTieredSeats,
  type DensityAdmissionRequest,
  type DensityHostSnapshot,
  type DensitySeatSummary,
} from "../density-admission";

/**
 * Realistic 125 GiB RAM / 6-core Ryzen 5 3600 / 830 GiB LVM-thin server fixture.
 * Uses generic host identifier (`pve-test-1`) to keep the public tree clean.
 */
function makeHost(over: Partial<DensityHostSnapshot> = {}): DensityHostSnapshot {
  return {
    hostId: "pve-test-1",
    memTotalMib: 128_000, // 125 GiB
    memAvailableMib: 120_000,
    awakeCommittedRamMib: 0,
    ksmRun: 0,
    idleReclaimActive: false,
    pressure: {
      swapOutPages: 0,
      oomKills: 0,
      memPsiFullAvg10: 0,
      memPsiSomeAvg10: 0,
    },
    cpu: {
      physicalCores: 6,
      activeVcpuLoad: 0,
    },
    thinPool: {
      name: "vg/thinpool",
      sizeGib: 830,
      dataUsedPercent: 10,
      metadataUsedPercent: 5,
    },
    ...over,
  };
}

function makeRequest(over: Partial<DensityAdmissionRequest> = {}): DensityAdmissionRequest {
  return {
    ramMib: 4096,
    vcpus: 2,
    diskGib: 12,
    activeVcpuWeight: 1.0,
    ...over,
  };
}

describe("isReclaimAwareAdmissionEnabled & resolveDensityAdmissionConfig", () => {
  it.each([undefined, "", "false", "0", "off", "canary"])(
    "defaults OFF for HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED=%p",
    (value) => {
      expect(isReclaimAwareAdmissionEnabled({ HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: value })).toBe(false);
    },
  );

  it.each(["true", "TRUE", " 1 ", " True "])(
    "turns ON for HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED=%p",
    (value) => {
      expect(isReclaimAwareAdmissionEnabled({ HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: value })).toBe(true);
    },
  );

  it("enforces >= 8 GiB MemAvailable reserve and clamps overcommit ratio to [1.0, 2.0]", () => {
    const cfg = resolveDensityAdmissionConfig(
      {
        HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true",
        HIVRA_DENSITY_MEM_RESERVE_MIB: "2048",
        HIVRA_DENSITY_OVERCOMMIT_RATIO: "3.5",
      },
      {
        memAvailableReserveMib: 1024,
        reclaimOvercommitRatio: 5.0,
      },
    );
    expect(cfg.enabled).toBe(true);
    expect(cfg.memAvailableReserveMib).toBe(MIN_HOST_MEM_AVAILABLE_RESERVE_MIB);
    expect(cfg.reclaimOvercommitRatio).toBe(OVERCOMMIT_RATIO_HARD_CEILING);
    expect(cfg.maxActiveVcpuPerCore).toBe(DEFAULT_MAX_ACTIVE_VCPU_PER_CORE);
    expect(cfg.maxThinDataPercent).toBe(DEFAULT_MAX_THIN_DATA_PERCENT);
    expect(cfg.maxThinMetadataPercent).toBe(DEFAULT_MAX_THIN_METADATA_PERCENT);
  });
});

describe("Wall 1: Physical RAM, >= 8 GiB Reserve, KSM === 0, Pressure & Overcommit Ratios", () => {
  it("always preserves >= 8 GiB MemAvailable reserve", () => {
    const exactFit = evaluateDensityAdmission(
      makeHost({ memAvailableMib: 8192 + 4096 }),
      makeRequest({ ramMib: 4096 }),
    );
    expect(exactFit.admitted).toBe(true);
    expect(exactFit.blockingWall).toBe("none");
    expect(exactFit.projections.projectedMemAvailableMib).toBe(8192);

    const breach = evaluateDensityAdmission(
      makeHost({ memAvailableMib: 8192 + 4095 }),
      makeRequest({ ramMib: 4096 }),
    );
    expect(breach.admitted).toBe(false);
    expect(breach.blockingWall).toBe("ram");
    expect(breach.refusals.map((r) => r.code)).toContain("mem_available_reserve_breached");
  });

  it("refuses whenever KSM !== 0", () => {
    for (const ksmRun of [1, 2, -1, Number.NaN]) {
      const result = evaluateDensityAdmission(makeHost({ ksmRun }), makeRequest());
      expect(result.admitted).toBe(false);
      expect(result.blockingWall).toBe("pressure");
      expect(result.refusals.map((r) => r.code)).toContain("ksm_enabled");
    }
  });

  it("refuses on host swap-out, OOM kills, and memory PSI pressure", () => {
    const swapRefusal = evaluateDensityAdmission(
      makeHost({ pressure: { swapOutPages: 1, oomKills: 0, memPsiFullAvg10: 0 } }),
      makeRequest(),
    );
    expect(swapRefusal.admitted).toBe(false);
    expect(swapRefusal.blockingWall).toBe("pressure");
    expect(swapRefusal.refusals.map((r) => r.code)).toEqual(["host_swap_out_detected"]);

    const oomRefusal = evaluateDensityAdmission(
      makeHost({ pressure: { swapOutPages: 0, oomKills: 1, memPsiFullAvg10: 0 } }),
      makeRequest(),
    );
    expect(oomRefusal.admitted).toBe(false);
    expect(oomRefusal.blockingWall).toBe("pressure");
    expect(oomRefusal.refusals.map((r) => r.code)).toEqual(["host_oom_detected"]);

    const psiFullRefusal = evaluateDensityAdmission(
      makeHost({ pressure: { swapOutPages: 0, oomKills: 0, memPsiFullAvg10: 5.1 } }),
      makeRequest(),
    );
    expect(psiFullRefusal.admitted).toBe(false);
    expect(psiFullRefusal.blockingWall).toBe("pressure");
    expect(psiFullRefusal.refusals.map((r) => r.code)).toEqual(["host_mem_psi_pressure"]);

    const psiSomeRefusal = evaluateDensityAdmission(
      makeHost({ pressure: { swapOutPages: 0, oomKills: 0, memPsiFullAvg10: 2.0, memPsiSomeAvg10: 10.5 } }),
      makeRequest(),
    );
    expect(psiSomeRefusal.admitted).toBe(false);
    expect(psiSomeRefusal.blockingWall).toBe("pressure");
    expect(psiSomeRefusal.refusals.map((r) => r.code)).toEqual(["host_mem_psi_pressure"]);
  });

  it("enforces 1.0x stock ratio when feature flag is OFF even if host has idleReclaimActive=true", () => {
    // Usable RAM = 128_000 - 8_192 = 119_808 MiB.
    // 116_000 + 4_096 = 120_096 > 119_808 -> must refuse at 1.0x stock.
    const host = makeHost({
      memAvailableMib: 60_000,
      awakeCommittedRamMib: 116_000,
      idleReclaimActive: true,
    });
    const res = evaluateDensityAdmission(host, makeRequest({ ramMib: 4096 }), {
      env: { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "false", HIVRA_DENSITY_OVERCOMMIT_RATIO: "1.5" },
    });
    expect(res.featureEnabled).toBe(false);
    expect(res.mode).toBe("stock");
    expect(res.effectiveOvercommitRatio).toBe(OVERCOMMIT_RATIO_STOCK);
    expect(res.admitted).toBe(false);
    expect(res.refusals.map((r) => r.code)).toContain("ram_overcommit_ratio_exceeded");
  });

  it("stays at 1.0x stock when feature flag is ON but ASH-83 idle reclaim is NOT active on host", () => {
    const host = makeHost({
      memAvailableMib: 60_000,
      awakeCommittedRamMib: 116_000,
      idleReclaimActive: false,
    });
    const res = evaluateDensityAdmission(host, makeRequest({ ramMib: 4096 }), {
      env: { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true", HIVRA_DENSITY_OVERCOMMIT_RATIO: "1.5" },
    });
    expect(res.featureEnabled).toBe(true);
    expect(res.mode).toBe("stock");
    expect(res.effectiveOvercommitRatio).toBe(OVERCOMMIT_RATIO_STOCK);
    expect(res.admitted).toBe(false);
    expect(res.refusals.map((r) => r.code)).toContain("ram_overcommit_ratio_exceeded");
  });

  it("admits up to 1.5x conservative reclaimed ratio and refuses above 1.5x", () => {
    // Usable RAM = 119_808 MiB -> 1.5x cap = 179_712 MiB.
    const env = { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true" };
    const admit = evaluateDensityAdmission(
      makeHost({ memAvailableMib: 40_000, awakeCommittedRamMib: 175_616, idleReclaimActive: true }),
      makeRequest({ ramMib: 4096 }),
      { env },
    );
    expect(admit.admitted).toBe(true);
    expect(admit.mode).toBe("reclaimed");
    expect(admit.effectiveOvercommitRatio).toBe(OVERCOMMIT_RATIO_CONSERVATIVE_RECLAIMED);
    expect(admit.projections.projectedCommittedAwakeRamMib).toBe(179_712);

    const refuse = evaluateDensityAdmission(
      makeHost({ memAvailableMib: 40_000, awakeCommittedRamMib: 175_617, idleReclaimActive: true }),
      makeRequest({ ramMib: 4096 }),
      { env },
    );
    expect(refuse.admitted).toBe(false);
    expect(refuse.blockingWall).toBe("ram");
    expect(refuse.refusals.map((r) => r.code)).toContain("ram_overcommit_ratio_exceeded");
  });

  it("enforces 2.0x hard ceiling even when config requests higher", () => {
    // Usable RAM = 119_808 MiB -> 2.0x hard ceiling = 239_616 MiB.
    const env = {
      HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true",
      HIVRA_DENSITY_OVERCOMMIT_RATIO: "2.5",
    };
    const atCeiling = evaluateDensityAdmission(
      makeHost({ memAvailableMib: 30_000, awakeCommittedRamMib: 235_520, idleReclaimActive: true }),
      makeRequest({ ramMib: 4096 }),
      { env },
    );
    expect(atCeiling.effectiveOvercommitRatio).toBe(OVERCOMMIT_RATIO_HARD_CEILING);
    expect(atCeiling.admitted).toBe(true);

    const aboveCeiling = evaluateDensityAdmission(
      makeHost({ memAvailableMib: 30_000, awakeCommittedRamMib: 235_521, idleReclaimActive: true }),
      makeRequest({ ramMib: 4096 }),
      { env },
    );
    expect(aboveCeiling.effectiveOvercommitRatio).toBe(OVERCOMMIT_RATIO_HARD_CEILING);
    expect(aboveCeiling.admitted).toBe(false);
    expect(aboveCeiling.blockingWall).toBe("ram");
    expect(aboveCeiling.refusals.map((r) => r.code)).toContain("ram_overcommit_ratio_exceeded");
  });
});

describe("Wall 2: CPU Core Contention Guard", () => {
  it("caps simultaneous active vCPU load against physical host cores (6-core Ryzen 5 3600 budget)", () => {
    const ok = evaluateDensityAdmission(
      makeHost({ cpu: { physicalCores: 6, activeVcpuLoad: 4.0 } }),
      makeRequest({ vcpus: 2, activeVcpuWeight: 1.0 }),
    );
    expect(ok.admitted).toBe(true);
    expect(ok.projections.maxActiveVcpuBudget).toBe(6);
    expect(ok.projections.projectedActiveVcpuLoad).toBe(6);

    const starved = evaluateDensityAdmission(
      makeHost({ cpu: { physicalCores: 6, activeVcpuLoad: 4.5 } }),
      makeRequest({ vcpus: 2, activeVcpuWeight: 1.0 }),
    );
    expect(starved.admitted).toBe(false);
    expect(starved.blockingWall).toBe("cpu");
    expect(starved.refusals.map((r) => r.code)).toEqual(["cpu_core_contention"]);
  });

  it("honors activeVcpuWeight for partially active workloads", () => {
    const ok = evaluateDensityAdmission(
      makeHost({ cpu: { physicalCores: 6, activeVcpuLoad: 5.5 } }),
      makeRequest({ vcpus: 2, activeVcpuWeight: 0.25 }),
    );
    expect(ok.admitted).toBe(true);
    expect(ok.projections.projectedActiveVcpuLoad).toBe(6);
  });
});

describe("Wall 3: LVM-Thin Storage Guard (<= 75% data AND <= 60% metadata)", () => {
  it("enforces thin-data watermark <= 75% including projected seat disk", () => {
    // 12 GiB on 830 GiB pool = 1.4458%
    const ok = evaluateDensityAdmission(
      makeHost({
        thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 73.5, metadataUsedPercent: 20 },
      }),
      makeRequest({ diskGib: 12 }),
    );
    expect(ok.admitted).toBe(true);

    const overData = evaluateDensityAdmission(
      makeHost({
        thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 74.0, metadataUsedPercent: 20 },
      }),
      makeRequest({ diskGib: 12 }),
    );
    expect(overData.admitted).toBe(false);
    expect(overData.blockingWall).toBe("nvme-data");
    expect(overData.refusals.map((r) => r.code)).toEqual(["thin_data_watermark_exceeded"]);
  });

  it("enforces thin-metadata watermark <= 60% even when thin-data is low", () => {
    const atLimit = evaluateDensityAdmission(
      makeHost({
        thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 25, metadataUsedPercent: 60.0 },
      }),
      makeRequest({ diskGib: 12, metadataPercentDelta: 0 }),
    );
    expect(atLimit.admitted).toBe(true);

    const overMeta = evaluateDensityAdmission(
      makeHost({
        thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 25, metadataUsedPercent: 59.8 },
      }),
      makeRequest({ diskGib: 12, metadataPercentDelta: 0.5 }),
    );
    expect(overMeta.admitted).toBe(false);
    expect(overMeta.blockingWall).toBe("nvme-meta");
    expect(overMeta.refusals.map((r) => r.code)).toEqual(["thin_metadata_watermark_exceeded"]);
  });

  it("fails closed when thin-pool telemetry is missing or invalid", () => {
    const missing = evaluateDensityAdmission(makeHost({ thinPool: null }), makeRequest());
    expect(missing.admitted).toBe(false);
    expect(missing.blockingWall).toBe("nvme-data");
    expect(missing.refusals.map((r) => r.code)).toEqual(["thin_pool_unmeasured"]);

    const invalidHost = evaluateDensityAdmission(
      makeHost({ memTotalMib: 0, memAvailableMib: 100 }),
      makeRequest(),
    );
    expect(invalidHost.admitted).toBe(false);
    expect(invalidHost.refusals.map((r) => r.code)).toEqual(["invalid_input"]);
  });
});

describe("Wall 4: Tiered Sleep Accounting & 125 GiB / 6-core / 830 GiB Server Modeling", () => {
  it("tracks Awake Stock, Awake Reclaimed, Local-NVMe Hibernated (0 MiB RAM), and Cold-Offloaded (0 MiB RAM + 0 GiB NVMe)", () => {
    const seats: DensitySeatSummary[] = [
      { ramMib: 4096, vcpus: 2, nvmeDiskGib: 12, tier: "awake-stock" },
      { ramMib: 8192, vcpus: 2, nvmeDiskGib: 20, tier: "awake-stock" },
      { ramMib: 4096, vcpus: 2, nvmeDiskGib: 12, tier: "awake-reclaimed", physicalRamMib: 2600 },
      { ramMib: 4096, vcpus: 2, nvmeDiskGib: 12, tier: "awake-reclaimed", physicalRamMib: 2500 },
      { ramMib: 8192, vcpus: 2, nvmeDiskGib: 20, tier: "hibernated-nvme" },
      { ramMib: 4096, vcpus: 2, nvmeDiskGib: 12, tier: "hibernated-nvme" },
      { ramMib: 8192, vcpus: 2, nvmeDiskGib: 20, tier: "cold-offloaded" },
      { ramMib: 4096, vcpus: 2, nvmeDiskGib: 12, tier: "cold-offloaded" },
    ];

    const tiers = summarizeTieredSeats(seats);
    expect(tiers.awakeStock).toEqual({
      count: 2,
      committedRamMib: 12_288,
      physicalRamMib: 12_288,
      nvmeDiskGib: 32,
    });
    expect(tiers.awakeReclaimed).toEqual({
      count: 2,
      committedRamMib: 8_192,
      physicalRamMib: 5_100,
      nvmeDiskGib: 24,
    });
    expect(tiers.hibernatedNvme).toEqual({
      count: 2,
      committedRamMib: 0,
      physicalRamMib: 0,
      nvmeDiskGib: 32,
    });
    expect(tiers.coldOffloaded).toEqual({
      count: 2,
      committedRamMib: 0,
      physicalRamMib: 0,
      nvmeDiskGib: 0,
    });
    expect(tiers.totalSeats).toBe(8);
    expect(tiers.totalAwakeSeats).toBe(4);
    expect(tiers.totalAwakeCommittedRamMib).toBe(20_480);
    expect(tiers.totalLocalNvmeGib).toBe(88);
  });

  it("models exact remaining 4 GiB and 8 GiB KVM slots on a 125 GiB / 6-core / 830 GiB server across 1.0x, 1.5x, and 2.0x", () => {
    const baseHost = makeHost({
      hostId: "example-host",
      memTotalMib: 128_000, // 125 GiB
      memAvailableMib: 124_000,
      awakeCommittedRamMib: 0,
      idleReclaimActive: true,
      cpu: { physicalCores: 6, activeVcpuLoad: 0 },
      thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 5, metadataUsedPercent: 3 },
    });

    // Give plenty of CPU headroom per seat (activeVcpuWeight=0.05 -> 0.1 active vCPU/seat -> 60 CPU slots)
    // so RAM is clearly the first bottleneck wall on 1.0x and 1.5x.
    const lowConcurrency = { activeVcpuWeight: 0.05 };

    // 1.0x Stock (feature flag OFF)
    const stock = computeServerDensityReport(baseHost, [], {
      env: { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "false" },
      profile4Gib: lowConcurrency,
      profile8Gib: lowConcurrency,
    });
    expect(stock.mode).toBe("stock");
    expect(stock.effectiveOvercommitRatio).toBe(1.0);
    expect(stock.usableRamMib).toBe(119_808);
    // (124_000 - 8_192) / 4096 = 28; (124_000 - 8_192) / 8192 = 14
    expect(stock.slots4Gib.byWall.ram).toBe(28);
    expect(stock.slots4Gib.remainingSlots).toBe(28);
    expect(stock.slots4Gib.firstBottleneckWall).toBe("ram");
    expect(stock.slots4Gib.blockingWall).toBe("none");
    expect(stock.slots8Gib.byWall.ram).toBe(14);
    expect(stock.slots8Gib.remainingSlots).toBe(14);

    // 1.5x Conservative Reclaimed
    const reclaimed15 = computeServerDensityReport(baseHost, [], {
      env: { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true", HIVRA_DENSITY_OVERCOMMIT_RATIO: "1.5" },
      profile4Gib: lowConcurrency,
      profile8Gib: lowConcurrency,
    });
    expect(reclaimed15.mode).toBe("reclaimed");
    expect(reclaimed15.effectiveOvercommitRatio).toBe(1.5);
    expect(reclaimed15.maxCommittedAwakeRamMib).toBe(179_712);
    // 4 GiB: floor(115_808 / ceil(4096/1.5=2731)) = 42; overcommit floor(179_712 / 4096) = 43 -> 42
    expect(reclaimed15.slots4Gib.byWall.ram).toBe(42);
    expect(reclaimed15.slots4Gib.remainingSlots).toBe(42);
    expect(reclaimed15.slots4Gib.firstBottleneckWall).toBe("ram");
    // 8 GiB: floor(115_808 / ceil(8192/1.5=5462)) = 21; overcommit floor(179_712 / 8192) = 21 -> 21
    expect(reclaimed15.slots8Gib.byWall.ram).toBe(21);
    expect(reclaimed15.slots8Gib.remainingSlots).toBe(21);

    // 2.0x Hard Ceiling: RAM expands to 56x 4 GiB, so NVMe-data (48 slots at 12 GiB) hits FIRST!
    const reclaimed20 = computeServerDensityReport(baseHost, [], {
      env: { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true", HIVRA_DENSITY_OVERCOMMIT_RATIO: "2.0" },
      profile4Gib: lowConcurrency,
      profile8Gib: lowConcurrency,
    });
    expect(reclaimed20.effectiveOvercommitRatio).toBe(2.0);
    expect(reclaimed20.slots4Gib.byWall.ram).toBe(56);
    expect(reclaimed20.slots4Gib.byWall.nvmeData).toBe(48);
    expect(reclaimed20.slots4Gib.remainingSlots).toBe(48);
    expect(reclaimed20.slots4Gib.firstBottleneckWall).toBe("nvme-data");
    expect(reclaimed20.firstBottleneckWall).toBe("nvme-data");
    // 8 GiB: RAM=28, nvmeData=floor(581/20)=29 -> RAM hits first at 28
    expect(reclaimed20.slots8Gib.byWall.ram).toBe(28);
    expect(reclaimed20.slots8Gib.remainingSlots).toBe(28);
    expect(reclaimed20.slots8Gib.firstBottleneckWall).toBe("ram");
  });

  it("identifies cpu, nvme-meta, and pressure as firstBottleneckWall when they are tightest", () => {
    // CPU-bound host (default activeVcpuWeight=0.25 -> 0.5 active vCPU per seat -> 12 slots on 6 cores)
    const cpuBound = computeServerDensityReport(
      makeHost({ cpu: { physicalCores: 6, activeVcpuLoad: 5.0 } }),
      [],
    );
    expect(cpuBound.slots4Gib.byWall.cpu).toBe(2);
    expect(cpuBound.slots4Gib.remainingSlots).toBe(2);
    expect(cpuBound.firstBottleneckWall).toBe("cpu");
    expect(cpuBound.slots4Gib.blockingWall).toBe("none");

    // Metadata-bound host (metadataUsedPercent=59.5 -> only 2 slots at 0.25%/seat before 60%)
    const metaBound = computeServerDensityReport(
      makeHost({
        thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 20, metadataUsedPercent: 59.5 },
      }),
      [],
      { profile4Gib: { activeVcpuWeight: 0.05 } },
    );
    expect(metaBound.slots4Gib.byWall.nvmeMeta).toBe(2);
    expect(metaBound.slots4Gib.remainingSlots).toBe(2);
    expect(metaBound.firstBottleneckWall).toBe("nvme-meta");

    // Pressure-blocked host (KSM=1 -> 0 remaining slots, pressure bottleneck)
    const pressureBound = computeServerDensityReport(makeHost({ ksmRun: 1 }), []);
    expect(pressureBound.slots4Gib.remainingSlots).toBe(0);
    expect(pressureBound.slots8Gib.remainingSlots).toBe(0);
    expect(pressureBound.firstBottleneckWall).toBe("pressure");
    expect(pressureBound.slots4Gib.blockingWall).toBe("pressure");
    expect(pressureBound.pressureRefusals.map((r) => r.code)).toContain("ksm_enabled");
  });

  it("does not charge RAM for hibernated-nvme seats or RAM/NVMe for cold-offloaded seats", () => {
    const seats: DensitySeatSummary[] = [
      ...Array.from({ length: 10 }, () => ({
        ramMib: 4096,
        vcpus: 2,
        nvmeDiskGib: 12,
        tier: "awake-reclaimed" as const,
        physicalRamMib: 2600,
      })),
      ...Array.from({ length: 30 }, () => ({
        ramMib: 4096,
        vcpus: 2,
        nvmeDiskGib: 12,
        tier: "hibernated-nvme" as const,
      })),
      ...Array.from({ length: 100 }, () => ({
        ramMib: 8192,
        vcpus: 2,
        nvmeDiskGib: 20,
        tier: "cold-offloaded" as const,
      })),
    ];

    const report = computeServerDensityReport(
      makeHost({
        memAvailableMib: 94_000,
        awakeCommittedRamMib: 40_960,
        idleReclaimActive: true,
        thinPool: { name: "vg/thinpool", sizeGib: 830, dataUsedPercent: 58, metadataUsedPercent: 25 },
      }),
      seats,
      {
        env: { HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "true", HIVRA_DENSITY_OVERCOMMIT_RATIO: "1.5" },
        profile4Gib: { activeVcpuWeight: 0.05 },
      },
    );

    expect(report.tiers.totalSeats).toBe(140);
    expect(report.tiers.totalAwakeSeats).toBe(10);
    expect(report.tiers.totalAwakeCommittedRamMib).toBe(40_960);
    expect(report.tiers.hibernatedNvme.committedRamMib).toBe(0);
    expect(report.tiers.coldOffloaded.committedRamMib).toBe(0);
    expect(report.tiers.coldOffloaded.nvmeDiskGib).toBe(0);
    expect(report.tiers.totalLocalNvmeGib).toBe(480); // 10*12 + 30*12 + 0
    // 58% -> 75% on 830 GiB = 141.1 GiB -> 11x 4 GiB seats before nvme-data hits first!
    expect(report.slots4Gib.byWall.nvmeData).toBe(11);
    expect(report.slots4Gib.firstBottleneckWall).toBe("nvme-data");
  });
});
