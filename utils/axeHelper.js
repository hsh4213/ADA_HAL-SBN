const AxeBuilder = require('@axe-core/playwright').default;

async function analyzeAccessibility(page) {
    const results = await new AxeBuilder({ page })
        .withTags([
            'wcag2a',
            'wcag2aa',
            'wcag21a',
            'wcag21aa'
        ])
        .analyze();
    return results;
}

module.exports = {
    analyzeAccessibility
};