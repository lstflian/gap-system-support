'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');
const { ROOT } = require('../support/documents');
const { searchHelp } = require('../../out/help/searchEngine');
const { loadIndex } = require('../../out/help/indexData');
const {
    parseStyleValue,
    buildRenderStyleValue,
    buildChooserStyleValue,
    buildChooserShim,
} = require('../../out/help/webview/chooser');
const { buildNavScript } = require('../../out/help/webview/navScript');

function mkEntry(key, display, opts = {}) {
    return {
        filePath: 'doc/ref/chap1.html#X1',
        anchor: 'X1',
        display,
        key,
        book: 'Reference',
        chapter: 1,
        section: 1,
        type: 'F',
        isTextOnly: false,
        ...opts,
    };
}

function names(entries, topic, fromBegin = true) {
    return searchHelp(entries, topic, fromBegin).map(entry => entry.display);
}

const Node = { DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4 };

/** An element with just the DOM members help-nav.js uses to find anchors and code. */
function el(tag, attrs, ...children) {
    const node = {
        tagName: tag.toUpperCase(),
        attrs,
        children,
        parentElement: null,
        style: {},
        offsetHeight: 1,
        get textContent() {
            return children.map(child => (typeof child === 'string' ? child : child.textContent)).join('');
        },
        get nextElementSibling() {
            const siblings = node.parentElement?.children.filter(child => typeof child !== 'string') ?? [];
            return siblings[siblings.indexOf(node) + 1] ?? null;
        },
        matches: selector => selector.split(',').some(part => {
            const name = /^\[name="(.*)"\]$/.exec(part.trim());
            return name ? attrs.name === name[1] : node.tagName === part.trim().toUpperCase();
        }),
        closest: selector => (node.matches(selector) ? node : node.parentElement?.closest(selector) ?? null),
        compareDocumentPosition: other => (other.order > node.order
            ? Node.DOCUMENT_POSITION_FOLLOWING
            : Node.DOCUMENT_POSITION_PRECEDING),
    };
    for (const child of children) {
        if (typeof child !== 'string') child.parentElement = node;
    }
    return node;
}

/** Load a page with help-nav.js for an `anchor||key` entry and return what it scrolls to: anchor names or code text. */
function helpNavScrolls(placeholder, page) {
    const nodes = [];
    const scrolls = [];
    (function visit(node) {
        node.order = nodes.push(node);
        node.scrollIntoView = () => scrolls.push(node.attrs.name ?? node.textContent);
        for (const child of node.children) {
            if (typeof child !== 'string') visit(child);
        }
    })(el('body', {}, ...page));
    const listeners = {};
    const document = {
        addEventListener: (type, listener) => { listeners[type] = listener; },
        getElementById: id => nodes.find(node => node.attrs.id === id) ?? null,
        querySelector: selector => nodes.find(node => node.matches(selector)) ?? null,
        querySelectorAll: selector => nodes.filter(node => node.matches(selector)),
    };
    const [, script] = /^<script>([\s\S]*)<\/script>$/.exec(buildNavScript(placeholder, '', false));
    vm.runInNewContext(script, {
        acquireVsCodeApi: () => ({ postMessage() {} }),
        document,
        window: { addEventListener() {} },
        Node,
        CSS: { escape: value => value },
        setTimeout() {},
    });
    listeners.DOMContentLoaded();
    return scrolls;
}

