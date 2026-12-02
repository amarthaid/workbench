import { SignJWT, jwtVerify } from "jose";
import { config } from "../config";
import { isUserDisabled } from "./user-status";

const secret = new TextEncoder().encode(config.SESSION_SECRET);
const AUDIENCE = "a-workbench-curl";
const ISSUER = "a-workbench";

export interface CurlSessionPayload {
  userId: string;
  integrations: string[];
  /**
   * integration -> connection id, pinned when the token was minted so the proxy
   * keeps using the account the person approved even if the default changes.
   * Absent on tokens minted before multiple accounts: those use the default.
   */
  conns?: Record<string, number>;
}

export async function signCurlToken(
  userId: string,
  integrations: string[],
  expiresInSeconds = 900,
  conns?: Record<string, number>
): Promise<string> {
  return new SignJWT({ sub: userId, ints: integrations, ...(conns && Object.keys(conns).length ? { conns } : {}) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${expiresInSeconds}s`)
    .setAudience(AUDIENCE)
    .setIssuer(ISSUER)
    .sign(secret);
}

export async function verifyCurlToken(token: string): Promise<CurlSessionPayload> {
  const { payload } = await jwtVerify(token, secret, {
    audience: AUDIENCE,
    issuer: ISSUER,
  });
  if (
    typeof payload.sub !== "string" ||
    !Array.isArray(payload.ints) ||
    !(payload.ints as unknown[]).every((i) => typeof i === "string")
  ) {
    throw new Error("Invalid curl session token payload");
  }
  if (await isUserDisabled(payload.sub)) throw new Error("User disabled");
  const raw = payload.conns;
  let conns: Record<string, number> | undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    conns = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number" && Number.isInteger(v)) conns[k] = v;
  }
  return { userId: payload.sub, integrations: payload.ints as string[], ...(conns ? { conns } : {}) };
}
