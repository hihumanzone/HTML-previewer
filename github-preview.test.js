'use strict';

const assert = require('assert');
const { Readable } = require('stream');
const vm = require('vm');

const GitHubUrlUtils = require('./js/utils/GitHubUrlUtils.js');
const githubServerUtils = require('./api/_github-utils.js');
const resolveHandler = require('./api/github-resolve.js');
const proxyHandler = require('./api/github-proxy.js');

function createMockReq({ method = 'GET', url = '/', query = {}, headers = {} } = {}) {
    return { method, url, query, headers };
}

function createMockRes() {
    const headers = {};
    let bodyChunks = [];
    return {
        statusCode: 200,
        headers,
        setHeader(name, value) {
            headers[name.toLowerCase()] = value;
        },
        getHeader(name) {
            return headers[name.toLowerCase()];
        },
        end(chunk) {
            if (chunk !== undefined && chunk !== null) {
                bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            this.bodyBuffer = Buffer.concat(bodyChunks);
            this.bodyText = this.bodyBuffer.toString('utf8');
        }
    };
}

function makeFetchResponse({ status = 200, body = '', headers = {}, url = 'https://raw.githubusercontent.com/octocat/demo/main/index.html' }) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = String(v);
    if (!lowerHeaders['content-length']) lowerHeaders['content-length'] = String(buf.byteLength);
    return {
        ok: status >= 200 && status < 300,
        status,
        url,
        headers: {
            get(name) {
                return lowerHeaders[String(name).toLowerCase()] ?? null;
            }
        },
        async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
        async text() {
            return buf.toString('utf8');
        },
        async json() {
            return JSON.parse(buf.toString('utf8'));
        },
        body: {
            cancel() {
                return Promise.resolve();
            }
        }
    };
}

