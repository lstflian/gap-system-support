import * as vscode from 'vscode';
import { reportError } from '../shared/errors';
import { getErrorMessage } from '../shared/messages';
import { notifyError } from '../shared/notify';
import type { CommandActions } from './commandActions';

/** Every command implemented in commandActions; the record type keeps this list complete. */
const COMMANDS: Record<keyof CommandActions, true> = {
    'gap.generateCompletionData': true,
    'gap.resetCompletionData': true,
    'gap.searchHelp': true,
    'gap.searchHelpTerm': true,
    'gap.goToDefinition': true,
    'gap.openReference': true,
    'gap.openReadme': true,
    'gap.openDocPathSetting': true,
    'gap.openPkgPathSetting': true,
    'gap.rebuildHelpIndex': true,
    'gap.configureFlags': true,
    'gap.runFile': true,
};

/**
 * Register the GAP commands. Their implementations, and the help, terminal and completion
 * modules they use, load when a command first runs.
 */
export function registerGapCommands(
    context: vscode.ExtensionContext,
    ensureGapFeatures: () => Promise<boolean>,
): void {
    let actions: Promise<CommandActions> | undefined;
    const loadActions = (): Promise<CommandActions> =>
        actions ??= import('./commandActions').then(module => module.createCommandActions(context));

    for (const name of Object.keys(COMMANDS) as (keyof CommandActions)[]) {
        context.subscriptions.push(vscode.commands.registerCommand(name, async (...args: unknown[]) => {
            try {
                if (!await ensureGapFeatures()) return;
                const action = (await loadActions())[name] as (...actionArgs: unknown[]) => unknown;
                return await action(...args);
            } catch (error) {
                if (error instanceof vscode.CancellationError) return;
                reportError(error);
                await notifyError(getErrorMessage(error));
            }
        }));
    }
}