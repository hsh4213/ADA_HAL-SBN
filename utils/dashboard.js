// Consolidated accessibility dashboard.
//
// Each test writes one run record to reports/_data/<project>__<page>.json via
// recordRun(). After the suite, buildDashboard() aggregates every record into a
// single reports/index.html and reports/summary.md summarising violations by
// page x project x rule x impact, with links to each per-browser artifact.
//
// Can also be run standalone to regenerate from existing data:
//   node utils/dashboard.js [reportsRoot]

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const IMPACTS = ['critical', 'serious', 'moderate', 'minor'];
const IMPACT_COLOR = {
  critical: '#dc2626',
  serious: '#ea580c',
  moderate: '#ca8a04',
  minor: '#2563eb',
};

function sanitize(s) {
  return String(s == null ? '' : s).replace(/[^a-zA-Z0-9]+/g, '_');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// New runs persist these values explicitly. These fallbacks keep dashboards built
// from older report records useful too.
function statusForRecord(record) {
  if (['passed', 'failed', 'error'].includes(record.status)) return record.status;
  if (record.error) return 'error';
  return (record.counts?.total || 0) > 0 ? 'failed' : 'passed';
}

function linkTypeForRecord(record) {
  if (record.linkType === 'internal' || record.linkType === 'external') return record.linkType;
  try {
    // Older records do not have linkType. Infer it from the current environment.
    const env = require('../config/env');
    return new URL(record.url).origin === new URL(env.baseURL).origin ? 'internal' : 'external';
  } catch {
    return 'internal';
  }
}

/**
 * Count unique URLs, rather than page/browser records. A URL counts as failed if
 * any browser reports axe violations or the audit could not complete for that URL.
 */
function summarizeLinkStatus(records) {
  const links = new Map();
  for (const record of records) {
    if (!record.url) continue;
    const key = record.url;
    let link = links.get(key);
    if (!link) {
      link = { type: linkTypeForRecord(record), tested: false, failed: false };
      links.set(key, link);
    }
    const status = statusForRecord(record);
    if (status !== 'error') link.tested = true;
    if (status === 'failed' || status === 'error') link.failed = true;
  }

  const summary = { internalTested: 0, externalTested: 0, failedLinks: 0 };
  for (const link of links.values()) {
    if (link.tested && link.type === 'external') summary.externalTested += 1;
    if (link.tested && link.type !== 'external') summary.internalTested += 1;
    if (link.failed) summary.failedLinks += 1;
  }
  return summary;
}

function statusBadge(status) {
  const colors = { passed: '#15803d', failed: '#dc2626', error: '#7c2d12' };
  return `<span class="status" style="background:${colors[status] || '#6b7280'}">${esc(status)}</span>`;
}

/** Reduce a raw axe violations array to a compact, dashboard-friendly summary. */
function summarizeViolations(violations) {
  violations = violations || [];
  const counts = { total: violations.length, critical: 0, serious: 0, moderate: 0, minor: 0 };
  const list = violations.map((v) => {
    const impact = IMPACTS.includes(v.impact) ? v.impact : 'serious';
    counts[impact]++;
    return {
      id: v.id,
      impact,
      help: v.help,
      helpUrl: v.helpUrl,
      nodeCount: (v.nodes || []).length,
      targets: (v.nodes || []).slice(0, 5).map((n) => (n.target || [])[0]).filter(Boolean),
    };
  });
  return { counts, list };
}

/** Persist one run's summary so the dashboard can aggregate it later. */
function recordRun(reportsRoot, record) {
  const dir = path.join(reportsRoot, '_data');
  fs.mkdirSync(dir, { recursive: true });
  const key = `${sanitize(record.projectLabel)}__${sanitize(record.page)}`;
  fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(record, null, 2));
  return key;
}

function loadRecords(reportsRoot) {
  const dir = path.join(reportsRoot, '_data');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
}

function badge(impact, n) {
  if (!n) return '<span class="z">0</span>';
  return `<span class="b" style="background:${IMPACT_COLOR[impact] || '#6b7280'}">${n}</span>`;
}

