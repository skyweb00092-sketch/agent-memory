import fs from 'node:fs';
import path from 'node:path';

export function loadIgnorePatterns(repoRoot: string): string[] {
  const ignoreFile = path.join(repoRoot, '.agent-memory', 'ignore');
  if (!fs.existsSync(ignoreFile)) return [];
  try {
    return fs
      .readFileSync(ignoreFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  } catch {
    return [];
  }
}

function globToRegExp(glob: string): RegExp {
  const clean = glob.replace(/^\/+/, '').replace(/\/+$/, '');
  const escaped = clean
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`(?:^|/)${escaped}(?:$|/)`, 'i');
}

export function shouldIgnorePath(targetPath: string, patterns: string[]): boolean {
  const norm = targetPath.replace(/\\/g, '/');
  for (const pat of patterns) {
    if (globToRegExp(pat).test(norm)) {
      return true;
    }
  }
  return false;
}
