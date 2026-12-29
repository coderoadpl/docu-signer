import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { renderOssHygieneWorkflow } from '../scripts/generate-oss-hygiene-workflow.js';
import {
  aiDisposition,
  allPartsPassed,
  classifyVerdict,
  executionVerdict,
  INPUT_BYTE_CAP,
  main as reviewMain,
  partitionChange,
  PATCH_BUNDLE_BYTES,
  safeVerdictReport,
} from '../scripts/oss-hygiene-review.js';
import type { Change } from '../scripts/oss-hygiene.js';

const root = join(import.meta.dirname, '..');
const source = readFileSync(join(root, '.github', 'workflows', 'oss-hygiene.yml'), 'utf8');
const pass = JSON.stringify({ verdict: 'pass', findings: [] });
const block = JSON.stringify({
  verdict: 'block',
  findings: [{ path: 'example.txt', line: 1, kind: 'deployment', reason: 'Contains an operator endpoint.' }],
});
const event = (same = true, changes: Record<string, unknown> = {}, action = 'opened') => ({
  action,
  changes,
  pull_request: {
    head: { repo: { full_name: same ? 'example/product' : 'example/fork' } },
    base: { repo: { full_name: 'example/product' } },
  },
});

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

const createBunShimDir = () => {
  const binDir = mkdtempSync(join(tmpdir(), 'hygiene-bun-shim-'));
  const shimPath = join(binDir, 'bun');
  writeFileSync(shimPath, `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(tsxLoader)} "$@"\n`);
  chmodSync(shimPath, 0o755);
  return binDir;
};

const SUBPROCESS_TEST_TIMEOUT_MS = 15_000;

interface ProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const runProcess = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<ProcessResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    if (options.input !== undefined) {
      child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') reject(error);
      });
      child.stdin?.end(options.input);
    }
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });

const runShell = (script: string, env: Record<string, string>) =>
  runProcess('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd: root,
    env: { ...process.env, ...env },
  });

