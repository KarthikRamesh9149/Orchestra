import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const workflow=await readFile(new URL('../.github/workflows/desktop-source-checks.yml',import.meta.url),'utf8');
const steps=workflow.split(/^      - name: /m).slice(1);

test('source verification runs for main pull requests, main pushes and explicit rechecks',()=>{
  assert.match(workflow,/^  workflow_dispatch:\s*$/m);
  assert.match(workflow,/^  pull_request:\n    branches: \[main\]$/m);
  assert.match(workflow,/^  push:\n    branches: \[main\]$/m);
  assert.doesNotMatch(workflow,/^  pull_request_target:/m);
});

test('scheduled alerts run only the dependency job, on standard public-repository runners',()=>{
  assert.match(workflow,/^  schedule:\n    - cron: '23 2 \* \* \*'$/m);
  const source = workflow.split(/^  dependency-audit:/m)[0];
  const audits = workflow.slice(source.length);
  assert.match(source,/toJSON\(github\.event\.repository\.private\) == 'false' && github\.event_name != 'schedule'/);
  assert.match(audits,/toJSON\(github\.event\.repository\.private\) == 'false'/);
  assert.match(audits,/runs-on: ubuntu-24\.04/);
  assert.match(audits,/timeout-minutes: 5/);
  assert.doesNotMatch(audits,/npm ci|npm run|secrets\.|persist-credentials: true|upload-artifact@/);
});

test('source checks have bounded read-only runners and no publication authority',()=>{
  assert.match(workflow,/^permissions:\n  contents: read\s*\n/m);
  assert.match(workflow,/runs-on: ubuntu-24\.04/);
  assert.match(workflow,/timeout-minutes: 20/);
  assert.match(workflow,/persist-credentials: false/);
  for(const [,reference] of workflow.matchAll(/^\s+- uses: (\S+)/gm))assert.match(reference,/@[0-9a-f]{40}$/);
  assert.doesNotMatch(workflow,/secrets\.|contents: write|continue-on-error:|self-hosted|upload-artifact@|actions\/cache@/);
  assert.doesNotMatch(steps.join('\n'),/gh release|gh repo|railway|vercel|npm publish/);
});

test('source verification explicitly compiles every Electron entrypoint',()=>{
  assert.match(workflow,/npm --prefix apps\/desktop run typecheck/);
  assert.match(workflow,/npm --prefix apps\/desktop run build/);
  assert.match(workflow,/npm run test:desktop:packaging/);
  assert.match(workflow,/npx --no-install playwright install --with-deps chromium/);
  assert.match(workflow,/npm --prefix apps\/beta-web run test:styles/);
});

test('database migration and recovery checks use only the isolated development fixture',()=>{
  for(const action of ['up','migrate','provision-runtime','test','test-engine','stop'])assert.match(workflow,new RegExp(`node scripts/desktop/dev-db\\.mjs ${action}(?:\\n|$)`));
  const cleanup=steps.find(step=>step.includes('node scripts/desktop/dev-db.mjs stop'));
  assert.match(cleanup,/if: \$\{\{ always\(\) \}\}/);
  assert.doesNotMatch(workflow,/dev-db\.mjs.*(?:reset|down)|docker.*(?:volume rm|system prune)/);
});

test('source checks enforce current mission coverage and run all Chromium projects without retries',()=>{
  const source=workflow.split(/^  dependency-audit:/m)[0];
  assert.match(source,/^          node scripts\/desktop\/mission-trace\.mjs --check$/m);
  const [linux, browser] = source.split(/^  browser:$/m);
  assert.match(linux,/run: npm --prefix apps\/beta-web run test:e2e -- e2e\/workspace-access\.spec\.ts e2e\/research-recovery\.spec\.ts e2e\/warm-navigation\.spec\.ts --retries=0 --workers=2$/m);
  assert.match(browser,/toJSON\(github\.event\.repository\.private\) == 'false' && github\.event_name != 'schedule'/);
  assert.match(browser,/runs-on: macos-26$/m);
  assert.match(browser,/timeout-minutes: 20$/m);
  assert.match(browser,/run: shasum -a 256 -c SHA256SUMS$/m);
  assert.match(browser,/^        run: npm ci --include=dev --ignore-scripts$/m);
  assert.match(browser,/node --input-type=module -e "await import\('\.\/scripts\/desktop\/pdf-fixtures\.mjs'\)"/);
  assert.match(browser,/^        run: npm --prefix apps\/beta-web run test:e2e -- --retries=0 --workers=1$/m);
  assert.doesNotMatch(source,/--update-snapshots|--ignore-snapshots|--pass-with-no-tests/);
});

test('all four dependency trees and source security checks run independently without masking failure',()=>{
  const audit='audit --package-lock-only --include=dev --audit-level=info';
  for(const command of [`npm ${audit}`,...['apps/desktop','apps/beta-web','apps/vscode-extension'].map(path=>`npm --prefix ${path} ${audit}`),'npm run security:scan:local','npm run beta:web:no-prod-mocks']){
    const step=steps.find(step=>step.split('\n').some(line=>line.trim()===`run: ${command}`));
    assert(step,`Missing independently reported gate: ${command}`);
    assert.match(step,/if: \$\{\{ !cancelled\(\) \}\}/,command);
    assert.doesNotMatch(step,/\|\| true|continue-on-error:/,command);
  }
});
