'use strict';

/**
 * Client tunables served to the app at startup.
 *
 * These exist so thresholds can be retuned from measurements without shipping a
 * new APK. The app keeps its own copy of these defaults and falls back to them
 * when it cannot reach the server, so a drive in a no-signal area still works —
 * that is the normal case for wardriving, not an edge case.
 *
 * Because a bad value here silently changes what every client collects, every
 * field is range-checked on write AND on read, and anything invalid falls back
 * to the default rather than propagating. A typo that stopped collection fleet
 * wide would look exactly like "the mesh got quiet".
 */

const DEFAULTS = {
  regionDiscovery: {
    // Signal floor for spending an anon request on a repeater.
    //
    // A repeater only answers a request that arrives by a direct route, so
    // asking one we can barely hear wastes airtime and the batch budget. These
    // start at the noise floor — deliberately permissive, because the answer
    // rate versus signal has not been measured yet and a tight threshold would
    // hide the very curve we need to set it from. Tighten once drive data says
    // where replies actually stop.
    //
    // Note the asymmetry: RSSI is what WE hear from THEM. Repeaters generally
    // sit higher with better antennas, so a strong reading overstates our
    // ability to reach them. The eventual value has to come from measured reply
    // rates, not from link-budget reasoning.
    minRssi: -118,
    minSnr: -15,

    // One attempt while moving. A retry from a vehicle is the same question
    // asked several hundred metres further on, not a second try at the same
    // link.
    attempts: 1,

    // Ceiling on one ping's worth of region requests.
    batchBudgetSeconds: 25,
    perAttemptTimeoutSeconds: 8,
  },
};

/** Allowed ranges. Anything outside these is treated as absent. */
const RANGES = {
  regionDiscovery: {
    minRssi: [-140, -30],
    minSnr: [-25, 15],
    attempts: [1, 4],
    batchBudgetSeconds: [5, 120],
    perAttemptTimeoutSeconds: [2, 30],
  },
};

function coerce(section, key, value) {
  const range = RANGES[section]?.[key];
  if (!range) return undefined;                       // unknown key — drop it
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const [lo, hi] = range;
  if (value < lo || value > hi) return undefined;
  return value;
}

/**
 * Merge a stored config over the defaults, dropping anything invalid.
 * Always returns a complete, usable object.
 */
function withDefaults(stored) {
  const out = {};
  for (const [section, defaults] of Object.entries(DEFAULTS)) {
    out[section] = { ...defaults };
    const given = stored && typeof stored === 'object' ? stored[section] : null;
    if (!given || typeof given !== 'object') continue;
    for (const [key, value] of Object.entries(given)) {
      const ok = coerce(section, key, value);
      if (ok !== undefined) out[section][key] = ok;
    }
  }
  return out;
}

/**
 * Validate a proposed config for writing.
 * Returns { value } on success or { error } describing the first bad field.
 */
function validate(input) {
  if (!input || typeof input !== 'object') {
    return { error: 'config object required' };
  }
  const out = {};
  for (const [section, given] of Object.entries(input)) {
    if (!RANGES[section]) return { error: `unknown section "${section}"` };
    if (!given || typeof given !== 'object') {
      return { error: `"${section}" must be an object` };
    }
    out[section] = {};
    for (const [key, value] of Object.entries(given)) {
      const range = RANGES[section][key];
      if (!range) return { error: `unknown key "${section}.${key}"` };
      const ok = coerce(section, key, value);
      if (ok === undefined) {
        return {
          error: `"${section}.${key}" must be a number in [${range[0]}, ${range[1]}]`,
        };
      }
      out[section][key] = ok;
    }
  }
  return { value: out };
}

module.exports = { DEFAULTS, RANGES, withDefaults, validate };