async function runTests() {
    // 1. URL parsing tests
    const blob = GitHubUrlUtils.parseGitHubUrl('https://github.com/octocat/hello-world/blob/main/docs/index.html?plain=1#L10');
    assert.strictEqual(blob.owner, 'octocat');
    assert.strictEqual(blob.repo, 'hello-world');
    assert.strictEqual(blob.kind, 'blob');
    assert.strictEqual(blob.candidates[0].ref, 'main');
    assert.strictEqual(blob.candidates[0].filePath, 'docs/index.html');

    const noScheme = GitHubUrlUtils.parseGitHubUrl('github.com/octocat/site/blob/feature/new-ui/pages/about.html');
    assert.strictEqual(noScheme.candidates[0].ref, 'feature');
    assert.strictEqual(noScheme.candidates[1].ref, 'feature/new-ui');
    assert.strictEqual(noScheme.candidates[1].filePath, 'pages/about.html');

    const rawRefs = GitHubUrlUtils.parseGitHubUrl('https://raw.githubusercontent.com/octocat/site/refs/heads/release/v2/index.html');
    assert.strictEqual(rawRefs.candidates[0].ref, 'refs/heads/release');
    assert.strictEqual(rawRefs.candidates[1].ref, 'refs/heads/release/v2');
    assert.strictEqual(rawRefs.candidates[1].filePath, 'index.html');

    const rawTags = GitHubUrlUtils.parseGitHubUrl('https://raw.githubusercontent.com/octocat/site/refs/tags/v1.0.0/dist/index.html');
    assert.strictEqual(rawTags.candidates[0].ref, 'refs/tags/v1.0.0');
    assert.strictEqual(rawTags.candidates[0].filePath, 'dist/index.html');

    const treeUrl = GitHubUrlUtils.parseGitHubUrl('https://github.com/octocat/site/tree/main/docs');
    assert.strictEqual(treeUrl.isTree, true);
    assert.strictEqual(treeUrl.candidates[0].ref, 'main');
    assert.strictEqual(treeUrl.candidates[0].filePath, 'docs/index.html');

    const rootUrl = GitHubUrlUtils.parseGitHubUrl('https://github.com/octocat/site');
    assert.strictEqual(rootUrl.isRepoRoot, true);

    assert.strictEqual(GitHubUrlUtils.parseGitHubUrl('https://evil.example.com/a/b/blob/main/index.html').code, 'INVALID_URL');
    assert.strictEqual(GitHubUrlUtils.parseGitHubUrl('javascript:alert(1)').code, 'INVALID_URL');
    assert.strictEqual(GitHubUrlUtils.parseGitHubUrl('https://raw.githubusercontent.com/octocat/site/main/../../etc/passwd').code, 'INVALID_URL');

    // 1b. Query parameter extraction (raw, URL-encoded, double-encoded, fullpage override, empty)
    assert.strictEqual(GitHubUrlUtils.extractGitHubQueryParam(''), null);
    assert.strictEqual(GitHubUrlUtils.extractGitHubQueryParam('?foo=bar'), null);

    const qRaw = GitHubUrlUtils.extractGitHubQueryParam('?github_url=https://github.com/octocat/site/blob/main/index.html');
    assert.strictEqual(qRaw.paramName, 'github_url');
    assert.strictEqual(qRaw.url, 'https://github.com/octocat/site/blob/main/index.html');
    assert.strictEqual(qRaw.fullPage, true);

    const qEncoded = GitHubUrlUtils.extractGitHubQueryParam(
        '?github_url=' + encodeURIComponent('https://github.com/octocat/site/blob/main/docs/my page.html?plain=1')
    );
    assert.strictEqual(qEncoded.url, 'https://github.com/octocat/site/blob/main/docs/my page.html?plain=1');
    assert.strictEqual(qEncoded.fullPage, true);

    const qDouble = GitHubUrlUtils.extractGitHubQueryParam(
        '?github_url=' + encodeURIComponent(encodeURIComponent('https://github.com/octocat/site/blob/main/index.html'))
    );
    assert.strictEqual(qDouble.url, 'https://github.com/octocat/site/blob/main/index.html');

    const qRawWithSpaceAndPlus = GitHubUrlUtils.extractGitHubQueryParam(
        '?github_url=https://github.com/octocat/site/blob/main/c++%20app/index.html'
    );
    assert.strictEqual(qRawWithSpaceAndPlus.url, 'https://github.com/octocat/site/blob/main/c++%20app/index.html');

    const qRawTrailingHostParam = GitHubUrlUtils.extractGitHubQueryParam(
        '?github_url=https://github.com/octocat/site/blob/main/index.html&utm_source=share'
    );
    assert.strictEqual(qRawTrailingHostParam.url, 'https://github.com/octocat/site/blob/main/index.html');

    const qRawWithUpstreamQuery = GitHubUrlUtils.extractGitHubQueryParam(
        '?github_url=https://github.com/octocat/site/blob/main/index.html?plain=1&foo=bar'
    );
    assert.strictEqual(qRawWithUpstreamQuery.url, 'https://github.com/octocat/site/blob/main/index.html?plain=1&foo=bar');

    const qOptOut = GitHubUrlUtils.extractGitHubQueryParam(
        '?github_url=https://github.com/octocat/site/blob/main/index.html&fullpage=0'
    );
    assert.strictEqual(qOptOut.url, 'https://github.com/octocat/site/blob/main/index.html');
    assert.strictEqual(qOptOut.fullPage, false);

    const qEmpty = GitHubUrlUtils.extractGitHubQueryParam('?github_url=');
    assert.strictEqual(qEmpty.paramName, 'github_url');
    assert.strictEqual(qEmpty.url, '');
    assert.strictEqual(qEmpty.fullPage, true);

    const qLegacy = GitHubUrlUtils.extractGitHubQueryParam(
        '?github=https://github.com/octocat/site/blob/main/index.html'
    );
    assert.strictEqual(qLegacy.paramName, 'github');
    assert.strictEqual(qLegacy.fullPage, false);

    // 2. refToken round-tripping
    for (const ref of ['main', 'feature/new-ui', 'release/v1.2', 'b64_branch', 'refs/heads/feat/sub']) {
        const token = GitHubUrlUtils.encodeRefToken(ref);
        assert(!token.includes('/'), `refToken must not contain slashes for ${ref}`);
        assert.strictEqual(GitHubUrlUtils.decodeRefToken(token), ref);
    }
    assert.strictEqual(GitHubUrlUtils.decodeRefToken('..'), null);
    assert.strictEqual(GitHubUrlUtils.decodeRefToken('b64_' + Buffer.from('../bad').toString('base64url')), null);

    // 3. MIME typing
    assert.strictEqual(GitHubUrlUtils.getMimeTypeFromPath('styles/app.css'), 'text/css; charset=utf-8');
    assert.strictEqual(GitHubUrlUtils.getMimeTypeFromPath('src/main.mjs'), 'text/javascript; charset=utf-8');
    assert.strictEqual(GitHubUrlUtils.getMimeTypeFromPath('img/logo.svg'), 'image/svg+xml; charset=utf-8');
    assert.strictEqual(GitHubUrlUtils.getMimeTypeFromPath('fonts/inter.woff2'), 'font/woff2');
    assert.strictEqual(GitHubUrlUtils.getMimeTypeFromPath('media/video.mp4'), 'video/mp4');
    assert.strictEqual(GitHubUrlUtils.getMimeTypeFromPath('pkg/engine.wasm'), 'application/wasm');

    // 4. CSS / JS / HTML rewriting
    const basePrefix = '/gh/octocat/site/main/';
    const rewrittenCss = githubServerUtils.rewriteCssUrls(
        `@import "/base.css"; .a{background:url(/img/bg.png)} .b{src:url('../fonts/x.woff2')} .c{background:url(//cdn.example.com/a.png)} .d{background:url("data:image/png;base64,AA")} .e{background:url("${basePrefix}already.png")}`,
        basePrefix
    );
    assert(rewrittenCss.includes(`@import "${basePrefix}base.css"`));
    assert(rewrittenCss.includes(`url("${basePrefix}img/bg.png")`));
    assert(rewrittenCss.includes(`url('../fonts/x.woff2')`));
    assert(rewrittenCss.includes(`url(//cdn.example.com/a.png)`));
    assert(rewrittenCss.includes(`url("data:image/png;base64,AA")`));
    assert(rewrittenCss.includes(`url("${basePrefix}already.png")`));

    const jsSample = [
        `import util from '/js/util.js';`,
        `import './relative.js';`,
        `import '/js/side-effect.js';`,
        `const note = "do not touch from '/etc/hosts'";`,
        `const mod = import('/js/lazy.js');`,
        `import x from '//cdn.example.com/x.js';`
    ].join('\n');
    const rewrittenJs = githubServerUtils.rewriteJsImports(jsSample, basePrefix);
    assert(rewrittenJs.includes(`import util from '${basePrefix}js/util.js'`));
    assert(rewrittenJs.includes(`import './relative.js'`));
    assert(rewrittenJs.includes(`import '${basePrefix}js/side-effect.js'`));
    assert(rewrittenJs.includes(`from '/etc/hosts'`));
    assert(rewrittenJs.includes(`import('${basePrefix}js/lazy.js')`));
    assert(rewrittenJs.includes(`from '//cdn.example.com/x.js'`));

    const htmlSample = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <base href="/">
  <link rel="stylesheet" href="/css/main.css">
  <link rel="stylesheet" href="local.css">
  <link rel="stylesheet" href="//cdn.example.com/lib.css">
  <style>.hero{background:url(/img/hero.jpg)}</style>
</head>
<body>
  <!-- <img src="/commented.png"> -->
  <img src="/img/logo.png" srcset="/img/logo-1x.png 1x, /img/logo-2x.png 2x, rel.png 3x">
  <div style='background-image:url("/img/nested.png")'></div>
  <script>const tpl = '<img src="/inside-script.png">';</script>
  <textarea><img src="/inside-textarea.png"></textarea>
</body>
</html>`;
    const rewrittenHtml = githubServerUtils.rewriteHtmlDocument(htmlSample, {
        owner: 'octocat',
        repo: 'site',
        ref: 'main',
        refToken: 'main',
        filePath: 'docs/index.html',
        basePrefix,
        sourceUrl: 'https://github.com/octocat/site/blob/main/docs/index.html'
    });
    assert(rewrittenHtml.includes(`<base href="${basePrefix}">`));
    assert(rewrittenHtml.includes(`href="${basePrefix}css/main.css"`));
    assert(rewrittenHtml.includes(`href="local.css"`));
    assert(rewrittenHtml.includes(`href="//cdn.example.com/lib.css"`));
    assert(rewrittenHtml.includes(`url("${basePrefix}img/hero.jpg")`));
    assert(rewrittenHtml.includes(`<!-- <img src="/commented.png"> -->`));
    assert(rewrittenHtml.includes(`src="${basePrefix}img/logo.png"`));
    assert(rewrittenHtml.includes(`srcset="${basePrefix}img/logo-1x.png 1x, ${basePrefix}img/logo-2x.png 2x, rel.png 3x"`));
    assert(rewrittenHtml.includes(`url("${basePrefix}img/nested.png")`));
    assert(rewrittenHtml.includes(`const tpl = '<img src="/inside-script.png">';`));
    assert(rewrittenHtml.includes(`<textarea><img src="/inside-textarea.png"></textarea>`));
    assert(rewrittenHtml.indexOf('<meta charset="utf-8">') < rewrittenHtml.indexOf('data-html-previewer-shim'));
    assert(rewrittenHtml.indexOf('data-html-previewer-shim') < rewrittenHtml.indexOf('css/main.css'));

    // Validate injected shim JS syntax
    const shimMatch = rewrittenHtml.match(/<script data-html-previewer-shim="true">([\s\S]*?)<\/script>/);
    assert(shimMatch, 'injected runtime shim script must be present');
    new vm.Script(shimMatch[1]);

    // 5. Mocked end-to-end Vercel API handler tests
    const originalFetch = global.fetch;
    try {
        // 5a. Branch with slashes resolution
        global.fetch = async (url) => {
            if (url === 'https://raw.githubusercontent.com/octocat/site/feature/new-ui/docs/index.html') {
                return makeFetchResponse({ status: 200, body: '<!doctype html><html><head></head><body>Hi</body></html>', url });
            }
            if (url === 'https://api.github.com/repos/octocat/site/git/matching-refs/heads/feature') {
                return makeFetchResponse({
                    status: 200,
                    body: JSON.stringify([
                        { ref: 'refs/heads/feature/new-ui' },
                        { ref: 'refs/heads/feature/other' }
                    ]),
                    headers: { 'content-type': 'application/json' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/fallback/main/docs/index.html') {
                return makeFetchResponse({ status: 200, body: '<!doctype html><html><body>OK</body></html>', url });
            }
            if (url === 'https://api.github.com/repos/octocat/fallback/git/matching-refs/heads/main') {
                return makeFetchResponse({
                    status: 403,
                    headers: { 'x-ratelimit-remaining': '0' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/main/photo.png') {
                return makeFetchResponse({ status: 200, body: 'PNG', url });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/private-repo/main/index.html') {
                return makeFetchResponse({ status: 404, url });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/limited/main/index.html') {
                return makeFetchResponse({
                    status: 429,
                    headers: { 'retry-after': '30' },
                    url
                });
            }
            if (url === 'https://api.github.com/repos/octocat/root-demo') {
                return makeFetchResponse({
                    status: 200,
                    body: JSON.stringify({ default_branch: 'develop' }),
                    headers: { 'content-type': 'application/json' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/root-demo/develop/index.html') {
                return makeFetchResponse({ status: 200, body: '<!doctype html><html><body>Root</body></html>', url });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/main/styles/app.css') {
                return makeFetchResponse({
                    status: 200,
                    body: 'body { background: url("/img/bg.png"); }',
                    headers: { 'content-type': 'text/plain; charset=utf-8' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/main/js/app.mjs') {
                return makeFetchResponse({
                    status: 200,
                    body: `import { x } from '/js/mod.js'; console.log(x);`,
                    headers: { 'content-type': 'text/plain; charset=utf-8' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/main/video.mp4') {
                return makeFetchResponse({
                    status: 206,
                    body: 'PARTIAL',
                    headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-6/100', 'accept-ranges': 'bytes' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/0123456789abcdef0123456789abcdef01234567/logo.svg') {
                return makeFetchResponse({
                    status: 200,
                    body: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
                    headers: { 'content-type': 'text/plain' },
                    url
                });
            }
            return makeFetchResponse({ status: 404, url });
        };

        // Slashed branch resolve
        let res = createMockRes();
        await resolveHandler(createMockReq({
            url: '/api/github-resolve?url=' + encodeURIComponent('https://github.com/octocat/site/blob/feature/new-ui/docs/index.html'),
            query: { url: 'https://github.com/octocat/site/blob/feature/new-ui/docs/index.html' }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        const resolvedData = JSON.parse(res.bodyText);
        assert.strictEqual(resolvedData.ref, 'feature/new-ui');
        assert.strictEqual(resolvedData.filePath, 'docs/index.html');
        assert(resolvedData.proxyUrl.startsWith('/gh/octocat/site/b64_'));

        // Graceful fallback to shortest branch when matching-refs API is rate-limited
        res = createMockRes();
        await resolveHandler(createMockReq({
            query: { url: 'https://github.com/octocat/fallback/blob/main/docs/index.html' }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        const fallbackData = JSON.parse(res.bodyText);
        assert.strictEqual(fallbackData.ref, 'main');
        assert.strictEqual(fallbackData.filePath, 'docs/index.html');

        // Repo root resolve via default branch
        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/root-demo' } }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(JSON.parse(res.bodyText).ref, 'develop');

        // Non-HTML file error
        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/site/blob/main/photo.png' } }), res);
        assert.strictEqual(res.statusCode, 400);
        assert.strictEqual(JSON.parse(res.bodyText).code, 'NOT_HTML_FILE');

        // Private / not found error
        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/private-repo/blob/main/index.html' } }), res);
        assert.strictEqual(res.statusCode, 404);
        assert.strictEqual(JSON.parse(res.bodyText).code, 'PRIVATE_OR_NOT_FOUND');

        // Rate limit error
        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/limited/blob/main/index.html' } }), res);
        assert.strictEqual(res.statusCode, 429);
        assert.strictEqual(JSON.parse(res.bodyText).code, 'RATE_LIMITED');

        // Proxy CSS with corrected MIME + rewritten url()
        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/styles/app.css',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: 'styles/app.css' }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.getHeader('content-type'), 'text/css; charset=utf-8');
        assert.strictEqual(res.getHeader('access-control-allow-origin'), '*');
        assert.strictEqual(res.getHeader('cross-origin-resource-policy'), 'cross-origin');
        assert(res.bodyText.includes('url("/gh/octocat/site/main/img/bg.png")'));

        // Proxy ES module JS with corrected MIME + rewritten import
        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/js/app.mjs',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: 'js/app.mjs' }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.getHeader('content-type'), 'text/javascript; charset=utf-8');
        assert(res.bodyText.includes(`'/gh/octocat/site/main/js/mod.js'`));

        // Proxy Range 206 video
        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/video.mp4',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: 'video.mp4' },
            headers: { range: 'bytes=0-6' }
        }), res);
        assert.strictEqual(res.statusCode, 206);
        assert.strictEqual(res.getHeader('content-type'), 'video/mp4');
        assert.strictEqual(res.getHeader('content-range'), 'bytes 0-6/100');

        // Proxy commit SHA immutable cache + SVG MIME
        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/0123456789abcdef0123456789abcdef01234567/logo.svg',
            query: {
                __gh_owner: 'octocat',
                __gh_repo: 'site',
                __gh_ref: '0123456789abcdef0123456789abcdef01234567',
                __gh_path: 'logo.svg'
            }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.getHeader('content-type'), 'image/svg+xml; charset=utf-8');
        assert(String(res.getHeader('cache-control')).includes('immutable'));

        // Proxy traversal rejection
        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/../secret',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: '../secret' }
        }), res);
        assert.strictEqual(res.statusCode, 400);

        // Proxy HTML error page when requested by iframe
        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/missing.html',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: 'missing.html' },
            headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' }
        }), res);
        assert.strictEqual(res.statusCode, 404);
        assert.strictEqual(res.getHeader('content-type'), 'text/html; charset=utf-8');
        assert(res.bodyText.includes('HTTP 404'));

        // Proxy OPTIONS preflight
        res = createMockRes();
        await proxyHandler(createMockReq({ method: 'OPTIONS' }), res);
        assert.strictEqual(res.statusCode, 204);
        assert.strictEqual(res.getHeader('access-control-allow-origin'), '*');

        // 6. Hardened URL / path / srcset / HTML / CSS / JS edge cases
        assert.strictEqual(GitHubUrlUtils.normalizeRepoFilePath('..%2Fsecret'), null);
        assert.strictEqual(GitHubUrlUtils.normalizeRepoFilePath('%2e%2e/secret'), null);
        assert.strictEqual(GitHubUrlUtils.normalizeRepoFilePath('docs%2Findex.html'), null);
        assert.strictEqual(GitHubUrlUtils.normalizeRepoFilePath('dir\\file.html'), null);

        const wrapped = GitHubUrlUtils.parseGitHubUrl('<https://github.com/octocat/hello/blob/main/index.html>');
        assert.strictEqual(wrapped.owner, 'octocat');
        assert.strictEqual(wrapped.repo, 'hello');

        const gistErr = GitHubUrlUtils.parseGitHubUrl('https://gist.github.com/octocat/123456');
        assert.strictEqual(gistErr.code, 'INVALID_URL');
        assert(gistErr.error.toLowerCase().includes('gist'));

        const pagesErr = GitHubUrlUtils.parseGitHubUrl('https://octocat.github.io/demo/');
        assert.strictEqual(pagesErr.code, 'INVALID_URL');
        assert(pagesErr.error.toLowerCase().includes('pages'));

        const editErr = GitHubUrlUtils.parseGitHubUrl('https://github.com/octocat/site/edit/main/docs/index.html');
        assert.strictEqual(editErr.code, 'INVALID_URL');
        assert.strictEqual(editErr.suggestedUrl, 'https://github.com/octocat/site/blob/main/docs/index.html');

        assert.strictEqual(GitHubUrlUtils.isSafeGitHubUrl('https://github.com/octocat/repo/blob/main/index.html'), true);
        assert.strictEqual(GitHubUrlUtils.isSafeGitHubUrl('javascript:alert(1)'), false);
        assert.strictEqual(GitHubUrlUtils.isSafeGitHubUrl('https://evil.example.com/a/b'), false);

        const srcsetEntries = GitHubUrlUtils.splitSrcset('/cdn-cgi/image/w=400,q=80/img.jpg 1x, data:image/svg+xml;utf8,<svg/> 2x, /hi.png');
        assert.strictEqual(srcsetEntries.length, 3);
        assert.strictEqual(srcsetEntries[0].url, '/cdn-cgi/image/w=400,q=80/img.jpg');
        assert.strictEqual(srcsetEntries[0].descriptor, '1x');
        assert.strictEqual(srcsetEntries[1].url, 'data:image/svg+xml;utf8,<svg/>');
        assert.strictEqual(srcsetEntries[1].descriptor, '2x');
        assert.strictEqual(srcsetEntries[2].url, '/hi.png');

        // Single-pass preservation handles "<!--" inside <script> without swallowing real HTML
        const trickyHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'"><script>const open = "<!--";</script ></head><body><img src="/real.png"><!-- <img src="/hidden.png"> --></body></html>`;
        const trickyOut = githubServerUtils.rewriteHtmlDocument(trickyHtml, {
            owner: 'octocat',
            repo: 'site',
            ref: 'main',
            refToken: 'main',
            filePath: 'index.html',
            basePrefix,
            sourceUrl: 'https://github.com/octocat/site/blob/main/index.html'
        });
        assert(!trickyOut.includes('Content-Security-Policy'), 'meta CSP should be stripped inside isolated proxy HTML');
        assert(trickyOut.includes(`src="${basePrefix}real.png"`), 'real image after script containing <!-- must be rewritten');
        assert(trickyOut.includes('<!-- <img src="/hidden.png"> -->'), 'commented image must remain untouched');
        assert(trickyOut.includes('localStorage'), 'shim should include opaque-sandbox Storage fallback');
        assert(trickyOut.includes('github-preview-escape'), 'shim should forward Escape key');
        const trickyShim = trickyOut.match(/<script data-html-previewer-shim="true">([\s\S]*?)<\/script>/);
        assert(trickyShim, 'shim script must exist in tricky HTML');
        new vm.Script(trickyShim[1]);

        // CSS comment preservation
        const cssWithComment = `/* background: url(/ignored.png); */ .hero { background: url(/real.png); }`;
        const cssOut = githubServerUtils.rewriteCssUrls(cssWithComment, basePrefix);
        assert(cssOut.includes('/* background: url(/ignored.png); */'));
        assert(cssOut.includes(`url("${basePrefix}real.png")`));

        // Minified ESM, template literal, comment, and regex safety in rewriteJsImports
        const trickyJs = [
            `import{a}from'/js/min.js';export*from'/js/all.js';`,
            `function f(){}import'/js/after-brace.js';`,
            `// import fake from '/js/comment.js';`,
            `/* import fake2 from '/js/block-comment.js'; */`,
            `const tpl = \`import fake3 from '/js/template.js'\`;`,
            `const re = /foo'bar/; const ok = import('/js/dyn.js');`
        ].join('\n');
        const trickyJsOut = githubServerUtils.rewriteJsImports(trickyJs, basePrefix);
        assert(trickyJsOut.includes(`'${basePrefix}js/min.js'`));
        assert(trickyJsOut.includes(`'${basePrefix}js/all.js'`));
        assert(trickyJsOut.includes(`'${basePrefix}js/after-brace.js'`));
        assert(trickyJsOut.includes(`'${basePrefix}js/dyn.js'`));
        assert(trickyJsOut.includes(`from '/js/comment.js'`));
        assert(trickyJsOut.includes(`from '/js/block-comment.js'`));
        assert(trickyJsOut.includes(`from '/js/template.js'`));

        // 7. Slashed tags disambiguation, index.htm fallback, suggestions, streaming byte cap, and _r cache-bust
        global.fetch = async (url, init = {}) => {
            if (url === 'https://raw.githubusercontent.com/octocat/tagrepo/release/v2/index.html') {
                return makeFetchResponse({ status: 200, body: '<!doctype html><html><body>Tag OK</body></html>', url });
            }
            if (url === 'https://api.github.com/repos/octocat/tagrepo/git/matching-refs/heads/release') {
                return makeFetchResponse({ status: 200, body: '[]', headers: { 'content-type': 'application/json' }, url });
            }
            if (url === 'https://api.github.com/repos/octocat/tagrepo/git/matching-refs/tags/release') {
                return makeFetchResponse({
                    status: 200,
                    body: JSON.stringify([{ ref: 'refs/tags/release/v2' }]),
                    headers: { 'content-type': 'application/json' },
                    url
                });
            }
            if (url === 'https://api.github.com/repos/octocat/htm-repo') {
                return makeFetchResponse({ status: 200, body: JSON.stringify({ default_branch: 'main' }), headers: { 'content-type': 'application/json' }, url });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/htm-repo/main/index.htm') {
                return makeFetchResponse({ status: 200, body: '<!doctype html><html><body>HTM</body></html>', url });
            }
            if (url === 'https://api.github.com/repos/octocat/suggest-repo') {
                return makeFetchResponse({ status: 200, body: JSON.stringify({ default_branch: 'main' }), headers: { 'content-type': 'application/json' }, url });
            }
            if (url === 'https://api.github.com/repos/octocat/suggest-repo/contents?ref=main') {
                return makeFetchResponse({
                    status: 200,
                    body: JSON.stringify([
                        { type: 'file', path: 'README.md' },
                        { type: 'file', path: 'demo.html' }
                    ]),
                    headers: { 'content-type': 'application/json' },
                    url
                });
            }
            if (url === 'https://api.github.com/repos/octocat/suggest-repo/contents/docs?ref=main') {
                return makeFetchResponse({
                    status: 200,
                    body: JSON.stringify([{ type: 'file', path: 'docs/app.html' }]),
                    headers: { 'content-type': 'application/json' },
                    url
                });
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/main/big.png') {
                // Stream > 4 MB with omitted content-length header to test streaming cap redirect
                const bigChunk = new Uint8Array(2 * 1024 * 1024 + 1024);
                let sent = 0;
                return {
                    ok: true,
                    status: 200,
                    url,
                    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
                    body: {
                        getReader() {
                            return {
                                async read() {
                                    if (sent >= 3) return { done: true, value: undefined };
                                    sent += 1;
                                    return { done: false, value: bigChunk };
                                },
                                async cancel() {}
                            };
                        },
                        async cancel() {}
                    }
                };
            }
            if (url === 'https://raw.githubusercontent.com/octocat/site/main/fresh.html') {
                assert.strictEqual(init.cache, 'no-store');
                return makeFetchResponse({
                    status: 200,
                    body: '<!doctype html><html><body>Fresh</body></html>',
                    headers: { 'content-type': 'text/html', etag: '"v1"' },
                    url
                });
            }
            return makeFetchResponse({ status: 404, url });
        };

        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/tagrepo/blob/release/v2/index.html' } }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(JSON.parse(res.bodyText).ref, 'release/v2');
        assert.strictEqual(JSON.parse(res.bodyText).filePath, 'index.html');

        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/htm-repo' } }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(JSON.parse(res.bodyText).filePath, 'index.htm');

        res = createMockRes();
        await resolveHandler(createMockReq({ query: { url: 'https://github.com/octocat/suggest-repo' } }), res);
        assert.strictEqual(res.statusCode, 404);
        const suggestPayload = JSON.parse(res.bodyText);
        assert.strictEqual(suggestPayload.suggestions.length, 2);
        assert.strictEqual(suggestPayload.suggestions[0].filePath, 'demo.html');

        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/big.png',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: 'big.png' }
        }), res);
        assert.strictEqual(res.statusCode, 302);
        assert.strictEqual(res.getHeader('location'), 'https://raw.githubusercontent.com/octocat/site/main/big.png');

        res = createMockRes();
        await proxyHandler(createMockReq({
            url: '/gh/octocat/site/main/fresh.html?_r=12345',
            query: { __gh_owner: 'octocat', __gh_repo: 'site', __gh_ref: 'main', __gh_path: 'fresh.html', _r: '12345' },
            headers: { 'if-none-match': '"v1"' }
        }), res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.getHeader('cache-control'), 'no-store');
        assert.strictEqual(res.getHeader('etag'), undefined);

        // 8. Client-side GitHubPreviewManager behavioral tests via vm
        const fs = require('fs');
        const path = require('path');
        const managerSource = fs.readFileSync(path.join(__dirname, 'js/github/GitHubPreviewManager.js'), 'utf8');
        const storageMap = new Map([['codepreviewer.githubRecentUrls', JSON.stringify([null, { url: 'javascript:alert(1)' }, { url: 'https://github.com/octocat/ok/blob/main/index.html', repoLabel: 'octocat/ok', filePath: 'index.html' }])]]);
        const sandboxCtx = {
            window: {
                GitHubUrlUtils,
                location: { protocol: 'https:', origin: 'https://preview.example', pathname: '/' },
                addEventListener() {}
            },
            document: { documentElement: { classList: { add() {}, remove() {} } }, activeElement: null, contains: () => false },
            localStorage: {
                getItem: (k) => storageMap.get(k) ?? null,
                setItem: (k, v) => storageMap.set(k, v)
            },
            escapeHtml: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
            fetch: async () => makeFetchResponse({ status: 200, body: '<!doctype html><html><body>SPA</body></html>', headers: { 'content-type': 'text/html' } }),
            AbortController,
            setTimeout,
            clearTimeout,
            btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
            Uint8Array,
            URL,
            console
        };
        sandboxCtx.window.fetch = sandboxCtx.fetch;
        vm.runInNewContext(managerSource + '\nthis.GitHubPreviewManager = GitHubPreviewManager;', sandboxCtx);

        let fullPageExited = false;
        const mockFrameWin = {};
        const mockApp = {
            dom: { previewFrame: { contentWindow: mockFrameWin } },
            state: { previewSource: 'github', isPreviewFullPage: true },
            togglePreviewFullPage(v) { if (v === false) fullPageExited = true; },
            updatePreviewModalTitle() {},
            showNotification() {}
        };
        const mgr = new sandboxCtx.GitHubPreviewManager(mockApp);

        // Recent URLs sanitization
        assert.strictEqual(mgr.recentUrls.length, 1);
        assert.strictEqual(mgr.recentUrls[0].repoLabel, 'octocat/ok');

        // SPA HTTP 200 HTML rewrite triggers client fallback (not UPSTREAM_ERROR)
        const spaAttempt = await mgr.tryServerResolve('https://github.com/octocat/site/blob/main/index.html');
        assert.strictEqual(spaAttempt.kind, 'unavailable');

        // Asset extractor ignores <a> and <link rel="canonical">
        const extractedAssets = mgr.extractAssetPathsFromHtml(
            `<html><head><link rel="canonical" href="/canon.html"><link rel="stylesheet" href="/css/main.css"></head><body><a href="/README.md">Docs</a><img src="img/a.png"></body></html>`,
            'docs/index.html'
        );
        assert(extractedAssets.includes('css/main.css'));
        assert(extractedAssets.includes('docs/img/a.png'));
        assert(!extractedAssets.includes('canon.html'));
        assert(!extractedAssets.includes('README.md'));

        // Circular CSS @import does not throw stack overflow
        sandboxCtx.fetch = async (u) => {
            if (u.endsWith('/a.css')) return makeFetchResponse({ status: 200, body: '@import "b.css"; .a{color:red}', url: u });
            if (u.endsWith('/b.css')) return makeFetchResponse({ status: 200, body: '@import "a.css"; .b{color:blue}', url: u });
            if (u.endsWith('/big-img.png')) {
                return makeFetchResponse({ status: 200, body: Buffer.alloc(3 * 1024 * 1024), headers: { 'content-type': 'image/png' }, url: u });
            }
            return makeFetchResponse({ status: 404, url: u });
        };
        const bundle = await mgr.bundleClientAssets(
            'octocat', 'site', 'main', 'index.html',
            `<!doctype html><html><head><link rel="stylesheet" href="a.css"><script type="module">import './mod.js';</script></head><body><img src="big-img.png"></body></html>`
        );
        assert(bundle.html.includes('.a{color:red}'));
        assert(bundle.html.includes('.b{color:blue}'));
        assert(bundle.html.includes('https://raw.githubusercontent.com/octocat/site/main/big-img.png'), 'oversized image should link directly to raw GitHub');
        assert.strictEqual(bundle.skippedCount, 0, 'oversized redirected media should not count as skipped failure');
        assert.strictEqual(bundle.hasRelativeModuleImports, true);

        // handleIframeMessage rejects traversal path and handles Escape
        mgr.currentSession = { owner: 'octocat', repo: 'site', ref: 'main', refToken: 'main', filePath: 'index.html', sourceUrl: 'https://github.com/octocat/site/blob/main/index.html', proxyUrl: '/gh/octocat/site/main/index.html', mode: 'proxy' };
        mgr.handleIframeMessage({ source: mockFrameWin, data: { type: 'github-preview-meta', ref: '../evil', filePath: '../secret.html', title: 'Bad' } });
        assert.strictEqual(mgr.currentSession.ref, 'main');
        assert.strictEqual(mgr.currentSession.filePath, 'index.html');
        mgr.handleIframeMessage({ source: mockFrameWin, data: { type: 'github-preview-escape' } });
        assert.strictEqual(fullPageExited, true);
    } finally {
        global.fetch = originalFetch;
    }

    console.log('GitHub preview tests passed');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
