import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const scopePattern = /^[a-zA-Z0-9:_-]{1,128}$/;

/** Application tokens are not Ark API keys. Only the trusted issuer can choose sub. */
export function issuePrincipalToken(
  secret: string,
  sub: string,
  now = Date.now(),
): string {
  if (secret.length < 32 || !scopePattern.test(sub))
    throw new Error("Invalid application identity configuration");
  const claims = Buffer.from(
    JSON.stringify({ sub, exp: Math.floor(now / 1000) + 3600 }),
  ).toString("base64url");
  return `${claims}.${createHmac("sha256", secret).update(claims).digest("base64url")}`;
}

export function verifyPrincipalToken(
  secret: string,
  token: string,
  now = Date.now(),
): string | undefined {
  if (secret.length < 32 || token.length > 1024) return undefined;
  const parts = token.split(".");
  if (parts.length !== 2) return undefined;
  const expected = createHmac("sha256", secret)
    .update(parts[0]!)
    .digest("base64url");
  const received = Buffer.from(parts[1]!);
  if (
    received.length !== expected.length ||
    !timingSafeEqual(Buffer.from(expected), received)
  )
    return undefined;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(parts[0]!, "base64url").toString("utf8"),
    );
    if (!value || typeof value !== "object") return undefined;
    const { sub, exp } = value as { sub?: unknown; exp?: unknown };
    if (
      typeof sub !== "string" ||
      !scopePattern.test(sub) ||
      typeof exp !== "number" ||
      !Number.isInteger(exp) ||
      exp <= Math.floor(now / 1000)
    )
      return undefined;
    return sub;
  } catch {
    return undefined;
  }
}

export function authenticatePrincipal(
  req: IncomingMessage,
  secret: string,
): string | undefined {
  const authorization = req.headers.authorization;
  return authorization?.startsWith("Bearer ")
    ? verifyPrincipalToken(secret, authorization.slice(7))
    : undefined;
}
