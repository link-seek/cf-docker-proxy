const CUSTOM_DOMAIN = "linkseek.net.cn";
const MODE = "production";
const TARGET_UPSTREAM = "";
addEventListener("fetch", (event) => {
  event.passThroughOnException();
  event.respondWith(handleRequest(event.request));
});

const dockerHub = "https://registry-1.docker.io";

const routes = {
  // production
  ["docker." + CUSTOM_DOMAIN]: dockerHub,
  ["quay." + CUSTOM_DOMAIN]: "https://quay.io",
  ["gcr." + CUSTOM_DOMAIN]: "https://gcr.io",
  ["k8s-gcr." + CUSTOM_DOMAIN]: "https://k8s.gcr.io",
  ["k8s." + CUSTOM_DOMAIN]: "https://registry.k8s.io",
  ["ghcr." + CUSTOM_DOMAIN]: "https://ghcr.io",
  ["cloudsmith." + CUSTOM_DOMAIN]: "https://docker.cloudsmith.io",
  ["ecr." + CUSTOM_DOMAIN]: "https://public.ecr.aws",

  // staging
  ["docker-staging." + CUSTOM_DOMAIN]: dockerHub,
};

function routeByHosts(host) {
  if (host in routes) {
    return routes[host];
  }
  if (MODE == "debug") {
    return TARGET_UPSTREAM;
  }
  return "";
}

async function handleRequest(request) {
  const url = new URL(request.url);
  if (url.pathname == "/") {
    return Response.redirect(url.protocol + "//" + url.host + "/v2/", 301);
  }
  const upstream = routeByHosts(url.hostname);
  if (upstream === "") {
    return new Response(
      JSON.stringify({
        routes: routes,
      }),
      {
        status: 404,
      }
    );
  }
  const isDockerHub = upstream == dockerHub;
  const authorization = request.headers.get("Authorization");
  if (url.pathname == "/v2/") {
    const newUrl = new URL(upstream + "/v2/");
    const headers = new Headers();
    if (authorization) {
      headers.set("Authorization", authorization);
    }
    const v2Init = { method: "GET", headers: headers, redirect: "follow" };
    if (!authorization && !request.headers.get("Range")) {
      v2Init.cf = { cacheTtl: 60, cacheEverything: true };
    }
    const resp = await fetch(newUrl.toString(), v2Init);
    if (resp.status === 401) {
      return responseUnauthorized(url);
    }
    return resp;
  }
  // get token
  if (url.pathname == "/v2/auth") {
    const newUrl = new URL(upstream + "/v2/");
    const resp = await fetch(newUrl.toString(), {
      method: "GET",
      redirect: "follow",
    });
    if (resp.status !== 401) {
      return resp;
    }
    const authenticateStr = resp.headers.get("WWW-Authenticate");
    if (authenticateStr === null) {
      return resp;
    }
    const wwwAuthenticate = parseAuthenticate(authenticateStr);
    let scope = url.searchParams.get("scope");
    // autocomplete repo part into scope for DockerHub library images
    // Example: repository:busybox:pull => repository:library/busybox:pull
    if (scope && isDockerHub) {
      let scopeParts = scope.split(":");
      if (scopeParts.length == 3 && !scopeParts[1].includes("/")) {
        scopeParts[1] = "library/" + scopeParts[1];
        scope = scopeParts.join(":");
      }
    }
    return await fetchToken(wwwAuthenticate, scope, authorization);
  }
  // redirect for DockerHub library images
  // Example: /v2/busybox/manifests/latest => /v2/library/busybox/manifests/latest
  if (isDockerHub) {
    const pathParts = url.pathname.split("/");
    if (pathParts.length == 5) {
      pathParts.splice(2, 0, "library");
      const redirectUrl = new URL(url);
      redirectUrl.pathname = pathParts.join("/");
      return Response.redirect(redirectUrl, 301);
    }
  }
  // filter hop-by-hop headers
  const fwdHeaders = new Headers();
  const HOP = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailers','transfer-encoding','upgrade','host','cf-connecting-ip','cf-ray','cf-visitor','cf-ipcountry','cf-request-id','cdn-loop','cf-worker']);
  for (const [k,v] of request.headers) {
    if (!HOP.has(k.toLowerCase())) fwdHeaders.set(k, v);
  }

  // cache policy
  let cacheTtl = 0;
  if (request.method === 'GET' && !authorization && !request.headers.get('Range')) {
    if (url.pathname.includes('/blobs/')) cacheTtl = 86400;
    else if (url.pathname.includes('/manifests/')) cacheTtl = 300;
    else cacheTtl = 60;
  }

  // foward requests
  const newUrl = new URL(upstream + url.pathname);
  const newReqInit = {
    method: request.method,
    headers: fwdHeaders,
    redirect: isDockerHub ? "manual" : "follow",
    body: request.body,
  };
  if (cacheTtl > 0) {
    newReqInit.cf = { cacheTtl: cacheTtl, cacheEverything: true };
  }
  const newReq = new Request(newUrl, newReqInit);
  let resp = await fetch(newReq);
  if (resp.status == 401) {
    return responseUnauthorized(url);
  }
  // retry once on 5xx for GET
  if (request.method === 'GET' && resp.status >= 500 && resp.status < 600) {
    resp = await fetch(newReq);
    if (resp.status == 401) return responseUnauthorized(url);
  }
  // handle dockerhub blob redirect manually
  if (isDockerHub && resp.status == 307) {
    const location = new URL(resp.headers.get("Location"));
    const redirectResp = await fetch(location.toString(), {
      method: "GET",
      redirect: "follow",
      cf: cacheTtl > 0 ? { cacheTtl: cacheTtl, cacheEverything: true } : undefined,
    });
    return redirectResp;
  }
  return resp;
}

