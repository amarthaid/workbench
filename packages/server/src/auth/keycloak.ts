import { jwtVerify, createRemoteJWKSet } from "jose";
import { config } from "../config";
import { db } from "../db";
import crypto from "crypto";
import { createAuthState, verifyAuthState } from "./oauth";
import { createUserForSignup, settleSignInStatus } from "../approvals/signup";
import { syncIdpIdentity } from "../identity/sync";

interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  issuer: string;
}

interface KeycloakTokens {
  id_token: string;
  access_token: string;
  expires_in: number;
}

interface KeycloakIdToken {
  sub: string;
  email: string;
  email_verified?: boolean;
  preferred_username?: string;
  name?: string;
}

let discovery: OidcDiscovery | null = null;

async function getDiscovery(): Promise<OidcDiscovery> {
  if (discovery) return discovery;
  const url = `${config.KEYCLOAK_ISSUER_URL}/.well-known/openid-configuration`;
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to fetch Keycloak OIDC discovery");
  discovery = await res.json() as OidcDiscovery;
  return discovery;
}

function getKeycloakCallbackUrl(): string {
  return `${config.SERVER_PUBLIC_URL}/api/auth/keycloak/callback`;
}

export function isKeycloakConfigured(): boolean {
  return !!(config.KEYCLOAK_ISSUER_URL && config.KEYCLOAK_CLIENT_ID && config.KEYCLOAK_CLIENT_SECRET);
}

export async function buildAuthUrl(returnTicket?: string, loginNonce?: string): Promise<string> {
  if (!isKeycloakConfigured()) throw new Error("Keycloak not configured");
  const d = await getDiscovery();
  const nonce = crypto.randomBytes(16).toString("hex");
  // See google.ts buildAuthUrl: `loginNonce` rides the otherwise-unused
  // `config` column and is echoed back on the final #token= fragment so the
  // portal can refuse to adopt a token it never asked for.
  const baseState = await createAuthState(crypto.randomUUID(), "keycloak-sso", undefined, loginNonce, nonce);
  const state = returnTicket ? `${baseState}.${returnTicket}` : baseState;
  const url = new URL(d.authorization_endpoint);
  url.searchParams.set("client_id", config.KEYCLOAK_CLIENT_ID!);
  url.searchParams.set("redirect_uri", getKeycloakCallbackUrl());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  return url.toString();
}

async function exchangeCodeForTokens(code: string): Promise<KeycloakTokens> {
  const d = await getDiscovery();
  const res = await fetch(d.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.KEYCLOAK_CLIENT_ID!,
      client_secret: config.KEYCLOAK_CLIENT_SECRET!,
      code,
      redirect_uri: getKeycloakCallbackUrl(),
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Token exchange failed: ${res.status} ${err}`);
  }
  return res.json();
}

// The verified payload is kept whole so provider sync can read group and
// attribute claims from it. It is only ever read after jwtVerify succeeded.
interface VerifiedIdToken extends KeycloakIdToken {
  claims: Record<string, unknown>;
}

async function verifyIdToken(idToken: string, expectedNonce?: string): Promise<VerifiedIdToken> {
  const d = await getDiscovery();
  const JWKS = createRemoteJWKSet(new URL(d.jwks_uri));
  const { payload } = await jwtVerify(idToken, JWKS, {
    issuer: d.issuer,
    audience: config.KEYCLOAK_CLIENT_ID,
    clockTolerance: 60,
  });
  if (!payload.sub || !payload.email) {
    throw new Error("Invalid ID token payload");
  }
  if (expectedNonce !== undefined && payload.nonce !== expectedNonce) {
    throw new Error("Invalid nonce");
  }
  return {
    sub: payload.sub,
    email: payload.email as string,
    email_verified: payload.email_verified as boolean | undefined,
    preferred_username: payload.preferred_username as string | undefined,
    name: payload.name as string | undefined,
    claims: payload as Record<string, unknown>,
  };
}

export async function handleCallback(
  code: string,
  state: string
): Promise<{ userId: string; email: string; loginNonce?: string }> {
  const base = state.includes(".") ? state.slice(0, state.indexOf(".")) : state;
  const authState = await verifyAuthState(base);
  if (!authState || authState.integration !== "keycloak-sso") {
    throw new Error("Invalid state");
  }
  if (!authState.nonce) {
    throw new Error("Invalid or expired nonce");
  }
  const tokens = await exchangeCodeForTokens(code);
  const kcUser = await verifyIdToken(tokens.id_token, authState.nonce);
  // Strictly true: an absent claim would let a sign-in link by email into an
  // existing account it does not own.
  if (kcUser.email_verified !== true) {
    throw new Error("Email not verified");
  }
  let user = await db.get<{ id: string; email: string; keycloak_sub: string }>(
    "SELECT id, email, keycloak_sub FROM users WHERE keycloak_sub = ?",
    [kcUser.sub]
  );
  if (!user) {
    user = await db.get<{ id: string; email: string; keycloak_sub: string }>(
      "SELECT id, email, keycloak_sub FROM users WHERE email = ?",
      [kcUser.email]
    );
    if (user) {
      await db.run("UPDATE users SET keycloak_sub = ? WHERE id = ?", [kcUser.sub, user.id]);
    } else {
      const created = await createUserForSignup({ email: kcUser.email, provider: "keycloak", sub: kcUser.sub });
      user = { id: created.id, email: created.email, keycloak_sub: kcUser.sub };
    }
  }
  // After account linking, so a disabled or pending account cannot be re-entered
  // by email. Throws AccountPendingError / Error("Account disabled").
  await settleSignInStatus(user);
  // Groups and declared attributes from the verified token replace the
  // provider rows, on every sign-in. Admin-set rows are untouched. A failed
  // sync does not block the sign-in: the old rows and their old
  // identity_synced_at stay, so the freshness check still holds.
  try {
    await syncIdpIdentity(user.id, kcUser.claims);
  } catch (e) {
    console.error(`[identity] provider sync failed for ${user.id}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { userId: user.id, email: user.email, loginNonce: authState.config };
}
