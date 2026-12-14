# Orchestra downloads — preparation only

One Source of Truth and Product Brain for high-speed teams.

**There is no public download available yet.** Do not use an internal package as
a signed public release. This page is a release-information draft, not a
deployed download site. No public tag, release or update feed has been published.

| Target | Current disposition |
| --- | --- |
| macOS Apple Silicon | Internal 0.0.5; unsigned, manual-update-only |
| Intel Mac | Not a supported release target |
| Windows | Deferred until hardware and qualification are available |
| Automatic updates | Deferred; verification helpers are not a working updater |
| Shared teams | Single-Mac qualification; two-computer test deferred |

The owner confirmed original code/asset ownership, approved Apache-2.0 and
authorised public source visibility on 5 October 2026. Installer and release
publication remain pending. The internal signing exception does
not waive public-release signing/notarization. Provider testing registrations
are not proof of public customer enrollment.

## Installer distribution is blocked

The reviewed Electron 44.12.2 build embeds Node 24.23.0. The desktop
security baseline requires a stable Node 24 release at or above 24.24.0.
The backend runs a separate Node binary. Updating it leaves the Electron
runtime unchanged. Keep distribution blocked until a reviewed Electron
upgrade passes [package verification](VERIFICATION.md#runtime-and-signing-checks)
and the remaining release gates.

## Release packet still required

- Exact source commit and tag; reviewed source/history and bundled notices.
- Signed/notarized Mac installer and independently verified SHA-256 checksum.
- Exact artifact dependency inventory and native build provenance.
- Versioned self-hosting sources and operator documentation.
- Independent download/install/core workflow and manual update evidence.
- Explicit public provider enrollment qualification and named support owner.

No dummy download buttons, invented checksums, or updater metadata are supplied.
Use [BUILD.md](BUILD.md) for the source-build recipe,
[USER-GUIDE.md](USER-GUIDE.md) for usage/privacy/recovery, and
[../STEP-8.md](../STEP-8.md) for the unresolved publication gates.
