'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const treeSitter = require('web-tree-sitter');
const { ROOT, positionAt } = require('../support/documents');
const { vscodeMock, state, resetVscodeState } = require('../support/vscode-mock');
const { parser, ensureParser } = require('../support/parser');
const { Messages } = require('../../out/shared/messages');
const {
    collectErrorEntries,
    computeMissingStart,
    GAPDiagnosticsProvider,
} = require('../../out/editor/diagnostics/diagnosticsProvider');
const { checkSyntaxText, checkSyntaxDocument } = require('../../out/tools/core/toolCore');

function withNullParse(run) {
    const { parse, reset } = treeSitter.Parser.prototype;
    let resets = 0;
    treeSitter.Parser.prototype.parse = () => null;
    treeSitter.Parser.prototype.reset = function () {
        resets++;
        return reset.call(this);
    };
    try {
        run();
    } finally {
        treeSitter.Parser.prototype.parse = parse;
        treeSitter.Parser.prototype.reset = reset;
    }
    return resets;
}

function errorsOf(code) {
    const tree = parser.parseGapCode(code);
    try {
        if (!tree.rootNode.hasError) return [];
        return collectErrorEntries(tree.rootNode, code);
    } finally {
        tree.delete();
    }
}

const hasMissing = (entries, token) => entries.some(entry => entry.kind === 'missing' && entry.token === token);
const hasUnexpected = entries => entries.some(entry => entry.kind === 'unexpected');

before(async () => {
    await ensureParser();
});

after(() => {
    resetVscodeState();
    parser.disposeAll();
});

describe('parser compatibility, incremental edits, and recovery', () => {
    it('matches bundled WASM ABI and parses clean empty documents', () => {
        const abi = parser.getGapLanguage().abiVersion;
        assert.equal(abi, 15);
        assert(abi >= treeSitter.MIN_COMPATIBLE_VERSION && abi <= treeSitter.LANGUAGE_VERSION);
        const empty = parser.parseGapCode('');
        try {
            assert.deepEqual(
                [empty.rootNode.type, empty.rootNode.hasError, empty.rootNode.endIndex],
                ['source_file', false, 0],
            );
        } finally {
            empty.delete();
        }
    });

    it('preserves UTF-16 offsets, CRLF positions, and reset recovery on failed parses', () => {
        let text = 's := "中文😀";\r\nx := (1 + 2);\r\n';
        const uri = vscodeMock.Uri.file(path.join(ROOT, 'incremental.g'));
        const document = { uri, version: 1, getText: () => text };
        try {
            const original = parser.getDocumentTreeSnapshot(document);
            const offset = text.indexOf(')');
            const start = positionAt(text, offset);
            const end = positionAt(text, offset + 1);
            parser.onDocumentChanged(uri, [{ rangeOffset: offset, rangeLength: 1, range: { start, end }, text: '' }]);
            text = text.slice(0, offset) + text.slice(offset + 1);
            document.version++;

            const incremental = parser.getDocumentTreeSnapshot(document);
            assert.equal(incremental.change?.fromGeneration, original.generation);
            assert.deepEqual([incremental.change?.oldHasError, incremental.change?.newHasError], [false, true]);
            assert.deepEqual(
                [
                    incremental.change?.edits[0].startIndex,
                    incremental.change && {
                        line: incremental.change.edits[0].startPosition.row,
                        character: incremental.change.edits[0].startPosition.column,
                    },
                ],
                [offset, start],
            );

            const full = parser.parseGapCode(text);
            const errors = new treeSitter.Query(parser.getGapLanguage(), '(ERROR) @error (MISSING) @missing');
            try {
                assert.equal(incremental.tree.rootNode.toString(), full.rootNode.toString());
                const positions = tree => errors.captures(tree.rootNode).map(({ node }) => [node.type, node.startIndex, node.endIndex]);
                assert(positions(full).length > 0);
                assert.deepEqual(positions(incremental.tree), positions(full));
            } finally {
                errors.delete();
                full.delete();
            }

            const fullResets = withNullParse(() => {
                assert.throws(() => parser.parseGapCode('x := 1;'), { message: Messages.parser.parseFailed });
            });
            assert.equal(fullResets, 1);

            parser.onDocumentChanged(uri, [{ rangeOffset: offset, rangeLength: 0, range: { start, end: start }, text: ')' }]);
            text = text.slice(0, offset) + ')' + text.slice(offset);
            document.version++;
            const incrementalResets = withNullParse(() => {
                assert.throws(() => parser.getDocumentTreeSnapshot(document), { message: Messages.parser.parseFailed });
            });
            assert.equal(incrementalResets, 1);

            const retry = parser.getDocumentTreeSnapshot(document);
            assert.equal(retry.change, null);
            assert.deepEqual([retry.tree.rootNode.hasError, retry.tree.rootNode.endIndex], [false, text.length]);
        } finally {
            parser.onDocumentClosed(uri);
        }
    });
});

