# Tailscale-only Caddy deployment

Biff can run at **https://biff.draconian.app** through Caddy on sh13's Tailscale IP, **100.70.106.46**. Biff still listens only on **127.0.0.1:4567**. These are deployment instructions, not an installer; no command here changes DNS, firewall rules, or Caddy automatically.

## Security boundary

**Biff has no authentication.** Anyone who can reach this endpoint can read accessible working copies and reviews, change Biff state, and act on GitHub using **Stephen's `gh` credentials and permissions**. HTTPS and the origin checks are not user authentication. An arbitrary HTTP client can supply allowed Host/Origin headers.

- Restrict access with **Tailscale ACLs/grants to trusted devices and users only**, including access to sh13's TCP port 443. Do not rely on a broad tailnet-wide default allow policy.
- Caddy must expose this site only on `100.70.106.46`, not a public or LAN interface. Do not use Tailscale Funnel, public port forwarding, or another publicly reachable proxy for this site. A publicly trusted certificate does not make the network endpoint public, but it does not restrict clients either.
- This is one user's service, not multi-user hosting. Local processes already have access through loopback. Keep the OS account and proxy configuration trusted.
- Keep Biff's listener on loopback. The public-origin setting grants one request authority; it is not an IP allowlist. Network isolation belongs to Caddy's listener and Tailscale policy.

## Origin and Caddy configuration

Set this in the **daemon's environment**, then restart it:

```sh
export BIFF_PUBLIC_ORIGIN=https://biff.draconian.app
```

Without the setting, only `127.0.0.1`, `localhost`, and `[::1]` are accepted API hosts. With it, the exact configured public host **and port** are also accepted; subdomains, sibling domains, suffix matches, and other ports are not. The setting must be a single HTTPS origin: no credentials, wildcard, path (other than `/`), query, or fragment. Invalid settings fail startup. Removing it and restarting restores localhost-only access.

For the existing certificate setup, the relevant Caddy site should have this shape. **Review and apply any Caddy changes yourself; do not replace unrelated site configuration.**

```caddyfile
https://biff.draconian.app {
    bind 100.70.106.46
    encode
    reverse_proxy 127.0.0.1:4567
}
```

`encode` makes Caddy compress Biff's responses. A long PR list shrinks to about an eighth of its size, so it loads faster on slow Wi-Fi.

The upstream connection is HTTP, but a browser's `Origin` is still `https://biff.draconian.app`. Biff compares that Origin to the configured HTTPS origin when the request's actual Host matches the configured public authority; it does not compare it to the upstream's HTTP scheme.

**Required upstream headers:** preserve the original **Host**, **Origin**, and **Sec-Fetch-Site**. Caddy's normal HTTP `reverse_proxy` behavior already does this; no custom headers are required. Do not rewrite Host to `127.0.0.1:4567`, and do not strip or rewrite Origin or Fetch Metadata to bypass checks. If existing proxy configuration overrides Host, remove that override or use `header_up Host biff.draconian.app` inside this exact site block. Biff ignores `Forwarded`, `X-Forwarded-Host`, and `X-Forwarded-Proto` for authorization; none is required to bridge HTTPS to HTTP.

Any supplied Origin must exactly match the requested authority's expected origin. Public and localhost origins are not interchangeable, even though both are allowed hosts. Malformed and opaque (`null`) origins are rejected. `Sec-Fetch-Site: cross-site` is rejected, including on reads and when Origin is absent. Non-browser requests without Origin remain supported, as before; JSON write endpoints still require `application/json`. Biff does not enable cross-origin API access or add CORS allow headers.

## CLI and browser URLs

`biff` checks `http://127.0.0.1:$BIFF_PORT/api/health` for `{ "name": "biff" }` and reuses that daemon. Agent commands (`biff review …`, including `start` and `wait`) retry the health check during a restart and fail if the service stays down. They never start a daemon.

- API calls, working copy registration, review commands, and agent connections stay on loopback. They do not depend on Caddy, DNS, or Tailscale connectivity.
- OpenCode runs `biff review start --no-open` and puts the CLI's `mobileUrl` and `url` in the agent prompt. `biff review get ID` returns the same links without starting a review.
- Agent links, including `--mobile-pr`, use `BIFF_BROWSER_ORIGIN` first, then `BIFF_PUBLIC_ORIGIN` in the CLI environment, then the daemon's public origin from `/api/health`. For older daemons that omit this field, the CLI checks the active `biff.service` user unit on the same port. Without a configured origin, links use loopback.
- Interactive viewer commands still use loopback unless you set `BIFF_BROWSER_ORIGIN` in the CLI environment. That setting only changes links; it does not grant API access.
- Setting `BIFF_PUBLIC_ORIGIN` in a CLI shell does **not** reconfigure a daemon it reuses. Restart the daemon with that setting. The CLI and service must use the same `BIFF_PORT`.
- Avoid interactive viewer commands such as `biff`, `biff --dashboard`, and `biff --prs` while the service is down. They can start `src/server/daemon/index.ts` with the CLI environment and log to `$BIFF_DATA_DIR/daemon.log`, taking the port before systemd can reclaim it.
- Browser local storage is origin-specific. Server-side SQLite state is shared, but unsent browser drafts and display preferences do not move from localhost to the HTTPS origin automatically. Save important drafts before switching.

## Releases

The service never runs the development checkout. [`biff-deploy`](biff-deploy) builds a **release** from a commit, and [`biff.service`](biff.service) runs whichever release `current` points to:

```text
~/.local/share/biff/
  inbox.sqlite             live database (WAL mode)
  releases/<sha>/          `git archive` of one commit, with node_modules and dist built inside it
  current -> releases/<sha>
  backups/<time>-before-deploy-<sha>/inbox.sqlite
```

