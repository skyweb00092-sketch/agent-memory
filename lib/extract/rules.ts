import { redactText } from '@/lib/redact';
import type { InsertedSessionEvent } from '@/lib/events/types';

export type MemoryKind =
  | 'decision'
  | 'next_step'
  | 'blocker'
  | 'convention'
  | 'setup'
  | 'preference'
  | 'error_fix'
  | 'fact';

export interface ExtractedCandidate {
  kind: MemoryKind;
  text: string;
  normalizedText: string;
  isStatic: boolean;
  topicKey: string | null;
  resolvesKeywords: string[];
  embedding?: number[];
  embeddingModel?: string;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'at', 'is', 'are',
  'was', 'were', 'be', 'we', 'i', 'you', 'it', 'that', 'this', 'with', 'from', 'by',
  'as', 'not', 'use', 'using', 'used', 'do', 'does', 'will', 'should', 'must', 'always',
  'never', 'prefer', 'decided', 'decision', 'setup', 'convention', 'note', 'todo', 'next',
  'step', 'blocked', 'blocker', 'switch', 'from', 'instead',
]);

export function normalizeMemoryText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_#>-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractKeywords(text: string): string[] {
  const words = normalizeMemoryText(text).match(/[a-z0-9_.-]{2,}/g) ?? [];
  return words.filter((w) => !STOPWORDS.has(w));
}

export function detectTopicKey(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\b(?:orm|drizzle|prisma|typeorm|sequelize)\b/.test(lower)) return 'orm';
  if (/\b(?:database|postgres|postgresql|neon|pgvector)\b/.test(lower)) return 'database';
  if (/\b(?:auth|clerk|oauth|jwt|pkce|token)\b/.test(lower)) return 'auth';
  if (/\b(?:pnpm|npm|yarn|bun)\b/.test(lower)) return 'package_manager';
  if (/\b(?:vitest|jest|playwright|pytest)\b/.test(lower)) return 'test_runner';
  if (/\b(?:vercel|netlify|docker|railway)\b/.test(lower)) return 'deployment';
  if (/\b(?:port|localhost)\s+\d{2,5}\b/.test(lower)) return 'dev_port';
  return null;
}

