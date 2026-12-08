'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { Query } = require('web-tree-sitter');
const { ROOT, positionAt, makeDocument } = require('../support/documents');
const { parser, ensureParser } = require('../support/parser');
const { BindingAnalysis } = require('../../out/language/analysis/bindings');
const { GAPScopedCompletions } = require('../../out/language/analysis/scoped');
const { GAPReadCompletions } = require('../../out/language/analysis/readCompletions');
const { GAPDefinitionResolver } = require('../../out/language/analysis/definitionResolver');
const { collectSymbolDefinitions, collectSymbolOccurrences } = require('../../out/language/analysis/symbols');
const {
    GLOBAL_SCOPE,
    createScopeEntries,
    addScopeDefinition,
    findPrecedingDefinition,
} = require('../../out/language/analysis/scopes');
const { WORKSPACE_SYMBOL_CACHE_MAX_ENTRIES } = require('../../out/limits');

const COMPLETION_QUERY = path.join(ROOT, 'queries', 'completion.scm');

before(async () => {
    await ensureParser();
});

after(() => {
    parser.disposeAll();
});

describe('language binding facts, symbol occurrences, and Read chains', () => {
    it('shares one query snapshot across consumers, tracks roles/scopes, and invalidates cleanly', () => {
        const analysis = new BindingAnalysis(COMPLETION_QUERY);
        const completion = new GAPScopedCompletions(COMPLETION_QUERY, analysis);
        const resolver = new GAPDefinitionResolver(COMPLETION_QUERY, { openDocuments: () => [], workspaceRoot: () => null }, analysis);
        const readRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-read-facts-'));
        const originalMatches = Query.prototype.matches;
        let queries = 0;
        Query.prototype.matches = function (...args) {
            queries++;
            return originalMatches.apply(this, args);
        };

        try {
            const source = [
                'outer := 1;', 'f := function(p, rest...)', 'local x, inner;',
                'x := p;', 'outer := x;', 'for i in [1..3] do x := i; od;',
                'inner := function(q) local y; y := q; return y + x; end;',
                'return inner(x);', 'end;', 'r := rec(field := rec(nested := 1));',
                'r.field.nested := 2;', 'r!.value := 3;', 'Read("library.g");',
                's := "中文😀"; z := 1;', 'f(outer);',
            ].join('\r\n');
            const doc = makeDocument('facts.g', source, { workspacePath: readRoot });
            const tree = parser.getDocumentTree(doc);
            const facts = analysis.getDocument(doc, tree);
            const unprojected = structuredClone(facts);

            const cursor = positionAt(source, source.indexOf('return inner'));
            const items = completion.getItems(doc, cursor);
            assert(items.some(item => item.name === 'p' && item.kind === 'parameter'));
            assert(items.some(item => item.name === 'inner' && item.kind === 'function'));
            assert(!items.some(item => item.name === 'q' || item.name === 'y'));
            assert.equal(resolver.resolveDefinition(doc, cursor, 'x').symbolKind, 'variable');
            completion.getReadCalls(doc, positionAt(source, source.length));
            assert.equal(queries, 1, 'completion and navigation must share one completion query per cached snapshot');
            assert.equal(analysis.getDocument(doc, tree), facts);
            assert.deepEqual(facts, unprojected);

            const outerScope = source.indexOf('function(p');
            assert(facts.bindings.some(b => b.name === 'p' && b.role === 'parameter' && b.scope === outerScope));
            assert(facts.bindings.some(b => b.name === 'x' && b.role === 'local'));
            assert(facts.bindings.some(b => b.name === 'x' && b.role === 'assignment'));
            assert(facts.bindings.some(b => b.name === 'i' && b.role === 'loop'));
            assert(!facts.bindings.some(b => b.name === 'field' || b.name === 'nested'));
            assert(facts.bindings.some(b => b.name === 'outer' && b.role === 'assignment' && b.scope === outerScope));
            assert.equal(facts.bindings.find(b => b.name === 'f').headerText, 'function(p, rest...)');
            assert.deepEqual(facts.readCalls.map(call => call.path), ['library.g']);
            for (const binding of facts.bindings) {
                assert.equal(source.slice(binding.start, binding.end), binding.name);
                assert.deepEqual(binding.position, positionAt(source, binding.start));
                assert(!('mapping' in binding) && !('captureName' in binding));
            }

            const symbols = collectSymbolDefinitions(tree.rootNode);
            assert.deepEqual(symbols.members.map(m => m.name), ['r.field', 'r.field.nested', 'r.field.nested', 'r!.value']);
            assert(symbols.members.every(m => m.role === 'member' && m.scope === GLOBAL_SCOPE));
            const occurrences = collectSymbolOccurrences(tree.rootNode);
            assert(occurrences.has('r.field.nested'));
            assert(!occurrences.has('library.g'));
            const detached = structuredClone({ facts, symbols, occurrences });
            assert.deepEqual(detached.facts, facts);

            completion.dispose();
            resolver.dispose();
            assert.equal(analysis.getDocument(doc, tree), facts, 'consumers must not dispose an injected shared analysis');
            analysis.onDocumentClosed(doc.uri);
            const rebuilt = analysis.getDocument(doc, tree);
            assert.notEqual(rebuilt, facts);
            assert.equal(queries, 2);

            doc.setText(source.replace('local x, inner;', 'local changed, inner;'));
            const updated = analysis.getDocument(doc, parser.getDocumentTree(doc));
            assert(updated.bindings.some(b => b.name === 'changed' && b.role === 'local'));
            assert(!updated.bindings.some(b => b.name === 'x' && b.role === 'local'));
            assert.equal(queries, 3);

            parser.onDocumentClosed(doc.uri);
            const reparsed = analysis.getDocument(doc, parser.getDocumentTree(doc));
            assert.notEqual(reparsed, updated);
            assert.equal(queries, 4);
            assert.deepEqual(detached.facts, facts);

            const variants = makeDocument('variants.g', [
                'f := function(a,a) local x,x; return a; end;',
                'g := atomic function(readonly p, readwrite q, rest...) return p; end;',
                'h := {x,y} -> x + y;', 'k := x -> x;',
            ].join('\n'), { workspacePath: readRoot });
            const variantFacts = analysis.getDocument(variants, parser.getDocumentTree(variants));
            assert.equal(variantFacts.bindings.filter(b => b.name === 'a' && b.role === 'parameter').length, 2);
            assert.equal(variantFacts.bindings.filter(b => b.name === 'x' && b.role === 'local').length, 2);
            for (const name of ['p', 'q', 'rest']) {
                assert(variantFacts.bindings.some(b => b.name === name && b.role === 'parameter'));
            }
            assert.equal(variantFacts.scopes.length, 5);
            parser.onDocumentClosed(variants.uri);

            const broken = makeDocument('broken.g', 'bad := function(x) local y; y := ; return x; end;\ngood := 1;\n', { workspacePath: readRoot });
            const brokenTree = parser.getDocumentTree(broken);
            assert(brokenTree.rootNode.hasError);
            const brokenFacts = analysis.getDocument(broken, brokenTree);
            assert(brokenFacts.bindings.some(b => b.name === 'good'));
            assert(brokenFacts.bindings.some(b => b.name === 'y' && b.role === 'assignment'));
            parser.onDocumentClosed(broken.uri);

            const recovered = makeDocument('recovered.g', 'if function(a) local x; x := 1; end; fi;\ngood := 1;', { workspacePath: readRoot });
            const recoveredTree = parser.getDocumentTree(recovered);
            assert(recoveredTree.rootNode.hasError);
            const recoveredFacts = analysis.getDocument(recovered, recoveredTree);
            assert.deepEqual(recoveredFacts.bindings.map(b => b.name), ['good']);
            assert.equal(recoveredFacts.scopes.length, 1);
            parser.onDocumentClosed(recovered.uri);

            const api = makeDocument('api.g', [
                'DeclareGlobalFunction("Example");',
                'InstallGlobalFunction(Example, function() return 1; end);',
                'DeclareOperationKernel("Op", []);',
                'InstallMethodWithCache(Op, [], function() return 1; end);',
                'BindConstant("Constant", 1);',
                'DeclareNotASymbol("Ignored");',
            ].join('\n'), { workspacePath: readRoot });
            const apiTree = parser.getDocumentTree(api);
            const apiFacts = collectSymbolDefinitions(apiTree.rootNode);
            assert.deepEqual(apiFacts.declarations.map(v => [v.name, v.kind, v.role]), [
                ['Example', 'global-function', 'declaration'],
                ['Example', 'global-function', 'implementation'],
                ['Op', 'global', 'declaration'],
                ['Op', 'global', 'implementation'],
                ['Constant', 'global', 'implementation'],
            ]);
            const apiOccurrences = collectSymbolOccurrences(apiTree.rootNode);
            for (const name of ['Example', 'Op', 'Constant']) assert(apiOccurrences.has(name));
            assert(!apiOccurrences.has('Ignored'));

            fs.writeFileSync(path.join(readRoot, 'lib1.g'), '');
            fs.writeFileSync(path.join(readRoot, 'lib2.g'), '');
            const library = makeDocument('lib1.g', [
                'publicFn := function(x) local hidden; hidden := y -> y; return hidden(x); end;',
                'publicFn := function() return 2; end;',
                'other := z -> z;', 'notFn := 1;',
                'Read("lib2.g");',
            ].join('\n'), { workspacePath: readRoot });
            const nested = makeDocument('lib2.g', 'tail := function() return true; end;\nRead("lib1.g");', { workspacePath: readRoot });
            const readHost = { openDocuments: () => [library, nested], workspaceRoot: () => readRoot };
            const readCalls = [{ end: 0, path: 'lib1.g' }];
            const read = new GAPReadCompletions(COMPLETION_QUERY, readHost, analysis);
            try {
                const beforeQueries = queries;
                assert.deepEqual(read.getFunctionNames(doc, readCalls), ['publicFn', 'other', 'tail']);
                assert.equal(queries, beforeQueries + 2);
                assert.deepEqual(read.getFunctionNames(doc, readCalls), ['publicFn', 'other', 'tail']);
                assert.equal(queries, beforeQueries + 2);
                library.setText(library.getText().replace('other :=', 'updated :='));
                assert.deepEqual(read.getFunctionNames(doc, readCalls), ['publicFn', 'updated', 'tail']);
                assert.equal(queries, beforeQueries + 3);
            } finally {
                read.dispose();
            }

            const scopes = createScopeEntries([{ start: 5, end: 30 }, { start: 10, end: 20 }]);
            const globalDef = { start: 1, end: 2, role: 'assignment' };
            const localDef = { start: 11, end: 12, role: 'local' };
            addScopeDefinition(scopes[0], 'value', globalDef);
            addScopeDefinition(scopes[2], 'value', localDef);
            assert.equal(findPrecedingDefinition('value', 12, scopes), globalDef);
            assert.equal(findPrecedingDefinition('value', 13, scopes), localDef);
            assert.equal(findPrecedingDefinition('value', 20, scopes), globalDef);

            const ownCompletion = new GAPScopedCompletions(COMPLETION_QUERY);
            const ownResolver = new GAPDefinitionResolver(COMPLETION_QUERY, { openDocuments: () => [], workspaceRoot: () => null });
            const ownRead = new GAPReadCompletions(COMPLETION_QUERY, readHost);
            const originalDelete = Query.prototype.delete;
            let deletedQueries = 0;
            Query.prototype.delete = function () {
                deletedQueries++;
                return originalDelete.call(this);
            };
            try {
                ownCompletion.getItems(api, positionAt(api.getText(), api.getText().length));
                ownResolver.resolveDefinition(api, positionAt(api.getText(), api.getText().length), 'Example');
                ownRead.getFunctionNames(doc, readCalls);
                ownCompletion.dispose();
                ownResolver.dispose();
                ownRead.dispose();
                assert.equal(deletedQueries, 3);
                ownCompletion.dispose();
                ownResolver.dispose();
                ownRead.dispose();
                assert.equal(deletedQueries, 3);
            } finally {
                Query.prototype.delete = originalDelete;
            }
            parser.onDocumentClosed(api.uri);
            parser.onDocumentClosed(doc.uri);
        } finally {
            Query.prototype.matches = originalMatches;
            resolver.dispose();
            completion.dispose();
            analysis.dispose();
            fs.rmSync(readRoot, { recursive: true, force: true });
        }
    });
});

