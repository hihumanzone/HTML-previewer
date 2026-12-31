/**
 * Manages direct previewing of HTML pages hosted on GitHub repositories.
 * Uses the Vercel serverless proxy (/api/github-resolve + /gh/...) when available,
 * and transparently falls back to direct client-side raw.githubusercontent.com
 * fetching with bounded asset bundling on static-only hosts.
 */
class GitHubPreviewManager {
    constructor(app) {
        this.app = app;
        this.RECENT_STORAGE_KEY = 'codepreviewer.githubRecentUrls';
        this.MAX_RECENT_URLS = 5;
        this.CLIENT_MAX_ASSETS = 60;
        this.CLIENT_MAX_ASSET_BYTES = 2 * 1024 * 1024;
        this.CLIENT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
        this.CLIENT_CONCURRENCY = 6;
        this.CLIENT_FETCH_TIMEOUT_MS = 8000;
        this.SERVER_RESOLVE_TIMEOUT_MS = 12000;
        this.PROXY_IFRAME_TIMEOUT_MS = 12000;

        this.activeRequestSeq = 0;
        this.activeAbortController = null;
        this.proxyLoadTimer = null;
        this.shareRestoreTimer = null;
        this.lastFocusedElement = null;
        this.lastAttempted = null; // { rawUrl, fullPage }
        this.currentSession = null; // { owner, repo, ref, refToken, filePath, fileName, sourceUrl, proxyUrl, rawUrl, mode }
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
            this.updateParsePreview();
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
            this.updateParsePreview();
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
            this.cancelActiveRequest();
            this.clearAutoloadOverlay();
            this.setLoading(false);
        });

        if (!this.metaListenerBound) {
            this.metaListenerBound = true;
            window.addEventListener('message', (event) => this.handleIframeMessage(event));
        }
    }

    cancelActiveRequest() {
        this.activeRequestSeq += 1;
        if (this.activeAbortController) {
            try {
                this.activeAbortController.abort();
            } catch (_err) {
                // Ignore abort errors
            }
            this.activeAbortController = null;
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
        if (window.location.protocol === 'file:' || !window.location.origin || window.location.origin === 'null') {
            this.app.showNotification('Shareable links require hosting the app over HTTP or HTTPS.', 'warn');
            return;
        }

        const shareUrl = `${window.location.origin}${window.location.pathname}?github_url=${encodeURIComponent(sourceUrl)}`;
        const btn = this.app.dom.githubBarShareBtn;
        const restoreLabel = () => {
            if (btn) btn.textContent = 'Copy Link';
            this.shareRestoreTimer = null;
        };

        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(shareUrl);
                if (btn) btn.textContent = 'Copied!';
                this.app.showNotification('Shareable full-page link copied.', 'success');
                clearTimeout(this.shareRestoreTimer);
                this.shareRestoreTimer = setTimeout(restoreLabel, 1500);
                return;
            }
        } catch (_err) {
            // Fall through to prompt fallback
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
                this.updateParsePreview();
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

        if (!this.isModalOpen()) {
            this.lastFocusedElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }

        if (prefillUrl && dom.githubUrlInput) {
            dom.githubUrlInput.value = prefillUrl;
        } else if (this.currentSession?.sourceUrl && dom.githubUrlInput && !dom.githubUrlInput.value) {
            dom.githubUrlInput.value = this.currentSession.sourceUrl;
        }

        this.updateClearButtonVisibility();
        this.updateParsePreview();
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

    closeModal({ restoreFocus = true } = {}) {
        const { dom } = this.app;
        if (!dom.githubModal) return;

        this.cancelActiveRequest();
        this.setLoading(false);
        dom.githubModal.setAttribute('aria-hidden', 'true');
        dom.githubModal.hidden = true;
        this.app.updateDockDividerVisibility();
        this.app.updateBackgroundScrollLock();

        if (restoreFocus && this.lastFocusedElement && document.contains(this.lastFocusedElement)) {
            this.lastFocusedElement.focus?.({ preventScroll: true });
        }
        this.lastFocusedElement = null;
    }

    updateClearButtonVisibility() {
        const { dom } = this.app;
        if (!dom.githubUrlClearBtn || !dom.githubUrlInput) return;
        dom.githubUrlClearBtn.hidden = dom.githubUrlInput.value.length === 0;
    }

    updateParsePreview() {
        const previewEl = this.app.dom.githubParsePreview;
        const inputEl = this.app.dom.githubUrlInput;
        if (!previewEl || !inputEl) return;

        const raw = inputEl.value.trim();
        const utils = window.GitHubUrlUtils;
        if (!raw || !utils) {
            previewEl.hidden = true;
            previewEl.textContent = '';
            return;
        }

        const parsed = utils.parseGitHubUrl(raw);
        if (parsed.error) {
            previewEl.hidden = true;
            previewEl.textContent = '';
            return;
        }

        const parts = [`${parsed.owner}/${parsed.repo}`];
        if (parsed.isRepoRoot) {
            parts.push('default branch');
            parts.push('index.html');
        } else if (parsed.candidates && parsed.candidates.length > 0) {
            const first = parsed.candidates[0];
            parts.push(utils.normalizeDisplayRef(first.ref));
            parts.push(first.filePath);
            if (parsed.candidates.length > 1) {
                parts.push('(auto-detects / in branch)');
            }
        }

        previewEl.textContent = parts.join(' • ');
        previewEl.hidden = false;
    }

    setLoading(isLoading, statusText = 'Resolving repository and branch...', triggerMode = 'modal') {
        const { dom } = this.app;
        if (dom.githubStatusBox) {
            dom.githubStatusBox.hidden = !isLoading;
        }
        if (dom.githubStatusText && statusText) {
            dom.githubStatusText.textContent = statusText;
        }
        if (dom.githubLoadBtn) {
            dom.githubLoadBtn.disabled = isLoading;
            dom.githubLoadBtn.setAttribute('aria-busy', String(isLoading && triggerMode !== 'fullpage'));
        }
        if (dom.githubLoadFullPageBtn) {
            dom.githubLoadFullPageBtn.disabled = isLoading;
            dom.githubLoadFullPageBtn.setAttribute('aria-busy', String(isLoading && triggerMode === 'fullpage'));
        }
        if (dom.githubUrlInput) {
            dom.githubUrlInput.disabled = isLoading;
        }
        if (dom.githubUrlClearBtn) {
            dom.githubUrlClearBtn.disabled = isLoading;
        }
        if (dom.githubRecentClearBtn) {
            dom.githubRecentClearBtn.disabled = isLoading;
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

    showError(message, code = 'ERROR', extras = {}) {
        const { dom } = this.app;
        if (!dom.githubErrorBox) {
            this.app.showNotification(message, 'error');
            return;
        }
        if (dom.githubErrorTitle) {
            dom.githubErrorTitle.textContent = this.getErrorTitle(code);
        }
        if (dom.githubErrorCode) {
            dom.githubErrorCode.textContent = String(code || 'ERROR').replace(/_/g, ' ');
        }
        if (dom.githubErrorMessage) {
            dom.githubErrorMessage.textContent = message;
        }

        // Render clickable HTML file suggestions when returned for repo-root/tree 404
        if (dom.githubErrorSuggestions) {
            const suggestions = Array.isArray(extras.suggestions) ? extras.suggestions.filter((s) => s && typeof s.url === 'string' && typeof s.filePath === 'string') : [];
            if (suggestions.length > 0) {
                dom.githubErrorSuggestions.innerHTML = suggestions.map((s) => (
                    `<button type="button" class="github-suggestion-chip" data-github-url="${escapeHtml(s.url)}">${escapeHtml(s.filePath)}</button>`
                )).join('');
                dom.githubErrorSuggestions.hidden = false;
                dom.githubErrorSuggestions.querySelectorAll('.github-suggestion-chip').forEach((chip) => {
                    chip.addEventListener('click', () => {
                        const targetUrl = chip.dataset.githubUrl;
                        if (!targetUrl) return;
                        if (dom.githubUrlInput) {
                            dom.githubUrlInput.value = targetUrl;
                            this.updateClearButtonVisibility();
                            this.updateParsePreview();
                        }
                        this.loadUrl(targetUrl, { fullPage: Boolean(this.lastAttempted?.fullPage) });
                    });
                });
            } else {
                dom.githubErrorSuggestions.innerHTML = '';
                dom.githubErrorSuggestions.hidden = true;
            }
        }

        // Render recovery actions (suggested URL, Retry, Open on GitHub)
        if (dom.githubErrorActions) {
            const actionsHtml = [];
            const utils = window.GitHubUrlUtils;
            if (extras.suggestedUrl && utils?.isSafeGitHubUrl?.(extras.suggestedUrl)) {
                actionsHtml.push(
                    `<button type="button" class="github-error-action-btn is-primary" data-action="use-suggested" data-suggested-url="${escapeHtml(extras.suggestedUrl)}">Use /blob/ URL</button>`
                );
            }
            const retryableCodes = new Set(['UPSTREAM_TIMEOUT', 'UPSTREAM_ERROR', 'NETWORK_ERROR', 'RATE_LIMITED']);
            if (retryableCodes.has(code) && this.lastAttempted?.rawUrl) {
                actionsHtml.push('<button type="button" class="github-error-action-btn" data-action="retry">Retry</button>');
            }
            const openUrl = extras.openUrl || this.lastAttempted?.rawUrl || '';
            if (openUrl && utils?.isSafeGitHubUrl?.(openUrl)) {
                actionsHtml.push(
                    `<a class="github-error-action-btn" href="${escapeHtml(openUrl)}" target="_blank" rel="noopener noreferrer">Open on GitHub</a>`
                );
            }

            if (actionsHtml.length > 0) {
                dom.githubErrorActions.innerHTML = actionsHtml.join('');
                dom.githubErrorActions.hidden = false;
                dom.githubErrorActions.querySelector('[data-action="use-suggested"]')?.addEventListener('click', (e) => {
                    const nextUrl = e.currentTarget.dataset.suggestedUrl;
                    if (!nextUrl) return;
                    if (dom.githubUrlInput) {
                        dom.githubUrlInput.value = nextUrl;
                        this.updateClearButtonVisibility();
                        this.updateParsePreview();
                    }
                    this.loadUrl(nextUrl, { fullPage: Boolean(this.lastAttempted?.fullPage) });
                });
                dom.githubErrorActions.querySelector('[data-action="retry"]')?.addEventListener('click', () => {
                    if (this.lastAttempted?.rawUrl) {
                        this.loadUrl(this.lastAttempted.rawUrl, { fullPage: Boolean(this.lastAttempted.fullPage) });
                    }
                });
            } else {
                dom.githubErrorActions.innerHTML = '';
                dom.githubErrorActions.hidden = true;
            }
        }

        dom.githubErrorBox.hidden = false;
    }

    hideError() {
        const { dom } = this.app;
        if (dom.githubErrorBox) {
            dom.githubErrorBox.hidden = true;
        }
        if (dom.githubErrorSuggestions) {
            dom.githubErrorSuggestions.innerHTML = '';
            dom.githubErrorSuggestions.hidden = true;
        }
        if (dom.githubErrorActions) {
            dom.githubErrorActions.innerHTML = '';
            dom.githubErrorActions.hidden = true;
        }
    }

    showFrameLoading(isLoading, message = 'Loading GitHub page...', { timedOut = false } = {}) {
        const { dom } = this.app;
        if (dom.previewLoadingOverlay) {
            dom.previewLoadingOverlay.hidden = !isLoading;
            dom.previewLoadingOverlay.classList.toggle('is-timed-out', isLoading && timedOut);
        }
        if (dom.previewLoadingText && message) {
            dom.previewLoadingText.textContent = message;
        }
        if (dom.previewLoadingActions) {
            if (isLoading && timedOut) {
                const utils = window.GitHubUrlUtils;
                const openUrl = this.currentSession?.sourceUrl || '';
                const openLink = openUrl && utils?.isSafeGitHubUrl?.(openUrl)
                    ? `<a class="github-error-action-btn" href="${escapeHtml(openUrl)}" target="_blank" rel="noopener noreferrer">Open on GitHub</a>`
                    : '';
                dom.previewLoadingActions.innerHTML = `
                    <button type="button" class="github-error-action-btn is-primary" data-frame-action="retry">Retry</button>
                    ${openLink}
                    <button type="button" class="github-error-action-btn" data-frame-action="dismiss">Dismiss</button>
                `;
                dom.previewLoadingActions.hidden = false;
                dom.previewLoadingActions.querySelector('[data-frame-action="retry"]')?.addEventListener('click', () => {
                    this.refreshCurrentPreview();
                });
                dom.previewLoadingActions.querySelector('[data-frame-action="dismiss"]')?.addEventListener('click', () => {
                    this.showFrameLoading(false);
                });
            } else {
                dom.previewLoadingActions.innerHTML = '';
                dom.previewLoadingActions.hidden = true;
            }
        }
    }

    clearProxyLoadTimer() {
        if (this.proxyLoadTimer) {
            clearTimeout(this.proxyLoadTimer);
            this.proxyLoadTimer = null;
        }
    }

    scheduleProxyTimeout() {
        this.clearProxyLoadTimer();
        this.proxyLoadTimer = setTimeout(() => {
            if (this.app.state.previewSource === 'github') {
                this.showFrameLoading(true, 'This page is taking longer than expected to load.', { timedOut: true });
            }
        }, this.PROXY_IFRAME_TIMEOUT_MS);
    }

    async loadFromInput({ fullPage = false } = {}) {
        const rawUrl = this.app.dom.githubUrlInput?.value || '';
        await this.loadUrl(rawUrl, { fullPage });
    }

    async loadUrl(rawUrl, { fullPage = false, openedFromQuery = false } = {}) {
        const utils = window.GitHubUrlUtils;
        this.lastAttempted = { rawUrl, fullPage };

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
            this.showError(parsed.error, parsed.code, {
                suggestedUrl: parsed.suggestedUrl
            });
            return;
        }

        this.cancelActiveRequest();
        const requestSeq = this.activeRequestSeq;
        const abortController = new AbortController();
        this.activeAbortController = abortController;
        const triggerMode = fullPage ? 'fullpage' : 'modal';

        this.hideError();
        this.setLoading(true, 'Resolving repository and branch...', triggerMode);
        if (openedFromQuery && this.app.dom.githubAutoloadStatus) {
            this.app.dom.githubAutoloadStatus.textContent = 'Resolving repository and branch...';
        }

        const fail = (message, code, extras = {}) => {
            this.setLoading(false);
            this.clearAutoloadOverlay();
            if (openedFromQuery) this.openModal(rawUrl);
            this.showError(message, code, extras);
        };

        try {
            const proxyAttempt = await this.tryServerResolve(rawUrl, abortController.signal);
            if (requestSeq !== this.activeRequestSeq) return;

            if (proxyAttempt.kind === 'error') {
                fail(proxyAttempt.error, proxyAttempt.code, {
                    suggestedUrl: proxyAttempt.suggestedUrl,
                    suggestions: proxyAttempt.suggestions,
                    openUrl: parsed.originalUrl
                });
                return;
            }

            if (proxyAttempt.kind === 'resolved') {
                this.activeAbortController = null;
                this.setLoading(false);
                this.recordRecentUrl(proxyAttempt.data.sourceUrl, `${proxyAttempt.data.owner}/${proxyAttempt.data.repo}`, proxyAttempt.data.filePath);
                this.closeModal({ restoreFocus: false });
                this.clearAutoloadOverlay();
                this.mountProxyPreview(proxyAttempt.data, { fullPage });
                return;
            }

            // Serverless proxy unavailable (e.g. static server / SPA rewrite): fall back to client-side raw fetch
            const fallbackMsg = 'Proxy unavailable — loading directly from GitHub...';
            this.setLoading(true, fallbackMsg, triggerMode);
            if (openedFromQuery && this.app.dom.githubAutoloadStatus) {
                this.app.dom.githubAutoloadStatus.textContent = fallbackMsg;
            }

            const clientResult = await this.resolveAndBundleClientSide(parsed, (msg) => {
                if (requestSeq === this.activeRequestSeq) {
                    this.setLoading(true, msg, triggerMode);
                    if (openedFromQuery && this.app.dom.githubAutoloadStatus) {
                        this.app.dom.githubAutoloadStatus.textContent = msg;
                    }
                }
            }, abortController.signal);
            if (requestSeq !== this.activeRequestSeq) return;

            if (clientResult.error) {
                fail(clientResult.error, clientResult.code, {
                    suggestions: clientResult.suggestions,
                    openUrl: parsed.originalUrl
                });
                return;
            }

            this.activeAbortController = null;
            this.setLoading(false);
            this.recordRecentUrl(clientResult.session.sourceUrl, `${clientResult.session.owner}/${clientResult.session.repo}`, clientResult.session.filePath);
            this.closeModal({ restoreFocus: false });
            this.clearAutoloadOverlay();
            this.mountClientPreview(clientResult.session, clientResult.html, { fullPage });
        } catch (err) {
            if (requestSeq !== this.activeRequestSeq) return;
            fail(err?.message || 'Unexpected error while loading from GitHub.', 'NETWORK_ERROR', {
                openUrl: parsed.originalUrl
            });
        }
    }

    async tryServerResolve(rawUrl, parentSignal) {
        if (window.location.protocol === 'file:') {
            return { kind: 'unavailable' };
        }

        const endpoint = `/api/github-resolve?url=${encodeURIComponent(rawUrl)}`;
        const controller = new AbortController();
        const onParentAbort = () => controller.abort();
        if (parentSignal) {
            if (parentSignal.aborted) {
                return { kind: 'aborted' };
            }
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        const timer = setTimeout(() => controller.abort(), this.SERVER_RESOLVE_TIMEOUT_MS);

        let response;
        try {
            response = await fetch(endpoint, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: controller.signal
            });
        } catch (err) {
            if (parentSignal?.aborted) {
                return { kind: 'aborted' };
            }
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
            parentSignal?.removeEventListener('abort', onParentAbort);
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const isJson = contentType.includes('application/json');
        const isFromProxy = response.headers.get('x-preview-proxy') === 'github';

        // On pure static servers or SPA hosts (e.g. Netlify/Cloudflare/Vite), missing /api routes
        // return HTML 200 (index.html), 404, 405, or 501 without the proxy header.
        if (!isJson) {
            if (
                !isFromProxy
                && (response.status === 200 || response.status === 404 || response.status === 405 || response.status === 501)
            ) {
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
            error: payload?.error || `Failed to resolve GitHub URL (HTTP ${response.status}).`,
            suggestedUrl: payload?.suggestedUrl,
            suggestions: payload?.suggestions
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

        this.showFrameLoading(true, `Loading ${session.owner}/${session.repo}/${session.filePath}...`);
        this.scheduleProxyTimeout();

        iframe.addEventListener('load', () => {
            this.clearProxyLoadTimer();
            this.showFrameLoading(false);
        }, { once: true });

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

        const warnings = [];
        if (session.skippedAssets > 0) {
            warnings.push(`${session.skippedAssets} asset${session.skippedAssets === 1 ? '' : 's'} could not be prefetched`);
        }
        if (session.hasRelativeModuleImports) {
            warnings.push('relative ES module imports require the Vercel serverless proxy');
        }
        if (warnings.length > 0) {
            this.app.showNotification(`Loaded in client fallback mode (${warnings.join('; ')}).`, 'warn');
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
            this.showFrameLoading(true, `Refreshing ${this.currentSession.filePath}...`);
            this.scheduleProxyTimeout();
            iframe.addEventListener('load', () => {
                this.clearProxyLoadTimer();
                this.showFrameLoading(false);
            }, { once: true });
            const sep = proxyUrl.includes('?') ? '&' : '?';
            iframe.src = `${proxyUrl}${sep}_r=${Date.now()}`;
            this.app.showNotification('GitHub preview refreshed.', 'success');
            return;
        }

        await this.loadUrl(sourceUrl, { fullPage: this.app.state.isPreviewFullPage });
    }

    /**
     * Centralized teardown for switching away from GitHub preview mode back to the local workspace.
     */
    resetToWorkspaceMode({ replaceIframe = true } = {}) {
        this.cancelActiveRequest();
        this.clearProxyLoadTimer();
        clearTimeout(this.shareRestoreTimer);
        this.shareRestoreTimer = null;
        this.showFrameLoading(false);
        this.hideGitHubBar();
        this.currentSession = null;
        this.app.state.previewSource = 'workspace';
        this.app.updatePreviewModalTitle('Preview');
        if (this.app.dom.githubBarShareBtn) {
            this.app.dom.githubBarShareBtn.textContent = 'Copy Link';
        }
        if (replaceIframe) {
            this.app.replacePreviewIframe({ sandbox: 'allow-scripts allow-same-origin' });
        }
    }

    exitGitHubPreviewToWorkspace() {
        this.resetToWorkspaceMode({ replaceIframe: true });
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
        if (dom.githubBarBranch) {
            dom.githubBarBranch.textContent = session.ref;
            dom.githubBarBranch.title = session.ref;
        }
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
            const utils = window.GitHubUrlUtils;
            if (!utils || utils.isSafeGitHubUrl(session.sourceUrl)) {
                dom.githubBarOpenLink.href = session.sourceUrl;
            }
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
        if (!this.currentSession || this.app.state.previewSource !== 'github') return;

        if (data.type === 'github-preview-escape') {
            if (this.app.state.isPreviewFullPage) {
                this.app.togglePreviewFullPage(false);
            }
            return;
        }

        if (data.type !== 'github-preview-meta') return;

        const utils = window.GitHubUrlUtils;
        const validatedPath = utils && typeof data.filePath === 'string'
            ? utils.normalizeRepoFilePath(data.filePath)
            : null;
        const validatedRef = utils && typeof data.ref === 'string' && utils.isValidRef(data.ref)
            ? utils.normalizeDisplayRef(data.ref)
            : null;

        const nextFilePath = validatedPath || this.currentSession.filePath;
        const nextRef = validatedRef || this.currentSession.ref;
        const builtSourceUrl = utils
            ? utils.buildBlobUrl(this.currentSession.owner, this.currentSession.repo, nextRef, nextFilePath)
            : this.currentSession.sourceUrl;
        const nextSourceUrl = !utils || utils.isSafeGitHubUrl(builtSourceUrl)
            ? builtSourceUrl
            : this.currentSession.sourceUrl;
        const nextProxyUrl = utils && this.currentSession.refToken
            ? utils.buildProxyUrl(this.currentSession.owner, this.currentSession.repo, this.currentSession.refToken, nextFilePath)
            : this.currentSession.proxyUrl;
        const fileName = nextFilePath.includes('/') ? nextFilePath.slice(nextFilePath.lastIndexOf('/') + 1) : nextFilePath;
        const safeTitle = typeof data.title === 'string' ? data.title.trim().slice(0, 120) : '';

        this.currentSession = {
            ...this.currentSession,
            ref: nextRef,
            filePath: nextFilePath,
            fileName,
            sourceUrl: nextSourceUrl,
            proxyUrl: nextProxyUrl
        };

        this.updateGitHubBar(this.currentSession);
        this.app.updatePreviewModalTitle(safeTitle || fileName);
    }

    // ─── Client-Side Fallback (used when /api/github-resolve is absent) ────────

    async fetchWithTimeout(url, options = {}, parentSignal = null) {
        const controller = new AbortController();
        const onParentAbort = () => controller.abort();
        if (parentSignal) {
            if (parentSignal.aborted) {
                const err = new Error('Request cancelled');
                err.name = 'AbortError';
                throw err;
            }
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        const timer = setTimeout(() => controller.abort(), this.CLIENT_FETCH_TIMEOUT_MS);
        try {
            return await fetch(url, { ...options, signal: controller.signal });
        } finally {
            clearTimeout(timer);
            parentSignal?.removeEventListener('abort', onParentAbort);
        }
    }

    expandCandidatesWithIndexHtm(candidates, enable) {
        const out = [];
        for (const c of candidates) {
            out.push(c);
            if (enable && /(?:^|\/)index\.html$/i.test(c.filePath)) {
                out.push({
                    ...c,
                    filePath: c.filePath.replace(/index\.html$/i, 'index.htm')
                });
            }
        }
        return out;
    }

    async resolveAndBundleClientSide(parsed, onStatus, signal = null) {
        const utils = window.GitHubUrlUtils;
        let candidates = parsed.candidates;

        if (parsed.isRepoRoot) {
            onStatus('Detecting default branch...');
            const branches = await this.detectDefaultBranchesClient(parsed.owner, parsed.repo, signal);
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

        const expanded = this.expandCandidatesWithIndexHtm(candidates, parsed.isRepoRoot || parsed.isTree);
        let resolved = null;
        let htmlText = '';
        const seenRawUrls = new Set();

        for (const candidate of expanded) {
            const rawUrl = utils.buildRawUrl(parsed.owner, parsed.repo, candidate.ref, candidate.filePath);
            if (seenRawUrls.has(rawUrl)) continue;
            seenRawUrls.add(rawUrl);

            let res;
            try {
                res = await this.fetchWithTimeout(rawUrl, {}, signal);
            } catch (_err) {
                if (signal?.aborted) return { error: 'Cancelled', code: 'ABORTED' };
                return {
                    error: 'Could not connect to GitHub. Check your network connection and CORS/firewall settings.',
                    code: 'NETWORK_ERROR'
                };
            }

            if (res.ok) {
                const contentLength = Number(res.headers?.get?.('content-length') || 0);
                if (contentLength > 4 * 1024 * 1024) {
                    return {
                        error: 'That HTML file exceeds the 4 MB preview limit.',
                        code: 'FILE_TOO_LARGE'
                    };
                }
                const text = await res.text();
                if (text.length > 4 * 1024 * 1024) {
                    return {
                        error: 'That HTML file exceeds the 4 MB preview limit.',
                        code: 'FILE_TOO_LARGE'
                    };
                }
                const matchingGroup = expanded.filter(
                    (c) => utils.buildRawUrl(parsed.owner, parsed.repo, c.ref, c.filePath) === rawUrl
                );
                const exact = await this.disambiguateCandidateClient(parsed.owner, parsed.repo, matchingGroup, signal);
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

            if (res.status === 429 || (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0')) {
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
            let suggestions = [];
            if ((parsed.isRepoRoot || parsed.isTree) && candidates.length > 0 && !signal?.aborted) {
                const first = candidates[0];
                const dirPath = first.filePath.includes('/')
                    ? first.filePath.slice(0, first.filePath.lastIndexOf('/'))
                    : '';
                suggestions = await this.discoverHtmlSuggestionsClient(parsed.owner, parsed.repo, first.ref, dirPath, signal);
            }
            return {
                error: suggestions.length > 0
                    ? `No index.html found in ${parsed.owner}/${parsed.repo}. Pick one of the discovered HTML files below.`
                    : `Could not find that file in ${parsed.owner}/${parsed.repo}. Verify the branch and path exist and that the repository is public.`,
                code: 'PRIVATE_OR_NOT_FOUND',
                ...(suggestions.length > 0 ? { suggestions } : {})
            };
        }

        onStatus('Bundling linked stylesheets, scripts, and assets...');
        const bundleResult = await this.bundleClientAssets(parsed.owner, parsed.repo, resolved.ref, resolved.filePath, htmlText, signal);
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
                skippedAssets: bundleResult.skippedCount,
                hasRelativeModuleImports: bundleResult.hasRelativeModuleImports
            }
        };
    }

    async detectDefaultBranchesClient(owner, repo, signal = null) {
        try {
            const res = await this.fetchWithTimeout(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {}, signal);
            if (res.ok) {
                const json = await res.json();
                if (json?.default_branch) return [json.default_branch];
            }
        } catch (_err) {
            // Fall through to common names
        }
        return ['main', 'master', 'gh-pages'];
    }

    async discoverHtmlSuggestionsClient(owner, repo, ref, dirPath = '', signal = null) {
        const utils = window.GitHubUrlUtils;
        const cleanDir = dirPath ? utils.normalizeRepoFilePath(dirPath) : '';
        const encodedDir = cleanDir ? `/${utils.encodePathSegments(cleanDir)}` : '';
        const refQuery = ref ? `?ref=${encodeURIComponent(utils.normalizeDisplayRef(ref))}` : '';
        const dirs = cleanDir ? [encodedDir] : ['', '/docs', '/public'];
        const found = [];
        const seen = new Set();

        for (const dir of dirs) {
            if (found.length >= 5 || signal?.aborted) break;
            try {
                const res = await this.fetchWithTimeout(
                    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${dir}${refQuery}`,
                    {},
                    signal
                );
                if (!res.ok) {
                    if (dir === '') break;
                    continue;
                }
                const items = await res.json();
                if (!Array.isArray(items)) continue;
                for (const item of items) {
                    if (found.length >= 5) break;
                    if (item?.type !== 'file' || typeof item.path !== 'string') continue;
                    if (!utils.isHtmlPath(item.path) || seen.has(item.path)) continue;
                    seen.add(item.path);
                    found.push({
                        filePath: item.path,
                        url: utils.buildBlobUrl(owner, repo, utils.normalizeDisplayRef(ref || 'main'), item.path)
                    });
                }
            } catch (_err) {
                break;
            }
        }
        return found;
    }

    async fetchMatchingRefsClient(owner, repo, refNamespace, strippedFirst, signal = null) {
        try {
            const res = await this.fetchWithTimeout(
                `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/${refNamespace}/${encodeURIComponent(strippedFirst)}`,
                {},
                signal
            );
            if (!res.ok) return null;
            const json = await res.json();
            if (!Array.isArray(json)) return null;
            const prefix = `refs/${refNamespace}/`;
            return json
                .map((item) => (typeof item?.ref === 'string' && item.ref.startsWith(prefix) ? item.ref.slice(prefix.length) : ''))
                .filter(Boolean);
        } catch (_err) {
            return null;
        }
    }

    async disambiguateCandidateClient(owner, repo, candidates, signal = null) {
        const utils = window.GitHubUrlUtils;
        if (!candidates || candidates.length <= 1) return candidates[0];
        if (utils.isCommitSha(candidates[0].ref)) return candidates[0];

        const firstRef = candidates[0].ref;
        const isExplicitTag = firstRef.startsWith('refs/tags/');
        const isExplicitHead = firstRef.startsWith('refs/heads/');
        const strippedFirst = utils.normalizeDisplayRef(firstRef);

        const pick = (matchedRefs) => {
            if (!matchedRefs || matchedRefs.length === 0) return null;
            const refSet = new Set(matchedRefs);
            for (let i = candidates.length - 1; i >= 0; i--) {
                if (refSet.has(utils.normalizeDisplayRef(candidates[i].ref))) {
                    return candidates[i];
                }
            }
            return null;
        };

        const primary = await this.fetchMatchingRefsClient(owner, repo, isExplicitTag ? 'tags' : 'heads', strippedFirst, signal);
        const hit = pick(primary);
        if (hit) return hit;

        if (!isExplicitTag && !isExplicitHead) {
            const tags = await this.fetchMatchingRefsClient(owner, repo, 'tags', strippedFirst, signal);
            const tagHit = pick(tags);
            if (tagHit) return tagHit;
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
        const utils = window.GitHubUrlUtils;
        const paths = new Set();
        const add = (val) => {
            const resolved = this.resolveRepoAssetPath(val, currentFilePath);
            if (resolved) paths.add(resolved);
        };

        const assetLinkRel = /\b(?:stylesheet|icon|apple-touch-icon|preload|modulepreload|manifest)\b/i;

        // Preserve comments and scripts (extracting only script[src]) so anchor hrefs are ignored
        const stripped = String(html || '')
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi, (_m, attrs) => {
                const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
                if (srcMatch) add(srcMatch[1] || srcMatch[2] || srcMatch[3]);
                return '';
            });

        // <link> tags only when rel indicates a real fetchable asset
        let match;
        const linkPattern = /<link\b([^>]*)>/gi;
        while ((match = linkPattern.exec(stripped)) !== null) {
            const attrs = match[1];
            const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
            const relVal = relMatch ? (relMatch[1] || relMatch[2] || relMatch[3] || '') : '';
            if (!assetLinkRel.test(relVal)) continue;
            const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
            if (hrefMatch) add(hrefMatch[1] || hrefMatch[2] || hrefMatch[3]);
        }

        // Media / embed tags src
        const mediaSrcPattern = /<(?:img|video|audio|source|track|embed)\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi;
        while ((match = mediaSrcPattern.exec(stripped)) !== null) {
            add(match[1] || match[2] || match[3]);
        }

        // Video poster
        const posterPattern = /<video\b[^>]*?\bposter\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi;
        while ((match = posterPattern.exec(stripped)) !== null) {
            add(match[1] || match[2] || match[3]);
        }

        // <object data="...">
        const objectDataPattern = /<object\b[^>]*?\bdata\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi;
        while ((match = objectDataPattern.exec(stripped)) !== null) {
            add(match[1] || match[2] || match[3]);
        }

        // SVG <image href="..." / xlink:href="...">
        const svgImagePattern = /<image\b[^>]*?\b(?:xlink:)?href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi;
        while ((match = svgImagePattern.exec(stripped)) !== null) {
            add(match[1] || match[2] || match[3]);
        }

        // srcset on img / source
        const srcsetPattern = /\bsrcset\s*=\s*(["'])([^"']+)\1/gi;
        while ((match = srcsetPattern.exec(stripped)) !== null) {
            const entries = utils?.splitSrcset ? utils.splitSrcset(match[2]) : [];
            entries.forEach(({ url }) => add(url));
        }

        // <style> blocks and inline style="..." url(...)
        const styleBlockPattern = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
        while ((match = styleBlockPattern.exec(stripped)) !== null) {
            this.extractCssAssetPaths(match[1], currentFilePath).forEach((p) => paths.add(p));
        }
        const inlineStylePattern = /\sstyle\s*=\s*(["'])((?:(?!\1)[\s\S])*?)\1/gi;
        while ((match = inlineStylePattern.exec(stripped)) !== null) {
            if (match[2].includes('url(')) {
                this.extractCssAssetPaths(match[2], currentFilePath).forEach((p) => paths.add(p));
            }
        }

        return Array.from(paths);
    }

    extractCssAssetPaths(cssText, currentCssPath) {
        const paths = new Set();
        const add = (val) => {
            const resolved = this.resolveRepoAssetPath(val, currentCssPath);
            if (resolved) paths.add(resolved);
        };
        const noComments = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
        let match;
        const urlPattern = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
        while ((match = urlPattern.exec(noComments)) !== null) add(match[1]);
        const importPattern = /@import\s+(?:url\(\s*)?["']([^"']+)["']/gi;
        while ((match = importPattern.exec(noComments)) !== null) add(match[1]);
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

    hasRelativeModuleImportSyntax(jsText) {
        if (typeof jsText !== 'string' || !jsText) return false;
        return /\b(?:import|export)\s+(?:[^;]*?\bfrom\s*)?["'](?:\.\.?\/|\/(?!\/))[^"']+["']/.test(jsText)
            || /\bimport\s*\(\s*["'](?:\.\.?\/|\/(?!\/))[^"']+["']/.test(jsText);
    }

    async bundleClientAssets(owner, repo, ref, mainFilePath, mainHtml, signal = null) {
        const utils = window.GitHubUrlUtils;
        const fetched = new Map();
        const directRawUrls = new Map();
        const queue = this.extractAssetPathsFromHtml(mainHtml, mainFilePath)
            .filter((p) => !utils.isHtmlPath(p));
        const seen = new Set(queue);
        let skippedCount = 0;
        let totalBytes = 0;
        let hasRelativeModuleImports = false;

        const isDirectMediaMime = (baseMime) => (
            baseMime.startsWith('image/')
            || baseMime.startsWith('video/')
            || baseMime.startsWith('audio/')
            || baseMime === 'application/pdf'
        );

        const fetchOne = async (repoPath) => {
            if (signal?.aborted) return;
            const rawUrl = utils.buildRawUrl(owner, repo, ref, repoPath);
            const mime = utils.getMimeTypeFromPath(repoPath) || 'application/octet-stream';
            const baseMime = mime.split(';')[0].trim().toLowerCase();

            try {
                const res = await this.fetchWithTimeout(rawUrl, {}, signal);
                if (!res.ok) {
                    skippedCount += 1;
                    return;
                }

                const declaredLength = Number(res.headers?.get?.('content-length') || 0);
                if (
                    declaredLength > this.CLIENT_MAX_ASSET_BYTES
                    || (declaredLength > 0 && totalBytes + declaredLength > this.CLIENT_MAX_TOTAL_BYTES)
                ) {
                    if (isDirectMediaMime(baseMime)) {
                        directRawUrls.set(repoPath, rawUrl);
                    } else {
                        skippedCount += 1;
                    }
                    return;
                }

                const isText = baseMime.startsWith('text/')
                    || baseMime === 'application/json'
                    || baseMime === 'application/xml'
                    || baseMime === 'application/manifest+json'
                    || baseMime === 'image/svg+xml';

                if (isText) {
                    const text = await res.text();
                    if (text.length > this.CLIENT_MAX_ASSET_BYTES || totalBytes + text.length > this.CLIENT_MAX_TOTAL_BYTES) {
                        if (isDirectMediaMime(baseMime)) {
                            directRawUrls.set(repoPath, rawUrl);
                        } else {
                            skippedCount += 1;
                        }
                        return;
                    }
                    totalBytes += text.length;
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
                    if (buf.byteLength > this.CLIENT_MAX_ASSET_BYTES || totalBytes + buf.byteLength > this.CLIENT_MAX_TOTAL_BYTES) {
                        if (isDirectMediaMime(baseMime)) {
                            directRawUrls.set(repoPath, rawUrl);
                        } else {
                            skippedCount += 1;
                        }
                        return;
                    }
                    totalBytes += buf.byteLength;
                    const dataUrl = `data:${baseMime};base64,${this.arrayBufferToBase64(buf)}`;
                    fetched.set(repoPath, { mime: baseMime, isText: false, dataUrl });
                }
            } catch (_err) {
                if (!signal?.aborted) {
                    skippedCount += 1;
                }
            }
        };

        while (!signal?.aborted && queue.length > 0 && fetched.size + skippedCount + directRawUrls.size < this.CLIENT_MAX_ASSETS) {
            const batch = queue.splice(0, this.CLIENT_CONCURRENCY);
            await Promise.all(batch.map(fetchOne));
        }

        const resolveAssetUrl = (resolvedPath) => {
            if (!resolvedPath) return null;
            const entry = fetched.get(resolvedPath);
            if (entry) {
                if (!entry.isText) return entry.dataUrl;
                return `data:${entry.mime};charset=utf-8,${encodeURIComponent(entry.text)}`;
            }
            return directRawUrls.get(resolvedPath) || null;
        };

        const rewriteCss = (cssText, cssPath, visited = new Set()) => {
            if (visited.has(cssPath)) return '';
            const nextVisited = new Set(visited);
            nextVisited.add(cssPath);

            let updated = cssText.replace(/@import\s+(?:url\(\s*)?["']([^"']+)["'](?:\s*\))?\s*;/gi, (m, refUrl) => {
                const resolvedPath = this.resolveRepoAssetPath(refUrl, cssPath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                if (entry && entry.isText && entry.mime === 'text/css') {
                    if (nextVisited.has(resolvedPath)) return '';
                    return rewriteCss(entry.text, resolvedPath, nextVisited);
                }
                return m;
            });
            updated = updated.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (m, _q, refUrl) => {
                const resolvedPath = this.resolveRepoAssetPath(refUrl, cssPath);
                const assetUrl = resolveAssetUrl(resolvedPath);
                return assetUrl ? `url("${assetUrl}")` : m;
            });
            return updated;
        };

        const safeCssForStyleTag = (css) => css.replace(/<\/style(?=[\s>])/gi, '\\3c /style');

        let html = String(mainHtml || '');
        const rewriteHtmlTags = (markup) => {
            let out = markup.replace(/<link([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*?)>/gi, (m, before, href, after) => {
                const resolvedPath = this.resolveRepoAssetPath(href, mainFilePath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                if (entry && entry.mime === 'text/css' && /\brel\s*=\s*["'][^"']*stylesheet/i.test(`${before} ${after}`)) {
                    return `<style data-gh-path="${escapeHtml(resolvedPath)}">\n${safeCssForStyleTag(rewriteCss(entry.text, resolvedPath))}\n</style>`;
                }
                const assetUrl = resolveAssetUrl(resolvedPath);
                return assetUrl ? m.replace(/href\s*=\s*["'][^"']*["']/i, `href="${assetUrl}"`) : m;
            });

            out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (_m, attrs, css) => {
                return `<style${attrs}>${safeCssForStyleTag(rewriteCss(css, mainFilePath))}</style>`;
            });

            out = out.replace(/<(img|video|audio|source)([^>]*?)src\s*=\s*["']([^"']+)["']([^>]*?)>/gi, (m, _tag, _before, src) => {
                const resolvedPath = this.resolveRepoAssetPath(src, mainFilePath);
                const assetUrl = resolveAssetUrl(resolvedPath);
                return assetUrl ? m.replace(/src\s*=\s*["'][^"']*["']/i, `src="${assetUrl}"`) : m;
            });

            out = out.replace(/\bsrcset\s*=\s*(["'])([^"']+)\1/gi, (m, quote, val) => {
                const entries = utils?.splitSrcset ? utils.splitSrcset(val) : [];
                if (!entries.length) return m;
                let changed = false;
                const next = entries.map(({ url, descriptor }) => {
                    const resolvedPath = this.resolveRepoAssetPath(url, mainFilePath);
                    const assetUrl = resolveAssetUrl(resolvedPath);
                    if (!assetUrl) return descriptor ? `${url} ${descriptor}` : url;
                    changed = true;
                    return descriptor ? `${assetUrl} ${descriptor}` : assetUrl;
                }).join(', ');
                return changed ? `srcset=${quote}${next}${quote}` : m;
            });

            out = out.replace(/<video([^>]*?)poster\s*=\s*["']([^"']+)["']([^>]*?)>/gi, (m, _before, poster) => {
                const resolvedPath = this.resolveRepoAssetPath(poster, mainFilePath);
                const assetUrl = resolveAssetUrl(resolvedPath);
                return assetUrl ? m.replace(/poster\s*=\s*["'][^"']*["']/i, `poster="${assetUrl}"`) : m;
            });

            out = out.replace(/(\sstyle\s*=\s*)(["'])((?:(?!\2)[\s\S])*?)\2/gi, (m, attrPrefix, quote, val) => {
                if (!val.includes('url(')) return m;
                return `${attrPrefix}${quote}${rewriteCss(val, mainFilePath)}${quote}`;
            });

            return out;
        };

        html = utils?.withPreservedHtmlBlocks
            ? utils.withPreservedHtmlBlocks(html, rewriteHtmlTags)
            : rewriteHtmlTags(html);

        const rewriteScriptTags = (markup) => {
            let next = markup.replace(/<script([^>]*?)src\s*=\s*["']([^"']+)["']([^>]*?)><\/script\s*>/gi, (m, before, src, after) => {
                const resolvedPath = this.resolveRepoAssetPath(src, mainFilePath);
                const entry = resolvedPath ? fetched.get(resolvedPath) : null;
                if (!entry || !entry.isText) return m;
                const isModule = /\btype\s*=\s*["']module["']/i.test(`${before} ${after}`);
                if (isModule) {
                    if (this.hasRelativeModuleImportSyntax(entry.text)) {
                        hasRelativeModuleImports = true;
                    }
                    return m.replace(/src\s*=\s*["'][^"']*["']/i, `src="${resolveAssetUrl(resolvedPath)}"`);
                }
                const safeJs = entry.text.replace(/<\/script(?=[\s>])/gi, '<\\/script');
                return `<script${before}${after}>${safeJs}</script>`;
            });

            // Detect inline <script type="module"> relative imports in client fallback mode
            next.replace(/<script\b([^>]*\btype\s*=\s*["']module["'][^>]*)>([\s\S]*?)<\/script\s*>/gi, (_m, attrs, body) => {
                if (!/\bsrc\s*=/i.test(attrs) && this.hasRelativeModuleImportSyntax(body)) {
                    hasRelativeModuleImports = true;
                }
                return _m;
            });

            return next;
        };

        const comments = [];
        let cmtPrefix = '\uE004GH_CMT_';
        while (html.includes(cmtPrefix)) cmtPrefix += '_';
        html = html.replace(/<!--[\s\S]*?-->|<textarea\b[^>]*>[\s\S]*?<\/textarea\s*>/gi, (m) => {
            const tok = `${cmtPrefix}${comments.length}__`;
            comments.push(m);
            return tok;
        });
        html = rewriteScriptTags(html);
        if (comments.length > 0) {
            const restoreRe = new RegExp(`${cmtPrefix}(\\d+)__`, 'g');
            html = html.replace(restoreRe, (m, idx) => comments[Number(idx)] ?? m);
        }

        // Inject lightweight console bridge + Escape forwarding for client fallback mode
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
    window.addEventListener("keydown", function(e) {
        if (e && e.key === "Escape" && window.parent && window.parent !== window) {
            try { window.parent.postMessage({ type: "github-preview-escape" }, "*"); } catch(_e) {}
        }
    });
})();
</script>`;

        html = utils?.injectIntoHtmlHead
            ? utils.injectIntoHtmlHead(html, consoleBridgeScript)
            : (/<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${consoleBridgeScript}`) : `${consoleBridgeScript}\n${html}`);

        return { html, skippedCount, hasRelativeModuleImports };
    }

    // ─── Recent URLs Persistence ────────────────────────────────────────────────

    loadRecentUrls() {
        try {
            const raw = localStorage.getItem(this.RECENT_STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            const utils = window.GitHubUrlUtils;
            return parsed
                .filter((item) => item && typeof item.url === 'string' && (!utils || utils.isSafeGitHubUrl(item.url)))
                .map((item) => ({
                    url: item.url.trim(),
                    repoLabel: typeof item.repoLabel === 'string' ? item.repoLabel : '',
                    filePath: typeof item.filePath === 'string' ? item.filePath : item.url,
                    visitedAt: Number(item.visitedAt) || Date.now()
                }))
                .slice(0, this.MAX_RECENT_URLS);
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

    removeRecentUrl(url) {
        this.recentUrls = this.recentUrls.filter((item) => item.url !== url);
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
                <li class="github-recent-row">
                    <button type="button" class="github-recent-item" data-github-url="${safeUrl}" title="${safeUrl}">
                        <span class="github-recent-repo">${safeRepo}</span>
                        <span class="github-recent-path">${safePath}</span>
                    </button>
                    <button type="button" class="github-recent-remove-btn" data-remove-url="${safeUrl}" aria-label="Remove ${safePath} from recent" title="Remove">&times;</button>
                </li>
            `;
        }).join('');

        dom.githubRecentList.querySelectorAll('.github-recent-item').forEach((btn) => {
            btn.addEventListener('click', () => {
                const url = btn.dataset.githubUrl;
                if (dom.githubUrlInput) {
                    dom.githubUrlInput.value = url;
                    this.updateClearButtonVisibility();
                    this.updateParsePreview();
                }
                this.loadUrl(url, { fullPage: false });
            });
        });

        dom.githubRecentList.querySelectorAll('.github-recent-remove-btn').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.removeRecentUrl(btn.dataset.removeUrl);
            });
        });
    }
}
