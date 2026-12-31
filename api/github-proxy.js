'use strict';

const {
    GitHubUrlUtils,
    MAX_PROXY_BYTES,
    fetchUpstream,
    readResponseWithLimit,
    mapUpstreamStatusError,
    rewriteCssUrls,
    rewriteJsImports,
    rewriteHtmlDocument,
    setProxyCorsHeaders,
    getCacheControlForRef,
    buildProxyHtmlErrorPage,
    resolveMimeType
} = require('./_github-utils.js');

function hasCacheBustParam(req) {
    if (req.query && req.query._r !== undefined) return true;
    if (req.url) {
        try {
            return new URL(req.url, 'http://localhost').searchParams.has('_r');
        } catch (_err) {
            return false;
        }
    }
    return false;
}

function isRedirectableLargeAsset(filePath) {
    const extMime = GitHubUrlUtils.getMimeTypeFromPath(filePath) || '';
    return extMime.startsWith('image/')
        || extMime.startsWith('video/')
        || extMime.startsWith('audio/')
        || extMime === 'application/pdf';
}

function extractProxyParams(req) {
    const query = req.query || {};
    let owner = typeof query.__gh_owner === 'string' ? query.__gh_owner : (typeof query.owner === 'string' ? query.owner : '');
    let repo = typeof query.__gh_repo === 'string' ? query.__gh_repo : (typeof query.repo === 'string' ? query.repo : '');
    let refToken = typeof query.__gh_ref === 'string' ? query.__gh_ref : (typeof query.ref === 'string' ? query.ref : '');
    let rawPath = '';

    if (typeof query.__gh_path === 'string') {
        rawPath = query.__gh_path;
    } else if (Array.isArray(query.__gh_path)) {
        rawPath = query.__gh_path.join('/');
    } else if (typeof query.path === 'string') {
        rawPath = query.path;
    } else if (Array.isArray(query.path)) {
        rawPath = query.path.join('/');
    }

    // Fallback: parse /gh/<owner>/<repo>/<refToken>/<path...> directly from req.url
    if ((!owner || !repo || !refToken) && req.url) {
        let parsedUrl;
        try {
            parsedUrl = new URL(req.url, 'http://localhost');
        } catch (_err) {
            return { owner: '', repo: '', refToken: '', rawPath: '' };
        }
        const ghMatch = parsedUrl.pathname.match(/^\/gh\/([^/]+)\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
        if (ghMatch) {
            owner = ghMatch[1];
            repo = ghMatch[2];
            refToken = ghMatch[3];
            rawPath = ghMatch[4] || '';
        } else {
            owner = owner || parsedUrl.searchParams.get('__gh_owner') || parsedUrl.searchParams.get('owner') || '';
            repo = repo || parsedUrl.searchParams.get('__gh_repo') || parsedUrl.searchParams.get('repo') || '';
            refToken = refToken || parsedUrl.searchParams.get('__gh_ref') || parsedUrl.searchParams.get('ref') || '';
            rawPath = rawPath || parsedUrl.searchParams.get('__gh_path') || parsedUrl.searchParams.get('path') || '';
        }
    }

    return {
        owner: GitHubUrlUtils.safeDecodeSegment(owner),
        repo: GitHubUrlUtils.safeDecodeSegment(repo),
        refToken: GitHubUrlUtils.safeDecodeSegment(refToken),
        rawPath
    };
}

function prefersHtmlError(req) {
    const accept = String(req.headers?.accept || '');
    const dest = String(req.headers?.['sec-fetch-dest'] || '');
    return dest === 'iframe' || dest === 'document' || accept.includes('text/html');
}

function sendError(req, res, status, code, message, title) {
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    if (prefersHtmlError(req)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(buildProxyHtmlErrorPage(status, title || 'Preview Error', message));
        return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: message, code }));
}

