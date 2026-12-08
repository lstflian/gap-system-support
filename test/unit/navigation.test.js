'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { ROOT, positionOf, makeDocument } = require('../support/documents');
const { vscodeMock, state, setWorkspaceRoot, resetVscodeState } = require('../support/vscode-mock');
const { parser, ensureParser } = require('../support/parser');
const { GAPDefinitionProvider } = require('../../out/editor/definition/definitionProvider');
const { GAPReferenceProvider } = require('../../out/editor/references/referenceProvider');

const QUERY_PATH = path.join(ROOT, 'queries', 'completion.scm');
const ACTIVE_TOKEN = { isCancellationRequested: false };
const CANCELLED_TOKEN = { isCancellationRequested: true };

function defineAt(provider, doc, needle, occurrence = 0) {
    const result = provider.provideDefinition(doc, positionOf(doc.getText(), needle, occurrence), ACTIVE_TOKEN);
    return Array.isArray(result) ? result[0] : result;
}

const definitionStartLine = location => (location.range || location.targetRange).start.line;
const linesOf = locations => locations.map(location => location.range.start.line);
const fileAndLineOf = locations => locations.map(location => `${path.basename(location.uri.fsPath)}:${location.range.start.line}`);

async function referencesAt(provider, document, needle, occurrence = 0, includeDeclaration = true, token = ACTIVE_TOKEN) {
    return provider.provideReferences(
        document,
        positionOf(document.getText(), needle, occurrence),
        { includeDeclaration },
        token,
    );
}

before(async () => {
    await ensureParser();
});

after(() => {
    resetVscodeState();
    parser.disposeAll();
});

