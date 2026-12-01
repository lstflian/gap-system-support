import { Messages } from '../shared/messages';
import type { GapTool, ToolAnnotations, ToolEntry, ToolHost, ToolMetadata, ToolRegistry } from './contracts';
import type { RunFileTool } from './runFileTool';

export type { GapTool, ToolAnnotations, ToolEntry, ToolHost, ToolMetadata, ToolRegistry } from './contracts';

/** Tool identifiers; package.json contributes.languageModelTools defines their metadata. */
export const ToolNames = {
    searchHelp: 'gapSearchHelp',
    listBooks: 'gapListBooks',
    resolveLink: 'gapResolveLink',
    checkSyntax: 'gapCheckSyntax',
    runFile: 'gapRunFile',
} as const;

const READ_ONLY: ToolAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Load the tool's module on first use. Registering tools at activation must not load the parser,
 * the help index or the GAP runner; a synchronous require keeps prepare() synchronous.
 */
function lazyTool<I extends object, O extends object>(create: () => GapTool<I, O>): GapTool<I, O> {
    let tool: GapTool<I, O> | undefined;
    const instance = (): GapTool<I, O> => tool ??= create();
    return {
        prepare: input => instance().prepare(input),
        execute: (input, token) => instance().execute(input, token),
    };
}

/**
 * Build the tools from the extension manifest, the single source of their metadata.
 * Each tool uses one identifier for its name, reference name, display name and MCP name.
 */
export function createToolRegistry(manifest: unknown, host: ToolHost): ToolRegistry {
    if (!isRecord(manifest) || typeof manifest.version !== 'string'
        || !isRecord(manifest.contributes) || !Array.isArray(manifest.contributes.languageModelTools)) {
        throw new Error(Messages.tools.invalidManifest);
    }
    const metadata = new Map<string, ToolMetadata>();
    for (const value of manifest.contributes.languageModelTools) {
        if (!isRecord(value) || typeof value.name !== 'string' || value.displayName !== value.name
            || value.toolReferenceName !== value.name
            || typeof value.modelDescription !== 'string' || !isRecord(value.inputSchema)
            || value.inputSchema.type !== 'object' || metadata.has(value.name)) {
            throw new Error(Messages.tools.invalidManifest);
        }
        metadata.set(value.name, {
            name: value.name,
            displayName: value.name,
            modelDescription: value.modelDescription,
            inputSchema: { ...value.inputSchema, type: 'object' },
        });
    }
    function entry<I extends object, O extends object>(
        name: string,
        tool: GapTool<I, O>,
        annotations: ToolAnnotations = READ_ONLY,
    ): ToolEntry<I, O> {
        const definition = metadata.get(name);
        if (!definition) throw new Error(Messages.tools.invalidManifest);
        metadata.delete(name);
        return { metadata: definition, tool, annotations };
    }
    const search = entry(ToolNames.searchHelp, lazyTool(() => {
        const { SearchHelpTool } = require('./searchTool') as typeof import('./searchTool');
        return new SearchHelpTool(host);
    }));
    const books = entry(ToolNames.listBooks, lazyTool(() => {
        const { ListBooksTool } = require('./listBooksTool') as typeof import('./listBooksTool');
        return new ListBooksTool(host);
    }));
    const resolve = entry(ToolNames.resolveLink, lazyTool(() => {
        const { ResolveLinkTool } = require('./resolveLinkTool') as typeof import('./resolveLinkTool');
        return new ResolveLinkTool();
    }));
    const syntax = entry(ToolNames.checkSyntax, lazyTool(() => {
        const { CheckSyntaxTool } = require('./checkSyntaxTool') as typeof import('./checkSyntaxTool');
        return new CheckSyntaxTool(host);
    }));
    let runTool: RunFileTool | undefined;
    let closed = false;
    const run = entry(ToolNames.runFile, lazyTool(() => {
        const { RunFileTool } = require('./runFileTool') as typeof import('./runFileTool');
        const tool = new RunFileTool(host);
        // A tool first used after the registry closed rejects every run, like one created earlier.
        if (closed) tool.dispose();
        return runTool = tool;
    }), {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
    });
    if (metadata.size) throw new Error(Messages.tools.invalidManifest);
    return {
        version: manifest.version,
        forEach(visitor) {
            visitor(search);
            visitor(books);
            visitor(resolve);
            visitor(syntax);
            visitor(run);
        },
        dispose: () => {
            closed = true;
            runTool?.dispose();
        },
        close: async () => {
            closed = true;
            await runTool?.close();
        },
    };
}
