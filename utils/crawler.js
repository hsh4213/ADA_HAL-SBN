// Crawls the application from the single baseURL in config/env.js and writes every
// discovered HTTP(S) page link to config/urls.json. Internal and external links are
// kept in separate arrays so external sites can be run independently.
//
// Run directly: npm run extract:links (or npm run crawl)
// Then run: npx playwright test
//
// The extraction and accessibility-audit phases are deliberately separate. The
// crawler refreshes config/urls.json from env.baseURL; Playwright then audits exactly
// the selected URLs already saved in that file.
// Optional environment variables:
//   START_URL=<url>       Override env.baseURL.
//   MAX_PAGES=<number>    Maximum same-origin pages to visit. Default: 5000.
//   MAX_DEPTH=<number>    Maximum internal-link depth to follow. Default: 3.
//   RENDER_WAIT_MS=<ms>   Extra SPA rendering wait before extraction. Default: 1500.

const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const env = require('../config/env');

const ROOT = path.resolve(__dirname, '..');
const START_URL = process.env.START_URL || env.baseURL;
const MAX_PAGES = positiveInt(process.env.MAX_PAGES, 5000);
const MAX_DEPTH = positiveInt(process.env.MAX_DEPTH, 3);
const RENDER_WAIT_MS = positiveInt(process.env.RENDER_WAIT_MS, 1500);
const URLS_PATH = path.join(ROOT, 'config', 'urls.json');

