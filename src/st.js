// Single adapter for every SillyTavern touchpoint. If SillyTavern changes, this is the file to update.
import * as script from '../../../../../script.js';
import * as extensions from '../../../../extensions.js';
import * as openai from '../../../../openai.js';
import * as groupChats from '../../../../group-chats.js';
import * as worldInfo from '../../../../world-info.js';
import * as presetManager from '../../../../preset-manager.js';
import * as textgen from '../../../../textgen-settings.js';
import * as powerUser from '../../../../power-user.js';
import EventSourceStream from '../../../../sse-stream.js';
import * as reasoning from '../../../../reasoning.js';
import * as backgrounds from '../../../../backgrounds.js';

export { script, extensions, openai, groupChats, worldInfo, presetManager, textgen, powerUser, EventSourceStream, reasoning, backgrounds };

/** Exports Live Tab Sync cannot work without. */
const REQUIRED = {
    script: ['chat', 'characters', 'eventSource', 'event_types', 'getRequestHeaders', 'getCurrentChatId', 'addOneMessage',
        'updateMessageBlock', 'updateMessageElement', 'printMessages', 'clearChat', 'closeCurrentChat', 'reloadCurrentChat',
        'saveSettingsDebounced', 'getCharacters', 'getOneCharacter', 'printCharactersDebounced', 'stopGeneration',
        'deactivateSendButtons', 'showSwipeButtons', 'updateChatMetadata', 'scrollChatToBottom'],
    extensions: ['extension_settings'],
    openai: ['oai_settings', 'getStreamingReply'],
    groupChats: ['getGroups'],
    worldInfo: ['updateWorldInfoList', 'worldInfoCache'],
    presetManager: ['getPresetManager'],
};

/** @returns {string[]} missing export names */
export function checkFeatures() {
    const modules = { script, extensions, openai, groupChats, worldInfo, presetManager };
    const missing = [];
    for (const [mod, names] of Object.entries(REQUIRED)) {
        for (const name of names) {
            if (modules[mod]?.[name] === undefined) missing.push(`${mod}.${name}`);
        }
    }
    return missing;
}

// Live bindings (read through the namespace each time so we always see the current value).
export const st = {
    get chat() { return script.chat; },
    get chatMetadata() { return script.chat_metadata; },
    get characters() { return script.characters; },
    get thisChid() { return script.this_chid; },
    get name2() { return script.name2; },
    get mainApi() { return script.main_api; },
    get isSendPress() { return script.is_send_press; },
    get streamingProcessor() { return script.streamingProcessor; },
    get menuType() { return script.menu_type; },
    get eventSource() { return script.eventSource; },
    get eventTypes() { return script.event_types; },
    get selectedGroup() { return groupChats.selected_group; },
    get groups() { return groupChats.groups; },
    get isGroupGenerating() { return groupChats.is_group_generating; },
    get oai() { return openai.oai_settings; },
    get extensionSettings() { return extensions.extension_settings; },
    get worldNames() { return worldInfo.world_names; },
    get selectedWorldInfo() { return worldInfo.selected_world_info; },
};

export function headers() {
    return script.getRequestHeaders();
}
