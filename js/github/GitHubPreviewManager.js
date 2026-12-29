/**
 * Manages direct previewing of HTML pages hosted on GitHub repositories.
 * Uses the Vercel serverless proxy (/api/github-resolve + /gh/...) when available,
 * and transparently falls back to direct client-side raw.githubusercontent.com
 * fetching with VFS bundling on static-only hosts.
 */
class GitHubPreviewManager {
    constructor(app) {
        this.app = app;
        this.RECENT_STORAGE_KEY = 'codepreviewer.githubRecentUrls';
        this.MAX_RECENT_URLS = 5;
        this.CLIENT_MAX_ASSETS = 60;
        this.CLIENT_CONCURRENCY = 6;
        this.CLIENT_FETCH_TIMEOUT_MS = 8000;
        this.SERVER_RESOLVE_TIMEOUT_MS = 12000;
        this.PROXY_IFRAME_TIMEOUT_MS = 15000;

        this.activeRequestSeq = 0;
        this.proxyLoadTimer = null;
        this.currentSession = null; // { owner, repo, ref, filePath, fileName, sourceUrl, proxyUrl, rawUrl, mode }
        this.recentUrls = this.loadRecentUrls();
        this.metaListenerBound = false;
    }

    init() {
        this.bindEvents();
        this.renderRecentUrls();
        this.checkQueryParamAutoLoad();
    }

    bindEvents() {
        const { dom } = this.app;

        dom.githubPreviewBtn?.addEventListener('click', () => this.openModal());
        dom.githubModalCloseBtn?.addEventListener('click', () => this.closeModal());
        dom.githubModal?.addEventListener('click', (e) => {
            if (e.target === dom.githubModal) this.closeModal();
        });

        dom.githubUrlForm?.addEventListener('submit', (e) => {
            e.preventDefault();
            this.loadFromInput({ fullPage: false });
        });

        dom.githubLoadFullPageBtn?.addEventListener('click', () => {
            this.loadFromInput({ fullPage: true });
        });

        dom.githubUrlInput?.addEventListener('input', () => {
            this.updateClearButtonVisibility();
            if (dom.githubErrorBox && !dom.githubErrorBox.hidden) {
                this.hideError();
            }
        });

        dom.githubUrlClearBtn?.addEventListener('click', () => {
            if (dom.githubUrlInput) {
                dom.githubUrlInput.value = '';
                dom.githubUrlInput.focus();
            }
            this.updateClearButtonVisibility();
            this.hideError();
        });

        dom.githubRecentClearBtn?.addEventListener('click', () => {
            this.recentUrls = [];
            this.saveRecentUrls();
            this.renderRecentUrls();
        });

        dom.githubChangeUrlBtn?.addEventListener('click', () => {
            this.openModal(this.currentSession?.sourceUrl || '');
        });

        dom.githubBarShareBtn?.addEventListener('click', () => {
            this.copyShareLink();
        });

        dom.githubBackWorkspaceBtn?.addEventListener('click', () => {
            this.exitGitHubPreviewToWorkspace();
        });

        dom.githubAutoloadCancelBtn?.addEventListener('click', () => {
            this.activeRequestSeq += 1;
            this.clearAutoloadOverlay();
            this.setLoading(false);
        });

        if (!this.metaListenerBound) {
            this.metaListenerBound = true;
            window.addEventListener('message', (event) => this.handleIframeMessage(event));
        }
    }

    showAutoloadOverlay(statusText = 'Loading GitHub preview...', urlText = '') {
        const { dom } = this.app;
        document.documentElement.classList.add('github-autoload-pending');
        if (dom.githubAutoloadOverlay) {
            dom.githubAutoloadOverlay.hidden = false;
        }
        if (dom.githubAutoloadStatus && statusText) {
            dom.githubAutoloadStatus.textContent = statusText;
        }
        if (dom.githubAutoloadUrl) {
            dom.githubAutoloadUrl.textContent = urlText || '';
        }
    }

    clearAutoloadOverlay() {
        const { dom } = this.app;
        document.documentElement.classList.remove('github-autoload-pending');
        if (dom.githubAutoloadOverlay) {
            dom.githubAutoloadOverlay.hidden = true;
        }
    }

