'use strict';

const { DEFAULTS, withDefaults, validate } = require('../lib/app_config');

// These tunables are pushed to every client, so a value that gets through
// unchecked changes what the whole fleet collects — and the failure is silent,
// because "nobody is asking any repeaters" looks exactly like a quiet mesh.
// Hence the emphasis below on rejecting bad input and on always returning
// something usable.

describe('withDefaults', () => {
  test('returns a complete config when nothing is stored', () => {
    expect(withDefaults(null)).toEqual(DEFAULTS);
    expect(withDefaults(undefined)).toEqual(DEFAULTS);
    expect(withDefaults({})).toEqual(DEFAULTS);
  });

  test('applies a valid override and leaves siblings alone', () => {
    const out = withDefaults({ regionDiscovery: { minRssi: -105 } });
    expect(out.regionDiscovery.minRssi).toBe(-105);
    expect(out.regionDiscovery.minSnr).toBe(DEFAULTS.regionDiscovery.minSnr);
    expect(out.regionDiscovery.attempts).toBe(DEFAULTS.regionDiscovery.attempts);
  });

  test('falls back to the default for an out-of-range stored value', () => {
    // A row written before a range narrowed must not reach clients.
    const out = withDefaults({ regionDiscovery: { minRssi: -400 } });
    expect(out.regionDiscovery.minRssi).toBe(DEFAULTS.regionDiscovery.minRssi);
  });

  test('ignores unknown sections and keys rather than passing them through', () => {
    const out = withDefaults({
      regionDiscovery: { minRssi: -100, bogusKey: 5 },
      bogusSection: { x: 1 },
    });
    expect(out.regionDiscovery.minRssi).toBe(-100);
    expect(out.regionDiscovery.bogusKey).toBeUndefined();
    expect(out.bogusSection).toBeUndefined();
  });

  test('rejects non-numeric and non-finite values', () => {
    for (const bad of ['-100', null, true, NaN, Infinity, {}, []]) {
      const out = withDefaults({ regionDiscovery: { minRssi: bad } });
      expect(out.regionDiscovery.minRssi).toBe(DEFAULTS.regionDiscovery.minRssi);
    }
  });

  test('survives a garbage stored value without throwing', () => {
    for (const bad of ['nonsense', 42, [], true]) {
      expect(() => withDefaults(bad)).not.toThrow();
      expect(withDefaults(bad)).toEqual(DEFAULTS);
    }
  });

  test('does not mutate DEFAULTS across calls', () => {
    withDefaults({ regionDiscovery: { minRssi: -60 } });
    expect(DEFAULTS.regionDiscovery.minRssi).toBe(-118);
  });
});

describe('validate', () => {
  test('accepts a well-formed override', () => {
    const { value, error } = validate({ regionDiscovery: { minRssi: -100, attempts: 2 } });
    expect(error).toBeUndefined();
    expect(value).toEqual({ regionDiscovery: { minRssi: -100, attempts: 2 } });
  });

  test('rejects an out-of-range value with a message naming the field', () => {
    const { error } = validate({ regionDiscovery: { minRssi: 0 } });
    expect(error).toMatch(/regionDiscovery\.minRssi/);
  });

  test('rejects unknown sections and keys instead of silently dropping them', () => {
    // Dropping a typo'd key would report success while changing nothing, which
    // is the worst outcome for someone tuning a threshold.
    expect(validate({ nope: { a: 1 } }).error).toMatch(/unknown section/);
    expect(validate({ regionDiscovery: { nope: 1 } }).error).toMatch(/unknown key/);
  });

  test('rejects non-objects', () => {
    for (const bad of [null, undefined, 'x', 5, true]) {
      expect(validate(bad).error).toBeTruthy();
    }
    expect(validate({ regionDiscovery: 5 }).error).toMatch(/must be an object/);
  });

  test('accepts the range boundaries', () => {
    expect(validate({ regionDiscovery: { minRssi: -140 } }).error).toBeUndefined();
    expect(validate({ regionDiscovery: { minRssi: -30 } }).error).toBeUndefined();
    expect(validate({ regionDiscovery: { minRssi: -141 } }).error).toBeTruthy();
    expect(validate({ regionDiscovery: { minRssi: -29 } }).error).toBeTruthy();
  });

  test('attempts stays within what the firmware rate limit allows', () => {
    // anon_limiter(4, 180) is per repeater and shared with the owner/clock
    // request types, so 4 is the ceiling.
    expect(validate({ regionDiscovery: { attempts: 4 } }).error).toBeUndefined();
    expect(validate({ regionDiscovery: { attempts: 5 } }).error).toBeTruthy();
    expect(validate({ regionDiscovery: { attempts: 0 } }).error).toBeTruthy();
  });

  test('a validated value round-trips through withDefaults unchanged', () => {
    const { value } = validate({ regionDiscovery: { minRssi: -95, minSnr: -8 } });
    const effective = withDefaults(value);
    expect(effective.regionDiscovery.minRssi).toBe(-95);
    expect(effective.regionDiscovery.minSnr).toBe(-8);
  });
});
