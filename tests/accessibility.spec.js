const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { createHtmlReport } = require('axe-html-reporter');
const { analyzeAccessibility } = require('../utils/axeHelper');
const { captureViolationScreenshots, captureAnnotatedFullPage } = require('../utils/screenshotUtil');
const { recordRun, summarizeViolations } = require('../utils/dashboard');
const env = require('../config/env');

const URLS_PATH = path.resolve(__dirname, '..', 'config', 'urls.json');

// This spec intentionally does not crawl. Run `npm run crawl` first to create a
// fresh URLs list from env.baseURL, then run `npx playwright test` to audit exactly
// the URLs saved in config/urls.json. Separating the phases makes the selected range
// repeatable and prevents a test run from unexpectedly replacing urls.json.

/** Parse config/urls.json once; null when it doesn't exist yet. */
function readUrlsJson() {
  try {
    return JSON.parse(fs.readFileSync(URLS_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/** Same-origin page links saved by `npm run crawl`. Supports legacy `urls` too. */
function internalUrls(data) {
  if (data && Array.isArray(data.internal) && data.internal.length) return data.internal.filter(Boolean);
  if (data && Array.isArray(data.urls) && data.urls.length) return data.urls.filter(Boolean); // legacy format
  return [];
}

/** Off-origin links: urls.json `external` merged with any extras from env.js. */
function externalUrls(data) {
  const fromFile = data && Array.isArray(data.external) ? data.external : [];
  const fromEnv = Array.isArray(env.externalUrls) ? env.externalUrls : [];
  return [...new Set([...fromFile, ...fromEnv].filter(Boolean))];
}

/**
 * Keep only links number `from`..`to` (1-based, inclusive). Numbers match the order
 * in config/urls.json. Null bounds mean "from the start" / "to the end".
 */
function applyRange(urls) {
  const from = env.pageRange && env.pageRange.from;
  const to = env.pageRange && env.pageRange.to;
  if (!from && !to) return urls;
  const start = from && from > 0 ? from - 1 : 0; // 1-based -> 0-based
  const end = to && to > 0 ? to : urls.length; // inclusive upper bound
  return urls.slice(start, end);
}

/**
 * The pages to audit, read at COLLECTION time so Playwright generates one test per
 * page x browser project.
 *
 *  - TARGET=external -> external links saved in config/urls.json plus env.js extras.
 *  - otherwise       -> internal links saved in config/urls.json.
 *
 * Either set is then sliced to the selected link-number range (env.pageRange /
 * PAGE_FROM / PAGE_TO).
 */
function loadTargets() {
  const data = readUrlsJson();
  let urls;
  if (env.target === 'external') {
    urls = externalUrls(data);
  } else if (env.target === 'all') {
    urls = [...new Set([...internalUrls(data), ...externalUrls(data)])];
  } else {
    urls = internalUrls(data);
  }
  if (!urls.length) {
    const group = env.target === 'external' ? 'external' : 'internal';
    throw new Error(
      `No ${group} links are available in config/urls.json. ` +
        `Run \"npm run crawl\" after setting baseURL in config/env.js, then run Playwright again.`
    );
  }
  const selected = applyRange(urls);
  if (!selected.length) {
    throw new Error(
      `The selected page range (${env.pageRange.from || 1}-${env.pageRange.to || urls.length}) ` +
        `does not contain any of the ${urls.length} ${env.target} link(s).`
    );
  }
  console.log(
    `[a11y] target=${env.target} | ${urls.length} link(s) available | running ${selected.length}` +
      (env.pageRange && (env.pageRange.from || env.pageRange.to)
        ? ` (range ${env.pageRange.from || 1}-${env.pageRange.to || urls.length})`
        : '')
  );
  return selected;
}

/** App origin, used to keep internal labels short and flag external links. */
const APP_ORIGIN = (() => {
  try {
    return new URL(env.baseURL).origin;
  } catch {
    return '';
  }
})();

/**
 * A label derived from a URL that is unique per URL - includes the query string
 * (so `/find-a-cruise?a` and `/find-a-cruise?b` differ) and the host for external
 * links (so cross-site paths don't collide). Playwright rejects duplicate test
 * titles, so this must distinguish every entry in urls.json.
 */
function labelFor(url) {
  try {
    const u = new URL(url);
    const pathish = (u.pathname.replace(/\/+$/, '') || '/') + (u.search || '');
    return u.origin === APP_ORIGIN ? pathish : `${u.host}${pathish}`;
  } catch {
    return url;
  }
}

function linkTypeFor(url) {
  try {
    return new URL(url).origin === APP_ORIGIN ? 'internal' : 'external';
  } catch {
    return 'internal';
  }
}

function auditRecordPath(projectLabel, pageLabel) {
  const sanitize = (value) => String(value).replace(/[^a-zA-Z0-9]+/g, '_');
  return path.join('reports', '_data', `${sanitize(projectLabel)}__${sanitize(pageLabel)}.json`);
}

/**
 * Store an execution error only when axe never reached the normal recordRun call.
 * For normal axe violations, auditPage already records status=failed before its
 * assertion throws, so this avoids replacing its detailed report with an error.
 */
function recordAuditError(testInfo, targetUrl, error) {
  const projectLabel = testInfo.project.name.replace(/[^a-zA-Z0-9]+/g, '_');
  const pageLabel = labelFor(targetUrl);
  if (fs.existsSync(auditRecordPath(projectLabel, pageLabel))) return;

  const message = error instanceof Error ? error.message : String(error);
  recordRun('reports', {
    project: testInfo.project.name,
    projectLabel,
    linkType: linkTypeFor(targetUrl),
    status: 'error',
    page: pageLabel,
    url: targetUrl,
    timestamp: new Date().toISOString(),
    error: message,
    counts: { total: 0, critical: 0, serious: 0, moderate: 0, minor: 0 },
    violations: [],
    incomplete: 0,
    incompleteList: [],
    artifacts: {},
  });
}

/**
 * Wait until the page stops mutating the DOM, i.e. the SPA has finished
 * hydrating/rendering. This prevents axe from auditing a transient, half-rendered
 * state (which produced flaky, browser-dependent violations such as an <svg> with
 * `--fill: undefined`). Resolves after `quietMs` of no mutations, or at `timeout`.
 */
async function waitForDomStable(page, quietMs = 800, timeout = 15000) {
  await page
    .evaluate(
      ({ quietMs, timeout }) =>
        new Promise((resolve) => {
          let quietTimer;
          const finish = () => {
            observer.disconnect();
            clearTimeout(quietTimer);
            clearTimeout(hardCap);
            resolve();
          };
          const observer = new MutationObserver(() => {
            clearTimeout(quietTimer);
            quietTimer = setTimeout(finish, quietMs);
          });
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
          });
          quietTimer = setTimeout(finish, quietMs);
          const hardCap = setTimeout(finish, timeout);
        }),
      { quietMs, timeout }
    )
    .catch(() => {});
}

/** Run the full axe audit + reporting for a single URL within a single browser project. */
async function auditPage(page, testInfo, targetUrl) {
  // 1) Navigate AND wait for real content.
  await page.goto(targetUrl, { waitUntil: 'commit' });
  await page.waitForLoadState('load', { timeout: 30000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await page.locator('body').waitFor({ state: 'visible', timeout: 15000 });
  await waitForDomStable(page); // let the SPA finish rendering before auditing

  // 2) Run axe
  const results = await analyzeAccessibility(page);

  // 3) Folders, keyed by project name so mobile/desktop results don't collide.
  const projectLabel = testInfo.project.name.replace(/[^a-zA-Z0-9]+/g, '_');
  const base = `reports/${projectLabel}`;
  const htmlFolder = `${base}/html`;
  const jsonFolder = `${base}/json`;
  const shotFolder = `${base}/screenshots`;
  for (const dir of [htmlFolder, jsonFolder, shotFolder]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  // 4) File name stem: page path + title so pages never collide, even when an SPA
  //    reuses the same <title> across routes.
  const rawTitle = (await page.title())?.trim() || 'NoTitle';
  // Truncate so long query-laden URLs don't produce filenames past the OS path limit.
  const pathPart =
    (labelFor(targetUrl).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'home').slice(0, 60);
  const titlePart = rawTitle.replace(/[^a-zA-Z0-9]/g, '_').substring(0, 15);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const stem = `${pathPart}-${titlePart}-${projectLabel}-${stamp}`;

  // 5) ALWAYS take a full-page screenshot and attach it.
  const screenshotPath = path.join(shotFolder, `${stem}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await testInfo.attach('full-page-screenshot', { path: screenshotPath, contentType: 'image/png' });

  // 6) JSON (+ attach)
  const jsonPath = path.join(jsonFolder, `${stem}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(results, null, 2));
  await testInfo.attach('axe-results.json', { path: jsonPath, contentType: 'application/json' });

  // 7) HTML report (+ attach)
  const htmlPath = path.join(htmlFolder, `${stem}.html`);
  createHtmlReport({
    results,
    options: { projectKey: projectLabel, outputDir: htmlFolder, reportFileName: `${stem}.html` },
  });
  await testInfo.attach('axe-report.html', { path: htmlPath, contentType: 'text/html' });

  // 7b) Record this run for the consolidated dashboard BEFORE the slow screenshot loop.
  const summary = summarizeViolations(results.violations);
  const nodeReason = (n) => {
    const msgs = [];
    for (const group of ['any', 'all', 'none']) {
      for (const c of n[group] || []) {
        if (c && c.message) msgs.push(c.message);
      }
    }
    return [...new Set(msgs)];
  };
  const incompleteList = (results.incomplete || []).map((v) => ({
    id: v.id,
    impact: v.impact || null,
    help: v.help,
    helpUrl: v.helpUrl,
    nodeCount: (v.nodes || []).length,
    nodes: (v.nodes || []).slice(0, 15).map((n) => ({
      target: (n.target || [])[0] || '',
      html: (n.html || '').slice(0, 240),
      reason: nodeReason(n),
    })),
  }));
  recordRun('reports', {
    project: testInfo.project.name,
    projectLabel,
    linkType: linkTypeFor(targetUrl),
    status: results.violations.length > 0 ? 'failed' : 'passed',
    page: labelFor(targetUrl),
    url: targetUrl,
    timestamp: new Date().toISOString(),
    counts: summary.counts,
    violations: summary.list,
    incomplete: incompleteList.length,
    incompleteList,
    artifacts: {
      html: `${projectLabel}/html/${stem}.html`,
      json: `${projectLabel}/json/${stem}.json`,
      fullPage: `${projectLabel}/screenshots/${stem}.png`,
      annotated: results.violations.length > 0 ? `${projectLabel}/screenshots/${stem}-annotated.png` : null,
    },
  });

  // 8) Violation screenshots (only when there are violations). Tolerant of failures.
  if (results.violations.length > 0) {
    try {
      const annotatedPath = path.join(shotFolder, `${stem}-annotated.png`);
      const annotated = await captureAnnotatedFullPage(page, results.violations, annotatedPath);
      if (annotated) {
        await testInfo.attach('annotated-violations.png', { path: annotatedPath, contentType: 'image/png' });
      }
      await captureViolationScreenshots(page, results.violations, shotFolder);
    } catch (err) {
      console.log(`Screenshot phase incomplete for ${testInfo.project.name} @ ${targetUrl}: ${err.message}`);
    }
  }

  console.log(
    `Accessibility report for ${testInfo.project.name} @ ${targetUrl}: ${results.violations.length} violation(s)`
  );

  // 9) Assert LAST - all artifacts are written even when this fails.
  expect(results.violations, `${results.violations.length} violation(s) found at ${targetUrl}`).toEqual([]);
}

// Generate one test per discovered page. Multiplied by every browser project in
// playwright.config.js, this audits the whole application across all browsers.
const targets = loadTargets();

// Guarantee unique test titles even if two URLs somehow produce the same label.
const usedTitles = new Set();
function uniqueTitle(base) {
  let title = base;
  let n = 2;
  while (usedTitles.has(title)) title = `${base} (${n++})`;
  usedTitles.add(title);
  return title;
}

test.describe('Accessibility Audit', () => {
  for (const targetUrl of targets) {
    test(uniqueTitle(labelFor(targetUrl)), async ({ page }, testInfo) => {
      try {
        await auditPage(page, testInfo, targetUrl);
      } catch (error) {
        recordAuditError(testInfo, targetUrl, error);
        throw error;
      }
    });
  }
});
