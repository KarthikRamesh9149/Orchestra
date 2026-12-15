# Desktop release verification and recovery handoff

Verify the exact clean source revision and rebuilt artifact. This procedure
covers an **internal Mac ARM candidate**, not public installer qualification.

## Run the gates

1. Record the candidate Git SHA and tree (`git rev-parse HEAD 'HEAD^{tree}'`).
   Open a pull request to `main`, or dispatch **Desktop source checks** on that
   branch. Require successful `source`, `browser` and `dependency-audit` jobs.
   Record the run link and confirm its tested tree matches the package source.
   After integration, verify all three jobs again on the `push` run for the
   exact remote `main` SHA. A skipped job leaves verification incomplete.
2. Build and package on Apple Silicon using [BUILD.md](BUILD.md). Record the
   new package path from the packager. Record SHA-256 for
   `Contents/Resources/app.asar` and
   `Contents/Resources/runtime/native-manifest.json` in that app, and for
   `.desktop/native/darwin-arm64/build-provenance.json`. Confirm that this
   last digest matches `buildProvenanceSha256` inside the packaged manifest
   and the value logged by both build and preparation. Retain the receipt
   with its pre-relocation inventory. Verify it against the original install.
   Runtime file hashes refer to the separately relocated and signed copy.
   Stage or recipe drift requires a rebuild. Record the Mac and OS
   used and the source revision alongside those digests. Build the final
   package from that exact `main` revision; rerun the affected checks if
   source, lockfiles or native inputs change.
3. Verify private chat projections from the checkout:
   `npx --no-install vitest run --config vitest.desktop.config.ts tests/dashboard-service.test.ts tests/beta-timeline-service.test.ts tests/suggestions-service.test.ts`.
   In an isolated shared fixture with two signed-in actors, confirm the second
   actor cannot see the first actor's private chat previews in Dashboard,
   Timeline or suggestions. Verify the package opens the cited document from
   a saved Socrates answer using the keyboard. Capture results by identity and
   route, without chat content. Do not use real customer chats as fixtures.
4. Run the workflow's **Durable database job recovery** and **Restricted
   engine, approvals and backup restoration** gates. Restore the synthetic
   backup to an empty target, confirm evidence bytes and decision history, and
   check that the original workspace is intact. Follow the package upgrade/
   rollback procedure in [Step 7](../STEP-7.md) before promoting a populated
   install. Never test rollback by downgrading a migrated live database.
5. Exercise the changed UI and failure states. The Tier 3 check creates a
   fresh offline profile, checks the saved answer's keyboard route and
   Chromium accessibility tree, and runs the packaged report renderers:
   `node scripts/desktop/verify-tier3-presentation.mjs "/absolute/path/to/Orchestra Desktop Internal.app" "$(git rev-parse HEAD)" "$(git rev-parse 'HEAD^{tree}')"`.
   Link the evidence to the package digests. Separate simulated transport, real
   provider calls, rendered UI and automated accessibility checks; none
   substitutes for another. Keep check outputs local or in approved private
   storage. Share only the revision, checksums, pass/fail and non-sensitive
   run links on the source pull request.

### Reproduce the redesigned Mac journeys

With the newly built internal package as `.desktop/latest-package.txt`, run
`node scripts/desktop/ui-smoke.mjs --attended` on the test Mac. You have up to
eight minutes to choose **Continue to Keychain**. Respond to any recognised
permission request directly in macOS, including on restart. If access expired
before you replied, choose **Retry Keychain access**. Omitting `--attended`
automates the first in-app click only. Both modes enforce the same unlock and
shutdown deadlines. A forced cleanup always fails the check.

The test creates a disposable local profile and prints its path. After a
successful exit, pass that path to `node scripts/desktop/ui-truth.mjs <profile>`
and `node scripts/desktop/ui-runtime-recovery.mjs <profile>`. Do not pass an
existing user profile. The runs cover dark-first onboarding, exact document
passages, chat drafts, approval persistence, both themes and crash recovery.
They do not exercise live model providers.

