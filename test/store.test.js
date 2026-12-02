import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  seedWorkflowStore,
  loadWorldMap,
  loadAllOps,
  loadAllWorkflows,
  loadBlackboard,
  saveBlackboard,
  saveWorkflowCandidate,
  approveWorkflowCandidate,
  rejectWorkflowCandidate,
  queryMatchingTacitPolicies,
  normalizeArtifactType,
} from '../plugin/src/store.js';

test('seedWorkflowStore populates world-map, 10 main_loop ops, 3 workflows, and 3 tacit anti-route policies', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-store-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');

  const seeded = await seedWorkflowStore(wfRoot, tacitRoot);
  assert.equal(seeded.seededOps, 10);
  assert.equal(seeded.seededWorkflows, 3);
  assert.equal(seeded.seededTacitPolicies, 3);

  const worldMap = await loadWorldMap(wfRoot);
  assert.ok(worldMap.artifact_types.SpecDocUrl);
  assert.ok(worldMap.artifact_types.VerifiedTargetEnv);
  assert.equal(worldMap.anti_routes, undefined);

  const ops = await loadAllOps(wfRoot);
  assert.equal(ops.length, 10);
  for (const op of ops) {
    assert.equal(op.execution, 'main_loop');
    assert.ok(Array.isArray(op.requires));
    assert.ok(Array.isArray(op.produces));
  }

  const workflows = await loadAllWorkflows(wfRoot);
  assert.equal(workflows.length, 3);
  assert.ok(workflows.some((w) => w.id === 'benchmark-profile-and-optimize'));

  const policies = await queryMatchingTacitPolicies(
    { text: 'push lldb-server to inspect daemon heap', artifacts: ['ProfileReport'] },
    tacitRoot,
  );
  assert.ok(policies.some((p) => p.id === 'workflow-no-remote-debugger-before-source-index'));
});

test('normalizeArtifactType resolves aliases, saveBlackboard sanitizes sessionId, and corrupt files are skipped safely', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-bb-'));
  const wfRoot = path.join(tmpDir, 'workflow');
  const tacitRoot = path.join(tmpDir, 'tacit');
  await seedWorkflowStore(wfRoot, tacitRoot);
  const worldMap = await loadWorldMap(wfRoot);

  assert.equal(normalizeArtifactType('spec_url', worldMap), 'SpecDocUrl');
  assert.equal(normalizeArtifactType('verified_device', worldMap), 'VerifiedTargetEnv');
  assert.equal(normalizeArtifactType('memory_profile', worldMap), 'ProfileReport');

  await saveBlackboard('../unsafe/session:1', { goal: 'test', artifacts: {} }, wfRoot);
  const loaded = await loadBlackboard('../unsafe/session:1', wfRoot);
  assert.equal(loaded.goal, 'test');

  await fs.writeFile(path.join(wfRoot, 'ops', 'corrupt.yaml'), ':::invalid: [yaml', 'utf8');
  const opsAfterCorrupt = await loadAllOps(wfRoot);
  assert.equal(opsAfterCorrupt.length, 10);

  const antiRouteReceipt = await saveWorkflowCandidate(
    {
      kind: 'anti_route',
      title: 'Never attach gdbserver to service daemon before reading symbols',
      domain: 'native-debugging',
      summary: 'Check symbols and code index before attaching gdbserver.',
      prohibit: ['gdbserver on service daemon'],
      prefer: ['source-lookup-index'],
      keywords: ['gdbserver', 'daemon'],
    },
    wfRoot,
    tacitRoot,
  );
  assert.equal(antiRouteReceipt.destination, 'tacit');
  assert.ok(antiRouteReceipt.filePath.startsWith(path.join(tacitRoot, 'candidates')));

  const wfCandReceipt = await saveWorkflowCandidate(
    {
      kind: 'workflow_spine',
      id: 'custom-spine',
      title: 'Custom Spine',
      checkpoints: [{ step: 1, op: 'spec-read-table', checkpoint_artifacts: ['BenchmarkSpec'] }],
    },
    wfRoot,
    tacitRoot,
  );
  assert.equal(wfCandReceipt.destination, 'workflow');
  const approved = await approveWorkflowCandidate(wfCandReceipt.id, wfRoot, tacitRoot);
  assert.equal(approved.approved, true);

  const rejectCand = await saveWorkflowCandidate(
    {
      kind: 'basic_op',
      id: 'temp-op',
      title: 'Temp Op',
      requires: ['SpecDocUrl'],
      produces: ['BenchmarkSpec'],
    },
    wfRoot,
    tacitRoot,
  );
  const rejected = await rejectWorkflowCandidate(rejectCand.id, wfRoot);
  assert.equal(rejected.rejected, true);
});
