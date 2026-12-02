import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { seedWorkflowStore } from '../plugin/src/store.js';
import { planWorkflow, recordBlackboardProgress, renderWorldMapPromptSection } from '../plugin/src/planner.js';

test('planWorkflow resolves a benchmark task on a target device into the 5-step single-loop spine', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-plan-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  const plan = await planWorkflow(
    {
      sessionId: 'session-benchmark-replay',
      taskDescription:
        'Break down daemon process memory against the baseline spec, profile RSS/PSS smaps on target device dev-01, inspect source code, and optimize',
      knownArtifacts: {
        spec_url: 'https://internal-docs.example.com/sheets/bench-01',
        TargetDevice: 'dev-01 (build-2026.11.30)',
      },
    },
    { wfRoot, tacitRoot },
  );

  assert.equal(plan.matchedSpine.id, 'benchmark-profile-and-optimize');
  assert.deepEqual(
    plan.checkpoints.map((c) => c.opId),
    [
      'spec-read-table',
      'env-verify-or-deploy-build',
      'env-profile-memory',
      'source-lookup-index',
      'doc-publish-report',
    ],
  );
  assert.equal(plan.activeOp.opId, 'spec-read-table');
  assert.ok(plan.matchingTacitPolicies.some((p) => p.id === 'workflow-verify-baseline-build-before-benchmark'));
});

test('planWorkflow synthesizes a custom chain from the World Map when no saved spine matches and splices missing preconditions', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-bfs-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  const plan = await planWorkflow(
    {
      sessionId: 'session-custom',
      taskDescription: 'Map profile report hotspots to source code and publish an engineering report',
      knownArtifacts: { ProfileReport: 'heap=6444KB, shared_props=1939KB' },
      targetArtifacts: ['HotspotSymbolMap', 'ReportDocUrl', 'unknown_gadget'],
    },
    { wfRoot, tacitRoot },
  );

  assert.ok(plan.checkpoints.some((c) => c.opId === 'source-lookup-index'));
  assert.ok(plan.checkpoints.some((c) => c.opId === 'doc-publish-report'));
  assert.deepEqual(plan.unmappedArtifacts, ['unknown_gadget']);
});

test('recordBlackboardProgress advances checkpoints and splices env-verify-or-deploy-build when BuildArtifact is discovered', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-splice-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);

  await planWorkflow(
    {
      sessionId: 'session-splice',
      taskDescription: 'Read spec table and profile memory',
      knownArtifacts: { SpecDocUrl: 'https://internal-docs.example.com/sheets/bench-01', TargetDevice: 'dev-01' },
      targetArtifacts: ['ProfileReport'],
    },
    { wfRoot, tacitRoot },
  );

  const updated = await recordBlackboardProgress(
    {
      sessionId: 'session-splice',
      completedOpId: 'spec-read-table',
      newArtifacts: {
        BenchmarkSpec: 'boot+8m Pss+SwapPss <= 7.1MB',
        BuildArtifact: 'build-2026.11.28',
      },
    },
    { wfRoot, tacitRoot },
  );

  assert.equal(updated.nextActiveOp.opId, 'env-verify-or-deploy-build');
  const promptText = await renderWorldMapPromptSection({ wfRoot });
  assert.match(promptText, /benchmark-profile-and-optimize/);
});
