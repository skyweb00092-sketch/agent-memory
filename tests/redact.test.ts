import { describe, expect, it } from 'vitest';
import { redactText, redactUnknown } from '@/lib/redact';

describe('Server secret redaction & <private> stripping (C06)', () => {
  const secretCases: Array<[string, string, string]> = [
    ['project key', 'sk-proj-AAAAAAAAAAAAAAAAAAAA', '[REDACTED:api_key]'],
    ['ant key', 'sk-ant-BBBBBBBBBBBBBBBBBBBB', '[REDACTED:api_key]'],
    ['live key', 'sk-live-1234567890abcdef', '[REDACTED:api_key]'],
    ['pk key', 'pk_live_1234567890abcdef', '[REDACTED:api_key]'],
    ['google key', 'AIzaSyDummyKeyValue1234567890ab', '[REDACTED:api_key]'],
    ['github classic', 'ghp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', '[REDACTED:github_token]'],
    ['github pat', 'github_pat_11AAAAAA00000000000000', '[REDACTED:github_token]'],
    ['slack bot', 'xoxb-1234567890-abcdef12345', '[REDACTED:slack_token]'],
    ['slack app', 'xapp-1-A12345-67890-abcdef1234', '[REDACTED:slack_token]'],
    ['aws akia', 'AKIAABCDEFGHIJKLMNOP', '[REDACTED:aws_key]'],
    ['aws asia', 'ASIAABCDEFGHIJKLMNOP', '[REDACTED:aws_key]'],
    ['bearer', 'Bearer abcdefghijklmnopqrst', 'Bearer [REDACTED:bearer_token]'],
    ['postgres url', 'postgres://u:pw123456@h/db', 'postgres://[REDACTED:url_credentials]@h/db'],
    ['https url', 'https://alice:topsecret9@git.example.com/repo.git', 'https://[REDACTED:url_credentials]@git.example.com/repo.git'],
    ['env secret', 'DATABASE_URL=supersecretvalue123', 'DATABASE_URL=[REDACTED:env_secret]'],
    ['memory key', 'sm_abcdef1234567890', '[REDACTED:memory_key]'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345', '[REDACTED:jwt]'],
    ['pem private key', '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBg\n-----END PRIVATE KEY-----', '[REDACTED:private_key]'],
  ];

  it.each(secretCases)('redacts %s', (_label, input, expected) => {
    const res = redactText(input);
    expect(res.text).toBe(expected);
    expect(res.totalRedactions).toBeGreaterThanOrEqual(1);
  });

  it('preserves documentation placeholders and non-secret tokens', () => {
    const input = 'disk-space test check with <API_KEY> and ${DB_TOKEN}';
    const res = redactText(input);
    expect(res.text).toBe(input);
    expect(res.totalRedactions).toBe(0);
  });

  it('strips <private> blocks and flags all-private turns cleanly', () => {
    const allPriv = redactText('<private>hidden sk-proj-1234567890abcdef</private>');
    expect(allPriv.allPrivate).toBe(true);
    expect(allPriv.text).toBe('[REDACTED:private]');

    const partial = redactUnknown({ content: 'keep this <private>drop that</private>' });
    expect(partial.allPrivate).toBe(false);
    expect((partial.value as { content: string }).content).toBe('keep this [REDACTED:private]');
  });
});