describe('help search engine and index loader', () => {
    it('matches prefix, substring, case normalization, and spelling variants', () => {
        const basic = [
            mkEntry('semigroup', 'Semigroup'),
            mkEntry('semigroups', 'Semigroups'),
            mkEntry('group', 'Group'),
            mkEntry('monoid', 'Monoid'),
        ];
        assert.deepEqual(names(basic, 'semigroup'), ['Semigroup', 'Semigroups']);
        assert.deepEqual(names(basic, 'semi'), ['Semigroup', 'Semigroups']);
        assert.deepEqual(names(basic, 'WRONGTOPIC'), []);
        assert.deepEqual(names(basic, 'emig', false), ['Semigroup', 'Semigroups']);
        assert.deepEqual(names(basic, 'SEMIGROUP'), ['Semigroup', 'Semigroups']);

        const spell = [mkEntry('color', 'Color'), mkEntry('realize', 'Realize')];
        assert.deepEqual(names(spell, 'colour'), ['Color']);
        assert.deepEqual(names(spell, 'realise'), ['Realize']);
    });

    it('supports Has/Set attribute prefixes, intercepts special prefix terms, and deduplicates per book', () => {
        const hasSet = [mkEntry('isomorphism', 'Isomorphism'), mkEntry('setresidue', 'SetResidue')];
        assert.deepEqual(names(hasSet, 'hasisomorphism'), ['Isomorphism']);
        assert.deepEqual(names(hasSet, 'setisomorphism'), ['Isomorphism']);

        const special = [mkEntry('books', 'Books'), mkEntry('chapters', 'Chapters'), mkEntry('size', 'Size')];
        assert.deepEqual(names(special, 'books'), []);
        assert.deepEqual(names(special, 'chapters'), []);
        assert.deepEqual(names(special, '123'), []);
        assert.deepEqual(names(special, 'size'), ['Size']);

        const dup = [
            mkEntry('semigroup', 'Semigroup'),
            mkEntry('semigroup', 'Semigroup'),
            mkEntry('semigroup', 'Semigroup', { book: 'Another Book' }),
        ];
        assert.deepEqual(
            searchHelp(dup, 'semigroup', true).map(entry => `${entry.book}:${entry.display}`),
            ['Reference:Semigroup', 'Another Book:Semigroup'],
        );
    });

    it('parses default, gapdoc, and text-only index files cleanly', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-index-'));
        try {
            fs.writeFileSync(path.join(dir, 'export_gapdoc.txt'),
                '/pkg/gapdoc|/pkg/gapdoc/doc/chap1.html#X1|GAPDoc|gapdoc|GAPDoc (not loaded)|GAPDoc package\n');
            fs.writeFileSync(path.join(dir, 'export_default.txt'), [
                '/doc/ref|/doc/ref/chap30.html#Size|Size|size|Reference|30|4|F|Reference manual',
                '/doc/tut|/doc/tut/chap1.html|Semigroup|semigroup|Tutorial|1|1|S|Tutorial manual',
            ].join('\n'));
            fs.writeFileSync(path.join(dir, 'export_text.txt'),
                `/pkg/txt|TextEntry|textentry|TextBook (not loaded)|Header__NL__${'_'.repeat(20)}  body|2|3|F|Text manual\n`);

            const { entries, bookDescriptions } = loadIndex(dir);
            assert.equal(entries.length, 4);
            assert.equal(bookDescriptions.get('GAPDoc'), 'GAPDoc package');
            assert.equal(bookDescriptions.get('Reference'), 'Reference manual');
            assert.equal(bookDescriptions.get('TextBook'), 'Text manual');

            const sizeHit = searchHelp(entries, 'size', true);
            assert.equal(sizeHit.length, 1);
            assert.equal(sizeHit[0].anchor, 'Size');

            const textHit = searchHelp(entries, 'textentry', true);
            assert.equal(textHit.length, 1);
            assert.equal(textHit[0].isTextOnly, true);
            assert.equal(textHit[0].textContent, 'Header\n─── body');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('loads the bundled help index and completion function list without malformed entries', () => {
        const { entries, bookDescriptions } = loadIndex(path.join(ROOT, 'data', 'helpIndex'));
        assert(entries.length > 10000, 'bundled help index should contain >10,000 entries');
        assert(bookDescriptions.size > 0, 'bundled help index should record book descriptions');
        const sg = searchHelp(entries, 'semigroup', true);
        assert(sg.length > 0 && sg[0].filePath.length > 0);
        assert(searchHelp(entries, 'size', true).length > 0);

        const completionData = JSON.parse(
            fs.readFileSync(path.join(ROOT, 'data', 'completionData', 'functions-all.json'), 'utf8'),
        );
        assert(Array.isArray(completionData.names) && completionData.names.length > 1000);
        assert(completionData.names.every(name => typeof name === 'string' && name.length > 0));
        assert(completionData.names.includes('Size'));
    });
});

describe('help style chooser', () => {
    it('parses style strings and builds render/chooser values', () => {
        const parseCases = [
            ['dark,toggless', { appearance: 'dark', extras: ['toggless'], hasDefault: false }],
            ['toggless,times', { appearance: '', extras: ['toggless', 'times'], hasDefault: false }],
            ['default', { appearance: '', extras: [], hasDefault: true }],
            ['light', { appearance: 'light', extras: [], hasDefault: false }],
            ['', { appearance: '', extras: [], hasDefault: false }],
            ['dark,lefttoc,ragged,times,nocolorprompt', {
                appearance: 'dark',
                extras: ['lefttoc', 'ragged', 'times', 'nocolorprompt'],
                hasDefault: false,
            }],
        ];
        for (const [value, expected] of parseCases) {
            assert.deepEqual(parseStyleValue(value), expected);
        }

        assert.equal(buildRenderStyleValue('dark', 'toggless'), 'dark,toggless');
        assert.equal(buildRenderStyleValue('light', ''), 'light');
        assert.equal(buildChooserStyleValue('dark', 'toggless'), 'dark,toggless');
        assert.equal(buildChooserStyleValue('system', ''), '');
        assert.equal(buildChooserStyleValue('system', 'toggless'), 'toggless');
    });

    it('builds chooser shim and escapes script-closing sequences', () => {
        const shim = buildChooserShim('chap1.html', 'dark,toggless');
        assert(shim.includes('GAPDocStyle="') && shim.includes('dark,toggless'));
        assert(shim.includes('"chap1.html"'));
        assert(shim.includes('window.f ='));
        assert(shim.includes('window.resetf'));
        assert(shim.includes('addEventListener("reset"'));
        assert(!/STYLE_PLACEHOLDER|BACK_PLACEHOLDER/.test(shim));

        const escaped = buildChooserShim('a</script>b', 'x');
        assert(escaped.includes('<\\/script'));
    });
});

describe('help webview navigation script', () => {
    it('keeps the legacy code fallback inside the anchor section and applies it to missing anchors', () => {
        const page = [
            el('h2', {}, el('a', { name: 'SECT001' }, '1.1 First')),
            el('p', {}, 'See ', el('code', {}, 'Foo'), '.'),
            el('h2', {}, el('a', { name: 'SECT002' }, '1.2 Second')),
            el('p', {}),
            el('li', {}, el('code', {}, 'Foo( x )'), ' F'),
            el('h2', {}, el('a', { name: 'SECT003' }, '1.3 Third')),
            el('p', {}, 'Other text.'),
        ];
        assert.deepEqual(helpNavScrolls('SECT002||Foo', page), ['SECT002', 'Foo( x )']);
        assert.deepEqual(helpNavScrolls('SECT003||Foo', page), ['SECT003']);
        assert.deepEqual(helpNavScrolls('Missing||Foo', page), ['Foo']);
        assert.deepEqual(helpNavScrolls('Missing', page), []);
        assert.deepEqual(helpNavScrolls('||Foo', page), []);
    });
});
