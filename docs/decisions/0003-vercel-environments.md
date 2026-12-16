# ADR-0003: Vercel environments — dev, staging, prod + previews on Hobby

> **Retired in Podpisy on 2026-12-16.** Vercel hosting, Vercel Previews,
> `scripts/vercel-ignore-build.mjs`, `vercel.json`, `api/index.ts`, Vercel Blob,
> and the Vercel-managed Neon store are retired and deleted. Production runs on
> self-hosted Kubernetes with S3-compatible object storage and PostgreSQL 17,
> with deployment manifests maintained in the private infrastructure repository
> and `main` gated by `protect-main-history` + `require-gates` (see
> [FOUNDATION.md](../../FOUNDATION.md), [architecture.md](../architecture.md)
> §Deployment, and [deploy-promotion.md](../deploy-promotion.md)). Everything
> below is preserved as historical upstream/pre-migration reference only.

Status: **retired / superseded (2026-12-16)** — originally accepted
(2026-07-14), previously amended (2026-07-24, 2026-07-27, 2026-08-15,
2026-08-16); see [FOUNDATION.md](../../FOUNDATION.md) and
[architecture.md](../architecture.md) §Deployment for the current runtime.

> **Historical superseding notes (2026-07-24 – 2026-08-16, now retired).**
> Before the 2026-12 migration off Vercel, decision point 1's release mapping
> changed upstream (staging on `main`, production on a `production` branch) and
> this fork adapted it onto `main` via `require-gates`, ran Production and
> Preview on one shared Neon database and Blob store, and gated previews through
> the now-deleted `scripts/vercel-ignore-build.mjs`. All of those Vercel
> mechanisms have since been removed; [FOUNDATION.md](../../FOUNDATION.md) and
> [architecture.md](../architecture.md) are authoritative.

## Context

The foundation names Vercel as the default deploy target but never defined the
environment model. We want dev / staging / prod plus per-PR previews, at zero
fixed cost (Vercel Hobby + Neon Free), without fighting the platform.

## Decision

1. **Map onto Vercel's native model instead of inventing one.** Vercel knows
   three env classes (Production / Preview / Development). Production = `main`.
   Staging = a long-lived `staging` branch whose deployments are Previews;
   branch-scoped environment variables remain available on Hobby if staging
   ever needs to diverge, but none are required: previews and staging derive
   their base URL and trusted auth origin from the platform-injected
   `VERCEL_URL`/`VERCEL_BRANCH_URL`, so every non-production deployment is
   fully functional (including sign-in) with zero per-branch configuration.
   Every PR gets a standard Preview. Development is local (`vercel env pull`
   for parity). Production deployments are verified by `post-deploy-smoke`
   via the production alias; previews sit behind Vercel Authentication and
   are not remotely smoked (see FOUNDATION.md).
2. **One shared Neon database and Blob store across deployed environments.**
   Production and Preview receive the same platform-managed `DATABASE_URL` and
   `BLOB_READ_WRITE_TOKEN`; this fork does not configure per-preview Neon
   branches. `DB_DRIVER=neon-http` everywhere on Vercel.
3. **Migration and admin bootstrap at build time.** The Vercel build runs
   `db:migrate`, then the admin-only `db:seed:deploy`, against that shared
   database before building the SPA. The deploy seed creates no demo data and
   is a no-op unless the `SEED_ADMIN1_*` pair is configured and the database has
   zero users. On that same first-run gate,
   it binds `APP_BASE_DOMAIN` as a verified custom domain for the seeded
   `default` tenant. All deployed migrations are forward-only; destructive
   changes ship expand → contract across two deploys.
4. **Entry**: `api/index.ts` exports a node-style handler through
   `@hono/node-server/vercel` (with `NODEJS_HELPERS=0`, see PRs #11/#15);
   `vercel.json` routes `/api/*` to the function and everything else to the
   static SPA build with an SPA fallback. Root directory = `demo`.
5. **Function and database are co-located in Europe**: the function runs in
   `fra1` and the Neon project lives in `aws-eu-central-1` (resource
   `neon-frankfurt`). Cross-continent pairing is a known failure mode — the
   original us-east-1 database forced the function to `iad1` as a stopgap
   (PR #12) until the database was migrated to Frankfurt on 2026-07-17.
   Rule: whoever moves one side moves both.
6. **No custom domain yet** (accepted constraint): web is single-tenant on
   `*.vercel.app`; API/CLI remain fully multi-tenant via `X-Tenant`. Attaching
   a wildcard domain later changes env vars (`APP_BASE_DOMAIN`), not code.
   The `DOMAIN_PROVISIONER` switch is live: `caddy` (US-021) for the Docker
   self-host target and `vercel` (US-020) for this one — the Vercel adapter
   attaches each tenant host to the project over the Domains API. This
   deployment stays on the `noop` default until the owner sets `VERCEL_TOKEN` +
   `VERCEL_PROJECT_ID`, which is also when the adapter first runs live.
7. **Remote runtime gate**: `smoke:remote` reuses the smoke CLI suite against
   a deployment URL (health → sign-in → todos → negative case), replacing the
   boot-a-server phase with the deployed target.

## Consequences

- $0 fixed cost; the whole matrix (3 envs + previews) runs on free tiers.
- Hobby limits accepted: no Custom Environments, single-member team,
  non-commercial use — fine for the foundation demo; upgrading to Pro changes
  configuration, not architecture.
- Build-time migration/bootstrap couples deploy and database setup; the
  idempotent admin-only seed, expand→contract rule, and Neon instant restore are
  the mitigations. Because Preview shares the live store, preview builds do not
  provide database isolation. Revisit if the two-trusted-user scale changes or
  a real product needs decoupled migration gates.
- Web multi-tenancy is unexercised on previews until a wildcard domain
  exists; the CLI/X-Tenant path keeps it covered by `smoke:remote`.