Editing, switching branches, or running `bun run build` in `/home/stephen/other/biff` therefore never changes what the browser loads. Only a deploy does.

## Install

Run as **stephen** on sh13. If `~/.config/systemd/user/biff.service` already exists, compare it and merge local changes rather than overwriting it.

```sh
cd /home/stephen/other/biff
install -m 0755 deploy/biff-deploy ~/.local/bin/biff-deploy
install -D -m 0644 deploy/biff.service ~/.config/systemd/user/biff.service
systemd-analyze --user verify ~/.config/systemd/user/biff.service
systemctl --user daemon-reload
biff-deploy
systemctl --user enable biff.service
```

The first `biff-deploy` builds `origin/main`, creates `current`, and starts the service. Nothing else may listen on 4567 at that point: stop a CLI-started daemon first with SIGTERM, after checking with `ss -ltnp 'sport = :4567'` that the PID is this user's Biff.

[`biff.service`](biff.service) is specific to this host. It runs Bun in the foreground, restarts after failure, and sets `BIFF_DATA_DIR` explicitly so systemd's environment cannot select a new database. Logs go to the journal (`journalctl --user -u biff.service`), not `daemon.log`.

The unit's explicit PATH includes `~/.bun/bin`, mise shims, `~/.local/bin`, and system binaries for Bun, `gh`, and `jj`; user services do not read shell profiles. Confirm these remain valid after tool upgrades. The service uses this user's normal GitHub CLI authentication; carry over custom `GH_CONFIG_DIR` or token settings explicitly, and never commit tokens to the unit file.

Enable lingering so the service starts at boot **before login** and survives logout. This is an explicit administrator action:

```sh
sudo loginctl enable-linger stephen
loginctl show-user stephen -p Linger
```

Lingering does not unlock a desktop keyring. If `gh` credentials are only available after interactive login, arrange unattended credential access separately. Do not run Biff itself with sudo.

## Deploy and roll back

```sh
biff-deploy            # fetch and deploy origin/main
biff-deploy <revision> # deploy another commit deliberately, such as a branch under test
```

A deploy:

1. Resolves the revision to a commit and builds it once in `releases/<sha>` (`bun install --frozen-lockfile`, then `bun run build`). A failed build leaves the live release untouched.
2. Backs up the database with SQLite's online `.backup` when the release changes `src/server/database/migrations.ts` (`server/migrations.ts` before the folder move). Ordinary deploys skip this, because the database is large. After each backup it keeps only the five newest in `backups/`.
3. Switches `current` atomically and restarts the service.
4. Waits for `/api/health`: up to ten minutes when the release changes migrations, because the daemon migrates before it listens and rewriting saved snapshots can take minutes; otherwise 30 seconds.
5. If it never answers, `current` goes back to the previous release and the service restarts on it. The one exception: when the database is already at a migration the previous release doesn't know, old code can't run on it. The script then leaves the new release in place and prints how to undo it by hand: stop the service, restore that deploy's backup, then deploy the previous release.
6. Keeps the three newest releases, never deleting the live or previous one.

To roll back by hand, deploy the earlier commit (`biff-deploy <sha>`); a retained release is reused without rebuilding. Migrations only move forward, so after a deploy that changed them, roll back the database from that deploy's backup too.

After a deploy, refresh open browser tabs; the app does not hot-reload. Use `biff-deploy` or `systemctl --user restart biff.service`, never `bun start` or a second daemon against the same database.

SQLite uses WAL mode: **never delete `inbox.sqlite`, `inbox.sqlite-wal`, or `inbox.sqlite-shm`, or copy only the main file while the service runs**. Use `sqlite3 inbox.sqlite ".backup '<file>'"` for a manual backup, and keep backups private, because they contain source excerpts and review data.

## Database schema upgrades

`src/server/database/schema.ts` creates the version-19 baseline for new databases. The sole deployed database has already applied versions 1–19, so their upgrade bodies were removed; the existing `schema_migrations` records remain intact.

Add future upgrades to `src/server/database/migrations.ts`, starting at version 20. Each upgrade and its version record commit in one transaction; completed versions are skipped on restart. Keep the baseline fixed when adding an upgrade so both new and existing databases run it.

Backups older than version 19 must first be opened with commit `00040252`, which still contains the historical upgrades, before running the current application.

## Verify the network path

On sh13:

```sh
ss -ltnp 'sport = :4567'
curl --fail-with-body http://127.0.0.1:4567/api/health
curl --fail-with-body http://127.0.0.1:4567/api/health -H 'Host: biff.draconian.app' -H 'Origin: https://biff.draconian.app'
curl -i http://127.0.0.1:4567/api/health -H 'Host: hostile.example'
curl -i http://127.0.0.1:4567/api/health -H 'Host: biff.draconian.app' -H 'Origin: https://hostile.example'
curl -i http://127.0.0.1:4567/api/health -H 'Host: biff.draconian.app' -H 'Sec-Fetch-Site: cross-site'
```

Expect a listener only on `127.0.0.1:4567`, two successful health responses, and three **403** responses. The backend-hop checks do not prove that the network is restricted.

From an authorized Tailscale client, verify the complete TLS/proxy path without depending on a DNS change:

```sh
curl --fail-with-body --resolve biff.draconian.app:443:100.70.106.46 https://biff.draconian.app/api/health
```

Open `https://biff.draconian.app` in that client's browser once its existing DNS resolves correctly. Verify registered working copies and saved review state. Also verify an unauthorized Tailscale device/user cannot reach TCP 443 and that the site is not reachable over public/LAN interfaces. DNS, Caddy/certificate management, firewall changes, and Tailscale policy changes are separate administrator tasks; these instructions do not apply them.
