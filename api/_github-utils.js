'use strict';

const GitHubUrlUtils = require('../js/utils/GitHubUrlUtils.js');

const UPSTREAM_TIMEOUT_MS = 10000;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_PROXY_BYTES = 4 * 1024 * 1024;
const ALLOWED_UPSTREAM_HOSTS = new Set(['raw.githubusercontent.com', 'api.github.com']);

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getGitHubHeaders(extra = {}) {
    const headers = {
        'User-Agent': 'HTML-Previewer-Vercel-Proxy/1.0',
        ...extra
    };
    const token = process.env.GITHUB_TOKEN;
    if (token && typeof token === 'string' && token.trim()) {
        headers.Authorization = `Bearer ${token.trim()}`;
    }
    return headers;
}

function assertAllowedUpstreamUrl(urlString) {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'https:' || !ALLOWED_UPSTREAM_HOSTS.has(parsed.hostname.toLowerCase())) {
        throw new Error('Blocked disallowed upstream host.');
    }
    return parsed.toString();
}

async function fetchUpstream(urlString, options = {}) {
    const safeUrl = assertAllowedUpstreamUrl(urlString);
    const controller = new AbortController();
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : UPSTREAM_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const fetchInit = {
            method: options.method || 'GET',
            headers: getGitHubHeaders(options.headers || {}),
            signal: controller.signal,
            redirect: 'follow'
        };
        if (options.cache) {
            fetchInit.cache = options.cache;
        }
        const response = await fetch(safeUrl, fetchInit);

        // Verify redirects did not leave allowed GitHub origins
        if (response.url) {
            const finalParsed = new URL(response.url);
            if (!ALLOWED_UPSTREAM_HOSTS.has(finalParsed.hostname.toLowerCase())) {
                throw new Error('Upstream redirected to an untrusted host.');
            }
        }
        return response;
    } finally {
        clearTimeout(timer);
    }
}

async function readResponseWithLimit(response, maxBytes) {
    const body = response && response.body;
    if (body && typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let totalBytes = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                totalBytes += chunk.byteLength;
                if (totalBytes > maxBytes) {
                    try { await reader.cancel(); } catch (_err) {}
                    return { exceeded: true, buffer: null, totalBytes };
                }
                chunks.push(chunk);
            }
            return { exceeded: false, buffer: Buffer.concat(chunks, totalBytes), totalBytes };
        } catch (err) {
            try { await reader.cancel(); } catch (_cancelErr) {}
            throw err;
        }
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
        return { exceeded: true, buffer: null, totalBytes: buffer.byteLength };
    }
    return { exceeded: false, buffer, totalBytes: buffer.byteLength };
}

function isRateLimitedResponse(response) {
    if (!response) return false;
    if (response.status === 429) return true;
    if (response.status === 403) {
        const remaining = response.headers.get('x-ratelimit-remaining');
        const retryAfter = response.headers.get('retry-after');
        if (remaining === '0' || retryAfter) return true;
    }
    return false;
}

