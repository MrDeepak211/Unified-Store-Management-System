import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { FastifyRequest } from "fastify";
import { withTenantTransaction } from "./db.js";

export interface TenantActor {
  tenantId: string;
  membershipId: string;
  authSubject: string;
  role: "owner" | "admin" | "manager" | "cashier" | "viewer";
  branchIds: string[];
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

function getJwks() {
  const url = process.env.SUPABASE_JWKS_URL;
  if (!url) throw new Error("SUPABASE_JWKS_URL is not configured.");
  jwks ??= createRemoteJWKSet(new URL(url));
  return jwks;
}

export async function verifyAccessToken(token: string): Promise<JWTPayload> {
  const issuer = process.env.SUPABASE_JWT_ISSUER;
  if (!issuer) throw new Error("SUPABASE_JWT_ISSUER is not configured.");
  const { payload } = await jwtVerify(token, getJwks(), {
    issuer,
    audience: process.env.SUPABASE_JWT_AUDIENCE ?? "authenticated",
    algorithms: ["ES256", "RS256"],
  });
  if (typeof payload.sub !== "string") throw new Error("Token subject is missing.");
  return payload;
}

export function isTenantId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function assertRoleAccess(role: TenantActor["role"], allowedRoles?: TenantActor["role"][]) {
  if (allowedRoles && !allowedRoles.includes(role)) {
    throw Object.assign(new Error("Your role does not allow this action."), { statusCode: 403 });
  }
}

export async function requireTenantActor(
  request: FastifyRequest,
  allowedRoles?: TenantActor["role"][],
): Promise<TenantActor> {
  const authorization = request.headers.authorization;
  const tenantId = request.headers["x-usms-tenant"];
  if (!authorization?.startsWith("Bearer ") || !isTenantId(tenantId)) {
    throw Object.assign(new Error("Sign in and select a shop to continue."), { statusCode: 401 });
  }

  let payload: JWTPayload;
  try {
    payload = await verifyAccessToken(authorization.slice(7));
  } catch {
    throw Object.assign(new Error("Your session is invalid or expired."), { statusCode: 401 });
  }

  const actor = await withTenantTransaction(tenantId, async (client) => {
    const result = await client.query(
      `SELECT id, tenant_id, auth_subject, role, branch_ids
       FROM tenant_memberships
       WHERE tenant_id = $1 AND auth_subject = $2 AND is_active = true
       LIMIT 1`,
      [tenantId, payload.sub],
    );
    const row = result.rows[0];
    return row ? {
      tenantId: row.tenant_id as string,
      membershipId: row.id as string,
      authSubject: row.auth_subject as string,
      role: row.role as TenantActor["role"],
      branchIds: (row.branch_ids ?? []) as string[],
    } : null;
  });

  if (!actor) throw Object.assign(new Error("You do not have access to this shop."), { statusCode: 403 });
  assertRoleAccess(actor.role, allowedRoles);
  assertBranchScopeConfigured(actor);
  return actor;
}

export function assertBranchScopeConfigured(actor: TenantActor) {
  if (actor.role !== "owner" && actor.role !== "admin" && actor.branchIds.length === 0) {
    throw Object.assign(new Error("Assign this staff account to at least one branch before granting access."), { statusCode: 403 });
  }
}

export function assertBranchAccess(actor: TenantActor, branchId: string) {
  assertBranchScopeConfigured(actor);
  if (actor.branchIds.length > 0 && !actor.branchIds.includes(branchId)) {
    throw Object.assign(new Error("Your staff account is not assigned to this branch."), { statusCode: 403 });
  }
}
