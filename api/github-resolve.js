'use strict';

const {
    GitHubUrlUtils,
    setProxyCorsHeaders,
    resolveDefaultBranch,
    probeGitHubFile
} = require('./_github-utils.js');

module.exports = async function handler(req, res) {
    setProxyCorsHeaders(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
    }

    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end(JSON.stringify({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }));
        return;
    }

    let rawUrl = '';
    if (req.query && typeof req.query.url === 'string') {
        rawUrl = req.query.url;
    } else if (req.url) {
        try {
            const parsedReqUrl = new URL(req.url, 'http://localhost');
            rawUrl = parsedReqUrl.searchParams.get('url') || '';
        } catch (_err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Malformed request URL.', code: 'INVALID_URL' }));
            return;
        }
    }

    const parsed = GitHubUrlUtils.parseGitHubUrl(rawUrl);
    if (parsed.error) {
        res.statusCode = 400;
        res.end(JSON.stringify({
            error: parsed.error,
            code: parsed.code,
            ...(parsed.suggestedUrl ? { suggestedUrl: parsed.suggestedUrl } : {})
        }));
        return;
    }

    try {
        let candidates = parsed.candidates;

        if (parsed.isRepoRoot) {
            const branchInfo = await resolveDefaultBranch(parsed.owner, parsed.repo);
            if (branchInfo.error) {
                res.statusCode = branchInfo.error.status;
                res.end(JSON.stringify({ error: branchInfo.error.error, code: branchInfo.error.code }));
                return;
            }
            const branches = branchInfo.branch ? [branchInfo.branch] : branchInfo.fallbackBranches;
            candidates = branches.map((branch) => ({
                ref: branch,
                displayRef: branch,
                filePath: 'index.html'
            }));
        }

        // Fast fail when a direct file URL clearly points at a non-HTML extension
        if (!parsed.isRepoRoot && !parsed.isTree && candidates.length === 1) {
            const ext = GitHubUrlUtils.getFileExtension(candidates[0].filePath);
            if (ext && !GitHubUrlUtils.isHtmlPath(candidates[0].filePath)) {
                res.statusCode = 400;
                res.end(JSON.stringify({
                    error: `The linked file (${candidates[0].filePath}) is not an HTML file. Paste a link to an .html, .htm, or .xhtml file.`,
                    code: 'NOT_HTML_FILE'
                }));
                return;
            }
        }

        const result = await probeGitHubFile(parsed.owner, parsed.repo, candidates, {
            tryIndexHtm: parsed.isRepoRoot || parsed.isTree,
            suggestHtmlFiles: parsed.isRepoRoot || parsed.isTree
        });
        if (result.error) {
            res.statusCode = result.error.status;
            res.end(JSON.stringify({
                error: result.error.error,
                code: result.error.code,
                ...(result.error.resetAt ? { resetAt: result.error.resetAt } : {}),
                ...(result.error.suggestions ? { suggestions: result.error.suggestions } : {})
            }));
            return;
        }

        res.statusCode = 200;
        res.end(JSON.stringify(result.data));
    } catch (err) {
        const isAbort = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
        res.statusCode = 502;
        res.end(JSON.stringify({
            error: isAbort
                ? 'Timed out while contacting GitHub. Please try again.'
                : 'Unable to reach GitHub right now. Please try again shortly.',
            code: isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR'
        }));
    }
};
