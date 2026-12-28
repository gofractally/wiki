// Marked 18.0.13 supplies GFM tokens only. The renderer below owns every DOM
// node and URL. Neither an article, a pasted snippet, nor a diff supplies HTML.
import { Marked } from './vendor/marked.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function control(label, className, text = label) {
    const node = el('button', className, text);
    node.type = 'button';
    node.title = label;
    node.setAttribute('aria-label', label);
    return node;
}

const wikiLink = {
    name: 'wikiLink',
    level: 'inline',
    start(src) { return src.indexOf('[['); },
    tokenizer(src) {
        const m = /^\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]*))?\]\]/.exec(src);
        if (!m || !m[1].trim()) return;
        const title = m[1].trim();
        return { type: 'wikiLink', raw: m[0], title, text: m[2]?.trim() || title };
    }
};
const markdown = new Marked({ gfm: true, extensions: [wikiLink] });
const titleKey = title => title.trim().toLowerCase();
const slug = text => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'section';
const entities = { amp: '&', quot: '"', lt: '<', gt: '>', apos: "'", nbsp: '\u00a0', copy: '©', mdash: '—', ndash: '–' };

function decodeText(text) {
    return text.replace(/&(amp|quot|lt|gt|apos|nbsp|copy|mdash|ndash|#\d{1,7}|#[xX][\da-fA-F]{1,6});/g, (raw, name) => {
        if (name[0] !== '#') return entities[name];
        const n = Number(name.slice(1).replace(/^x/i, '0x'));
        return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : raw;
    });
}

// Refuse credentials, arbitrary protocols, protocol-relative URLs and control
// characters. Never fetch external media on behalf of the person reading.
function externalURL(value) {
    if (/[\x00-\x1f\x7f\\]/.test(value)) return;
    if (/^mailto:[^\s?@]+@[^\s?@]+$/i.test(value) && !/%0[ad]/i.test(value)) return value;
    if (!/^https?:\/\//i.test(value)) return;
    try {
        const url = new URL(value);
        if (url.hostname && !url.username && !url.password) return url.href;
    } catch { /* Show a non-clickable label for malformed links. */ }
}

function renderLink(token, root, append, depth) {
    const href = token.autolink ? token.href : decodeText(token.href);
    const attachment = /^file:([1-9]\d{0,19})$/.exec(href);
    if (attachment) {
        const slot = el('span', 'wk-file', token.text || 'View attachment');
        slot.dataset.attachment = attachment[1];
        slot.dataset.caption = token.text;
        return slot;
    }
    const link = el('a');
    if (href.startsWith('#')) {
        // The host owns location.hash. An in-article link must not replace the
        // page route. Match IDs locally even when two revisions are visible.
        let fragment = href.slice(1);
        try { fragment = decodeURIComponent(fragment); } catch {}
        const target = slug(fragment);
        link.href = '#';
        link.addEventListener('click', event => {
            event.preventDefault();
            const heading = [...root.querySelectorAll('[data-section]')].find(node => node.dataset.section === target);
            if (heading) { heading.focus({ preventScroll: true }); heading.scrollIntoView({ block: 'start' }); }
        });
    } else {
        const url = externalURL(href);
        if (!url) return el('span', 'wk-unlinked', token.text || 'Invalid link');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer nofollow';
        link.className = 'wk-external';
        link.title = url;
    }
    if (token.type === 'image') link.textContent = token.text || 'Open image';
    else append(token.tokens, link, depth + 1, true);
    return link;
}

function codeBlock(token) {
    const box = el('div', 'wk-code');
    const bar = el('div', 'wk-codebar');
    const copy = control('Copy code', 'wk-copy', 'Copy');
    const pre = el('pre');
    const code = el('code', '', token.text);
    pre.append(code);
    pre.tabIndex = 0;
    bar.append(el('span', '', token.lang?.split(/\s+/)[0] || 'Code'), copy);
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(token.text);
            copy.textContent = 'Copied';
        } catch {
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(code);
            selection.removeAllRanges();
            selection.addRange(range);
            copy.textContent = 'Selected';
        }
        setTimeout(() => { copy.textContent = 'Copy'; }, 1800);
    });
    box.append(bar, pre);
    return box;
}

