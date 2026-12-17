// Runs once before the whole suite. Clears the accessibility reports directory so
// each run starts clean and only the latest run's artifacts (per-browser HTML/JSON/
// screenshots, the _data records, and the generated dashboard) are kept.
//
// Playwright's own HTML report (playwright-report/) and test-results/ are managed
// by Playwright itself and are not touched here.
const fs = require('fs');
const path = require('path');

module.exports = async () => {
  const dir = path.resolve('reports');
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    console.log(`Cleared previous reports: ${dir}`);
  } catch (err) {
    console.log('Could not clear previous reports:', err.message);
  }
};
