// The app may travel without the outer distribution. Preserve the upstream
// names there and give each notice a distinct, stable name in Resources.
export const ELECTRON_NOTICES = Object.freeze({
  'LICENSE': 'ELECTRON-LICENSE.txt',
  'LICENSES.chromium.html': 'CHROMIUM-LICENSES.html'
});
export const FIRST_PARTY_LICENSE_NAME = 'ORCHESTRA-LICENSE.txt';
// Pin the owner-approved, complete Apache-2.0 text. Changes require review.
export const FIRST_PARTY_LICENSE_SHA256 = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
