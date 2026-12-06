export interface RedactResult {
  text: string;
  counts: Record<string, number>;
  totalRedactions: number;
  allPrivate: boolean;
}

const PLACEHOLDER_RE = /^(?:<[^>]+>|\$\{[^}]+\}|\[REDACTED(?::[a-z0-9_]+)?\]|\.\.\.|xxx+|your[-_].+)$/i;

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim().replace(/^['"]|['"]$/g, '');
  return PLACEHOLDER_RE.test(trimmed);
}

const TOKEN_PATTERNS: Array<{ type: string; regex: RegExp; format?: (...args: string[]) => string }> = [
  {
    type: 'private_key',
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    type: 'url_credentials',
    regex: /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\s/@:]+:[^\s/@]+)@/gi,
    format: (_full, proto) => `${proto}[REDACTED:url_credentials]@`,
  },
  {
    type: 'bearer_token',
    regex: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})\b/gi,
    format: (full, prefix, tok) =>
      isPlaceholder(tok) ? full : `${prefix}[REDACTED:bearer_token]`,
  },
  {
    type: 'env_secret',
    regex: /\b([A-Z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|PRIVATE_KEY|DSN|DATABASE_URL|CONNECTION_STRING)[A-Z0-9_]*)(=|\s*:\s*)(['"]?)([^\s'"\n]{8,})\3/gi,
    format: (full, key, sep, quote, val) =>
      isPlaceholder(val) ? full : `${key}${sep}${quote}[REDACTED:env_secret]${quote}`,
  },
  {
    type: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
  },
  {
    type: 'github_token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
  },
  {
    type: 'slack_token',
    regex: /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,})\b/g,
  },
  {
    type: 'aws_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    type: 'memory_key',
    regex: /\bsm_[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    type: 'api_key',
    regex: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|pk_(?:live|test)_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g,
  },
];

export function redactText(input: string): RedactResult {
  if (!input) {
    return { text: '', counts: {}, totalRedactions: 0, allPrivate: false };
  }

  const counts: Record<string, number> = {};
  const bump = (type: string) => {
    counts[type] = (counts[type] ?? 0) + 1;
  };

  let out = input;

  // Strip <private>...</private> blocks first and track whether turn was entirely private
  out = out.replace(/<private>[\s\S]*?<\/private>/gi, () => {
    bump('private');
    return '[REDACTED:private]';
  });

  const strippedAfterPrivate = out
    .replace(/\[REDACTED:private\]/g, '')
    .replace(/[\s\p{P}]+/gu, '')
    .trim();
  const allPrivate = Boolean(counts.private) && strippedAfterPrivate.length === 0;

  for (const rule of TOKEN_PATTERNS) {
    out = out.replace(rule.regex, (...args: unknown[]) => {
      const full = String(args[0]);
      const captures = args.slice(1, -2).map((a) => (a === undefined ? '' : String(a)));
      if (rule.format) {
        const replaced = rule.format(full, ...captures);
        if (replaced !== full) bump(rule.type);
        return replaced;
      }
      if (isPlaceholder(full)) return full;
      bump(rule.type);
      return `[REDACTED:${rule.type}]`;
    });
  }

  const totalRedactions = Object.values(counts).reduce((acc, n) => acc + n, 0);
  return { text: out, counts, totalRedactions, allPrivate };
}

export function redactUnknown(
  value: unknown,
  countsAcc: Record<string, number> = {}
): { value: unknown; allPrivate: boolean } {
  if (typeof value === 'string') {
    const res = redactText(value);
    for (const [k, v] of Object.entries(res.counts)) {
      countsAcc[k] = (countsAcc[k] ?? 0) + v;
    }
    return { value: res.text, allPrivate: res.allPrivate };
  }
  if (Array.isArray(value)) {
    let anyNonPrivate = false;
    const mapped = value.map((item) => {
      const r = redactUnknown(item, countsAcc);
      if (!r.allPrivate && item !== '' && item !== null && item !== undefined) {
        anyNonPrivate = true;
      }
      return r.value;
    });
    return { value: mapped, allPrivate: value.length > 0 && !anyNonPrivate };
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let sawPrivateString = false;
    let sawContentString = false;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = redactUnknown(v, countsAcc);
      out[k] = r.value;
      if (k === 'content' || k === 'text' || k === 'prompt' || k === 'message') {
        if (r.allPrivate) sawPrivateString = true;
        else if (typeof v === 'string' && v.trim().length > 0) sawContentString = true;
      }
    }
    return { value: out, allPrivate: sawPrivateString && !sawContentString };
  }
  return { value, allPrivate: false };
}
