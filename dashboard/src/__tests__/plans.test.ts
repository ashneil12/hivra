import { isPlanUpgrade, getPlanDiff, getPlan, formatPrice } from '../lib/subscription/plans';

describe('Subscription Plans Logic', () => {
  describe('isPlanUpgrade', () => {
    it('should correctly identify a plan upgrade', () => {
      expect(isPlanUpgrade('operator', 'fleet')).toBe(true);
      expect(isPlanUpgrade('operator', 'command')).toBe(true);
      expect(isPlanUpgrade('fleet', 'command')).toBe(true);
    });

    it('should return false for plan downgrades or same plan', () => {
      expect(isPlanUpgrade('command', 'fleet')).toBe(false);
      expect(isPlanUpgrade('fleet', 'operator')).toBe(false);
      expect(isPlanUpgrade('operator', 'operator')).toBe(false);
    });
  });

  describe('getPlanDiff', () => {
    it('should return more agent slots when upgrading', () => {
      const diff = getPlanDiff('operator', 'fleet');
      expect(diff.agents).toBe(8); // 16 - 8
      expect(diff.cpu).toBe(2); // 4 - 2
      expect(diff.ramGb).toBe(4); // 8 - 4
      expect(diff.storageGb).toBe(60); // 100 - 40
    });

    it('should return negative differences for resources when downgrading', () => {
      const diff = getPlanDiff('command', 'operator');
      expect(diff.agents).toBe(-32); // 8 - 40
      expect(diff.cpu).toBe(-14); // 2 - 16
      expect(diff.ramGb).toBe(-28); // 4 - 32
      expect(diff.storageGb).toBe(-280); // 40 - 320
    });
  });

  describe('getPlan', () => {
    it('should return the correct plan object', () => {
      // Internal key is `fleet`; user-facing label is "Power".
      const plan = getPlan('fleet');
      expect(plan.name).toBe('Power');
      expect(plan.maxAgents).toBe(16);
    });

    it('should fallback to operator for invalid plan keys', () => {
      // Internal fallback is the `operator` key; UI label is "Pro".
      const plan = getPlan('non_existent_plan');
      expect(plan.name).toBe('Pro');
      expect(plan.maxAgents).toBe(8);
    });
  });

  describe('formatPrice', () => {
    it('should correctly format cents to dollars string', () => {
      expect(formatPrice(1900)).toBe('$19');
      expect(formatPrice(4900)).toBe('$49');
      expect(formatPrice(0)).toBe('$0');
    });
  });
});
