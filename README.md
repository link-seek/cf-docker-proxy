# cf-docker-proxy

Multi-registry proxy on Cloudflare Workers: Docker Hub, GHCR, Quay, GCR, etc. Based on [ciiiii/cloudflare-docker-proxy](https://github.com/ciiiii/cloudflare-docker-proxy) (MIT).

## Deploy

```bash
npm i -g wrangler
wrangler login
wrangler deploy
```

## Usage

Configure Docker daemon (`/etc/docker/daemon.json`):

```json
{
  "registry-mirrors": ["https://docker.linkseek.net.cn"]
}
```

Or pull directly:

```bash
docker pull docker.linkseek.net.cn/library/nginx:latest
docker pull ghcr.linkseek.net.cn/owner/image:tag
```

## CI / CD

GitHub Actions deploys on push to `main`. Required secrets:
- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
- `CF_ROUTE_TOKEN` / `CF_PARENT_TOKEN` (optional, for route binding)

Route binding targets: `docker.linkseek.net.cn`, `ghcr.linkseek.net.cn`.
