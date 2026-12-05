# Remote deployment (HTTP mode)

Besides stdio, the server can run as an HTTP service on an always-on host, such as a small Linux server or a Raspberry Pi, so that several machines can share one instance:

```bash
MCP_HTTP_TOKEN=… node dist/index.js --http    # MCP_HTTP_HOST (default 127.0.0.1), MCP_HTTP_PORT (default 3333)
```

- It serves stateless Streamable HTTP at `/mcp` and a health check at `/healthz`.
- Every `/mcp` request needs `Authorization: Bearer $MCP_HTTP_TOKEN`. The token must be at least 32 characters and is compared in constant time.
- It binds to localhost by default, so nothing is exposed until you put a tunnel in front of it.

## Which clients will connect?

| Client | Where the connection comes from | What's needed |
|---|---|---|
| Claude Code or Claude Desktop on your own machines | Your laptop | A private network path plus the bearer token. **Tailscale** is the simplest option. |
| claude.ai web or the mobile apps (custom connector) | Anthropic's cloud | A **public** HTTPS URL plus **OAuth**. Custom connectors use OAuth rather than a static bearer header. |

If you only need the first row, the steps below are all you need. The second row also needs an OAuth layer in front of the server, for example an OAuth-capable reverse proxy or identity provider; the server itself only checks the bearer token.

## Recommended path (private, via Tailscale)

1. **Host setup.** Install Node 20 or later and copy the project to `/opt/fastmail-mcp`. Then run `npm ci && npm run build`.
2. **Secrets.** Use systemd encrypted credentials so tokens are never stored in plain text on disk:

   ```bash
   sudo systemd-creds encrypt --name=personal-token - /etc/fastmail-mcp/personal-token.cred
   ```

   In `config.json`, point each secret at the decrypted file:

   ```json
   "token": { "command": "cat \"$CREDENTIALS_DIRECTORY/personal-token\"" }
   ```

3. **Service.** Install [deploy/fastmail-mcp.service](../deploy/fastmail-mcp.service). It is sandboxed with `DynamicUser` and a read-only filesystem, and has no privileges.
4. **Private HTTPS on your tailnet:**

   ```bash
   sudo tailscale serve --bg --https=443 http://127.0.0.1:3333
   ```

   The server is then at `https://<host-name>.<tailnet>.ts.net/mcp`, reachable only from your own devices. Tailscale ACLs can narrow that to specific devices.
5. **Connect from Claude Code:**

   ```bash
   claude mcp add --transport http fastmail https://<host-name>.<tailnet>.ts.net/mcp --header "Authorization: Bearer <token>"
   ```

### "On demand" options

- Run `tailscale serve --https=443 off` and `tailscale serve --bg …` to open and close the path without stopping the service.
- Use `systemctl start` or `systemctl stop fastmail-mcp` over SSH. The process is idle and small when not in use.

## Further hardening

Not built in yet; worth adding before exposing the server more widely:

- An audit log that records every write-tool call to the journal: tool, account and target ids.
- Rate limiting, plus a lockout after repeated 401 responses.
- Rotation of `MCP_HTTP_TOKEN`, and separate tokens per client device.
- Fastmail API tokens scoped to the minimum each account needs. A read-only token is an extra guard on top of `readOnly`.