    async copyShareLink() {
        const sourceUrl = this.currentSession?.sourceUrl;
        if (!sourceUrl) return;
        const shareUrl = `${window.location.origin}${window.location.pathname}?github_url=${encodeURIComponent(sourceUrl)}`;
        const btn = this.app.dom.githubBarShareBtn;
        const restoreLabel = () => {
            if (btn) btn.textContent = 'Copy Link';
        };
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(shareUrl);
                if (btn) btn.textContent = 'Copied!';
                this.app.showNotification('Shareable full-page link copied.', 'success');
                setTimeout(restoreLabel, 1500);
                return;
            }
        } catch (_err) {
            // Fall through to notification fallback
        }
        window.prompt('Copy shareable preview link:', shareUrl);
    }

    checkQueryParamAutoLoad() {
        try {
            const utils = window.GitHubUrlUtils;
            const extracted = utils?.extractGitHubQueryParam
                ? utils.extractGitHubQueryParam(window.location.search)
                : null;

            if (!extracted) {
                this.clearAutoloadOverlay();
                return;
            }

            if (this.app.dom.githubUrlInput) {
                this.app.dom.githubUrlInput.value = extracted.url;
                this.updateClearButtonVisibility();
            }

            if (!extracted.url) {
                this.clearAutoloadOverlay();
                this.openModal('');
                this.showError(
                    'The github_url parameter is empty. Paste a link to an HTML file on github.com or raw.githubusercontent.com.',
                    'INVALID_URL'
                );
                return;
            }

            if (extracted.fullPage) {
                this.showAutoloadOverlay('Loading GitHub preview...', extracted.url);
            }

            this.loadUrl(extracted.url, { fullPage: extracted.fullPage, openedFromQuery: true });
        } catch (_err) {
            this.clearAutoloadOverlay();
            this.openModal('');
            this.showError('Could not parse the github_url query parameter. Paste a valid GitHub HTML link below.', 'INVALID_URL');
        }
    }

    isModalOpen() {
        return this.app.dom.githubModal?.getAttribute('aria-hidden') === 'false';
    }

    openModal(prefillUrl = '') {
        const { dom } = this.app;
        if (!dom.githubModal) return;

        if (prefillUrl && dom.githubUrlInput) {
            dom.githubUrlInput.value = prefillUrl;
        } else if (this.currentSession?.sourceUrl && dom.githubUrlInput && !dom.githubUrlInput.value) {
            dom.githubUrlInput.value = this.currentSession.sourceUrl;
        }

        this.updateClearButtonVisibility();
        this.hideError();
        this.setLoading(false);
        this.renderRecentUrls();

        dom.githubModal.hidden = false;
        dom.githubModal.setAttribute('aria-hidden', 'false');
        this.app.updateDockDividerVisibility();
        this.app.updateBackgroundScrollLock();

        setTimeout(() => {
            dom.githubUrlInput?.focus();
            dom.githubUrlInput?.select?.();
        }, 40);
    }

    closeModal() {
        const { dom } = this.app;
        if (!dom.githubModal) return;

        this.activeRequestSeq += 1;
        this.setLoading(false);
        dom.githubModal.setAttribute('aria-hidden', 'true');
        dom.githubModal.hidden = true;
        this.app.updateDockDividerVisibility();
        this.app.updateBackgroundScrollLock();
    }

    updateClearButtonVisibility() {
        const { dom } = this.app;
        if (!dom.githubUrlClearBtn || !dom.githubUrlInput) return;
        dom.githubUrlClearBtn.hidden = dom.githubUrlInput.value.length === 0;
    }

    setLoading(isLoading, statusText = 'Resolving repository and branch...') {
        const { dom } = this.app;
        if (dom.githubStatusBox) {
            dom.githubStatusBox.hidden = !isLoading;
        }
        if (dom.githubStatusText && statusText) {
            dom.githubStatusText.textContent = statusText;
        }
        if (dom.githubLoadBtn) {
            dom.githubLoadBtn.disabled = isLoading;
            dom.githubLoadBtn.setAttribute('aria-busy', String(isLoading));
        }
        if (dom.githubLoadFullPageBtn) {
            dom.githubLoadFullPageBtn.disabled = isLoading;
        }
        if (dom.githubUrlInput) {
            dom.githubUrlInput.disabled = isLoading;
        }
    }

    getErrorTitle(code) {
        const titles = {
            INVALID_URL: 'Invalid GitHub URL',
            NOT_HTML_FILE: 'Not an HTML file',
            PRIVATE_OR_NOT_FOUND: 'Repository or file not found',
            ACCESS_DENIED: 'Access denied',
            RATE_LIMITED: 'GitHub rate limit reached',
            FILE_TOO_LARGE: 'File too large',
            UPSTREAM_TIMEOUT: 'Request timed out',
            UPSTREAM_ERROR: 'Unable to fetch from GitHub',
            NETWORK_ERROR: 'Network error'
        };
        return titles[code] || 'Preview failed';
    }

    showError(message, code = 'ERROR') {
        const { dom } = this.app;
        if (!dom.githubErrorBox) {
            this.app.showNotification(message, 'error');
            return;
        }
        if (dom.githubErrorTitle) {
            dom.githubErrorTitle.textContent = this.getErrorTitle(code);
        }
        if (dom.githubErrorCode) {
            dom.githubErrorCode.textContent = code.replace(/_/g, ' ');
        }
        if (dom.githubErrorMessage) {
            dom.githubErrorMessage.textContent = message;
        }
        dom.githubErrorBox.hidden = false;
    }

    hideError() {
        if (this.app.dom.githubErrorBox) {
            this.app.dom.githubErrorBox.hidden = true;
        }
    }

    showFrameLoading(isLoading, message = 'Loading GitHub page...') {
        const { dom } = this.app;
        if (dom.previewLoadingOverlay) {
            dom.previewLoadingOverlay.hidden = !isLoading;
        }
        if (dom.previewLoadingText && message) {
            dom.previewLoadingText.textContent = message;
        }
    }

    clearProxyLoadTimer() {
        if (this.proxyLoadTimer) {
            clearTimeout(this.proxyLoadTimer);
            this.proxyLoadTimer = null;
        }
    }

    async loadFromInput({ fullPage = false } = {}) {
        const rawUrl = this.app.dom.githubUrlInput?.value || '';
        await this.loadUrl(rawUrl, { fullPage });
    }

    async loadUrl(rawUrl, { fullPage = false, openedFromQuery = false } = {}) {
        const utils = window.GitHubUrlUtils;
        if (!utils) {
            this.clearAutoloadOverlay();
            if (openedFromQuery) this.openModal(rawUrl);
            this.showError('GitHub URL parser failed to load.', 'ERROR');
            return;
        }

        const parsed = utils.parseGitHubUrl(rawUrl);
        if (parsed.error) {
            this.clearAutoloadOverlay();
            if (openedFromQuery) this.openModal(rawUrl);
            this.showError(parsed.error, parsed.code);
            return;
        }

        const requestSeq = ++this.activeRequestSeq;
        this.hideError();
        this.setLoading(true, 'Resolving repository and branch...');
        if (openedFromQuery && this.app.dom.githubAutoloadStatus) {
            this.app.dom.githubAutoloadStatus.textContent = 'Resolving repository and branch...';
        }

        const fail = (message, code) => {
            this.setLoading(false);
            this.clearAutoloadOverlay();
            if (openedFromQuery) this.openModal(rawUrl);
            this.showError(message, code);
        };

        try {
            const proxyAttempt = await this.tryServerResolve(rawUrl);
            if (requestSeq !== this.activeRequestSeq) return;

            if (proxyAttempt.kind === 'error') {
                fail(proxyAttempt.error, proxyAttempt.code);
                return;
            }

            if (proxyAttempt.kind === 'resolved') {
                this.setLoading(false);
                this.recordRecentUrl(proxyAttempt.data.sourceUrl, `${proxyAttempt.data.owner}/${proxyAttempt.data.repo}`, proxyAttempt.data.filePath);
                this.closeModal();
                this.clearAutoloadOverlay();
                this.mountProxyPreview(proxyAttempt.data, { fullPage });
                return;
            }

            // Serverless proxy unavailable (e.g. local static server): fall back to client-side raw fetch
            const fallbackMsg = 'Proxy unavailable — loading directly from GitHub...';
            this.setLoading(true, fallbackMsg);
            if (openedFromQuery && this.app.dom.githubAutoloadStatus) {
                this.app.dom.githubAutoloadStatus.textContent = fallbackMsg;
            }
            const clientResult = await this.resolveAndBundleClientSide(parsed, (msg) => {
                if (requestSeq === this.activeRequestSeq) {
                    this.setLoading(true, msg);
                    if (openedFromQuery && this.app.dom.githubAutoloadStatus) {
                        this.app.dom.githubAutoloadStatus.textContent = msg;
                    }
                }
            });
            if (requestSeq !== this.activeRequestSeq) return;

            if (clientResult.error) {
                fail(clientResult.error, clientResult.code);
                return;
            }

            this.setLoading(false);
            this.recordRecentUrl(clientResult.session.sourceUrl, `${clientResult.session.owner}/${clientResult.session.repo}`, clientResult.session.filePath);
            this.closeModal();
            this.clearAutoloadOverlay();
            this.mountClientPreview(clientResult.session, clientResult.html, { fullPage });
        } catch (err) {
            if (requestSeq !== this.activeRequestSeq) return;
            fail(err?.message || 'Unexpected error while loading from GitHub.', 'NETWORK_ERROR');
        }
    }

    async tryServerResolve(rawUrl) {
        if (window.location.protocol === 'file:') {
            return { kind: 'unavailable' };
        }

        const endpoint = `/api/github-resolve?url=${encodeURIComponent(rawUrl)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.SERVER_RESOLVE_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(endpoint, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: controller.signal
            });
        } catch (err) {
            if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
                return {
                    kind: 'error',
                    code: 'UPSTREAM_TIMEOUT',
                    error: 'Timed out while resolving that GitHub URL. Please try again.'
                };
            }
            return { kind: 'unavailable' };
        } finally {
            clearTimeout(timer);
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const isJson = contentType.includes('application/json');

        // On pure static servers without Vercel api/ routes, /api/github-resolve returns HTML 404 or 405
        if (!isJson) {
            if (response.status === 404 || response.status === 405 || response.status === 501) {
                return { kind: 'unavailable' };
            }
            return {
                kind: 'error',
                code: 'UPSTREAM_ERROR',
                error: `Unexpected server response (HTTP ${response.status}).`
            };
        }

        let payload;
        try {
            payload = await response.json();
        } catch (_err) {
            return { kind: 'unavailable' };
        }

        if (response.ok && payload && payload.proxyUrl) {
            return { kind: 'resolved', data: payload };
        }

        return {
            kind: 'error',
            code: payload?.code || 'UPSTREAM_ERROR',
            error: payload?.error || `Failed to resolve GitHub URL (HTTP ${response.status}).`
        };
    }

    mountProxyPreview(data, { fullPage = false } = {}) {
        const session = {
            ...data,
            mode: 'proxy'
        };
        this.currentSession = session;
        this.app.state.previewSource = 'github';

        this.app.revokeTrackedObjectUrls(this.app.state.previewAssetUrls);
        this.app.state.previewBlobUrlCache.clear();
        this.app.consoleBridge.clear();

        // Replace iframe without allow-same-origin for strict isolation of untrusted GitHub HTML
        const iframe = this.app.replacePreviewIframe({
            sandbox: 'allow-scripts allow-forms allow-popups allow-downloads',
            skipAboutBlank: true
        });
        this.updateGitHubBar(session);
        this.app.updatePreviewModalTitle(session.fileName || session.filePath);

        this.clearProxyLoadTimer();
        this.showFrameLoading(true, `Loading ${session.owner}/${session.repo}/${session.filePath}...`);

        const onLoad = () => {
            this.clearProxyLoadTimer();
            this.showFrameLoading(false);
        };
        iframe.addEventListener('load', onLoad, { once: true });

        this.proxyLoadTimer = setTimeout(() => {
            this.showFrameLoading(false);
        }, this.PROXY_IFRAME_TIMEOUT_MS);

        iframe.src = session.proxyUrl;
        this.app.toggleModal(true, { keepGitHubSource: true });
        if (fullPage) {
            this.app.togglePreviewFullPage(true);
        }
    }

    mountClientPreview(session, bundledHtml, { fullPage = false } = {}) {
        this.currentSession = session;
        this.app.state.previewSource = 'github';

        this.app.revokeTrackedObjectUrls(this.app.state.previewAssetUrls);
        this.app.state.previewBlobUrlCache.clear();
        this.app.consoleBridge.clear();

        // Safe opaque-origin sandbox works cleanly with inlined CSS/JS and data: asset URLs
        this.app.replacePreviewIframe({
            sandbox: 'allow-scripts allow-forms allow-popups allow-downloads',
            skipAboutBlank: true
        });
        this.updateGitHubBar(session);
        this.app.updatePreviewModalTitle(session.fileName || session.filePath);
        this.showFrameLoading(false);

        this.app.previewRenderer.safeWritePreviewFrame(bundledHtml);
        this.app.toggleModal(true, { keepGitHubSource: true });
        if (fullPage) {
            this.app.togglePreviewFullPage(true);
        }

        if (session.skippedAssets > 0) {
            this.app.showNotification(
                `Loaded in client fallback mode (${session.skippedAssets} asset${session.skippedAssets === 1 ? '' : 's'} could not be prefetched).`,
                'warn'
            );
        }
    }

    async refreshCurrentPreview() {
        if (!this.currentSession) return;
        const { sourceUrl, mode, proxyUrl } = this.currentSession;

        if (mode === 'proxy' && proxyUrl) {
            this.app.consoleBridge.clear();
            const iframe = this.app.replacePreviewIframe({
                sandbox: 'allow-scripts allow-forms allow-popups allow-downloads',
                skipAboutBlank: true
            });
            this.clearProxyLoadTimer();
            this.showFrameLoading(true, `Refreshing ${this.currentSession.filePath}...`);
            iframe.addEventListener('load', () => {
                this.clearProxyLoadTimer();
                this.showFrameLoading(false);
            }, { once: true });
            this.proxyLoadTimer = setTimeout(() => this.showFrameLoading(false), this.PROXY_IFRAME_TIMEOUT_MS);
            const sep = proxyUrl.includes('?') ? '&' : '?';
            iframe.src = `${proxyUrl}${sep}_r=${Date.now()}`;
            this.app.showNotification('GitHub preview refreshed.', 'success');
            return;
        }

        await this.loadUrl(sourceUrl, { fullPage: this.app.state.isPreviewFullPage });
    }

    exitGitHubPreviewToWorkspace() {
        this.clearProxyLoadTimer();
        this.showFrameLoading(false);
        this.currentSession = null;
        this.app.state.previewSource = 'workspace';
        this.hideGitHubBar();
        this.app.updatePreviewModalTitle('Preview');
        this.app.replacePreviewIframe({ sandbox: 'allow-scripts allow-same-origin' });

        if (this.app.getPreviewAvailability().allowed) {
            this.app.renderPreview('modal');
        } else {
            this.app.toggleModal(false);
        }
    }

    updateGitHubBar(session) {
        const { dom } = this.app;
        if (!dom.githubPreviewBar) return;

        dom.githubPreviewBar.hidden = false;
        if (dom.githubBarRepo) dom.githubBarRepo.textContent = `${session.owner}/${session.repo}`;
        if (dom.githubBarBranch) dom.githubBarBranch.textContent = session.ref;
        if (dom.githubBarPath) {
            dom.githubBarPath.textContent = session.filePath;
            dom.githubBarPath.title = session.filePath;
        }
        if (dom.githubBarMode) {
            const isProxy = session.mode === 'proxy';
            dom.githubBarMode.textContent = isProxy ? 'Proxy' : 'Client';
            dom.githubBarMode.title = isProxy
                ? 'Served via Vercel serverless proxy with full MIME types and asset resolution'
                : 'Loaded directly in browser via raw.githubusercontent.com fallback';
            dom.githubBarMode.classList.toggle('is-client', !isProxy);
        }
        if (dom.githubBarOpenLink) {
            dom.githubBarOpenLink.href = session.sourceUrl;
        }
    }

    hideGitHubBar() {
        if (this.app.dom.githubPreviewBar) {
            this.app.dom.githubPreviewBar.hidden = true;
        }
    }

    handleIframeMessage(event) {
        const data = event?.data;
        if (!data || event.source !== this.app.dom.previewFrame?.contentWindow) return;
        if (data.type !== 'github-preview-meta') return;
        if (!this.currentSession || this.app.state.previewSource !== 'github') return;

        const utils = window.GitHubUrlUtils;
        const nextFilePath = typeof data.filePath === 'string' && data.filePath ? data.filePath : this.currentSession.filePath;
        const nextRef = typeof data.ref === 'string' && data.ref ? data.ref : this.currentSession.ref;
        const nextSourceUrl = utils
            ? utils.buildBlobUrl(this.currentSession.owner, this.currentSession.repo, nextRef, nextFilePath)
            : (data.sourceUrl || this.currentSession.sourceUrl);
        const nextProxyUrl = utils && this.currentSession.refToken
            ? utils.buildProxyUrl(this.currentSession.owner, this.currentSession.repo, this.currentSession.refToken, nextFilePath)
            : this.currentSession.proxyUrl;
        const fileName = nextFilePath.includes('/') ? nextFilePath.slice(nextFilePath.lastIndexOf('/') + 1) : nextFilePath;

        this.currentSession = {
            ...this.currentSession,
            ref: nextRef,
            filePath: nextFilePath,
            fileName,
            sourceUrl: nextSourceUrl,
            proxyUrl: nextProxyUrl
        };

        this.updateGitHubBar(this.currentSession);
        this.app.updatePreviewModalTitle(data.title || fileName);
    }

    // ─── Client-Side Fallback (used only when /api/github-resolve is absent) ────

    async fetchWithTimeout(url, options = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.CLIENT_FETCH_TIMEOUT_MS);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    async resolveAndBundleClientSide(parsed, onStatus) {
        const utils = window.GitHubUrlUtils;
        let candidates = parsed.candidates;

        if (parsed.isRepoRoot) {
            onStatus('Detecting default branch...');
            const branches = await this.detectDefaultBranchesClient(parsed.owner, parsed.repo);
            candidates = branches.map((b) => ({ ref: b, displayRef: b, filePath: 'index.html' }));
        }

        if (!parsed.isRepoRoot && !parsed.isTree && candidates.length === 1) {
            const ext = utils.getFileExtension(candidates[0].filePath);
            if (ext && !utils.isHtmlPath(candidates[0].filePath)) {
                return {
                    error: `The linked file (${candidates[0].filePath}) is not an HTML file. Paste a link to an .html, .htm, or .xhtml file.`,
                    code: 'NOT_HTML_FILE'
                };
            }
        }

        let resolved = null;
        let htmlText = '';
        const seenRawUrls = new Set();
        for (const candidate of candidates) {
            const rawUrl = utils.buildRawUrl(parsed.owner, parsed.repo, candidate.ref, candidate.filePath);
            if (seenRawUrls.has(rawUrl)) continue;
            seenRawUrls.add(rawUrl);

            let res;
            try {
                res = await this.fetchWithTimeout(rawUrl);
            } catch (_err) {
                return {
                    error: 'Could not connect to GitHub. Check your network connection and CORS/firewall settings.',
                    code: 'NETWORK_ERROR'
                };
            }

            if (res.ok) {
                const text = await res.text();
                const matchingGroup = candidates.filter(
                    (c) => utils.buildRawUrl(parsed.owner, parsed.repo, c.ref, c.filePath) === rawUrl
                );
                const exact = await this.disambiguateCandidateClient(parsed.owner, parsed.repo, matchingGroup);
                const ext = utils.getFileExtension(exact.filePath);
                if (!utils.isHtmlPath(exact.filePath) && (ext || !utils.looksLikeHtmlContent(text))) {
                    return {
                        error: `The linked file (${exact.filePath}) is not an HTML document.`,
                        code: 'NOT_HTML_FILE'
                    };
                }
                resolved = exact;
                htmlText = text;
                break;
            }

            if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
                return {
                    error: 'GitHub rate limit reached. Please wait a moment and try again.',
                    code: 'RATE_LIMITED'
                };
            }
            if (res.status === 401 || res.status === 403) {
                return {
                    error: `Access denied for ${parsed.owner}/${parsed.repo}. Only public repositories can be previewed in client mode.`,
                    code: 'ACCESS_DENIED'
                };
            }
            if (res.status !== 404) {
                return {
                    error: `GitHub returned HTTP ${res.status}. Please try again shortly.`,
                    code: 'UPSTREAM_ERROR'
                };
            }
        }

        if (!resolved) {
            return {
                error: `Could not find that file in ${parsed.owner}/${parsed.repo}. Verify the branch and path exist and that the repository is public.`,
                code: 'PRIVATE_OR_NOT_FOUND'
            };
        }

        onStatus('Bundling linked stylesheets, scripts, and assets...');
        const bundleResult = await this.bundleClientAssets(parsed.owner, parsed.repo, resolved.ref, resolved.filePath, htmlText);
        const displayRef = utils.normalizeDisplayRef(resolved.ref);
        const fileName = resolved.filePath.includes('/')
            ? resolved.filePath.slice(resolved.filePath.lastIndexOf('/') + 1)
            : resolved.filePath;

        return {
            html: bundleResult.html,
            session: {
                owner: parsed.owner,
                repo: parsed.repo,
                ref: displayRef,
                filePath: resolved.filePath,
                fileName,
                sourceUrl: utils.buildBlobUrl(parsed.owner, parsed.repo, displayRef, resolved.filePath),
                rawUrl: utils.buildRawUrl(parsed.owner, parsed.repo, resolved.ref, resolved.filePath),
                proxyUrl: null,
                mode: 'client',
                skippedAssets: bundleResult.skippedCount
            }
        };
    }

    async detectDefaultBranchesClient(owner, repo) {
        try {
            const res = await this.fetchWithTimeout(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
            if (res.ok) {
                const json = await res.json();
                if (json?.default_branch) return [json.default_branch];
            }
        } catch (_err) {
            // Fall through to common names
        }
        return ['main', 'master', 'gh-pages'];
    }

    async disambiguateCandidateClient(owner, repo, candidates) {
        const utils = window.GitHubUrlUtils;
        if (!candidates || candidates.length <= 1) return candidates[0];
        if (utils.isCommitSha(candidates[0].ref)) return candidates[0];

        const firstRef = candidates[0].ref;
        const refNamespace = firstRef.startsWith('refs/tags/') ? 'tags' : 'heads';
        const strippedFirst = utils.normalizeDisplayRef(firstRef);
        try {
            const res = await this.fetchWithTimeout(
                `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/${refNamespace}/${encodeURIComponent(strippedFirst)}`
            );
            if (res.ok) {
                const json = await res.json();
                if (Array.isArray(json)) {
                    const prefix = `refs/${refNamespace}/`;
                    const refSet = new Set(
                        json
                            .map((item) => (typeof item?.ref === 'string' && item.ref.startsWith(prefix) ? item.ref.slice(prefix.length) : ''))
                            .filter(Boolean)
                    );
                    for (let i = candidates.length - 1; i >= 0; i--) {
                        if (refSet.has(utils.normalizeDisplayRef(candidates[i].ref))) {
                            return candidates[i];
                        }
                    }
                }
            }
        } catch (_err) {
            // Gracefully fall back to shortest candidate
        }
        return candidates[0];
    }

    resolveRepoAssetPath(refUrl, currentFilePath) {
        const utils = window.GitHubUrlUtils;
        if (typeof refUrl !== 'string') return null;
        const trimmed = refUrl.trim();
        if (!trimmed || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(trimmed)) return null;

        const cleanPath = trimmed.split(/[?#]/)[0];
        if (!cleanPath) return null;

        if (cleanPath.startsWith('/')) {
            return utils.normalizeRepoFilePath(cleanPath.slice(1));
        }

        const baseDir = currentFilePath.includes('/')
            ? currentFilePath.slice(0, currentFilePath.lastIndexOf('/'))
            : '';
        const combined = baseDir ? `${baseDir}/${cleanPath}` : cleanPath;
        return utils.normalizeRepoFilePath(combined);
    }

    extractAssetPathsFromHtml(html, currentFilePath) {
        const paths = new Set();
        const add = (val) => {
            const resolved = this.resolveRepoAssetPath(val, currentFilePath);
            if (resolved) paths.add(resolved);
        };

        const stripped = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => {
            const srcMatch = m.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
            if (srcMatch) add(srcMatch[1]);
            return '';
        });

        const attrPattern = /\b(?:href|src|poster)\s*=\s*["']([^"']+)["']/gi;
        let match;
        while ((match = attrPattern.exec(stripped)) !== null) {
            add(match[1]);
        }

        const srcsetPattern = /\bsrcset\s*=\s*["']([^"']+)["']/gi;
        while ((match = srcsetPattern.exec(stripped)) !== null) {
            match[1].split(',').forEach((entry) => {
                const urlPart = entry.trim().split(/\s+/)[0];
                if (urlPart) add(urlPart);
            });
        }

        const styleUrlPattern = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
        while ((match = styleUrlPattern.exec(stripped)) !== null) {
            add(match[1]);
        }

        return Array.from(paths);
    }

    extractCssAssetPaths(cssText, currentCssPath) {
        const paths = new Set();
        const add = (val) => {
            const resolved = this.resolveRepoAssetPath(val, currentCssPath);
            if (resolved) paths.add(resolved);
        };
        let match;
        const urlPattern = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
        while ((match = urlPattern.exec(cssText)) !== null) add(match[1]);
        const importPattern = /@import\s+(?:url\(\s*)?["']([^"']+)["']/gi;
        while ((match = importPattern.exec(cssText)) !== null) add(match[1]);
        return Array.from(paths);
    }

    arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunkSize = 0x8000;
        let binary = '';
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }

    async bundleClientAssets(owner, repo, ref, mainFilePath, mainHtml) {
        const utils = window.GitHubUrlUtils;
        const fetched = new Map();
        const queue = this.extractAssetPathsFromHtml(mainHtml, mainFilePath)
            .filter((p) => !utils.isHtmlPath(p));
        const seen = new Set(queue);
        let skippedCount = 0;

        const fetchOne = async (repoPath) => {
            const rawUrl = utils.buildRawUrl(owner, repo, ref, repoPath);
            try {
                const res = await this.fetchWithTimeout(rawUrl);
                if (!res.ok) {
                    skippedCount += 1;
                    return;
                }
                const mime = utils.getMimeTypeFromPath(repoPath) || 'application/octet-stream';
                const baseMime = mime.split(';')[0].trim().toLowerCase();
                const isText = baseMime.startsWith('text/')
                    || baseMime === 'application/json'
                    || baseMime === 'application/xml'
                    || baseMime === 'application/manifest+json'
                    || baseMime === 'image/svg+xml';

                if (isText) {
                    const text = await res.text();
                    fetched.set(repoPath, { mime: baseMime, isText: true, text });
                    if (baseMime === 'text/css') {
                        const subPaths = this.extractCssAssetPaths(text, repoPath);
                        for (const sp of subPaths) {
                            if (!seen.has(sp) && seen.size < this.CLIENT_MAX_ASSETS) {
                                seen.add(sp);
                                queue.push(sp);
                            }
                        }
                    }
                } else {
                    const buf = await res.arrayBuffer();
                    const dataUrl = `data:${baseMime};base64,${this.arrayBufferToBase64(buf)}`;
                    fetched.set(repoPath, { mime: baseMime, isText: false, dataUrl });
                }
            } catch (_err) {
                skippedCount += 1;
            }
        };

        while (queue.length > 0 && fetched.size + skippedCount < this.CLIENT_MAX_ASSETS) {
            const batch = queue.splice(0, this.CLIENT_CONCURRENCY);
            await Promise.all(batch.map(fetchOne));
        }

        const toDataUrl = (entry) => {
            if (!entry) return null;
            if (!entry.isText) return entry.dataUrl;
            return `data:${entry.mime};charset=utf-8,${encodeURIComponent(entry.text)}`;
        };

        const rewriteCss = (cssText, cssPath) => {
            let updated = cssText.replace(/@import\s+(?:url\(\s*)?["']([^"']+)["'](?:\s*\))?\s*;/gi, (m, refUrl) => {
                const resolvedPath = this.resolveRepoAssetPath(refUrl, cssPath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                if (entry && entry.isText && entry.mime === 'text/css') {
                    return rewriteCss(entry.text, resolvedPath);
                }
                return m;
            });
            updated = updated.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (m, _q, refUrl) => {
                const resolvedPath = this.resolveRepoAssetPath(refUrl, cssPath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                const dataUrl = toDataUrl(entry);
                return dataUrl ? `url("${dataUrl}")` : m;
            });
            return updated;
        };

        let html = mainHtml;
        const rewriteHtmlTags = (markup) => {
            let out = markup.replace(/<link([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*?)>/gi, (m, before, href, after) => {
                const resolvedPath = this.resolveRepoAssetPath(href, mainFilePath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                if (!entry) return m;
                if (entry.mime === 'text/css' && /\brel\s*=\s*["'][^"']*stylesheet/i.test(`${before} ${after}`)) {
                    return `<style data-gh-path="${escapeHtml(resolvedPath)}">\n${rewriteCss(entry.text, resolvedPath)}\n</style>`;
                }
                const dataUrl = toDataUrl(entry);
                return dataUrl ? m.replace(/href\s*=\s*["'][^"']*["']/i, `href="${dataUrl}"`) : m;
            });

            out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs, css) => {
                return `<style${attrs}>${rewriteCss(css, mainFilePath)}</style>`;
            });

            out = out.replace(/<(img|video|audio|source)([^>]*?)src\s*=\s*["']([^"']+)["']([^>]*?)>/gi, (m, _tag, _before, src) => {
                const resolvedPath = this.resolveRepoAssetPath(src, mainFilePath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                const dataUrl = toDataUrl(entry);
                return dataUrl ? m.replace(/src\s*=\s*["'][^"']*["']/i, `src="${dataUrl}"`) : m;
            });

            out = out.replace(/\bsrcset\s*=\s*(["'])([^"']+)\1/gi, (m, quote, val) => {
                let changed = false;
                const next = val.split(',').map((part) => {
                    const trimmed = part.trim();
                    if (!trimmed) return part;
                    const match = trimmed.match(/^(\S+)([\s\S]*)$/);
                    if (!match) return part;
                    const resolvedPath = this.resolveRepoAssetPath(match[1], mainFilePath);
                    const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                    const dataUrl = toDataUrl(entry);
                    if (!dataUrl) return part;
                    changed = true;
                    return dataUrl + match[2];
                }).join(', ');
                return changed ? `srcset=${quote}${next}${quote}` : m;
            });

            out = out.replace(/<video([^>]*?)poster\s*=\s*["']([^"']+)["']([^>]*?)>/gi, (m, _before, poster) => {
                const resolvedPath = this.resolveRepoAssetPath(poster, mainFilePath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                const dataUrl = toDataUrl(entry);
                return dataUrl ? m.replace(/poster\s*=\s*["'][^"']*["']/i, `poster="${dataUrl}"`) : m;
            });

            return out;
        };

        html = this.app.assetReplacers?.withScriptBlocksPreserved
            ? this.app.assetReplacers.withScriptBlocksPreserved(html, rewriteHtmlTags)
            : rewriteHtmlTags(html);

        html = html.replace(/<script([^>]*?)src\s*=\s*["']([^"']+)["']([^>]*?)><\/script>/gi, (m, before, src, after) => {
            const resolvedPath = this.resolveRepoAssetPath(src, mainFilePath);
            const entry = resolvedPath ? fetched.get(resolvedPath) : null;
            if (!entry || !entry.isText) return m;
            const isModule = /\btype\s*=\s*["']module["']/i.test(`${before} ${after}`);
            if (isModule) {
                return m.replace(/src\s*=\s*["'][^"']*["']/i, `src="${toDataUrl(entry)}"`);
            }
            const safeJs = entry.text.replace(/<\/script>/gi, '<\\/script>');
            return `<script${before}${after}>${safeJs}</script>`;
        });

        // Inject lightweight console bridge for client fallback mode
        const consoleBridgeScript = `<script data-html-previewer-shim="true">
(function() {
    var orig = {};
    ["log","info","warn","error"].forEach(function(lvl) {
        orig[lvl] = console[lvl];
        console[lvl] = function() {
            try {
                window.parent.postMessage({ type: "console", level: lvl, message: Array.prototype.slice.call(arguments).map(function(a) {
                    try { return JSON.parse(JSON.stringify(a)); } catch(e) { return String(a); }
                })}, "*");
            } catch(e) {}
            if (typeof orig[lvl] === "function") return orig[lvl].apply(console, arguments);
        };
    });
})();
</script>`;

        if (/<head\b[^>]*>/i.test(html)) {
            html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${consoleBridgeScript}`);
        } else {
            html = consoleBridgeScript + '\n' + html;
        }

        return { html, skippedCount };
    }

    // ─── Recent URLs Persistence ────────────────────────────────────────────────

    loadRecentUrls() {
        try {
            const raw = localStorage.getItem(this.RECENT_STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.slice(0, this.MAX_RECENT_URLS) : [];
        } catch (_err) {
            return [];
        }
    }

    saveRecentUrls() {
        try {
            localStorage.setItem(this.RECENT_STORAGE_KEY, JSON.stringify(this.recentUrls));
        } catch (_err) {
            // Ignore storage errors
        }
    }

    recordRecentUrl(url, repoLabel, filePath) {
        const cleanUrl = String(url || '').trim();
        if (!cleanUrl) return;
        this.recentUrls = [
            { url: cleanUrl, repoLabel, filePath, visitedAt: Date.now() },
            ...this.recentUrls.filter((item) => item.url !== cleanUrl)
        ].slice(0, this.MAX_RECENT_URLS);
        this.saveRecentUrls();
        this.renderRecentUrls();
    }

    renderRecentUrls() {
        const { dom } = this.app;
        if (!dom.githubRecentSection || !dom.githubRecentList) return;

        if (!this.recentUrls.length) {
            dom.githubRecentSection.hidden = true;
            dom.githubRecentList.innerHTML = '';
            return;
        }

        dom.githubRecentSection.hidden = false;
        dom.githubRecentList.innerHTML = this.recentUrls.map((item) => {
            const safeUrl = escapeHtml(item.url);
            const safeRepo = escapeHtml(item.repoLabel || '');
            const safePath = escapeHtml(item.filePath || item.url);
            return `
                <li>
                    <button type="button" class="github-recent-item" data-github-url="${safeUrl}" title="${safeUrl}">
                        <span class="github-recent-repo">${safeRepo}</span>
                        <span class="github-recent-path">${safePath}</span>
                    </button>
                </li>
            `;
        }).join('');

        dom.githubRecentList.querySelectorAll('.github-recent-item').forEach((btn) => {
            btn.addEventListener('click', () => {
                const url = btn.dataset.githubUrl;
                if (dom.githubUrlInput) {
                    dom.githubUrlInput.value = url;
                    this.updateClearButtonVisibility();
                }
                this.loadUrl(url, { fullPage: false });
            });
        });
    }
}