module.exports = async function handler(req, res) {
    setProxyCorsHeaders(res);

    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendError(req, res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', 'Method Not Allowed');
        return;
    }

    const { owner, repo, refToken, rawPath } = extractProxyParams(req);
    const ref = GitHubUrlUtils.decodeRefToken(refToken);
    const filePath = rawPath ? GitHubUrlUtils.normalizeRepoFilePath(rawPath) : 'index.html';

    if (!GitHubUrlUtils.isValidOwner(owner) || !GitHubUrlUtils.isValidRepo(repo) || !ref || !filePath) {
        sendError(
            req,
            res,
            400,
            'INVALID_PROXY_PATH',
            'Invalid repository, branch, or file path.',
            'Invalid Preview Path'
        );
        return;
    }

    const displayRef = GitHubUrlUtils.normalizeDisplayRef(ref);
    const canonicalRefToken = GitHubUrlUtils.encodeRefToken(ref);
    const basePrefix = GitHubUrlUtils.buildProxyBasePrefix(owner, repo, canonicalRefToken);
    const rawUrl = GitHubUrlUtils.buildRawUrl(owner, repo, ref, filePath);
    const sourceUrl = GitHubUrlUtils.buildBlobUrl(owner, repo, displayRef, filePath);
    const isCacheBust = hasCacheBustParam(req);

    const upstreamHeaders = {};
    if (req.headers?.range) upstreamHeaders.Range = req.headers.range;
    if (!isCacheBust) {
        if (req.headers?.['if-none-match']) upstreamHeaders['If-None-Match'] = req.headers['if-none-match'];
        if (req.headers?.['if-modified-since']) upstreamHeaders['If-Modified-Since'] = req.headers['if-modified-since'];
    }

    try {
        const upstreamRes = await fetchUpstream(rawUrl, {
            method: req.method,
            headers: upstreamHeaders,
            ...(isCacheBust ? { cache: 'no-store' } : {})
        });

        const cacheControl = isCacheBust ? 'no-store' : getCacheControlForRef(displayRef);

        if (upstreamRes.status === 304) {
            res.statusCode = 304;
            res.setHeader('Cache-Control', cacheControl);
            res.end();
            return;
        }

        if (!upstreamRes.ok && upstreamRes.status !== 206) {
            try { await upstreamRes.body?.cancel(); } catch (_err) {}
            const mapped = mapUpstreamStatusError(upstreamRes, owner, repo);
            sendError(req, res, mapped.status, mapped.code, mapped.error, mapped.code === 'RATE_LIMITED' ? 'Rate Limit Reached' : 'Asset Not Found');
            return;
        }

        const upstreamContentType = upstreamRes.headers.get('content-type') || '';
        const contentLength = Number(upstreamRes.headers.get('content-length') || 0);
        const etag = upstreamRes.headers.get('etag');
        const contentRange = upstreamRes.headers.get('content-range');
        const acceptRanges = upstreamRes.headers.get('accept-ranges');

        if (etag && !isCacheBust) res.setHeader('ETag', etag);
        if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
        res.setHeader('Cache-Control', cacheControl);

        const respondTooLarge = () => {
            if (isRedirectableLargeAsset(filePath)) {
                res.statusCode = 302;
                res.setHeader('Location', rawUrl);
                res.end();
                return;
            }
            sendError(req, res, 413, 'FILE_TOO_LARGE', 'This file exceeds the 4 MB serverless proxy limit.', 'File Too Large');
        };

        // Guard against Vercel Serverless Function 4.5 MB response limit
        if (contentLength > MAX_PROXY_BYTES && upstreamRes.status !== 206) {
            try { await upstreamRes.body?.cancel(); } catch (_err) {}
            respondTooLarge();
            return;
        }

        if (req.method === 'HEAD') {
            res.statusCode = upstreamRes.status;
            res.setHeader('Content-Type', resolveMimeType(filePath, upstreamContentType));
            if (contentLength > 0) res.setHeader('Content-Length', String(contentLength));
            if (contentRange) res.setHeader('Content-Range', contentRange);
            res.end();
            return;
        }

        const buffer = upstreamRes.status === 206
            ? Buffer.from(await upstreamRes.arrayBuffer())
            : (await (async () => {
                const readResult = await readResponseWithLimit(upstreamRes, MAX_PROXY_BYTES);
                if (readResult.exceeded) return null;
                return readResult.buffer;
            })());

        if (!buffer) {
            respondTooLarge();
            return;
        }

        const mimeType = resolveMimeType(filePath, upstreamContentType, buffer);
        const normalizedMime = mimeType.split(';')[0].trim().toLowerCase();

        // Only rewrite full responses (never byte-range slices)
        if (upstreamRes.status === 200) {
            if (normalizedMime === 'text/html' || normalizedMime === 'application/xhtml+xml') {
                const htmlText = buffer.toString('utf8');
                const rewritten = rewriteHtmlDocument(htmlText, {
                    owner,
                    repo,
                    ref: displayRef,
                    refToken: canonicalRefToken,
                    filePath,
                    basePrefix,
                    sourceUrl
                });
                const outBuf = Buffer.from(rewritten, 'utf8');
                res.statusCode = 200;
                res.setHeader('Content-Type', mimeType);
                res.setHeader('Content-Length', String(outBuf.byteLength));
                res.end(outBuf);
                return;
            }

            if (normalizedMime === 'text/css' || GitHubUrlUtils.isCssPath(filePath)) {
                const cssText = buffer.toString('utf8');
                const rewritten = rewriteCssUrls(cssText, basePrefix);
                const outBuf = Buffer.from(rewritten, 'utf8');
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/css; charset=utf-8');
                res.setHeader('Content-Length', String(outBuf.byteLength));
                res.end(outBuf);
                return;
            }

            if (
                normalizedMime === 'text/javascript'
                || normalizedMime === 'application/javascript'
                || GitHubUrlUtils.isJsPath(filePath)
            ) {
                const jsText = buffer.toString('utf8');
                const rewritten = rewriteJsImports(jsText, basePrefix);
                const outBuf = Buffer.from(rewritten, 'utf8');
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
                res.setHeader('Content-Length', String(outBuf.byteLength));
                res.end(outBuf);
                return;
            }
        }

        res.statusCode = upstreamRes.status;
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', String(buffer.byteLength));
        if (contentRange) res.setHeader('Content-Range', contentRange);
        res.end(buffer);
    } catch (err) {
        const isAbort = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
        sendError(
            req,
            res,
            502,
            isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR',
            isAbort
                ? 'Timed out while fetching this asset from GitHub.'
                : 'Failed to load this asset from GitHub.',
            'Upstream Error'
        );
    }
};