function buildRateLimitError(response) {
    const resetHeader = response?.headers?.get('x-ratelimit-reset');
    const retryAfter = response?.headers?.get('retry-after');
    let resetAt = null;
    let waitHint = 'Please wait a moment and try again.';

    if (resetHeader && /^\d+$/.test(resetHeader)) {
        const resetMs = Number(resetHeader) * 1000;
        if (resetMs > Date.now()) {
            resetAt = new Date(resetMs).toISOString();
            const mins = Math.max(1, Math.ceil((resetMs - Date.now()) / 60000));
            waitHint = `Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
        }
    } else if (retryAfter && /^\d+$/.test(retryAfter)) {
        const secs = Number(retryAfter);
        waitHint = `Try again in about ${secs} second${secs === 1 ? '' : 's'}.`;
    }

    return {
        status: 429,
        code: 'RATE_LIMITED',
        error: `GitHub rate limit reached. ${waitHint}`,
        resetAt
    };
}

function buildNotFoundError(owner, repo) {
    const hasToken = Boolean(process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim());
    return {
        status: 404,
        code: 'PRIVATE_OR_NOT_FOUND',
        error: hasToken
            ? `Could not find that file in ${owner}/${repo}. Verify the branch name and file path exist and are accessible.`
            : `Could not find that file in ${owner}/${repo}. Double-check the branch and path — private repositories cannot be previewed without a configured GitHub token.`
    };
}

function mapUpstreamStatusError(response, owner, repo) {
    if (isRateLimitedResponse(response)) {
        return buildRateLimitError(response);
    }
    if (response.status === 401 || response.status === 403) {
        return {
            status: 403,
            code: 'ACCESS_DENIED',
            error: `Access denied by GitHub for ${owner}/${repo}. Private repositories require server-side authentication.`
        };
    }
    if (response.status === 404) {
        return buildNotFoundError(owner, repo);
    }
    return {
        status: 502,
        code: 'UPSTREAM_ERROR',
        error: `GitHub returned HTTP ${response.status}. Please try again shortly.`
    };
}

function prefixRootRelativeUrl(urlValue, basePrefix) {
    if (typeof urlValue !== 'string') return urlValue;
    const trimmed = urlValue.trim();
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return urlValue;
    if (trimmed.startsWith(basePrefix)) return urlValue;
    const leadingWs = urlValue.match(/^\s*/)[0];
    const trailingWs = urlValue.match(/\s*$/)[0];
    return `${leadingWs}${basePrefix}${trimmed.slice(1)}${trailingWs}`;
}

function rewriteCssUrls(cssContent, basePrefix) {
    if (typeof cssContent !== 'string' || !cssContent) return cssContent;

    const comments = [];
    let prefix = '\uE002CSS_CMT_';
    while (cssContent.includes(prefix)) prefix += '_';

    let out = cssContent.replace(/\/\*[\s\S]*?\*\//g, (match) => {
        const token = `${prefix}${comments.length}__`;
        comments.push(match);
        return token;
    });

    // @import "/path.css" or @import '/path.css'
    out = out.replace(/(@import\s+)(["'])(\/(?!\/)[^"']+)\2/gi, (match, lead, quote, path) => {
        if (path.startsWith(basePrefix)) return match;
        return `${lead}${quote}${basePrefix}${path.slice(1)}${quote}`;
    });

    // url(/path), url("/path"), url('/path')
    out = out.replace(/url\(\s*(["']?)(\/(?!\/)[^"')]+)\1\s*\)/gi, (match, quote, path) => {
        if (path.startsWith(basePrefix)) return match;
        const q = quote || '"';
        return `url(${q}${basePrefix}${path.slice(1)}${q})`;
    });

    if (comments.length === 0) return out;
    const restorePattern = new RegExp(`${prefix}(\\d+)__`, 'g');
    return out.replace(restorePattern, (m, idx) => comments[Number(idx)] ?? m);
}

/**
 * Masks JS comments, string literals, template literals, and regex literals so
 * import/export rewriting never mutates embedded code strings or documentation text.
 */
function rewriteJsImports(jsContent, basePrefix) {
    if (typeof jsContent !== 'string' || !jsContent) return jsContent;

    const src = jsContent;
    const len = src.length;
    const codeParts = [];
    const saved = [];
    let prefix = '\uE003JS_LIT_';
    while (src.includes(prefix)) prefix += '_';

    const saveLiteral = (raw) => {
        const token = `${prefix}${saved.length}__`;
        saved.push(raw);
        codeParts.push(token);
    };

    const isIdentChar = (ch) => /[A-Za-z0-9_$]/.test(ch);
    const regexPrevKeywords = new Set(['return', 'case', 'throw', 'delete', 'void', 'typeof', 'yield', 'await', 'in', 'of', 'new', 'else', 'do']);
    let lastSigChar = '';
    let lastWord = '';
    let i = 0;

    while (i < len) {
        const ch = src[i];
        const next = src[i + 1];

        // Single-line comment
        if (ch === '/' && next === '/') {
            const start = i;
            i += 2;
            while (i < len && src[i] !== '\n' && src[i] !== '\r') i += 1;
            saveLiteral(src.slice(start, i));
            continue;
        }

        // Block comment
        if (ch === '/' && next === '*') {
            const start = i;
            i += 2;
            while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
            if (i < len) i += 2;
            saveLiteral(src.slice(start, i));
            continue;
        }

        // Quoted string
        if (ch === '"' || ch === "'") {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < len) {
                if (src[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (src[i] === quote) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            saveLiteral(src.slice(start, i));
            lastSigChar = quote;
            lastWord = '';
            continue;
        }

        // Template literal (preserve as opaque literal)
        if (ch === '`') {
            const start = i;
            i += 1;
            while (i < len) {
                if (src[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (src[i] === '`') {
                    i += 1;
                    break;
                }
                i += 1;
            }
            saveLiteral(src.slice(start, i));
            lastSigChar = '`';
            lastWord = '';
            continue;
        }

        // Regex literal heuristic
        if (
            ch === '/'
            && (!lastSigChar
                || '(=,[!?:;{}&|^~+-*%<>'.includes(lastSigChar)
                || regexPrevKeywords.has(lastWord))
        ) {
            const start = i;
            i += 1;
            let inCharClass = false;
            while (i < len && src[i] !== '\n' && src[i] !== '\r') {
                if (src[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (src[i] === '[') inCharClass = true;
                else if (src[i] === ']') inCharClass = false;
                else if (src[i] === '/' && !inCharClass) {
                    i += 1;
                    while (i < len && /[a-z]/i.test(src[i])) i += 1;
                    break;
                }
                i += 1;
            }
            saveLiteral(src.slice(start, i));
            lastSigChar = '/';
            lastWord = '';
            continue;
        }

        codeParts.push(ch);
        if (!/\s/.test(ch)) {
            lastSigChar = ch;
            if (isIdentChar(ch)) {
                lastWord += ch;
            } else {
                lastWord = '';
            }
        }
        i += 1;
    }

    const tokenRef = new RegExp(`^${prefix}(\\d+)__$`);
    const rewriteTokenSpecifier = (tok) => {
        const tm = tok.match(tokenRef);
        if (!tm) return tok;
        const lit = saved[Number(tm[1])];
        if (!lit || (lit[0] !== '"' && lit[0] !== "'")) return tok;
        const quote = lit[0];
        const inner = lit.slice(1, -1);
        if (!inner.startsWith('/') || inner.startsWith('//') || inner.startsWith(basePrefix)) {
            return tok;
        }
        saved[Number(tm[1])] = `${quote}${basePrefix}${inner.slice(1)}${quote}`;
        return tok;
    };

    const masked = codeParts.join('');
    const litTokRe = `${prefix}\\d+__`;

    // Static import/export ... from '/...' (handles minified `import{a}from'/a.js'` and `export*from'/b.js'`)
    masked.replace(
        new RegExp(`(^|[;\\n\\r{}][ \\t]*)((?:import|export)(?:\\s+(?:type\\s+)?|[ \\t]*[*{])[^;=]*?\\bfrom[ \\t]*)(${litTokRe})`, 'gm'),
        (_m, _lead, _stmt, tok) => {
            rewriteTokenSpecifier(tok);
            return _m;
        }
    );

    // Side-effect import '/...' (also handles minified `import'/a.js'`)
    masked.replace(
        new RegExp(`(^|[;\\n\\r{}][ \\t]*)(import[ \\t]*)(${litTokRe})`, 'gm'),
        (_m, _lead, _stmt, tok) => {
            rewriteTokenSpecifier(tok);
            return _m;
        }
    );

    // Dynamic import('/...')
    masked.replace(
        new RegExp(`\\bimport\\s*\\(\\s*(${litTokRe})\\s*(?:,|\\))`, 'g'),
        (_m, tok) => {
            rewriteTokenSpecifier(tok);
            return _m;
        }
    );

    if (saved.length === 0) return masked;
    const restorePattern = new RegExp(`${prefix}(\\d+)__`, 'g');
    return masked.replace(restorePattern, (m, idx) => saved[Number(idx)] ?? m);
}

function rewriteSrcset(srcsetValue, basePrefix) {
    if (typeof srcsetValue !== 'string' || !srcsetValue.trim()) return srcsetValue;
    const entries = GitHubUrlUtils.splitSrcset(srcsetValue);
    if (entries.length === 0) return srcsetValue;
    return entries.map(({ url, descriptor }) => {
        const rewritten = prefixRootRelativeUrl(url, basePrefix);
        return descriptor ? `${rewritten} ${descriptor}` : rewritten;
    }).join(', ');
}

function buildInjectedRuntimeShim({ owner, repo, ref, filePath, basePrefix, sourceUrl }) {
    const config = {
        owner,
        repo,
        ref,
        filePath,
        basePrefix,
        sourceUrl
    };
    const serializedConfig = JSON.stringify(config)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');

    return `<script data-html-previewer-shim="true">
(function() {
    var CFG = ${serializedConfig};
    var BASE = CFG.basePrefix;
    var PROXY_ORIGIN = "";
    try {
        PROXY_ORIGIN = new URL(BASE, window.location.href).origin;
    } catch (e) {}

    function resolveRepoUrl(value) {
        if (typeof value !== "string") return value;
        var trimmed = value.trim();
        if (!trimmed || /^(?:#|mailto:|tel:|data:|blob:|javascript:)/i.test(trimmed)) return value;
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
            if (trimmed.startsWith(BASE)) return value;
            return BASE + trimmed.slice(1);
        }
        if (PROXY_ORIGIN && /^https?:\\/\\//i.test(trimmed)) {
            try {
                var u = new URL(trimmed);
                if (u.origin === PROXY_ORIGIN && u.pathname.startsWith("/") && !u.pathname.startsWith(BASE) && !u.pathname.startsWith("/api/") && !u.pathname.startsWith("/gh/")) {
                    return u.origin + BASE + u.pathname.slice(1) + u.search + u.hash;
                }
            } catch (e) {}
        }
        return value;
    }

    function resolveSrcset(value) {
        if (typeof value !== "string" || !value.trim()) return value;
        var out = [];
        var i = 0;
        var len = value.length;
        while (i < len) {
            while (i < len && /[\\s,]/.test(value[i])) i += 1;
            if (i >= len) break;
            var url = "";
            while (i < len && !/\\s/.test(value[i])) {
                url += value[i];
                i += 1;
            }
            var desc = "";
            if (url.endsWith(",") && !/^data:/i.test(url)) {
                url = url.replace(/,+$/, "");
            } else {
                while (i < len && /\\s/.test(value[i])) i += 1;
                var dStart = i;
                var depth = 0;
                while (i < len) {
                    var c = value[i];
                    if (c === "(") depth += 1;
                    else if (c === ")" && depth > 0) depth -= 1;
                    else if (c === "," && depth === 0) break;
                    i += 1;
                }
                desc = value.slice(dStart, i).trim();
                if (i < len && value[i] === ",") i += 1;
            }
            if (url) {
                var resolved = resolveRepoUrl(url);
                out.push(desc ? resolved + " " + desc : resolved);
            }
        }
        return out.length ? out.join(", ") : value;
    }

    function resolveCssUrls(value) {
        if (typeof value !== "string" || value.indexOf("url(") === -1) return value;
        return value.replace(/url\\(\\s*(["']?)(\\/(?!\\/)[^"')]+)\\1\\s*\\)/gi, function(match, quote, path) {
            if (path.startsWith(BASE)) return match;
            var q = quote || '"';
            return "url(" + q + BASE + path.slice(1) + q + ")";
        });
    }

    // Opaque-sandbox compatibility: fallback Storage only when native access throws SecurityError
    function createMemoryStorage() {
        var store = Object.create(null);
        return {
            getItem: function(k) { return Object.prototype.hasOwnProperty.call(store, String(k)) ? store[String(k)] : null; },
            setItem: function(k, v) { store[String(k)] = String(v); },
            removeItem: function(k) { delete store[String(k)]; },
            clear: function() { store = Object.create(null); },
            key: function(idx) { var keys = Object.keys(store); return idx >= 0 && idx < keys.length ? keys[idx] : null; },
            get length() { return Object.keys(store).length; }
        };
    }

    ["localStorage", "sessionStorage"].forEach(function(prop) {
        try {
            var s = window[prop];
            var probe = "__gh_preview_probe__";
            s.setItem(probe, "1");
            s.removeItem(probe);
        } catch (err) {
            try {
                var fallback = createMemoryStorage();
                Object.defineProperty(window, prop, {
                    configurable: true,
                    enumerable: true,
                    get: function() { return fallback; }
                });
            } catch (_defErr) {}
        }
    });

    // Opaque-sandbox compatibility: guard history.pushState / replaceState against SecurityError
    var historyWarned = false;
    if (typeof window.history === "object" && window.history) {
        ["pushState", "replaceState"].forEach(function(method) {
            var orig = window.history[method];
            if (typeof orig !== "function") return;
            window.history[method] = function() {
                try {
                    return orig.apply(window.history, arguments);
                } catch (err) {
                    if (!historyWarned) {
                        historyWarned = true;
                        try {
                            console.info("[Preview] history." + method + " is disabled inside the isolated preview sandbox.");
                        } catch (_cErr) {}
                    }
                    return undefined;
                }
            };
        });
    }

    // Intercept fetch for root-relative repo assets
    if (typeof window.fetch === "function") {
        var origFetch = window.fetch;
        window.fetch = function(input, init) {
            try {
                if (typeof input === "string") {
                    input = resolveRepoUrl(input);
                } else if (typeof URL !== "undefined" && input instanceof URL) {
                    var resolved = resolveRepoUrl(input.href);
                    if (resolved !== input.href) input = resolved;
                } else if (typeof Request !== "undefined" && input instanceof Request) {
                    var nextUrl = resolveRepoUrl(input.url);
                    if (nextUrl !== input.url) {
                        input = new Request(nextUrl, input);
                    }
                }
            } catch (e) {}
            return origFetch.call(this, input, init);
        };
    }

    // Intercept XHR for root-relative repo assets
    if (typeof window.XMLHttpRequest === "function") {
        var origOpen = window.XMLHttpRequest.prototype.open;
        window.XMLHttpRequest.prototype.open = function(method, url) {
            try {
                if (typeof url === "string") {
                    url = resolveRepoUrl(url);
                } else if (typeof URL !== "undefined" && url instanceof URL) {
                    url = resolveRepoUrl(url.href);
                }
            } catch (e) {}
            var args = Array.prototype.slice.call(arguments);
            args[1] = url;
            return origOpen.apply(this, args);
        };
    }

    // Intercept dynamic DOM attribute/property updates for root-relative paths
    var urlAttrs = { src: 1, href: 1, poster: 1, action: 1, data: 1, formaction: 1, srcset: 1 };
    var origSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
        var lower = String(name || "").toLowerCase();
        if (urlAttrs[lower] && typeof value === "string") {
            value = lower === "srcset" ? resolveSrcset(value) : resolveRepoUrl(value);
        }
        return origSetAttribute.call(this, name, value);
    };

    function patchUrlProp(proto, prop, isSrcset) {
        try {
            var desc = Object.getOwnPropertyDescriptor(proto, prop);
            if (!desc || !desc.set) return;
            Object.defineProperty(proto, prop, {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get ? function() { return desc.get.call(this); } : undefined,
                set: function(val) {
                    if (typeof val === "string") {
                        val = isSrcset ? resolveSrcset(val) : resolveRepoUrl(val);
                    }
                    return desc.set.call(this, val);
                }
            });
        } catch (e) {}
    }

    patchUrlProp(HTMLImageElement.prototype, "src", false);
    patchUrlProp(HTMLImageElement.prototype, "srcset", true);
    patchUrlProp(HTMLSourceElement.prototype, "src", false);
    patchUrlProp(HTMLSourceElement.prototype, "srcset", true);
    patchUrlProp(HTMLMediaElement.prototype, "src", false);
    patchUrlProp(HTMLVideoElement.prototype, "poster", false);
    patchUrlProp(HTMLLinkElement.prototype, "href", false);
    patchUrlProp(HTMLScriptElement.prototype, "src", false);

    if (typeof CSSStyleDeclaration === "function") {
        var origSetProperty = CSSStyleDeclaration.prototype.setProperty;
        CSSStyleDeclaration.prototype.setProperty = function(prop, val, priority) {
            if (typeof val === "string" && val.indexOf("url(") !== -1) {
                val = resolveCssUrls(val);
            }
            return origSetProperty.call(this, prop, val, priority);
        };
    }

    // Console bridge to parent HTML Previewer modal
    function serializeArg(arg) {
        if (arg instanceof Error) {
            return { message: arg.message, stack: arg.stack, name: arg.name };
        }
        try {
            return JSON.parse(JSON.stringify(arg));
        } catch (e) {
            return String(arg);
        }
    }

    function postConsole(level, args) {
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: "console",
                    level: level,
                    message: Array.prototype.map.call(args, serializeArg)
                }, "*");
            }
        } catch (e) {}
    }

    var origConsole = {};
    ["log", "info", "warn", "error"].forEach(function(level) {
        origConsole[level] = window.console && window.console[level];
        if (window.console && typeof origConsole[level] === "function") {
            window.console[level] = function() {
                postConsole(level, arguments);
                return origConsole[level].apply(window.console, arguments);
            };
        }
    });

    window.addEventListener("error", function(e) {
        if (!e || (e.message === "Script error." && !e.filename)) return;
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: "console",
                    level: "error",
                    message: [{
                        kind: "runtime-error",
                        message: e.message || "Runtime error",
                        source: e.filename || CFG.filePath,
                        line: Number(e.lineno) || 0,
                        column: Number(e.colno) || 0,
                        stack: e.error && e.error.stack ? e.error.stack : "",
                        originType: "external-url"
                    }]
                }, "*");
            }
        } catch (err) {}
    });

    window.addEventListener("unhandledrejection", function(e) {
        var reason = e && e.reason;
        var msg = reason instanceof Error ? reason.message : String(reason || "Unhandled promise rejection");
        postConsole("error", ["Unhandled promise rejection:", msg]);
    });

    // Forward Escape key so users can exit full-page mode even when focus is inside the iframe
    window.addEventListener("keydown", function(e) {
        if (e && e.key === "Escape" && window.parent && window.parent !== window) {
            try {
                window.parent.postMessage({ type: "github-preview-escape" }, "*");
            } catch (_err) {}
        }
    });

    // Notify parent modal of current page metadata (updates on intra-repo navigation)
    function postMeta() {
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: "github-preview-meta",
                    owner: CFG.owner,
                    repo: CFG.repo,
                    ref: CFG.ref,
                    filePath: CFG.filePath,
                    sourceUrl: CFG.sourceUrl,
                    title: document.title || ""
                }, "*");
            }
        } catch (e) {}
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", postMeta, { once: true });
    } else {
        postMeta();
    }
    window.addEventListener("load", postMeta, { once: true });
    window.addEventListener("pageshow", postMeta);
})();
</script>`;
}

function rewriteHtmlDocument(htmlContent, meta) {
    const { basePrefix } = meta;
    let html = String(htmlContent || '');

    // Single-pass preservation of comments, scripts, and textareas while rewriting HTML & styles
    html = GitHubUrlUtils.withPreservedHtmlBlocks(html, (safeHtml) => {
        // Strip meta Content-Security-Policy inside the isolated opaque-origin sandbox
        // so the injected runtime shim, console bridge, and proxied assets can function.
        let updated = safeHtml.replace(
            /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)(?=[\s/>])[^>]*>/gi,
            ''
        );

        // Rewrite <style> tag contents
        updated = updated.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open, css, close) => {
            return open + rewriteCssUrls(css, basePrefix) + close;
        });

        // Rewrite root-relative <meta http-equiv="refresh" content="0;url=/...">
        updated = updated.replace(/(<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*)(["'])([^"']+)\2/gi, (m, pre, q, contentVal) => {
            const nextVal = contentVal.replace(/(url\s*=\s*)(\/(?!\/)[^\s;]+)/i, (_u, uPre, uPath) => {
                return uPre + prefixRootRelativeUrl(uPath, basePrefix);
            });
            return `${pre}${q}${nextVal}${q}`;
        });

        // Rewrite root-relative URL attributes (including <base href="/">)
        updated = updated.replace(
            /(\s(?:href|src|poster|action|data|formaction|background|xlink:href)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi,
            (m, attrPrefix, quote, attrVal) => {
                if (attrVal.startsWith(basePrefix)) return m;
                return `${attrPrefix}${quote}${basePrefix}${attrVal.slice(1)}${quote}`;
            }
        );

        // Rewrite unquoted root-relative URL attributes
        updated = updated.replace(
            /(\s(?:href|src|poster|action|data|formaction|background)\s*=\s*)(\/(?!\/)[^\s>"']+)/gi,
            (m, attrPrefix, attrVal) => {
                if (attrVal.startsWith(basePrefix)) return m;
                return `${attrPrefix}"${basePrefix}${attrVal.slice(1)}"`;
            }
        );

        // Rewrite srcset attributes
        updated = updated.replace(
            /(\ssrcset\s*=\s*)(["'])([^"']+)\2/gi,
            (_m, attrPrefix, quote, val) => `${attrPrefix}${quote}${rewriteSrcset(val, basePrefix)}${quote}`
        );

        // Rewrite inline style="...url(/...)..." (supporting opposite nested quotes)
        updated = updated.replace(
            /(\sstyle\s*=\s*)(["'])((?:(?!\2)[\s\S])*?)\2/gi,
            (m, attrPrefix, quote, val) => {
                if (!val.includes('url(')) return m;
                return `${attrPrefix}${quote}${rewriteCssUrls(val, basePrefix)}${quote}`;
            }
        );

        return updated;
    });

    const shim = buildInjectedRuntimeShim(meta);
    return GitHubUrlUtils.injectIntoHtmlHead(html, shim);
}

function setProxyCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, If-Modified-Since');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, Content-Type');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Preview-Proxy', 'github');
}

function getCacheControlForRef(ref) {
    if (GitHubUrlUtils.isCommitSha(ref)) {
        return 'public, max-age=3600, s-maxage=86400, immutable';
    }
    return 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
}

function buildProxyHtmlErrorPage(status, title, message) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#101016;color:#eceef8;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px;box-sizing:border-box}
  .card{max-width:480px;width:100%;background:#181822;border:1px solid #2b2b3d;border-radius:14px;padding:24px;box-shadow:0 16px 40px rgba(0,0,0,.45)}
  .badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:700;background:rgba(239,68,68,.14);color:#f87171;border:1px solid rgba(239,68,68,.28);margin-bottom:12px}
  h1{margin:0 0 8px;font-size:18px;font-weight:700}
  p{margin:0;color:#a5a8c0;font-size:14px;line-height:1.55}
  .actions{margin-top:16px;display:flex;gap:8px}
  button{padding:7px 14px;border-radius:8px;border:1px solid #34364d;background:#222334;color:#eceef8;font-family:inherit;font-size:13px;font-weight:600;cursor:pointer}
  button:hover{background:#2d2f46}
</style>
</head>
<body>
  <div class="card">
    <span class="badge">HTTP ${escapeHtml(String(status))}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <div class="actions" id="err-actions" hidden>
      <button type="button" id="go-back-btn">Go Back</button>
    </div>
  </div>
  <script>
    if (window.history && window.history.length > 1) {
      var wrap = document.getElementById('err-actions');
      var btn = document.getElementById('go-back-btn');
      if (wrap) wrap.hidden = false;
      if (btn) btn.addEventListener('click', function(){ window.history.back(); });
    }
  </script>
</body>
</html>`;
}

async function resolveDefaultBranch(owner, repo) {
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    try {
        const res = await fetchUpstream(apiUrl, {
            headers: { Accept: 'application/vnd.github+json' },
            timeoutMs: 6000
        });
        if (res.ok) {
            const data = await res.json();
            if (data && typeof data.default_branch === 'string' && GitHubUrlUtils.isValidRef(data.default_branch)) {
                return { branch: data.default_branch };
            }
        } else {
            try { await res.body?.cancel(); } catch (_cancelErr) {}
        }
        if (isRateLimitedResponse(res)) {
            return { rateLimited: true, fallbackBranches: ['main', 'master', 'gh-pages'] };
        }
        if (res.status === 404) {
            return { error: buildNotFoundError(owner, repo) };
        }
    } catch (_err) {
        // Fall through to common branch probing
    }
    return { fallbackBranches: ['main', 'master', 'gh-pages'] };
}

const REF_CACHE_TTL_MS = 5 * 60 * 1000;
const REF_CACHE_MAX_ENTRIES = 200;
const refMatchCache = new Map();

function getCachedRefMatches(cacheKey) {
    const entry = refMatchCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        refMatchCache.delete(cacheKey);
        return null;
    }
    return entry.refs;
}

function setCachedRefMatches(cacheKey, refs) {
    if (refMatchCache.size >= REF_CACHE_MAX_ENTRIES) {
        const oldestKey = refMatchCache.keys().next().value;
        if (oldestKey !== undefined) refMatchCache.delete(oldestKey);
    }
    refMatchCache.set(cacheKey, { refs, expiresAt: Date.now() + REF_CACHE_TTL_MS });
}

async function fetchMatchingRefs(owner, repo, refNamespace, strippedFirst) {
    const cacheKey = `${owner.toLowerCase()}/${repo.toLowerCase()}:${refNamespace}:${strippedFirst}`;
    const cached = getCachedRefMatches(cacheKey);
    if (cached) return cached;

    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/${refNamespace}/${encodeURIComponent(strippedFirst)}`;
    try {
        const res = await fetchUpstream(apiUrl, {
            headers: { Accept: 'application/vnd.github+json' },
            timeoutMs: 4000
        });
        if (res.ok) {
            const json = await res.json();
            if (Array.isArray(json)) {
                const prefix = `refs/${refNamespace}/`;
                const matchedRefs = json
                    .map((item) => (typeof item?.ref === 'string' && item.ref.startsWith(prefix) ? item.ref.slice(prefix.length) : ''))
                    .filter(Boolean);
                setCachedRefMatches(cacheKey, matchedRefs);
                return matchedRefs;
            }
        } else {
            try { await res.body?.cancel(); } catch (_err) {}
        }
    } catch (_err) {
        // Gracefully fall back when GitHub API is unavailable or rate-limited
    }
    return null;
}

function pickLongestMatchingCandidate(candidates, matchedRefs) {
    if (!matchedRefs || matchedRefs.length === 0) return null;
    const refSet = new Set(matchedRefs);
    // Prefer longest matching ref (e.g. "feature/new-ui" over "feature")
    for (let i = candidates.length - 1; i >= 0; i--) {
        const normalized = GitHubUrlUtils.normalizeDisplayRef(candidates[i].ref);
        if (refSet.has(normalized)) {
            return candidates[i];
        }
    }
    return null;
}

async function resolveExactCandidate(owner, repo, candidates) {
    if (candidates.length <= 1) return candidates[0];
    if (GitHubUrlUtils.isCommitSha(candidates[0].ref)) return candidates[0];

    const firstRef = candidates[0].ref;
    const isExplicitTag = firstRef.startsWith('refs/tags/');
    const isExplicitHead = firstRef.startsWith('refs/heads/');
    const strippedFirst = GitHubUrlUtils.normalizeDisplayRef(firstRef);
    const primaryNs = isExplicitTag ? 'tags' : 'heads';

    const primaryMatches = await fetchMatchingRefs(owner, repo, primaryNs, strippedFirst);
    const primaryHit = pickLongestMatchingCandidate(candidates, primaryMatches);
    if (primaryHit) return primaryHit;

    // For plain github.com/blob/<ref>/<path> URLs, slashed tags (e.g. release/v2) live under refs/tags/
    if (!isExplicitTag && !isExplicitHead) {
        const tagMatches = await fetchMatchingRefs(owner, repo, 'tags', strippedFirst);
        const tagHit = pickLongestMatchingCandidate(candidates, tagMatches);
        if (tagHit) return tagHit;
    }

    return candidates[0];
}

async function discoverHtmlSuggestions(owner, repo, ref, dirPath = '') {
    const cleanDir = dirPath ? GitHubUrlUtils.normalizeRepoFilePath(dirPath) : '';
    const encodedDir = cleanDir ? `/${GitHubUrlUtils.encodePathSegments(cleanDir)}` : '';
    const refQuery = ref ? `?ref=${encodeURIComponent(GitHubUrlUtils.normalizeDisplayRef(ref))}` : '';
    const dirsToCheck = cleanDir ? [encodedDir] : ['', '/docs', '/public'];
    const found = [];
    const seen = new Set();

    for (const dir of dirsToCheck) {
        if (found.length >= 5) break;
        const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${dir}${refQuery}`;
        try {
            const res = await fetchUpstream(apiUrl, {
                headers: { Accept: 'application/vnd.github+json' },
                timeoutMs: 3500
            });
            if (!res.ok) {
                try { await res.body?.cancel(); } catch (_err) {}
                if (dir === '' && (isRateLimitedResponse(res) || res.status === 404 || res.status === 403)) {
                    break;
                }
                continue;
            }
            const items = await res.json();
            if (!Array.isArray(items)) continue;
            for (const item of items) {
                if (found.length >= 5) break;
                if (item?.type !== 'file' || typeof item.path !== 'string') continue;
                if (!GitHubUrlUtils.isHtmlPath(item.path) || seen.has(item.path)) continue;
                seen.add(item.path);
                found.push({
                    filePath: item.path,
                    url: GitHubUrlUtils.buildBlobUrl(owner, repo, GitHubUrlUtils.normalizeDisplayRef(ref || 'main'), item.path)
                });
            }
        } catch (_err) {
            break;
        }
    }

    return found;
}

async function probeGitHubFile(owner, repo, candidates, options = {}) {
    if (!candidates || candidates.length === 0) {
        return { error: buildNotFoundError(owner, repo) };
    }

    const expandCandidates = [];
    for (const c of candidates) {
        expandCandidates.push(c);
        // For repo-root/tree URLs probing index.html, also check index.htm before giving up
        if (options.tryIndexHtm && /(?:^|\/)index\.html$/i.test(c.filePath)) {
            expandCandidates.push({
                ...c,
                filePath: c.filePath.replace(/index\.html$/i, 'index.htm')
            });
        }
    }

    // All candidate splits for a blob/raw path map to the exact same raw.githubusercontent.com URL
    // (tree/repo-root candidates may have different trailing index.html paths, so deduplicate by rawUrl).
    const seenUrls = new Set();
    for (const candidateGroup of expandCandidates) {
        const rawUrl = GitHubUrlUtils.buildRawUrl(owner, repo, candidateGroup.ref, candidateGroup.filePath);
        if (seenUrls.has(rawUrl)) continue;
        seenUrls.add(rawUrl);

        const response = await fetchUpstream(rawUrl, { method: 'GET' });

        if (response.ok) {
            const contentLength = Number(response.headers.get('content-length') || 0);
            if (contentLength > MAX_HTML_BYTES) {
                try { await response.body?.cancel(); } catch (_err) {}
                return {
                    error: {
                        status: 413,
                        code: 'FILE_TOO_LARGE',
                        error: `That HTML file is too large to preview (${Math.round(contentLength / 1024 / 1024)} MB). Limit is 4 MB.`
                    }
                };
            }

            const readResult = await readResponseWithLimit(response, MAX_HTML_BYTES);
            if (readResult.exceeded) {
                return {
                    error: {
                        status: 413,
                        code: 'FILE_TOO_LARGE',
                        error: 'That HTML file exceeds the 4 MB preview limit.'
                    }
                };
            }
            const buffer = readResult.buffer;

            const matchingGroup = expandCandidates.filter(
                (c) => GitHubUrlUtils.buildRawUrl(owner, repo, c.ref, c.filePath) === rawUrl
            );
            const resolved = await resolveExactCandidate(owner, repo, matchingGroup);

            const textSample = buffer.subarray(0, 2048).toString('utf8');
            const ext = GitHubUrlUtils.getFileExtension(resolved.filePath);
            const isHtml = GitHubUrlUtils.isHtmlPath(resolved.filePath) || (!ext && GitHubUrlUtils.looksLikeHtmlContent(textSample));

            if (!isHtml) {
                return {
                    error: {
                        status: 400,
                        code: 'NOT_HTML_FILE',
                        error: `The linked file (${resolved.filePath}) is not an HTML document. Please paste a URL pointing to an .html file.`
                    }
                };
            }

            const displayRef = GitHubUrlUtils.normalizeDisplayRef(resolved.ref);
            const refToken = GitHubUrlUtils.encodeRefToken(resolved.ref);
            const proxyUrl = GitHubUrlUtils.buildProxyUrl(owner, repo, refToken, resolved.filePath);
            const sourceUrl = GitHubUrlUtils.buildBlobUrl(owner, repo, displayRef, resolved.filePath);
            const fileName = resolved.filePath.includes('/')
                ? resolved.filePath.slice(resolved.filePath.lastIndexOf('/') + 1)
                : resolved.filePath;

            return {
                ok: true,
                data: {
                    owner,
                    repo,
                    ref: displayRef,
                    rawRef: resolved.ref,
                    refToken,
                    filePath: resolved.filePath,
                    fileName,
                    proxyUrl,
                    sourceUrl,
                    rawUrl,
                    size: buffer.byteLength,
                    isCommitSha: GitHubUrlUtils.isCommitSha(displayRef)
                }
            };
        }

        // Cancel unused body stream cleanly
        try { await response.body?.cancel(); } catch (_err) {}

        if (isRateLimitedResponse(response)) {
            return { error: buildRateLimitError(response) };
        }
        if (response.status === 401 || response.status === 403) {
            return { error: mapUpstreamStatusError(response, owner, repo) };
        }
        if (response.status !== 404) {
            return { error: mapUpstreamStatusError(response, owner, repo) };
        }
    }

    const baseErr = buildNotFoundError(owner, repo);
    if (options.suggestHtmlFiles && candidates.length > 0) {
        const first = candidates[0];
        const dirPath = first.filePath.includes('/')
            ? first.filePath.slice(0, first.filePath.lastIndexOf('/'))
            : '';
        const suggestions = await discoverHtmlSuggestions(owner, repo, first.ref, dirPath);
        if (suggestions.length > 0) {
            return {
                error: {
                    ...baseErr,
                    error: `No index.html found in ${owner}/${repo}${dirPath ? `/${dirPath}` : ''}. Pick one of the discovered HTML files below.`,
                    suggestions
                }
            };
        }
    }

    return { error: baseErr };
}

function resolveMimeType(filePath, upstreamContentType, sampleBytes) {
    const extMime = GitHubUrlUtils.getMimeTypeFromPath(filePath);
    if (extMime) return extMime;

    if (sampleBytes && sampleBytes.length > 0) {
        const sampleText = sampleBytes.subarray(0, 2048).toString('utf8');
        if (GitHubUrlUtils.looksLikeHtmlContent(sampleText)) {
            return 'text/html; charset=utf-8';
        }
    }

    const upstream = String(upstreamContentType || '').split(';')[0].trim().toLowerCase();
    if (upstream && upstream !== 'text/plain' && upstream !== 'application/octet-stream') {
        return upstreamContentType;
    }

    return 'application/octet-stream';
}

module.exports = {
    GitHubUrlUtils,
    UPSTREAM_TIMEOUT_MS,
    MAX_HTML_BYTES,
    MAX_PROXY_BYTES,
    fetchUpstream,
    readResponseWithLimit,
    isRateLimitedResponse,
    buildRateLimitError,
    buildNotFoundError,
    mapUpstreamStatusError,
    rewriteCssUrls,
    rewriteJsImports,
    rewriteSrcset,
    rewriteHtmlDocument,
    setProxyCorsHeaders,
    getCacheControlForRef,
    buildProxyHtmlErrorPage,
    resolveDefaultBranch,
    discoverHtmlSuggestions,
    probeGitHubFile,
    resolveMimeType
};