function parseAuthenticate(authenticateStr) {
  // sample: Bearer realm="https://auth.ipv6.docker.com/token",service="registry.docker.io"
  // match strings after =" and before "
  const re = /(?<=\=")(?:\\.|[^"\\])*(?=")/g;
  const matches = authenticateStr.match(re);
  if (matches == null || matches.length < 2) {
    throw new Error(`invalid Www-Authenticate Header: ${authenticateStr}`);
  }
  return {
    realm: matches[0],
    service: matches[1],
  };
}

async function fetchToken(wwwAuthenticate, scope, authorization) {
  // Cache anonymous tokens in CF Cache (hammal-style) to avoid repeated auth.docker.io calls
  const cacheKeyUrl = "https://docker-token-cache.internal/" + encodeURIComponent(wwwAuthenticate.realm + "|" + wwwAuthenticate.service + "|" + (scope || ""));
  const cacheKey = new Request(cacheKeyUrl);
  if (!authorization) {
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const url = new URL(wwwAuthenticate.realm);
  if (wwwAuthenticate.service.length) {
    url.searchParams.set("service", wwwAuthenticate.service);
  }
  if (scope) {
    url.searchParams.set("scope", scope);
  }
  const headers = new Headers();
  if (authorization) {
    headers.set("Authorization", authorization);
  }
  const tokenInit = { method: "GET", headers: headers };
  if (!authorization) {
    tokenInit.cf = { cacheTtl: 60, cacheEverything: true };
  }
  const resp = await fetch(url, tokenInit);

  if (!authorization && resp.status === 200) {
    const toCache = new Response(resp.clone().body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: new Headers(resp.headers),
    });
    toCache.headers.set("Cache-Control", "public, max-age=60");
    // fire-and-forget
    caches.default.put(cacheKey, toCache).catch(() => {});
  }
  return resp;
}

function responseUnauthorized(url) {
  const headers = new Headers();
  if (MODE == "debug") {
    headers.set(
      "Www-Authenticate",
      `Bearer realm="http://${url.host}/v2/auth",service="cloudflare-docker-proxy"`
    );
  } else {
    headers.set(
      "Www-Authenticate",
      `Bearer realm="https://${url.hostname}/v2/auth",service="cloudflare-docker-proxy"`
    );
  }
  return new Response(JSON.stringify({ message: "UNAUTHORIZED" }), {
    status: 401,
    headers: headers,
  });
}
