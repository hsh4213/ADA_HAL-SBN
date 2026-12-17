const fs = require('fs');

function getTimestamp() {
    return new Date().toISOString().replace(/:/g, '-');
}

function createReportFolders() {
    const base = `reports/${getTimestamp()}`;

    fs.mkdirSync(`${base}/html`, { recursive: true });
    fs.mkdirSync(`${base}/json`, { recursive: true });
    fs.mkdirSync(`${base}/screenshots`, { recursive: true });
    return base;
}

module.exports = { createReportFolders };