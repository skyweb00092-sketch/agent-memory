import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AGY_EVENTS = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
] as const;

export const CODEX_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PostToolUse',
  'Stop',
  'SessionEnd',
] as const;

const AMC_MARKER = 'agent-memory-collector';

function getHomeDir(): string {
  return process.env.AGENT_MEMORY_HOME
    ? path.dirname(process.env.AGENT_MEMORY_HOME)
    : process.env.HOME || os.homedir();
}

export function getAgyHooksPath(): string {
  return path.join(getHomeDir(), '.gemini', 'config', 'hooks.json');
}

export function getCodexHooksPath(): string {
  const codexHome = process.env.CODEX_HOME || path.join(getHomeDir(), '.codex');
  return path.join(codexHome, 'hooks.json');
}

export function getClaudeSettingsPath(): string {
  return path.join(getHomeDir(), '.claude', 'settings.json');
}

function readJsonFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function distPath(rel: string): string {
  return path.resolve(__dirname, rel);
}

export function installAllHooks(opts?: { repoRoot?: string }): {
  agyInstalled: number;
  codexInstalled: number;
  claudeInstalled: number;
  gitInstalled: boolean;
} {
  const cliJs = distPath('cli.js');
  const sessionStartJs = distPath(path.join('hooks', 'agy-session-start.js'));
  const promptRecallJs = distPath(path.join('hooks', 'prompt-recall.js'));

  // 1. Antigravity ~/.gemini/config/hooks.json (all 6 events, passing --event explicitly)
  const agyPath = getAgyHooksPath();
  const agyJson = readJsonFile(agyPath);
  const agyHooks = ((agyJson.hooks as Record<string, unknown>) ?? {}) as Record<string, unknown[]>;

  for (const ev of AGY_EVENTS) {
    const existing = Array.isArray(agyHooks[ev]) ? agyHooks[ev] : [];
    const cleaned = existing.filter((entry) => !JSON.stringify(entry).includes(AMC_MARKER));

    if (ev === 'PreToolUse' || ev === 'PostToolUse') {
      cleaned.push({
        matcher: '.*',
        hooks: [
          {
            type: 'command',
            command: `node "${cliJs}" hook --tool antigravity --event ${ev} # ${AMC_MARKER}`,
            timeout: 5,
          },
        ],
      });
    } else if (ev === 'SessionStart') {
      cleaned.push({
        type: 'command',
        command: `node "${sessionStartJs}" # ${AMC_MARKER}`,
        timeout: 3,
      });
      cleaned.push({
        type: 'command',
        command: `node "${cliJs}" hook --tool antigravity --event SessionStart # ${AMC_MARKER}`,
        timeout: 5,
      });
    } else {
      cleaned.push({
        type: 'command',
        command: `node "${cliJs}" hook --tool antigravity --event ${ev} # ${AMC_MARKER}`,
        timeout: 5,
      });
    }
    agyHooks[ev] = cleaned;
  }
  agyJson.hooks = agyHooks;
  writeJsonFile(agyPath, agyJson);

  // 2. Codex ~/.codex/hooks.json
  const codexPath = getCodexHooksPath();
  const codexJson = readJsonFile(codexPath);
  const codexHooks = ((codexJson.hooks as Record<string, unknown>) ?? {}) as Record<string, unknown[]>;
  for (const ev of CODEX_EVENTS) {
    const existing = Array.isArray(codexHooks[ev]) ? codexHooks[ev] : [];
    const cleaned = existing.filter((entry) => !JSON.stringify(entry).includes(AMC_MARKER));
    const spoolOnlyFlag = ev === 'SessionEnd' ? ' --spool-only' : '';
    const hooksArr: Array<{ type: string; command: string; timeout: number }> = [
      {
        type: 'command',
        command: `node "${cliJs}" hook --tool codex --event ${ev}${spoolOnlyFlag} # ${AMC_MARKER}`,
        timeout: ev === 'SessionEnd' ? 1 : 5,
      },
    ];
    if (ev === 'UserPromptSubmit') {
      hooksArr.unshift({
        type: 'command',
        command: `node "${promptRecallJs}" # ${AMC_MARKER}`,
        timeout: 4,
      });
    }
    cleaned.push(
      ev === 'PostToolUse'
        ? { matcher: '.*', hooks: hooksArr }
        : { hooks: hooksArr }
    );
    codexHooks[ev] = cleaned;
  }
  codexJson.hooks = codexHooks;
  writeJsonFile(codexPath, codexJson);

  // 3. Claude Code secondary support (~/.claude/settings.json)
  const claudePath = getClaudeSettingsPath();
  const claudeJson = readJsonFile(claudePath);
  const claudeHooks = ((claudeJson.hooks as Record<string, unknown>) ?? {}) as Record<string, unknown[]>;
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'PreCompact', 'SessionEnd']) {
    const existing = Array.isArray(claudeHooks[ev]) ? claudeHooks[ev] : [];
    const cleaned = existing.filter((entry) => !JSON.stringify(entry).includes(AMC_MARKER));
    cleaned.push({
      matcher: ev === 'PostToolUse' ? '.*' : '',
      hooks: [
        {
          type: 'command',
          command: `node "${cliJs}" hook --tool claude_code --event ${ev} # ${AMC_MARKER}`,
          timeout: ev === 'SessionEnd' ? 1 : 5,
        },
      ],
    });
    claudeHooks[ev] = cleaned;
  }
  claudeJson.hooks = claudeHooks;
  writeJsonFile(claudePath, claudeJson);

  // 4. Optional git post-commit hook in current repo
  let gitInstalled = false;
  if (opts?.repoRoot) {
    const gitHooksDir = path.join(opts.repoRoot, '.git', 'hooks');
    if (fs.existsSync(path.join(opts.repoRoot, '.git'))) {
      fs.mkdirSync(gitHooksDir, { recursive: true });
      const postCommitPath = path.join(gitHooksDir, 'post-commit');
      const line = `node "${cliJs}" hook --tool git --event post-commit # ${AMC_MARKER}\n`;
      const existing = fs.existsSync(postCommitPath)
        ? fs.readFileSync(postCommitPath, 'utf8')
        : '#!/bin/sh\n';
      if (!existing.includes(AMC_MARKER)) {
        fs.writeFileSync(postCommitPath, existing.trimEnd() + '\n' + line, { mode: 0o755 });
      }
      gitInstalled = true;
    }
  }

  return {
    agyInstalled: AGY_EVENTS.length,
    codexInstalled: 4,
    claudeInstalled: 6,
    gitInstalled,
  };
}

