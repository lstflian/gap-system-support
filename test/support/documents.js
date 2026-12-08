'use strict';

const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');

function positionAt(text, offset) {
    const before = text.slice(0, offset);
    const lines = before.split('\n');
    return { line: lines.length - 1, character: lines.at(-1).length };
}

/** Return the 0-based { line, character } of the n-th occurrence of `needle`. */
function positionOf(text, needle, occurrence = 0) {
    let from = 0;
    for (let i = 0; i <= occurrence; i++) {
        const found = text.indexOf(needle, from);
        if (found < 0) throw new Error(`Needle not found: ${needle}`);
        if (i === occurrence) {
            const before = text.slice(0, found);
            const line = before.split(/\r?\n/).length - 1;
            const character = found - (before.lastIndexOf('\n') + 1);
            return { line, character };
        }
        from = found + 1;
    }
    throw new Error('Unreachable');
}

/** Build a lightweight TextDocument-compatible object over in-memory text. */
function makeDocument(fileName, text, { workspacePath = null, version = 1, isUntitled = false, isDirty = false, isClosed = false } = {}) {
    let currentText = text;
    let lines = currentText.split(/\r?\n/);
    const rawLineStarts = () => {
        const starts = [0];
        for (let i = 0; i < currentText.length; i++) {
            if (currentText[i] === '\n') starts.push(i + 1);
        }
        return starts;
    };
    const fsPath = isUntitled
        ? ''
        : (path.isAbsolute(fileName) ? fileName : path.join(workspacePath || os.tmpdir(), fileName));
    const uriString = isUntitled ? `untitled:${fileName}` : pathToFileURL(fsPath).href;
    const uri = {
        scheme: isUntitled ? 'untitled' : 'file',
        fsPath,
        toString: () => uriString,
    };
    return {
        uri,
        fileName: fsPath || fileName,
        version,
        isUntitled,
        isDirty,
        isClosed,
        languageId: 'gap',
        getText: () => currentText,
        setText(nextText, nextVersion = this.version + 1) {
            currentText = nextText;
            lines = currentText.split(/\r?\n/);
            this.version = nextVersion;
        },
        positionAt: offset => positionAt(currentText, offset),
        offsetAt(position) {
            const starts = rawLineStarts();
            const base = starts[position.line] ?? currentText.length;
            return base + position.character;
        },
        lineAt: line => lines[line] || '',
    };
}

module.exports = {
    ROOT,
    positionAt,
    positionOf,
    makeDocument,
};
