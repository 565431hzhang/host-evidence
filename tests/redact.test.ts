import { describe, expect, it } from 'vitest';
import { redact } from '../src/server/redact.js';

describe('best-effort redaction', () => {
  it('redacts bearer tokens and common quoted/unquoted assignments', () => {
    const result = redact('Bearer abc.DEF-123 password=hunter2 token: abc api-key="long secret" {"client_secret":"hidden"} PASSWORD=lastsecret');
    for (const secret of ['abc.DEF-123', 'hunter2', 'long secret', 'hidden', 'lastsecret']) expect(result.text).not.toContain(secret);
    expect(result.redacted).toBe(true);
  });
  it.each([
    'Authorization: Basic dXNlcjpwYXNz',
    'Proxy-Authorization: Basic dXNlcjpwYXNz',
    'Cookie: theme=dark; sessionid=secret123',
    'Set-Cookie: sessionid=secret123; HttpOnly; Secure',
    '{"Authorization":"Basic dXNlcjpwYXNz","Cookie":"theme=dark; sessionid=secret123"}',
    "{'Cookie': 'theme=dark; sessionid=secret123'}",
  ])('removes complete sensitive header values: %s', input => {
    const output = redact(input).text;
    expect(output).not.toContain('dXNlcjpwYXNz');
    expect(output).not.toContain('secret123');
    expect(output).not.toContain('theme=dark');
  });
  it('preserves JSON syntax for quoted sensitive headers', () => {
    expect(JSON.parse(redact('{"Authorization":"Basic secret","status":200}').text)).toEqual({ Authorization: '[REDACTED]', status: 200 });
  });
  it('removes URL credentials, query values, and fragments', () => {
    const result = redact('https://alice:secret@example.test/path?token=verysecret#fragment http://x.test/?signed=value');
    for (const secret of ['alice', 'secret@', 'verysecret', 'fragment', 'signed=value']) expect(result.text).not.toContain(secret);
    expect(result.text).toContain('example.test/path');
  });
  it('removes complete and incomplete private key blocks', () => {
    expect(redact('before\n-----BEGIN RSA PRIVATE KEY-----\nSENSITIVE\n-----END RSA PRIVATE KEY-----\nafter').text).toBe('before\n[REDACTED]\nafter');
    expect(redact('-----BEGIN OPENSSH PRIVATE KEY-----\nSENSITIVE').text).toBe('[REDACTED]');
  });
  it('strips terminal escapes before detecting secrets', () => {
    expect(redact('\x1b[31mpassword=secret\x1b[0m\x1b]8;;https://evil.test\x07link\x1b]8;;\x07').text).not.toContain('secret');
    expect(redact('\x1b[31mnormal\x1b[0m').text).toBe('normal');
  });
  it('bounds processing and leaves ordinary text untouched', () => {
    expect(redact('service running\n')).toEqual({ text: 'service running\n', redacted: false });
    const result = redact('x'.repeat(300_000));
    expect(result.text.length).toBeLessThan(263_000); expect(result.redacted).toBe(true);
  });
});
