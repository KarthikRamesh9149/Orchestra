# Internal Mac beta: controlled update and recovery

This is a maintainer-operated **manual** update procedure. Orchestra does not
currently expose an automatic update installer. Developer ID/notarization is
deferred by the user; that does not permit suppressing macOS security warnings.
Electron's [native macOS automatic updater requires a signed application](https://www.electronjs.org/docs/latest/api/auto-updater).
Do not describe the download/extraction helpers as a working automatic updater.

## Procedure and limits

1. Use the reviewed internal candidate. Verify it against independently retained
   build metadata. The internal test packages are not public releases.
2. Quit Orchestra and confirm its owned PostgreSQL process has stopped. Never
   remove a live database's lock/PID files to force an update.
3. Preserve the old application and a complete, private, cold copy of the user
   profile. This includes database, source files, preferences and encrypted
   credential envelopes. It is not a shareable workspace export. Retain filesystem
   privacy and disk-encryption protections; do not publish the backup.
4. Copy the candidate to a separate location. An interrupted copy must never
   replace the working application. Only launch after copying and verification
   finish. Do not weaken Gatekeeper, change global trust or use quarantine removal.
5. Check the populated workspace, source IDs and bytes, conversation history and
   restart behaviour. The historical 0.0.4 to 0.0.5 check used an unchanged
   schema. Qualify every new pair separately. Tell operators before upgrading
   that older answers without verifiable sources may become unavailable.
6. For rollback, stop the candidate, retain its profile separately, restore the
   **entire earlier profile**, then launch the earlier application. This restores
   the checkpoint: later edits are not automatically merged. Never run old code
   against a newer schema and assume safety.
7. Removing only the app bundle must retain user data. Data erasure is a separate,
   explicit operation; the test uses a recoverable move, not destructive removal.

## Reproducible qualification

Use an attended Apple Silicon Mac with authorization to launch the internal
app and use protected credential storage. Use the pinned Node runtime and the
candidate checkout's locked Playwright installation. Keep the two original
packages and their adjacent `runtime-dependency-proof.json` files intact.
Use canonical absolute paths ending in `Orchestra Desktop Internal-darwin-arm64`.
The candidate must be in this checkout's `.desktop/packages/<build UUID>/`.
Use a stopped, populated synthetic `/private/tmp/orchestra-step4-acceptance-*`
profile from the prior package's verified UI smoke. Never use a customer profile.

Retrieve four lowercase SHA-256 values for **each** build from its separate,
trusted packaging record. The prior and candidate can share a version or
native build. They must have distinct signed executables and resource seals.

| Input suffix | Evidence retained at verified build time |
|---|---|
| `EXECUTABLE_SHA256` | Signed main executable at `Contents/MacOS/Orchestra Desktop Internal` |
| `SEAL_SHA256` | Resource seal at `Contents/_CodeSignature/CodeResources` |
| `PROOF_SHA256` | Packager's `proofSha256` for `runtime-dependency-proof.json` |
| `PROVENANCE_SHA256` | Verified native `buildProvenanceSha256` for `build-provenance.json` |

Record the first two file digests immediately after sealing each verified build.
If a retained pin or proof is missing, that package cannot qualify. Never fill
in expected values by hashing the installation under test. An older smoke that
predates shutdown reporting also requires the final argument
`--legacy-smoke-sha256="$PRIOR_SMOKE_SHA256"` from trusted historical evidence.
It leaves the smoke shutdown unrecorded and does not waive any package check.

```sh
node scripts/desktop/qualify-manual-upgrade.mjs \
  "$PRIOR_PACKAGE" "$CANDIDATE_PACKAGE" "$SYNTHETIC_PROFILE" "$PRIOR_VERSION" "$CANDIDATE_VERSION" \
  --prior-executable-sha256="$PRIOR_EXECUTABLE_SHA256" --prior-seal-sha256="$PRIOR_SEAL_SHA256" \
  --prior-proof-sha256="$PRIOR_PROOF_SHA256" --prior-provenance-sha256="$PRIOR_PROVENANCE_SHA256" \
  --candidate-executable-sha256="$CANDIDATE_EXECUTABLE_SHA256" --candidate-seal-sha256="$CANDIDATE_SEAL_SHA256" \
  --candidate-proof-sha256="$CANDIDATE_PROOF_SHA256" --candidate-provenance-sha256="$CANDIDATE_PROVENANCE_SHA256"
```

The rehearsal works on a private copy. It interrupts its own copy process,
reopens the prior app, installs the candidate, writes a synthetic session and
checks it after restart. It restores the whole checkpoint, retries the upgrade,
then moves the copied bundle away and back to check data retention.

Keep the private `report.json` and exit status. Require exit zero, `passedAll`
true, and all seven graceful stops. The third launch opens the upgrade and
stops after the synthetic write. `builds` records both originals and the
installed copy. Each identity includes a strict macOS seal check, file digests
and a fingerprint of the filesystem paths. `copyChecks` and `launchChecks`
record matching before and after identity digests. Each launch also checks the
actual child process, executable, version and profile. `finalIdentities`
must match all three builds.

`sampledHistoryVisible` covers only the public API results for the fixture's
first page of up to 30 sessions. See `sampledSessions` and the per-check turn
counts. A withheld answer fails visible parity even if rollback succeeds.
Use the [engine-only rehearsal](../../scripts/desktop/qualify-native-upgrade.mjs)
for storage and lineage checks on synthetic profiles. Run
`node --import tsx scripts/desktop/qualify-native-upgrade.mjs "$PRIOR_PACKAGE" "$CANDIDATE_PACKAGE"`.
For two sealed builds, put `--sealed` before the paths and append the two
independently verified backend digests in the same order. This check does not qualify automatic
updates, power loss, a second computer, notarization or public distribution.

The offline tests use synthetic files and a simulated seal verifier. Run
`node --test --test-concurrency=1 tests/desktop-manual-identity.test.mjs tests/desktop-manual-watchdog.test.mjs`.
