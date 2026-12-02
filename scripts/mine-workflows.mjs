import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { seedWorkflowStore } from '../plugin/src/store.js';

const execFileAsync = promisify(execFile);

export async function mineDiagSessions(diagJsonPath) {
  let raw = '[]';
  try {
    raw = await fsp.readFile(diagJsonPath, 'utf8');
  } catch {
    return { skillChains: [] };
  }
  const parsed = JSON.parse(raw);
  const sessions = Array.isArray(parsed) ? parsed : parsed.sessions || [];
  const chainCounts = new Map();

  for (const s of sessions) {
    const rawSkills = [...(s.skills || s.skillsLoaded || [])];
    for (const ut of s.userTexts || []) {
      for (const m of String(ut).matchAll(/(?:^|\s)\/([a-z0-9][a-z0-9-]{2,50})\b/g)) {
        rawSkills.push(m[1]);
      }
    }
    const dedup = [];
    for (const sk of rawSkills) {
      const clean = String(sk).replace(/^\//, '');
      if (clean && dedup[dedup.length - 1] !== clean) {
        dedup.push(clean);
      }
    }
    if (dedup.length >= 2) {
      const key = dedup.join(' -> ');
      const existing = chainCounts.get(key) || { chain: dedup, count: 0, sessions: [] };
      existing.count += 1;
      existing.sessions.push(s.id || s.sessionId || s.file || 'unknown');
      chainCounts.set(key, existing);
    }
  }

  const skillChains = [...chainCounts.values()].sort((a, b) => b.count - a.count);
  return { skillChains };
}

export async function mineSessionJsonlZstd(zstdFilePath) {
  const sessionId = path.basename(path.dirname(zstdFilePath));
  let stdout = '';
  try {
    const res = await execFileAsync('zstd', ['-dc', zstdFilePath], {
      maxBuffer: 64 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch {
    return { sessionId, totalSteps: 0, skillsLoaded: [], detourClusters: [] };
  }

  const lines = stdout.split('\n').filter(Boolean);
  let totalSteps = 0;
  const skillsLoaded = [];
  const bashCommands = [];

  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }

    const text = JSON.stringify(row);
    // Count step/start or assistant/message events
    if (
      row.type === 'step/start' ||
      row.type === 'assistant/message' ||
      row.type === 'assistant' ||
      row.role === 'assistant'
    ) {
      if (row.type === 'step/start' || row.type === 'assistant') {
        totalSteps += 1;
      } else if (row.type === 'assistant/message' && totalSteps === 0) {
        totalSteps += 1;
      }
    }

    if (row.type === 'tool/call' && row.data) {
      const toolName = row.data.name;
      let argsObj = row.data.arguments;
      if (typeof argsObj === 'string') {
        try {
          argsObj = JSON.parse(argsObj);
        } catch {
          argsObj = {};
        }
      }
      if (toolName === 'skill' && argsObj?.name && !skillsLoaded.includes(argsObj.name)) {
        skillsLoaded.push(argsObj.name);
      }
      if (toolName === 'bash' && typeof argsObj?.command === 'string') {
        bashCommands.push(argsObj.command);
      }
    }
  }

  const detourClusters = [];
  const debuggerCmds = bashCommands.filter((c) =>
    /(lldb-server|gdbserver|llvm-objdump|readelf\s+-[a-z]*s|heap.*dump)/i.test(c),
  );
  if (debuggerCmds.length >= 3) {
    detourClusters.push({
      kind: 'on-device-debugger-detour',
      stepCount: debuggerCmds.length,
      sampleCommands: debuggerCmds.slice(0, 5),
      suggestedAntiRoute:
        'Check indexed source code or symbols before pushing lldb-server/gdbserver onto the target device.',
    });
  }

  const cliAuthCmds = bashCommands.filter((c) =>
    /(cli\.js[\s\S]*auth|auth\.json|EROFS|auth\s+status|auth\s+login)/i.test(c),
  );
  if (cliAuthCmds.length >= 3) {
    detourClusters.push({
      kind: 'cli-auth-workaround-detour',
      stepCount: cliAuthCmds.length,
      sampleCommands: cliAuthCmds.slice(0, 5),
      suggestedAntiRoute:
        'Load the dedicated authenticated CLI skill directly instead of reverse-engineering local CLI auth files in bash.',
    });
  }

  return {
    sessionId,
    totalSteps,
    skillsLoaded,
    detourClusters,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const seedReceipt = await seedWorkflowStore();
  const diagPath = process.argv[2] || '';
  const tracePath = process.argv[3] || '';

  const [diag, trace] = await Promise.all([
    diagPath ? mineDiagSessions(diagPath) : Promise.resolve({ skillChains: [] }),
    tracePath
      ? mineSessionJsonlZstd(tracePath)
      : Promise.resolve({ sessionId: null, totalSteps: 0, skillsLoaded: [], detourClusters: [] }),
  ]);

  console.log(
    JSON.stringify(
      {
        seeded: seedReceipt,
        minedChainsCount: diag.skillChains.length,
        topChains: diag.skillChains.slice(0, 5),
        traceSummary: {
          sessionId: trace.sessionId,
          totalSteps: trace.totalSteps,
          skillsLoaded: trace.skillsLoaded,
          detourClusters: trace.detourClusters,
        },
      },
      null,
      2,
    ),
  );
}