const extractJobBlock = (jobName: string): string => {
  const marker = `\n  ${jobName}:\n`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Missing job ${jobName}`);
  const rest = source.slice(start + marker.length);
  const nextJob = rest.search(/\n {2}[a-z0-9-]+:\n/);
  return nextJob === -1 ? rest : rest.slice(0, nextJob);
};

const extractRunBlock = (block: string, stepName: string): string => {
  const marker = `- name: ${stepName}\n`;
  const start = block.indexOf(marker);
  if (start === -1) throw new Error(`Missing step ${stepName}`);
  const afterName = block.slice(start + marker.length);
  const nextStep = afterName.indexOf('\n      - name: ');
  const stepText = nextStep === -1 ? afterName : afterName.slice(0, nextStep);
  const runMatch = /(?:^|\n)        run: \|\n/.exec(stepText);
  if (runMatch === null) throw new Error(`Missing block run in step ${stepName}`);
  return stepText
    .slice(runMatch.index + runMatch[0].length)
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n')
    .trimEnd();
};

const changeFixture = (patches: Change['patches']): Change => ({
  lines: [],
  patches,
  transient: [],
  messages: 'Generic contribution\n',
  pullRequest: 'Generic title\nGeneric body\n',
  skipped: [],
  paths: patches.map((patch) => patch.path),
});

describe('independent OSS hygiene workflow', () => {
  it('matches its generator and separates required PR names from informational push names', () => {
    expect(source).toBe(renderOssHygieneWorkflow());
    expect(source).toContain("branches: ['**']");
    expect(source).toContain('pull_request_target:\n    types: [opened, synchronize, reopened, ready_for_review, edited]');
    for (const suffix of ['deterministic', 'ai']) {
      expect(extractJobBlock(`oss-hygiene-${suffix}`)).toContain(
        `name: \${{ github.event_name == 'pull_request_target' && 'oss-hygiene-${suffix}' || 'oss-hygiene-push-${suffix}' }}`,
      );
    }
    expect(source).toContain('group: oss-hygiene-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}');
    expect(source).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request_target' }}");
  });

  it('enforces base-only executables, inert SHA fetches and least privilege', () => {
    expect(source).toContain('\npermissions:\n  contents: read\n');
    const jobs = ['oss-hygiene-deterministic', 'oss-hygiene-plan', 'oss-hygiene-parts', 'oss-hygiene-ai'];
    for (const jobName of jobs) {
      const blockText = extractJobBlock(jobName);
      expect(blockText).toContain('permissions:\n      contents: read');
      for (const match of blockText.matchAll(/uses:\s+([^\s#]+)/g)) {
        expect(match[1]).toMatch(/@[0-9a-f]{40}$/);
      }
      if (jobName === 'oss-hygiene-ai') continue;
      expect(blockText).toContain(
        'ref: ${{ steps.target.outputs.base }}\n          fetch-depth: 0\n          persist-credentials: false\n          submodules: false\n          lfs: false',
      );
      const range = extractRunBlock(blockText, 'Fetch head as inert Git data');
      expect(range).toContain('git merge-base "$BASE_SHA" "$HEAD_SHA"');
      expect(range).toContain('[ "$NEW_BRANCH" = true ]');
      expect(range).toContain('fetch --no-tags --no-recurse-submodules origin "$HEAD_SHA"');
      expect(blockText).not.toMatch(/(?:checkout|switch|reset|restore)\s+.*(?:HEAD_SHA|head\.sha|head\.ref)/i);
      expect(blockText).not.toMatch(/(?:source|import|require|eval|exec|install).*HEAD_SHA|git\s+show.*\|\s*(?:bash|sh|bun|node)/i);
      expect(blockText).not.toMatch(/pnpm install|npm install|bun install/);
    }
    expect(source).not.toContain('refs/pull/');
    expect(source).not.toContain('pull_request.head.ref');
    const parts = extractJobBlock('oss-hygiene-parts');
    expect(parts).toContain('PIN_BASE: ${{ needs.oss-hygiene-plan.outputs.trusted-base }}');
    expect(parts).toContain('PIN_HEAD: ${{ needs.oss-hygiene-plan.outputs.head }}');
  });

  it('proves runtime execution with exact version, two canaries and positive scan completion', async () => {
    expect(source).not.toContain('--ignore-scripts');
    const shimDir = createBunShimDir();
    const pathWithShim = `${shimDir}:${process.env.PATH ?? ''}`;
    const uniqueCanaries = new Set<string>();
    for (const jobName of ['oss-hygiene-deterministic', 'oss-hygiene-plan', 'oss-hygiene-parts']) {
      const blockText = extractJobBlock(jobName);
      expect(blockText).toContain('uses: oven-sh/setup-bun@735343b667d3e6f658f44d0eca948eb6282f2b76');
      expect(blockText).toContain('bun-version: 1.3.6');
      expect(blockText).toContain('run: test "$(bun --version)" = 1.3.6');
      const canary = extractRunBlock(blockText, 'Require scanner rejection and acceptance canaries');
      expect(canary).toContain('test "$bad" = 1');
      expect(canary).toContain('test "$good" = 0');
      uniqueCanaries.add(canary);
    }
    const canaryResults = await Promise.all(
      [...uniqueCanaries].map((canary) =>
        runShell(canary, {
          PATH: pathWithShim,
          GITHUB_OUTPUT: join(mkdtempSync(join(tmpdir(), 'hygiene-canary-')), 'output'),
        }),
      ),
    );
    for (const result of canaryResults) {
      expect(result.status, result.stderr).toBe(0);
    }
    const deterministic = extractJobBlock('oss-hygiene-deterministic');
    expect(deterministic).toContain('COMPLETED: ${{ steps.scan.outputs.completed }}');
    const completion = extractRunBlock(deterministic, 'Require positive scanner completion');
    const [missingCompleted, validCompleted] = await Promise.all([
      runShell(completion, { COMPLETED: '', FINDINGS: '0', LINES: '1' }),
      runShell(completion, { COMPLETED: 'true', FINDINGS: '0', LINES: '1' }),
    ]);
    expect(missingCompleted.status).not.toBe(0);
    expect(validCompleted.status).toBe(0);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it('keeps forks secret-free and red without a model call and suppresses redundant calls', () => {
    const deterministic = extractJobBlock('oss-hygiene-deterministic');
    expect(deterministic).toContain(
      'OSS_HYGIENE_PRIVATE_TERMS: ${{ (github.event_name == \'push\' || github.event.pull_request.head.repo.full_name == github.event.pull_request.base.repo.full_name) && secrets.OSS_HYGIENE_PRIVATE_TERMS || \'\' }}',
    );
    expect(aiDisposition(event(false), 'pull_request_target', 'example/product')).toBe('fork');
    expect(aiDisposition(event(true, {}, 'edited'), 'pull_request_target', 'example/product')).toBe('evaluate');
    for (const field of ['base', 'title', 'body']) {
      expect(aiDisposition(event(true, { [field]: {} }, 'edited'), 'pull_request_target', 'example/product')).toBe('evaluate');
    }
    expect(aiDisposition({}, 'push', 'coderoadpl/docu-signer', true)).toBe('open-pr');
    expect(aiDisposition({}, 'push', 'coderoadpl/docu-signer', false)).toBe('evaluate');
    expect(aiDisposition({}, 'push', 'example/fork')).toBe('outside-repository');
    expect(extractJobBlock('oss-hygiene-parts')).toContain("if: needs.oss-hygiene-plan.outputs.mode == 'evaluate'");
    const coverage = extractRunBlock(extractJobBlock('oss-hygiene-plan'), 'Identify pushes covered by an open pull request');
    expect(coverage).toContain('.head.sha == $sha and .head.repo.full_name == $repo');
    expect(coverage).toContain('.state == "open"');
  });

  it('partitions through a bounded matrix and gates on every successful positive part verdict', async () => {
    const parts = extractJobBlock('oss-hygiene-parts');
    expect(parts).toContain('fail-fast: false\n      max-parallel: 2\n      matrix: ${{ fromJSON(needs.oss-hygiene-plan.outputs.matrix) }}');
    expect(parts).toContain('run: test "$PREPARED" = true && test "$VERDICT" = pass');
    const gate = extractRunBlock(extractJobBlock('oss-hygiene-ai'), 'Require every planned part to pass');
    const env = { PLAN_RESULT: 'success', PLANNED: 'true', MODE: 'evaluate', COUNT: '5', PARTS_RESULT: 'success', EVENT_NAME: 'pull_request_target' };
    expect((await runShell(gate, env)).status).toBe(0);
    for (const state of ['failure', 'cancelled', 'skipped', '']) {
      expect((await runShell(gate, { ...env, PARTS_RESULT: state })).status).not.toBe(0);
      expect((await runShell(gate, { ...env, PLAN_RESULT: state })).status).not.toBe(0);
      expect((await runShell(gate, { ...env, MODE: 'metadata-only', PARTS_RESULT: 'skipped', PLAN_RESULT: state })).status).not.toBe(0);
    }
    expect((await runShell(gate, { ...env, PLANNED: '' })).status).not.toBe(0);
    expect((await runShell(gate, { ...env, COUNT: '' })).status).not.toBe(0);
    const fork = await runShell(gate, { ...env, MODE: 'fork', PARTS_RESULT: 'skipped' });
    expect(fork.status).toBe(1);
    expect(fork.stdout.trim()).toBe('OSS hygiene AI: a maintainer must import this change onto a branch of this repository.');
    expect(extractJobBlock('oss-hygiene-ai')).toContain('EVENT_NAME: ${{ github.event_name }}');
    for (const mode of ['metadata-only', 'open-pr', 'outside-repository']) {
      expect((await runShell(gate, { ...env, MODE: mode, PARTS_RESULT: 'skipped' })).status).not.toBe(0);
    }
    for (const mode of ['open-pr', 'outside-repository']) {
      expect((await runShell(gate, { ...env, MODE: mode, PARTS_RESULT: 'skipped', EVENT_NAME: 'push' })).status).toBe(0);
    }
  });

  it('requires evaluated replacement parts after synchronize is cancelled by an edited base', async () => {
    const gate = extractRunBlock(extractJobBlock('oss-hygiene-ai'), 'Require every planned part to pass');
    const sequence = [event(true, {}, 'synchronize'), event(true, { base: {} }, 'edited')];
    const env = { PLAN_RESULT: 'success', PLANNED: 'true', COUNT: '2', EVENT_NAME: 'pull_request_target' };
    for (const delivery of sequence) {
      const mode = aiDisposition(delivery, 'pull_request_target', 'example/product');
      expect(mode).toBe('evaluate');
      for (const state of ['cancelled', 'skipped', 'failure', '']) {
        expect((await runShell(gate, { ...env, MODE: mode, PARTS_RESULT: state })).status).not.toBe(0);
      }
      expect((await runShell(gate, { ...env, MODE: mode, PARTS_RESULT: 'success' })).status).toBe(0);
    }
  });

  it('uses the seven-slot ladder in each part without publishing model text', () => {
    const parts = extractJobBlock('oss-hygiene-parts');
    for (let slot = 1; slot <= 7; slot += 1) {
      expect(parts).toContain(`id: try${String(slot)}`);
      expect(parts).toContain(`claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN_${String(slot)} }}`);
      expect(parts).toContain(`EXECUTION_FILE: \${{ steps.try${String(slot)}.outputs.execution_file }}`);
      for (let prior = 1; prior < slot; prior += 1) {
        expect(parts).toContain(`steps.classify${String(prior)}.outputs.outcome != 'pass'`);
        expect(parts).toContain(`steps.classify${String(prior)}.outputs.outcome != 'block'`);
      }
    }
    expect(parts).toContain('--model claude-sonnet-5-5');
    expect(parts).toContain('--effort high');
    expect(parts).toContain('--tools "Read,Grep,Glob"');
    expect(parts).toContain('--strict-mcp-config');
    expect(parts).toContain('--setting-sources ""');
    expect(parts).toContain('show_full_output: false');
    expect(parts).toContain('AI_REVIEW_INPUT_ROOT: ${{ runner.temp }}/oss-hygiene-input');
    expect(source).not.toContain('outputs.structured_output');
    expect(extractRunBlock(parts, 'Revalidate pull request metadata')).toContain('$now.title == $event.title');
  });

  it('confines the PreToolUse review hook to read-only tools inside the input root', async () => {
    const hook = join(root, '.github', 'scripts', 'review-tool-policy.sh');
    const dir = mkdtempSync(join(tmpdir(), 'hygiene-hook-'));
    const inside = join(dir, 'index.txt');
    writeFileSync(inside, 'Part 1 of 1\n');
    const runHook = (payload: unknown, envRoot: string = dir) =>
      runProcess('bash', [hook], {
        input: JSON.stringify(payload),
        env: { ...process.env, AI_REVIEW_INPUT_ROOT: envRoot },
      });
    expect((await runHook({ tool_name: 'StructuredOutput', tool_input: {} })).status).toBe(0);
    expect((await runHook({ tool_name: 'Read', tool_input: { file_path: inside } })).status).toBe(0);
    expect((await runHook({ tool_name: 'Glob', tool_input: { path: dir, pattern: '*.txt' } })).status).toBe(0);
    expect((await runHook({ tool_name: 'Bash', tool_input: { command: 'id' } })).status).toBe(2);
    expect((await runHook({ tool_name: 'Read', tool_input: { file_path: join(dir, '..', 'etc', 'passwd') } })).status).toBe(2);
    expect((await runHook({ tool_name: 'Glob', tool_input: { path: dir, pattern: '../**' } })).status).toBe(2);
    expect((await runHook({ tool_name: 'Read', tool_input: { file_path: inside } }, '')).status).toBe(2);
  });
});

describe('OSS hygiene policy configuration', () => {
  it('ships explicit binary and registry lists, empty path rules and justified exceptions', () => {
    const policy = z
      .object({
        binaryExtensions: z.array(z.string().startsWith('.')).nonempty(),
        registryHosts: z.array(z.string().min(1)).nonempty(),
        pathRules: z.array(z.unknown()),
        allowlist: z.array(z.object({ reason: z.string().trim().min(1) })),
      })
      .parse(JSON.parse(readFileSync(join(root, '.github/oss-hygiene/policy.json'), 'utf8')));
    expect(policy.pathRules).toEqual([]);
    expect(policy.allowlist.length).toBeGreaterThan(0);
  });
});

describe('OSS hygiene fail-closed verdicts and readable inputs', () => {
  it.each([
    '', ' ', '{}', '[]', 'not json', '{"verdict":"pass"}', '{"verdict":"pass","findings":[{}]}',
    '{"verdict":"block","findings":[]}', '{"verdict":"pass","findings":[],"extra":true}',
  ])('rejects invalid output %s', (raw) => {
    expect(classifyVerdict(raw, 'success')).toBe('infra');
  });

  it('requires an explicit terminal execution result and successful action', () => {
    expect(classifyVerdict(pass, 'success')).toBe('pass');
    for (const outcome of ['failure', 'skipped', '']) expect(classifyVerdict(pass, outcome)).toBe('infra');
    expect(classifyVerdict(block, 'failure')).toBe('block');
    expect(classifyVerdict(block, 'success')).toBe('block');
    expect(classifyVerdict(block.replace('"line":1', '"line":0'), 'success')).toBe('infra');
    expect(executionVerdict(JSON.stringify({ type: 'result', structured_output: JSON.parse(pass) }))).toBe(pass);
    expect(executionVerdict(JSON.stringify({ type: 'assistant', structured_output: JSON.parse(pass) }))).toBe('');
    expect(executionVerdict('')).toBe('');
    expect(allPartsPassed(['pass', 'pass'], 2)).toBe(true);
    expect(allPartsPassed(['pass', ''], 2)).toBe(false);
    expect(allPartsPassed(['pass'], 2)).toBe(false);
    expect(allPartsPassed([], 0)).toBe(false);
  });

  it('partitions a promotion-sized aggregate and blocks a last-part-only violation', () => {
    const change = changeFixture(
      Array.from({ length: 10 }, (_, index) => ({
        path: `docs/part-${String(index)}.txt`,
        content: `diff --git a b\n@@ -0,0 +1,1000 @@\n${'+generic content\n'.repeat(4063)}`,
      })),
    );
    const last = change.patches.at(-1);
    if (last === undefined) throw new Error('Missing fixture patch');
    last.content += '+synthetic-private-marker\n';
    const parts = partitionChange(change);
    expect(parts.length).toBeGreaterThan(4);
    expect(parts.length).toBeLessThanOrEqual(8);
    for (const [index, part] of parts.entries()) {
      expect(part.files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0)).toBeLessThanOrEqual(INPUT_BYTE_CAP);
      expect(part.files[0]?.content).toContain(`Part ${String(index + 1)} of ${String(parts.length)}`);
      expect(part.files[0]?.content).toContain('bytes');
      expect(part.files.some((file) => file.name === 'transient-additions.patch')).toBe(true);
    }
    expect(parts[0]?.files.some((file) => file.name === 'commit-messages.txt')).toBe(true);
    expect(parts[1]?.files.some((file) => file.name === 'commit-messages.txt')).toBe(false);
    const outcomes = parts.map((part) => (part.files.some((file) => file.content.includes('+synthetic-private-marker')) ? 'block' : 'pass'));
    expect(outcomes.at(-1)).toBe('block');
    expect(allPartsPassed(outcomes, parts.length)).toBe(false);
    expect(allPartsPassed(outcomes.slice(0, -1), parts.length)).toBe(false);
    expect(partitionChange(change)).toEqual(parts);
  });

  it('charges real per-part indexes for 650 kB across 200 paths and keeps change path validation', () => {
    const change = changeFixture(
      Array.from({ length: 200 }, (_, index) => ({
        path: `docs/ordinary-contribution-file-${String(index).padStart(3, '0')}.txt`,
        content: `diff --git a b\n@@ -0,0 +1,190 @@\n${'+generic content\n'.repeat(190)}`,
      })),
    );
    expect(change.patches.reduce((sum, patch) => sum + Buffer.byteLength(patch.content), 0)).toBeGreaterThanOrEqual(650_000);
    const parts = partitionChange(change);
    expect(parts.length).toBeLessThanOrEqual(8);
    expect(parts.flatMap((part) => part.files).filter((file) => file.name === 'change-paths.txt')).toHaveLength(1);
    expect(parts[0]?.files.find((file) => file.name === 'change-paths.txt')?.content).toBe(change.paths.map((path) => JSON.stringify(path)).join('\n') + '\n');
    for (const part of parts) {
      expect(part.files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0)).toBeLessThanOrEqual(INPUT_BYTE_CAP);
      const index = part.files[0]?.content ?? '';
      for (const path of change.paths) expect(index.includes(JSON.stringify(path))).toBe(part.paths.includes(path));
      expect(part.paths.length).toBeLessThan(change.paths.length);
    }
    const valid = change.paths.at(-1) ?? '';
    const verdict = JSON.stringify({ findings: [{ path: valid, kind: 'credential' }, { path: 'unrelated.txt', kind: 'credential' }] });
    expect(safeVerdictReport(verdict, change.paths)).toBe(`credential: ${valid}\ncredential: &lt;unverified-path&gt;`);
  });

  it('bundles small patches so a wide change stays within the model turn budget', () => {
    const change = changeFixture(
      Array.from({ length: 80 }, (_, index) => ({
        path: `docs/wide-${String(index)}.txt`,
        content: `diff --git a b\n@@ -0,0 +1 @@\n+entry ${String(index)}${index % 2 ? '' : '\n'}`,
      })),
    );
    const [part, ...rest] = partitionChange(change);
    expect(rest).toHaveLength(0);
    const patches = part?.files.filter((file) => file.name.startsWith('patches/')) ?? [];
    expect(patches).toHaveLength(1);
    expect(part?.paths).toEqual(change.paths);
    for (const patch of change.patches) {
      expect(patches[0]?.content).toContain(`Path: ${JSON.stringify(patch.path)}\n${patch.content}`);
    }
    expect(patches[0]?.content.match(/^Path: /gm)).toHaveLength(80);
  });

  it('keeps every patch file listed in the index and bounded unless one patch is larger', () => {
    const change = changeFixture(
      Array.from({ length: 30 }, (_, index) => ({
        path: `docs/mixed-${String(index)}.txt`,
        content: `diff --git a b\n@@ -0,0 +1,900 @@\n${'+generic content\n'.repeat(index % 5 ? 300 : 2500)}`,
      })),
    );
    const parts = partitionChange(change);
    const seen = parts.flatMap((part) => part.files.filter((file) => file.name.startsWith('patches/')));
    for (const part of parts) {
      for (const file of part.files.slice(1)) {
        expect(part.files[0]?.content).toContain(`${file.name}\t${String(Buffer.byteLength(file.content))} bytes`);
      }
      expect(new Set(part.files.map((file) => file.name)).size).toBe(part.files.length);
    }
    expect(seen.length).toBeLessThan(change.patches.length);
    for (const file of seen) {
      const bundled = file.content.match(/^Path: /gm) ?? [];
      if (bundled.length > 1) expect(Buffer.byteLength(file.content)).toBeLessThanOrEqual(PATCH_BUNDLE_BYTES);
    }
    expect(seen.map((file) => file.content).join('').match(/^\+generic content$/gm)).toHaveLength(6 * 2500 + 24 * 300);
  });

  it('splits oversized per-path hunks and fails closed above eight parts', () => {
    const patch = { path: 'large.txt', content: `diff --git a b\n@@ -0,0 +1,40000 @@\n${'+ééé\n'.repeat(40_000)}` };
    const parts = partitionChange(changeFixture([patch]));
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.files.map((file) => file.content).join('\n')).toContain('large.txt');
    const huge = changeFixture([{ path: 'huge.txt', content: '+generic\n'.repeat(150_000) }]);
    expect(() => partitionChange(huge)).toThrow('exceeds eight parts');
  });

  it('keeps model prose and unverified paths out of both stdout and summaries', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hygiene-output-'));
    const marker = 'SYNTHETIC-NOT-PUBLIC-MARKER';
    const raw = JSON.stringify({
      verdict: 'block',
      findings: [
        { path: 'example.txt', line: 1, kind: 'credential', reason: marker },
        { path: marker, line: 2, kind: marker, reason: marker },
      ],
    });
    const report = safeVerdictReport(raw, ['example.txt']);
    expect(report).toContain('credential: example.txt');
    expect(report).not.toContain(marker);
    const execution = join(directory, 'execution.json');
    const summary = join(directory, 'summary');
    const output = join(directory, 'output');
    writeFileSync(join(directory, 'oss-hygiene-manifest.json'), JSON.stringify(['example.txt']));
    writeFileSync(execution, JSON.stringify([{ type: 'result', subtype: 'success', structured_output: JSON.parse(raw) }]));
    const result = await runProcess(process.execPath, ['--import', tsxLoader, join(root, 'scripts/oss-hygiene-review.ts'), 'classify'], {
      env: { ...process.env, RAW: marker, EXECUTION_FILE: execution, TRY_OUTCOME: 'success', RUNNER_TEMP: directory, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr + readFileSync(summary, 'utf8')).not.toContain(marker);
    expect(readFileSync(output, 'utf8')).toContain('block');
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it('runs plan, prepare and gate modes through the review CLI entrypoint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hygiene-review-cli-'));
    const eventPath = join(directory, 'event.json');
    const output = join(directory, 'output');
    const summary = join(directory, 'summary');
    const head = (await runProcess('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
    writeFileSync(
      eventPath,
      JSON.stringify({
        ...event(true),
        pull_request: { ...event(true).pull_request, title: 'Generic PR', body: '' },
      }),
    );
    try {
      vi.stubEnv('GITHUB_EVENT_PATH', eventPath);
      vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request_target');
      vi.stubEnv('GITHUB_REPOSITORY', 'coderoadpl/docu-signer');
      vi.stubEnv('GITHUB_OUTPUT', output);
      vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
      vi.stubEnv('RUNNER_TEMP', directory);
      vi.stubEnv('SCAN_BASE', head);
      vi.stubEnv('HEAD_SHA', head);
      expect(reviewMain('plan')).toBe(0);
      expect(readFileSync(output, 'utf8')).toContain('evaluate');
      vi.stubEnv('PART', '1');
      vi.stubEnv('PART_COUNT', '1');
      expect(reviewMain('prepare')).toBe(0);
      expect(readFileSync(join(directory, 'oss-hygiene-input', 'index.txt'), 'utf8')).toContain('Part 1 of 1');
      vi.stubEnv('OUTCOME_1', 'infra');
      vi.stubEnv('OUTCOME_2', 'pass');
      expect(reviewMain('gate')).toBe(0);
      vi.stubEnv('OUTCOME_1', 'block');
      expect(reviewMain('gate')).toBe(1);
      expect(reviewMain('unknown')).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
