// Release version resolution and validation (DO-798).
//
// The release workflow derives the release version from the git tag (vX.Y.Z)
// or a manual workflow_dispatch input, then checks it against the committed
// package.json and mygo.json versions so the three version sources (SPA,
// desktop, release tag) can never drift. The pure helpers are unit-tested;
// the `check` command is what the workflow runs.

export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/;

/**
 * Normalize a raw version string: trim, strip a leading "v", and validate the
 * semver shape. Returns the bare version ("0.1.0") or null when invalid.
 */
export function normalizeVersion(raw) {
  const v = String(raw ?? '').trim().replace(/^v/, '');
  return SEMVER.test(v) ? v : null;
}

/**
 * Compare the release version against the committed component versions.
 * Returns a list of human-readable drift errors; empty means they all match.
 */
export function versionDriftErrors(version, pkgVersion, mygoVersion) {
  const errors = [];
  if (pkgVersion !== version) {
    errors.push(`package.json version ${pkgVersion} != release version ${version}`);
  }
  if (mygoVersion !== version) {
    errors.push(`mygo.json version ${mygoVersion} != release version ${version}`);
  }
  return errors;
}

const isMain =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  const [cmd, raw, pkg, mygo] = process.argv.slice(2);
  if (cmd !== 'check') {
    console.error('usage: node scripts/release-version.mjs check <version> <pkg-version> <mygo-version>');
    process.exit(2);
  }
  const version = normalizeVersion(raw);
  if (!version) {
    console.error(`invalid release version: ${JSON.stringify(raw)} (want X.Y.Z, optionally prefixed with v)`);
    process.exit(1);
  }
  const errors = versionDriftErrors(version, pkg, mygo);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  console.log(version);
}
