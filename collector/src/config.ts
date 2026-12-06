import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CollectorConfig {
  serverUrl?: string;
  deviceId?: string;
  deviceName?: string;
  lastEventSentAt?: string;
  watcherPid?: number;
}

export interface CollectorCredentials {
  serverUrl: string;
  token: string;
  tokenLast4: string;
  deviceId?: string;
  deviceName?: string;
  connectionId?: string;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function getAgentMemoryHome(): string {
  return process.env.AGENT_MEMORY_HOME || path.join(os.homedir(), '.agent-memory');
}

export function ensureHomeDirs(): string {
  const home = getAgentMemoryHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'cursors'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'spool'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'locks'), { recursive: true, mode: 0o700 });
  return home;
}

export function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

export function readConfig(): CollectorConfig {
  const cfgPath = path.join(getAgentMemoryHome(), 'config.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as CollectorConfig;
  } catch {
    return {};
  }
}

export function writeConfig(next: CollectorConfig): void {
  ensureHomeDirs();
  const cfgPath = path.join(getAgentMemoryHome(), 'config.json');
  atomicWriteFile(cfgPath, JSON.stringify(next, null, 2) + '\n', 0o600);
}

export function readCredentials(): CollectorCredentials | null {
  const credPath = path.join(getAgentMemoryHome(), 'credentials.json');
  if (!fs.existsSync(credPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(credPath, 'utf8')) as CollectorCredentials;
  } catch {
    return null;
  }
}

export function writeCredentials(creds: CollectorCredentials): void {
  ensureHomeDirs();
  const credPath = path.join(getAgentMemoryHome(), 'credentials.json');
  atomicWriteFile(credPath, JSON.stringify(creds, null, 2) + '\n', 0o600);
}

export function clearCredentials(): void {
  const credPath = path.join(getAgentMemoryHome(), 'credentials.json');
  if (fs.existsSync(credPath)) {
    fs.unlinkSync(credPath);
  }
}

export function logCollectorEvent(message: string): void {
  try {
    const home = ensureHomeDirs();
    const logPath = path.join(home, 'collector.log');
    if (fs.existsSync(logPath) && fs.statSync(logPath).size >= MAX_LOG_BYTES) {
      const backup = `${logPath}.1`;
      if (fs.existsSync(backup)) fs.unlinkSync(backup);
      fs.renameSync(logPath, backup);
    }
    const line = `${new Date().toISOString()} ${message.replace(/[\r\n]+/g, ' ')}\n`;
    fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Logging must never crash collector hooks
  }
}

export function maskToken(tok: string | undefined): string {
  if (!tok) return 'none';
  return `...${tok.slice(-4)}`;
}
