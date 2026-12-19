import { mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Only tokens are stored, never your password. The refresh token lasts about
 * 7 days; after that you run `beli-mcp login` again.
 */
export type Session = {
  access: string;
  refresh: string;
  userId: string;
  savedAt: string;
};

export const sessionPath = (): string =>
  process.env.BELI_SESSION_FILE ?? join(homedir(), ".beli-mcp", "session.json");

export async function loadSession(): Promise<Session | null> {
  try {
    const raw = await readFile(sessionPath(), "utf8");
    const s = JSON.parse(raw) as Session;
    return s.access !== undefined && s.refresh && s.userId ? s : null;
  } catch {
    return null;
  }
}

export async function saveSession(s: Session): Promise<void> {
  const p = sessionPath();
  await mkdir(dirname(p), { recursive: true, mode: 0o700 });
  await writeFile(p, JSON.stringify(s, null, 2), { mode: 0o600 });
  await chmod(p, 0o600).catch(() => {});
}

export async function clearSession(): Promise<void> {
  await rm(sessionPath(), { force: true });
}

type JwtClaims = { exp?: number; user_id?: string };

export function decodeJwt(jwt: string): JwtClaims {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString());
  } catch {
    return {};
  }
}

/** True when the token is missing, unreadable, or within `skewMs` of expiring. */
export function isExpired(jwt: string | undefined, skewMs = 60_000): boolean {
  if (!jwt) return true;
  const { exp } = decodeJwt(jwt);
  return !exp || exp * 1000 - skewMs <= Date.now();
}