describe('workspace symbol definition cache', () => {
    it('isolates callers, respects local/Read precedence, invalidates closed buffers, and enforces LRU/TTL', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-definition-cache-'));
        const originalNow = Date.now;
        let now = originalNow();
        let resolver;
        try {
            Date.now = () => now;
            const aPath = path.join(root, 'a.g');
            const bPath = path.join(root, 'b.g');
            const aText = 'SharedCache();\nSharedCache := function() return 1; end;\n';
            const bText = 'SharedCache();\nSharedCache := function() return 2; end;\n';
            fs.writeFileSync(aPath, aText);
            fs.writeFileSync(bPath, bText);
            const a = makeDocument(aPath, aText);
            const b = makeDocument(bPath, bText);
            const untitled = makeDocument('cache-test', 'SharedCache();\n', { isUntitled: true });
            let documents = [a, b];
            let workspace = root;

            resolver = new GAPDefinitionResolver(COMPLETION_QUERY, {
                openDocuments: () => documents,
                workspaceRoot: () => workspace,
            });
            let scans = 0;
            const scan = resolver.scanWorkspaceSymbolDefinitions.bind(resolver);
            resolver.scanWorkspaceSymbolDefinitions = (...args) => { scans++; return scan(...args); };
            const lookup = doc => resolver.resolveDefinitions(doc, { line: 0, character: 2 }, 'SharedCache').map(r => r.filePath);

            for (const order of [[a, b], [b, a]]) {
                resolver.onWorkspaceFilesChanged();
                const beforeScans = scans;
                for (const doc of [...order, ...order]) {
                    assert.deepEqual(lookup(doc), doc === a ? [bPath] : [aPath]);
                }
                assert.equal(scans - beforeScans, 2);
            }
            assert.deepEqual(lookup(untitled), [aPath, bPath]);
            assert.deepEqual(lookup(a), [bPath]);

            const otherRoot = path.join(root, 'other');
            fs.mkdirSync(otherRoot);
            const otherFile = path.join(otherRoot, 'other.g');
            fs.writeFileSync(otherFile, 'SharedCache := function() return 3; end;\n');
            workspace = otherRoot;
            assert.deepEqual(lookup(untitled), [otherFile]);
            workspace = root;
            fs.rmSync(otherRoot, { recursive: true });
            resolver.onWorkspaceFilesChanged();

            const beforeLocal = scans;
            assert.equal(resolver.resolveDefinition(a, { line: 1, character: 2 }, 'SharedCache').filePath, aPath);
            const readDoc = makeDocument(path.join(root, 'read.g'), 'Read("b.g");\nSharedCache();\n');
            assert.equal(resolver.resolveDefinition(readDoc, { line: 1, character: 2 }, 'SharedCache').filePath, bPath);
            assert.equal(scans, beforeLocal);

            for (const [dirtyText, expectedBeforeClose] of [
                ['OtherName := 1;\n', false],
                ['SharedCache := function() return 99; end;\n', true],
            ]) {
                resolver.onWorkspaceFilesChanged();
                const dirty = makeDocument(bPath, dirtyText, { version: expectedBeforeClose ? 3 : 2 });
                documents = [a, dirty];
                const beforeClose = resolver.resolveWorkspaceDefinition(a, 'SharedCache');
                assert.equal(!!beforeClose, expectedBeforeClose);
                if (beforeClose) assert.equal(beforeClose.row, 0);
                documents = [a];
                resolver.onDocumentClosed(dirty.uri);
                const afterClose = resolver.resolveWorkspaceDefinition(a, 'SharedCache');
                assert.equal(afterClose.filePath, bPath);
                assert.equal(afterClose.row, 1);
            }

            resolver.onWorkspaceFilesChanged();
            documents = [a, b];
            const first = resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            const capacity = WORKSPACE_SYMBOL_CACHE_MAX_ENTRIES;
            for (let i = 0; i < capacity - 1; i++) resolver.resolveWorkspaceDefinition(a, `Missing${i}`);
            assert.equal(resolver.workspaceSymbolCache.size, capacity);
            const beforeHit = scans;
            resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            assert.equal(scans, beforeHit);
            resolver.resolveWorkspaceDefinition(a, 'Overflow');
            assert.equal(resolver.workspaceSymbolCache.size, capacity);
            const afterOverflow = scans;
            resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            assert.equal(scans, afterOverflow);
            resolver.resolveWorkspaceDefinition(a, 'Missing0');
            assert.equal(scans, afterOverflow + 1);
            assert.equal(resolver.workspaceSymbolCache.size, capacity);

            resolver.onWorkspaceFilesChanged();
            resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            now += 4999;
            const beforeExpiry = scans;
            resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            assert.equal(scans, beforeExpiry);
            resolver.resolveWorkspaceDefinition(a, 'StillFresh');
            now += 1;
            resolver.resolveWorkspaceDefinition(a, 'StillFresh');
            assert.equal(resolver.workspaceSymbolCache.size, 1);
            const refreshed = resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            assert.equal(scans, beforeExpiry + 2);
            assert.deepEqual(refreshed, first);
            assert.equal(resolver.workspaceSymbolCache.size, 2);

            resolver.onWorkspaceFilesChanged();
            assert.equal(resolver.workspaceSymbolCache.size, 0);
            resolver.resolveWorkspaceDefinition(a, 'SharedCache');
            resolver.dispose();
            assert.equal(resolver.workspaceSymbolCache.size, 0);
        } finally {
            Date.now = originalNow;
            resolver?.dispose();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
