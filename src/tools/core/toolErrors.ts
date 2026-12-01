/**
 * Tool error helpers. Kept apart from toolCore so that registering tools does not load the parser.
 */

/** An expected tool failure whose message is returned to the model as the result. */
export class ToolError extends Error {}

export { throwIfCancelled as throwIfToolCancelled } from '../../shared/cancellation';

/** Run fn, converting any error into a ToolError with the given message. */
export function toolTry<T>(fn: () => T, message: (err: unknown) => string): T {
    try {
        return fn();
    } catch (err) {
        throw new ToolError(message(err));
    }
}
