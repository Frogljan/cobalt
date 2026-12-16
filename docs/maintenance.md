# Fork Architecture, GHCR Deployment & Maintenance Runbook

This document covers the security hardening, GHCR CI/CD pipeline, reverse-proxy deployment model, and ongoing maintenance workflow for this `cobalt` fork.

---

## 1. Key Changes Over Upstream `imputnet/cobalt`

### Security & Hardening
- **Dependencies:** updated API and Web dependencies with `pnpm.overrides` (`proxy-addr >= 2.0.8`, `cookie >= 0.7.0`); production dependencies are audited automatically via `pnpm audit --prod --audit-level=high`.
- **SSRF protection ([ssrf.js](../api/src/security/ssrf.js)):**
  - Enforces `http:`/`https:` schemes and blocks loopback, private, link-local, and CGNAT IP ranges.
  - Uses a custom `safeLookup` in `undici.Agent` to mitigate DNS rebinding (TOCTOU).
  - Follows redirects manually with per-hop SSRF validation, strips `Authorization`/`Proxy-Authorization`/`Cookie` on cross-origin redirects, clears `body` on `POST -> GET` redirects, strips `Location` from `/itunnel` responses, and sets `maxRedirections: 0` in `proxy.js`.
  - Validates and rewrites all HLS playlist URIs (including `#EXT-X-KEY`, `sessionKeyList`, subtitles, and closed captions).
- **Cryptography & Auth:**
  - Constant-time signature/HMAC comparison (`crypto.timingSafeEqual`) in [jwt.js](../api/src/security/jwt.js) and [manage.js](../api/src/stream/manage.js).
  - Normalized IPv4-mapped IPv6 matching (`ip.process(req.ip)`) in [api-keys.js](../api/src/security/api-keys.js).
  - Configurable `TRUST_PROXY` env variable (defaults to `loopback,uniquelocal`).
- **FFmpeg:**
  - Uses Alpine system `ffmpeg` (`USE_SYSTEM_FFMPEG=1`), restricts protocols via `-protocol_whitelist http,https,tcp,tls,pipe,crypto`, and auto-detects `-extension_picky 0` support for HLS inputs.
- **Supply-Chain Hardening:**
  - Enforces `--ignore-scripts` in [Dockerfile](../Dockerfile), [Dockerfile.web](../Dockerfile.web), and CI workflows; rebuilds **only `isolated-vm`** with a build-time smoke test.
  - Pulls base images from official non-Docker-Hub mirrors (`public.ecr.aws/docker/library/node:24-alpine` and `ghcr.io/nginx/nginx-unprivileged:1.27-alpine`) to avoid Docker Hub `429` rate limits.
  - Enforces a 7-day `cooldown` in [dependabot.yml](../.github/dependabot.yml).

### Service & API Updates
- Updated `youtubei.js` (`^18.0.0`), added `googlevideo` (`youtube-onesie.js`), YouTube Posts support, automatic player refresh on `403`/bot checks with single-flight protection.
- Selectively ported verified fixes for **YouTube, Instagram, TikTok, Twitter/X, and Pinterest** (excluding unsafe upstream/fork hacks).
- Added proper `HEAD /tunnel` handling, `HTTP_MAX_HEADER_SIZE` (minimum 32 KiB), and a universal `cobalt-web` container with runtime `WEB_DEFAULT_API` injection ([web-entrypoint.sh](../docker/web-entrypoint.sh)).

---

## 2. CI/CD & GHCR Publishing

On pushes to `main` (and manual `workflow_dispatch`), GitHub Actions runs:
1. **[Run tests](../.github/workflows/test.yml)** — lockfile verification (`--ignore-scripts`), `web` typecheck + build, and live `api` smoke test on Node 24.
2. **[Security & Dependency Audit](../.github/workflows/security-audit.yml)** — `pnpm audit --prod --audit-level=high` (also runs weekly on Mondays).
3. **[CodeQL](../.github/workflows/codeql.yml)** — static security analysis (v4).
4. **[Build and publish GHCR images](../.github/workflows/ghcr.yml)** — gated by `audit`, builds and publishes native `linux/amd64` images:
   - `ghcr.io/<owner>/cobalt-api:latest` (+ `:sha-<commit>`, `:<version>`)
   - `ghcr.io/<owner>/cobalt-web:latest` (+ `:sha-<commit>`, `:<version>`)