function renderTable(token, append, depth) {
    const box = el('div', 'wk-table');
    const table = el('table');
    function row(cells, tag) {
        const tr = el('tr');
        for (const cell of cells) {
            const node = el(tag, cell.align ? 'wk-align-' + cell.align : '');
            if (tag === 'th') node.scope = 'col';
            append(cell.tokens, node, depth + 1);
            tr.append(node);
        }
        return tr;
    }
    const head = el('thead'), body = el('tbody');
    head.append(row(token.header, 'th'));
    for (const cells of token.rows) body.append(row(cells, 'td'));
    table.append(head, body);
    box.tabIndex = 0;
    box.append(table);
    return box;
}

// IDs are local to this article so a revision, editor and saved page can
// coexist. Each heading has a stable slug used by [jump](#section-name).
let articleSerial = 0;
export function renderArticle(container, text, pages = []) {
    const article = el('div', 'wk-article');
    const prefix = 'wk-' + (++articleSerial) + '-';
    const known = new Set(pages.filter(p => !p.deleted).flatMap(p => [p.title, ...(p.aliases || [])].map(titleKey)));
    const headings = [], nextSuffix = new Map();
    const tags = new Map([
        ['paragraph', 'p'], ['strong', 'strong'], ['em', 'em'], ['del', 'del'], ['blockquote', 'blockquote']
    ]);

    function append(tokens, into, depth = 0, insideLink = false) {
        if (depth > 60) throw new RangeError('Too many nested blocks');
        for (const token of tokens) {
            if (tags.has(token.type)) {
                const node = el(tags.get(token.type));
                append(token.tokens, node, depth + 1, insideLink);
                into.append(node);
                continue;
            }
            switch (token.type) {
                case 'space': case 'def': break;
                case 'br': case 'hr': into.append(el(token.type)); break;
                case 'heading': {
                    const node = el('h' + token.depth);
                    append(token.tokens, node, depth + 1);
                    const label = node.textContent.trim() || 'Section';
                    const base = slug(label);
                    // Persist the next suffix so a page full of identical
                    // headings never rescans thousands of earlier labels.
                    let key = base, n = nextSuffix.get(base) || 2;
                    while (nextSuffix.has(key)) key = base + '-' + n++;
                    nextSuffix.set(key, 2);
                    nextSuffix.set(base, n);
                    node.id = prefix + key;
                    node.dataset.section = key;
                    node.tabIndex = -1;
                    headings.push({ id: node.id, text: label, level: token.depth });
                    into.append(node);
                    break;
                }
                case 'wikiLink': {
                    if (insideLink) { into.append(token.text); break; }
                    const missing = !known.has(titleKey(token.title));
                    const node = el('a', missing ? 'wk-missing' : 'wk-wiki', token.text);
                    node.href = '#';
                    node.dataset.linkTitle = token.title;
                    node.title = missing ? 'No page yet for “' + token.title + '”' : token.title;
                    into.append(node);
                    break;
                }
                case 'link': case 'image':
                    into.append(insideLink ? token.text : renderLink(token, article, append, depth));
                    break;
                case 'checkbox': {
                    const check = el('input');
                    check.type = 'checkbox';
                    check.checked = token.checked;
                    check.disabled = true;
                    check.setAttribute('aria-label', token.checked ? 'Completed' : 'Open');
                    into.append(check, ' ');
                    break;
                }
                case 'list': {
                    const list = el(token.ordered ? 'ol' : 'ul');
                    if (token.ordered) list.start = token.start;
                    for (const item of token.items) {
                        const li = el('li', item.task ? 'wk-task' : '');
                        append(item.tokens, li, depth + 1);
                        list.append(li);
                    }
                    into.append(list);
                    break;
                }
                case 'table': into.append(renderTable(token, append, depth)); break;
                case 'code': into.append(codeBlock(token)); break;
                case 'codespan': into.append(el('code', '', token.text)); break;
                case 'text':
                    if (token.tokens) append(token.tokens, into, depth + 1, insideLink);
                    else into.append(token.escaped ? token.text : decodeText(token.text));
                    break;
                case 'escape': into.append(token.text); break;
                case 'html':
                    into.append(token.block ? el('pre', 'wk-raw', token.text) : token.text);
                    break;
                default: into.append(token.raw || '');
            }
        }
    }

    try {
        // GFM pads short table rows to the full header width. Bound worst-case
        // expansion before lexing (e.g. one huge header and many tiny rows).
        const lines = text.split('\n');
        let height = 0;
        for (let i = lines.length - 1; i > 0; i--) {
            height = lines[i].trim() ? height + 1 : 0;
            if (!/^[\s:|]*-/.test(lines[i]) || !/^[\s|:-]+$/.test(lines[i]) || !lines[i - 1].includes('|')) continue;
            const width = lines[i - 1].split('|').length;
            if (width > 150 || height * width > 30000) throw new RangeError('Large table');
        }
        append(markdown.lexer(text), article);
    } catch {
        // Malformed or overly nested input must still be readable and editable.
        headings.length = 0;
        article.replaceChildren(
            el('p', 'wk-warn', 'This page is too complex to format. Showing the Markdown source.'),
            el('pre', 'wk-raw', text)
        );
    }
    container.replaceChildren(article);
    return headings;
}

