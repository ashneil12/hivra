import { PLANS, getPlan, getStripePriceId, formatPrice, ACTIVE_PLAN_KEYS } from '@/lib/subscription';

describe('Subscription Plans', () => {
  describe('PLANS', () => {
    it('defines exactly the available plan definitions', () => {
      expect(Object.keys(PLANS)).toEqual([
        'free',
        'operator',
        'fleet',
        'command',
      ]);
    });

    it.each(Object.entries(PLANS))('%s has valid structure', (_key, plan) => {
      expect(plan.name).toBeTruthy();
      expect(plan.price).toBeGreaterThanOrEqual(0);
      expect(plan.maxAgents).toBeGreaterThanOrEqual(1);
      expect(plan.maxCpuPerAgent).toBeGreaterThan(0);
      expect(plan.maxRamPerAgent).toBeGreaterThanOrEqual(1024);
      expect(plan.totalCpu).toBeGreaterThan(0);
      expect(plan.totalRam).toBeGreaterThan(0);
      expect(plan.features.length).toBeGreaterThan(0);
      expect(plan.specs).toBeDefined();
    });

    it('higher base tiers have more resources', () => {
      expect(PLANS.operator.totalCpu).toBeGreaterThan(PLANS.free.totalCpu);
      expect(PLANS.fleet.totalCpu).toBeGreaterThan(PLANS.operator.totalCpu);
      expect(PLANS.command.totalCpu).toBeGreaterThan(PLANS.fleet.totalCpu);
      expect(PLANS.free.maxAgents).toBe(1);
      expect(PLANS.operator.maxAgents).toBe(8);
      expect(PLANS.fleet.maxAgents).toBe(16);
      expect(PLANS.command.maxAgents).toBe(40);
    });

    it('total resources can accommodate maxAgents at per-agent caps', () => {
      for (const plan of Object.values(PLANS)) {
        // At minimum, the pool should support at least one agent at max per-agent specs
        expect(plan.totalCpu).toBeGreaterThanOrEqual(plan.maxCpuPerAgent);
        expect(plan.totalRam).toBeGreaterThanOrEqual(plan.maxRamPerAgent);
      }
    });

    it('keeps public plan copy aligned with slot limits instead of unlimited profiles', () => {
      const forbidden = [
        /unlimited/i,
        /operator profiles?/i,
        /operator profiels?/i,
      ];

      for (const plan of Object.values(PLANS)) {
        const copy = [
          plan.description,
          plan.tagline,
          ...plan.features,
          ...Object.values(plan.specs),
        ].join(" ");

        for (const pattern of forbidden) {
          expect(copy).not.toMatch(pattern);
        }

        // The free account holds no Hivra-run computer, so its specs name none.
        if (plan.name !== "Free") expect(plan.specs.agents).toContain(String(plan.maxAgents));
      }
    });

    it('lists no perk that does not exist yet', () => {
      for (const plan of Object.values(PLANS)) {
        expect(plan.features.join(' ')).not.toMatch(/marketplace|Email support/i);
      }
    });

    it("states each paid plan's specs from its own numbers", () => {
      for (const plan of Object.values(PLANS)) {
        if (plan.name === 'Free') continue;
        expect(plan.specs.cpu).toBe(`${plan.totalCpu} vCPU total`);
        expect(plan.specs.ram).toBe(`${plan.totalRam / 1024}GB total`);
      }
    });

    it('names pooled-agent counts in sellable plan descriptions', () => {
      for (const key of ACTIVE_PLAN_KEYS) {
        const plan = PLANS[key];
        if (key === "free") {
          expect(plan.description).toMatch(/own computer/i);
          expect(plan.description).toMatch(/paid plan/i);
          continue;
        }
        expect(plan.description).toMatch(new RegExp(`\\b${plan.maxAgents}\\b`));
        expect(plan.description).toMatch(/pooled agent/i);
      }
    });
  });

  describe('getPlan()', () => {
    it('returns correct plan for valid key (UI labels Pro/Power, internal keys operator/fleet)', () => {
      expect(getPlan('operator').name).toBe('Pro');
      expect(getPlan('fleet').name).toBe('Power');
      expect(getPlan('command').name).toBe('Command');
    });

    it('falls back to operator for invalid key', () => {
      expect(getPlan('nonexistent').name).toBe('Pro');
      expect(getPlan('').name).toBe('Pro');
    });
  });

  describe('getStripePriceId()', () => {
    it('throws when Stripe Price ID not configured', () => {
      const original = PLANS.operator.stripePriceId;
      // @ts-expect-error - overriding readonly for test
      PLANS.operator.stripePriceId = "";
      
      expect(() => getStripePriceId('operator')).toThrow('Stripe Price ID not configured');
      
      // @ts-expect-error - restoring readonly for test
      PLANS.operator.stripePriceId = original;
    });
  });

  describe('formatPrice()', () => {
    it('formats cents correctly', () => {
      expect(formatPrice(1900)).toBe('$19');
      expect(formatPrice(2900)).toBe('$29');
      expect(formatPrice(4900)).toBe('$49');
    });
  });

  describe('ACTIVE_PLAN_KEYS', () => {
    it('contains all sellable plan keys', () => {
      expect(ACTIVE_PLAN_KEYS).toEqual(['free', 'operator', 'fleet']);
    });
  });

  describe('pricing structure', () => {
    it('has expected prices (Pro/Power launch rates; Command $99/mo)', () => {
      expect(PLANS.free.price).toBe(0);
      expect(PLANS.operator.price).toBe(999);
      expect(PLANS.fleet.price).toBe(1999);
      expect(PLANS.command.price).toBe(9900);
    });

    it('free: one agent, 0.5 CPU, 1GB', () => {
      expect(PLANS.free.name).toBe('Free');
      expect(PLANS.free.maxAgents).toBe(1);
      expect(PLANS.free.maxCpuPerAgent).toBe(0.5);
      expect(PLANS.free.maxRamPerAgent).toBe(1024);
      expect(PLANS.free.totalCpu).toBe(0.5);
      expect(PLANS.free.totalRam).toBe(1024);
    });

    it('operator: 8 pooled agents, 2 CPU, 4GB, 40GB SSD', () => {
      expect(PLANS.operator.maxAgents).toBe(8);
      expect(PLANS.operator.totalCpu).toBe(2);
      expect(PLANS.operator.totalRam).toBe(4096);
      expect(PLANS.operator.totalStorageGb).toBe(40);
    });

    it('fleet: 16 pooled agents, 4 CPU, 8GB, 100GB SSD', () => {
      expect(PLANS.fleet.maxAgents).toBe(16);
      expect(PLANS.fleet.maxCpuPerAgent).toBe(4);
      expect(PLANS.fleet.maxRamPerAgent).toBe(8192);
      expect(PLANS.fleet.totalCpu).toBe(4);
      expect(PLANS.fleet.totalRam).toBe(8192);
      expect(PLANS.fleet.totalStorageGb).toBe(100);
    });

    it('command: 40 pooled agents, 16 CPU, 32GB, 320GB SSD (8 vCPU / 16GB per VM cap)', () => {
      expect(PLANS.command.maxAgents).toBe(40);
      expect(PLANS.command.maxCpuPerAgent).toBe(8);
      expect(PLANS.command.maxRamPerAgent).toBe(16384);
      expect(PLANS.command.totalCpu).toBe(16);
      expect(PLANS.command.totalRam).toBe(32768);
      expect(PLANS.command.totalStorageGb).toBe(320);
    });
  });

  describe('no trials', () => {
    it('no plan carries a trial field', () => {
      for (const plan of Object.values(PLANS)) {
        expect(plan).not.toHaveProperty('trialDays');
      }
    });
  });
});
