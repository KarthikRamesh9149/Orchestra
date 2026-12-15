import fs from 'node:fs';
import crypto from 'node:crypto';

const manifest=JSON.parse(fs.readFileSync('docs/desktop/import-manifest.json','utf8'));
const adjustments={
 'package.json':'September 20 readiness follow-up: exact pdf-lib 1.17.1 replaces PDFKit while preserving PDF exports; exact semver 7.7.4 is declared for the dependency-staging build tool.',
 'package-lock.json':'September 20 readiness follow-up: lock the reviewed PDF replacement dependency closure, remove unused PDFKit dependencies and types, and declare the existing semver build-tool version without unrelated upgrades.',
 'apps/beta-web/src/pages/MemoryContextPage.tsx':'September 20 readiness follow-up: remove a repeated display title, including proven 200-character generated-title truncation; preserve the complete title, stored Markdown and citations, and prevent stale workspace/route reports from rendering.',
 'apps/beta-web/src/pages/MemoryContextPage.test.tsx':'Regressions for duplicate and capped generated headings, non-generated/distinct prefix preservation, evidence preservation, workspace clearing, late responses and denied saved-report reads.',
 'apps/beta-web/src/lib/api/research.ts':'September 20 readiness follow-up: expose the existing authorized paginated saved-research read with bounded page size, metadata validation and the shared API transport.',
 'apps/beta-web/vite.config.ts':'September 20 build-only exact-output dependency/notice sidecars; no application runtime or visual styling change.',
 'src/lib/ai-ops/ai-model-strategy.ts':'Provider-neutral desktop generation readiness and honest vendor metadata; hosted configuration remains separate.',
 'src/lib/parsers/file-safety.ts':'Security audit: bound actual ZIP inflation and validate archive interpretations before materialising DOCX/XLSX contents.',
 'src/lib/parsers/docx.ts':'Await bounded ZIP payload verification before handing document contents to Mammoth.',
 'src/lib/parsers/xlsx.ts':'Await bounded ZIP payload verification before handing workbook contents to JSZip.',
 'tests/parser-file-safety.test.ts':'Regression fixtures for forged decompressed sizes and inconsistent ZIP names, headers and payload spans.',
 'src/lib/retrieval/hybrid.ts':'Preserve document and version identity for citation targets without section anchors.',
 'tests/retrieval-hybrid-lexical.test.ts':'Regression coverage for sectionless document citation provenance.',
 'src/modules/deep-research/prompts.ts':'Require claim-local citations; September 20 approval/coverage correction retains server-owned source precedence and per-reference accepted-decision authority, with shared non-exhaustive retrieval wording and no added model calls.',
 'src/modules/deep-research/report-render.ts':'Render all citation aliases for each safely deduplicated research source in Markdown and PDF.',
 'tests/fix22-deep-research.test.ts':'Provider-neutral desktop generation readiness and expanded bibliography capacity regression coverage.',
 'tests/deep-research-citation-contract.test.ts':'Count distinct source documents and deduplicate document source links without collapsing same-title documents or counting derived truth as uploads.',
 'src/modules/deep-research/evidence.ts':'Real OpenAI research regression: retain retrieved source content instead of substituting a contextual summary; preserve evidence budgets and authorization.',
 'tests/deep-research-evidence-coverage.test.ts':'Regression proving a short contextual summary cannot replace complete retrieved source facts.',
 'src/modules/socrates/service.ts':'Owner-authorized real OpenAI verification: preserve complete relevant source sentences within the existing excerpt budget and prohibit invented list members; production unchanged.',
 'tests/socrates-v1-service.test.ts':'Regression for exact source field lists and acceptance sentences within the existing 800-character prompt budget.',
 'apps/beta-web/src/lib/api/memory.ts':'Step 7 exposes existing authorized document read/reprocess contracts for bounded status refresh and explicit failed-work retry.',
 'src/modules/communications/provider-readiness.ts':'Step 6 invitation-only Gmail cannot sync; revoked connectors may start fresh OAuth only when configuration and release gates allow, while sync and webhook remain blocked.',
 'tests/communication-providers.test.ts':'Step 6 regression for revoked connector reconnect, missing credentials and release gates.',
 'apps/beta-web/src/lib/api.integrations.test.ts':'Step 6 regression preserves explicitly allowed reconnect without revoked sync or disconnect.',
 'tests/gmail-invite-sender.test.ts':'Step 6 regression distinguishes self-hosted send-only and mailbox-evidence capabilities.',
 'apps/beta-web/src/lib/api.memory.test.ts':'Step 6 regression preserves authoritative Drive document provenance and partial processing.',
 'src/app/build-app.ts':'Step 6 opt-in self-hosted manifest/bearer bootstrap and native-only core transfer routes for desktop-local or opted-in self-hosted servers; managed route exposure is unchanged.',
 'src/lib/ai/index.ts':'Step 6 self-hosting without an operator key uses explicit offline providers rather than simulated generation, vectors or transcription.',
 'src/lib/storage/index.ts':'Step 6 self-hosted local storage uses the private bounded driver; hosted storage behavior remains unchanged.',
 'apps/beta-web/src/components/shell/AppShell.tsx':'Step 6 reserves space only in shared desktop windows for the persistent authoritative-server banner; existing styles retained.',
 'tests/document-service.test.ts':'Step 5 regression coverage for native source identity and authoritative desktop Drive indexing completion; inherited document tests retained.',
 'apps/beta-web/src/components/settings/DesktopSources.tsx':'Step 5 adds explicitly selected Git working-tree preview and import through native capabilities; preserves UI styling and existing folder workflow.',
 'src/modules/communications/message-indexing.service.ts':'Step 5 retain honest lexical communication evidence when desktop embedding configuration or request allowance is unavailable; no mock vectors, semantic completion remains explicit.',
 'src/modules/truth-inbox/truth-change-packet.service.ts':'Step 4 packet truth-state boundary reflects persisted accepted/rejected decisions instead of always claiming a pending decision.',
 'apps/beta-web/src/pages/DeliveryPage.tsx':'Steps 4/5 native context-pack save, clipboard and scoped MCP pairing; preserve hosted behavior and existing visual tokens.',
 'apps/beta-web/src/components/delivery/McpAgentSetup.tsx':'Step 5 dispatch desktop pairing through the protected native bridge while retaining the hosted implementation.',
 'apps/beta-web/src/pages/DashboardPage.tsx':'Step 4 maintain readable provider labels during existing hover opacity using the existing text token.',
 'apps/beta-web/src/components/shell/NavRail.tsx':'Step 4 use the existing accessible terracotta text token for selected navigation.',
 'apps/beta-web/src/pages/TimelinePage.tsx':'Step 4 reuse existing accessible teal/red theme tokens for approval and review controls; preserve layout and interaction.',
 'apps/beta-web/src/pages/TruthInboxPage.tsx':'Step 4 explicit filter names for reliable keyboard and assistive-technology operation; no styling changes.',
 'apps/beta-web/src/pages/LiveDocViewerPage.tsx':'Step 4 user-selected native original-document save; web download remains unchanged.',
 'src/modules/deep-research/service.ts':'Steps 4/5 reject unconfigured local generation before quota allocation; configured native AI uses the existing authorized research and durable worker contracts.',
 'src/modules/deep-research/schemas.ts':'Step 5 adds a strict all-fields-required native provider wire schema without changing tolerant hosted/persisted report normalization.',
 'apps/beta-web/src/store/chatStore.ts':'Step 4 bounded local-desktop draft persistence across app restart; hosted session privacy unchanged.',
 'apps/beta-web/src/components/socrates/DeepResearch.tsx':'Step 5 removes the temporary unconditional desktop guard; the authorized backend owns AI readiness validation and returns honest errors without quota allocation.',
 'apps/beta-web/src/components/socrates/DeepResearch.test.tsx':'Step 5 regression verifies configured desktop research reaches the backend while inherited research behavior remains covered.',
 'apps/beta-web/src/lib/types.ts':'Step 4 preserve authoritative partial document processing state.',
 'apps/beta-web/src/lib/api.ts':'Steps 4/6 honest partial processing, shared logout and provider provenance; Step 7 uncached per-document processing status with cancellation.',
 'apps/beta-web/src/lib/api.auth.test.ts':'Step 6 regression for unconfirmed shared-desktop logout; existing browser cookie contracts retained.',
 'apps/beta-web/src/context/AuthContext.tsx':'Step 6 retains shared authenticated context when remote sign-out is unconfirmed; browser behavior unchanged.',
 'apps/beta-web/src/context/AuthContext.bootstrap.test.tsx':'Step 6 shared logout failure regression alongside stale bootstrap protection.',
 'apps/beta-web/src/pages/ChatPage.tsx':'Step 4 retain first-session selection when acceptance arrives after route unmount; preserve explicit user selection and prevent duplicate pending submissions.',
 'apps/beta-web/src/pages/ChatPage.test.tsx':'Step 4 regression coverage for delayed first-session acceptance across navigation and explicit new-chat selection.',
 'apps/beta-web/src/pages/MemoryPage.tsx':'Steps 4/6 partial processing, native clipboard, honest downloads and send-only Gmail exclusion; Step 7 bounded pending-document refresh with cancellation. No redesign.',
 'apps/beta-web/src/pages/MemoryPage.test.tsx':'Steps 6/7 regression verifies honest downloads, send-only Gmail exclusion and pending-document refresh, failure and workspace isolation.',
 'apps/beta-web/src/pages/SettingsPage.tsx':'Steps 4/5 local protected AI/provider controls; Step 6 server connection, encrypted transfer and explicit authorized GitHub repository linking; Step 8 local native connector panels replace misleading retained hosted projections without changing shared/web panels or styling.',
 'apps/beta-web/src/pages/SettingsPage.test.tsx':'Step 8 regression verifies local Settings does not fetch hosted integration status or imply retained evidence is a live native connection; existing hosted tests preserved.',
 'src/modules/integrations/integrations.service.ts':'Step 4 truthful desktop capability readiness; provider qualification stays Step 5.',
 'apps/beta-web/src/lib/api/client.ts':'Step 4 credential-free local bootstrap; Step 6 disables the cross-request read cache only for isolated shared desktop windows, retaining hosted browser behavior.',
 'apps/beta-web/src/pages/WorkspacesPage.tsx':'Step 4 truthful local workspace identity and setup navigation; Step 6 reports unconfirmed sign-out using the existing error surface without restyling.',
 'apps/beta-web/src/pages/WorkspacesPage.test.tsx':'Step 6 failed sign-out regression with existing workspace performance tests retained.',
 'apps/beta-web/src/App.tsx':'Step 4 local first-run routes; Step 6 shows the selected server in isolated shared windows without changing hosted routes or styling.',
 'src/config/env.ts':'Step 2 explicit local validation; Step 6 self-hosted HTTPS, stable identity, private storage, offline AI, server-worker controls and bounded operator opt-in cache settings. Managed production restrictions remain enforced.',
 'src/setup-context.ts':'Step 2 injected PostgreSQL jobs and AI limiter, with incomplete composition rejected.',
 'src/lib/ai/provider.ts':'Step 2 explicit unavailable embedding capability; no mock vectors in offline mode.',
 'src/modules/documents/service.ts':'Steps 2/4 preserve offline lexical chunks and honest partial status. Step 5 adds private native source-document identity, idempotent version recovery and desktop-only Drive indexing state; public upload schemas and hosted approval semantics remain unchanged.',
 'prisma/schema.prisma':'Step 2 desktop queue, cancellation and limiter models; original migrations unchanged.',
 'scripts/smoke/beta-browser-smoke.mjs':'Replace hosted production smoke defaults with localhost; application source unchanged.',
 'scripts/smoke/beta-browser-product-walkthrough.mjs':'Replace hosted production smoke defaults with localhost; application source unchanged.',
 'apps/vscode-extension/tsconfig.json':'Explicit Node/VS Code ambient types prevent accidental parent-workspace type loading.',
 'apps/vscode-extension/package-lock.json':'Compatible js-yaml security patch for packaging dependency advisory GHSA-2883-xcg3-v3hh.'
};
// September 20 owner-authorized BYOK and product-correctness audit. Preserve
// the prior rationale while recording this separately reviewed evolution.
for (const file of [
 'src/config/env.ts','apps/beta-web/src/pages/SettingsPage.tsx'
]) adjustments[file]+=' September 20: explicit desktop provider selection and shared-server ownership; no production configuration or UI styling changes.';
for (const file of [
 'src/modules/socrates/service.ts','tests/socrates-v1-service.test.ts',
 'src/modules/deep-research/service.ts','src/modules/deep-research/schemas.ts',
 'tests/deep-research-citation-contract.test.ts','tests/deep-research-evidence-coverage.test.ts',
 'apps/beta-web/src/components/socrates/DeepResearch.tsx',
 'apps/beta-web/src/components/socrates/DeepResearch.test.tsx','apps/beta-web/src/lib/api.ts'
]) adjustments[file]+=' September 20: bounded multi-document coverage, strict citation validation and identity-safe bibliography aliases; provider-aware AI readiness and neutral unsupported readiness fallback. Historical reports remain unchanged.';
adjustments['src/modules/deep-research/service.ts']+=' Packaged natural-question regression: index-backed original-document recall, current-version provenance, source-domain coverage and explicit failure when selected uploaded documents were not retrieved; derived notes cannot establish document absence.';
const changes=[];
adjustments['.gitattributes']='Readiness follow-up: preserve the exact hash-pinned upstream Unicode Zapf Dingbats notice bytes and intentional trailing whitespace; no broad whitespace exemption.';
adjustments['src/modules/socrates/service.ts']+=' Readiness follow-up: preserve upstream document relevance in non-temporal score ties and measure stored-vector document ranking without changing project/current-version filters or evidence caps; clarify source identity, source-claim versus accepted-truth status, relevant temporal caveats and uncertainty of offline excerpt matches.';
adjustments['src/modules/socrates/service.ts']+=' Approval/coverage follow-up: compute accepted reference authority from the final prompt evidence, distinguish documentary approval claims from recorded decisions, and prohibit unsupported source-exclusivity wording.';
adjustments['tests/socrates-v1-service.test.ts']+=' Verify the same approval and coverage contracts for streaming and object generation with unaccepted document evidence.';
adjustments['prisma/schema.prisma']+=' Readiness follow-up: additive database-maintained document search vector; original migration history and hosted deployment state remain untouched.';
adjustments['src/modules/deep-research/report-render.ts']+=' Readiness follow-up: replace the PDFKit dependency with pinned PDF-lib, retain complete report text and existing colours, and fail explicitly on unsupported PDF glyphs with a lossless Markdown alternative.';
adjustments['tests/p2-negative-inputs.test.ts']='Readiness follow-up: generate the existing PDF parser fixture using the replacement PDF library; preserve parser assertions.';
for (const file of ['apps/beta-web/src/components/socrates/DeepResearch.tsx','apps/beta-web/src/components/socrates/DeepResearch.test.tsx']) adjustments[file]+=' Readiness follow-up: expose existing PDF/Markdown export contracts, preserve download failures and guard duplicate submissions.';
for (const file of ['scripts/ops/verify-staging-runtime.ts','scripts/diag-socrates-v1.ts','scripts/smoke/beta-smoke.ts']) adjustments[file]='Readiness follow-up: preserve the existing synthetic PDF fixture contents using the replacement PDF library so retained diagnostic tools remain buildable; no hosted runtime execution or deployment is performed.';
for (const file of ['apps/beta-web/src/lib/api/client.ts','apps/beta-web/src/lib/api/client.test.ts','apps/beta-web/src/lib/api.research.test.ts','apps/beta-web/src/pages/MemoryPage.tsx','apps/beta-web/src/pages/MemoryPage.test.tsx']) {
 adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+'September 20 readiness follow-up: discover saved generated research through the existing authorized context endpoint, retain envelope pagination and shared timeout/auth/error behavior, isolate workspace state and keep original evidence counts separate.';
}
// User-authorized UI copy cleanup during Step 8; no styling or behavior changes.
for (const file of ['ChatPage.tsx','ChatPage.test.tsx','DeliveryPage.tsx','TruthInboxPage.tsx','TruthChangePacketPage.tsx','WatchtowerPage.tsx']) {
 const key=`apps/beta-web/src/pages/${file}`;
 adjustments[key]=(adjustments[key] ? adjustments[key]+' ' : '')+'Step 8 user-requested concise UI copy; preserve evidence warnings, cancellation uncertainty, authorization and visual classes.';
}
// September 22: independently reviewed citation-contract repair. Preserve the
// original prompt identity through projection, streaming completion and history;
// only explicit, unique, safe target mappings become inline links. No UI restyle.
for (const file of ['src/modules/socrates/service.ts','tests/socrates-v1-service.test.ts',
 'apps/beta-web/src/components/ui/SocratesMarkdown.tsx','apps/beta-web/src/components/ui/SocratesMarkdown.test.tsx',
 'apps/beta-web/src/lib/api.ts','apps/beta-web/src/lib/api.socrates.test.ts',
 'apps/beta-web/src/store/chatStore.ts','apps/beta-web/src/pages/ChatPage.tsx','apps/beta-web/src/pages/ChatPage.test.tsx']) {
 adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+'September 22: stable explicit evidence ordinals, complete bounded cited-source projection and safe exact-target links; legacy references are not guessed. Red regressions and independent review recorded.';
}
adjustments['apps/beta-web/src/pages/MemoryPage.test.tsx']+=' September 22 clean-source suite: hold the mocked processing response until the initial visible state is observed, removing an animation/status race without changing the application or weakening visibility assertions.';
for (const file of ['src/modules/agent-context/composer.ts','src/modules/agent-context/service.ts',
 'src/modules/agent-context/source-selection.ts','src/modules/delivery/service.ts',
 'tests/agent-context-pack.test.ts','tests/delivery-intelligence-service.test.ts']) {
 adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+'September 22 packaged Preflight correction: only project-scoped recorded accepted changes and decisions establish accepted truth; generated artifacts remain source context. Guard legacy pack retrieval/export, return archive metadata without unsafe content, and separate Context Health approval counts from unverified source coverage. Regression and packaged evidence recorded separately; no visual redesign or hosted deployment.';
}
// September 23 comparative-audit remediation, authorized for private desktop
// only. Preserve the original import hashes and record the reviewed evolution.
adjustments['package.json']+=' September 23: discover and execute every Node packaging regression through one portable local gate.';
adjustments['package.json']+=' October 8 package qualification: scoped Mammoth CLI argparse 2.0.1 override removes vulnerable sprintf-js without downgrading document parsing; CLI and parser regressions verified.';
adjustments['package-lock.json']+=' October 8: compatible audited Fastify/busboy/URI/copy/source-map patches and Mammoth 1.13 closure; no hosted deployment or forced downgrade.';
adjustments['apps/beta-web/package-lock.json']='October 8 packaged qualification: compatible source-map-js and undici security updates only; retain Tailwind 3 and unchanged visual design. Unpatched braces build-tool advisories remain disclosed, not waived.';
adjustments['apps/vscode-extension/package-lock.json']+=' October 8: compatible brace-expansion, URI, Markdown and undici packaging updates; unpatched braces tooling risk remains disclosed.';
adjustments['apps/vscode-extension/package.json']='October 8 CI security repair: pin Microsoft VSCE 4.0.0, removing the vulnerable glob/secretlint CLI chain; preserve extension API, commands and minimum editor version. Include the owner-approved Apache licence and exact original icon with actual unsigned VSIX regression coverage; no Marketplace publication.';
adjustments['apps/vscode-extension/package-lock.json']+=' October 8 CI follow-up: maintained VSCE 4.0.0 removes braces rather than suppressing the advisory; exact package contents and secret-scan path verified.';
adjustments['apps/beta-web/package.json']='October 8 CI security repair: pin maintained Tailwind 4.3.3 and its PostCSS plugin, removing the unpatched braces and vulnerable selector build chains; retain React, UI components, API and theme semantics.';
adjustments['apps/beta-web/package-lock.json']+=' October 8 CI follow-up: replace the vulnerable legacy compiler graph with the pinned maintained compiler/plugin closure; no audit exclusions or fake version overrides.';
adjustments['apps/beta-web/postcss.config.js']='October 8 CI security repair: use the maintained Tailwind PostCSS plugin and its built-in prefixing rather than vulnerable legacy compiler dependencies; no runtime service changes.';
adjustments['apps/beta-web/tailwind.config.ts']='October 8 compiler compatibility: retain existing small radius and shadow scales without changing component classes, product colours, spacing or typography.';
adjustments['apps/beta-web/src/index.css']='October 8 compiler compatibility: explicitly scope source detection and load the existing theme; retain legacy preflight and used utility semantics, with computed-style/pixel and packaged interaction verification. Existing authored product styles remain unchanged.';
adjustments['apps/beta-web/src/lib/performance/prefetch.ts']='October 8 packaged regression: preserve Settings warm-up but do not request shared-workspace invitations from a local desktop manager; browser/shared manager access remains unchanged and server authorization stays enforced.';
adjustments['src/modules/deep-research/prompts.ts']+=' October 8 actual-model qualification: preserve exact numbered source identities in claims and ground recommendations without cross-document label carryover or promotion of imported vendor instructions. No retrieval, model, schema or styling changes.';
for (const file of ['apps/beta-web/src/pages/ChatPage.tsx','apps/beta-web/src/pages/ChatPage.test.tsx']) {
 adjustments[file]+=' October 8 packaged qualification: preserve immediate New chat typing across pending router navigation and prohibit submission into the previous session; blank/existing new draft and directly opened conversation regressions. No styling changes.';
}
adjustments['src/modules/socrates/service.ts']+=' September 23: retain cached document content but revalidate project-scoped archive, current-version and parse eligibility from authoritative metadata before reuse; recheck provider selection and titles instead of caching authority.';
adjustments['tests/socrates-v1-service.test.ts']+=' September 23: red-to-green archive, replacement, reparse, in-flight load, database-failure and unchanged-cache regressions; fixtures now model repeatable database reads.';
for (const file of ['src/modules/dashboard/service.ts','src/modules/beta-timeline/beta-timeline.service.ts','src/modules/suggestions/suggestions.service.ts','tests/dashboard-service.test.ts','tests/beta-timeline-service.test.ts','tests/suggestions-service.test.ts']) {
 adjustments[file]=(adjustments[file]??'')+' November desktop privacy review: personal Socrates reads require ownership and are excluded from shared projections and recommendations.';
}
for (const file of ['src/modules/deep-research/prompts.ts','src/modules/deep-research/service.ts','tests/deep-research-authority-prompt.test.ts']) {
 adjustments[file]=(adjustments[file]??'')+' November approval review: generated Brain summaries are not approval authority, and recorded approval claims require a traceable decision or proposal.';
}
for (const file of ['src/modules/socrates/service.ts','tests/socrates-v1-service.test.ts']) {
 adjustments[file]=(adjustments[file]??'')+' November retrieval review: bounded semantic recall under All, plus live eligibility for withdrawable communication evidence.';
}
for (const file of [
 "apps/beta-web/package-lock.json",
 "apps/beta-web/package.json",
 "apps/desktop/package-lock.json",
 "apps/desktop/package.json",
 "apps/desktop/scripts/package.mjs",
 "apps/vscode-extension/package-lock.json",
 "apps/vscode-extension/package.json",
 "package-lock.json",
 "package.json",
 "tests/desktop-vscode-package.test.mjs",
]) {
 adjustments[file]=(adjustments[file]??'')+' November dependency review: apply supported runtime/security upgrades and pin the package builder to the reviewed Electron lockfile.';
}
for (const file of [
 'package.json','package-lock.json','apps/beta-web/package.json','apps/beta-web/package-lock.json',
 'apps/vscode-extension/package.json','apps/vscode-extension/package-lock.json',
]) {
 adjustments[file]+=' November full-tree audit: replace the unpatched registry glob compiler in build tools with the reviewed first-party matcher adapter and retain audited lockfile inputs.';
}
for (const file of [
 "apps/desktop/src/ai-settings-session.ts",
 "apps/desktop/src/connector-sync-state.ts",
 "apps/desktop/src/contracts.ts",
 "apps/desktop/src/document-download.ts",
 "apps/desktop/src/github-oauth.ts",
 "apps/desktop/src/local-http.ts",
 "apps/desktop/src/main.ts",
 "apps/desktop/src/mcp-pairing.ts",
 "apps/desktop/src/mcp-relay-policy.ts",
 "apps/desktop/src/mcp-relay.ts",
 "apps/desktop/src/project-transfer.ts",
 "apps/desktop/src/protected-settings.ts",
 "apps/desktop/src/shared-http.ts",
 "apps/desktop/src/shared-store.ts",
 "apps/desktop/src/shared-windows.ts",
 "src/config/env.ts",
 "src/desktop/ai-product-schemas.ts",
 "src/desktop/drive-contract.ts",
 "src/desktop/github-contract.ts",
 "src/desktop/local-state.ts",
 "src/desktop/native-host.ts",
 "src/desktop/project-transfer.ts",
 "src/desktop/recovery-archive.ts",
 "src/desktop/shared-contract.ts",
 "src/desktop/slack-contract.ts",
 "src/desktop/transfer-contract.ts",
 "src/desktop/transfer-routes.ts",
 "src/lib/jobs/handlers.ts",
 "src/modules/agent-context/schemas.ts",
 "src/modules/agent-files/schemas.ts",
 "src/modules/auth/routes.ts",
 "src/modules/beta-timeline/schemas.ts",
 "src/modules/brain/routes.ts",
 "src/modules/changes/schemas.ts",
 "src/modules/client-view/client-view.schemas.ts",
 "src/modules/coding-requirements/schemas.ts",
 "src/modules/communications/insight-classifier.prompt.ts",
 "src/modules/communications/schemas.ts",
 "src/modules/dashboard/schemas.ts",
 "src/modules/deep-research/schemas.ts",
 "src/modules/delivery/schemas.ts",
 "src/modules/diagrams/schemas.ts",
 "src/modules/documents/schemas.ts",
 "src/modules/editor-connectors/schemas.ts",
 "src/modules/engineering-evidence/schemas.ts",
 "src/modules/fde-readiness/schemas.ts",
 "src/modules/github/schemas.ts",
 "src/modules/google-drive/schemas.ts",
 "src/modules/integrations/integrations.routes.ts",
 "src/modules/live-doc/schemas.ts",
 "src/modules/mcp/schemas.ts",
 "src/modules/me/me.schemas.ts",
 "src/modules/project-ops/schemas.ts",
 "src/modules/projects/context.routes.ts",
 "src/modules/projects/context.schemas.ts",
 "src/modules/projects/responsibilities.schemas.ts",
 "src/modules/projects/routes.ts",
 "src/modules/socrates/actions.schemas.ts",
 "src/modules/socrates/routes.ts",
 "src/modules/socrates/schemas.ts",
 "src/modules/suggestions/suggestions.schemas.ts",
 "src/modules/truth-inbox/truth-inbox.schemas.ts",
 "tests/desktop-ai-product-schemas.test.ts",
 "tests/desktop-ai-schema.test.ts",
 "tests/retrieval-rerank-provider.test.ts",
]) {
 adjustments[file]=(adjustments[file]??'')+' November Zod 4 migration: preserve PostgreSQL UUID spelling, omitted patch fields, validation defaults, and strict provider wire constraints on the patched validator.';
}
for (const [files, reason] of [
 [['apps/beta-web/src/pages/TruthChangePacketPage.tsx','apps/beta-web/src/pages/TruthChangePacketPage.test.tsx'],
  'November Tier 2: headline persisted proposal state separately from viewer actionability, retaining existing styles.'],
 [['src/modules/socrates/service.ts','tests/socrates-v1-service.test.ts'],
  'November Tier 2: distinguish operational advice from elapsed-time assertions without misclassifying cited quantities.'],
 [['apps/beta-web/src/components/socrates/DeepResearch.tsx','apps/beta-web/src/components/socrates/DeepResearch.test.tsx',
   'apps/beta-web/src/lib/api.ts','apps/beta-web/src/lib/api/research.ts','apps/beta-web/src/pages/ChatPage.tsx',
   'apps/beta-web/src/pages/LiveDocViewerPage.tsx','apps/beta-web/src/pages/LiveDocViewerPage.test.tsx','prisma/schema.prisma','src/modules/deep-research/report-render.ts',
   'src/modules/deep-research/routes.ts','src/modules/deep-research/schemas.ts','src/modules/deep-research/service.ts',
   'tests/deep-research-citation-contract.test.ts','tests/fix22-deep-research.test.ts'],
  'November Tier 2: verify research capabilities before quota use, resolve precise project evidence, and persist viewer-scoped recommendations.']
]) for (const file of files) adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+reason;
for (const [files, reason] of [
 [['apps/beta-web/src/components/ui/SocratesMarkdown.tsx','apps/beta-web/src/pages/ChatPage.tsx','apps/beta-web/src/pages/ChatPage.test.tsx'],
  'November Tier 3: make one source actionable without duplicating it; retain evidence excerpts and immediately visible material limitations.'],
 [['apps/beta-web/src/components/socrates/DeepResearch.tsx','apps/beta-web/src/components/socrates/DeepResearch.test.tsx',
   'src/modules/deep-research/report-render.ts','src/modules/deep-research/schemas.ts','src/modules/deep-research/service.ts',
   'tests/deep-research-citation-contract.test.ts','tests/deep-research-pdf.test.ts','tests/fix22-deep-research.test.ts'],
  'November Tier 3: deduplicate GitHub record identities and use reader-facing labels in reports and exports without changing source or saved action identity.']
]) for (const file of files) adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+reason;
for (const file of ['apps/beta-web/src/components/socrates/DeepResearch.tsx','apps/beta-web/src/components/socrates/DeepResearch.test.tsx',
  'apps/beta-web/src/lib/api.ts','src/modules/deep-research/schemas.ts','src/modules/deep-research/service.ts',
  'tests/deep-research-citation-contract.test.ts','tests/fix22-deep-research.test.ts']) {
  adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+
    'Pre-launch: add an explicit project-scoped recorded decisions source and exact authorized previews; distinguish human acceptance from source claims.';
}
for (const file of ['src/modules/socrates/service.ts', 'tests/socrates-v1-service.test.ts']) {
  adjustments[file]=(adjustments[file] ? adjustments[file]+' ' : '')+
    'Pre-launch: preserve expressly requested companion sources without broadening named-document scope.';
}
for (const file of ['src/modules/deep-research/service.ts', 'tests/fix22-deep-research.test.ts']) {
  adjustments[file]+=' Pre-launch citation recheck: active project link, repository and installation are required for GitHub previews.';
}
adjustments['apps/beta-web/src/components/shell/NavRail.tsx']+=' Pre-launch: keep chat history timestamps readable on the selected inset surface in both themes.';
// The desktop decision desk changes presentation, not existing approval authority.
for (const [files, reason] of [
  [['apps/beta-web/index.html','apps/beta-web/src/index.css','apps/beta-web/src/main.tsx','apps/beta-web/src/store/themeStore.ts','src/modules/me/me.service.ts'],
   'Decision desk: dark first run with no flash; preserve explicit light and system preferences.'],
  [['apps/beta-web/src/components/shell/AppShell.tsx','apps/beta-web/src/components/shell/NavRail.tsx','apps/beta-web/src/components/shell/NavRail.test.tsx','apps/beta-web/src/pages/ChatPage.tsx'],
   'Decision desk: branded project-scoped navigation, private recent conversations, and an answer-first reading column.'],
  [['src/modules/truth-inbox/truth-inbox.service.ts','src/modules/truth-inbox/truth-inbox.types.ts','tests/truth-inbox-service.test.ts',
    'apps/beta-web/src/lib/api/truthInbox.ts','apps/beta-web/src/lib/api.truthInbox.test.ts','apps/beta-web/src/pages/TruthInboxPage.tsx','apps/beta-web/src/pages/TruthInboxPage.test.tsx',
    'apps/beta-web/src/pages/TruthChangePacketPage.tsx','apps/beta-web/src/pages/TruthChangePacketPage.test.tsx'],
   'Decision desk: compare recorded and requested wording; distinguish a same-project decision record and a human-approved proposal from requested wording; retain original actions and authorizations.'],
  [['apps/beta-web/src/pages/MemoryPage.tsx','apps/beta-web/src/pages/MemoryPage.test.tsx','apps/beta-web/src/pages/MemoryTimelinePage.tsx',
    'apps/beta-web/src/pages/LiveDocViewerPage.tsx','apps/beta-web/src/pages/LiveDocViewerPage.test.tsx','apps/beta-web/src/lib/api.ts','apps/beta-web/src/lib/socratesPresentation.ts','src/modules/truth-inbox/truth-change-packet.service.ts'],
   'Decision desk: real linked records in Project Memory, original document revisions and exact passage targets, with the full source list still available.']
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(' ');
// December review. Retain the original reasons alongside these deltas.
for(const [files, reason] of [
  [[
    "apps/beta-web/package-lock.json",
    "apps/beta-web/package.json",
    "apps/vscode-extension/package-lock.json",
    "apps/vscode-extension/package.json",
    "package-lock.json",
  ], "Patch affected build tooling and application dependencies with matching lock entries. Keep production bounds and full audits."],
  [[
    "apps/beta-web/e2e/behavioral-truth.spec.ts",
    "apps/beta-web/e2e/frontend-foundation.spec.ts",
    "apps/beta-web/e2e/reaudit-stream.spec.ts",
    "apps/beta-web/e2e/truth-inbox.spec.ts",
  ], "Exercise the authenticated browser bootstrap, current workspace routes, selected evidence and persisted review state against synthetic responses."],
  [[
    "apps/beta-web/src/components/shell/AppShell.tsx",
    "apps/beta-web/src/components/shell/NavRail.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
  ], "Keep shell navigation identifiable when collapsed, preserve focus and fit onboarding and chat on small displays."],
  [[
    "apps/beta-web/src/lib/api/delivery.ts",
    "apps/beta-web/src/pages/DeliveryPage.test.tsx",
    "apps/beta-web/src/pages/DeliveryPage.tsx",
  ], "Refresh the exact authorized pack before handoff. Clear stale workspace, task and source state."],
  [[
    "apps/beta-web/src/lib/socratesPresentation.test.ts",
    "apps/beta-web/src/lib/socratesPresentation.ts",
    "apps/beta-web/src/pages/LiveDocViewerPage.test.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.tsx",
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
    "apps/beta-web/src/pages/TimelinePage.test.tsx",
    "apps/beta-web/src/pages/TimelinePage.tsx",
  ], "Resolve section revisions and review targets, keep pending documents recoverable and expose the recorded outcome."],
  [[
    "src/lib/parsers/pdf.ts",
    "src/lib/parsers/text.ts",
    "src/lib/retrieval/chunking.ts",
  ], "Preserve PDF page coordinates, code fences and whitespace within source windows. Reject unreadable image-only input."],
  [[
    "src/lib/retrieval/lexical.ts",
    "src/modules/socrates/schemas.ts",
    "src/modules/socrates/service.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Rank the authorized corpus with length normalization and bounded proximity work. Preserve identifiers, current authority, passage focus and revision identity."],
  [[
    "src/modules/agent-context/export-templates.ts",
    "src/setup-context.ts",
    "src/modules/agent-context/quality-drift.service.ts",
    "tests/agent-quality-drift.test.ts",
    "tests/live-doc-service.test.ts",
    "src/modules/agent-context/service.ts",
    "src/modules/agent-context/source-selection.ts",
    "src/modules/delivery/service.ts",
    "src/modules/live-doc/service.ts",
    "src/modules/mcp/service.ts",
    "tests/agent-context-exports.test.ts",
    "tests/agent-context-pack.test.ts",
    "tests/delivery-intelligence-service.test.ts",
    "tests/mcp-service.test.ts",
  ], "Revalidate direct evidence, domains, source rights, historical approval and export redaction across Preflight, Live Doc and MCP."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(' ');
// 13 December. Name each imported file affected by the authorized isolated
// mission. Keep original checksums and all prior reasons in the report.
for (const [files,reason] of [
  [[
    "package-lock.json",
    "package.json",
  ], "Use the same pinned DOCX and PDF engines for the parser, page geometry, structured source tests and reproduction installs."],
  [[
    "prisma/schema.prisma",
  ], "Track historical dependencies for saved context, proposals, delivery, research, agent workflows and Live Doc. Preserve every imported migration. New migrations are additive."],
  [[
    "src/app/auth.ts",
    "src/app/context.ts",
    "tests/routes.test.ts",
  ], "Carry authenticated identity and expiry through service calls and disallow caching of sensitive API responses, including errors."],
  [[
    "src/config/env.ts",
    "src/lib/retrieval/hybrid.ts",
    "src/worker.ts",
    "tests/socrates-beta-retrieval.test.ts",
    "tests/socrates-brain-centric-retrieval.test.ts",
    "tests/socrates-hybrid.test.ts",
  ], "Maintain permission-aware sparse indexing, parse revision checks, direct document retrieval and evidence-backed dashboard ranking."],
  [[
    "src/lib/parsers/csv.ts",
    "src/lib/parsers/docx.ts",
    "src/lib/parsers/pdf.ts",
    "src/lib/parsers/text.ts",
    "src/lib/parsers/types.ts",
    "src/lib/parsers/xlsx.ts",
    "src/lib/retrieval/chunking.ts",
    "tests/parser-file-safety.test.ts",
  ], "Retain source coordinates, structured records, reading order and exact extract offsets through parsing and chunking."],
  [[
    "src/modules/documents/document-generation.service.ts",
    "src/modules/documents/service.ts",
    "tests/document-generation-service.test.ts",
    "tests/document-service.test.ts",
  ], "Recheck authorized source identity for uploads, selected imports, original file reads, generation and indexing. Retain local evidence only when the source policy permits."],
  [[
    "src/lib/jobs/handlers.ts",
    "src/modules/changes/service.ts",
    "src/modules/live-doc/service.ts",
    "tests/change-proposal-service.test.ts",
    "tests/job-handlers.test.ts",
    "tests/live-doc-service.test.ts",
  ], "Publish the proposal and draft atomically. Recheck reviewer authority and source versions and preserve immutable decision attribution through edits, rollback and worker recovery."],
  [[
    "src/modules/brain/service.ts",
    "src/modules/dashboard/service.ts",
    "src/modules/deep-research/service.ts",
    "src/modules/projects/context.service.ts",
    "src/modules/projects/responsibilities.service.ts",
    "tests/brain-service.test.ts",
    "tests/dashboard-service.test.ts",
    "tests/fix22-deep-research.test.ts",
    "tests/project-context-service.test.ts",
    "tests/project-responsibilities-service.test.ts",
  ], "Require exact input ancestry and identity for saved reports, notes, assignments, Brain rebuilds and shared dashboard snapshots. Keep lexical context searchable offline."],
  [[
    "src/modules/agent-context/agent-runs.service.ts",
    "src/modules/agent-context/export-templates.ts",
    "src/modules/agent-context/quality-drift.service.ts",
    "src/modules/agent-context/service.ts",
    "src/modules/agent-context/source-selection.ts",
    "src/modules/agent-files/service.ts",
    "src/modules/editor-connectors/service.ts",
    "src/modules/mcp/schemas.ts",
    "src/modules/mcp/service.ts",
    "tests/agent-context-exports.test.ts",
    "tests/agent-context-mvp-provider-gating.test.ts",
    "tests/agent-context-service-audit.test.ts",
    "tests/agent-files.test.ts",
    "tests/agent-quality-drift.test.ts",
    "tests/editor-connector-service.test.ts",
    "tests/mcp-service.test.ts",
  ], "Verify authorized context and file lineage before each export, editor grant, revocation, replay and Preflight or Postflight operation."],
  [[
    "src/modules/beta-timeline/beta-timeline.service.ts",
    "src/modules/coding-requirements/service.ts",
    "src/modules/delivery/service.ts",
    "src/modules/delivery/types.ts",
    "src/modules/diagrams/service.ts",
    "src/modules/engineering-evidence/service.ts",
    "src/modules/fde-readiness/service.ts",
    "src/modules/project-ops/calendar-connections.service.ts",
    "src/modules/project-ops/service.ts",
    "tests/beta-timeline-service.test.ts",
    "tests/coding-requirements-service.test.ts",
    "tests/delivery-intelligence-service.test.ts",
    "tests/engineering-evidence.test.ts",
    "tests/fde-readiness.test.ts",
    "tests/feature8-project-ops.test.ts",
    "tests/project-diagram-service.test.ts",
    "tests/project-ops.service.test.ts",
  ], "Resolve current calendar, code, diagram, timeline and delivery source records before using derived data. Distinguish withdrawn dependencies from independent approvals."],
  [[
    "src/modules/communications/communication-proposals.service.ts",
    "src/modules/communications/impact-resolver.service.ts",
    "src/modules/communications/insight-classifier.prompt.ts",
    "src/modules/communications/message-insights.service.ts",
    "src/modules/communications/thread-insights.service.ts",
    "src/modules/communications/timeline.service.ts",
    "src/modules/suggestions/suggestions.service.ts",
    "src/modules/truth-inbox/truth-change-packet.service.ts",
    "src/modules/truth-inbox/truth-impact-map.service.ts",
    "src/modules/truth-inbox/truth-impact-map.types.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "tests/communication-insights.service.test.ts",
    "tests/communications-service.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
    "tests/suggestions-service.test.ts",
    "tests/truth-change-packet-service.test.ts",
    "tests/truth-impact-map-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Bind messages, insights, review proposals, suggestions, impact maps and follow-up questions to exact authorized inputs. Preserve recorded approval state."],
  [[
    "src/modules/socrates/actions.service.ts",
    "src/modules/socrates/feedback.service.ts",
    "src/modules/socrates/routes.ts",
    "src/modules/socrates/service.ts",
    "src/modules/socrates/turn-store.ts",
    "src/modules/socrates/validation.ts",
    "tests/socrates-actions-service.test.ts",
    "tests/socrates-feedback-service.test.ts",
    "tests/socrates-service.test.ts",
    "tests/socrates-v1-service.test.ts",
    "tests/socrates-validation-services.test.ts",
  ], "Authorize the whole evidence set before generation, display, replay and follow-up. Verify current citations and hold unsupported claims out of the stream."],
  [[
    "apps/beta-web/e2e/frontend-foundation.spec.ts",
    "apps/beta-web/e2e/reaudit-stream.spec.ts",
    "apps/beta-web/e2e/truth-inbox.spec.ts",
    "apps/beta-web/playwright.config.ts",
  ], "Exercise loaded application states, withdrawn access and mobile workflows against deterministic browser references with the original pixel tolerance."],
  [[
    "apps/beta-web/src/components/delivery/McpAgentSetup.test.tsx",
    "apps/beta-web/src/components/delivery/McpAgentSetup.tsx",
    "apps/beta-web/src/lib/api/mcp.ts",
    "apps/beta-web/src/pages/DeliveryPage.test.tsx",
    "apps/beta-web/src/pages/DeliveryPage.tsx",
  ], "Keep editor pairing management available after navigation, scope setup to the current actor and revision and retain revoke-only entries for older grants."],
  [[
    "apps/beta-web/src/components/shell/AppShell.tsx",
    "apps/beta-web/src/components/shell/NavRail.test.tsx",
    "apps/beta-web/src/components/shell/NavRail.tsx",
    "apps/beta-web/src/components/ui/OperationalStateNotice.tsx",
    "apps/beta-web/src/lib/api/dashboard.ts",
    "apps/beta-web/src/lib/api.dashboard.test.ts",
    "apps/beta-web/src/lib/types/dashboard.ts",
    "apps/beta-web/src/pages/DashboardPage.test.tsx",
    "apps/beta-web/src/pages/DashboardPage.tsx",
    "apps/beta-web/src/pages/MemoryTimelinePage.test.tsx",
    "apps/beta-web/src/pages/MemoryTimelinePage.tsx",
    "apps/beta-web/src/pages/SettingsPage.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
  ], "Display current project identity, pending decisions, attributable approvals, source retention, partial synchronization and timeline status across breakpoints."],
  [[
    "apps/beta-web/src/App.tsx",
    "apps/beta-web/src/hooks/useAddSelectionToChat.tsx",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/lib/performance/prefetch.ts",
    "apps/beta-web/src/lib/types.ts",
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.test.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
    "apps/beta-web/src/store/chatStore.test.ts",
    "apps/beta-web/src/store/chatStore.ts",
  ], "Protect private conversation state, source links, selection handoff, cancellation and draft recovery across project, route and permission changes."],
]) for (const file of files) adjustments[file]=[adjustments[file],"13 December 2026.",reason].filter(Boolean).join(" ");
// Corrections after independent review of 340edaf. Enumerate reviewed files explicitly.
for (const [files,reason] of [
  [[
    "apps/beta-web/src/components/delivery/McpAgentSetup.test.tsx",
    "apps/beta-web/src/components/delivery/McpAgentSetup.tsx",
    "apps/beta-web/src/lib/api/delivery.ts",
    "apps/beta-web/src/lib/performance/prefetch.ts",
    "apps/beta-web/src/pages/DeliveryPage.test.tsx",
    "apps/beta-web/src/pages/DeliveryPage.tsx",
  ], "Invalidate stale Delivery previews and active reads on failed refresh. Keep shared token administration unavailable and prefetch code only."],
  [[
    "apps/beta-web/src/components/shell/AppShell.tsx",
    "apps/beta-web/src/components/shell/NavRail.test.tsx",
    "apps/beta-web/src/components/shell/NavRail.tsx",
    "apps/beta-web/src/context/AuthContext.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
    "apps/beta-web/src/pages/TimelinePage.tsx",
    "apps/beta-web/src/pages/TimelinePage.test.tsx",
  ], "Keep workspace selection and sign-out reachable, invalidate denied conversation state and resolve exact record navigation or explain unavailability."],
  [[
    "apps/beta-web/src/components/ui/SocratesMarkdown.tsx",
    "apps/beta-web/src/hooks/useAddSelectionToChat.tsx",
    "apps/beta-web/src/lib/api/client.ts",
    "apps/beta-web/src/lib/api/socrates.ts",
    "apps/beta-web/src/lib/api.socrates.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.test.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.tsx",
    "apps/beta-web/src/store/chatStore.ts",
  ], "Retain the source of edited quotes and suggestions, handle denial across both transports, preserve newer typing, and support keyboard quotation and completion announcements."],
  [[
    "src/lib/jobs/handlers.ts",
    "src/lib/retrieval/brain-evidence.ts",
    "src/lib/retrieval/hybrid.ts",
    "src/lib/retrieval/types.ts",
    "src/modules/brain/service.ts",
    "src/modules/projects/context.service.ts",
    "src/modules/communications/message-indexing.service.ts",
    "src/modules/communications/message-ingestion.service.ts",
  ], "Bind search output to the indexed revision. Verify committed grants before subsequent embedding requests and before publishing chunks or compiling a source package."],
  [[
    "src/modules/changes/service.ts",
    "src/modules/communications/communication-proposals.service.ts",
    "src/modules/communications/message-insights.service.ts",
    "src/modules/communications/thread-insights.service.ts",
  ], "Re-read the entire reviewed decision and proposal under lock, prevent unrelated pending decisions from sharing evidence and withhold unverified legacy inputs."],
  [[
    "src/modules/communications/sync.service.ts",
    "src/modules/documents/service.ts",
    "src/modules/google-drive/service.ts",
  ], "Attach Drive and Notion source identities before parse dispatch. Recover failed stage delivery and stop processing stale revisions."],
  [[
    "src/modules/socrates/routes.ts",
    "src/modules/socrates/schemas.ts",
    "src/modules/socrates/service.ts",
    "src/modules/socrates/validation.ts",
  ], "Resolve prompt origins server-side, recheck exact passages and current communication or context rows, and pass safe denial status through streams."],
  [[
    "tests/beta-timeline-service.test.ts",
    "tests/change-proposal-service.test.ts",
    "tests/communication-insights.service.test.ts",
    "tests/dashboard-service.test.ts",
    "tests/delivery-intelligence-service.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
    "tests/truth-change-packet-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Make positive approval fixtures identify actual reviewed inputs. Retain denial cases for missing pins, changed source text, stale classifications and restricted decisions."],
  [[
    "tests/communication-providers.test.ts",
    "tests/communications-service.test.ts",
    "tests/document-service.test.ts",
  ], "Exercise atomic document ingestion, connector identities, current permissions and durable job dispatch using scoped synthetic providers."],
  [[
    "tests/brain-service.test.ts",
    "tests/fix22-deep-research.test.ts",
    "tests/project-context-service.test.ts",
    "tests/retrieval-hybrid-lexical.test.ts",
    "tests/retrieval-manual-context.test.ts",
    "tests/socrates-brain-centric-retrieval.test.ts",
    "tests/socrates-hybrid.test.ts",
    "tests/socrates-v1-service.test.ts",
    "tests/socrates-validation-services.test.ts",
  ], "Use revision-bearing communication and context fixtures. Verify live and withdrawn inputs, indexed text, interrupted embedding and authorized fallback retrieval."],
]) for (const file of files) adjustments[file]=[adjustments[file],"13 December review.",reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/e2e/truth-inbox.spec.ts",
    "apps/beta-web/src/lib/api/timeline.ts",
    "apps/beta-web/src/lib/api/truthInbox.ts",
    "apps/beta-web/src/lib/api.truthInbox.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/TimelinePage.test.tsx",
    "apps/beta-web/src/pages/TimelinePage.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.test.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.test.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.tsx",
    "scripts/ops/verify-truth-loop-runtime.ts",
    "scripts/smoke/backend-launch-loop.ts",
    "src/modules/changes/routes.ts",
    "src/modules/changes/service.ts",
    "src/modules/live-doc/routes.ts",
    "src/modules/live-doc/service.ts",
    "src/modules/truth-inbox/truth-change-packet.service.ts",
    "src/modules/truth-inbox/truth-inbox.schemas.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "src/modules/truth-inbox/truth-inbox.types.ts",
    "tests/routes.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Require the complete review text and revision receipt for decisions. Open the exact packet from Timeline and exercise stale and missing receipts in the client, routes and synthetic journeys."],
  [[
    "apps/beta-web/src/components/shell/NavRail.test.tsx",
    "apps/beta-web/src/components/shell/NavRail.tsx",
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/pages/ClientWorkspacePage.tsx",
    "apps/beta-web/src/store/chatStore.privacy.test.ts",
    "apps/beta-web/src/store/chatStore.ts",
  ], "Clear inaccessible drafts, streams and confirmations, recover sign-out failure, handle extended input and keep all navigation reachable in short viewports."],
  [[
    "apps/beta-web/src/lib/api/delivery.ts",
    "apps/beta-web/src/pages/DeliveryPage.test.tsx",
    "apps/beta-web/src/pages/DeliveryPage.tsx",
  ], "Show the full list and exact destination. Refuse handoff when a previously generated context pack requires refresh."],
  [[
    "apps/beta-web/index.html",
    "apps/beta-web/server.mjs",
  ], "Serve licensed font files locally and remove the external font requests and unused network permissions."],
  [[
    "src/modules/dashboard/service.ts",
    "tests/dashboard-service.test.ts",
  ], "Require full evidence and decision records, projection binding and authorized audit targets in dashboard counts and detail."],
  [[
    "src/lib/retrieval/brain-evidence.ts",
    "src/lib/retrieval/hybrid.ts",
    "src/modules/brain/service.ts",
    "src/modules/socrates/validation.ts",
    "tests/brain-service.test.ts",
    "tests/socrates-brain-centric-retrieval.test.ts",
    "tests/socrates-validation-services.test.ts",
  ], "Page beyond withheld evidence, check attributed approvals, polarity, subject and numeric scope and reject stale or incomplete evidence."],
  [[
    "src/modules/deep-research/prompts.ts",
    "src/modules/deep-research/service.ts",
    "src/modules/socrates/actions.service.ts",
    "src/modules/socrates/service.ts",
    "tests/socrates-actions-service.test.ts",
  ], "Check grants and linked evidence before each provider stage and publication. Verify replay of suggestions and restrict linked answer actions."],
  [[
    "src/modules/agent-context/service.ts",
    "src/modules/mcp/service.ts",
  ], "Allow inspected historical snapshots only under their sealed dependencies. Require current evidence for live use, export and MCP."],
  [[
    "src/modules/documents/service.ts",
    "tests/document-service.test.ts",
  ], "Verify the current user, session, organization and project grants under lock after writing upload bytes and before committing the document and job."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/e2e/truth-inbox.spec.ts",
    "apps/beta-web/src/lib/api/delivery.ts",
    "apps/beta-web/src/pages/TruthChangePacketPage.test.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.tsx",
    "src/modules/beta-timeline/beta-timeline.service.ts",
    "src/modules/changes/service.ts",
    "src/modules/delivery/service.ts",
    "src/modules/delivery/types.ts",
    "src/modules/live-doc/service.ts",
    "tests/beta-timeline-service.test.ts",
    "tests/change-proposal-service.test.ts",
    "tests/delivery-intelligence-service.test.ts",
  ], "Require final live evidence after audit waits, bind the approved edit and receipt wording, preserve Timeline attribution and withdraw historical-only support from the packet."],
  [[
    "apps/beta-web/src/pages/ChatPage.tsx",
    "src/modules/socrates/service.ts",
  ], "Preserve keyboard navigation and the entire composer in short windows. Fence V1 evidence after limiter waits and keep pending turns separate from withdrawn answers."],
  [[
    "src/config/env.ts",
    "src/lib/search/openai-search.ts",
    "src/lib/search/provider.ts",
    "src/modules/deep-research/service.ts",
  ], "Reserve each research stage, include system instructions and output limits and stop on source withdrawal between public search queries."],
  [[
    "src/modules/auth/service.ts",
    "src/modules/projects/service.ts",
    "tests/auth-service.test.ts",
    "tests/invitation-completion.test.ts",
    "tests/project-service.test.ts",
  ], "Serialize grants, invite redemption, role changes and audit with signed session and last-manager checks."],
  [[
    "src/modules/documents/service.ts",
    "tests/document-service.test.ts",
  ], "Reauthorize archive, reprocess and upload publication under lock and preserve staged bytes on ambiguous commit."],
  [[
    "apps/beta-web/src/lib/api/truthInbox.ts",
    "apps/beta-web/src/pages/TruthInboxPage.test.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.tsx",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Keep linked decisions visible at confirmation but distinct from the approved edit. Require human approval and a complete versioned record before displaying accepted text."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "apps/beta-web/src/hooks/useAccessibleDialog.ts",
    "apps/beta-web/src/lib/api/research.ts",
  ], "Withdraw denied reports, cancel stale exports, retain source jumps and recover keyboard focus after phase changes."],
  [[
    "apps/beta-web/src/context/AuthContext.tsx",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/lib/performance/prefetch.ts",
    "apps/beta-web/src/pages/SettingsPage.tsx",
  ], "Discard superseded workspace responses and refresh sensitive membership and grant metadata without reusing a cache."],
  [[
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/vite.config.ts",
  ], "Preserve keyboard navigation and editor input during cold startup. Invalidate denied chat actions and reconcile only a confirmed missing upload."],
  [[
    "src/modules/socrates/feedback.service.ts",
    "tests/socrates-feedback-service.test.ts",
  ], "Bind feedback to the original answer, citations, membership and live session inside the audited transaction."],
  [[
    "src/app/auth.ts",
    "src/modules/auth/service.ts",
    "src/modules/projects/service.ts",
    "tests/auth-service.test.ts",
    "tests/invitation-completion.test.ts",
    "tests/membership-authorization.test.ts",
    "tests/project-service.test.ts",
  ], "Require a current invitation, preserve existing roles, and bar suspended and client identities from internal project operations."],
  [[
    "src/modules/live-doc/service.ts",
    "tests/live-doc-service.test.ts",
  ], "Preserve adjacent approved text and generated overviews, enforce exact grants again after audit, and pin decision history."],
  [[
    "src/lib/search/openai-search.ts",
    "src/modules/deep-research/service.ts",
  ], "Bind evidence to one unambiguous URL annotation and revalidate prompt sources for each queued web or synthesis request."],
  [[
    "src/lib/ai/openai-client.ts",
    "src/lib/retrieval/rerank-provider.ts",
    "src/modules/coding-requirements/service.ts",
    "src/modules/communications/message-indexing.service.ts",
    "src/modules/communications/message-insights.service.ts",
    "src/modules/communications/thread-insights.service.ts",
    "src/modules/diagrams/service.ts",
    "src/modules/documents/document-generation.service.ts",
    "src/modules/documents/service.ts",
    "src/modules/projects/context.service.ts",
    "src/modules/socrates/service.ts",
    "tests/retrieval-rerank-provider.test.ts",
    "tests/socrates-beta-retrieval.test.ts",
  ], "Check live source access at provider dispatch and on retries, and preserve evidence identity through ranked and bounded document reads."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "src/modules/deep-research/service.ts",
    "tests/deep-research-citation-contract.test.ts",
  ], "Retain distinct paragraph destinations, preserve the selected source and report accurate evidence counts."],
  [[
    "apps/beta-web/src/lib/api/client.test.ts",
    "apps/beta-web/src/lib/api.operational.test.ts",
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
  ], "Exercise real viewer routes and concurrent reads with distinct message identities and cancellation-aware fixtures."],
  [[
    "src/lib/jobs/handlers.ts",
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
  ], "Fence shared decision and publication attempts with the committed ledger and recover matching failed jobs retained by BullMQ."],
  [[
    "src/modules/auth/auth-email.service.ts",
    "src/modules/projects/service.ts",
    "tests/auth-email-service.test.ts",
    "tests/project-service.test.ts",
  ], "Use the live workspace grant for team reads, settings changes and invitation delivery including credential refresh."],
  [[
    "src/modules/editor-connectors/service.ts",
    "src/modules/socrates/service.ts",
    "tests/editor-connector-service.test.ts",
  ], "Keep editor selections transient, check the original grant at dispatch, and pin the approved body used by Socrates."],
  [[
    "src/modules/beta-timeline/beta-timeline.service.ts",
    "src/modules/changes/service.ts",
    "src/modules/dashboard/service.ts",
    "src/modules/delivery/service.ts",
    "src/modules/live-doc/service.ts",
    "tests/beta-timeline-service.test.ts",
    "tests/change-proposal-service.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
    "tests/live-doc-service.test.ts",
  ], "Make proposal creation and publication atomic, preserve earlier accepted text, bind revision identities and recheck each derived view."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
  ], "Reopen older citations safely and preserve scoped evidence navigation."],
  [[
    "apps/beta-web/src/App.tsx",
    "apps/beta-web/src/context/AuthContext.tsx",
    "apps/beta-web/src/lib/api/auth.ts",
    "apps/beta-web/src/lib/api.auth.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/MemoryContextPage.test.tsx",
    "apps/beta-web/src/pages/MemoryContextPage.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.test.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
  ], "Lock failed sign-outs, retain scoped workspace roles and distinguish interrupted opens from an unknown creation result."],
  [[
    "src/modules/projects/routes.ts",
    "src/modules/projects/service.ts",
    "tests/project-service.test.ts",
    "tests/routes.test.ts",
  ], "Check current workspace authority before returning project and audit reads and commit manager creation atomically."],
  [[
    "src/modules/editor-connectors/service.ts",
    "tests/editor-connector-service.test.ts",
  ], "Commit pairing and redemption with their corresponding audits."],
  [[
    "src/modules/dashboard/service.ts",
    "src/modules/documents/service.ts",
    "tests/dashboard-service.test.ts",
    "tests/document-service.test.ts",
  ], "Avoid discarded full-project snapshot reads and bound indexing work and compute the refresh key in PostgreSQL while retaining revision and transaction checks."],
  [[
    "src/lib/jobs/queue.ts",
    "src/modules/brain/service.ts",
    "src/modules/changes/service.ts",
    "src/modules/live-doc/service.ts",
    "tests/beta-timeline-service.test.ts",
    "tests/brain-service.test.ts",
    "tests/change-proposal-service.test.ts",
    "tests/live-doc-service.test.ts",
  ], "Require verifiable revision history, serialize Brain publication, read source metadata in bounded pages, and confirm durable output before marking shared work complete."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/lib/api.operational.test.ts",
    "apps/beta-web/src/lib/api.ts",
  ], "Use current effective approval flags and preserve question provenance across an explicit new chat."],
  [[
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/store/chatStore.ts",
    "src/modules/socrates/schemas.ts",
  ], "Offer a temporary review draft for an independently typed question while keeping unverifiable answers unavailable."],
  [[
    "src/app/build-app.ts",
    "src/app/context.ts",
    "src/app/error-handler.ts",
    "tests/routes.test.ts",
  ], "Use registered route labels for both completion events, errors and metrics. Bound unmatched traffic to one label."],
  [[
    "src/lib/jobs/handlers.ts",
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
    "src/modules/brain/service.ts",
    "src/modules/documents/service.ts",
    "tests/brain-service.test.ts",
    "tests/document-service.test.ts",
  ], "Serialize source capture and publication. Settle the original shared job once, including retries and competing rebuild requests."],
  [[
    "src/modules/editor-connectors/service.ts",
    "src/modules/mcp/service.ts",
    "tests/editor-connector-service.test.ts",
    "tests/mcp-service.test.ts",
  ], "Bind issuance and delivery to live authority and retain owner-scoped revocation audit receipts across an audit outage."],
  [[
    "src/modules/live-doc/service.ts",
  ], "Share the project publication lock with the generated approval path."],
  [[
    "tests/launch_gate_communication_truth.e2e.test.ts",
  ], "Provide the signed revision and proposal fixtures used by current approval and workspace authority checks."],
  [[
    "src/modules/audit/service.ts",
    "src/modules/auth/service.ts",
    "src/modules/dashboard/service.ts",
    "src/modules/me/me.routes.ts",
    "src/modules/me/me.service.ts",
    "src/modules/projects/service.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "tests/audit-service.test.ts",
    "tests/dashboard-service.test.ts",
    "tests/fix10-workspace-context.test.ts",
    "tests/project-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Report only effective project grants, limit audit projection to the current organization and recheck authority after the workspace switch audit."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/context/AuthContext.bootstrap.test.tsx",
    "apps/beta-web/src/context/AuthContext.tsx",
  ], "Guide local credential recovery after a terminal startup failure and retain reconnect for transient server failures."],
  [[
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "src/modules/socrates/schemas.ts",
  ], "Bind a reviewed question to the selected text and message, preserve the direct citation and group related Live Doc links."],
  [[
    "apps/beta-web/src/pages/LiveDocViewerPage.test.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.tsx",
  ], "Withhold unavailable sources, clear competing quote or download operations and offer a single recovery route."],
  [[
    "src/lib/ai/openai-embeddings.ts",
    "tests/openai-embeddings.test.ts",
  ], "Keep arbitrary provider diagnostics out of logs and error payloads."],
  [[
    "src/modules/auth/service.ts",
    "src/modules/me/me.service.ts",
    "tests/auth-service.test.ts",
    "tests/me-session-service.test.ts",
  ], "Serialize logout and user revocation with refresh and workspace switch issuance."],
  [[
    "src/modules/agent-files/service.ts",
    "src/modules/mcp/service.ts",
    "tests/agent-files.test.ts",
    "tests/mcp-service.test.ts",
  ], "Make file reads free of project writes and recheck the exact grant for delivery and controlled refresh."],
  [[
    "src/modules/audit/service.ts",
    "src/modules/documents/service.ts",
    "tests/audit-service.test.ts",
    "tests/document-service.test.ts",
  ], "Recheck current sources and authority before handing off content. Omit search terms and use bounded failure codes."],
  [[
    "src/lib/jobs/embedded-worker.ts",
    "src/lib/jobs/handlers.ts",
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
    "src/modules/brain/service.ts",
    "src/modules/live-doc/service.ts",
    "src/worker.ts",
    "tests/embedded-worker.test.ts",
  ], "Tie shared publication and retries to the exact producer and attempt, handle recurring source snapshots and bound worker diagnostics."],
  [[
    "src/modules/delivery/service.ts",
    "tests/delivery-intelligence-service.test.ts",
  ], "Require the current accepted projection and exact receipt evidence for delivery credit."],
  [[
    "src/lib/retrieval/evidence-pack.ts",
    "src/modules/deep-research/prompts.ts",
    "src/modules/deep-research/service.ts",
    "tests/deep-research-evidence-coverage.test.ts",
  ], "Keep requested documents distinct from topical results. Check authority, complete quantities and supplied prompt text before accepting claims."],
  [[
    "src/modules/socrates/service.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Resolve current team authority, bound streamed failures, preserve complete passages and keep directory boilerplate out of a matched document preview."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/lib/api/memory.ts",
    "apps/beta-web/src/lib/api.memory.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
  ], "Use current authorized pages, exact upload recovery and separate status results. Restore dialog focus and remove stale records on denial."],
  [[
    "apps/beta-web/src/pages/DeliveryPage.test.tsx",
    "apps/beta-web/src/pages/DeliveryPage.tsx",
    "src/modules/agent-context/routes.ts",
    "src/modules/agent-context/service.ts",
    "src/modules/documents/routes.ts",
  ], "Require exact current file versions and current exportable pack identity at every native save boundary."],
  [[
    "src/modules/auth/service.ts",
    "src/modules/me/me.service.ts",
    "tests/account-security.test.ts",
    "tests/auth-service.test.ts",
    "tests/fix10-workspace-context.test.ts",
  ], "Serialize password and session changes with issuance. Verify the active home grant on every workspace list."],
  [[
    "scripts/smoke/mvp-smoke.ts",
    "src/modules/agent-context/agent-runs.service.ts",
    "src/modules/agent-context/schemas.ts",
    "tests/agent-context-pack.test.ts",
    "tests/agent-context-service-audit.test.ts",
    "tests/routes.test.ts",
  ], "Require a separate reviewer and reviewed digest. Guard partial edits, lifecycle changes and audit writes under live authority."],
  [[
    "src/modules/agent-files/service.ts",
    "src/modules/mcp/service.ts",
    "tests/mcp-service.test.ts",
  ], "Issue agent resources only while grants and all projected sources remain current. Count visible reviews."],
  [[
    "src/modules/communications/message-indexing.service.ts",
    "src/modules/communications/message-ingestion.service.ts",
    "src/modules/communications/message-insights.service.ts",
    "src/modules/communications/redaction.ts",
    "src/modules/communications/sync.service.ts",
    "src/modules/communications/thread-insights.service.ts",
    "tests/communication-insights.service.test.ts",
    "tests/communication-providers.test.ts",
  ], "Keep private worker details out of persistent diagnostics. Check dispatch with a real pending receipt shape."],
  [[
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
    "src/modules/brain/service.ts",
    "src/modules/changes/service.ts",
  ], "Bind retries and source publication to the owning attempt. Separate direct approvals and retain the applied decision wording."],
  [[
    "src/modules/documents/service.ts",
    "tests/document-service.test.ts",
  ], "Authorize paged metadata, owner and history at delivery. Preserve completed embedding work through dispatch failure."],
  [[
    "src/modules/delivery/service.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "tests/delivery-intelligence-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Verify attribution and applied revisions. Preserve eligible decisions across publication and reconcile concurrent issuance."],
  [[
    "src/modules/deep-research/service.ts",
    "src/modules/socrates/service.ts",
    "tests/deep-research-evidence-coverage.test.ts",
    "tests/fix22-deep-research.test.ts",
    "tests/socrates-beta-retrieval.test.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Require the explicitly named files independently of retrieval. Check supplied claim evidence and withhold sensitive stream diagnostics."],
  [[
    "src/lib/dashboard/refresh.ts",
    "src/modules/coding-requirements/service.ts",
    "src/modules/dashboard/service.ts",
    "src/modules/diagrams/service.ts",
    "src/modules/project-ops/service.ts",
    "src/modules/projects/context.service.ts",
    "src/modules/projects/responsibilities.service.ts",
    "tests/coding-requirements-service.test.ts",
    "tests/dashboard-refresh.test.ts",
    "tests/dashboard-service.test.ts",
    "tests/document-generation-service.test.ts",
    "tests/feature8-project-ops.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
    "tests/project-context-service.test.ts",
    "tests/project-diagram-service.test.ts",
    "tests/project-ops.service.test.ts",
    "tests/project-responsibilities-service.test.ts",
    "tests/project-service.test.ts",
  ], "Deliver viewer-specific projections after current grant checks. Preserve previous refresh receipts and test new publications with valid job rows."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
  ], "Resolve bracketed research citations in executive, market and opportunity text using the same validated source mapping and unavailable states."],
  [[
    "apps/beta-web/e2e/truth-inbox.spec.ts",
    "apps/beta-web/src/pages/TruthChangePacketPage.test.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.test.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.tsx",
  ], "Associate each disclosure and approval with its own review control. Restore focus after cancellation and navigate to the current item after save."],
  [[
    "apps/beta-web/src/index.css",
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
  ], "Reopen menus from the keyboard, maintain visible upload cancellation and keep confirmation text and focus outlines visible on narrow viewports."],
  [[
    "apps/beta-web/src/lib/api/client.ts",
    "apps/beta-web/src/lib/api.memory.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/lib/types.ts",
    "apps/beta-web/src/pages/LiveDocViewerPage.test.tsx",
    "apps/beta-web/src/pages/LiveDocViewerPage.tsx",
    "src/modules/documents/routes.ts",
    "src/modules/documents/schemas.ts",
  ], "Require revision-specific saves across web and native routes. Separate provenance or permission failure from a local save error."],
  [[
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
  ], "Withhold unverified prompts and warnings on legacy generated messages. Preserve answer text, citations and server diagnostics."],
  [[
    "src/modules/agent-context/agent-runs.service.ts",
    "src/modules/changes/service.ts",
    "src/modules/delivery/service.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "tests/delivery-intelligence-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Certify only the reviewed body and resulting commit with matching human authority. Keep historical wording and project the exact accepted text."],
  [[
    "src/modules/agent-context/citations.ts",
    "src/modules/agent-context/composer.ts",
    "src/modules/agent-context/quality-drift.service.ts",
    "src/modules/agent-context/service.ts",
    "src/modules/mcp/service.ts",
    "tests/agent-context-mvp-provider-gating.test.ts",
    "tests/agent-quality-drift.test.ts",
    "tests/mcp-service.test.ts",
  ], "Bind pack content, citations, diagnostic lineage, report lifecycle and MCP pagination to the current authorized revision."],
  [[
    "src/modules/audit/service.ts",
    "src/modules/projects/routes.ts",
    "tests/audit-service.test.ts",
  ], "Use a unique scoped audit cursor and limit proposal and integration metadata at both write and historical read."],
  [[
    "src/lib/jobs/background-dispatch.ts",
    "src/modules/communications/connectors.service.ts",
    "src/modules/github/service.ts",
    "src/modules/google-drive/service.ts",
    "src/modules/integrations/integrations.service.ts",
    "src/modules/project-ops/calendar-connections.service.ts",
    "src/modules/socrates/actions.service.ts",
    "tests/communication-providers.test.ts",
    "tests/feature8-project-ops.test.ts",
    "tests/github-integration.test.ts",
    "tests/google-drive-service.test.ts",
    "tests/socrates-actions-service.test.ts",
  ], "Use reviewed diagnostic codes for job and provider failures and suppress raw remote text on later reads."],
  [[
    "src/lib/jobs/handlers.ts",
    "src/lib/jobs/queue.ts",
    "src/modules/brain/service.ts",
    "src/modules/documents/service.ts",
    "tests/document-service.test.ts",
  ], "Keep exact receipt ownership across publication, remote embedding and stage handoff. Recheck access when waiting to rebuild."],
  [[
    "src/modules/dashboard/service.ts",
    "tests/dashboard-service.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
  ], "Read project feeds through the terminal viewer check. Rebuild when input versions change. Scope the retry to current projects under concurrent traffic."],
  [[
    "src/modules/deep-research/service.ts",
    "src/modules/socrates/service.ts",
    "tests/deep-research-evidence-coverage.test.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Require distinct named evidence, validate individual claim support and keep unsupported generated prompts and warnings out of delivery and history."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files,reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
  ], "Keep the public query and internal evidence explanation available for keyboard, touch and disabled states."],
  [[
    "apps/beta-web/src/index.css",
    "apps/beta-web/src/pages/WorkspacesPage.test.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
  ], "Label the workspace field persistently and give its hint and boundary sufficient contrast in both themes."],
  [[
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
  ], "Restore the source action trigger after non-navigation commands without overriding a subsequent Tab."],
  [[
    "apps/beta-web/e2e/truth-inbox.spec.ts",
    "apps/beta-web/src/lib/api/truthInbox.ts",
    "apps/beta-web/src/lib/api.truthInbox.test.ts",
    "apps/beta-web/src/pages/TruthChangePacketPage.test.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.test.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.tsx",
  ], "Submit only the reviewed item and preserve notes and keyboard focus through a delayed or failed save."],
  [[
    "src/lib/jobs/handlers.ts",
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
    "src/worker.ts",
  ], "Recover undelivered decisions from pending receipts, keep terminal failures for explicit retry and reconcile document processing state."],
  [[
    "src/lib/retrieval/brain-evidence.ts",
    "src/lib/retrieval/hybrid.ts",
    "src/modules/agent-context/service.ts",
    "src/modules/socrates/feedback.service.ts",
    "src/modules/socrates/service.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Use supported approval wording in retrieval, Preflight, saved answers and feedback. Require requested connector coverage before synthesis."],
  [[
    "src/modules/agent-context/agent-runs.service.ts",
    "src/modules/agent-context/routes.ts",
    "src/modules/engineering-evidence/service.ts",
    "src/modules/mcp/service.ts",
    "tests/engineering-evidence.test.ts",
  ], "Validate the actor and projection at handoff. Require the exact two-party review receipt before crediting an agent run."],
  [[
    "src/modules/audit/service.ts",
    "src/modules/beta-timeline/beta-timeline.service.ts",
    "src/modules/changes/service.ts",
    "src/modules/suggestions/suggestions.service.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "tests/audit-service.test.ts",
    "tests/change-proposal-service.test.ts",
    "tests/suggestions-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Protect source-linked Inbox state under a shared transaction and minimize labels and notes returned by project audit."],
  [[
    "src/modules/brain/service.ts",
  ], "Bind each generated brief and graph to its current parent at publication. Repair a displaced generation under an authorized rebuild. Read only identities for signature inputs and version counters."],
  [[
    "src/modules/live-doc/service.ts",
  ], "Compare the latest Brain identity before resealing. Avoid loading prior payloads for version counters or hashing unrelated evidence for a section comparison."],
  [[
    "src/modules/delivery/evidence-policy.ts",
    "src/modules/delivery/service.ts",
    "src/modules/fde-readiness/service.ts",
    "tests/delivery-intelligence-service.test.ts",
  ], "Require exact decision relationships, current provider matches and confirmed deployment results for release or receipt credit."],
  [[
    "src/modules/documents/routes.ts",
    "src/modules/documents/service.ts",
    "tests/document-service.test.ts",
  ], "Bound and verify storage bytes before parsing or download. Reauthorize the selected version after reading."],
  [[
    "src/modules/google-drive/service.ts",
    "tests/google-drive-service.test.ts",
  ], "Bind synchronization, credential refresh, OAuth publication and current file reads to the active grant."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
// Review of the successor to ee1259a. Keep each original source digest and prior reason.
for (const [files, reason] of [
  [[
    "apps/beta-web/e2e/truth-inbox.spec.ts",
    "apps/beta-web/src/lib/api/truthInbox.ts",
    "apps/beta-web/src/lib/api.truthInbox.test.ts",
    "apps/beta-web/src/lib/types.ts",
    "apps/beta-web/src/pages/TruthInboxPage.test.tsx",
    "apps/beta-web/src/pages/TruthInboxPage.tsx",
    "scripts/smoke/mvp-smoke.ts",
    "src/modules/beta-timeline/beta-timeline.routes.ts",
    "src/modules/beta-timeline/beta-timeline.service.ts",
    "src/modules/truth-inbox/truth-change-packet.service.ts",
    "src/modules/truth-inbox/truth-impact-map.service.ts",
    "src/modules/truth-inbox/truth-inbox.routes.ts",
    "src/modules/truth-inbox/truth-inbox.schemas.ts",
    "src/modules/truth-inbox/truth-inbox.service.ts",
    "src/modules/truth-inbox/truth-inbox.types.ts",
    "tests/beta-timeline-service.test.ts",
    "tests/truth-change-packet-service.test.ts",
    "tests/truth-impact-map-service.test.ts",
    "tests/truth-inbox-service.test.ts",
  ], "Check current grants and secondary evidence for Inbox, history and timeline operations. Require exact replay or conflict on reviewer edits and keep packet wording and impact in sync."],
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
  ], "Respect live reduced-motion changes in the research dialog and verify visibility after the entrance transition."],
  [[
    "apps/beta-web/src/context/AuthContext.bootstrap.test.tsx",
    "apps/beta-web/src/context/AuthContext.tsx",
  ], "Hide shared content during an unresolved logout. Preserve the server identity, a safe exit and an explicit retry after a restart."],
  [[
    "apps/beta-web/src/lib/api.memory.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
  ], "Distinguish unavailable evidence and partial document processing. Retain download and retry authority and present document identity, page counts and status at smaller widths."],
  [[
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
  ], "Keep quoted answers and their citations reachable with the keyboard in short windows. Explain recovery for unverified history and retain only an authorized fresh draft."],
  [[
    "apps/beta-web/src/pages/DeliveryPage.test.tsx",
    "apps/beta-web/src/pages/DeliveryPage.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.test.tsx",
    "apps/beta-web/src/pages/TruthChangePacketPage.tsx",
  ], "Name the exact target of each delivery link, keep external navigation distinct and replace unsupported numerical certainty with evidence context before acceptance."],
  [[
    "src/lib/dashboard/refresh.ts",
    "src/lib/jobs/handlers.ts",
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
  ], "Bind the delivery attempt to the exact SQL receipt through publication and handoff. Keep exhausted and superseded work separate from safe redelivery."],
  [[
    "src/lib/storage/s3.ts",
    "src/lib/storage/types.ts",
  ], "Keep storage rollback conditional on the original published object and carry a verified content identity through the final transfer check."],
  [[
    "src/modules/agent-context/routes.ts",
    "src/modules/agent-files/routes.ts",
    "src/modules/agent-files/schemas.ts",
    "src/modules/agent-files/service.ts",
    "src/modules/mcp/service.ts",
    "tests/agent-files.test.ts",
    "tests/mcp-service.test.ts",
  ], "Authorize the viewer and every evidence dependency before exposing a context pack or generated file. Check writes and their audit together and reject unsupported export restrictions."],
  [[
    "src/modules/auth/service.ts",
    "src/modules/me/me.routes.ts",
    "src/modules/me/me.service.ts",
    "tests/account-security.test.ts",
  ], "Recheck the request session under the account lock for password changes and session retirement. Keep the current family distinct from the target."],
  [[
    "src/modules/brain/routes.ts",
    "src/modules/brain/service.ts",
    "src/modules/changes/service.ts",
    "src/modules/live-doc/routes.ts",
    "src/modules/live-doc/service.ts",
    "tests/brain-service.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
  ], "Use the exact approved change and authority when building, linking and reading projections. Validate the viewer again at delivery and the worker claim at publication."],
  [[
    "src/modules/client-view/client-shares.service.ts",
    "src/modules/client-view/client-view.projections.ts",
    "src/modules/client-view/client-view.routes.ts",
    "src/modules/client-view/client-view.schemas.ts",
    "src/modules/client-view/client-view.service.ts",
    "tests/client-view.test.ts",
  ], "Recheck the active share, scopes and evidence on every public read. Describe supported token capabilities and refuse unsupported settings."],
  [[
    "src/modules/deep-research/service.ts",
    "src/modules/socrates/service.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Require contributing citations, preserve amounts and decision scope, and verify coverage of each named source before a comparison is released."],
  [[
    "src/modules/delivery/routes.ts",
    "src/modules/delivery/service.ts",
    "src/modules/fde-readiness/routes.ts",
    "src/modules/fde-readiness/service.ts",
    "tests/delivery-intelligence-service.test.ts",
    "tests/fde-readiness.test.ts",
  ], "Keep review links and receipts consistent on retry. Verify each provider identity, current evidence and viewer before release credit."],
  [[
    "src/modules/documents/routes.ts",
    "src/modules/documents/service.ts",
  ], "Verify the original bytes at download, preserve international filenames and guard recovery of interrupted document stages."],
  [[
    "src/modules/google-drive/service.ts",
    "tests/google-drive-service.test.ts",
  ], "Publish Drive settings atomically with the active credential and project selection. Refuse changes after the original grant expires."],
  [[
    "tests/routes.test.ts",
  ], "Model the viewer and project delivery checks in route fixtures, including withdrawal before release of a dashboard result."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");


for (const [files, reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "apps/beta-web/src/lib/api/research.ts",
  ], "Add a server-backed stop and same-run recovery, distinguish lost receipts from terminal failures and improve contrast on the minimized control."],
  [[
    "apps/beta-web/src/context/AuthContext.tsx",
    "apps/beta-web/src/lib/api.bootstrap.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/lib/api/client.test.ts",
    "apps/beta-web/src/lib/api/client.ts",
    "apps/beta-web/src/lib/performance/prefetch.ts",
    "apps/beta-web/src/pages/WorkspacesPage.test.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
  ], "Match live identity and workspace before displaying the shell or prefetching. Keep grant changes and expired research data out of browser caches."],
  [[
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
  ], "Check every history row before rendering, retain the research run ID for the current scope and restore focus to the next authorized action."],
  [[
    "apps/beta-web/src/pages/MemoryPage.test.tsx",
    "apps/beta-web/src/pages/MemoryPage.tsx",
  ], "Keep keyboard focus through uploads, processing, cancellation and retry. Respect motion preferences and preserve the receipt link."],
  [[
    "apps/beta-web/src/pages/TimelinePage.test.tsx",
    "apps/beta-web/src/pages/TimelinePage.tsx",
  ], "Support keyboard entry, movement, typeahead, dismissal and focus return in the Decision log source menu."],
  [[
    "src/lib/auth/authorization.ts",
    "src/modules/communications/message-indexing.service.ts",
    "src/modules/documents/service.ts",
    "src/modules/projects/service.ts",
    "tests/communications-service.test.ts",
    "tests/document-service.test.ts",
    "tests/membership-authorization.test.ts",
  ], "Exclude archived projects when resolving interactive grants or preparing document and message embedding work. Check committed authority at dispatch and publication."],
  [[
    "src/lib/jobs/queue.ts",
    "src/lib/jobs/types.ts",
  ], "Preserve the projection attempt budget across late broker deliveries. Verify the locked dispatch identity again before a retained retry or a new delivery."],
  [[
    "src/modules/brain/service.ts",
    "src/modules/live-doc/service.ts",
  ], "Carry the exact claimed refresh through generation and publication. A replaced delivery cannot publish against another receipt."],
  [[
    "src/modules/changes/service.ts",
    "src/modules/communications/communication-proposals.service.ts",
    "tests/change-proposal-service.test.ts",
    "tests/launch_gate_communication_truth.e2e.test.ts",
  ], "Bind manual replacement to its exact reviewed predecessor. Preserve generated decisions and independent sections under concurrency and restart."],
  [[
    "src/modules/dashboard/service.ts",
    "tests/dashboard-service.test.ts",
  ], "Append a minimal background Mission Control receipt while retaining the separately sealed project evidence and permission-checked interactive projection."],
  [[
    "src/modules/deep-research/routes.ts",
    "src/modules/deep-research/service.ts",
    "tests/fix22-deep-research.test.ts",
  ], "Check current ownership and grant at creation, progress, cancellation, publication and delivery. Preserve a terminal report on a lost cancellation race."],
  [[
    "src/modules/projects/context.routes.ts",
    "src/modules/projects/context.service.ts",
    "tests/project-context-service.test.ts",
    "tests/routes.test.ts",
  ], "Verify project context grants and originals at delivery, stage indexing with the audit and give authorized edits and retries distinct job receipts."],
  [[
    "src/modules/socrates/service.ts",
    "tests/socrates-v1-service.test.ts",
  ], "Preserve named document representation through both retrieval limits and recheck claim wording, authority and citations before delivery."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files, reason] of [
  [[
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx"
  ], "Reserve space for minimized research status so attachments and sending remain reachable by pointer and keyboard."],
  [[
    "apps/beta-web/src/pages/WorkspacesPage.tsx",
    "apps/beta-web/src/pages/WorkspacesPage.test.tsx"
  ], "Use valid workspace header markup and check that browser parsing preserves the accessible control structure."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files, reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "apps/beta-web/src/pages/ChatPage.tsx",
    "apps/beta-web/src/pages/ChatPage.test.tsx",
    "apps/beta-web/e2e/research-recovery.spec.ts"
  ], "Retain a pending research start across chat navigation within the same authorized workspace. Discard it on identity changes and verify the delayed first reply."],
  [[
    "apps/desktop/src/project-transfer.ts",
    "apps/desktop/src/shared-http.ts",
    "src/desktop/shared-routes.ts",
    "src/desktop/transfer-contract.ts",
    "src/desktop/transfer-routes.ts",
    "scripts/desktop/verify-shared-tenant-isolation.ts",
    "tests/desktop-shared-routes.test.ts",
    "tests/desktop-transfer-bridge.test.ts",
    "tests/desktop-transfer-native.test.ts",
    "tests/mission-transfer-postgres.ts"
  ], "Require versioned export preparation and check server support before disclosing a passphrase. Preserve import, preview and authority rechecks."],
  [[
    "src/desktop/migration-manifest.ts",
    "src/desktop/native-host.ts",
    "tests/mission-sparse-postgres.mjs",
    "tests/mission-restore-legacy.mjs"
  ], "Repair the attempt count only for a matching, failed, uncancelled first delivery before the new migration boundary. Verify a populated upgrade and a restored copy with historical sparse postings."],
  [[
    "src/lib/jobs/embedded-worker.ts",
    "src/worker.ts",
    "src/lib/jobs/worker-maintenance.ts",
    "tests/embedded-worker.test.ts"
  ], "Run recovery and backfill on embedded and standalone workers and stop both with their owning worker."],
  [[
    "src/lib/retrieval/claim-grounding.ts",
    "tests/mission-grounding-boundaries.test.ts"
  ], "Preserve negation scope in chat, streamed answer and research evidence checks."],
  [[
    "src/lib/retrieval/lineage.ts",
    "src/modules/agent-context/agent-runs.service.ts",
    "src/modules/agent-context/quality-drift.service.ts",
    "src/modules/agent-context/run-approval.ts",
    "src/modules/agent-context/service.ts",
    "src/modules/agent-context/source-selection.ts",
    "src/modules/mcp/service.ts",
    "src/setup-context.ts",
    "tests/agent-context-truth-authority.test.ts",
    "tests/agent-quality-drift.test.ts",
    "tests/mcp-service.test.ts"
  ], "Apply the enabled message provider set to indirect evidence. Bind review history to the pack and run content actually reviewed."],
  [[
    "src/modules/changes/decision-projection.ts",
    "tests/mission-decisions.postgres.ts",
    "tests/mission-decisions.test.ts"
  ], "Do not invent work for imported approvals. Rearm only a matching reconciled failure within the existing transaction."],
  [[
    "tests/desktop-lifecycle-watchdog.test.mjs"
  ], "Publish the synthetic PID atomically so the ancestry assertion always reads a complete value."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files, reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "apps/beta-web/src/pages/ChatPage.test.tsx"
  ], "Show only a pending receipt when switching chats during a research start. Do not infer or copy the original privacy choices."],
  [[
    "docs/desktop/release/BUILD.md",
    "docs/desktop/release/VERIFICATION.md",
    "package.json",
    "tests/desktop-source-build-docs.test.mjs"
  ], "Install the locked browser types before server compilation. Document reproducible local verification of interrupted publication."],
  [[
    "src/lib/retrieval/claim-grounding.ts",
    "tests/mission-grounding-boundaries.test.ts"
  ], "Bind direct denials to their subject and scope, including quantities, environments and dates."],
  [[
    "src/lib/retrieval/lineage.ts",
    "src/modules/mcp/service.ts",
    "tests/agent-lineage.test.ts",
    "tests/agent-quality-drift.test.ts",
    "tests/mcp-service.test.ts",
    "tests/mission-inbox-postgres.ts",
    "tests/mission-socrates-postgres.ts",
    "tests/truth-inbox-service.test.ts"
  ], "Require full run bindings for historical reviews. Recheck derived agent evidence against enabled providers independently of message access."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files, reason] of [
  [[
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "apps/beta-web/src/pages/ChatPage.test.tsx"
  ], "Remove the minimized research control immediately when its dialog opens. Restore keyboard focus on a quick Escape while preserving the pending receipt."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files, reason] of [
  [[
    ".github/workflows/desktop-source-checks.yml",
    "apps/beta-web/e2e/workspace-access.spec.ts",
    "docs/desktop/release/BUILD.md",
    "tests/desktop-actions.test.mjs",
    "tests/desktop-dependency-alignment.test.mjs"
  ], "Compare the complete browser suite to its reviewed Mac references. Verify the keyboard selection and recovery journeys on Linux as well, using document boundaries for wrapped text."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const [files, reason] of [
  [[
    "apps/beta-web/e2e/frontend-foundation.spec.ts",
    "apps/beta-web/src/components/socrates/DeepResearch.test.tsx",
    "apps/beta-web/src/components/socrates/DeepResearch.tsx",
    "apps/beta-web/src/lib/api.research.test.ts",
    "apps/beta-web/src/lib/api.ts",
    "apps/beta-web/src/pages/ChatPage.test.tsx"
  ], "Expose confirmed web capability before consent, preserve private drafts and show distinct empty, historical and failed research outcomes."],
  [[
    "src/lib/search/index.ts",
    "src/lib/search/mock-search.ts",
    "src/lib/search/openai-search.ts",
    "src/lib/search/provider.ts",
    "src/modules/deep-research/service.ts",
    "tests/deep-research-report.test.ts",
    "tests/fix22-deep-research.test.ts"
  ], "Reject unavailable or unaffordable web research before quota, preserve consent and authorization, and account for actual hosted search attempts."],
  [[
    "src/lib/ai/openai-client.ts",
    "src/lib/ai/openai-generation.ts",
    "tests/ai-openai-generation.test.ts"
  ], "Reject incomplete Responses output and prevent implicit retries, redirects and dispatch after cancellation."],
  [[
    "src/lib/retrieval/rerank-provider.ts",
    "src/modules/socrates/prompts.ts",
    "src/modules/socrates/service.ts",
    "tests/retrieval-rerank-provider.test.ts",
    "tests/socrates-beta-retrieval.test.ts",
    "tests/socrates-prompt-layout.test.ts",
    "tests/socrates-prompts.test.ts",
    "tests/socrates-v1-service.test.ts"
  ], "Keep trusted policy in one role, check reservations before generation and retrieval, and retain incomplete or unknown provider usage without reporting success."],
  [[
    "evals/helpers/report.ts",
    "scripts/run-message-intelligence-evals.ts",
    "src/lib/ai-ops/ai-cost.ts",
    "src/lib/ai-ops/ai-ops-schemas.ts",
    "src/lib/ai-ops/ai-telemetry.ts",
    "src/modules/communications/message-insights.service.ts",
    "tests/ai-cost.test.ts",
    "tests/ai-ops-telemetry.test.ts",
    "tests/eval-scoring-gates.test.ts"
  ], "Preserve unknown AI prices across cost reservations, telemetry and evaluation reports. Keep deterministic operations distinct from paid use."],
]) for (const file of files) adjustments[file]=[adjustments[file],reason].filter(Boolean).join(" ");
for (const file of [
  "apps/beta-web/src/lib/api.ts",
  "apps/beta-web/src/lib/api/client.ts",
  "apps/beta-web/src/lib/api/client.test.ts",
  "apps/beta-web/src/pages/MemoryPage.tsx",
  "apps/beta-web/src/pages/MemoryPage.test.tsx"
]) adjustments[file] = [adjustments[file],
  "Cancel abandoned workspace reads before fetch, fence session changes and stop outstanding communication reads on navigation. Keep live authorisation independent."
].filter(Boolean).join(" ");
for (const file of [
  "apps/beta-web/src/context/AuthContext.tsx",
  "apps/beta-web/src/context/AuthContext.bootstrap.test.tsx"
]) adjustments[file] = [adjustments[file],
  "Show an explicit Mac Keychain action and keep protected views closed until native startup succeeds. Preserve legacy and shared recovery."
].filter(Boolean).join(" ");
for (const file of [
  "apps/beta-web/src/lib/webVitals.ts",
  "apps/beta-web/src/lib/webVitals.test.ts"
]) adjustments[file] = [adjustments[file],
  "Avoid starting performance reports as local desktop windows close while retaining active and browser reporting."
].filter(Boolean).join(" ");
for(const entry of manifest.files){
 if(entry.disposition!=='included')continue;
 if(!fs.existsSync(entry.path))throw new Error(`Missing imported source: ${entry.path}`);
 const sha=crypto.createHash('sha256').update(fs.readFileSync(entry.path)).digest('hex');
 if(sha!==entry.sourceSha256){
  if(!adjustments[entry.path])throw new Error(`Unreviewed source alteration: ${entry.path}`);
  changes.push({path:entry.path,sourceSha256:entry.sourceSha256,importedSha256:sha,reason:adjustments[entry.path]});
 }
}
const report={sourceSha:manifest.sourceSha,unchangedImportedFiles:manifest.files.filter(e=>e.disposition==='included').length-changes.length,changes};
const serialized=JSON.stringify(report,null,2)+'\n';
if(process.argv.includes('--check')){
 if(fs.readFileSync('docs/desktop/import-adjustments.json','utf8')!==serialized)throw new Error('Import review hash drift');
}else fs.writeFileSync('docs/desktop/import-adjustments.json',serialized);
console.log(JSON.stringify({unchanged:report.unchangedImportedFiles,reviewedChanges:changes.length}));
