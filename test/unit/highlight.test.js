'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { Parser, Query } = require('web-tree-sitter');
const { ROOT, positionAt } = require('../support/documents');
const { vscodeMock: vscode } = require('../support/vscode-mock');
const { parser, ensureParser } = require('../support/parser');
const { GAPSemanticTokensProvider } = require('../../out/editor/highlight/semanticTokensProvider');
const { SEMANTIC_CONTENT_LIMIT } = require('../../out/limits');

const queryPath = name => path.join(ROOT, 'queries', name);
const fixturePath = name => path.join(ROOT, 'test', 'fixtures', 'highlight', name);

describe('semantic highlighting snapshots and viewport incremental updates', () => {
    before(async () => {
        await ensureParser();
    });

    after(() => {
        parser.disposeAll();
    });

    it('matches expected capture names in mini.g and keywords.g without disk intermediates', () => {
        const provider = new GAPSemanticTokensProvider(queryPath('highlights.scm'), queryPath('locals.scm'));
        try {
            for (const base of ['mini', 'keywords']) {
                const code = fs.readFileSync(fixturePath(`${base}.g`), 'utf8');
                const spec = JSON.parse(fs.readFileSync(fixturePath(`${base}.json`), 'utf8'));
                const entries = provider.queryEntries(code);
                const actualByPos = new Map();
                for (const entry of entries) {
                    const key = `${entry.line + 1},${entry.col + 1}`;
                    if (!actualByPos.has(key)) actualByPos.set(key, entry.captureName);
                }

                const mismatches = [];
                for (const item of spec.assertions) {
                    const actual = actualByPos.get(`${item.line},${item.col}`) ?? '(missing)';
                    if (actual !== item.expected) {
                        mismatches.push(`${base}.g:${item.line}:${item.col} (${item.text}): expected ${item.expected}, got ${actual}`);
                    }
                }
                assert.deepEqual(mismatches, []);
            }
        } finally {
            provider.dispose();
        }
    });

    it('preserves viewport tokens across scrolling, incremental edits, cancellation, and size limits', async () => {
        const provider = new GAPSemanticTokensProvider(
            queryPath('highlights.scm'),
            queryPath('locals.scm'),
            queryPath('highlights.global.scm'),
            { globalIndexMode: 'enabled' },
        );
        const token = { isCancellationRequested: false };
        let text = fs.readFileSync(fixturePath('mini.g'), 'utf8');
        const document = { uri: vscode.Uri.file(path.join(ROOT, 'viewport.g')), version: 1, getText: () => text };
        const normalized = tokens => tokens.map(({ range, type, modifiers }) =>
            [range.start.line, range.start.character, range.end.character - range.start.character, type, modifiers]);

        const realMatches = Query.prototype.matches;
        let completionQueries = 0;
        Query.prototype.matches = function (...args) {
            if (this.captureNames.some(name => name.startsWith('completion.'))) completionQueries++;
            return realMatches.apply(this, args);
        };

        async function compareAllSlices() {
            const all = provider.queryEntries(text).filter(entry => entry.type !== null);
            for (let line = 0; line < text.split('\n').length; line += 7) {
                const range = new vscode.Range(line, 0, line + 7, 0);
                const expected = all
                    .filter(entry => entry.line >= line && entry.line < line + 7)
                    .map(entry => [entry.line, entry.col, entry.text.length, entry.type, entry.modifiers]);
                assert.deepEqual(normalized(await provider.provideDocumentRangeSemanticTokens(document, range, token)), expected);
            }
        }

        try {
            await compareAllSlices();

            const originalParse = Parser.prototype.parse;
            const originalMatches = Query.prototype.matches;
            let parses = 0;
            let fullQueries = 0;
            Parser.prototype.parse = function (...args) { parses++; return originalParse.apply(this, args); };
            Query.prototype.matches = function (node, options) {
                if (!options?.startPosition) fullQueries++;
                return originalMatches.call(this, node, options);
            };
            try {
                for (let line = 0; line < 25; line++) {
                    await provider.provideDocumentRangeSemanticTokens(document, new vscode.Range(line, 0, line + 5, 0), token);
                }
                assert.equal(parses, 0, 'scrolling must reuse the parsed document');
                assert.equal(fullQueries, 0, 'scrolling must reuse the global index');
            } finally {
                Parser.prototype.parse = originalParse;
                Query.prototype.matches = originalMatches;
            }

            for (const inserted of ['s := "中文😀";\r\n', 'broken := ;\n', '# comment\n']) {
                const start = positionAt(text, 0);
                parser.onDocumentChanged(document.uri, [{ rangeOffset: 0, rangeLength: 0, range: { start, end: start }, text: inserted }]);
                text = inserted + text;
                document.version++;
                await compareAllSlices();
            }

            text = Array.from({ length: 50 }, (_, index) =>
                `f${index} := function(p) local inner; inner := function(q) return p + q; end; return inner(p); end;`,
            ).join('\n');
            document.version++;
            await compareAllSlices();

            for (const [beforeText, afterText] of [
                ['function(q) return p + q; end', 'q -> p + q'],
                ['q -> p + q', 'atomic function(readonly q) return p + q; end'],
            ]) {
                const offset = text.indexOf(beforeText);
                assert(offset >= 0);
                const start = positionAt(text, offset);
                const end = positionAt(text, offset + beforeText.length);
                parser.onDocumentChanged(document.uri, [{
                    rangeOffset: offset,
                    rangeLength: beforeText.length,
                    range: { start, end },
                    text: afterText,
                }]);
                text = text.slice(0, offset) + afterText + text.slice(offset + beforeText.length);
                document.version++;

                const matches = Query.prototype.matches;
                let rootQueries = 0;
                let partialQueries = 0;
                Query.prototype.matches = function (node, options) {
                    if (!options?.startPosition) {
                        if (node.type === 'source_file') rootQueries++;
                        else partialQueries++;
                    }
                    return matches.call(this, node, options);
                };
                try {
                    await provider.provideDocumentRangeSemanticTokens(document, new vscode.Range(0, 0, 8, 0), token);
                    assert.equal(rootQueries, 0, 'a small valid edit must not fall back to a full global query');
                    assert(partialQueries > 0, 'changed scopes must use incremental top-level queries');
                } finally {
                    Query.prototype.matches = matches;
                }
                await compareAllSlices();
            }

            assert.equal(
                await provider.provideDocumentRangeSemanticTokens(document, new vscode.Range(0, 0, 2, 0), { isCancellationRequested: true }),
                null,
            );

            text = '#' + 'x'.repeat(SEMANTIC_CONTENT_LIMIT - 1);
            document.version++;
            assert.notEqual(await provider.provideDocumentRangeSemanticTokens(document, new vscode.Range(0, 0, 0, 10), token), null);
            text += 'x';
            document.version++;
            assert.equal(await provider.provideDocumentRangeSemanticTokens(document, new vscode.Range(0, 0, 0, 10), token), null);
            assert.equal(completionQueries, 0, 'highlighting must not trigger a separate binding-facts scan');
        } finally {
            Query.prototype.matches = realMatches;
            provider.onDocumentClosed(document.uri);
            parser.onDocumentClosed(document.uri);
            provider.dispose();
        }
    });
});
