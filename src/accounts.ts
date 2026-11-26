import { DAVClient } from "tsdav";
import { type AccountConfig, type Config, resolveSecret } from "./config.js";
import { CAP, JmapClient } from "./jmap.js";

export interface Mailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
  totalEmails: number;
  unreadEmails: number;
  totalThreads: number;
  unreadThreads: number;
  path: string;
}

export class Account {
  readonly jmap: JmapClient;
  private mailboxCache?: { at: number; list: Mailbox[] };
  private dav?: Promise<DAVClient>;

  constructor(readonly name: string, readonly cfg: AccountConfig) {
    this.jmap = new JmapClient(cfg.jmapSessionUrl, () => resolveSecret(cfg.token, `${name}.token`));
  }

  /** Login address: from config, else the JMAP session username. */
  async email(): Promise<string> {
    return this.cfg.email ?? (await this.jmap.getSession()).username;
  }

  get calendarsEnabled(): boolean {
    return Boolean(this.cfg.appPassword);
  }

  assertWritable(action: string) {
    if (this.cfg.readOnly) throw new Error(`Account "${this.name}" is read-only; refusing to ${action}.`);
  }

  assertCalendarWritable(action: string) {
    this.assertWritable(action);
    if (this.cfg.calendarReadOnly) throw new Error(`Calendars for "${this.name}" are read-only; refusing to ${action}.`);
  }

  async mailAccountId() {
    return this.jmap.accountId(CAP.mail);
  }

  async mailboxes(refresh = false): Promise<Mailbox[]> {
    if (!refresh && this.mailboxCache && Date.now() - this.mailboxCache.at < 5 * 60_000) {
      return this.mailboxCache.list;
    }
    const accountId = await this.mailAccountId();
    const r = await this.jmap.request([CAP.mail], [["Mailbox/get", { accountId, ids: null }, "mb"]]);
    const raw = JmapClient.pick(r, "mb").list as Omit<Mailbox, "path">[];
    const byId = new Map(raw.map((m) => [m.id, m]));
    const pathOf = (m: Omit<Mailbox, "path">): string => {
      const parts = [m.name];
      let p = m.parentId ? byId.get(m.parentId) : undefined;
      for (let i = 0; p && i < 20; i++) {
        parts.unshift(p.name);
        p = p.parentId ? byId.get(p.parentId) : undefined;
      }
      return parts.join("/");
    };
    const list = raw
      .map((m) => ({ ...m, path: pathOf(m) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    this.mailboxCache = { at: Date.now(), list };
    return list;
  }

  invalidateMailboxes() {
    this.mailboxCache = undefined;
  }

  /** Resolve a mailbox/label reference: id, role ("inbox", "trash"...), full path ("Work/Clients") or unique name. */
  async resolveMailbox(ref: string): Promise<Mailbox> {
    const find = (list: Mailbox[]) => {
      const lc = ref.toLowerCase().replace(/^\/+|\/+$/g, "");
      const byId = list.find((m) => m.id === ref);
      if (byId) return byId;
      const byRole = list.find((m) => m.role && m.role.toLowerCase() === lc);
      if (byRole) return byRole;
      const byPath = list.filter((m) => m.path.toLowerCase() === lc);
      if (byPath.length === 1) return byPath[0];
      const byName = list.filter((m) => m.name.toLowerCase() === lc);
      if (byName.length === 1) return byName[0];
      if (byName.length > 1) {
        throw new Error(`Mailbox "${ref}" is ambiguous; use the full path: ${byName.map((m) => m.path).join(", ")}`);
      }
      return undefined;
    };
    const hit = find(await this.mailboxes()) ?? find(await this.mailboxes(true));
    if (!hit) throw new Error(`No mailbox/label matches "${ref}" in account "${this.name}"`);
    return hit;
  }

  async mailboxNames(ids: Record<string, boolean>): Promise<string[]> {
    const list = await this.mailboxes();
    return Object.keys(ids).map((id) => list.find((m) => m.id === id)?.path ?? id);
  }

  async caldav(): Promise<DAVClient> {
    if (!this.cfg.appPassword) {
      throw new Error(
        `Calendars are not set up for "${this.name}". Add an "appPassword" (Fastmail app password with CalDAV access) to its config.`,
      );
    }
    this.dav ??= (async () => {
      const client = new DAVClient({
        serverUrl: this.cfg.caldavUrl,
        credentials: {
          username: await this.email(),
          password: await resolveSecret(this.cfg.appPassword!, `${this.name}.appPassword`),
        },
        authMethod: "Basic",
        defaultAccountType: "caldav",
      });
      await client.login();
      return client;
    })();
    this.dav.catch(() => (this.dav = undefined));
    return this.dav;
  }
}

export class AccountRegistry {
  private readonly accounts = new Map<string, Account>();
  readonly defaultName: string;

  constructor(cfg: Config) {
    for (const [name, a] of Object.entries(cfg.accounts)) this.accounts.set(name, new Account(name, a));
    this.defaultName = cfg.defaultAccount ?? [...this.accounts.keys()][0];
  }

  get(name?: string): Account {
    const n = name ?? this.defaultName;
    const a = this.accounts.get(n);
    if (!a) throw new Error(`Unknown account "${n}". Configured: ${this.names().join(", ")}`);
    return a;
  }

  names(): string[] {
    return [...this.accounts.keys()];
  }

  all(): Account[] {
    return [...this.accounts.values()];
  }
}