For a populated upgrade follow the
[manual qualification command and evidence checklist](../INTERNAL-UPDATE-RECOVERY.md#reproducible-qualification).
Supply independent executable, resource seal, dependency proof and native
provenance digests for both packages, including same-version pairs. Use a
stopped synthetic profile from the prior build. The script restores the
*whole* backup with the prior app. Its visible history check samples up to
30 fixture sessions. Never point a prior binary at a migrated production
profile. Notarization and independent installation require separate evidence.

## Advisory cadence

The workflow runs its small audit job daily at 02:23 UTC and on the source
checks above. It audits all four locked npm graphs including development
tools (root, Desktop including Electron, frontend, VS Code) with no severity
suppression. It installs no packages for the scheduled check. This workflow
is restricted to the public repository's standard runners and does not
publish, deploy, or use paid storage. GitHub may delay scheduled jobs; check
the most recent result in **Actions** and run a manual recheck if it is stale.

The maintainer watches failed Actions runs and triages critical runtime
findings before promoting any candidate. Fix the locked version and rerun both
the exact-head audit and affected package tests. npm advisories do not cover
the bundled standalone PostgreSQL, OpenSSL or Node binaries: check their
upstream security notices against the native source pins at candidate review.

## Runtime and signing checks

Run these checks against the exact packager output on the build Mac.
Supply the approved team and bundle IDs independently. Keep the packager
version file alongside the single application bundle.

```sh
package_dir="$(cat .desktop/latest-package.txt)"
node scripts/desktop/electron-security.mjs "$package_dir"
node scripts/desktop/release-preflight.mjs "$package_dir/Orchestra Desktop Internal.app" "$TEAM_ID" "$BUNDLE_ID"
```

A failed runtime check blocks distribution even with valid signing. The
preflight checks Electron's embedded Node separately from the backend
executable and requires the signing, Gatekeeper and stapled ticket checks.
A successful preflight still requires installer qualification and explicit
publication approval. Internal builds can run the source and smoke checks
while distribution remains blocked.

## Ownership and recovery

The current reviewer and recovery owner is **@KarthikRamesh9149**. The
`CODEOWNERS` file routes sensitive changes to that account. There is currently
**no verified second maintainer**. The owner must designate a real backup,
confirm repository access and have them execute the gates above on a
synthetic profile. Record who ran the checks and the artifact digests. A
self-review or green workflow is not evidence of independent coverage.

For an internal rollback, preserve the affected profile and diagnostic logs
without secrets. Restore a verified **complete** backup to an isolated target
and test it with the matching prior application before reselecting it. See the
[user recovery guide](USER-GUIDE.md) for the supported recovery flows.

## Local publication recovery check

After the [Mac build](BUILD.md), run this optional drill once from the root
of a clean checkout. It checks the bundled runtime and compares every
packaged backend file against a fresh TypeScript compilation and the local
build. It then interrupts one worker in a disposable profile and checks the
committed state after restart. The files in `artifacts/` stay private.
Existing receipts are never overwritten. Use a fresh checkout for a new run.

```sh
set -eu
umask 077
test -z "$(git status --porcelain)"
node --import tsx --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {verifyPackagedBackend} from './scripts/desktop/verify-backend-emit.mjs'
import {verifyNativeBundle} from './apps/desktop/src/integrity.ts'
const candidate=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const name=candidate.slice(0,12)
const pkg=readFileSync('.desktop/latest-package.txt','utf8').trim()
assert.equal(realpathSync(pkg),pkg)
assert.equal(resolve(pkg,'../..'),resolve('.desktop/packages'))
const bundle=join(pkg,'Orchestra Desktop Internal.app/Contents/Resources/runtime')
const dist=join(bundle,'backend/dist')
await verifyNativeBundle(bundle)
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const fileHash=file=>digest(readFileSync(file))
const packaged=fileHash(join(bundle,'native-manifest.json'))
assert.equal(packaged,fileHash('.desktop/runtime/native-manifest.json'))
const proof=await verifyPackagedBackend(process.cwd(),dist)
const files=readdirSync(dist,{recursive:true,withFileTypes:true})
  .filter(item=>item.isFile()).map(item=>join(item.parentPath,item.name).slice(dist.length+1)).sort()
const manifest=files.map(file=>fileHash(join(dist,file))+'  dist/'+file+'\n').join('')
assert.equal(files.length,proof.files)
assert.equal(digest(manifest),proof.sha256)
for(const file of files) assert.equal(fileHash(join('dist',file)),fileHash(join(dist,file)))
const base='artifacts/mission/ten'
const out=join(base,'qualification',name)
const ref=join(base,'restore','frozen-'+name)
for(const dir of [out,ref]) {
  mkdirSync(dir,{recursive:true,mode:0o700})
  assert.equal(realpathSync(dir),resolve(dir))
}
const save=(path,text)=>writeFileSync(path,text,{flag:'wx',mode:0o600})
save(join(ref,'dist-sha256.txt'),manifest)
save(join(out,'package.txt'),pkg+'\n')
save(join(out,'packaged-backend.sha256'),manifest)
save(join(out,'backend-byte-check.json'),JSON.stringify({candidate,equal:true,packaged:proof.sha256}))
save(join(out,'final-native.json'),JSON.stringify({packaged}))
NODE
node --import tsx scripts/desktop/publication-interrupt.mjs package "$(git rev-parse HEAD)"
```

For the emitted backend, run
`node --import tsx scripts/desktop/publication-interrupt.mjs emit "$(git rev-parse HEAD)"`
in the same checkout after generating these receipts.