describe('definition navigation and Peek behavior', () => {
    it('resolves same-file definitions, self LocationLinks, Peek click targets, word ends, and untitled files', async () => {
        const provider = new GAPDefinitionProvider(QUERY_PATH);

        const basic = makeDocument('basic.g', 'myfn := function(x)\n  return x;\nend;\nmyfn(1);\ny := 3;\n');
        assert.notEqual(defineAt(provider, basic, 'myfn(1)'), undefined);
        assert.notEqual(defineAt(provider, basic, 'myfn :='), undefined);
        assert.notEqual(defineAt(provider, basic, 'y :='), undefined);
        assert.equal(defineAt(provider, basic, 'return'), undefined);

        const square = makeDocument('square.g', 'square := function(x)\n  return x * x;\nend;\nresult := square(4);\n');
        const squareLoc = defineAt(provider, square, 'square(4)');
        assert.equal(`${squareLoc.range.start.line}:${squareLoc.range.start.character}`, '0:0');
        assert.equal(squareLoc.range.end.character, 6);

        const nested = makeDocument('nested.g', 'outer := function()\n  inner := function()\n    return 1;\n  end;\n  return inner();\nend;\nouter();\n');
        const nestedLoc = defineAt(provider, nested, 'inner();');
        assert.equal(`${nestedLoc.range.start.line}:${nestedLoc.range.start.character}`, '1:2');

        assert.equal(defineAt(provider, makeDocument('sys.g', 'size := Size(4);\n'), 'Size(4)'), undefined);

        const selfDoc = makeDocument('self.g', '## self name\nownfn := function()\nend;\nownfn();\n');
        const selfLoc = defineAt(provider, selfDoc, 'ownfn :=');
        assert(selfLoc?.targetRange !== undefined && selfLoc.targetRange.start.line === 1);
        assert.equal(`${selfLoc.targetSelectionRange.start.character}:${selfLoc.targetSelectionRange.end.character}`, '5:5');
        assert.equal(defineAt(provider, selfDoc, 'ownfn();').targetRange, undefined);

        const zeroDoc = makeDocument('zero.g', 'IsCAPSubgroup := function(G, R)\n  return true;\nend;\nIsCAPSubgroup(G, R);\n');
        const midLoc = provider.provideDefinition(zeroDoc, { line: 0, character: 6 }, ACTIVE_TOKEN);
        assert(Array.isArray(midLoc) && midLoc[0].targetSelectionRange.start.character === 0 && midLoc[0].targetSelectionRange.end.character === 0);

        const referenceProvider = new GAPReferenceProvider(QUERY_PATH);
        const clickableProvider = new GAPDefinitionProvider(QUERY_PATH, referenceProvider);
        try {
            const clickableCode = 'target := function()\nend;\ntarget();\ntarget();\n';
            const clickableDoc = makeDocument('clickable.g', clickableCode);
            const clickTargets = await clickableProvider.provideDefinition(clickableDoc, positionOf(clickableCode, 'target :='), ACTIVE_TOKEN);
            assert.deepEqual(linesOf(clickTargets), [2, 3]);

            const unusedCode = 'unused := function()\nend;\n';
            const unusedDoc = makeDocument('unused.g', unusedCode);
            const unusedTarget = await clickableProvider.provideDefinition(unusedDoc, positionOf(unusedCode, 'unused :='), ACTIVE_TOKEN);
            assert.equal(unusedTarget.length, 1);
            assert.equal(unusedTarget[0].targetRange.start.line, 0);
        } finally {
            referenceProvider.dispose();
        }

        const wordEnd = makeDocument('wordend.g', 'f := function(x)\n  return x;\nend;\nf();\ny := 3;\n');
        assert.notEqual(provider.provideDefinition(wordEnd, { line: 0, character: 1 }, ACTIVE_TOKEN), undefined);

        const untitled = makeDocument('Untitled-1', 'afn := function()\nend;\nafn();\n', { isUntitled: true });
        assert.equal(defineAt(provider, untitled, 'afn(').uri, untitled.uri);
    });

    it('resolves GAP declaration/installation families, lexical scopes, records/components, Read chains, and workspace fallback', async () => {
        const provider = new GAPDefinitionProvider(QUERY_PATH);

        const declCode = [
            'DeclareGlobalFunction("declaredFn");',
            'InstallGlobalFunction(declaredFn, function(x) return x; end);',
            'DeclareOperation("Size", [IsObject]);',
            'InstallMethod(Size, [IsList], function(x) return Length(x); end);',
            'InstallMethod(Size, [IsGroup], function(x) return 1; end);',
            'BindGlobal("boundFn", function() end);',
            'declaredFn(1);',
            'Size([]);',
            'boundFn();',
        ].join('\n');
        const declDoc = makeDocument('declarations.g', declCode);
        const declared = provider.provideDefinition(declDoc, positionOf(declCode, 'declaredFn(1);'), ACTIVE_TOKEN);
        assert.equal(declared.length, 2);
        assert.equal(declared[0].range.start.line, 1);
        const methods = provider.provideDefinition(declDoc, positionOf(declCode, 'Size([]);'), ACTIVE_TOKEN);
        assert.deepEqual(methods.map(m => m.range.start.line), [3, 4, 2]);
        assert.equal(defineAt(provider, declDoc, 'boundFn();').range.start.line, 5);
        assert.equal(defineAt(provider, declDoc, 'declaredFn', 0).targetRange.start.line, 0);

        const familyCode = [
            'DeclareGlobalVariable("declaredVariable");',
            'DeclareGlobalName("declaredName");',
            'DeclareFilter("declaredFilter", 1);',
            'DeclareInfoClass("declaredInfo");',
            'DeclareSynonym("declaredAlias", declaredVariable);',
            'BindConstant("boundConstant", 1);',
            'BindThreadLocal(declaredVariable, 2);',
            'BindThreadLocalConstructor("threadLocalValue", function() return [true, 3]; end);',
            'InstallValue(declaredVariable, rec());',
            'InstallOtherMethod(declaredVariable, [IsObject], function(x) return x; end);',
            'InstallImmediateMethod(declaredFilter, [IsObject], function(x) return x; end);',
            'Operations := rec(Run := declaredVariable);',
            'InstallOtherMethod(Operations.Run, [IsObject], function(x) return x; end);',
            'declaredVariable;', 'Operations.Run(1);',
            'DeclareAutoreadableVariables("PackageName", "read.g", ["AutoName"]);',
        ].join('\n');
        const familyDoc = makeDocument('families.g', familyCode);
        for (const sym of ['declaredVariable', 'declaredName', 'declaredFilter', 'declaredInfo', 'declaredAlias', 'boundConstant', 'threadLocalValue']) {
            assert.notEqual(defineAt(provider, familyDoc, sym, 0), undefined);
        }
        const installedValue = provider.provideDefinition(familyDoc, positionOf(familyCode, 'declaredVariable', 3), ACTIVE_TOKEN);
        assert(installedValue.some(loc => definitionStartLine(loc) === 8));
        const dottedMethod = provider.provideDefinition(familyDoc, positionOf(familyCode, 'Run(1)'), ACTIVE_TOKEN);
        assert(dottedMethod.some(loc => loc.range.start.line === 12));
        assert.equal(defineAt(provider, familyDoc, 'PackageName', 0), undefined);

        const varCode = [
            'globalValue := 1;',
            'result := globalValue;',
            'worker := function(parameter)',
            '  local localValue;',
            '  localValue := parameter;',
            '  for item in [localValue] do result := item; od;',
            '  return localValue;',
            'end;',
            'recordValue := rec(field := globalValue);',
            'recordValue.field;',
            'A := rec(Print := 1);',
            'B := rec(Print := 2);',
            'A.Print;',
            'B.Print;',
            'internal := rec();',
            'internal!.cache := 1;',
            'value := internal!.cache;',
            'atomicFn := atomic function(readonly input, readwrite output, rest...)',
            '  output := input;',
            '  return [output, rest];',
            'end;',
        ].join('\n');
        const varDoc = makeDocument('variables.g', varCode);
        assert.equal(defineAt(provider, varDoc, 'globalValue;', 0).range.start.line, 0);
        assert.equal(defineAt(provider, varDoc, 'parameter;', 0).range.start.line, 2);
        assert.equal(defineAt(provider, varDoc, 'localValue;', 1).range.start.line, 4);
        assert.equal(defineAt(provider, varDoc, 'item;', 0).range.start.line, 5);
        assert.equal(defineAt(provider, varDoc, 'field;', 0).range.start.line, 8);
        assert.equal(defineAt(provider, varDoc, 'Print;', 0).range.start.line, 10);
        assert.equal(defineAt(provider, varDoc, 'Print;', 1).range.start.line, 11);
        assert.equal(defineAt(provider, varDoc, 'cache;', 0).range.start.line, 15);
        assert.equal(defineAt(provider, varDoc, 'input;', 0).range.start.line, 17);
        assert.equal(defineAt(provider, varDoc, 'rest];', 0).range.start.line, 17);

        const nestedRecordCode = [
            'MagneticEquivalence := rec(Matrix := rec(Block := function(x) return x; end));',
            'MagneticEquivalence.Matrix.Block(1);',
        ].join('\n');
        const nestedRecordDoc = makeDocument('nested-record.g', nestedRecordCode);
        const nestedRefProvider = new GAPReferenceProvider(QUERY_PATH);
        const nestedClickable = new GAPDefinitionProvider(QUERY_PATH, nestedRefProvider);
        try {
            assert.equal(definitionStartLine(defineAt(provider, nestedRecordDoc, 'Block :=')), 0);
            const targets = await nestedClickable.provideDefinition(nestedRecordDoc, positionOf(nestedRecordCode, 'Block :='), ACTIVE_TOKEN);
            assert.deepEqual(linesOf(targets), [1]);
        } finally {
            nestedRefProvider.dispose();
        }

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-def-workspace-'));
        try {
            setWorkspaceRoot(tmp);
            fs.writeFileSync(path.join(tmp, 'decl.gd'), 'DeclareGlobalFunction("crossFileFn");\nDeclareOperation("CrossSize", [IsObject]);\n');
            fs.writeFileSync(path.join(tmp, 'impl.gi'), [
                'InstallGlobalFunction(crossFileFn, function(x) return x; end);',
                'InstallMethod(CrossSize, [IsList], function(x) return Length(x); end);',
                'InstallMethod(CrossSize, [IsGroup], function(x) return 1; end);',
            ].join('\n'));
            fs.writeFileSync(path.join(tmp, 'internal.g'), 'MAGNETIC_INTERNAL.RepresentationByGenerators := function(g) return g; end;\n');

            const mainCode = 'Read("decl.gd");\nRead("impl.gi");\ncrossFileFn(1);\nCrossSize([]);\n';
            const mainDoc = makeDocument('main.g', mainCode, { workspacePath: tmp });
            const crossFn = provider.provideDefinition(mainDoc, positionOf(mainCode, 'crossFileFn(1);'), ACTIVE_TOKEN);
            assert.equal(crossFn.length, 2);
            assert.equal(crossFn[0].uri.fsPath, path.join(tmp, 'impl.gi'));
            assert.equal(provider.provideDefinition(mainDoc, positionOf(mainCode, 'CrossSize([]);'), ACTIVE_TOKEN).length, 3);
            assert.equal(defineAt(provider, makeDocument('missing.g', 'Read("nope.g");\nnope();\n', { workspacePath: tmp }), 'nope('), undefined);

            const apiDoc = makeDocument('api.g', 'f := function(g) return MAGNETIC_INTERNAL.RepresentationByGenerators(g); end;\n', { workspacePath: tmp });
            const fallbackDef = defineAt(provider, apiDoc, 'RepresentationByGenerators', 0);
            assert.equal(fallbackDef.uri.fsPath, path.join(tmp, 'internal.g'));
        } finally {
            resetVscodeState();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe('reference navigation and workspace symbol index', () => {
    it('finds same-file, shadowed, qualified, cross-file, declaration, and untitled references', async () => {
        const provider = new GAPReferenceProvider(QUERY_PATH);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-references-'));
        try {
            setWorkspaceRoot(tmp);
            const sameFile = makeDocument('same-file.g', 'myfn := function(x)\n  return x;\nend;\na := myfn(1);\nb := myfn(2);\n', { workspacePath: tmp });
            vscodeMock.workspace.textDocuments = [sameFile];
            state.findFilesCalls = 0;

            assert.deepEqual(linesOf(await referencesAt(provider, sameFile, 'myfn :=')), [3, 4]);
            assert.deepEqual(linesOf(await referencesAt(provider, sameFile, 'myfn(1)')), [0, 4]);
            assert.deepEqual(linesOf(await referencesAt(provider, sameFile, 'myfn(1)', 0, false)), [4]);
            assert.equal(state.findFilesCalls, 1);
            assert.deepEqual(linesOf(await referencesAt(provider, sameFile, 'myfn :=')), [3, 4]);
            assert.equal(state.findFilesCalls, 1, 'repeated request must reuse workspace discovery');

            resetVscodeState();
            const shadow = makeDocument('shadow.g', 'value := 1;\nworker := function(value)\n  return value;\nend;\nfirst := value;\nsecond := value;\n');
            vscodeMock.workspace.textDocuments = [shadow];
            assert.deepEqual(linesOf(await referencesAt(provider, shadow, 'value;', 1)), [0, 5]);
            assert.deepEqual(linesOf(await referencesAt(provider, shadow, 'value)', 0)), [2]);

            const localDoc = makeDocument('local.g', 'worker := function()\n  local item;\n  item := 1;\n  return item;\nend;\nitem := 2;\nitem;\n');
            vscodeMock.workspace.textDocuments = [localDoc];
            assert.deepEqual(linesOf(await referencesAt(provider, localDoc, 'item :=', 0)), [3]);

            const qualified = makeDocument('qualified.g', [
                'A := rec(Print := 1);', 'B := rec(Print := 2);', 'A.Print;', 'B.Print;',
                'internal := rec();', 'internal!.cache := 1;', 'copy := internal!.cache;',
            ].join('\n'));
            vscodeMock.workspace.textDocuments = [qualified];
            assert.deepEqual(linesOf(await referencesAt(provider, qualified, 'Print :=', 0)), [2]);
            assert.deepEqual(linesOf(await referencesAt(provider, qualified, 'Print;', 0)), [0]);
            assert.deepEqual(linesOf(await referencesAt(provider, qualified, 'Print;', 1)), [1]);
            assert.deepEqual(linesOf(await referencesAt(provider, qualified, 'cache;')), [5]);

            const internalText = 'MAGNETIC_INTERNAL.RepresentationByGenerators := function(x)\n  return x;\nend;\n';
            const apiText = 'result := MAGNETIC_INTERNAL.RepresentationByGenerators(1);\nother := MAGNETIC_INTERNAL.RepresentationByGenerators(2);\n';
            fs.writeFileSync(path.join(tmp, 'internal.g'), internalText);
            fs.writeFileSync(path.join(tmp, 'api.g'), apiText);
            const internalDoc = makeDocument('internal.g', internalText, { workspacePath: tmp });
            const apiDoc = makeDocument('api.g', apiText, { workspacePath: tmp });
            setWorkspaceRoot(tmp);
            vscodeMock.workspace.textDocuments = [internalDoc, apiDoc];
            provider.onWorkspaceFilesChanged();
            assert.deepEqual(fileAndLineOf(await referencesAt(provider, apiDoc, 'RepresentationByGenerators')), ['api.g:1', 'internal.g:0']);

            resetVscodeState();
            const declDoc = makeDocument('declaration.g', [
                'DeclareGlobalFunction("declaredFn");',
                'InstallGlobalFunction(declaredFn, function(x) return x; end);',
                '# declaredFn in a comment',
                'message := "declaredFn";',
                'declaredFn(1);',
            ].join('\n'));
            vscodeMock.workspace.textDocuments = [declDoc];
            assert.deepEqual(linesOf(await referencesAt(provider, declDoc, 'declaredFn(1)')), [0, 1]);
            assert.deepEqual(linesOf(await referencesAt(provider, declDoc, 'declaredFn(1)', 0, false)), []);

            const edgeDoc = makeDocument('edge.g', 'known := 1;\nknown;\nunknown;\n');
            vscodeMock.workspace.textDocuments = [edgeDoc];
            assert.equal((await referencesAt(provider, edgeDoc, 'known;', 0, true, CANCELLED_TOKEN)).length, 0);
            assert.equal((await referencesAt(provider, edgeDoc, 'unknown;')).length, 0);

            const untitled = makeDocument('Untitled-1', 'temp := 1;\ntemp;\n', { isUntitled: true });
            vscodeMock.workspace.textDocuments = [untitled];
            assert.deepEqual(linesOf(await referencesAt(provider, untitled, 'temp;', 0)), [0]);
        } finally {
            provider.dispose();
            resetVscodeState();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
