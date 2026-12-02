import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_SEED_DIR = path.resolve(__dirname, '../../seed');

function collectResolveBases() {
  const bases = new Set([import.meta.url]);
  const stack = new Error().stack || '';
  for (const m of stack.matchAll(/file:\/\/\/[^\s):]+/g)) {
    bases.add(m[0]);
  }
  const argv1 = process.argv[1];
  if (argv1) {
    try {
      bases.add(pathToFileURL(fs.realpathSync(argv1)).href);
    } catch {
      try {
        bases.add(pathToFileURL(path.resolve(argv1)).href);
      } catch {
        // ignore
      }
    }
  }
  if (process.env.DSH_INSTALL_DIR) {
    bases.add(pathToFileURL(path.join(process.env.DSH_INSTALL_DIR, 'package.json')).href);
  }
  const dshProfileDir = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh');
  const profilesDir = path.join(dshProfileDir, 'profiles');
  try {
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        bases.add(pathToFileURL(path.join(profilesDir, entry.name, 'package.json')).href);
      }
    }
  } catch {
    // ignore
  }
  const globalPrefixes = [
    path.resolve(process.execPath, '..', '..', 'lib', 'node_modules'),
    '/home/linuxbrew/.linuxbrew/lib/node_modules',
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ];
  for (const nm of globalPrefixes) {
    const dshPkg = path.join(nm, '@deepseek-ai', 'dsh', 'package.json');
    if (fs.existsSync(dshPkg)) {
      bases.add(pathToFileURL(dshPkg).href);
    }
  }
  return [...bases];
}

