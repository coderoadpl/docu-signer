import { describe, expect, it } from 'vitest';

import { parseHonoCsp, validateServerCsp } from './csp-lint.js';

const policySource = `secureHeaders({ contentSecurityPolicy: {
  scriptSrc: ["'self'"],
  styleSrc: ["'self'", "'unsafe-inline'"],
  connectSrc: ["'self'"],
  imgSrc: ["'self'", 'data:'],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  frameAncestors: ["'none'"],
} })`;

const validate = (source: string): string[] => validateServerCsp(parseHonoCsp(source, 'server'));

describe('server CSP baseline', () => {
  it('accepts the complete same-origin security policy', () => {
    expect(validate(policySource)).toEqual([]);
  });

  it('ignores source ordering', () => {
    expect(validate(policySource.replace(`"'self'", "'unsafe-inline'"`, `"'unsafe-inline'", "'self'"`)))
      .toEqual([]);
  });

  it('rejects retired upload origins and every other external connection source', () => {
    for (const origin of ['https://vercel.com', 'https://other.example.test', '*']) {
      expect(validate(policySource.replace(`connectSrc: ["'self'"]`, `connectSrc: ["'self'", '${origin}']`)))
        .toEqual([`[csp] directive "connect-src" must contain exactly: 'self'.`]);
    }
  });

  it('rejects an empty connection policy or one without self', () => {
    expect(validate(policySource.replace(`connectSrc: ["'self'"]`, 'connectSrc: []'))).toHaveLength(1);
    expect(validate(policySource.replace(`connectSrc: ["'self'"]`, `connectSrc: ['https://example.test']`)))
      .toHaveLength(1);
  });

  it('requires every security directive and rejects broader sources', () => {
    const policy = parseHonoCsp(policySource, 'server');
    for (const directive of policy.keys()) {
      const missing = new Map(policy);
      missing.delete(directive);
      expect(validateServerCsp(missing)).toHaveLength(1);
      const broadened = new Map(policy);
      broadened.set(directive, new Set([...(policy.get(directive) ?? []), '*']));
      expect(validateServerCsp(broadened)).toHaveLength(1);
    }
  });

  it('rejects unexpected extra directives outside the baseline', () => {
    const extra = parseHonoCsp(
      policySource.replace(`frameAncestors: ["'none'"],`, `frameAncestors: ["'none'"], defaultSrc: ['*'],`),
      'server',
    );
    expect(validateServerCsp(extra)).toEqual([
      '[csp] unexpected directive "default-src" is outside the validated baseline.',
    ]);
  });

  it('rejects duplicate directives', () => {
    expect(() => parseHonoCsp(`secureHeaders({ contentSecurityPolicy: { imgSrc: [], 'img-src': [] } })`, 'server'))
      .toThrow('server declares "img-src" more than once');
  });

  it('rejects invalid TypeScript syntax', () => {
    expect(() => parseHonoCsp(`${policySource}; const = ;`, 'server')).toThrow('invalid TypeScript syntax');
  });

  it('rejects absent or multiple Hono policies', () => {
    expect(() => parseHonoCsp('secureHeaders({})', 'server')).toThrow(
      'server must declare exactly one literal contentSecurityPolicy object',
    );
    expect(() => parseHonoCsp(`${policySource}; ${policySource}`, 'server')).toThrow(
      'server must declare exactly one literal contentSecurityPolicy object',
    );
  });

  it('rejects non-literal directives and sources', () => {
    expect(() => parseHonoCsp('secureHeaders({ contentSecurityPolicy: { ...sharedPolicy } })', 'server'))
      .toThrow('server CSP contains a non-property entry');
    expect(() => parseHonoCsp('secureHeaders({ contentSecurityPolicy: { imgSrc: sources } })', 'server'))
      .toThrow('server CSP directives must be named literal arrays');
    expect(() => parseHonoCsp(`secureHeaders({ contentSecurityPolicy: { [key]: [] } })`, 'server'))
      .toThrow('server CSP directives must be named literal arrays');
    expect(() => parseHonoCsp(`secureHeaders({ contentSecurityPolicy: { imgSrc: ["'self'", source] } })`, 'server'))
      .toThrow('server directive "imgSrc" contains a non-literal source');
  });
});
