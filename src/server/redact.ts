const MAX_REDACTION_CHARS = 256 * 1024;
const MASK = '[REDACTED]';

/** Best-effort minimization, not a guarantee that arbitrary logs contain no secrets. */
export function redact(input: string): { text: string; redacted: boolean } {
  let text = input.slice(0, MAX_REDACTION_CHARS);
  text = text
    // OSC (including hyperlinks), CSI, other short ESC sequences, then controls.
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .replace(/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]* )?PRIVATE KEY-----|$)/g, MASK)
    .replace(/((?:["']?)(?:proxy-authorization|authorization|set-cookie|cookie)(?:["']?)\s*[:=]\s*)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\r\n]*)/gi, (_match, prefix: string, value: string) => `${prefix}${value.startsWith('"') ? `"${MASK}"` : value.startsWith("'") ? `'${MASK}'` : MASK}`)
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>;,]+/gi, MASK)
    .replace(/((?:["']?)(?:password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|secret|client[_-]?secret)(?:["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;\r\n}]+)/gi, `$1${MASK}`)
    .replace(/\bhttps?:\/\/[^\s<>"'`\\]+/gi, (url) => {
      const noUserInfo = url.replace(/^(https?:\/\/)[^/?#]*@/i, `$1${MASK}@`);
      return noUserInfo.replace(/[?#].*$/, `?${MASK}`);
    });
  if (input.length > MAX_REDACTION_CHARS) text += '\n[redaction input limit reached]';
  return { text, redacted: text !== input };
}