// Browse with a normal desktop-Chrome user agent. This is not bot-evasion; it simply
// avoids sending a user-agent that contradicts the Desktop Chrome test project.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// These are document downloads or front-end assets, not HTML pages axe can audit.
const NON_HTML_RESOURCE = /\.(pdf|jpe?g|png|gif|svg|ico|css|js|mjs|zip|docx?|xlsx?|csv|mp4|webm|mp3|woff2?|ttf)(?:\?|$)/i;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Resolve a URL, drop its fragment, and normalize a trailing slash for deduplication. */
function normalize(href, base) {
  try {
    const url = new URL(href, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Give a SPA time to hydrate and render its navigation. It also performs a bounded
 * scroll to trigger links that are lazy-rendered below the fold, then returns to top.
 */
async function settlePage(page) {
  await page.locator('body').waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(RENDER_WAIT_MS);
  await page
    .evaluate(async () => {
      const root = document.scrollingElement || document.documentElement;
      const maxSteps = 20;
      for (let step = 0; step < maxSteps; step += 1) {
        const before = root.scrollHeight;
        window.scrollTo(0, before);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const after = root.scrollHeight;
        if (window.scrollY + window.innerHeight >= after && after === before) break;
      }
      window.scrollTo(0, 0);
    })
    .catch(() => {});
  await page.waitForTimeout(200);
}

/**
 * Return every anchor/area href in a document, including links inside open shadow
 * roots. `element.href` makes each result absolute relative to that document's URL.
 */
async function extractDocumentLinks(frame) {
  return frame
    .evaluate(() => {
      const links = [];
      const seenRoots = new Set();
      const visit = (root) => {
        if (!root || seenRoots.has(root)) return;
        seenRoots.add(root);
        for (const element of root.querySelectorAll('a[href], area[href]')) {
          if (element.href) links.push(element.href);
        }
        // Traverse open shadow roots used by web-component based navigation.
        for (const element of root.querySelectorAll('*')) {
          if (element.shadowRoot) visit(element.shadowRoot);
        }
      };
      visit(document);
      return links;
    })
    .catch(() => []);
}

/** Links from the main document plus any same-origin embedded frames. */
async function extractPageLinks(page, appOrigin) {
  const hrefs = new Set();
  for (const frame of page.frames()) {
    let frameOrigin;
    try {
      frameOrigin = new URL(frame.url()).origin;
    } catch {
      continue;
    }
    // Ignore third-party iframe navigation; its links are not application links.
    if (frameOrigin !== appOrigin) continue;
    for (const href of await extractDocumentLinks(frame)) hrefs.add(href);
  }
  return [...hrefs];
}

/**
 * Write urls.json atomically. A temporary file is fully written and JSON-validated
 * before it replaces the old artifact, so an interrupted Playwright run cannot leave
 * a valid-looking file whose counts and arrays disagree.
 */
function writeUrlsArtifact(artifact, outputPath = URLS_PATH) {
  const internal = Array.isArray(artifact.internal) ? artifact.internal : [];
  const external = Array.isArray(artifact.external) ? artifact.external : [];
  const complete = {
    ...artifact,
    counts: { internal: internal.length, external: external.length },
    internal,
    external,
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporaryPath = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(complete, null, 2)}\n`, 'utf8');
    const check = JSON.parse(fs.readFileSync(temporaryPath, 'utf8'));
    if (
      check.counts.internal !== check.internal.length ||
      check.counts.external !== check.external.length
    ) {
      throw new Error('Generated URLs artifact failed count validation.');
    }
    fs.renameSync(temporaryPath, outputPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
  return complete;
}

async function discover() {
  const start = normalize(START_URL, START_URL);
  if (!start) throw new Error(`START_URL is not a valid HTTP(S) URL: ${START_URL}`);

  const appOrigin = new URL(start).origin;
  const browser = await chromium.launch();
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    locale: 'en-US',
    viewport: { width: 1280, height: 720 },
  });
  const page = await context.newPage();

  const scheduled = new Set([start]);
  const internalSet = new Set([start]);
  const externalSet = new Set();
  const visited = [];
  const failures = [];
  let frontier = [{ url: start, depth: 0 }];

  try {
    // Breadth-first: extract all links from each loaded page, while following only
    // same-origin HTML pages. External links are stored but never crawled into.
    while (frontier.length && visited.length < MAX_PAGES) {
      const next = [];
      for (const { url, depth } of frontier) {
        if (visited.length >= MAX_PAGES) break;

        try {
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
          const loadedUrl = normalize(page.url(), url) || url;
          const status = response ? response.status() : null;
          visited.push({ requestedUrl: url, loadedUrl, status, depth });

          if (status && status >= 400) {
            failures.push({ url, status, message: `HTTP ${status}` });
            console.log(`  skipped HTTP ${status}: ${url}`);
            continue;
          }

          await settlePage(page);
          const hrefs = await extractPageLinks(page, appOrigin);
          console.log(`  ${hrefs.length} link(s): ${loadedUrl}`);

          for (const href of hrefs) {
            const link = normalize(href, loadedUrl);
            if (!link || NON_HTML_RESOURCE.test(link)) continue;

            const isInternal = new URL(link).origin === appOrigin;
            if (!isInternal) {
              externalSet.add(link);
              continue;
            }

            internalSet.add(link);
            if (depth + 1 >= MAX_DEPTH || scheduled.has(link)) continue;
            scheduled.add(link);
            next.push({ url: link, depth: depth + 1 });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failures.push({ url, status: null, message });
          console.log(`  skipped ${url}: ${message}`);
        }
      }
      frontier = next;
    }
  } finally {
    await context.close().catch(() => {});
    await browser.close();
  }

  const artifact = writeUrlsArtifact({
    startUrl: start,
    generated: new Date().toISOString(),
    pagesVisited: visited.length,
    pagesQueued: scheduled.size,
    limits: { maxPages: MAX_PAGES, maxDepth: MAX_DEPTH },
    internal: [...internalSet].sort(),
    external: [...externalSet].sort(),
    failures,
  });

  console.log(
    `Saved ${artifact.counts.internal} internal + ${artifact.counts.external} external link(s) ` +
      `from ${artifact.pagesVisited} visited page(s) -> ${URLS_PATH}`
  );
  return artifact;
}

module.exports = { discover, extractDocumentLinks, normalize, writeUrlsArtifact };

if (require.main === module) {
  discover().catch((error) => {
    console.error('Crawl failed:', error);
    process.exitCode = 1;
  });
}