/** Build a 360-degree donut chart as self-contained SVG (no external libraries). */
function donutSvg(segments, total) {
  const size = 190;
  const stroke = 30;
  const r = (size - stroke) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const C = 2 * Math.PI * r;
  let offset = 0;
  const arcs = segments
    .filter((s) => s.value > 0)
    .map((s) => {
      const len = (s.value / total) * C;
      const arc = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${s.color}" stroke-width="${stroke}" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 ${cx} ${cy})"><title>${esc(s.label)}: ${s.value}</title></circle>`;
      offset += len;
      return arc;
    })
    .join('');
  const bg =
    total === 0
      ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#e5e7eb" stroke-width="${stroke}"/>`
      : '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="Violations by impact">
    ${bg}${arcs}
    <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="34" font-weight="700" fill="#111827">${total}</text>
    <text x="${cx}" y="${cy + 18}" text-anchor="middle" font-size="12" fill="#6b7280">violations</text>
  </svg>`;
}

/** Build a simple horizontal bar chart from HTML/CSS (no external libraries). */
function cssBars(items) {
  if (!items.length) return '<div class="empty">No data</div>';
  const max = Math.max(1, ...items.map((i) => i.value || 0));
  return items
    .map((i) => {
      const w = Math.round(((i.value || 0) / max) * 100);
      return `<div class="bar-row"><div class="bar-label" title="${esc(i.label)}">${esc(i.label)}</div><div class="bar-track"><div class="bar-fill" style="width:${w}%;background:${i.color}"></div></div><div class="bar-val">${i.value || 0}</div></div>`;
    })
    .join('');
}

function renderHtml({ records, overall, linkStatus, rules, incompleteRules, byProject, generated, issueRows }) {
  const cards = [
    ['Total', overall.total, '#111827'],
    ['Critical', overall.critical, IMPACT_COLOR.critical],
    ['Serious', overall.serious, IMPACT_COLOR.serious],
    ['Moderate', overall.moderate, IMPACT_COLOR.moderate],
    ['Minor', overall.minor, IMPACT_COLOR.minor],
    ['Needs review', overall.incomplete, '#6b7280'],
    ['Internal links tested', linkStatus.internalTested, '#0b2a4a'],
    ['External links tested', linkStatus.externalTested, '#7c3aed'],
    ['Failure links', linkStatus.failedLinks, '#dc2626'],
  ]
    .map(
      ([label, n, color]) =>
        `<div class="card"><div class="cv" style="color:${color}">${n}</div><div class="cl">${label}</div></div>`
    )
    .join('');

  const rows = records
    .map((r) => {
      const a = r.artifacts || {};
      const c = r.counts || {};
      const links = [];
      const status = statusForRecord(r);
      if (a.html) links.push(`<a href="${esc(a.html)}">report</a>`);
      if (a.annotated) links.push(`<a href="${esc(a.annotated)}">annotated</a>`);
      if (a.fullPage) links.push(`<a href="${esc(a.fullPage)}">screenshot</a>`);
      if (a.json) links.push(`<a href="${esc(a.json)}">json</a>`);
      return `<tr>
        <td>${esc(r.page)}<div class="u"><a href="${esc(r.url)}">${esc(r.url)}</a></div></td>
        <td>${esc(r.project)}</td>
        <td class="n">${statusBadge(status)}</td>
        <td class="n">${c.total || 0}</td>
        <td class="n">${badge('critical', c.critical)}</td>
        <td class="n">${badge('serious', c.serious)}</td>
        <td class="n">${badge('moderate', c.moderate)}</td>
        <td class="n">${badge('minor', c.minor)}</td>
        <td class="n">${r.incomplete || 0}</td>
        <td class="lk">${links.join(' &middot; ') || '&mdash;'}</td>
      </tr>`;
    })
    .join('\n');

  const ruleRows = rules
    .map(
      (e) => `<tr>
        <td><code>${esc(e.id)}</code></td>
        <td><span class="b" style="background:${IMPACT_COLOR[e.impact] || '#6b7280'}">${esc(e.impact)}</span></td>
        <td class="n">${e.occurrences}</td>
        <td class="n">${e.places}</td>
        <td>${esc(e.help)} ${e.helpUrl ? `<a href="${esc(e.helpUrl)}">&#8599;</a>` : ''}</td>
      </tr>`
    )
    .join('\n');

  const incompleteRows = (incompleteRules || [])
    .map((e) => {
      const els = (e.elements || []).slice(0, 25);
      const items = els
        .map((el) => {
          const browsers = el.browsers && el.browsers.length ? ` <span class="muted">[${esc(el.browsers.join(', '))}]</span>` : '';
          const reason = el.reason ? `<div class="reason">${esc(el.reason)}</div>` : '';
          const snip = el.html ? `<div class="snip">${esc(el.html)}</div>` : '';
          return `<li><code>${esc(el.target || '(unknown element)')}</code>${browsers}${reason}${snip}</li>`;
        })
        .join('');
      const more = (e.elements || []).length > 25 ? `<li class="muted">&hellip;and ${e.elements.length - 25} more element(s)</li>` : '';
      const details = items
        ? `<details><summary>${(e.elements || []).length} element(s) to review</summary><ul class="els">${items}${more}</ul></details>`
        : '';
      return `<tr>
        <td><code>${esc(e.id)}</code></td>
        <td><span class="b" style="background:${IMPACT_COLOR[e.impact] || '#6b7280'}">${esc(e.impact || 'n/a')}</span></td>
        <td class="n">${e.occurrences}</td>
        <td class="n">${e.places}</td>
        <td>${esc(e.help)} ${e.helpUrl ? `<a href="${esc(e.helpUrl)}">&#8599;</a>` : ''}${details}</td>
      </tr>`;
    })
    .join('\n');

  const segments = [
    { label: 'Critical', value: overall.critical, color: IMPACT_COLOR.critical },
    { label: 'Serious', value: overall.serious, color: IMPACT_COLOR.serious },
    { label: 'Moderate', value: overall.moderate, color: IMPACT_COLOR.moderate },
    { label: 'Minor', value: overall.minor, color: IMPACT_COLOR.minor },
  ];
  const donut = donutSvg(segments, overall.total);
  const legend = segments
    .map(
      (s) =>
        `<div class="lg"><span class="sw" style="background:${s.color}"></span>${s.label}<b>${s.value}</b><span class="pct">${overall.total ? Math.round((s.value / overall.total) * 100) : 0}%</span></div>`
    )
    .join('');
  const ruleBars = cssBars(
    rules.slice(0, 8).map((e) => ({ label: e.id, value: e.occurrences, color: IMPACT_COLOR[e.impact] || '#6b7280' }))
  );
  const projectBars = cssBars((byProject || []).map((p) => ({ label: p.project, value: p.total, color: '#0b2a4a' })));
  const incompleteBars = cssBars(
    (incompleteRules || []).slice(0, 8).map((e) => ({ label: e.id, value: e.occurrences, color: '#6b7280' }))
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accessibility Dashboard</title>
<style>
  :root { font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif; }
  body { margin: 0; background: #f3f4f6; color: #111827; }
  header { background: #0b2a4a; color: #fff; padding: 20px 28px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  header h1 { margin: 0 0 4px; font-size: 20px; }
  header .sub { opacity: .8; font-size: 13px; }
  .btn { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 10px 16px; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .btn:hover { background: #1d4ed8; }
  .btn:disabled { background: #6b7280; cursor: not-allowed; }
  main { padding: 24px 28px; max-width: 1200px; margin: 0 auto; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 24px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px 18px; min-width: 110px; }
  .cv { font-size: 26px; font-weight: 700; }
  .cl { font-size: 12px; color: #6b7280; text-transform: uppercase; letter-spacing: .04em; }
  h2 { font-size: 15px; margin: 28px 0 10px; }
  h2 .hint { font-weight: 400; font-size: 12px; color: #9ca3af; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; font-size: 13px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid #f0f0f0; vertical-align: top; }
  th { background: #f9fafb; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #6b7280; }
  td.n { text-align: center; white-space: nowrap; }
  tr:last-child td { border-bottom: 0; }
  .u a { color: #6b7280; font-size: 11px; text-decoration: none; }
  .lk a { color: #2563eb; text-decoration: none; margin-right: 2px; }
  .b { display: inline-block; min-width: 18px; padding: 1px 6px; border-radius: 10px; color: #fff; font-weight: 600; font-size: 12px; }
  .status { display: inline-block; min-width: 48px; padding: 2px 6px; border-radius: 10px; color: #fff; font-weight: 600; font-size: 11px; text-transform: uppercase; }
  .z { color: #d1d5db; }
  code { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; }
  .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-bottom: 28px; }
  .panel { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px 18px; }
  .panel h3 { margin: 0 0 14px; font-size: 13px; color: #374151; }
  .donut-wrap { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
  .legend { display: flex; flex-direction: column; gap: 7px; font-size: 13px; }
  .lg { display: flex; align-items: center; gap: 8px; }
  .lg b { margin-left: 2px; }
  .lg .pct { color: #9ca3af; font-size: 12px; }
  .sw { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }
  .bars { display: flex; flex-direction: column; gap: 10px; }
  .bar-row { display: flex; align-items: center; gap: 10px; font-size: 12px; }
  .bar-label { width: 120px; flex: 0 0 120px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #374151; }
  .bar-track { flex: 1; background: #f3f4f6; border-radius: 5px; height: 16px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 5px; min-width: 2px; }
  .bar-val { width: 38px; text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }
  .empty { color: #9ca3af; font-size: 13px; }
  .muted { color: #9ca3af; }
  details summary { cursor: pointer; color: #2563eb; margin-top: 6px; font-size: 12px; }
  ul.els { margin: 8px 0 0; padding-left: 18px; }
  ul.els li { margin-bottom: 8px; }
  .reason { color: #b45309; font-size: 12px; margin: 2px 0; }
  .snip { color: #6b7280; font-family: ui-monospace, Consolas, monospace; font-size: 11px; background: #f9fafb; border: 1px solid #f0f0f0; padding: 4px 6px; border-radius: 4px; margin-top: 3px; white-space: pre-wrap; word-break: break-all; }
  footer { color: #9ca3af; font-size: 12px; padding: 0 28px 28px; max-width: 1200px; margin: 0 auto; }
</style>
</head>
<body>
<header>
  <div>
    <h1>Accessibility Dashboard</h1>
    <div class="sub">axe-core &times; Playwright &middot; ${records.length} page/browser run(s) &middot; generated ${esc(generated)}</div>
  </div>
  <button id="exportCsv" class="btn" type="button"${(issueRows || []).some((r) => r.type !== 'needs-review') ? '' : ' disabled'}>&#8681; Export issues (JIRA CSV)</button>
</header>
<main>
  <div class="cards">${cards}</div>

  <div class="charts">
    <div class="panel">
      <h3>Overall by impact</h3>
      <div class="donut-wrap">${donut}<div class="legend">${legend}</div></div>
    </div>
    <div class="panel">
      <h3>Top rules by occurrences</h3>
      <div class="bars">${ruleBars}</div>
    </div>
    <div class="panel">
      <h3>Violations by browser</h3>
      <div class="bars">${projectBars}</div>
    </div>
    <div class="panel">
      <h3>Needs review by rule</h3>
      <div class="bars">${incompleteBars}</div>
    </div>
  </div>

  <h2>Results by page &amp; browser</h2>
  <table>
    <thead><tr>
      <th>Page</th><th>Browser</th><th>Status</th><th>Total</th><th>Crit</th><th>Serious</th>
      <th>Mod</th><th>Minor</th><th>Review</th><th>Reports</th>
    </tr></thead>
    <tbody>
${rows || '<tr><td colspan="10">No run data found.</td></tr>'}
    </tbody>
  </table>

  <h2>Violations by rule</h2>
  <table>
    <thead><tr>
      <th>Rule</th><th>Impact</th><th>Occurrences</th><th>Page/browser combos</th><th>Description</th>
    </tr></thead>
    <tbody>
${ruleRows || '<tr><td colspan="5">No violations recorded.</td></tr>'}
    </tbody>
  </table>

  <h2>Needs review by rule <span class="hint">(axe <code>incomplete</code> &mdash; requires manual verification)</span></h2>
  <table>
    <thead><tr>
      <th>Rule</th><th>Impact</th><th>Elements</th><th>Page/browser combos</th><th>Description</th>
    </tr></thead>
    <tbody>
${incompleteRows || '<tr><td colspan="5">Nothing needs manual review.</td></tr>'}
    </tbody>
  </table>
</main>
<footer>Occurrences = total matching DOM nodes across all runs. &ldquo;Review&rdquo; = axe <code>incomplete</code> results needing manual checking.</footer>
<script>
// Every issue as structured rows, embedded so the export button can build the file
// entirely in the browser. The CSV export itself includes violations only (axe
// "needs-review" rows are filtered out in toCsv).
// "<" is escaped to \\u003c so embedded data can never terminate this script block early.
const ISSUE_ROWS = ${JSON.stringify(issueRows || []).replace(/</g, '\\u003c')};
(function () {
  // JIRA CSV import columns, in order.
  const JIRA_HEADERS = [
    'Issue Type', 'Issue key', 'Issue id', 'Summary',
    'Assignee', 'Assignee Id', 'Reporter', 'Reporter Id',
    'Priority', 'Status', 'Resolution',
  ];
  // axe impact -> JIRA priority.
  const PRIORITY = { critical: 'Highest', serious: 'High', moderate: 'Medium', minor: 'Low' };
  // Map one axe violation onto the JIRA columns. Issue key/id are left blank (JIRA
  // assigns them on import), as are Assignee/Reporter/Status/Resolution so the project
  // defaults apply. The rule, page, browser and URL are folded into Summary because the
  // JIRA header has no dedicated columns for them.
  const mapRow = (r) => {
    const priority = PRIORITY[(r.impact || '').toLowerCase()] || 'Medium';
    let summary =
      '[A11y]' + (r.impact ? ' [' + r.impact + ']' : '') + ' ' + r.rule +
      (r.help ? ': ' + r.help : '') + ' @ ' + (r.page || '') + ' [' + r.browser + '] ' + (r.url || '');
    summary = summary.replace(/\\s+/g, ' ').trim();
    if (summary.length > 250) summary = summary.slice(0, 247) + '...';
    // Put each bracketed token on its own line: a newline after every "]".
    summary = summary.replace(/]\\s*/g, ']\\n').replace(/\\n+$/, '');
    //        Type   key id  Summary  Assignee AId Reporter RId Priority  Status Resolution
    return ['Bug', '', '', summary, '', '', '', '', priority, '', ''];
  };
  // RFC-4180 escaping: wrap in quotes and double any embedded quote when the value
  // contains a comma, quote, or newline.
  const cell = (v) => {
    v = v == null ? '' : String(v);
    return /[",\\r\\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  const toCsv = () => {
    const lines = [JIRA_HEADERS.map(cell).join(',')];
    // Violations only - axe "needs-review" (incomplete) items are excluded.
    for (const row of ISSUE_ROWS) {
      if (row.type === 'needs-review') continue;
      lines.push(mapRow(row).map(cell).join(','));
    }
    // Leading BOM so Excel opens the file as UTF-8.
    return '\\ufeff' + lines.join('\\r\\n');
  };
  const btn = document.getElementById('exportCsv');
  if (btn) {
    btn.addEventListener('click', () => {
      const blob = new Blob([toCsv()], { type: 'text/csv;charset=utf-8;' });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'jira-accessibility-issues-' + stamp + '.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }
})();
</script>
</body>
</html>
`;
}

function renderMarkdown({ records, overall, linkStatus, rules, incompleteRules, generated }) {
  const lines = [];
  lines.push('# Accessibility Dashboard');
  lines.push('');
  lines.push(`axe-core x Playwright - ${records.length} page/browser run(s) - generated ${generated}`);
  lines.push('');
  lines.push(`**Total ${overall.total}** | Critical ${overall.critical} | Serious ${overall.serious} | Moderate ${overall.moderate} | Minor ${overall.minor} | Needs review ${overall.incomplete}`);
  lines.push(`**Links tested:** Internal ${linkStatus.internalTested} | External ${linkStatus.externalTested} | Failure links ${linkStatus.failedLinks}`);
  lines.push('');
  lines.push('## Results by page & browser');
  lines.push('');
  lines.push('| Page | Browser | Status | Total | Critical | Serious | Moderate | Minor | Review | Reports |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const r of records) {
    const c = r.counts || {};
    const a = r.artifacts || {};
    const links = [];
    if (a.html) links.push(`[report](${a.html})`);
    if (a.annotated) links.push(`[annotated](${a.annotated})`);
    if (a.fullPage) links.push(`[screenshot](${a.fullPage})`);
    if (a.json) links.push(`[json](${a.json})`);
    lines.push(
      `| ${r.page} | ${r.project} | ${statusForRecord(r)} | ${c.total || 0} | ${c.critical || 0} | ${c.serious || 0} | ${c.moderate || 0} | ${c.minor || 0} | ${r.incomplete || 0} | ${links.join(' / ') || '-'} |`
    );
  }
  lines.push('');
  lines.push('## Violations by rule');
  lines.push('');
  lines.push('| Rule | Impact | Occurrences | Page/browser combos | Description |');
  lines.push('|---|---|---:|---:|---|');
  for (const e of rules) {
    const help = e.helpUrl ? `[${e.help}](${e.helpUrl})` : e.help || '';
    lines.push(`| \`${e.id}\` | ${e.impact} | ${e.occurrences} | ${e.places} | ${help} |`);
  }
  lines.push('');
  lines.push('## Needs review by rule (axe incomplete - manual verification required)');
  lines.push('');
  lines.push('| Rule | Impact | Elements | Page/browser combos | Description |');
  lines.push('|---|---|---:|---:|---|');
  if (!(incompleteRules || []).length) {
    lines.push('| _none_ | | | | |');
  }
  for (const e of incompleteRules || []) {
    const help = e.helpUrl ? `[${e.help}](${e.helpUrl})` : e.help || '';
    lines.push(`| \`${e.id}\` | ${e.impact || 'n/a'} | ${e.occurrences} | ${e.places} | ${help} |`);
  }
  lines.push('');
  if ((incompleteRules || []).some((e) => (e.elements || []).length)) {
    lines.push('### Needs review - element detail');
    lines.push('');
    for (const e of incompleteRules || []) {
      if (!(e.elements || []).length) continue;
      lines.push(`#### \`${e.id}\` - ${e.help || ''}`);
      lines.push('');
      for (const el of e.elements.slice(0, 25)) {
        const browsers = el.browsers && el.browsers.length ? ` _[${el.browsers.join(', ')}]_` : '';
        const reason = el.reason ? ` - ${el.reason}` : '';
        lines.push(`- \`${el.target || '(unknown element)'}\`${reason}${browsers}`);
      }
      if (e.elements.length > 25) lines.push(`- _...and ${e.elements.length - 25} more_`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

function buildDashboard(reportsRoot = 'reports') {
  const records = loadRecords(reportsRoot);
  records.sort(
    (a, b) => String(a.page || '').localeCompare(b.page || '') || String(a.project || '').localeCompare(b.project || '')
  );

  const overall = { total: 0, critical: 0, serious: 0, moderate: 0, minor: 0, incomplete: 0 };
  for (const r of records) {
    overall.total += r.counts?.total || 0;
    for (const k of IMPACTS) overall[k] += r.counts?.[k] || 0;
    overall.incomplete += r.incomplete || 0;
  }

  const linkStatus = summarizeLinkStatus(records);

  const byRule = new Map();
  for (const r of records) {
    for (const v of r.violations || []) {
      let e = byRule.get(v.id);
      if (!e) {
        e = { id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, occurrences: 0, placeSet: new Set() };
        byRule.set(v.id, e);
      }
      e.occurrences += v.nodeCount || 0;
      e.placeSet.add(`${r.projectLabel}__${r.page}`);
    }
  }
  const rules = [...byRule.values()]
    .map((e) => ({ ...e, places: e.placeSet.size }))
    .sort((a, b) => IMPACTS.indexOf(a.impact) - IMPACTS.indexOf(b.impact) || b.occurrences - a.occurrences);

  const byIncomplete = new Map();
  for (const r of records) {
    for (const v of r.incompleteList || []) {
      let e = byIncomplete.get(v.id);
      if (!e) {
        e = {
          id: v.id,
          impact: v.impact,
          help: v.help,
          helpUrl: v.helpUrl,
          occurrences: 0,
          placeSet: new Set(),
          elements: new Map(),
        };
        byIncomplete.set(v.id, e);
      }
      e.occurrences += v.nodeCount || 0;
      e.placeSet.add(`${r.projectLabel}__${r.page}`);
      for (const node of v.nodes || []) {
        const key = node.target || node.html || `${e.elements.size}`;
        let el = e.elements.get(key);
        if (!el) {
          el = { target: node.target, html: node.html, reason: (node.reason || []).join('; '), browsers: new Set() };
          e.elements.set(key, el);
        }
        if (!el.reason && node.reason) el.reason = node.reason.join('; ');
        el.browsers.add(r.project);
      }
    }
  }
  const incompleteRules = [...byIncomplete.values()]
    .map((e) => ({
      id: e.id,
      impact: e.impact,
      help: e.help,
      helpUrl: e.helpUrl,
      occurrences: e.occurrences,
      places: e.placeSet.size,
      elements: [...e.elements.values()].map((el) => ({ ...el, browsers: [...el.browsers] })),
    }))
    .sort((a, b) => b.occurrences - a.occurrences);

  const projMap = new Map();
  for (const r of records) {
    projMap.set(r.project, (projMap.get(r.project) || 0) + (r.counts?.total || 0));
  }
  const byProject = [...projMap.entries()]
    .map(([project, total]) => ({ project, total }))
    .sort((a, b) => b.total - a.total);

  // Flat list of every issue (one row per rule x page x browser) for CSV export.
  // Includes both confirmed violations and axe "needs review" (incomplete) results.
  const issueRows = [];
  for (const r of records) {
    for (const v of r.violations || []) {
      issueRows.push({
        type: 'violation',
        page: r.page,
        url: r.url,
        browser: r.project,
        rule: v.id,
        impact: v.impact || '',
        occurrences: v.nodeCount || 0,
        help: v.help || '',
        helpUrl: v.helpUrl || '',
        targets: (v.targets || []).join(' | '),
      });
    }
    for (const v of r.incompleteList || []) {
      issueRows.push({
        type: 'needs-review',
        page: r.page,
        url: r.url,
        browser: r.project,
        rule: v.id,
        impact: v.impact || '',
        occurrences: v.nodeCount || 0,
        help: v.help || '',
        helpUrl: v.helpUrl || '',
        targets: (v.nodes || []).map((n) => n.target).filter(Boolean).join(' | '),
      });
    }
  }

  const generated = new Date().toISOString();
  fs.mkdirSync(reportsRoot, { recursive: true });
  const htmlPath = path.join(reportsRoot, 'index.html');
  const mdPath = path.join(reportsRoot, 'summary.md');
  fs.writeFileSync(
    htmlPath,
    renderHtml({ records, overall, linkStatus, rules, incompleteRules, byProject, generated, issueRows })
  );
  fs.writeFileSync(mdPath, renderMarkdown({ records, overall, linkStatus, rules, incompleteRules, generated }));
  return { html: htmlPath, md: mdPath, records: records.length };
}

/**
 * Zip the entire reports directory into reports/<zipName>. Dependency-free: uses
 * the OS archiver (PowerShell Compress-Archive on Windows, `zip` elsewhere). The
 * archive is built in a temp file and moved in, and any previous archive is removed
 * first, so the zip never contains itself.
 */
function zipReports(reportsRoot = 'reports', zipName) {
  const absRoot = path.resolve(reportsRoot);
  if (!fs.existsSync(absRoot)) throw new Error(`reports directory not found: ${absRoot}`);

  if (!zipName) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    zipName = `accessibility-report-${ts}.zip`;
  }

  const target = path.join(absRoot, zipName);
  fs.rmSync(target, { force: true }); // never bundle a stale archive into the new one

  const tmp = path.join(os.tmpdir(), `axe-report-${Date.now()}.zip`);
  try {
    if (process.platform === 'win32') {
      const ps = `$ProgressPreference='SilentlyContinue'; Compress-Archive -Path '${absRoot}\\*' -DestinationPath '${tmp}' -Force`;
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' });
    } else {
      execFileSync('zip', ['-r', '-q', tmp, '.'], { cwd: absRoot, stdio: 'ignore' });
    }
    fs.copyFileSync(tmp, target);
    return target;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

module.exports = { recordRun, buildDashboard, summarizeViolations, loadRecords, zipReports };

if (require.main === module) {
  const res = buildDashboard(process.argv[2] || 'reports');
  console.log(`Dashboard written: ${res.html} and ${res.md} (${res.records} record(s))`);
}
