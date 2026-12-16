import ts from 'typescript';

export type CspPolicy = ReadonlyMap<string, ReadonlySet<string>>;

const propertyName = (name: ts.PropertyName): string | undefined => {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
};

const directiveName = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

const policyFromEntries = (
  entries: ReadonlyArray<readonly [string, readonly string[]]>,
  label: string,
): CspPolicy => {
  const policy = new Map<string, ReadonlySet<string>>();
  for (const [directive, sources] of entries) {
    const normalizedDirective = directive.toLowerCase();
    if (policy.has(normalizedDirective)) {
      throw new Error(`${label} declares "${normalizedDirective}" more than once`);
    }
    policy.set(normalizedDirective, new Set(sources));
  }
  return policy;
};

export const parseHonoCsp = (source: string, label: string): CspPolicy => {
  const diagnostics = ts.transpileModule(source, { reportDiagnostics: true }).diagnostics ?? [];
  if (diagnostics.some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)) {
    throw new Error(`${label} contains invalid TypeScript syntax`);
  }
  const sourceFile = ts.createSourceFile(label, source, ts.ScriptTarget.Latest, true);
  const candidates: ts.ObjectLiteralExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      propertyName(node.name) === 'contentSecurityPolicy' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      candidates.push(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (candidates.length !== 1) {
    throw new Error(`${label} must declare exactly one literal contentSecurityPolicy object`);
  }

  const entries: Array<readonly [string, readonly string[]]> = [];
  for (const property of candidates[0]?.properties ?? []) {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error(`${label} CSP contains a non-property entry`);
    }
    const name = propertyName(property.name);
    if (name === undefined || !ts.isArrayLiteralExpression(property.initializer)) {
      throw new Error(`${label} CSP directives must be named literal arrays`);
    }
    const sources: string[] = [];
    for (const element of property.initializer.elements) {
      if (!ts.isStringLiteral(element)) {
        throw new Error(`${label} directive "${name}" contains a non-literal source`);
      }
      sources.push(element.text);
    }
    entries.push([directiveName(name), sources]);
  }
  return policyFromEntries(entries, label);
};

const REQUIRED_CSP: Readonly<Record<string, readonly string[]>> = {
  'script-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'connect-src': ["'self'"],
  'img-src': ["'self'", 'data:'],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'frame-ancestors': ["'none'"],
};

export const validateServerCsp = (policy: CspPolicy): string[] => {
  const problems: string[] = [];
  for (const [directive, sources] of Object.entries(REQUIRED_CSP)) {
    const actual = policy.get(directive);
    if (actual === undefined || actual.size !== sources.length || sources.some((source) => !actual.has(source))) {
      problems.push(`[csp] directive "${directive}" must contain exactly: ${sources.join(' ')}.`);
    }
  }
  for (const directive of policy.keys()) {
    if (!Object.hasOwn(REQUIRED_CSP, directive)) {
      problems.push(`[csp] unexpected directive "${directive}" is outside the validated baseline.`);
    }
  }
  return problems;
};