describe('syntax diagnostics and shared syntax tool core', () => {
    it('reuses shared editor document trees without transferring ownership', () => {
        const document = {
            uri: vscodeMock.Uri.file(path.join(ROOT, 'shared-buffer.g')),
            version: 1,
            getText: () => 'x := ;\n',
        };
        try {
            const sharedTree = parser.getDocumentTree(document);
            assert.deepEqual(checkSyntaxDocument(document), checkSyntaxText(document.getText()));
            assert.equal(parser.getDocumentTree(document), sharedTree);
            assert.equal(sharedTree.rootNode.hasError, true);
        } finally {
            parser.onDocumentClosed(document.uri);
        }
    });

    it('accepts valid GAP constructs and reports missing, unexpected, and nested errors', () => {
        const clean = [
            'x := 1;',
            'if x > 0 then\n  y := 2;\nfi;',
            'for i in [1 .. 10] do\n  Print(i);\nod;',
            'f := function(a)\n  return a + 1;\nend;',
            'while true do\n  break;\nod;',
            'repeat\n  x := 1;\nuntil x = 1;',
            '# just a comment\n',
            'x := (2^3)^4;',
            'x := 2^(3^4);',
            'x := [1, ~];',
            'x := rec(a := ~);',
            '\\od := 1;',
            'f := function(x)\n  while x > 0 do\n    if x = 1 then break; fi;\n    x := x - 1;\n    continue;\n  od;\n  return x;\nend;',
            's := "中文😀";\r\nx := [1,2];\r\n',
        ];
        for (const code of clean) {
            assert.deepEqual(errorsOf(code), []);
        }

        let entries = errorsOf('x := 1\n');
        assert.equal(hasMissing(entries, ';'), true);
        const semi = entries.find(entry => entry.kind === 'missing' && entry.token === ';');
        assert.deepEqual([semi.startIndex, semi.endIndex], [5, 6]);

        entries = errorsOf('y := (1 + 2;\n');
        assert.equal(hasMissing(entries, ')'), true);
        const paren = entries.find(entry => entry.kind === 'missing' && entry.token === ')');
        assert.deepEqual([paren.startIndex, paren.endIndex], [10, 11]);

        entries = errorsOf('if x then\n  y := 1;\n');
        assert.equal(entries.length, 1);
        assert(entries[0].snippet.startsWith('if x then'));

        entries = errorsOf('x := ;;; ; ~~ @# $ @@ 1\n');
        assert.equal(hasUnexpected(entries), true);
        assert.equal(hasMissing(entries, ';'), true);
        assert(entries.filter(entry => entry.kind === 'unexpected').length >= 2);

        entries = errorsOf('if x\n  y := 1;\nfi;\n');
        assert.deepEqual(entries.filter(e => e.kind === 'unexpected').map(e => [e.startIndex, e.endIndex]), [[0, 13], [7, 10]]);

        entries = errorsOf('[1]!![1];\n');
        assert.deepEqual(entries.filter(e => e.kind === 'unexpected').map(e => [e.startIndex, e.endIndex]), [[3, 4]]);

        const errorTree = parser.parseGapCode('if x then');
        try {
            entries = collectErrorEntries(errorTree.rootNode.firstNamedChild, 'if x then');
            assert.deepEqual(entries.filter(e => e.kind === 'unexpected').map(e => [e.startIndex, e.endIndex]), [[0, 9]]);
        } finally {
            errorTree.delete();
        }

        entries = errorsOf('f := function()\nlocal x\nx := ;\n');
        assert.deepEqual(entries.filter(e => e.kind === 'unexpected').map(e => [e.startIndex, e.endIndex]), [[0, 30], [24, 28]]);
        assert.equal(hasMissing(entries, ';'), false);

        for (const [code, token] of [
            ['if x > 0 then\ny := [1,2]\nelse\ny := rec(a:=1);\n;\n', ';'],
            ['if true then\n  x := ;\n  y := ;\n', 'identifier'],
            ['if x > 0 then\ny := [1,2;\nelse\ny := rec(a:=1);\n;\n', ']'],
        ]) {
            entries = errorsOf(code);
            assert.equal(hasUnexpected(entries), true);
            assert.equal(hasMissing(entries, token), true);
            const result = checkSyntaxText(code);
            assert.equal(result.syntaxValid, false);
            assert(result.diagnostics.some(d => d.message === `Missing "${token}"`));
        }

        assert.equal(computeMissingStart('x := 1   ', 9), 5);
        assert.equal(computeMissingStart('   x', 0), 0);
        assert.equal(computeMissingStart('    ', 4), 4);
        assert.equal(computeMissingStart('ab', 2), 1);
        assert.equal(hasUnexpected(errorsOf('local a, b;\n')), true);
    });

    it('handles deep error trees without recursion and publishes editor diagnostics', () => {
        resetVscodeState();
        const deepCases = [
            ['expression', 'if x\ny := (1+)' + '+x'.repeat(10000) + ';\nfi;\n'],
            ['list', 'if x\ny := ' + '['.repeat(10000) + '(1+)' + ']'.repeat(10000) + ';\nfi;\n'],
        ];
        const query = new treeSitter.Query(parser.getGapLanguage(), '(ERROR) @unexpected (MISSING) @missing');
        const provider = new GAPDiagnosticsProvider();
        try {
            for (const [name, code] of deepCases) {
                const tree = parser.parseGapCode(code);
                try {
                    const expected = query.captures(tree.rootNode).map(({ name: captureName, node }) => [
                        captureName,
                        captureName === 'missing' ? node.type : '',
                        captureName === 'missing' ? null : node.startIndex,
                        node.endIndex,
                    ]);
                    assert(expected.length > 1);
                    const entries = collectErrorEntries(tree.rootNode, code);
                    assert.deepEqual(
                        entries.map(e => JSON.stringify([e.kind, e.token, e.kind === 'missing' ? null : e.startIndex, e.endIndex])).sort(),
                        expected.map(e => JSON.stringify(e)).sort(),
                    );
                    const result = checkSyntaxText(code);
                    assert.deepEqual([result.syntaxValid, result.diagnostics.length], [false, expected.length]);
                } finally {
                    tree.delete();
                }

                const uri = vscodeMock.Uri.file(path.join(ROOT, `deep-${name}.g`));
                const document = {
                    uri,
                    languageId: 'gap',
                    version: 1,
                    getText: () => code,
                    positionAt: offset => {
                        const pos = positionAt(code, offset);
                        return new vscodeMock.Position(pos.line, pos.character);
                    },
                };
                try {
                    provider.checkNow(document);
                    assert.equal(state.diagnostics.get(uri.toString())?.length, 3);
                    assert.equal(state.diagnosticDeletes, 0);
                } finally {
                    parser.onDocumentClosed(uri);
                }
            }
        } finally {
            provider.dispose();
            query.delete();
        }
    });
});
