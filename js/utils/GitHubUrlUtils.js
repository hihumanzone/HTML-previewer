(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.GitHubUrlUtils = factory();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const MAX_REF_CANDIDATES = 6;
    const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
    const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
    const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
    const PLAIN_REF_PATTERN = /^[A-Za-z0-9._-]+$/;
    const B64_REF_PREFIX = 'b64_';

    const EXTENSION_MIME_MAP = Object.freeze({
        html: 'text/html; charset=utf-8',
        htm: 'text/html; charset=utf-8',
        xhtml: 'application/xhtml+xml; charset=utf-8',
        css: 'text/css; charset=utf-8',
        js: 'text/javascript; charset=utf-8',
        mjs: 'text/javascript; charset=utf-8',
        cjs: 'text/javascript; charset=utf-8',
        json: 'application/json; charset=utf-8',
        map: 'application/json; charset=utf-8',
        webmanifest: 'application/manifest+json; charset=utf-8',
        xml: 'application/xml; charset=utf-8',
        rss: 'application/rss+xml; charset=utf-8',
        atom: 'application/atom+xml; charset=utf-8',
        txt: 'text/plain; charset=utf-8',
        md: 'text/markdown; charset=utf-8',
        markdown: 'text/markdown; charset=utf-8',
        csv: 'text/csv; charset=utf-8',
        tsv: 'text/tab-separated-values; charset=utf-8',
        svg: 'image/svg+xml; charset=utf-8',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        avif: 'image/avif',
        bmp: 'image/bmp',
        ico: 'image/x-icon',
        tif: 'image/tiff',
        tiff: 'image/tiff',
        woff: 'font/woff',
        woff2: 'font/woff2',
        ttf: 'font/ttf',
        otf: 'font/otf',
        eot: 'application/vnd.ms-fontobject',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        m4a: 'audio/mp4',
        aac: 'audio/aac',
        flac: 'audio/flac',
        weba: 'audio/webm',
        mp4: 'video/mp4',
        m4v: 'video/mp4',
        webm: 'video/webm',
        ogv: 'video/ogg',
        mov: 'video/quicktime',
        pdf: 'application/pdf',
        wasm: 'application/wasm',
        gltf: 'model/gltf+json',
        glb: 'model/gltf-binary',
        obj: 'text/plain; charset=utf-8',
        mtl: 'text/plain; charset=utf-8',
        glsl: 'text/plain; charset=utf-8',
        frag: 'text/plain; charset=utf-8',
        vert: 'text/plain; charset=utf-8',
        zip: 'application/zip'
    });

    const HTML_EXTENSIONS = new Set(['html', 'htm', 'xhtml']);
    const CSS_EXTENSIONS = new Set(['css']);
    const JS_EXTENSIONS = new Set(['js', 'mjs', 'cjs']);

    function safeDecodeSegment(segment) {
        if (typeof segment !== 'string') return '';
        try {
            return decodeURIComponent(segment);
        } catch (_err) {
            return segment;
        }
    }

    function encodePathSegments(pathStr) {
        return String(pathStr || '')
            .split('/')
            .filter((seg) => seg.length > 0)
            .map((seg) => encodeURIComponent(seg))
            .join('/');
    }

    function isValidOwner(owner) {
        return typeof owner === 'string' && OWNER_PATTERN.test(owner);
    }

    function isValidRepo(repo) {
        if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) return false;
        if (repo === '.' || repo === '..') return false;
        return true;
    }

    function isValidRef(ref) {
        if (typeof ref !== 'string' || !ref.length || ref.length > 200) return false;
        if (/[\x00-\x1f\x7f\\]/.test(ref)) return false;
        if (ref.startsWith('/') || ref.endsWith('/') || ref.includes('//')) return false;
        const segments = ref.split('/');
        for (const seg of segments) {
            if (!seg || seg === '.' || seg === '..') return false;
            if (seg.endsWith('.lock')) return false;
        }
        return /^[A-Za-z0-9._/+\-@]+$/.test(ref);
    }

    function normalizeRepoFilePath(rawPath) {
        if (typeof rawPath !== 'string') return null;
        if (/[\x00-\x1f\x7f\\]/.test(rawPath)) return null;
        const segments = rawPath.split('/').map(safeDecodeSegment);
        const out = [];
        for (const seg of segments) {
            if (!seg || seg === '.') continue;
            if (seg === '..') return null;
            if (/[\x00-\x1f\x7f/\\]/.test(seg)) return null;
            out.push(seg);
        }
        return out.join('/');
    }

    function encodeBase64Url(input) {
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(input, 'utf8')
                .toString('base64')
                .replace(/\+/g, '-')
                .replace(/\//g, '_')
                .replace(/=+$/, '');
        }
        const bytes = new TextEncoder().encode(input);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function decodeBase64Url(input) {
        const padded = input.replace(/-/g, '+').replace(/_/g, '/');
        const padLen = (4 - (padded.length % 4)) % 4;
        const base64 = padded + '='.repeat(padLen);
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(base64, 'base64').toString('utf8');
        }
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    function encodeRefToken(ref) {
        const cleanRef = String(ref || '').trim();
        if (PLAIN_REF_PATTERN.test(cleanRef) && !cleanRef.startsWith(B64_REF_PREFIX)) {
            return cleanRef;
        }
        return B64_REF_PREFIX + encodeBase64Url(cleanRef);
    }

    function decodeRefToken(refToken) {
        const token = safeDecodeSegment(String(refToken || '').trim());
        if (!token) return null;
        if (token.startsWith(B64_REF_PREFIX)) {
            try {
                const decoded = decodeBase64Url(token.slice(B64_REF_PREFIX.length));
                return isValidRef(decoded) ? decoded : null;
            } catch (_err) {
                return null;
            }
        }
        return isValidRef(token) ? token : null;
    }

    function buildProxyBasePrefix(owner, repo, refToken) {
        return `/gh/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(refToken)}/`;
    }

    function buildProxyUrl(owner, repo, refToken, filePath) {
        const encodedPath = encodePathSegments(filePath);
        return buildProxyBasePrefix(owner, repo, refToken) + encodedPath;
    }

    function buildRawUrl(owner, repo, ref, filePath) {
        return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodePathSegments(ref)}/${encodePathSegments(filePath)}`;
    }

    function buildBlobUrl(owner, repo, ref, filePath) {
        return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodePathSegments(ref)}/${encodePathSegments(filePath)}`;
    }

    function isCommitSha(ref) {
        return typeof ref === 'string' && COMMIT_SHA_PATTERN.test(ref);
    }

    function getFileExtension(filePath) {
        const clean = String(filePath || '').split(/[?#]/)[0];
        const base = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean;
        const dotIndex = base.lastIndexOf('.');
        if (dotIndex <= 0 || dotIndex === base.length - 1) return '';
        return base.slice(dotIndex + 1).toLowerCase();
    }

    function getMimeTypeFromPath(filePath) {
        const ext = getFileExtension(filePath);
        return EXTENSION_MIME_MAP[ext] || null;
    }

    function isHtmlPath(filePath) {
        return HTML_EXTENSIONS.has(getFileExtension(filePath));
    }

    function isCssPath(filePath) {
        return CSS_EXTENSIONS.has(getFileExtension(filePath));
    }

    function isJsPath(filePath) {
        return JS_EXTENSIONS.has(getFileExtension(filePath));
    }

    function looksLikeHtmlContent(text) {
        if (typeof text !== 'string') return false;
        const sample = text.slice(0, 2048).trimStart();
        return /^<!doctype\s+html\b/i.test(sample)
            || /<\s*html\b/i.test(sample)
            || /<\s*head\b/i.test(sample)
            || /<\s*body\b/i.test(sample);
    }

    function buildRefPathCandidates(segments, { isTree = false, refPrefix = '' } = {}) {
        const cleanSegments = segments.map(safeDecodeSegment).filter((s) => s.length > 0);
        if (cleanSegments.length === 0) return [];

        for (const seg of cleanSegments) {
            if (seg === '.' || seg === '..' || /[\x00-\x1f\x7f\\]/.test(seg)) {
                return [];
            }
        }

        const candidates = [];
        const maxRefLen = Math.min(isTree ? cleanSegments.length : cleanSegments.length - 1, MAX_REF_CANDIDATES);

        for (let i = 1; i <= maxRefLen; i++) {
            const rawRef = cleanSegments.slice(0, i).join('/');
            const ref = refPrefix ? `${refPrefix}${rawRef}` : rawRef;
            if (!isValidRef(ref)) continue;

            const restSegments = cleanSegments.slice(i);
            let filePath = restSegments.join('/');
            if (isTree) {
                filePath = filePath ? `${filePath}/index.html` : 'index.html';
            }
            if (!filePath) continue;
            const normalizedPath = normalizeRepoFilePath(filePath);
            if (!normalizedPath) continue;

            candidates.push({
                ref,
                displayRef: rawRef,
                filePath: normalizedPath
            });
        }

        return candidates;
    }

    /**
     * Parses a GitHub blob, raw, tree, repo-root, or raw.githubusercontent.com URL.
     * Returns structured parse data or { error, code }.
     */
    function parseGitHubUrl(rawInput) {
        if (typeof rawInput !== 'string') {
            return { error: 'Please enter a GitHub URL.', code: 'INVALID_URL' };
        }

        let trimmed = rawInput.trim();
        // Strip wrapping angle brackets or quotes from chat/markdown copy-paste
        while (
            trimmed.length >= 2
            && ((trimmed.startsWith('<') && trimmed.endsWith('>'))
                || (trimmed.startsWith('"') && trimmed.endsWith('"'))
                || (trimmed.startsWith("'") && trimmed.endsWith("'")))
        ) {
            trimmed = trimmed.slice(1, -1).trim();
        }
        if (!trimmed) {
            return { error: 'Please enter a GitHub URL.', code: 'INVALID_URL' };
        }

        // Allow pasting URLs without scheme (e.g. github.com/owner/repo/blob/main/index.html)
        if (/^(?:www\.)?(?:github\.com|raw\.githubusercontent\.com|gist\.github\.com)\//i.test(trimmed)) {
            trimmed = 'https://' + trimmed;
        }

        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch (_err) {
            return {
                error: 'Invalid URL format. Paste a full GitHub blob or raw.githubusercontent.com URL.',
                code: 'INVALID_URL'
            };
        }

        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return {
                error: 'Only HTTP/HTTPS GitHub URLs are supported.',
                code: 'INVALID_URL'
            };
        }

        const host = parsed.hostname.toLowerCase();
        const rawSegments = parsed.pathname.split('/').filter((seg) => seg.length > 0);

        if (host === 'gist.github.com' || host === 'gist.githubusercontent.com') {
            return {
                error: 'GitHub Gists are not supported yet. Paste a link to an HTML file inside a GitHub repository.',
                code: 'INVALID_URL'
            };
        }

        if (host.endsWith('.github.io')) {
            return {
                error: 'This is already a live GitHub Pages URL. Open it directly in a browser tab, or paste the source repository HTML file link.',
                code: 'INVALID_URL'
            };
        }

        if (host === 'raw.githubusercontent.com') {
            if (rawSegments.length < 4) {
                return {
                    error: 'Incomplete raw GitHub URL. Expected raw.githubusercontent.com/owner/repo/branch/path/to/file.html',
                    code: 'INVALID_URL'
                };
            }
            const owner = safeDecodeSegment(rawSegments[0]);
            const repo = safeDecodeSegment(rawSegments[1]).replace(/\.git$/i, '');
            if (!isValidOwner(owner) || !isValidRepo(repo)) {
                return { error: 'Invalid GitHub owner or repository name.', code: 'INVALID_URL' };
            }

            let tail = rawSegments.slice(2);
            let refPrefix = '';
            // Support raw.githubusercontent.com/owner/repo/refs/heads/<branch>/<path>
            if (tail.length >= 4 && tail[0] === 'refs' && (tail[1] === 'heads' || tail[1] === 'tags')) {
                refPrefix = `refs/${tail[1]}/`;
                tail = tail.slice(2);
            }

            const candidates = buildRefPathCandidates(tail, { isTree: false, refPrefix });
            if (candidates.length === 0) {
                return { error: 'Could not extract a valid branch and file path from that raw GitHub URL.', code: 'INVALID_URL' };
            }

            return {
                kind: 'raw-host',
                owner,
                repo,
                candidates,
                isRepoRoot: false,
                isTree: false,
                originalUrl: parsed.toString()
            };
        }

        if (host === 'github.com' || host === 'www.github.com') {
            if (rawSegments.length < 2) {
                return {
                    error: 'Incomplete GitHub URL. Expected github.com/owner/repo/blob/branch/file.html',
                    code: 'INVALID_URL'
                };
            }

            const owner = safeDecodeSegment(rawSegments[0]);
            const repo = safeDecodeSegment(rawSegments[1]).replace(/\.git$/i, '');
            if (!isValidOwner(owner) || !isValidRepo(repo)) {
                return { error: 'Invalid GitHub owner or repository name.', code: 'INVALID_URL' };
            }

            if (rawSegments.length === 2) {
                return {
                    kind: 'repo-root',
                    owner,
                    repo,
                    candidates: [],
                    isRepoRoot: true,
                    isTree: false,
                    originalUrl: parsed.toString()
                };
            }

            const mode = rawSegments[2].toLowerCase();
            const tail = rawSegments.slice(3);

            if (mode === 'blob' || mode === 'raw') {
                if (tail.length < 2) {
                    return {
                        error: 'Missing file path in GitHub URL. Expected /blob/<branch>/<path-to-html>.',
                        code: 'INVALID_URL'
                    };
                }
                const candidates = buildRefPathCandidates(tail, { isTree: false });
                if (candidates.length === 0) {
                    return { error: 'Invalid branch or file path in GitHub URL.', code: 'INVALID_URL' };
                }
                return {
                    kind: mode,
                    owner,
                    repo,
                    candidates,
                    isRepoRoot: false,
                    isTree: false,
                    originalUrl: parsed.toString()
                };
            }

            if (mode === 'tree') {
                if (tail.length < 1) {
                    return {
                        error: 'Missing branch name in GitHub folder URL.',
                        code: 'INVALID_URL'
                    };
                }
                const candidates = buildRefPathCandidates(tail, { isTree: true });
                if (candidates.length === 0) {
                    return { error: 'Invalid branch or folder path in GitHub URL.', code: 'INVALID_URL' };
                }
                return {
                    kind: 'tree',
                    owner,
                    repo,
                    candidates,
                    isRepoRoot: false,
                    isTree: true,
                    originalUrl: parsed.toString()
                };
            }

            if (mode === 'edit' || mode === 'blame') {
                const candidates = tail.length >= 2 ? buildRefPathCandidates(tail, { isTree: false }) : [];
                const suggestedUrl = candidates.length > 0
                    ? buildBlobUrl(owner, repo, candidates[0].ref, candidates[0].filePath)
                    : null;
                return {
                    error: `GitHub /${mode}/ links are not previewed directly. Use the matching /blob/ URL instead.`,
                    code: 'INVALID_URL',
                    ...(suggestedUrl ? { suggestedUrl } : {})
                };
            }

            if (['commits', 'commit', 'releases', 'issues', 'pull', 'actions', 'settings', 'wiki'].includes(mode)) {
                return {
                    error: `GitHub /${mode}/ pages cannot be previewed. Paste a link to a repository HTML file (/blob/...) or the repository root.`,
                    code: 'INVALID_URL'
                };
            }

            return {
                error: 'Unsupported GitHub URL type. Paste a link to an HTML file (github.com/.../blob/... or raw.githubusercontent.com/...).',
                code: 'INVALID_URL'
            };
        }

        return {
            error: 'Unsupported host. Please paste a link from github.com or raw.githubusercontent.com.',
            code: 'INVALID_URL'
        };
    }

    function normalizeDisplayRef(ref) {
        const clean = String(ref || '');
        if (clean.startsWith('refs/heads/')) return clean.slice('refs/heads/'.length);
        if (clean.startsWith('refs/tags/')) return clean.slice('refs/tags/'.length);
        return clean;
    }

    /**
     * Extracts github_url (preferred, defaults to full-page mode) or github (legacy alias)
     * from a query string while gracefully handling both raw and URL-encoded URLs.
     * Returns { paramName, url, fullPage } or null when neither parameter is present.
     */
    function extractGitHubQueryParam(search) {
        const rawSearch = String(search || '').replace(/^\?/, '');
        if (!rawSearch) return null;

        // Prefer github_url when both appear; match from raw string so +, &, and %20 aren't mangled.
        const paramMatch = rawSearch.match(/(?:^|&)(github_url)=([^#]*)/i)
            || rawSearch.match(/(?:^|&)(github)=([^#]*)/i);
        if (!paramMatch) return null;

        const paramName = paramMatch[1].toLowerCase();
        let rawValue = paramMatch[2];
        let fullPageOverride = null;

        // Extract app-level fullpage flag whether it appears after or before the GitHub URL.
        const tailFlagMatch = rawValue.match(/&fullpage=(0|1|true|false)(?:&|$)/i);
        if (tailFlagMatch) {
            const flag = tailFlagMatch[1].toLowerCase();
            fullPageOverride = flag === '1' || flag === 'true';
            const keepAmp = tailFlagMatch[0].endsWith('&');
            rawValue = rawValue.slice(0, tailFlagMatch.index)
                + rawValue.slice(tailFlagMatch.index + tailFlagMatch[0].length - (keepAmp ? 1 : 0));
        } else {
            const leadFlagMatch = rawSearch.match(/(?:^|&)fullpage=(0|1|true|false)(?:&|$)/i);
            if (leadFlagMatch) {
                const flag = leadFlagMatch[1].toLowerCase();
                fullPageOverride = flag === '1' || flag === 'true';
            }
        }

        const encodedPrefixPattern = /^(?:https?(?:%3A|%253A)|(?:%2F|%252F){2}|(?:www\.)?(?:github\.com|raw\.githubusercontent\.com)(?:%2F|%252F))/i;
        const isEncodedUrl = encodedPrefixPattern.test(rawValue);

        if (isEncodedUrl) {
            // Host query params after an encoded URL start at the first unencoded '&'
            const ampIdx = rawValue.indexOf('&');
            if (ampIdx !== -1) {
                rawValue = rawValue.slice(0, ampIdx);
            }
        } else {
            // For raw URLs, if '&' appears before any '?' inside the value, treat it as a host query separator
            const qIdx = rawValue.indexOf('?');
            const ampIdx = rawValue.indexOf('&');
            if (ampIdx !== -1 && (qIdx === -1 || ampIdx < qIdx)) {
                rawValue = rawValue.slice(0, ampIdx);
            }
        }

        let decoded = rawValue;
        for (let i = 0; i < 2; i++) {
            if (!encodedPrefixPattern.test(decoded)) break;
            try {
                const next = decodeURIComponent(decoded);
                if (next === decoded) break;
                decoded = next;
            } catch (_err) {
                break;
            }
        }

        // For non-URL junk encoded strings, decode once safely so error messages display readably
        if (decoded === rawValue && !isEncodedUrl && /%[0-9a-f]{2}/i.test(rawValue) && !/^https?:\/\//i.test(rawValue)) {
            try {
                decoded = decodeURIComponent(rawValue.replace(/\+/g, ' '));
            } catch (_err) {
                // Keep raw value on malformed percent-encoding
            }
        }

        const defaultFullPage = paramName === 'github_url';
        return {
            paramName,
            url: decoded.trim(),
            fullPage: fullPageOverride !== null ? fullPageOverride : defaultFullPage
        };
    }

    /**
     * Checks that a URL is an HTTPS link pointing at github.com.
     */
    function isSafeGitHubUrl(rawUrl) {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
        try {
            const parsed = new URL(rawUrl);
            const host = parsed.hostname.toLowerCase();
            return parsed.protocol === 'https:' && (host === 'github.com' || host === 'www.github.com');
        } catch (_err) {
            return false;
        }
    }

    /**
     * Spec-aware srcset parser that preserves commas inside data: URIs or CDN path segments.
     * Returns array of { url, descriptor } entries.
     */
    function splitSrcset(srcsetValue) {
        const input = String(srcsetValue || '');
        const entries = [];
        let i = 0;
        const len = input.length;

        while (i < len) {
            while (i < len && /[\s,]/.test(input[i])) i += 1;
            if (i >= len) break;

            let url = '';
            while (i < len && !/\s/.test(input[i])) {
                url += input[i];
                i += 1;
            }

            let descriptor = '';
            if (url.endsWith(',') && !/^data:/i.test(url)) {
                url = url.replace(/,+$/, '');
            } else {
                while (i < len && /\s/.test(input[i])) i += 1;
                // Handle data: URLs with commas when followed by no space descriptor
                let descStart = i;
                let parenDepth = 0;
                while (i < len) {
                    const ch = input[i];
                    if (ch === '(') parenDepth += 1;
                    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
                    else if (ch === ',' && parenDepth === 0) break;
                    i += 1;
                }
                descriptor = input.slice(descStart, i).trim();
                if (i < len && input[i] === ',') i += 1;
            }

            if (url) {
                entries.push({ url, descriptor });
            }
        }

        return entries;
    }

    /**
     * Runs a transform function on HTML while preserving comments, <script>, and <textarea>
     * blocks in a single pass so constructs like "<!--" inside scripts never mask real markup.
     */
    function withPreservedHtmlBlocks(html, transform) {
        const source = String(html || '');
        const blocks = [];
        let prefix = '\uE001GH_PRESERVE_';
        while (source.includes(prefix)) prefix += '_';

        const blockPattern = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<textarea\b[^>]*>[\s\S]*?<\/textarea\s*>/gi;
        const masked = source.replace(blockPattern, (match) => {
            const token = `${prefix}${blocks.length}__`;
            blocks.push(match);
            return token;
        });

        if (blocks.length === 0) {
            return transform(source);
        }

        const transformed = transform(masked);
        const restorePattern = new RegExp(`${prefix}(\\d+)__`, 'g');
        return transformed.replace(restorePattern, (m, idx) => {
            const original = blocks[Number(idx)];
            return typeof original === 'string' ? original : m;
        });
    }

    /**
     * Injects a snippet into <head> after leading charset/viewport/base meta tags,
     * ignoring fake <head> occurrences inside comments, scripts, or textareas.
     */
    function injectIntoHtmlHead(html, snippet) {
        const source = String(html || '');
        let injected = false;

        const out = withPreservedHtmlBlocks(source, (safe) => {
            const headOpenMatch = safe.match(/<head\b[^>]*>/i);
            if (headOpenMatch) {
                injected = true;
                const headStart = headOpenMatch.index + headOpenMatch[0].length;
                const afterHead = safe.slice(headStart);
                const leadingMetaMatch = afterHead.match(/^(\s*(?:(?:<meta\b[^>]*>|<base\b[^>]*>)\s*)+)/i);
                const insertOffset = leadingMetaMatch ? headStart + leadingMetaMatch[0].length : headStart;
                return safe.slice(0, insertOffset) + '\n' + snippet + '\n' + safe.slice(insertOffset);
            }

            const htmlOpenMatch = safe.match(/<html\b[^>]*>/i);
            if (htmlOpenMatch) {
                injected = true;
                const idx = htmlOpenMatch.index + htmlOpenMatch[0].length;
                return safe.slice(0, idx) + `\n<head>\n${snippet}\n</head>\n` + safe.slice(idx);
            }

            const doctypeMatch = safe.match(/^\s*<!doctype[^>]*>/i);
            if (doctypeMatch) {
                injected = true;
                const idx = doctypeMatch.index + doctypeMatch[0].length;
                return safe.slice(0, idx) + `\n${snippet}\n` + safe.slice(idx);
            }

            return safe;
        });

        return injected ? out : `${snippet}\n${source}`;
    }

    return {
        MAX_REF_CANDIDATES,
        EXTENSION_MIME_MAP,
        safeDecodeSegment,
        encodePathSegments,
        isValidOwner,
        isValidRepo,
        isValidRef,
        normalizeRepoFilePath,
        encodeRefToken,
        decodeRefToken,
        buildProxyBasePrefix,
        buildProxyUrl,
        buildRawUrl,
        buildBlobUrl,
        isCommitSha,
        isSafeGitHubUrl,
        getFileExtension,
        getMimeTypeFromPath,
        isHtmlPath,
        isCssPath,
        isJsPath,
        looksLikeHtmlContent,
        splitSrcset,
        withPreservedHtmlBlocks,
        injectIntoHtmlHead,
        parseGitHubUrl,
        normalizeDisplayRef,
        extractGitHubQueryParam
    };
});
