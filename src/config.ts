import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

/**
 * A secret can be given three ways so tokens never have to sit in the config file:
 *   "fmu1-..."                         literal (fine for testing, not recommended)
 *   { "env": "FASTMAIL_PERSONAL" }     read from an environment variable
 *   { "command": "security find-generic-password -s fastmail-mcp -a personal -w" }
 *                                      stdout of a shell command (macOS Keychain, `pass`,
 *                                      systemd-creds, 1Password CLI, ...)
 */
const SecretSchema = z.union([
  z.string().min(1),
  z.object({ env: z.string().min(1) }),
  z.object({ command: z.string().min(1) }),
]);
export type Secret = z.infer<typeof SecretSchema>;

const AccountSchema = z.object({
  /** Login email (used for CalDAV and display). Optional: read from the JMAP session if omitted. */
  email: z.string().email().optional(),
  /** Fastmail API token (Settings → Privacy & Security → API tokens). Used for JMAP mail. */
  token: SecretSchema,
  /** Optional app password with CalDAV access. Enables the calendar tools. */
  appPassword: SecretSchema.optional(),
  /** Block every write (flags, moves, drafts, sends, calendar edits) for this account. */
  readOnly: z.boolean().default(false),
  /** Block calendar writes (create/update/delete events) even when mail writes are allowed. */
  calendarReadOnly: z.boolean().default(false),
  /** Sending email is off unless explicitly enabled. Drafts are always allowed (unless readOnly). */
  allowSend: z.boolean().default(false),
  /** Permanent deletion (bypassing Trash) is off unless explicitly enabled. */
  allowPermanentDelete: z.boolean().default(false),
  /** Override endpoints (rarely needed). */
  jmapSessionUrl: z.string().url().default("https://api.fastmail.com/jmap/session"),
  caldavUrl: z.string().url().default("https://caldav.fastmail.com"),
});
export type AccountConfig = z.infer<typeof AccountSchema>;

const UnsubSchema = z.object({
  /** Mail carrying any of these labels (or their sub-labels) is never tagged by `unsub scan`. */
  protectedLabels: z.array(z.string().min(1)).default([]),
});

const ConfigSchema = z.object({
  defaultAccount: z.string().optional(),
  /** IANA zone used to interpret/display calendar times. Defaults to the system zone. */
  timezone: z.string().optional(),
  accounts: z.record(z.string().regex(/^[a-z0-9_-]+$/i), AccountSchema).refine(
    (a) => Object.keys(a).length > 0,
    "At least one account is required",
  ),
  /** Settings for the separate unsubscribe helper (dist/unsub.js). */
  unsub: UnsubSchema.default({ protectedLabels: [] }),
});
export type Config = z.infer<typeof ConfigSchema>;

export function configPath(): string {
  return (
    process.env.FASTMAIL_MCP_CONFIG ??
    join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "fastmail-mcp", "config.json")
  );
}

export function loadConfig(): Config {
  const path = configPath();
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(
      `Could not read config at ${path}. Copy config.example.json there (or set FASTMAIL_MCP_CONFIG). ${(e as Error).message}`,
    );
  }
  const parsed = ConfigSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`Invalid config at ${path}:\n${z.prettifyError(parsed.error)}`);
  }
  const cfg = parsed.data;
  if (cfg.defaultAccount && !cfg.accounts[cfg.defaultAccount]) {
    throw new Error(`defaultAccount "${cfg.defaultAccount}" is not one of the configured accounts`);
  }
  return cfg;
}

const secretCache = new Map<string, Promise<string>>();

export function resolveSecret(secret: Secret, cacheKey: string): Promise<string> {
  const hit = secretCache.get(cacheKey);
  if (hit) return hit;
  const p = (async () => {
    if (typeof secret === "string") return secret;
    if ("env" in secret) {
      const v = process.env[secret.env];
      if (!v) throw new Error(`Environment variable ${secret.env} is not set`);
      return v.trim();
    }
    const { stdout } = await execFileAsync("/bin/sh", ["-c", secret.command], { timeout: 15_000 });
    const v = stdout.trim();
    if (!v) throw new Error(`Secret command for ${cacheKey} returned nothing`);
    return v;
  })();
  // Don't cache failures, so fixing the keychain entry doesn't need a restart.
  p.catch(() => secretCache.delete(cacheKey));
  secretCache.set(cacheKey, p);
  return p;
}
