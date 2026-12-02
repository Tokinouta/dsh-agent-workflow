import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { seedWorkflowStore } from '../plugin/src/store.js';
import { planWorkflow } from '../plugin/src/planner.js';
import {
  createSessionRefereeState,
  observeToolExecution,
  evaluateRefereeNudge,
} from '../plugin/src/referee.js';

test('Referee detects skipped VerifiedTargetEnv checkpoint (teaching error) and lldb-server anti-route', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-ref-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  await planWorkflow(
    {
      sessionId: 'session-ref',
      taskDescription: 'Break down daemon process memory against the baseline spec and profile smaps',
      knownArtifacts: { SpecDocUrl: 'https://internal-docs.example.com/sheets/bench-01', TargetDevice: 'dev-01' },
    },
    { wfRoot, tacitRoot },
  );

  const state = createSessionRefereeState();
  await observeToolExecution(
    state,
    {
      sessionId: 'session-ref',
      toolName: 'bash',
      args: { command: 'scp /opt/sdk/lldb-server target:/data/local/tmp/lldb-server' },
    },
    { wfRoot, tacitRoot },
  );

  const nudge = await evaluateRefereeNudge(state, 'session-ref', { wfRoot, tacitRoot });
  assert.equal(nudge.shouldInject, true);
  assert.match(nudge.text, /<workflow-referee-nudge>/);
  assert.match(nudge.text, /workflow-no-remote-debugger-before-source-index|source-lookup-index/);
  assert.match(nudge.text, /Recovery Recipe/i);

  const secondNudge = await evaluateRefereeNudge(state, 'session-ref', { wfRoot, tacitRoot });
  assert.equal(secondNudge.shouldInject, false);
});

test('Referee emits teaching error when profiling smaps_rollup before VerifiedTargetEnv checkpoint is recorded', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-precond-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  await planWorkflow(
    {
      sessionId: 'session-precond',
      taskDescription: 'Break down daemon process memory against the baseline spec and profile smaps',
      knownArtifacts: { SpecDocUrl: 'https://internal-docs.example.com/sheets/bench-01', TargetDevice: 'dev-01' },
    },
    { wfRoot, tacitRoot },
  );

  const state = createSessionRefereeState();
  await observeToolExecution(
    state,
    {
      sessionId: 'session-precond',
      toolName: 'bash',
      args: { command: 'ssh target "cat /proc/1/smaps_rollup"' },
    },
    { wfRoot, tacitRoot },
  );

  const nudge = await evaluateRefereeNudge(state, 'session-precond', { wfRoot, tacitRoot });
  assert.equal(nudge.shouldInject, true);
  assert.match(nudge.text, /env-verify-or-deploy-build/);
  assert.match(nudge.text, /deploy-build-to-target/);
  assert.match(nudge.text, /VerifiedTargetEnv/);
});

test('Referee fires step-lease pullback when activeOp exceeds maxSteps without recording checkpoint', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-lease-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  await planWorkflow(
    {
      sessionId: 'session-lease',
      taskDescription: 'Break down daemon process memory against the baseline spec and profile smaps',
      knownArtifacts: { SpecDocUrl: 'https://internal-docs.example.com/sheets/bench-01', TargetDevice: 'dev-01' },
    },
    { wfRoot, tacitRoot },
  );

  const state = createSessionRefereeState();
  for (let i = 0; i < 9; i++) {
    await observeToolExecution(
      state,
      { sessionId: 'session-lease', toolName: 'bash', args: { command: `echo try ${i}` } },
      { wfRoot, tacitRoot },
    );
  }

  const nudge = await evaluateRefereeNudge(state, 'session-lease', { wfRoot, tacitRoot });
  assert.equal(nudge.shouldInject, true);
  assert.match(nudge.text, /exceeded its step lease/i);
  assert.match(nudge.text, /spec-read-table/);
});
