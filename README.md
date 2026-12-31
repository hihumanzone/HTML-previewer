# HTML Previewer

A streamlined, local-first frontend playground to build, organize, and preview full web projects directly in your browser.

![HTML Previewer Workspace Overview](screenshots/workspace-overview.png)

## Features

- **Multi-file Workspace:** Create, edit, and organize HTML, CSS, JavaScript, and media files with folder support.
- **Direct GitHub HTML Preview:** Paste any `github.com/.../blob/...` or `raw.githubusercontent.com/...` HTML link (including nested paths and branches containing `/`) to preview it with automatic same-repo asset resolution (CSS, JS/ESM, images, SVGs, fonts, media) and proper MIME types.
- **Full-Page Preview Mode:** Expand the preview modal (or open a GitHub preview directly) to a distraction-free `100vw × 100vh` viewport with only a minimal bottom-left Exit button (`Esc` also exits).
- **Live Preview:** Real-time sandboxed preview with a dockable layout, external tab support, and a built-in console.
- **Import & Export:** Easily import existing project files/folders or ZIP archives, and export your entire workspace as a ZIP.
- **Advanced Editor:** Powered by CodeMirror with syntax highlighting (Dracula theme by default), auto-formatting, search, and customizable settings.
- **Local-First with Optional Vercel Proxy:** Runs client-side with zero build steps, and includes Vercel serverless functions for full GitHub asset proxying.

## Screenshots

### Docked Side-by-Side Preview
Split-screen workflow allowing code editing while viewing real-time updates and logs alongside the editor.

![Docked Live Preview](screenshots/docked-preview.png)

### Modal Live Preview & Built-in Console
Full modal preview with an integrated developer console supporting `log`, `info`, `warn`, and `error` outputs with filtering.

![Modal Live Preview with Console](screenshots/modal-preview-console.png)

### Project File Explorer with Folder Support
Manage complex multi-file projects with hierarchical directory structures, file operations, and batch actions.

![Project Folder Tree and Explorer](screenshots/folder-tree-explorer.png)

## Usage

No installation required. Simply clone the repository and open the `index.html` file in any modern web browser.

```bash
git clone https://github.com/hihumanzone/HTML-previewer.git
cd HTML-previewer
# Open index.html in your browser
```

### GitHub Preview on Vercel

Deploying this repository to Vercel automatically enables:
- `/api/github-resolve` — Validates GitHub URLs (with helpful hints for `/edit/`, `/blame/`, Gist, and GitHub Pages links), disambiguates slashed branches and tags (via cached `git/matching-refs`), falls back from `index.html` to `index.htm`, discovers `.html` entry points when a repo root or folder has no index file, checks file type/size, and returns structured errors for invalid links, private repos, or rate limits.
- `/gh/<owner>/<repo>/<refToken>/<path*>` (rewritten to `/api/github-proxy` via `vercel.json`) — Proxies repository HTML, CSS, JS/ES modules, images, fonts, and media from `raw.githubusercontent.com` with accurate MIME types, CORS headers, `Range` streaming, streaming byte caps (redirecting oversized media/PDFs directly to GitHub), CDN caching (bypassed on explicit Refresh), and comment/string-aware root-relative URL rewriting inside an isolated sandboxed iframe (without `allow-same-origin`).
- **Shareable Direct Links:** Visit `/?github_url=<github-file-url>` (raw or URL-encoded) to immediately load a GitHub HTML page in full-page preview mode with the minimal bottom-left Exit button (`Esc` exits even when focus is inside the preview iframe; `&fullpage=0` opts out of full-page mode; `?github=` is also accepted as an alias).
- Optional: set `GITHUB_TOKEN` as a Vercel environment variable to raise GitHub API rate limits (or allow access to repositories readable by that token).

When hosted on a static-only server or SPA host without Vercel API routes, GitHub Preview automatically falls back to direct client-side fetching from `raw.githubusercontent.com` with bounded asset bundling and cycle-safe CSS `@import` inlining.

## Tech Stack

- Vanilla HTML, CSS, and JavaScript
- Vercel Serverless Functions (Node.js, zero dependencies) for GitHub asset proxying
- [CodeMirror](https://codemirror.net/) (Code Editor)
- [JSZip](https://stuk.github.io/jszip/) (ZIP File handling)
- [js-beautify](https://github.com/beautify-web/js-beautify) (Code formatting)
- [pako](https://github.com/nodeca/pako) (GZIP decompression)
