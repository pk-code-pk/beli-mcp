#!/usr/bin/env node
import { createInterface } from "node:readline";
import { BeliClient } from "./client.js";
import { clearSession, decodeJwt, loadSession, sessionPath, isExpired } from "./session.js";
import { deletePassword, keychainAvailable, savePassword } from "./keychain.js";
import { serveStdio, VERSION } from "./server.js";

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Print the prompt, then swallow echoed keystrokes.
      const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
      out._writeToOutput = (s: string) => {
        if (s.includes(question)) process.stdout.write(question);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

const expiry = (jwt: string): string => {
  const { exp } = decodeJwt(jwt);
  return exp ? new Date(exp * 1000).toLocaleString() : "unknown";
};

async function login(): Promise<void> {
  const envId = process.env.BELI_EMAIL ?? process.env.BELI_PHONE;
  const identifier = envId ?? (await ask("Beli email or phone (+15551234567): "));
  const password = process.env.BELI_PASSWORD ?? (await ask("Beli password (hidden): ", true));
  if (!identifier || !password) throw new Error("Email/phone and password are required.");
  const beli = new BeliClient();
  const session = await beli.login(identifier, password);
  const me = await beli.me();
  console.log(`Logged in as ${me.full_name ?? me.username} (@${me.username}).`);
  console.log(`Saved tokens to ${sessionPath()}. Beli's session lasts until ${expiry(session.refresh)}.`);

  // Opt-in: remember the password in the OS keychain so the server can log in again after 7 days.
  const flag = process.env.BELI_REMEMBER;
  // Ask only on a real terminal; scripts answer with BELI_REMEMBER=1|0.
  if ((flag !== undefined || process.stdin.isTTY) && (await keychainAvailable())) {
    const yes =
      flag !== undefined
        ? flag === "1"
        : /^y/i.test(await ask("Remember your password in the system keychain so beli-mcp re-logs in by itself every 7 days? [y/N] "));
    if (yes) {
      await savePassword(identifier.trim(), password);
      console.log("Saved to the keychain. You won't need to log in again; `beli-mcp logout` removes it.");
    } else {
      await deletePassword(identifier.trim());
      console.log("Not remembered. Run `beli-mcp login` again when the session ends.");
    }
  }
}

async function refresh(): Promise<void> {
  const session = await new BeliClient().renewWithKeychain();
  console.log(`Renewed with the remembered login. Session now lasts until ${expiry(session.refresh)}.`);
}

async function logout(): Promise<void> {
  const s = await loadSession();
  if (s?.identifier) await deletePassword(s.identifier);
  await clearSession();
  console.log("Logged out (local session and any remembered password deleted).");
}

async function whoami(): Promise<void> {
  const s = await loadSession();
  if (!s) return console.log("Not logged in. Run: npx beli-mcp login");
  const me = await new BeliClient().me();
  console.log(`@${me.username} (${me.full_name ?? ""}) user_id=${me.id}`);
  const remembered = s.identifier && (await keychainAvailable()) ? (await import("./keychain.js")).loadPassword(s.identifier).then(Boolean) : false;
  console.log(`Session ${isExpired(s.refresh, 0) ? "EXPIRED" : "valid until " + expiry(s.refresh)}; ${(await remembered) ? "renews itself (password remembered in the keychain)" : "not remembered: run `beli-mcp login` when it ends"}`);
}

const HELP = `beli-mcp ${VERSION}: unofficial MCP server for Beli

Usage:
  beli-mcp            Run the MCP server on stdio (what your MCP client runs)
  beli-mcp login      Log in once; saves tokens to ${sessionPath()}
  beli-mcp whoami     Show the logged-in account
  beli-mcp refresh    Renew the session now with the remembered password
  beli-mcp logout     Delete the saved session and any remembered password
  beli-mcp tools      List the tools the server exposes

Environment:
  BELI_ALLOW_WRITES=1       Enable add/remove Want to Try tools (off by default)
  BELI_MIN_INTERVAL_MS      Gap between API requests (default 1000)
  BELI_EMAIL|BELI_PHONE + BELI_PASSWORD   Non-interactive login fallback
  BELI_SESSION_FILE         Where to keep the session (default above)
  BELI_REMEMBER=1|0         Answer the "remember password" question non-interactively
  BELI_NO_KEYCHAIN=1        Never use the system keychain
`;

async function main(): Promise<void> {
  const cmd = process.argv[2];
  switch (cmd) {
    case undefined:
    case "serve":
      return serveStdio();
    case "login":
      return login();
    case "logout":
      return logout();
    case "refresh":
      return refresh();
    case "whoami":
      return whoami();
    case "tools": {
      const { createServer } = await import("./server.js");
      return console.log(createServer().tools.join("\n"));
    }
    case "-v":
    case "--version":
      return console.log(VERSION);
    default:
      console.log(HELP);
      if (cmd !== "help" && cmd !== "-h" && cmd !== "--help") process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
