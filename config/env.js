require('dotenv').config();

const ENV = process.env.TEST_ENV || 'qa';

// Seed URL per environment. The crawler (utils/crawler.js) starts here and writes
// the discovered same-origin pages to config/urls.json.
const baseURLs = {
  qa: 'https://aem-qa.hollandamerica.com/en/us',
  stage: 'https://aem-stage.hollandamerica.com/en/us/booking/choose-your-guests',
  prod: 'https://www.hollandamerica.com/en/us/booking/choose-your-guests',
};

// Extra external links to audit, merged with the `external` list the crawler writes
// into config/urls.json. Use this only to add off-origin links the crawl didn't find;
// the crawler already collects external links automatically. Run external links
// separately with TARGET=external (npm run test:external). Leave [] if not needed.
const externalUrls = [];

// Which slice of the selected URL list to run, by link number (1-based, inclusive).
// Link numbers match the order in config/urls.json. Leave both null to run every
// page. Override per run with the PAGE_FROM / PAGE_TO environment variables, e.g.
//   $env:PAGE_FROM=1; $env:PAGE_TO=50; npx playwright test
const pageRange = {
  from: process.env.PAGE_FROM ? Number(process.env.PAGE_FROM) : null,
  to: process.env.PAGE_TO ? Number(process.env.PAGE_TO) : null,
};

// Which set to audit, via the TARGET flag:
//   'internal' (default) = same-origin pages in config/urls.json
//   'external'           = off-origin links (urls.json `external` + externalUrls here)
//   'all'                = internal + external combined
const TARGET = (process.env.TARGET || 'internal').toLowerCase();
const target = ['internal', 'external', 'all'].includes(TARGET) ? TARGET : 'internal';

module.exports = {
  baseURL: baseURLs[ENV],
  externalUrls,
  pageRange,
  target,
};
