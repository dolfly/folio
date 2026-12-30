import { describe, expect, it } from 'vitest';
import { normalizeVersion, versionDriftErrors } from '../scripts/release-version.mjs';

/**
 * DO-798 release pipeline guard. The release version is the one source of
 * truth that must agree with the committed package.json (SPA) and mygo.json
 * (desktop) versions; otherwise the tag, the SPA bundle and the desktop
 * installer would ship with different version numbers. These tests pin the
 * tag/input normalisation and the drift detection the workflow runs.
 */

describe('normalizeVersion', () => {
  it('strips the leading v from a git tag', () => {
    expect(normalizeVersion('v0.1.0')).toBe('0.1.0');
  });

  it('accepts a bare version', () => {
    expect(normalizeVersion('0.1.0')).toBe('0.1.0');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeVersion('  1.2.3  ')).toBe('1.2.3');
  });

  it('accepts a prerelease suffix', () => {
    expect(normalizeVersion('v0.1.0-beta.2')).toBe('0.1.0-beta.2');
  });

  it('rejects a non-semver value', () => {
    expect(normalizeVersion('not-a-version')).toBeNull();
  });

  it('rejects an empty or missing value', () => {
    expect(normalizeVersion('')).toBeNull();
    expect(normalizeVersion(undefined)).toBeNull();
    expect(normalizeVersion(null)).toBeNull();
  });

  it('rejects a leading zero segment', () => {
    expect(normalizeVersion('0.01.0')).toBeNull();
  });

  it('rejects a bare v', () => {
    expect(normalizeVersion('v')).toBeNull();
  });
});

describe('versionDriftErrors', () => {
  it('reports no error when all three versions agree', () => {
    expect(versionDriftErrors('0.1.0', '0.1.0', '0.1.0')).toEqual([]);
  });

  it('flags a package.json drift', () => {
    const errors = versionDriftErrors('0.1.0', '0.0.0', '0.1.0');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('package.json');
  });

  it('flags a mygo.json drift', () => {
    const errors = versionDriftErrors('0.1.0', '0.1.0', '1.1.0');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('mygo.json');
  });

  it('flags both drifts at once', () => {
    expect(versionDriftErrors('0.1.0', '0.0.0', '1.1.0')).toHaveLength(2);
  });
});