5. **[Run service tests](../.github/workflows/test-services.yml)** — extractor test matrix (on `api/**` changes and weekly on Mondays).

> **Testing without overwriting `:latest`:** push to a temporary branch (`git push origin main:test-build`). The `latest` and `<version>` tags are published **only** from the default branch (`main`).

---

## 3. Server Deployment (Kept Outside This Repository)

Keep host-specific `docker-compose` files, `.env` files, reverse-proxy configs, and secrets outside this public repository (in a private infra repo, with `.env*` and `cookies.json` kept local on the server at mode `600` or encrypted with SOPS/age).

### Standalone Compose Stack (GHCR)
See [docker-compose.example.yml](../docker-compose.example.yml) and [.env.example](../.env.example).

When running alongside an existing `docker-compose.yml`, use a dedicated compose file, project name (`-p cobalt`), and separate env file (`.env.cobalt`):

```bash
docker compose -p cobalt -f docker-compose-cobalt.yml --env-file .env.cobalt pull
docker compose -p cobalt -f docker-compose-cobalt.yml --env-file .env.cobalt up -d
```

### Reverse Proxy (Nginx) Guidelines
1. **Mount the API at the root `/` of its own subdomain** (not under `/api/`), since `/tunnel` links resolve against the origin root of `API_URL`.
2. **Bind container ports to `127.0.0.1`** (`API_BIND_ADDR=127.0.0.1`, `WEB_BIND_ADDR=127.0.0.1`) when terminating traffic at a local reverse proxy.
3. **Disable proxy buffering and raise timeouts for the API location:**
   ```nginx
   location / {
       proxy_pass http://127.0.0.1:9000;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Real-IP $remote_addr;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;

       proxy_buffering off;
       proxy_request_buffering off;
       proxy_read_timeout 300s;
   }
   ```
4. **Filesystem isolation:** `cobalt` streams media directly without writing downloads to server disk, so no host downloads directory needs to be mounted (`read_only: true`).

---

## 4. Ongoing Maintenance Routine

### Configure Read-Only Remotes (once per workstation)
```bash
git remote add upstream https://github.com/imputnet/cobalt.git
git remote set-url --push upstream no_push

git remote add zimp https://github.com/zImPatrick/cobalt.git
git remote set-url --push zimp no_push
```

### Dependency Updates (weekly / monthly)
1. Wait for the **Dependabot** PR (after its 7-day cooldown).
2. Verify `Run tests`, `Security & Dependency Audit`, and `CodeQL` pass.
3. Merge the PR and wait for **Build and publish GHCR images** to finish.
4. Update the containers on the server:
   ```bash
   docker compose -p cobalt -f docker-compose-cobalt.yml --env-file .env.cobalt pull
   docker compose -p cobalt -f docker-compose-cobalt.yml --env-file .env.cobalt up -d
   ```

### Fixing a Broken Service Extractor
1. Fetch remote histories without touching your branch:
   ```bash
   git fetch upstream
   git fetch zimp
   ```
2. Inspect recent commits for the specific service:
   ```bash
   git log --oneline main..zimp/meowing.de -- api/src/processing/services/<service>.js
   ```
3. **Audit the diff before porting** (`git show <commit>`) — check for `eval`/`new Function`, SSRF, unbounded loops, and unnecessary dependencies.
4. Apply the verified fix (`git cherry-pick <commit>` or manual port).
5. Test via a temporary branch (`git push origin main:test-build`), then push to `main` and pull the updated GHCR image on the server.

### Instant Rollback
Every GHCR build is tagged with an immutable `:sha-<short_sha>`. To roll back immediately, pin `image:` in your compose file from `:latest` to `:sha-<previous_commit>` and run `up -d`.
