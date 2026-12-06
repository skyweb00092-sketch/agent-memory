#!/usr/bin/env node
import fs from 'node:fs';
import { readConfig, readCredentials } from '../config';
import { buildCaptureHeaders } from '../upload';

async function main() {
  let stdinRaw = '';
  try {
    stdinRaw = fs.readFileSync(0, 'utf8');
  } catch {
    stdinRaw = '';
  }

  let input: { workspacePaths?: string[]; project?: string } = {};
  try {
    if (stdinRaw.trim()) input = JSON.parse(stdinRaw) as typeof input;
  } catch {
    input = {};
  }

  const creds = readCredentials();
  const cfg = readConfig();
  const baseUrl = process.env.AMC_BASE_URL || creds?.serverUrl || cfg.serverUrl;
  const token = creds?.token;

  if (!baseUrl || !token) {
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2800);

  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/recall`, {
      method: 'POST',
      headers: buildCaptureHeaders(token),
      body: JSON.stringify({
        mode: 'session_start',
        project: input.project,
        workspacePath: Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return;
    const json = (await res.json()) as { found?: boolean; contextText?: string };
    if (json.found && json.contextText) {
      const capped =
        json.contextText.length > 6000
          ? `${json.contextText.slice(0, 5975)}\n</agent-memory-context>`
          : json.contextText;
      process.stdout.write(capped + '\n');
    }
  } catch {
    // 3 s budget exceeded or offline: inject nothing cleanly
  } finally {
    clearTimeout(timer);
  }
}

main().catch(() => process.exit(0));
