import { execFile, spawn } from "node:child_process";

/**
 * Optional, opt-in password storage in the OS keychain, so the server can log in again by itself when
 * Beli's 7-day refresh token runs out (Beli does not rotate refresh tokens, so refreshing alone can't
 * extend a session). The password never touches a plain file or a command line:
 *   - macOS: the login Keychain, via `security`, fed on stdin.
 *   - Linux: the Secret Service (GNOME Keyring / KWallet), via `secret-tool`, fed on stdin.
 * The secret is stored hex-encoded so it round-trips byte for byte whatever characters it contains.
 */
const SERVICE = "beli-mcp";

function run(cmd: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.trim()}`))));
    p.stdin.end(stdin ?? "");
  });
}

const which = (cmd: string): Promise<boolean> =>
  new Promise((resolve) => execFile("/usr/bin/which", [cmd], (e) => resolve(!e)));

/** Whether this machine has a keychain we know how to use. */
export async function keychainAvailable(): Promise<boolean> {
  if (process.env.BELI_NO_KEYCHAIN === "1") return false;
  if (process.platform === "darwin") return which("security");
  if (process.platform === "linux") return which("secret-tool");
  return false;
}

/** The account name must be safe inside `security -i`'s quoted argument; emails and phone numbers are. */
const safeAccount = (account: string): string => account.replace(/["\\\n\r]/g, "");

export async function savePassword(account: string, password: string): Promise<void> {
  const hex = Buffer.from(password, "utf8").toString("hex");
  const acct = safeAccount(account);
  if (process.platform === "darwin") {
    // `security -i` reads commands from stdin, keeping the secret out of the process list.
    await run("security", ["-i"], `add-generic-password -U -s "${SERVICE}" -a "${acct}" -w "${hex}"\n`);
  } else if (process.platform === "linux") {
    await run("secret-tool", ["store", "--label=beli-mcp", "service", SERVICE, "account", acct], hex);
  } else {
    throw new Error("No supported keychain on this platform.");
  }
}

export async function loadPassword(account: string): Promise<string | null> {
  if (process.env.BELI_NO_KEYCHAIN === "1") return null;
  const acct = safeAccount(account);
  try {
    const out =
      process.platform === "darwin"
        ? await run("security", ["find-generic-password", "-s", SERVICE, "-a", acct, "-w"])
        : process.platform === "linux"
          ? await run("secret-tool", ["lookup", "service", SERVICE, "account", acct])
          : "";
    const hex = out.trim();
    if (!hex || !/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return null;
    return Buffer.from(hex, "hex").toString("utf8");
  } catch {
    return null;
  }
}

export async function deletePassword(account: string): Promise<void> {
  if (process.env.BELI_NO_KEYCHAIN === "1") return;
  const acct = safeAccount(account);
  try {
    if (process.platform === "darwin") await run("security", ["delete-generic-password", "-s", SERVICE, "-a", acct]);
    else if (process.platform === "linux") await run("secret-tool", ["clear", "service", SERVICE, "account", acct]);
  } catch {
    // Nothing stored: fine.
  }
}
