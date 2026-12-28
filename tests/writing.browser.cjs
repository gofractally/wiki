// Run with Node 22+ and playwright-core on NODE_PATH. Install Playwright's
// Chromium and WebKit browsers once. No network or wallet access is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const engines = require('playwright-core');
const site = path.join(__dirname, '..', 'site');
const fixture = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/writing.css">
<style>
:root {--line:#dce4e3;--ink:#173438;--surface:#fff;--muted:#637572;
--accent:#14725f;--soft:#f3f6f5;--danger:#af3c3c;font:15px system-ui}
body {max-width:800px;margin:12px auto;padding:12px}
</style>
<article></article><section></section><aside></aside>`;
const sample = [
    '# Putting it together', '## Getting *started*', '## Getting started',
    '[[Old name|Read this]] and [[Not here]]. [Jump](#getting-started).',
    'Use `[[Literal]]` or \\[[Escaped]] or ~~strike~~. &amp; **bold**.',
    '1. Start\n2. Continue', '- [x] Done\n- [ ] Open',
    '> Two lines.\n> One quote.',
    '| City | Amount |\n| --- | ---: |\n| Nice | 12 |',
    '```rust\nlet text = "[[No link]]";\n```',
    '![Plan](file:42) ![Diagram](https://example.org/private.png)',
].join('\n\n');

for (const engine of (process.env.WRITING_ENGINES || 'chromium,webkit').split(',')) {
    test(engine + ' wiki reader, editor and revision comparison', async t => {
        const browser = await engines[engine].launch({headless: true});
        t.after(() => browser.close());
        const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
        page.setDefaultTimeout(4000);
        const outbound = [], failures = [];
        page.on('pageerror', e => failures.push(e.message));
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin !== 'https://wiki.test') {
                outbound.push(url.href);
                return route.abort();
            }
            if (url.pathname === '/') return route.fulfill({contentType:'text/html', body:fixture});
            if (!['/writing.css','/writing.js','/vendor/marked.js'].includes(url.pathname)) return route.abort();
            return route.fulfill({ path:path.join(site, url.pathname) });
        });
        await page.goto('https://wiki.test/');
        await page.evaluate(async () => {
            window.api = await import('/writing.js');
            window.pages = [{title:'New name', aliases:['Old name']}, {title:'Nordic'}, {title:'Deleted',deleted:true}];
            window.article = document.querySelector('article');
            window.panel = document.querySelector('section');
            window.diff = document.querySelector('aside');
        });

        await t.test('GFM, links, stable fragment targets, aliases and attachment slots', async () => {
            const toc = await page.evaluate(text => api.renderArticle(article, text, pages), sample);
            assert.deepEqual(toc.map(x => x.level), [1, 2, 2]);
            assert.equal(toc[1].text, 'Getting started');
            assert.notEqual(toc[1].id, toc[2].id);
            assert.equal(await page.locator('[data-link-title]').count(), 2);
            assert.equal(await page.locator('.wk-wiki').innerText(), 'Read this');
            assert.equal(await page.locator('.wk-missing').innerText(), 'Not here');
            assert.equal(await page.locator('table .wk-align-right').count(), 2);
            assert.equal(await page.locator('input:checked:disabled').count(), 1);
            assert.equal(await page.locator('li.wk-task').count(), 2);
            assert.equal(await page.locator('ol li').count(), 2);
            assert.equal(await page.locator('pre code').innerText(), 'let text = "[[No link]]";');
            assert.equal(await page.locator('blockquote').count(), 1);
            assert.equal(await page.locator('[data-attachment="42"]').innerText(), 'Plan');
            assert.equal(await page.locator('.wk-external').getAttribute('rel'), 'noopener noreferrer nofollow');
            await page.getByText('Jump', {exact:true}).click();
            assert.equal(await page.evaluate(() => document.activeElement.id), toc[1].id);
            assert.equal(page.url(), 'https://wiki.test/');
        });

        await t.test('Untrusted markup and external images never create active content', async () => {
            const text = [
                '<script>throw Error(1)</script>', '<svg onload="throw Error(2)"></svg>',
                '![bad](data:image/svg+xml,abc)', '[bad](javascript:alert(3))',
                '[bad](jav&#x61;script:alert(4))', '[bad](file:///private/example)',
                '[bad](//remote.invalid/)', '![remote](https://remote.invalid/track)',
                '[[<img src=x onerror=alert(5)>]]', '<iframe src="https://remote.invalid/frame"></iframe>'
            ].join('\n\n');
            await page.evaluate(text => api.renderArticle(article, text, pages), text);
            assert.equal(await page.locator('article img,article svg,article script,article iframe,article object').count(), 0);
            assert.deepEqual(await page.locator('article a').evaluateAll(nodes => nodes.map(n => n.getAttribute('href'))),
                ['https://remote.invalid/track', '#']);
            assert.deepEqual(outbound, []);
        });

        await t.test('Toolbar, shortcuts, list continuation, autocomplete and preview', async () => {
            await page.evaluate(() => {
                article.replaceChildren();
                window.updates = [];
                window.editor = api.mountEditor(panel, 'Notes', pages, value => updates.push(value));
            });
            const input = page.locator('textarea');
            await input.selectText();
            await page.getByRole('button', {name:'Bold', exact:true}).click();
            assert.equal(await input.inputValue(), '**Notes**');
            await input.press('Control+b');
            assert.equal(await input.inputValue(), 'Notes');
            await input.fill('- [x] Finished');
            await input.press('Enter');
            assert.equal(await input.inputValue(), '- [x] Finished\n- [ ] ');
            await input.press('Enter');
            assert.equal(await input.inputValue(), '- [x] Finished\n');
            await input.pressSequentially('[[no');
            assert.equal(await page.locator('.wk-choice').first().innerText(), 'Nordic');
            await input.press('Enter');
            assert.equal(await input.inputValue(), '- [x] Finished\n[[Nordic]]');
            await page.evaluate(() => editor.insert('\n\n![Diagram](file:19)'));
            await page.getByRole('button', {name:'Split',exact:true}).click();
            assert.equal(await page.locator('.wk-preview [data-attachment="19"]').innerText(), 'Diagram');
            await input.fill('**Edited**');
            await page.locator('.wk-preview strong').waitFor();
            assert.equal(await page.locator('.wk-preview strong').innerText(), 'Edited');
            await page.getByRole('button', {name:'Preview',exact:true}).click();
            assert.equal(await input.isVisible(), false);
            await page.evaluate(() => editor.focus());
            assert.equal(await input.isVisible(), true);
            assert.equal(await page.evaluate(() => updates.at(-1)), '**Edited**');
            await input.fill('🦊'.repeat(12289));
            assert.equal(await page.locator('.wk-over').count(), 1);
            await page.evaluate(() => editor.destroy());
            assert.equal(await page.locator('.wk-editor').count(), 0);
        });

        await t.test('Lossless diffs, line numbers, expandable context and bounded large changes', async () => {
            const lines = Array.from({length: 30}, (_, i) => 'Line ' + i);
            const before = ['Old', ...lines, 'End'];
            const after = ['New', ...lines, 'Another', '<script>throw Error(1)</script>', 'End'];
            await page.evaluate(([a,b]) => api.renderDiff(diff, a.join('\n'), b.join('\n')), [before,after]);
            assert.equal(await page.locator('.wk-in').count(), 3);
            assert.equal(await page.locator('.wk-out').count(), 1);
            await page.locator('.wk-expand').click();
            assert.deepEqual(await page.locator('.wk-line:not(.wk-in) .wk-line-text').allTextContents(), before);
            assert.deepEqual(await page.locator('.wk-line:not(.wk-out) .wk-line-text').allTextContents(), after);
            await page.evaluate(() => api.renderDiff(diff, 'a\n'.repeat(20000), 'b\n'.repeat(20000)));
            assert.ok(await page.locator('.wk-line').count() <= 301);
            await page.evaluate(() => api.renderDiff(diff, '', ''));
            assert.equal(await page.locator('.wk-identical').count(), 1);
        });

        await t.test('Phone width tables, long code and long words scroll locally', async () => {
            await page.setViewportSize({width: 320, height: 720});
            await page.evaluate(text => {
                api.renderArticle(article, text + '\n\n' + 'w'.repeat(300) + '\n\n```\n' + 'a'.repeat(300) + '\n```', pages);
                window.editor = api.mountEditor(panel, text, pages);
            }, sample);
            await page.getByRole('button', {name:'Split', exact:true}).click();
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
        });
        assert.deepEqual(failures, []);
        assert.deepEqual(outbound, []);
    });
}
