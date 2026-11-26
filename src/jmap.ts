/** Minimal JMAP (RFC 8620 / 8621) client for Fastmail. */

export const CAP = {
  core: "urn:ietf:params:jmap:core",
  mail: "urn:ietf:params:jmap:mail",
  submission: "urn:ietf:params:jmap:submission",
} as const;

export interface JmapSession {
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  username: string;
  state: string;
  capabilities: Record<string, unknown>;
  accounts: Record<string, { name: string; isPersonal: boolean; isReadOnly: boolean; accountCapabilities: Record<string, unknown> }>;
  primaryAccounts: Record<string, string>;
}

export type MethodCall = [name: string, args: Record<string, unknown>, callId: string];
export type MethodResponse = [name: string, result: any, callId: string];

export class JmapError extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
  }
}

export class JmapClient {
  private session?: JmapSession;
  private sessionPromise?: Promise<JmapSession>;

  constructor(
    private readonly sessionUrl: string,
    private readonly getToken: () => Promise<string>,
  ) {}

  private async authHeaders(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.getToken()}` };
  }

  async getSession(): Promise<JmapSession> {
    if (this.session) return this.session;
    this.sessionPromise ??= (async () => {
      const res = await fetch(this.sessionUrl, { headers: await this.authHeaders() });
      if (res.status === 401 || res.status === 403) {
        throw new JmapError(`JMAP authentication failed (${res.status}). Check the API token and its scopes.`);
      }
      if (!res.ok) throw new JmapError(`JMAP session request failed: ${res.status} ${await res.text()}`);
      const s = (await res.json()) as JmapSession;
      this.session = s;
      return s;
    })().finally(() => {
      this.sessionPromise = undefined;
    });
    return this.sessionPromise;
  }

  async accountId(capability: string = CAP.mail): Promise<string> {
    const s = await this.getSession();
    const id = s.primaryAccounts[capability];
    if (!id) throw new JmapError(`This token has no access to ${capability}. Add that scope to the API token.`);
    return id;
  }

  async hasCapability(capability: string): Promise<boolean> {
    const s = await this.getSession();
    return Boolean(s.primaryAccounts[capability]);
  }

  /** Raw call. Method-level errors come back as ["error", {...}, callId]. */
  async call(using: string[], methodCalls: MethodCall[]): Promise<MethodResponse[]> {
    const s = await this.getSession();
    const res = await fetch(s.apiUrl, {
      method: "POST",
      headers: { ...(await this.authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({ using: [CAP.core, ...using], methodCalls }),
    });
    if (!res.ok) {
      const body = await res.text();
      if (res.status === 401) this.session = undefined;
      throw new JmapError(`JMAP request failed: ${res.status} ${body.slice(0, 500)}`);
    }
    const json = (await res.json()) as { methodResponses: MethodResponse[]; sessionState: string };
    if (json.sessionState !== s.state) this.session = undefined; // refetch lazily next time
    return json.methodResponses;
  }

  /** Like call(), but throws on any method error and on any notCreated/notUpdated/notDestroyed. */
  async request(using: string[], methodCalls: MethodCall[]): Promise<MethodResponse[]> {
    const responses = await this.call(using, methodCalls);
    for (const [name, result, callId] of responses) {
      if (name === "error") {
        throw new JmapError(`JMAP ${callId} failed: ${result.type}${result.description ? ` — ${result.description}` : ""}`, result);
      }
      for (const k of ["notCreated", "notUpdated", "notDestroyed"] as const) {
        if (result?.[k] && Object.keys(result[k]).length) {
          throw new JmapError(`JMAP ${name} ${k}: ${JSON.stringify(result[k])}`, result[k]);
        }
      }
    }
    return responses;
  }

  /** Convenience: get the result object of a specific call id. */
  static pick(responses: MethodResponse[], callId: string): any {
    const r = responses.find(([, , id]) => id === callId);
    if (!r) throw new JmapError(`No response for ${callId}`);
    return r[1];
  }

  async downloadBlob(accountId: string, blobId: string, name: string, type: string): Promise<Response> {
    const s = await this.getSession();
    const url = s.downloadUrl
      .replace("{accountId}", encodeURIComponent(accountId))
      .replace("{blobId}", encodeURIComponent(blobId))
      .replace("{name}", encodeURIComponent(name))
      .replace("{type}", encodeURIComponent(type));
    const res = await fetch(url, { headers: await this.authHeaders() });
    if (!res.ok) throw new JmapError(`Blob download failed: ${res.status}`);
    return res;
  }
}
