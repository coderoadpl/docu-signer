# Security Policy

## Supported Versions

This repository does not maintain versioned release branches or backport security
fixes to earlier commits. Only the current state of the default release branch
is maintained:

| Version | Supported |
| --- | --- |
| `main` (latest commit and latest `:main` container images) | Yes |
| Older commits, earlier image digests, and development branches (including `staging`) | No |

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues,
pull requests, or discussions.

Report suspected vulnerabilities privately using GitHub Security Advisories:

<https://github.com/coderoadpl/docu-signer/security/advisories/new>

Reports are reviewed on a best-effort basis; no fixed response timeline or
support period is guaranteed.

## What to Include

To help reproduce and assess the issue, please include:

- The affected component, HTTP endpoint, CLI command, or file path.
- The commit SHA or container image digest tested.
- Step-by-step reproduction instructions or a minimal proof of concept.
- Expected security impact and any required preconditions (such as
  authentication, role, or environment configuration).
- Any suggested fix or mitigation, if known.

Please avoid testing against hosted instances you do not own and do not include
real credentials, tokens, or private user documents in your report.