// These paths are constant application artwork, never read from Markdown.
const tools = [
    ['heading', 'Heading', 'M4 5v14M15 5v14M4 12h11M18 14q0-3 3-2.5Q23 13 18 18h4'],
    ['bold', 'Bold', 'M6 4v16h8a4 4 0 0 0 0-8H6h7a4 4 0 0 0 0-8Z', 'B'],
    ['italic', 'Italic', 'M10 4h9M5 20h9M15 4 9 20', 'I'],
    ['strike', 'Strikethrough', 'M17 6c-2-4-12-3-10 2l1 1M3 12h18M16 15c3 5-7 7-10 3'],
    ['wiki', 'Link to page', 'M6 4H2v16h4M11 4H8v16h3M13 4h3v16h-3M18 4h4v16h-4', 'Shift+K'],
    ['link', 'External link', 'M9 15l6-6M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2', 'K'],
    ['ul', 'Bulleted list', 'M4 5h.5M4 12h.5M4 19h.5M9 5h12M9 12h12M9 19h12'],
    ['ol', 'Numbered list', 'M3 5l2-1v5M3 9h4M3 15a2 2 0 1 1 3 2l-3 3h4M10 7h11M10 17h11'],
    ['task', 'Checklist', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11M8 11l4 4L22 5'],
    ['quote', 'Quote', 'M3 5v14M8 7h12M8 12h9M8 17h12'],
    ['code', 'Inline code or code block', 'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16', 'E'],
    ['table', 'Table', 'M3 4h18v16H3zM3 9h18M3 14.5h18M12 9v11']
];

function toolButton([action, label, d, key]) {
    const button = control(label, 'wk-format', '');
    button.dataset.format = action;
    if (key) {
        const mac = /Mac|iPhone|iPad/.test(navigator.platform);
        button.title += ' (' + (mac ? '⌘' + key.replace('Shift+', '⇧') : 'Ctrl+' + key) + ')';
        button.setAttribute('aria-keyshortcuts', (mac ? 'Meta+' : 'Control+') + key);
    }
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
    button.append(svg);
    return button;
}

function syntaxGuide() {
    const help = el('details', 'wk-guide');
    const syntax = el('dl');
    for (const [name, example] of [
        ['Heading', '## Heading'],
        ['Emphasis', '**bold** or *italic*'],
        ['Wiki link', '[[Page title|label]]'],
        ['Link', '[label](https://example.com)'],
        ['Section', '[Start](#getting-started)'],
        ['Checklist', '- [ ] Open   /   - [x] Done'],
        ['Highlight code', '`inline` or fence with ```'],
        ['Quote', '> A line of text'],
        ['Mention', '@account']
    ]) syntax.append(el('dt', '', name), el('dd', '', example));
    help.append(el('summary', '', 'Markdown guide'), syntax);
    return help;
}

function selectionStartLine(value, cursor) {
    return cursor ? value.lastIndexOf('\n', cursor - 1) + 1 : 0;
}

let editorSerial = 0;
export function mountEditor(container, text, pages = [], onChange = () => {}) {
    const editor = el('div', 'wk-editor');
    const header = el('div', 'wk-editor-head');
    const modes = el('div', 'wk-modes');
    const formats = el('div', 'wk-formats');
    const panes = el('div', 'wk-panes');
    const source = el('textarea', 'wk-source');
    const preview = el('div', 'wk-preview');
    const footer = el('div', 'wk-editor-foot');
    const count = el('span', 'wk-count');
    const choices = el('div', 'wk-choices');
    const events = new AbortController();
    const listen = (node, name, fn) => node.addEventListener(name, fn, { signal: events.signal });
    let mode = 'Write', timer, matchStart, selected = 0, suggestions = [], dismissed = null;
    let lastValue = source.value, formatting = false;
    const encoder = new TextEncoder();
    source.value = text;
    source.rows = 12;
    source.spellcheck = true;
    source.autocomplete = 'off';
    source.placeholder = 'Start writing in Markdown. Type [[ to link a page.';
    source.setAttribute('aria-label', 'Page content');
    source.setAttribute('aria-multiline', 'true');
    source.setAttribute('autocapitalize', 'sentences');
    source.setAttribute('autocorrect', 'off');
    source.setAttribute('aria-autocomplete', 'list');
    source.setAttribute('aria-haspopup', 'listbox');
    preview.tabIndex = 0;
    preview.setAttribute('aria-label', 'Page preview');
    choices.id = 'wk-suggestions-' + (++editorSerial);
    choices.setAttribute('role', 'listbox');
    choices.setAttribute('aria-label', 'Matching pages');
    choices.hidden = true;
    source.setAttribute('aria-controls', choices.id);
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Editor view');
    formats.setAttribute('role', 'group');
    formats.setAttribute('aria-label', 'Formatting');
    header.append(modes, formats);
    panes.append(source, preview, choices);
    footer.append(syntaxGuide(), count);
    editor.append(header, panes, footer);
    container.replaceChildren(editor);

    function renderPreview() {
        clearTimeout(timer);
        if (mode === 'Write') return;
        if (source.value.trim()) renderArticle(preview, source.value, pages);
        else preview.replaceChildren(el('p', 'wk-empty', 'Write something to see the preview.'));
        preview.dispatchEvent(new CustomEvent('wiki-preview', { bubbles: true }));
    }

    function switchMode(next) {
        mode = next;
        editor.dataset.view = next;
        closeSuggestions();
        for (const button of modes.children) {
            button.setAttribute('aria-pressed', String(button.textContent === next));
        }
        source.hidden = formats.hidden = next === 'Preview';
        preview.hidden = next === 'Write';
        renderPreview();
    }

    function updateCount() {
        const bytes = encoder.encode(source.value).byteLength;
        const words = source.value.match(/\S+/g)?.length || 0;
        const total = 48 * 1024;
        count.textContent = words.toLocaleString() + (words === 1 ? ' word' : ' words') + ' · ' +
            (bytes > total ? (bytes - total).toLocaleString() + ' bytes over limit'
                : (bytes / 1024).toFixed(1) + ' / 48 KiB');
        count.classList.toggle('wk-over', bytes > total);
        source.setAttribute('aria-invalid', String(bytes > total));
    }

    function closeSuggestions() {
        choices.hidden = true;
        suggestions = [];
        source.removeAttribute('aria-activedescendant');
    }

    function highlight(index) {
        selected = index;
        for (const [i, child] of [...choices.children].entries()) {
            child.setAttribute('aria-selected', String(i === index));
            if (i === index) source.setAttribute('aria-activedescendant', child.id);
        }
    }

    function suggest() {
        if (document.activeElement !== source || source.selectionStart !== source.selectionEnd) {
            closeSuggestions();
            return;
        }
        const end = source.selectionEnd;
        const match = /\[\[([^\[\]\n|]{0,140})$/.exec(source.value.slice(Math.max(0, end - 142), end));
        if (!match || dismissed === end) { closeSuggestions(); return; }
        const start = end - match[0].length;
        if (start > 0 && source.value[start - 1] === '\\') { closeSuggestions(); return; }
        const phrase = titleKey(match[1]);
        const next = pages.filter(p => !p.deleted && titleKey(p.title).includes(phrase))
            .sort((a, b) => Number(titleKey(b.title).startsWith(phrase)) - Number(titleKey(a.title).startsWith(phrase))
                || a.title.localeCompare(b.title))
            .slice(0, 5).map(p => p.title);
        if (!next.length) { closeSuggestions(); return; }
        if (start === matchStart && !choices.hidden && next.join('\n') === suggestions.join('\n')) return;
        matchStart = start;
        suggestions = next;
        choices.replaceChildren(...suggestions.map((title, i) => {
            const option = el('div', 'wk-choice', title);
            option.id = choices.id + '-' + i;
            option.setAttribute('role', 'option');
            option.dataset.index = i;
            return option;
        }));
        choices.hidden = false;
        highlight(0);
    }

    function changed() {
        dismissed = null;
        if (source.value === lastValue) return;
        lastValue = source.value;
        updateCount();
        clearTimeout(timer);
        if (mode !== 'Write') timer = setTimeout(renderPreview, 160);
        onChange(lastValue);
    }

    // Preserve the browser's native undo stack when the WebView supports
    // insertText. setRangeText also works in restricted WebViews.
    function replace(start, end, replacement, from = replacement.length, to = from) {
        if (mode === 'Preview') switchMode('Write');
        const scroll = source.scrollTop;
        source.focus({ preventScroll: true });
        source.setSelectionRange(start, end);
        // WebKit can remove a trailing newline on empty insertText. Confirm
        // the exact replacement before publishing the draft to the host.
        const expected = source.value.slice(0, start) + replacement + source.value.slice(end);
        formatting = true;
        try {
            if (replacement) document.execCommand('insertText', false, replacement);
            else source.setRangeText('', start, end);
        } catch {} finally {
            if (source.value !== expected) source.value = expected;
            formatting = false;
        }
        source.setSelectionRange(start + from, start + to);
        source.scrollTop = scroll;
        changed();
        suggest();
    }

    function insert(markdownText) {
        replace(source.selectionStart, source.selectionEnd, markdownText);
    }

    function complete(index) {
        if (choices.hidden || !suggestions[index]) return;
        const end = source.selectionEnd;
        const tail = source.value.slice(end);
        const close = tail.startsWith(']]') ? 2 : 0;
        const replacement = '[[' + suggestions[index] + (tail.startsWith('|') ? '' : ']]');
        closeSuggestions();
        replace(matchStart, end + close, replacement);
    }

    function format(action) {
        const { value, selectionStart: start, selectionEnd: end } = source;
        const selectedText = value.slice(start, end);
        const wrap = (open, sample, close = open) => {
            if (start >= open.length && value.slice(start - open.length, start) === open &&
                value.slice(end, end + close.length) === close) {
                return replace(start - open.length, end + close.length, selectedText, 0, selectedText.length);
            }
            const middle = selectedText || sample;
            replace(start, end, open + middle + close, open.length, open.length + middle.length);
        };
        const block = (content) => {
            const before = start && value[start - 1] !== '\n' ? '\n\n' : '';
            const after = end < value.length && value[end] !== '\n' ? '\n\n' : '';
            replace(start, end, before + content + after);
        };
        switch (action) {
            case 'bold': return wrap('**', 'bold text');
            case 'italic': return wrap('*', 'italic text');
            case 'strike': return wrap('~~', 'removed text');
            case 'wiki': return wrap('[[', '', ']]');
            case 'code': {
                if (!selectedText.includes('\n') && !selectedText.includes('`')) return wrap('`', 'code');
                const fence = '`'.repeat(Math.max(3, ...(selectedText.match(/`+/g) || []).map(v => v.length + 1)));
                return block(fence + '\n' + selectedText + '\n' + fence);
            }
            case 'link': {
                const url = externalURL(selectedText);
                if (url) return replace(start, end, '[label](' + url + ')', 1, 6);
                const label = selectedText || 'label';
                const result = '[' + label + '](https://)';
                return replace(start, end, result, label.length + 3, result.length - 1);
            }
            case 'table': return block('| Column A | Column B |\n| --- | --- |\n| Value | Value |\n| Value | Value |');
        }
        const left = selectionStartLine(value, start);
        const right = end > start && value[end - 1] === '\n' ? end - 1 : end;
        const lines = value.slice(left, right).split('\n');
        const prefixes = { heading: '## ', quote: '> ', task: '- [ ] ', ul: '- ', ol: '1. ' };
        const has = line => action === 'ol' ? /^\d+\. /.test(line) : line.startsWith(prefixes[action]);
        const remove = lines.every(has);
        const result = lines.map((line, i) =>
            remove ? (action === 'ol' ? line.replace(/^\d+\. /, '') : line.slice(prefixes[action].length))
                : (action === 'ol' ? (i + 1) + '. ' : prefixes[action]) + line
        ).join('\n');
        const from = selectedText ? Math.max(0, start - left + (remove ? -prefixes[action].length : prefixes[action].length)) : result.length;
        replace(left, right, result, from, result.length);
    }

    function keydown(event) {
        if (event.isComposing || event.altKey) return;
        if (event.metaKey || event.ctrlKey) {
            const key = (event.shiftKey ? 'Shift+' : '') + event.key.toUpperCase();
            const tool = tools.find(entry => entry[3] === key);
            if (tool) { event.preventDefault(); format(tool[0]); }
            return;
        }
        if (!choices.hidden && !event.shiftKey) {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                dismissed = source.selectionEnd;
                closeSuggestions();
                return;
            }
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault();
                highlight((selected + suggestions.length + (event.key === 'ArrowUp' ? -1 : 1)) % suggestions.length);
                return;
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                complete(selected);
                return;
            }
        }
        if (event.key !== 'Enter' || event.shiftKey || source.selectionStart !== source.selectionEnd) return;
        const end = source.selectionEnd;
        const start = selectionStartLine(source.value, end);
        const line = source.value.slice(start, end);
        const m = /^(\s*)([-+*] (?:\[[ xX]\] )?|(\d{1,8})[.)] |> )(.*)$/.exec(line);
        if (!m) return;
        event.preventDefault();
        if (!m[4].trim()) return replace(start, end, '');
        const prefix = m[3] ? Number(m[3]) + 1 + m[2].slice(m[3].length) : m[2].replace(/\[[xX]\]/, '[ ]');
        insert('\n' + m[1] + prefix);
    }

    for (const name of ['Write', 'Split', 'Preview']) {
        const button = control(name, 'wk-mode');
        listen(button, 'click', () => switchMode(name));
        modes.append(button);
    }
    for (const tool of tools) {
        const button = toolButton(tool);
        listen(button, 'mousedown', event => event.preventDefault());
        listen(button, 'click', () => format(tool[0]));
        formats.append(button);
    }
    listen(choices, 'mousedown', event => event.preventDefault());
    listen(choices, 'click', event => {
        const option = event.target.closest('[data-index]');
        if (option) complete(Number(option.dataset.index));
    });
    listen(source, 'input', event => { if (formatting) return; changed(); if (!event.isComposing) suggest(); });
    listen(source, 'compositionend', suggest);
    listen(source, 'keydown', keydown);
    listen(source, 'keyup', event => { if (!event.isComposing) suggest(); });
    listen(source, 'click', () => { dismissed = null; suggest(); });
    listen(source, 'blur', closeSuggestions);
    switchMode('Write');
    updateCount();
    return {
        focus() { if (mode === 'Preview') switchMode('Write'); source.focus(); },
        getValue() { return source.value; },
        insert,
        setPages(next) { pages = next; if (mode !== 'Write') renderPreview(); else suggest(); },
        destroy() { clearTimeout(timer); events.abort(); editor.remove(); }
    };
}

// Compare lines, skipping matching ends before computing the longest common
// subsequence. For unrelated large revisions cap memory and time, then show
// the entire replaced middle rather than attempting a quadratic comparison.
function changes(previous, current) {
    const a = previous === '' ? [] : previous.split('\n');
    const b = current === '' ? [] : current.split('\n');
    let i = 0, j = 0, endA = a.length, endB = b.length;
    const rows = [];
    function same() { rows.push({ before: i + 1, after: ++j, kind: 'same', text: a[i++] }); }
    function remove() { rows.push({ before: i + 1, kind: 'out', text: a[i++] }); }
    function add() { rows.push({ after: j + 1, kind: 'in', text: b[j++] }); }
    while (i < endA && j < endB && a[i] === b[j]) same();
    while (endA > i && endB > j && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    const firstA = i, firstB = j;
    const stride = endB - j + 1;
    const size = (endA - i + 1) * stride;
    if (size <= 1500000) {
        const match = new Uint16Array(size);
        const at = (x, y) => (x - firstA) * stride + y - firstB;
        for (let x = endA - 1; x >= i; x--) {
            for (let y = endB - 1; y >= j; y--) {
                const p = at(x, y);
                match[p] = a[x] === b[y] ? 1 + match[p + stride + 1] : Math.max(match[p + stride], match[p + 1]);
            }
        }
        while (i < endA && j < endB) {
            if (a[i] === b[j]) same();
            else if (match[at(i + 1, j)] >= match[at(i, j + 1)]) remove();
            else add();
        }
    }
    while (i < endA) remove();
    while (j < endB) add();
    while (i < a.length) same();
    return rows;
}

export function renderDiff(container, oldText, newText) {
    const box = el('div', 'wk-diff');
    if (oldText === newText) {
        box.append(el('p', 'wk-identical', 'The page text is identical in both revisions.'));
        container.replaceChildren(box);
        return;
    }
    const rows = changes(oldText, newText);
    const added = rows.filter(row => row.kind === 'in').length;
    const removed = rows.filter(row => row.kind === 'out').length;
    const summary = el('div', 'wk-diff-head');
    summary.append(
        el('span', 'wk-added', '+' + added + (added === 1 ? ' line' : ' lines')),
        el('span', 'wk-removed', '−' + removed + (removed === 1 ? ' line' : ' lines'))
    );
    box.append(summary);
    function line(row) {
        const node = el('div', 'wk-line wk-' + row.kind);
        const sign = row.kind === 'in' ? '+' : row.kind === 'out' ? '−' : ' ';
        const before = el('span', 'wk-ln', row.before ?? ''), after = el('span', 'wk-ln', row.after ?? '');
        before.title = 'Earlier revision';
        after.title = 'Later revision';
        node.append(before, after, el('span', 'wk-sign', sign), el('span', 'wk-line-text', row.text));
        return node;
    }
    function section(start, end, unchanged) {
        const section = document.createDocumentFragment();
        const expand = control('', 'wk-expand');
        let first = unchanged ? 0 : 300;
        function more() {
            const stop = Math.min(start + first, end);
            while (start < stop) expand.before(line(rows[start++]));
            first = 300;
            const n = end - start;
            if (!n) { expand.remove(); return; }
            const label = 'Show ' + Math.min(n, 300) + (unchanged ? ' unchanged' : ' more') + (n === 1 ? ' line' : ' lines');
            expand.textContent = label;
            expand.setAttribute('aria-label', label);
            expand.title = label;
        }
        section.append(expand);
        expand.addEventListener('click', more);
        more();
        box.append(section);
    }
    let start = 0;
    for (let i = 0; i < rows.length;) {
        if (rows[i].kind !== 'same') { i++; continue; }
        const run = i;
        while (i < rows.length && rows[i].kind === 'same') i++;
        if (i - run > 8) {
            section(start, run + 3, false);
            section(run + 3, i - 3, true);
            start = i - 3;
        }
    }
    section(start, rows.length, false);
    container.replaceChildren(box);
}