export function uninstallAllHooks(opts?: { repoRoot?: string }): void {
  for (const file of [getAgyHooksPath(), getCodexHooksPath(), getClaudeSettingsPath()]) {
    if (!fs.existsSync(file)) continue;
    const json = readJsonFile(file);
    const hooksObj = json.hooks as Record<string, unknown[]> | undefined;
    if (!hooksObj || typeof hooksObj !== 'object') continue;
    for (const [k, arr] of Object.entries(hooksObj)) {
      if (Array.isArray(arr)) {
        hooksObj[k] = arr.filter((e) => !JSON.stringify(e).includes(AMC_MARKER));
      }
    }
    writeJsonFile(file, json);
  }

  if (opts?.repoRoot) {
    const postCommit = path.join(opts.repoRoot, '.git', 'hooks', 'post-commit');
    if (fs.existsSync(postCommit)) {
      const filtered = fs
        .readFileSync(postCommit, 'utf8')
        .split(/\r?\n/)
        .filter((l) => !l.includes(AMC_MARKER))
        .join('\n');
      fs.writeFileSync(postCommit, filtered + '\n', { mode: 0o755 });
    }
  }
}

export function countInstalledHooks(): {
  agyHooks: number;
  codexHooks: number;
} {
  const agyJson = readJsonFile(getAgyHooksPath());
  const agyMap = (agyJson.hooks as Record<string, unknown[]>) ?? {};
  let agyHooks = 0;
  for (const ev of AGY_EVENTS) {
    const arr = agyMap[ev];
    if (Array.isArray(arr) && arr.some((e) => JSON.stringify(e).includes(AMC_MARKER))) {
      agyHooks += 1;
    }
  }

  const codexJson = readJsonFile(getCodexHooksPath());
  const codexMap = (codexJson.hooks as Record<string, unknown[]>) ?? {};
  let codexHooks = 0;
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop']) {
    const arr = codexMap[ev];
    if (Array.isArray(arr) && arr.some((e) => JSON.stringify(e).includes(AMC_MARKER))) {
      codexHooks += 1;
    }
  }

  return { agyHooks, codexHooks };
}
