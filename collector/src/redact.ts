export function redactText(input: string): string {
  if (!input) return input;
  let out = input;

  // 1. Multi-line / single-line PEM private keys
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED]'
  );
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, '[REDACTED]');

  // 2. Passwords/credentials inside URLs (e.g. postgresql://user:pass@host or https://user:token@host)
  out = out.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+):([^\s@/]+)@/gi,
    '$1:[REDACTED]@'
  );

  // 3. Authorization headers (Bearer / Basic)
  out = out.replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/-]{8,}=*)/gi, '$1 [REDACTED]');

  // 4. JWTs (header.payload.signature starting with eyJ)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9._-]{4,}\b/g, '[REDACTED]');

  // 5. Prefixed API keys and provider tokens
  const tokenPatterns: RegExp[] = [
    // OpenAI / Anthropic / Stripe / generic sk- or sk_ tokens
    /\bsk-(?:proj-|ant-|live-|test-|svcacct-|admin-)?[A-Za-z0-9_-]{8,}\b/g,
    /\bsk_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
    // Clerk / Stripe publishable & restricted keys
    /\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9$+/=_-]{8,}\b/g,
    // Webhook & provider tokens (Neon, Vercel, Supabase, GitLab, DigitalOcean, HuggingFace, Resend, npm, Firecrawl, Replicate)
    /\bwhsec_[A-Za-z0-9+/=_-]{8,}\b/g,
    /\b(?:napi|vcp|vck|sbp|glpat|dop_v1|hf|re|npm|fc|r8)_[A-Za-z0-9_-]{8,}\b/g,
    // GitHub tokens (classic & fine-grained)
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
    // AWS Access Key IDs
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    // Slack tokens
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    // Google API keys
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    // SendGrid keys
    /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  ];
  for (const re of tokenPatterns) {
    out = out.replace(re, '[REDACTED]');
  }

  // 6. .env-style KEY=value assignments on lines
  out = out.replace(
    /^([ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASS(?:WORD|WD)?|PWD|AUTH|CREDENTIAL|DATABASE_URL(?:_UNPOOLED)?|CONNECTION_STRING|DSN|PRIVATE|CERT|SALT|SIGNING)[A-Z0-9_]*)[ \t]*=[ \t]*(.+)$/gm,
    '$1=[REDACTED]'
  );

  // 7. Inline or JSON sensitive key-value pairs
  out = out.replace(
    /("?(?:api_?key|access_?token|refresh_?token|id_?token|client_?secret|secret_?key|private_?key|password|passwd|auth_?token|database_?url)"?\s*[:=]\s*["']?)([^"'\s,;}\]]{4,})(["']?)/gi,
    '$1[REDACTED]$3'
  );

  return out;
}
