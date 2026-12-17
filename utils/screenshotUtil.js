const fs = require('fs');
const path = require('path');

/**
 * Capture a screenshot for each accessibility violation node.
 *
 * For accessibility review the image must actually show the offending element:
 *  - Visible elements are scrolled into view and outlined so they stand out,
 *    then captured as a tight element screenshot.
 *  - Hidden / non-rendered elements (common for aria-hidden violations, which
 *    previously produced no artifact and a 15s timeout each) fall back to a
 *    single full-page screenshot per violation so there is still visual context.
 *
 * Short, explicit timeouts are used so a non-renderable element cannot stall the
 * test, and filenames are unique per node to avoid collisions/overwrites.
 */
async function captureViolationScreenshots(page, violations, outputDir, maxNodesPerViolation = 3) {

    const dir = outputDir
        ? path.resolve(outputDir)
        : path.join(__dirname, '../reports/screenshots');

    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    for (const violation of violations) {

        let fullPageCaptured = false;
        // Cap the number of element screenshots per rule so a violation with many
        // nodes (e.g. svg-img-alt) cannot blow the test's time budget.
        const nodes = violation.nodes.slice(0, maxNodesPerViolation);

        for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {

            const node = nodes[nodeIndex];
            const selector = node.target && node.target[0];
            const stem = `${violation.id}_${nodeIndex}_${Date.now()}`;

            if (!selector) {
                continue;
            }

            try {
                const element = page.locator(selector).first();
                const isVisible = await element.isVisible({ timeout: 2000 }).catch(() => false);

                if (isVisible) {
                    await element.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});

                    // Temporarily outline the violating element so it is identifiable.
                    await element.evaluate((el) => {
                        el.setAttribute('data-axe-prev-style', el.getAttribute('style') || '');
                        el.style.outline = '3px solid #e11d48';
                        el.style.outlineOffset = '2px';
                    }).catch(() => {});

                    await element.screenshot({ path: path.join(dir, `${stem}.png`), timeout: 3000 });

                    // Restore the original inline style.
                    await element.evaluate((el) => {
                        const prev = el.getAttribute('data-axe-prev-style');
                        if (prev) {
                            el.setAttribute('style', prev);
                        } else {
                            el.removeAttribute('style');
                        }
                        el.removeAttribute('data-axe-prev-style');
                    }).catch(() => {});

                } else if (!fullPageCaptured) {
                    // Hidden element: keep one page-level artifact for this violation.
                    await page.screenshot({
                        path: path.join(dir, `${violation.id}_hidden_${Date.now()}.png`),
                        fullPage: true,
                        timeout: 7000,
                    });
                    fullPageCaptured = true;
                }

            } catch (error) {
                console.log(`Screenshot failed for ${violation.id} (${selector}):`, error.message);
            }
        }
    }
}

/**
 * Take a single full-page screenshot with EVERY violating element outlined and
 * labelled with its rule id, colour-coded by impact. This is the most useful
 * artifact for an accessibility review: all issues are visible at once in page
 * context. Runs after axe has analysed the page, so the temporary DOM changes do
 * not affect the audit results; all changes are reverted afterwards.
 */
async function captureAnnotatedFullPage(page, violations, outputPath) {

    const items = [];
    for (const violation of violations) {
        for (const node of violation.nodes) {
            const selector = node.target && node.target[0];
            if (selector) {
                items.push({ selector, id: violation.id, impact: violation.impact || 'serious' });
            }
        }
    }

    if (items.length === 0) {
        return false;
    }

    // 1) Draw outlines + labels for all violating elements.
    await page.evaluate((entries) => {
        const palette = {
            critical: '#dc2626',
            serious: '#ea580c',
            moderate: '#ca8a04',
            minor: '#2563eb',
        };
        window.__axeOverlays = [];
        window.__axeOutlined = [];

        for (const { selector, id, impact } of entries) {
            let el = null;
            try { el = document.querySelector(selector); } catch (e) { el = null; }
            if (!el) continue;

            const color = palette[impact] || '#dc2626';

            el.setAttribute('data-axe-prev-style', el.getAttribute('style') || '');
            el.style.outline = `3px solid ${color}`;
            el.style.outlineOffset = '2px';
            window.__axeOutlined.push(el);

            const rect = el.getBoundingClientRect();
            const label = document.createElement('div');
            label.textContent = id;
            label.style.cssText = [
                'position:absolute',
                'z-index:2147483647',
                `background:${color}`,
                'color:#fff',
                'font:12px/1.4 Arial, sans-serif',
                'padding:1px 6px',
                'border-radius:3px',
                'pointer-events:none',
                'white-space:nowrap',
                'box-shadow:0 1px 2px rgba(0,0,0,.4)',
            ].join(';');
            label.style.top = Math.max(0, rect.top + window.scrollY - 18) + 'px';
            label.style.left = Math.max(0, rect.left + window.scrollX) + 'px';
            document.body.appendChild(label);
            window.__axeOverlays.push(label);
        }
    }, items);

    // 2) Capture the annotated full page.
    await page.screenshot({ path: outputPath, fullPage: true });

    // 3) Revert all changes.
    await page.evaluate(() => {
        (window.__axeOverlays || []).forEach((n) => n.remove());
        (window.__axeOutlined || []).forEach((el) => {
            const prev = el.getAttribute('data-axe-prev-style');
            if (prev) { el.setAttribute('style', prev); } else { el.removeAttribute('style'); }
            el.removeAttribute('data-axe-prev-style');
        });
        delete window.__axeOverlays;
        delete window.__axeOutlined;
    }).catch(() => {});

    return true;
}

module.exports = {
    captureViolationScreenshots,
    captureAnnotatedFullPage
};
