import { redact } from './redact.js';

export const NGINX_INPUT_LIMIT = 65_536;
export function isAllowedNginxPath(path: string): boolean {
  if (path.length > 1024 || !/^\/(?:etc\/nginx|srv|opt|home|data)\/[A-Za-z0-9_./-]+\.conf$/.test(path)) return false;
  return path.split('/').slice(1).every((part) => part.length > 0 && !part.startsWith('.') &&
    !/(?:^|[._-])(?:secrets?|credentials?|passwd|shadow|private|ssh|certs?|certificates?|keys?)(?:$|[._-])/i.test(part));
}
export interface NginxSubset {
  directives: { context: string; directive: string; args: string[] }[];
  coverage: { complete: false; unknowns: string[] };
  redacted: boolean;
}

/** A bounded static subset, NOT an nginx configuration interpreter or syntax validator. */
export function parseNginx(input: string): NginxSubset {
  const unknowns = new Set<string>(['Static allowlisted-file subset only; effective nginx configuration is unknown.']);
  const directives: NginxSubset['directives'] = [];
  let didRedact = false;
  if (input.length > NGINX_INPUT_LIMIT) unknowns.add('File exceeded the parsing limit.');
  const text = input.slice(0, NGINX_INPUT_LIMIT);
  const tokens: string[] = [];
  let word = '';
  let quote = '';
  let comment = false;
  const push = () => { if (word) { tokens.push(word); word = ''; } };
  for (let i = 0; i < text.length; i++) {
    if (tokens.length >= 8192) { unknowns.add('Token limit reached.'); break; }
    const ch = text[i];
    if (comment) { if (ch === '\n') comment = false; continue; }
    if (ch === '\\') {
      unknowns.add('Escaped values are not interpreted.');
      word += '\\' + (text[++i] ?? '');
      continue;
    }
    if (quote) { if (ch === quote) quote = ''; else word += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') { push(); comment = true; continue; }
    if (/\s/.test(ch)) { push(); continue; }
    if ('{};'.includes(ch)) { push(); tokens.push(ch); continue; }
    word += ch;
  }
  push();
  if (quote) unknowns.add('Unterminated quoted value.');
  const stack: { name: string; active: boolean; label: string }[] = [];
  let statement: string[] = [];
  const add = (directive: string, args: string[]) => {
    const cleaned = args.map((arg) => { const result = redact(arg); didRedact ||= result.redacted; return result.text; });
    directives.push({ context: stack.map((s) => s.label).join(' / ') || 'root', directive, args: cleaned });
  };
  for (const token of tokens) {
    if (directives.length >= 512) { unknowns.add('Directive limit reached.'); break; }
    if (token === '}') {
      if (statement.length || !stack.length) unknowns.add('Unbalanced or incomplete syntax.');
      statement = []; stack.pop(); continue;
    }
    if (token !== '{' && token !== ';') { statement.push(token); continue; }
    const [name = '', ...args] = statement;
    statement = [];
    const parent = stack.at(-1)?.name;
    const safeParent = stack.every((s) => s.active);
    const dynamic = args.some((a) => /[$\\]/.test(a));
    let active = safeParent && !dynamic;
    let label = name;
    if (dynamic) unknowns.add('Variables and escaped values require runtime interpretation.');
    if (name === 'include') unknowns.add('Includes were not read or executed.');
    if (['rewrite', 'return', 'if', 'map', 'try_files'].includes(name)) unknowns.add('Conditional routing, rewrites, and other runtime behavior are unknown.');
    if (token === '{') {
      if (stack.length >= 32) { unknowns.add('Nesting limit reached.'); break; }
      if (name === 'http' && !args.length && !parent) { /* structural context */ }
      else if (name === 'server' && !args.length && (!parent || parent === 'http')) { /* virtual host */ }
      else if (name === 'upstream' && (!parent || parent === 'http') && args.length === 1 && /^[A-Za-z0-9_.-]{1,128}$/.test(args[0])) {
        if (active) add(name, args);
        label = `upstream ${args[0]}`;
      } else if (name === 'location' && (parent === 'server' || parent === 'location')) {
        const path = args.at(-1) ?? '';
        if (args.some((a) => a === '~' || a === '~*') || !/^\/[A-Za-z0-9_./%:@+-]*$/.test(path) || !(args.length === 1 || (args.length === 2 && ['=', '^~'].includes(args[0])))) {
          active = false; unknowns.add('Regex, named, or unsupported locations were omitted.');
        }
        if (active) { add(name, args); label = `location ${args.join(' ')}`; }
      } else { active = false; unknowns.add('Unsupported blocks were omitted.'); }
      stack.push({ name, active, label: active ? label : 'unsupported block' });
      continue;
    }
    if (!active) continue;
    if (name === 'listen' && parent === 'server' && args.length && args.every((a) => /^[A-Za-z0-9_.:[\]*=-]{1,128}$/.test(a))) add(name, args);
    else if (name === 'server_name' && parent === 'server' && args.length && args.every((a) => /^[A-Za-z0-9_.*-]{1,253}$/.test(a))) add(name, args);
    else if (name === 'proxy_pass' && (parent === 'server' || parent === 'location') && args.length === 1 && /^https?:\/\/[^\s]+$/.test(args[0])) add(name, args);
    else if (name === 'server' && parent === 'upstream' && args.length && /^[A-Za-z0-9_.:[\]-]{1,253}$/.test(args[0])) add(name, [args[0]]);
    else if (['listen', 'server_name', 'proxy_pass', 'server'].includes(name)) unknowns.add('Unsupported routing values were omitted.');
    // Deliberately never emit headers, auth directives, keys, certificates, or arbitrary values.
  }
  if (stack.length || statement.length) unknowns.add('Unbalanced or incomplete syntax.');
  return { directives, coverage: { complete: false, unknowns: [...unknowns] }, redacted: didRedact };
}
