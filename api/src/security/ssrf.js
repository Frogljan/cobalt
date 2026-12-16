import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { Agent, request as undiciRequest } from "undici";
import { env } from "../config.js";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const BLOCKED_HOSTNAMES = new Set([
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "metadata.google.internal",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
    "authorization",
    "proxy-authorization",
    "cookie",
]);

export function isPrivateIP(ipStr) {
    try {
        const cleaned = ipStr.replace(/^\[|\]$/g, "");
        const parsed = ipaddr.process(cleaned);
        return parsed.range() !== "unicast";
    } catch {
        return true;
    }
}

export function isSafeExternalURL(urlInput) {
    let url;
    try {
        url = urlInput instanceof URL ? urlInput : new URL(urlInput);
    } catch {
        return false;
    }

    if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
        return false;
    }

    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!hostname) return false;

    if (
        BLOCKED_HOSTNAMES.has(hostname) ||
        hostname.endsWith(".localhost") ||
        hostname.endsWith(".local") ||
        hostname.endsWith(".internal")
    ) {
        return false;
    }

    const bareHost = hostname.replace(/^\[|\]$/g, "");
    if (ipaddr.isValid(bareHost)) {
        return !isPrivateIP(bareHost);
    }

    return true;
}

function matchesNoProxy(hostname) {
    const noProxyRaw = process.env.NO_PROXY || process.env.no_proxy || "";
    if (!noProxyRaw) return false;

    const host = hostname.toLowerCase().replace(/\.$/, "");
    for (const rawEntry of noProxyRaw.split(",")) {
        const entry = rawEntry.trim().toLowerCase().replace(/:\d+$/, "");
        if (!entry) continue;
        if (entry === "*") return true;
        const normalized = entry.replace(/^\./, "");
        if (host === normalized || host.endsWith(`.${normalized}`)) {
            return true;
        }
    }
    return false;
}

function isRoutedViaExternalProxy(url) {
    if (matchesNoProxy(url.hostname)) {
        return false;
    }

    if (env.externalProxy) {
        return true;
    }

    if (url.protocol === "https:") {
        return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
    }

    if (url.protocol === "http:") {
        return Boolean(process.env.HTTP_PROXY || process.env.http_proxy);
    }

    return false;
}

// Custom DNS lookup that validates resolved IP(s) at socket connect time,
// preventing DNS rebinding (TOCTOU) between preflight check and TCP connect.
function safeLookup(hostname, options, callback) {
    const opts = typeof options === "function" ? {} : (options || {});
    const cb = typeof options === "function" ? options : callback;

    dns.lookup(hostname, { ...opts, all: true, verbatim: true }, (err, addresses) => {
        if (err) return cb(err);
        if (!addresses?.length || addresses.some(a => isPrivateIP(a.address))) {
            return cb(new Error("Blocked private resolved IP address"));
        }

        if (opts.all) {
            return cb(null, addresses);
        }

        const first = addresses[0];
        return cb(null, first.address, first.family);
    });
}

let cachedSafeAgent = null;
let cachedSafeAgentMaxHeaderSize = null;

function getSafeAgent() {
    if (!cachedSafeAgent || cachedSafeAgentMaxHeaderSize !== env.httpMaxHeaderSize) {
        cachedSafeAgentMaxHeaderSize = env.httpMaxHeaderSize;
        cachedSafeAgent = new Agent({
            maxHeaderSize: env.httpMaxHeaderSize,
            connect: {
                lookup: safeLookup,
            },
        });
    }
    return cachedSafeAgent;
}

export async function assertSafeExternalURL(urlInput) {
    if (!isSafeExternalURL(urlInput)) {
        throw new Error("Blocked unsafe external URL");
    }

    const url = urlInput instanceof URL ? urlInput : new URL(urlInput);
    if (isRoutedViaExternalProxy(url)) {
        return;
    }

    const bareHost = url.hostname.replace(/^\[|\]$/g, "");
    if (ipaddr.isValid(bareHost)) {
        return;
    }

    let records;
    try {
        records = await dnsPromises.lookup(bareHost, { all: true, verbatim: true });
    } catch {
        throw new Error("Failed to resolve external hostname");
    }

    if (!records?.length || records.some(r => isPrivateIP(r.address))) {
        throw new Error("Blocked private resolved IP address");
    }
}

function stripSensitiveHeaders(headers) {
    if (!headers) return;
    for (const key of Object.keys(headers)) {
        if (SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
            delete headers[key];
        }
    }
}

export async function safeRequest(urlInput, options = {}) {
    const { maxRedirections = 0, ...requestOptions } = options;
    let currentUrl = urlInput instanceof URL ? urlInput.toString() : String(urlInput);
    let currentHeaders = requestOptions.headers ? { ...requestOptions.headers } : undefined;
    let currentMethod = requestOptions.method;
    let currentBody = requestOptions.body;

    for (let redirects = 0; redirects <= maxRedirections; redirects++) {
        await assertSafeExternalURL(currentUrl);

        const parsedUrl = new URL(currentUrl);
        const dispatcher =
            requestOptions.dispatcher ??
            (isRoutedViaExternalProxy(parsedUrl) ? undefined : getSafeAgent());

        const response = await undiciRequest(currentUrl, {
            ...requestOptions,
            dispatcher,
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            maxRedirections: 0,
        });

        const location = response.headers?.location;
        if (REDIRECT_STATUSES.has(response.statusCode) && location) {
            await response.body.dump().catch(() => {});

            if (redirects >= maxRedirections) {
                throw new Error("Too many redirections");
            }

            const prevOrigin = parsedUrl.origin;
            const nextUrl = new URL(
                Array.isArray(location) ? location[0] : location,
                currentUrl
            );

            if (nextUrl.origin !== prevOrigin) {
                stripSensitiveHeaders(currentHeaders);
            }

            if (
                response.statusCode === 303 ||
                ((response.statusCode === 301 || response.statusCode === 302) &&
                    currentMethod === "POST")
            ) {
                currentMethod = "GET";
                currentBody = undefined;
            }

            currentUrl = nextUrl.toString();
            continue;
        }

        response.finalUrl = currentUrl;
        return response;
    }

    throw new Error("Too many redirections");
}
