// Runs once after the whole suite. Aggregates every per-run record written by
// the tests (reports/_data/*.json) into a single reports/index.html + summary.md,
// zips the report folder for download, then opens the dashboard in the browser.
//
// Auto-open is skipped on CI and can be disabled locally with OPEN_DASHBOARD=0.
const path = require('path');
const { exec } = require('child_process');
const { buildDashboard, zipReports } = require('./utils/dashboard');

function openInBrowser(file) {
  const platform = process.platform;
  let cmd;
  if (platform === 'win32') {
    cmd = `start "" "${file}"`;        // cmd.exe builtin
  } else if (platform === 'darwin') {
    cmd = `open "${file}"`;
  } else {
    cmd = `xdg-open "${file}"`;
  }
  exec(cmd, (err) => {
    if (err) {
      console.log(`Could not auto-open dashboard (${err.message}). Open it manually: ${file}`);
    } else {
      console.log(`Opened dashboard in browser: ${file}`);
    }
  });
}

module.exports = async () => {
  try {
    const res = buildDashboard('reports');
    const file = path.resolve(res.html);
    console.log(`\nAccessibility dashboard: ${file} (${res.records} run record(s))`);

    // Zip the completed report folder so a developer can download it / attach to JIRA.
    try {
      const zip = zipReports('reports');
      console.log(`Report archive: ${zip}`);
    } catch (zipErr) {
      console.log('Could not create report zip:', zipErr.message);
    }

    if (process.env.CI) {
      console.log('CI detected - not auto-opening the dashboard.');
    } else if (process.env.OPEN_DASHBOARD === '0') {
      console.log('OPEN_DASHBOARD=0 - not auto-opening the dashboard.');
    } else {
      openInBrowser(file);
    }
  } catch (err) {
    console.log('Dashboard generation failed:', err.message);
  }
};
