# Source build: Mac ARM internal candidate

This recipe builds the public source for internal evaluation; it is not a
consumer installation guide. No hosted Orchestra credentials or maintainer
signing identity should be needed to build an **unsigned internal** package.
An independent clean-source reproduction of this recipe remains required before
public release; previous packaged runtime checks are not that reproduction.

Prerequisites: macOS Apple Silicon, Node.js 24/npm, Xcode command-line developer
tools (clang, make, SDK), system Perl/tar and network access to npm, Electron,
Node, PostgreSQL, OpenSSL and pgvector source distributions. No database needs
to be installed system-wide. Do not change any existing PostgreSQL installation.

Start with a fresh checkout, separate from customer data or production environment files:

```sh
git clone https://github.com/KarthikRamesh9149/Orchestra.git
cd Orchestra
```

## Build the app

Run these commands from the root of that checkout:

```sh
npm ci --ignore-scripts
npm --prefix apps/desktop ci
npm run prisma:generate
npm run build
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop run build
export DEVELOPER_DIR=/Library/Developer/CommandLineTools
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
node scripts/desktop/build-native-mac.mjs
node scripts/desktop/prepare-native.mjs
npm --prefix apps/desktop run package
```

The packager prints the output directory. Open the app inside it, then [create your first local project](../../../README.md#start-with-one-project).

Install desktop dependencies **before** the root build or typecheck. The root
TypeScript gate also checks shared download and source-folder tests that import
desktop modules, so it needs the desktop Electron and `ignore` declarations.
The root build installs the locked web dependencies before compiling the
browser journey. For a standalone root typecheck, first run
`npm --prefix apps/beta-web ci --include=dev` so Playwright types resolve on
a fresh checkout. Keep these checks enabled.

The two exported variables select the installed command-line tools and SDK for
this shell only. The native OpenSSL build invokes the compiler directly and
otherwise may fail to find standard macOS headers on a clean machine. These
commands do not accept an Xcode licence or change system-wide developer settings.

The native recipe pins source hashes and builds private PostgreSQL/pgvector and
OpenSSL. Only regular, no-follow archive files in `.desktop/native-build` are
reused, after SHA256 verification on every run. The verified bytes are copied
into a fresh `run-*` workspace before extraction. Existing extracted source
trees, OpenSSL libraries and install outputs are never reused. Build/cache and
install-directory symlinks are rejected. Failed downloads are not cached.

The complete fresh install and its provenance are promoted together only after
the build and distribution checks succeed. A prior native candidate is retained
under `.desktop/native/darwin-arm64-previous-*`; failures leave it in place.
Old workspaces/candidates remain for inspection and are not automatically deleted.
The build lock rejects concurrent native builds. After an interrupted process,
confirm no build is running before manually removing `.desktop/native-build/.build-lock`.
Run build, preparation and packaging sequentially; preparation must not run
while the native candidate is being replaced.

Preparation verifies the pinned Node download and assembles `.desktop`.
The package path is written to `.desktop/latest-package.txt`. Native build
provenance is `.desktop/native/darwin-arm64/build-provenance.json`; the runtime
contains `native-manifest.json`. Build provenance records verified source pins,
the exact recipe hashes, the fresh-input policy and a sorted inventory of the
native install before relocation. That inventory binds each relative path,
regular file mode and SHA-256 digest, and each permitted link target. Build
again if an older receipt lacks the inventory or any recipe hash has changed.

Preparation checks the physical install and a new private copy against that
inventory. It relocates and signs only the copy. It verifies the original
again before replacing the runtime, retaining its predecessor under
`.desktop/runtime-previous-*`. Packaging checks the original install and
matches the receipt digest against `buildProvenanceSha256` in the runtime
manifest. Archive both receipts independently. Matching local hashes alone
cannot authenticate the builder or replace an independent clean build.

Preparation, packaging and startup check every regular file under `native/`
against its SHA-256 digest and reject unexpected entries. The pinned Mac
recipe also requires an exact executable and library layout. Only the four
relative sibling links for libecpg, libecpg_compat, libpgtypes and libpq
are permitted. Version 2 manifests record their literal targets. Older internal
manifests must satisfy the same link policy. Review the layout in
`apps/desktop/src/integrity.ts` when changing the native recipe.

These checks establish consistency with the bundled manifest at verification
time. They cannot authenticate a replacement manifest or prevent later changes
to a writable installation. Package signing and distribution verification remain
separate release requirements. Never disable Gatekeeper or strip quarantine as
a release step.

Applicable source tests:

```sh
npx vitest run --config vitest.desktop.config.ts
npm --prefix apps/beta-web test
npm run test:desktop:packaging
node scripts/desktop/publication-audit.mjs
```

The packaging gate runs every `tests/**/*.test.mjs` through Node's test runner,
including future nested tests, without shell-dependent glob expansion. Use
`npm run test:desktop:packaging -- --list` to inspect its selection. It complements
the TypeScript/Vitest gates above; `npm test` remains the upstream suite. These
are local source/fixture checks, not native compilation or packaged runtime
qualification. No GitHub Actions or paid runner is required.

The owner-authorised `Desktop source checks` GitHub workflow runs on pull
requests to `main` and pushes to `main`, and can also be run on an explicit
candidate branch. It compiles the backend, frontend,
Electron entrypoints and extension; runs desktop source and packaging tests;
and reports all four dependency audits, the secret scan and mock guard
independently. An audit failure remains a failing job. The workflow uses
standard public-repository runners with read-only access. It has no deployment,
publication, production secrets or artifact uploads. Ubuntu checks keyboard
selection, recovery and navigation timing at every viewport with two workers.
Apple silicon macOS verifies the PDF fixture and screenshot hashes, then runs
the complete Chromium suite with one worker. Both runners disable retries and
enforce the same navigation timing limit. Packaged Mac and live-provider qualification remain
separate. The workflow also creates
the hash-pinned disposable development PostgreSQL container, applies the full
migration history, provisions its restricted runtime role, and exercises the
durable-job, engine-authorisation, approval, restart and backup/restore tests.
Generated fixture credentials stay in the runner's private `.desktop` files;
no customer database is used and no credentials or database artifacts are
uploaded. The container is stopped even when a preceding check fails.
See [VERIFICATION.md](VERIFICATION.md) for the evidence checklist, advisory
cadence and recovery handoff.

The publication audit intentionally returns nonzero while publication is blocked.
It reports metadata and pending review, not a security certificate. The full
upstream test selection has [documented exclusions](../upstream-checks.json).

For a shared server, use the versioned
[self-hosting recipe](../../../infra/self-host/v1/README.md), including its Docker
build memory prerequisites. Desktop-local consumer operation does not use Docker.
