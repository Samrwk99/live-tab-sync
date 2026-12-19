// Warns when the server plugin and this extension are not compatible versions.
// Versions are major.minor.patch: the first two numbers must match, the last one may differ
// (a fix to one part only bumps that part's last number).
// Sync keeps running (the protocol still matches); a protocol mismatch is handled separately and stops sync.
import { state, VERSION, log, toast } from './state.js';
import { updateStatus } from './ui.js';

let warnedFor = null;

/** "1.4.3" -> "1.4" (anything unparsable is compared whole). */
export function releaseLine(version) {
    const match = /^(\d+)\.(\d+)(?:\.|$)/.exec(String(version ?? '').trim());
    return match ? `${match[1]}.${match[2]}` : String(version ?? '').trim();
}

/** Compare the server plugin's version with ours: red toast once per page load per version, status line, console. */
export function checkPluginVersion(pluginVersion) {
    const plugin = String(pluginVersion ?? '').trim();
    if (!plugin || releaseLine(plugin) === releaseLine(VERSION)) {
        if (state.versionMismatch) {
            state.versionMismatch = null;
            updateStatus();
        }
        return;
    }
    state.versionMismatch = { plugin, extension: VERSION };
    updateStatus();
    if (warnedFor === plugin) return;
    warnedFor = plugin;
    const message = `The server plugin is ${plugin} but this extension is ${VERSION}. The first two numbers must match: update both, then restart SillyTavern and reload.`;
    log.warn(`Version mismatch: ${message}`);
    toast('error', message, 'Live Tab Sync: version mismatch', { timeOut: 15000, extendedTimeOut: 5000, tapToDismiss: true });
}