function cleanLine(line: string): string {
  return redactText(line)
    .text.replace(/^\s*[-*•>\d.)]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function classifyLine(line: string): { kind: MemoryKind; isStatic: boolean } | null {
  const trimmed = line.trim();
  if (trimmed.length < 6) return null;

  if (/^(?:todo|next\s*step|next)\s*[:\-]/i.test(trimmed)) {
    return { kind: 'next_step', isStatic: false };
  }
  if (/^(?:blocked|blocker)\s*[:\-]/i.test(trimmed) || /\bblocked\s+(?:on|by)\b/i.test(trimmed)) {
    return { kind: 'blocker', isStatic: false };
  }
  if (
    /^(?:decided|decision)\s*[:\-]/i.test(trimmed) ||
    /\b(?:we\s+(?:will|decided\s+to|chose\s+to|use)|switch(?:ed|ing)?\s+(?:to|from|orm|db|database|auth|test)|use\s+(?:drizzle-kit|drizzle|prisma|postgres|neon|clerk|vitest|pnpm|bun))\b/i.test(
      trimmed
    )
  ) {
    return { kind: 'decision', isStatic: true };
  }
  if (/^(?:convention|rule|pattern)\s*[:\-]/i.test(trimmed) || /\b(?:always|never)\s+[a-z]/i.test(trimmed)) {
    return { kind: 'convention', isStatic: true };
  }
  if (/^(?:prefer|preference)\s*[:\-]/i.test(trimmed) || /\bwe\s+prefer\b/i.test(trimmed)) {
    return { kind: 'preference', isStatic: true };
  }
  if (
    /^(?:setup|install|env|run)\s*[:\-]/i.test(trimmed) ||
    /\b(?:run|migrate|start|connect)\s+(?:with|using)\b/i.test(trimmed)
  ) {
    return { kind: 'setup', isStatic: true };
  }
  if (/\b(?:ERR_[A-Z0-9_]+|fixed|fix:|resolved|workaround)\b/i.test(trimmed)) {
    return { kind: 'error_fix', isStatic: false };
  }
  return null;
}

export function extractRuleMemoriesFromEvent(ev: InsertedSessionEvent): {
  candidates: ExtractedCandidate[];
  resolutionSignals: string[];
} {
  const payload = ev.payload ?? {};
  const candidates: ExtractedCandidate[] = [];
  const resolutionSignals: string[] = [];

  const embedding = Array.isArray(payload.embedding)
    ? (payload.embedding as number[])
    : undefined;
  const embeddingModel =
    typeof payload.embeddingModel === 'string' ? payload.embeddingModel : undefined;

  if (ev.type === 'prompt' || ev.type === 'assistant_final' || ev.type === 'commit' || ev.type === 'error') {
    const rawText = String(payload.message ?? payload.content ?? '').trim();
    if (!rawText) {
      return { candidates, resolutionSignals };
    }

    if (ev.type === 'commit') {
      const cleaned = cleanLine(rawText);
      if (/\b(?:fix(?:ed|es)?|done|resolved?|completed?|closed?)\b/i.test(cleaned)) {
        resolutionSignals.push(cleaned);
      }
      const cls = classifyLine(cleaned);
      if (cls) {
        candidates.push({
          kind: cls.kind,
          text: cleaned,
          normalizedText: normalizeMemoryText(cleaned),
          isStatic: cls.isStatic,
          topicKey: detectTopicKey(cleaned),
          resolvesKeywords: [],
          embedding,
          embeddingModel,
        });
      } else if (cleaned.length >= 12) {
        candidates.push({
          kind: 'fact',
          text: `Commit: ${cleaned}`,
          normalizedText: normalizeMemoryText(`Commit: ${cleaned}`),
          isStatic: false,
          topicKey: detectTopicKey(cleaned),
          resolvesKeywords: [],
          embedding,
          embeddingModel,
        });
      }
      return { candidates, resolutionSignals };
    }

    if (ev.type === 'error') {
      const cleaned = cleanLine(rawText);
      if (cleaned.length >= 6) {
        candidates.push({
          kind: 'error_fix',
          text: cleaned,
          normalizedText: normalizeMemoryText(cleaned),
          isStatic: false,
          topicKey: detectTopicKey(cleaned),
          resolvesKeywords: [],
          embedding,
          embeddingModel,
        });
      }
      return { candidates, resolutionSignals };
    }

    const lines = rawText.split(/\r?\n|(?<=[.!?;])\s+/).map(cleanLine).filter(Boolean);
    for (const line of lines) {
      const cls = classifyLine(line);
      if (cls) {
        candidates.push({
          kind: cls.kind,
          text: line,
          normalizedText: normalizeMemoryText(line),
          isStatic: cls.isStatic,
          topicKey: detectTopicKey(line),
          resolvesKeywords: [],
          embedding,
          embeddingModel,
        });
      }
      if (/\b(?:fix(?:ed|es)?|done|resolved?|completed?)\b/i.test(line)) {
        resolutionSignals.push(line);
      }
    }

    // Also allow explicit structured memory payloads in fixtures or CLI hooks
    if (
      candidates.length === 0 &&
      typeof payload.memoryKind === 'string' &&
      rawText.length >= 6
    ) {
      const kind = payload.memoryKind as MemoryKind;
      candidates.push({
        kind,
        text: cleanLine(rawText),
        normalizedText: normalizeMemoryText(cleanLine(rawText)),
        isStatic: ['decision', 'convention', 'setup', 'preference'].includes(kind),
        topicKey: detectTopicKey(rawText),
        resolvesKeywords: [],
        embedding,
        embeddingModel,
      });
    }
  }

  if (ev.type === 'command') {
    const cmd = String(payload.command ?? '').trim();
    const exitCode = typeof payload.exitCode === 'number' ? payload.exitCode : 0;
    const content = cleanLine(String(payload.content ?? payload.output ?? ''));
    if (exitCode !== 0 && (cmd || content)) {
      const errText = redactText(
        `Command failed (${cmd || 'command'}): ${content || `exit ${exitCode}`}`
      ).text.slice(0, 400);
      candidates.push({
        kind: 'error_fix',
        text: errText,
        normalizedText: normalizeMemoryText(errText),
        isStatic: false,
        topicKey: detectTopicKey(errText),
        resolvesKeywords: [],
      });
    }
  }

  return { candidates, resolutionSignals };
}
