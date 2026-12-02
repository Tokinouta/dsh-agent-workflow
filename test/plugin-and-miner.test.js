import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { seedWorkflowStore } from '../plugin/src/store.js';
import { planWorkflow } from '../plugin/src/planner.js';
import { autoStageFromTurn, evolveFromTrajectory } from '../plugin/src/learner.js';
import { mineDiagSessions, mineSessionJsonlZstd } from '../scripts/mine-workflows.mjs';
import { apply as applyPlugin } from '../plugin/index.js';

const execFileAsync = promisify(execFile);

test('autoStageFromTurn routes negative anti-routes to tacit and workflow spines to workflow candidates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-learn-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');

  const r1 = await autoStageFromTurn(
    {
      userText:
        "Don't push lldb-server to target device to read daemon allocations; always check indexed source code first.",
    },
    { wfRoot, tacitRoot },
  );
  assert.equal(r1.length, 1);
  assert.equal(r1[0].destination, 'tacit');

  const r2 = await autoStageFromTurn(
    {
      userText:
        'Workflow rule: first read the baseline spec table, then deploy the baseline build, then profile smaps.',
    },
    { wfRoot, tacitRoot },
  );
  assert.equal(r2.length, 1);
  assert.equal(r2[0].destination, 'workflow');
});

test('mineDiagSessions, mineSessionJsonlZstd, and JAZ-style evolveFromTrajectory extract skill chains and detours', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-evolve-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  const diagPath = path.join(tmpDir, 'diag-sessions.json');
  await fs.writeFile(
    diagPath,
    JSON.stringify([
      {
        id: 'session-alpha',
        skills: ['code-review', 'review-gate-check', 'ci-build-trigger', 'worklog-recorder'],
        userTexts: [],
      },
    ]),
    'utf8',
  );

  const sessionDir = path.join(tmpDir, 'session-sample-trace');
  await fs.mkdir(sessionDir, { recursive: true });
  const jsonlPath = path.join(sessionDir, 'session.v4.jsonl');
  const zstdPath = `${jsonlPath}.zstd`;

  const sampleEvents = [
    { type: 'step/start' },
    { type: 'tool/call', data: { name: 'skill', arguments: { name: 'sheet-reader' } } },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'node cli.js auth status' } } },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'cat ~/.config/auth.json # EROFS' } } },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'node cli.js auth login' } } },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'scp lldb-server target:/tmp/' } } },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'ssh target gdbserver :1234' } } },
    { type: 'tool/call', data: { name: 'bash', arguments: { command: 'llvm-objdump -d binary' } } },
  ];
  await fs.writeFile(jsonlPath, sampleEvents.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
  await execFileAsync('zstd', ['-f', jsonlPath, '-o', zstdPath]);

  const diagResult = await mineDiagSessions(diagPath);
  assert.ok(diagResult.skillChains.length > 0);
  assert.ok(
    diagResult.skillChains.some(
      (c) => c.chain.includes('code-review') && c.chain.includes('ci-build-trigger'),
    ),
  );

  const traceResult = await mineSessionJsonlZstd(zstdPath);
  assert.ok(traceResult.totalSteps >= 1);
  assert.ok(traceResult.detourClusters.some((d) => d.kind === 'on-device-debugger-detour'));
  assert.ok(traceResult.detourClusters.some((d) => d.kind === 'cli-auth-workaround-detour'));

  await planWorkflow(
    {
      sessionId: 'session-sample-trace',
      taskDescription: 'Break down daemon process memory against the baseline spec and profile smaps',
      knownArtifacts: { SpecDocUrl: 'https://internal-docs.example.com/sheets/bench-01', TargetDevice: 'dev-01' },
    },
    { wfRoot, tacitRoot },
  );

  const evolved = await evolveFromTrajectory(
    {
      sessionId: 'session-sample-trace',
      zstdFilePath: zstdPath,
      diagJsonPath: diagPath,
    },
    { wfRoot, tacitRoot },
  );

  assert.ok(evolved.stagedTacitCandidates.length >= 2);
  assert.ok(evolved.stagedWorkflowCandidates.length >= 1);
  assert.ok(evolved.unfulfilledCheckpoints.includes('env-verify-or-deploy-build'));
});

test('plugin apply registers tools, system prompt section, and splices valid UUID user messages on pre-step', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-plugin-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');

  const registeredTools = new Map();
  let promptSection = null;
  const rootListeners = new Map();

  const mockCtx = {
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
        return () => registeredTools.delete(def.name);
      },
    },
    systemPrompt: {
      section(def) {
        promptSection = def;
        return () => {};
      },
    },
    on(event, fn) {
      rootListeners.set(event, fn);
      return () => {};
    },
  };

  applyPlugin(mockCtx, { wfRoot, tacitRoot });
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(registeredTools.has('workflow_plan_wave'));
  assert.ok(registeredTools.has('workflow_blackboard'));
  assert.ok(registeredTools.has('workflow_propose_candidate'));
  assert.ok(registeredTools.has('workflow_manage'));
  assert.equal(promptSection.id, 'workflow:world-map');

  const planRes = await registeredTools.get('workflow_plan_wave').execute({
    session_id: 'session-e2e',
    task_description: 'Break down daemon process memory against the baseline spec and profile smaps',
    known_artifacts: { SpecDocUrl: 'https://internal-docs.example.com/sheets/bench-01' },
  });
  assert.match(planRes.summary, /benchmark-profile-and-optimize/);

  const agentListeners = new Map();
  const mockAgent = {
    sessionId: 'session-e2e',
    ctx: {
      on(event, fn) {
        agentListeners.set(event, fn);
        return () => {};
      },
    },
  };
  rootListeners.get('agent/created')({ agent: mockAgent });

  await agentListeners.get('tools/pre-execute')({
    toolName: 'bash',
    args: { command: 'scp lldb-server target:/data/local/tmp/' },
  });

  const decision = {
    messages: [{ id: 'msg-1', role: 'user', content: [{ type: 'text', text: 'check daemon heap' }] }],
  };
  await agentListeners.get('agent/pre-step')({ step: 2, decision });
  assert.equal(decision.messages.length, 2);
  assert.ok(typeof decision.messages[0].id === 'string' && decision.messages[0].id.length > 0);
});
