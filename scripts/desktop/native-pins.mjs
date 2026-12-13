import {createHash} from 'node:crypto';
import {constants, lstatSync, readFileSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

// Release pins for the standalone Mac runtimes (not Electron's embedded Node).
export const nativeVersions = Object.freeze({ node: '24.24.0', postgres: '17.12', pgvector: '0.8.7', openssl: '3.5.10' });
export const nativeSources = Object.freeze([
  Object.freeze({name: `postgresql-${nativeVersions.postgres}`, url: `https://ftp.postgresql.org/pub/source/v${nativeVersions.postgres}/postgresql-${nativeVersions.postgres}.tar.bz2`, sha256: '9cf136a703d8ee2f83465c43be4e9e8e7930c82b0bfba13be7e2537be769ac55'}),
  Object.freeze({name: `openssl-${nativeVersions.openssl}`, url: `https://github.com/openssl/openssl/releases/download/openssl-${nativeVersions.openssl}/openssl-${nativeVersions.openssl}.tar.gz`, sha256: '809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03'}),
  Object.freeze({name: `pgvector-${nativeVersions.pgvector}`, url: `https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v${nativeVersions.pgvector}`, sha256: 'cac0b10c360f05b2d521200105ba3697e773d4cd3731f5a915a7e37ebe0bea85'}),
]);
export const nodeArchiveSha256 = 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14';

// Only these reviewed paths may participate. Never open a path from a receipt.
// Record the relocation recipe as well as the inputs to the native compiler.
const recipeFiles = [
  'apps/desktop/src/integrity.ts',
  'apps/desktop/scripts/runtime-links.mjs',
  'scripts/desktop/build-native-mac.mjs',
  'scripts/desktop/font-attribution.mjs',
  'scripts/desktop/native-build-inputs.mjs',
  'scripts/desktop/native-distribution.mjs',
  'scripts/desktop/native-pins.mjs',
  'scripts/desktop/native-relocation.mjs',
  'scripts/desktop/native-stage.mjs',
  'scripts/desktop/pg-config-alias.mjs',
  'scripts/desktop/prepare-native.mjs',
  'scripts/desktop/runtime-dependencies.mjs',
];
export function nativeBuildRecipe() {
  return recipeFiles.map(path => {
    const file = resolve(import.meta.dirname, '../..', path);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error('Invalid native recipe input: ' + path);
    const bytes = readFileSync(file, {flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK});
    return {path, sha256: createHash('sha256').update(bytes).digest('hex')};
  });
}

export function assertNativeBuildPins(provenance) {
  if (provenance?.platform !== 'darwin-arm64' || provenance.inputPolicy !== 'fresh-extraction-no-built-cache' ||
      provenance.stage !== 'native-install-before-relocation' ||
      ['postgres', 'pgvector', 'openssl'].some(key => provenance[key] !== nativeVersions[key]) ||
      !isDeepStrictEqual(provenance.sources, nativeSources) ||
      !isDeepStrictEqual(provenance.recipe, nativeBuildRecipe()) ||
      !Array.isArray(provenance.inventory) || !provenance.inventory.length) {
    throw new Error('Native build provenance does not match the release pins. Rebuild with build-native-mac.mjs before preparing the package.');
  }
}

export function assertNativePackagePins(manifest, expectedProvenanceSha256) {
  if (manifest?.platform !== 'darwin-arm64' || Object.entries(nativeVersions).some(([key, version]) => manifest[key] !== version) ||
      manifest.nodeArchiveSha256 !== nodeArchiveSha256 || typeof manifest.buildProvenanceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(manifest.buildProvenanceSha256) ||
      (expectedProvenanceSha256 !== undefined && manifest.buildProvenanceSha256 !== expectedProvenanceSha256)) {
    throw new Error('Prepared runtime does not match the release pins. Run prepare-native.mjs before packaging.');
  }
}
