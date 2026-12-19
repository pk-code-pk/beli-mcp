#!/usr/bin/env node
import { createInterface } from "node:readline";
import { BeliClient } from "./client.js";
import { clearSession, loadSession, sessionPath, isExpired } from "./session.js";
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

async function login(): Promise<void> {
  const envId = process.env.BELI_EMAIL ?? process.env.BELI_PHONE;
  const identifier = envId ?? (await ask("Beli email or phone (+15551234567): "));
  const password = process.env.BELI_PASSWORD ?? (await ask("Beli password (hidden): ", true));
  if (!identifier || !password) throw new Error("Email/phone and password are required.");
  const beli = new BeliClient();
  await beli.login(identifier, password);
  const me = await beli.me();
  console.log(`Logged in as ${me.full_name ?? me.username} (@${me.username}).`);
  console.log(`Saved tokens (not your password) to ${sessionPath()}. Good for about 7 days.`);
}

async function whoami(): Promise<void> {
  const s = await loadSession();
  if (!s) return console.log("Not logged in. Run: npx beli-mcp login");
  const me = await new BeliClient().me();
  console.log(`@${me.username} (${me.full_name ?? ""}) user_id=${me.id}`);
  console.log(`Session refresh token ${isExpired(s.refresh, 0) ? "EXPIRED: log in again" : "valid"}; saved ${s.savedAt}`);
}

const HELP = `beli-mcp ${VERSION}: unofficial MCP server for Beli

Usage:
  beli-mcp            Run the MCP server on stdio (what your MCP client runs)
  beli-mcp login      Log in once; saves tokens to ${sessionPath()}
  beli-mcp whoami     Show the logged-in account
  beli-mcp logout     Delete the saved session
  beli-mcp tools      List the tools the server exposes

Environment:
  BELI_ALLOW_WRITES=1       Enable add/remove Want to Try tools (off by default)
  BELI_MIN_INTERVAL_MS      Gap between API requests (default 1000)
  BELI_EMAIL|BELI_PHONE + BELI_PASSWORD   Non-interactive login fallback
  BELI_SESSION_FILE         Where to keep the session (default above)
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
      await clearSession();
      return console.log("Logged out (local session deleted).");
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
