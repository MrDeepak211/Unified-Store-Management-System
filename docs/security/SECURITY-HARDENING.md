# USMS security hardening plan

**Scope:** API, dashboard, POS, storefront, super-admin, database, CI/CD and deployment configuration.

This checklist is an engineering work plan, not a security certification. A control is complete only when its implementation and a positive/negative test or deployment evidence are recorded.

## Automated checks added in this branch

- [x] Weekly Dependabot updates for npm workspace dependencies and GitHub Actions.
- [x] Gitleaks scan on pushes and pull requests to main/staging, plus weekly and manual runs. Full Git history is checked out.
- [x] pnpm audit against the committed lockfile; high and critical findings block the job, with package/severity/range details published in the workflow summary.
- [x] Upgrade Drizzle ORM to 0.45.4 and enforce esbuild 0.25.12 workspace-wide; the committed lockfile resolves to these patched versions.
- [x] Security checks run with read-only repository permissions and do not modify pull-request branches.
- [ ] Enable GitHub Dependency Graph in repository Settings > Security & analysis before adding Dependency Review. The current repository setting does not support that action, so the workflow does not invoke it yet.
- [x] Security workflow verified: full-history Gitleaks, patched dependency audit, workspace typecheck and workspace production build passed on the security branch. Lockfile refresh committed with Drizzle ORM 0.45.4 and esbuild 0.25.12.
- [ ] Confirm the full USMS integration CI passes against the refreshed lockfile.

## Application security verification

- [ ] Inventory every API route and classify public, authenticated, tenant-scoped, branch-scoped and privileged routes.
- [ ] Verify authentication and authorization server-side on every protected route; deny by default.
- [ ] Verify owner/admin/manager/cashier/viewer and super-admin access boundaries with positive and negative tests.
- [ ] Verify tenant and branch IDs are derived/validated against authenticated membership; never trust client-supplied role or tenant claims.
- [ ] Add abuse protection for login, invite, password recovery, checkout, public tracking and expensive endpoints. Use a shared/distributed limiter for multi-instance production; process-local counters are not a production control.
- [ ] Validate all request bodies, query strings, path parameters and headers with explicit schemas and sensible size limits.
- [ ] Review HTML rendering, React raw HTML usage, URLs, CSV exports and spreadsheet formula injection for XSS/injection.
- [ ] Verify security headers, strict CORS origins, HTTPS, cookie flags, CSRF posture and trusted proxy configuration in deployed environments.
- [ ] Verify production logs and errors never disclose stack traces, tokens, credentials, SQL parameters or personal data.
- [ ] Verify production debug/development modes are disabled.

## Secrets and supply chain

- [ ] Keep all credentials server-side; only explicitly public client configuration may use browser-exposed environment prefixes.
- [ ] Check current files, build artifacts, Git history, CI logs and deployment settings for accidental secrets.
- [ ] Rotate any credential found in Git history or logs; deleting the visible copy is insufficient.
- [ ] Review Dependabot and audit findings; update vulnerable packages and rerun the complete CI suite.
- [ ] Review package usage before removing dependencies; do not remove packages solely because a static search missed dynamic/plugin usage.
- [ ] Pin third-party GitHub Actions to verified full commit SHAs as a separate supply-chain hardening task.

## Database and tenant isolation

- [ ] Use separate migration-owner and application runtime database credentials.
- [ ] Runtime role must not own tenant tables, be superuser, or have BYPASSRLS.
- [ ] Verify RLS enabled and forced where appropriate on every tenant-owned table.
- [ ] Execute allowed and denied tenant/branch tests using the actual runtime role, including pooled connection reuse.
- [ ] Verify transaction-local tenant context is established only after token and membership validation.
- [ ] Verify backup encryption, restore drills, key rotation and audit logging.

## Operational release gates

- [ ] Confirm isolated Supabase staging project with synthetic data only.
- [ ] Verify least-privilege runtime database role and RLS using that role.
- [ ] Only then manually run the staging database workflow and inspect migration, tenant isolation and stock invariant results.
- [ ] Configure staging-only deployment variables and verify HTTPS, CORS, headers and rate limits from the deployed service.
- [ ] Run synthetic end-to-end tests for auth, tenant isolation, POS stock decrement, storefront checkout, reservation release and Razorpay test mode.
- [ ] Run load/performance and independent security reviews.
- [ ] Keep production blocked until security, payment, tax, backup/restore, monitoring and operational acceptance gates pass.

## Rate-limiting design requirement

The API is deployed in a potentially multi-instance environment. A process-local in-memory limiter can reset on restart and will not coordinate across instances. Production abuse protection must use a shared store or a verified edge/WAF rate-limit policy, with route-specific limits and trusted-proxy handling. Do not treat a local development limiter as a production control.

## Secret handling

Never paste secret values into issues, pull requests, chat or screenshots. Share only redacted configuration names and pass/fail evidence. If a secret is exposed, revoke/rotate it at the issuing provider and review access logs.
