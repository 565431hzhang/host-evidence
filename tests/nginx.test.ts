import { describe, expect, it } from 'vitest';
import { isAllowedNginxPath, parseNginx } from '../src/server/nginx.js';

describe('nginx static subset', () => {
  it('accepts only safe operator configuration path shapes', () => {
    for (const path of ['/etc/nginx/conf.d/site.conf', '/srv/app/nginx.conf', '/opt/app/site.conf']) expect(isAllowedNginxPath(path)).toBe(true);
    for (const path of ['/etc/passwd', '/etc/nginx/../passwd.conf', '/srv/.ssh/key.conf', '/opt/secrets/a.conf', '/etc/nginx/ssl/private-key.conf', '/etc/nginx//a.conf', '/tmp/a.conf', '/srv/a.conf;id', '/srv/a.conf\n']) expect(isAllowedNginxPath(path)).toBe(false);
  });
  it('extracts routes without headers, auth, certificates, or included files', () => {
    const result = parseNginx(`http { upstream backend { server 127.0.0.1:8080; } server { listen 443 ssl; server_name app.test; ssl_certificate_key /secret/key.pem; auth_basic_user_file /secret/users; proxy_set_header Authorization "Bearer hidden"; location /api/ { proxy_pass http://backend; } include /etc/nginx/secrets.conf; } }`);
    expect(result.directives.map((d) => d.directive)).toEqual(['upstream', 'server', 'listen', 'server_name', 'location', 'proxy_pass']);
    expect(JSON.stringify(result)).not.toMatch(/hidden|key.pem|\/secret\/users|secrets.conf/);
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.unknowns).toContain('Includes were not read or executed.');
  });
  it('redacts credentials/query and does not interpret variables or regex routes', () => {
    const result = parseNginx('server { location / { proxy_pass "https://alice:password@backend/path?secret=value"; } location ~ \\.php$ { proxy_pass http://secret-backend; } location /dynamic { proxy_pass http://$backend; } }');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('alice'); expect(serialized).not.toContain('secret=value');
    expect(serialized).not.toContain('secret-backend'); expect(serialized).not.toContain('http://$backend');
    expect(result.redacted).toBe(true); expect(result.coverage.unknowns.length).toBeGreaterThan(1);
  });
  it('does not mistake quoted punctuation/comments or unsupported blocks for routes', () => {
    const result = parseNginx('server { proxy_set_header X "}; listen 123; # fake"; # listen 999;\n listen 80; if ($x) { proxy_pass http://hidden; } }');
    expect(result.directives).toEqual([{ context: 'server', directive: 'listen', args: ['80'] }]);
  });
  it('bounds nesting, tokens, and file processing while flagging uncertainty', () => {
    expect(parseNginx('http {'.repeat(40)).coverage.unknowns).toContain('Nesting limit reached.');
    expect(parseNginx('x '.repeat(9000)).coverage.unknowns).toContain('Token limit reached.');
    expect(parseNginx('#'.repeat(70000)).coverage.unknowns).toContain('File exceeded the parsing limit.');
    expect(parseNginx('server { listen "80').coverage.unknowns).toContain('Unterminated quoted value.');
  });
});