export async function resolveDshModule(pkgName) {
  let lastErr;
  for (const base of collectResolveBases()) {
    try {
      const req = createRequire(base);
      const resolved = req.resolve(pkgName);
      return await import(pathToFileURL(resolved).href);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Cannot resolve host module: ${pkgName}`);
}

const yamlMod = await resolveDshModule('js-yaml');
const yaml = yamlMod.default || yamlMod;

export const DEFAULT_WORKFLOW_ROOT =
  process.env.DSH_WORKFLOW_DIR || path.join(os.homedir(), '.dsh', 'workflow');
export const DEFAULT_TACIT_ROOT =
  process.env.DSH_TACIT_DIR || path.join(os.homedir(), '.dsh', 'tacit');

export function getWorkflowPaths(customRoot = DEFAULT_WORKFLOW_ROOT, customTacitRoot = DEFAULT_TACIT_ROOT) {
  const root = customRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = customTacitRoot || DEFAULT_TACIT_ROOT;
  return {
    root,
    worldMapFile: path.join(root, 'world-map.yaml'),
    opsDir: path.join(root, 'ops'),
    workflowsDir: path.join(root, 'workflows'),
    candidatesDir: path.join(root, 'candidates'),
    blackboardsDir: path.join(root, 'blackboards'),
    tacitRoot,
    tacitPoliciesDir: path.join(tacitRoot, 'policies'),
    tacitCandidatesDir: path.join(tacitRoot, 'candidates'),
  };
}

export async function ensureWorkflowDirs(customRoot = DEFAULT_WORKFLOW_ROOT, customTacitRoot = DEFAULT_TACIT_ROOT) {
  const p = getWorkflowPaths(customRoot, customTacitRoot);
  await Promise.all([
    fsp.mkdir(p.root, { recursive: true }),
    fsp.mkdir(p.opsDir, { recursive: true }),
    fsp.mkdir(p.workflowsDir, { recursive: true }),
    fsp.mkdir(p.candidatesDir, { recursive: true }),
    fsp.mkdir(p.blackboardsDir, { recursive: true }),
    fsp.mkdir(p.tacitPoliciesDir, { recursive: true }),
    fsp.mkdir(p.tacitCandidatesDir, { recursive: true }),
  ]);
  return p;
}

async function copyYamlDirIfMissing(srcDir, destDir) {
  let count = 0;
  let entries = [];
  try {
    entries = await fsp.readdir(srcDir);
  } catch {
    return 0;
  }
  for (const file of entries.filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))) {
    const srcPath = path.join(srcDir, file);
    const destPath = path.join(destDir, file);
    try {
      await fsp.access(destPath);
    } catch {
      await fsp.copyFile(srcPath, destPath);
    }
    count += 1;
  }
  return count;
}

export async function seedWorkflowStore(customRoot = DEFAULT_WORKFLOW_ROOT, customTacitRoot = DEFAULT_TACIT_ROOT) {
  const p = await ensureWorkflowDirs(customRoot, customTacitRoot);

  const srcWorldMap = path.join(REPO_SEED_DIR, 'world-map.yaml');
  try {
    await fsp.access(p.worldMapFile);
  } catch {
    try {
      await fsp.copyFile(srcWorldMap, p.worldMapFile);
    } catch {
      // ignore if seed world-map missing
    }
  }

  const seededOps = await copyYamlDirIfMissing(path.join(REPO_SEED_DIR, 'ops'), p.opsDir);
  const seededWorkflows = await copyYamlDirIfMissing(path.join(REPO_SEED_DIR, 'workflows'), p.workflowsDir);
  const seededTacitPolicies = await copyYamlDirIfMissing(
    path.join(REPO_SEED_DIR, 'tacit-anti-routes'),
    p.tacitPoliciesDir,
  );

  return { seededOps, seededWorkflows, seededTacitPolicies };
}

export async function loadWorldMap(customRoot = DEFAULT_WORKFLOW_ROOT) {
  const { worldMapFile } = getWorkflowPaths(customRoot);
  try {
    const raw = await fsp.readFile(worldMapFile, 'utf8');
    const parsed = yaml.load(raw);
    if (parsed && typeof parsed === 'object' && parsed.artifact_types) {
      return parsed;
    }
  } catch {
    // fallback below
  }
  try {
    const fallbackRaw = await fsp.readFile(path.join(REPO_SEED_DIR, 'world-map.yaml'), 'utf8');
    return yaml.load(fallbackRaw);
  } catch {
    return { version: 1, artifact_types: {} };
  }
}

async function loadYamlFolder(dirPath) {
  try {
    const files = await fsp.readdir(dirPath);
    const items = [];
    for (const file of files.filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).sort()) {
      const fullPath = path.join(dirPath, file);
      try {
        const content = await fsp.readFile(fullPath, 'utf8');
        const parsed = yaml.load(content);
        if (parsed && typeof parsed === 'object') {
          items.push({ ...parsed, _file: fullPath });
        }
      } catch {
        // skip malformed YAML
      }
    }
    return items;
  } catch {
    return [];
  }
}

export async function loadAllOps(customRoot = DEFAULT_WORKFLOW_ROOT) {
  const { opsDir } = getWorkflowPaths(customRoot);
  return loadYamlFolder(opsDir);
}

export async function loadAllWorkflows(customRoot = DEFAULT_WORKFLOW_ROOT) {
  const { workflowsDir } = getWorkflowPaths(customRoot);
  return loadYamlFolder(workflowsDir);
}

export async function loadAllWorkflowCandidates(customRoot = DEFAULT_WORKFLOW_ROOT) {
  const { candidatesDir } = getWorkflowPaths(customRoot);
  return loadYamlFolder(candidatesDir);
}

export function sanitizeSessionId(sessionId) {
  return String(sessionId || 'default-session').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export async function loadBlackboard(sessionId, customRoot = DEFAULT_WORKFLOW_ROOT) {
  const { blackboardsDir } = getWorkflowPaths(customRoot);
  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(blackboardsDir, `${safeId}.json`);
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function saveBlackboard(sessionId, blackboard, customRoot = DEFAULT_WORKFLOW_ROOT) {
  const { blackboardsDir } = await ensureWorkflowDirs(customRoot);
  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(blackboardsDir, `${safeId}.json`);
  const payload = {
    ...blackboard,
    sessionId: safeId,
    updatedAt: new Date().toISOString(),
  };
  await fsp.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

export function normalizeArtifactType(rawName, worldMap = null) {
  const cleaned = String(rawName || '').trim();
  if (!cleaned) return '';
  const types = worldMap?.artifact_types || {};
  // Exact match
  if (types[cleaned]) return cleaned;

  const lower = cleaned.toLowerCase().replace(/[\s-]+/g, '_');
  for (const [canonical, meta] of Object.entries(types)) {
    if (canonical.toLowerCase() === cleaned.toLowerCase()) {
      return canonical;
    }
    const camelToSnake = canonical
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase();
    if (camelToSnake === lower) {
      return canonical;
    }
    const aliases = Array.isArray(meta?.aliases) ? meta.aliases : [];
    if (aliases.some((a) => String(a).toLowerCase() === lower)) {
      return canonical;
    }
  }
  return cleaned;
}

function slugifyId(str) {
  return String(str || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'item';
}

export async function saveWorkflowCandidate(
  candidate,
  customRoot = DEFAULT_WORKFLOW_ROOT,
  customTacitRoot = DEFAULT_TACIT_ROOT,
) {
  const p = await ensureWorkflowDirs(customRoot, customTacitRoot);
  const kind = candidate.kind || 'workflow_spine';

  if (kind === 'anti_route' || kind === 'tacit_guard' || kind === 'decision_policy') {
    const id = candidate.id || `cand-wf-${slugifyId(candidate.title || Date.now())}`;
    const tacitItem = {
      id,
      kind: 'decision_policy',
      title: candidate.title || id,
      layer: candidate.layer || 2,
      category: candidate.category || 'heuristic',
      domain: candidate.domain || 'agent-workflow',
      strength: candidate.strength || 'strong',
      confidence: 0.85,
      status: 'candidate',
      intent: candidate.summary || candidate.guidance?.summary || candidate.title || '',
      behavioral_effect: {
        action: candidate.summary || candidate.guidance?.summary || candidate.title || '',
        prohibit: candidate.prohibit || candidate.guidance?.prohibit || [],
        prefer: candidate.prefer || candidate.guidance?.prefer || [],
      },
      scope: candidate.scope || {
        level: 'global',
        projects: ['*'],
        branches: ['*'],
        subsystems: ['*'],
      },
      triggers: {
        keywords: candidate.keywords || candidate.triggers?.keywords || [],
        tools: candidate.tools || candidate.triggers?.tools || ['bash'],
        skills: candidate.skills || candidate.triggers?.skills || [],
        path_globs: [],
      },
      guidance: {
        summary: candidate.summary || candidate.guidance?.summary || candidate.title || '',
        prefer: candidate.prefer || candidate.guidance?.prefer || [],
        prohibit: candidate.prohibit || candidate.guidance?.prohibit || [],
      },
      rationale: candidate.rationale || candidate.summary || '',
      provenance: {
        source_type: candidate.source_type || 'workflow_referee',
        created_by: 'agent-workflow',
        created_at: new Date().toISOString().slice(0, 10),
        confidence: 0.85,
      },
    };
    const filePath = path.join(p.tacitCandidatesDir, `${id}.yaml`);
    await fsp.writeFile(filePath, yaml.dump(tacitItem, { lineWidth: 100, noRefs: true }), 'utf8');
    return { destination: 'tacit', id, filePath, item: tacitItem };
  }

  const id = candidate.id || `wf-cand-${slugifyId(candidate.title || Date.now())}`;
  const wfItem = {
    ...candidate,
    id,
    kind,
    status: 'candidate',
    created_at: new Date().toISOString().slice(0, 10),
  };
  const filePath = path.join(p.candidatesDir, `${id}.yaml`);
  await fsp.writeFile(filePath, yaml.dump(wfItem, { lineWidth: 100, noRefs: true }), 'utf8');
  return { destination: 'workflow', id, filePath, item: wfItem };
}

export async function approveWorkflowCandidate(
  id,
  customRoot = DEFAULT_WORKFLOW_ROOT,
  customTacitRoot = DEFAULT_TACIT_ROOT,
) {
  const p = await ensureWorkflowDirs(customRoot, customTacitRoot);
  const srcPath = path.join(p.candidatesDir, `${id}.yaml`);
  const raw = await fsp.readFile(srcPath, 'utf8');
  const item = yaml.load(raw);
  const kind = item.kind || 'workflow_spine';

  let targetPath;
  if (kind === 'basic_op') {
    const cleanOp = { ...item, status: 'approved' };
    delete cleanOp.kind;
    targetPath = path.join(p.opsDir, `${item.id}.yaml`);
    await fsp.writeFile(targetPath, yaml.dump(cleanOp, { lineWidth: 100, noRefs: true }), 'utf8');
  } else {
    const cleanWf = { ...item, status: 'approved' };
    delete cleanWf.kind;
    targetPath = path.join(p.workflowsDir, `${item.id}.yaml`);
    await fsp.writeFile(targetPath, yaml.dump(cleanWf, { lineWidth: 100, noRefs: true }), 'utf8');
  }
  await fsp.unlink(srcPath);
  return { approved: true, kind, targetPath };
}

export async function rejectWorkflowCandidate(id, customRoot = DEFAULT_WORKFLOW_ROOT) {
  const p = getWorkflowPaths(customRoot);
  const srcPath = path.join(p.candidatesDir, `${id}.yaml`);
  await fsp.unlink(srcPath);
  return { rejected: true, id };
}

export async function queryMatchingTacitPolicies(
  signals = {},
  customTacitRoot = DEFAULT_TACIT_ROOT,
) {
  const { tacitPoliciesDir } = getWorkflowPaths(DEFAULT_WORKFLOW_ROOT, customTacitRoot);
  const policies = await loadYamlFolder(tacitPoliciesDir);
  const textLower = String(signals.text || '').toLowerCase();
  const toolSet = new Set((signals.tools || []).map((t) => String(t).toLowerCase()));
  const skillSet = new Set((signals.skills || []).map((s) => String(s).toLowerCase()));

  const matched = [];
  for (const policy of policies) {
    if (policy.status && policy.status !== 'approved' && policy.status !== 'active') continue;
    let score = 0;
    const kwList = policy.triggers?.keywords || [];
    for (const kw of kwList) {
      if (kw && textLower.includes(String(kw).toLowerCase())) {
        score += 3;
      }
    }
    const trigTools = policy.triggers?.tools || [];
    for (const t of trigTools) {
      if (toolSet.has(String(t).toLowerCase())) {
        score += 2;
      }
    }
    const trigSkills = policy.triggers?.skills || [];
    for (const s of trigSkills) {
      if (skillSet.has(String(s).toLowerCase())) {
        score += 2;
      }
    }
    if (score >= 3) {
      matched.push({ ...policy, _matchScore: score });
    }
  }
  matched.sort((a, b) => b._matchScore - a._matchScore);
  return matched;
}
