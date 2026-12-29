const MODULE_NAME = 'st_file_explorer';

const DEFAULT_SETTINGS = Object.freeze({
    viewMode: 'list',      // 'list' | 'grid'
    sortBy: 'name',        // 'name' | 'date' | 'size'
    sortDir: 'asc',        // 'asc' | 'desc'
    showTopBarButton: false,
});

const PRESET_CATEGORIES = [
    { apiId: 'openai', label: 'Chat Completion', icon: 'fa-comments', ext: '.json' },
    { apiId: 'textgenerationwebui', label: 'Text Completion', icon: 'fa-sliders', ext: '.json' },
    { apiId: 'kobold', label: 'KoboldAI / Horde', icon: 'fa-microchip', ext: '.json' },
    { apiId: 'novel', label: 'NovelAI', icon: 'fa-feather-pointed', ext: '.json' },
    { apiId: 'instruct', label: 'Instruct Templates', icon: 'fa-terminal', ext: '.json' },
    { apiId: 'context', label: 'Context Templates', icon: 'fa-layer-group', ext: '.json' },
    { apiId: 'sysprompt', label: 'System Prompts', icon: 'fa-scroll', ext: '.json' },
    { apiId: 'reasoning', label: 'Reasoning Templates', icon: 'fa-brain', ext: '.json', optional: true },
];

// Explorer runtime state
const state = {
    isOpen: false,
    currentPath: '/',
    history: ['/'],
    historyIndex: 0,
    items: [],
    filteredItems: [],
    selectedIds: new Set(),
    lastSelectedIndex: -1,
    selectMode: false,
    searchQuery: '',
    clipboard: null, // { mode: 'copy' | 'cut', items: Array<object> }
    loading: false,
    settingsCache: null,
    worldListCache: null,
};

// -----------------------------------------------------------------------------
// Context & Helpers
// -----------------------------------------------------------------------------

function ctx() {
    return SillyTavern.getContext();
}

function getSettings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
        if (!Object.hasOwn(extensionSettings[MODULE_NAME], key)) {
            extensionSettings[MODULE_NAME][key] = val;
        }
    }
    return extensionSettings[MODULE_NAME];
}

function saveSettings() {
    ctx().saveSettingsDebounced?.();
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeFilename(name) {
    return String(name ?? '')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .replace(/^\.+|\.+$/g, '')
        .trim();
}

function stripExt(filename, ext) {
    if (!ext) return filename;
    return filename.toLowerCase().endsWith(ext.toLowerCase())
        ? filename.slice(0, -ext.length)
        : filename;
}

function formatBytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(1024)));
    const val = num / Math.pow(1024, i);
    return `${val >= 10 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

function parseFileSizeString(sizeStr) {
    if (typeof sizeStr === 'number') return sizeStr;
    if (!sizeStr || typeof sizeStr !== 'string') return 0;
    const m = sizeStr.trim().match(/^([\d.]+)\s*(b|kb|mb|gb)?$/i);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    const unit = (m[2] || 'b').toLowerCase();
    const mult = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 }[unit] || 1;
    return Math.round(val * mult);
}

function parseTimestamp(val) {
    if (!val) return 0;
    if (typeof val === 'number') return val;
    const t = Date.parse(val);
    if (!Number.isNaN(t)) return t;
    // Handle SillyTavern humanized dates like "2026-12-29 @14h 30m 12s 123ms"
    const m = String(val).match(/(\d{4})-(\d{2})-(\d{2})(?:.*?(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s)?/);
    if (m) {
        return new Date(
            Number(m[1]),
            Number(m[2]) - 1,
            Number(m[3]),
            Number(m[4] || 0),
            Number(m[5] || 0),
            Number(m[6] || 0),
        ).getTime();
    }
    return 0;
}

function formatDate(ts) {
    if (!ts) return '—';
    try {
        const d = new Date(ts);
        if (Number.isNaN(d.getTime())) return '—';
        return d.toLocaleDateString(undefined, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
        }) + ' ' + d.toLocaleTimeString(undefined, {
            hour: '2-digit',
            minute: '2-digit',
        });
    } catch {
        return '—';
    }
}

function isTouchLayout() {
    return window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 768 || ctx().isMobile?.();
}

async function apiPost(url, body = {}) {
    const response = await fetch(url, {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(text || `HTTP ${response.status} on ${url}`);
    }
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        return await response.json();
    }
    return await response.text();
}

function downloadFile(content, filename, mimeType = 'application/json') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function makeUniqueName(baseName, existingNamesLowerSet) {
    let candidate = `${baseName} (Copy)`;
    if (!existingNamesLowerSet.has(candidate.toLowerCase())) {
        return candidate;
    }
    let idx = 2;
    while (existingNamesLowerSet.has(`${baseName} (Copy ${idx})`.toLowerCase())) {
        idx++;
    }
    return `${baseName} (Copy ${idx})`;
}

async function askConfirm(title, htmlMessage) {
    const { Popup } = ctx();
    if (Popup?.show?.confirm) {
        return Boolean(await Popup.show.confirm(title, htmlMessage));
    }
    return window.confirm(`${title}\n\n${htmlMessage.replace(/<[^>]+>/g, '')}`);
}

async function askInput(title, htmlMessage, defaultValue = '') {
    const { Popup } = ctx();
    if (Popup?.show?.input) {
        return await Popup.show.input(title, htmlMessage, defaultValue);
    }
    return window.prompt(`${title}\n${htmlMessage.replace(/<[^>]+>/g, '')}`, defaultValue);
}

function showPopupHtml(title, htmlContent, options = {}) {
    const { Popup, POPUP_TYPE } = ctx();
    if (Popup && POPUP_TYPE) {
        const container = document.createElement('div');
        container.innerHTML = `<h3 style="margin-top:0">${escapeHtml(title)}</h3>${htmlContent}`;
        const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
            wide: true,
            allowVerticalScrolling: true,
            ...options,
        });
        return popup.show();
    }
    alert(title);
    return Promise.resolve();
}

// -----------------------------------------------------------------------------
// Backend Data Loaders (Chats, Presets, Worldbooks)
// -----------------------------------------------------------------------------

async function fetchSettingsBundle(force = false) {
    if (!state.settingsCache || force) {
        state.settingsCache = await apiPost('/api/settings/get', {});
    }
    return state.settingsCache;
}

async function fetchWorldList(force = false) {
    if (!state.worldListCache || force) {
        try {
            const list = await apiPost('/api/worldinfo/list', {});
            if (Array.isArray(list)) {
                state.worldListCache = list;
                return list;
            }
        } catch {
            // Fallback for older SillyTavern builds without /api/worldinfo/list
        }
        const bundle = await fetchSettingsBundle(force);
        const names = Array.isArray(bundle?.world_names) ? bundle.world_names : [];
        state.worldListCache = names.map(n => ({ file_id: n, name: n, extensions: {} }));
    }
    return state.worldListCache;
}

function getPresetsFromBundle(bundle, apiId) {
    const parseItem = (raw) => {
        if (typeof raw === 'string') {
            try { return JSON.parse(raw); } catch { return {}; }
        }
        return raw && typeof raw === 'object' ? raw : {};
    };

    const mapPaired = (namesArr, dataArr) => {
        const names = Array.isArray(namesArr) ? namesArr : [];
        const data = Array.isArray(dataArr) ? dataArr : [];
        return names.map((name, idx) => {
            const obj = parseItem(data[idx]);
            return { name, data: obj };
        });
    };

    switch (apiId) {
        case 'openai':
            return mapPaired(bundle.openai_setting_names, bundle.openai_settings);
        case 'textgenerationwebui':
            return mapPaired(bundle.textgenerationwebui_preset_names, bundle.textgenerationwebui_presets);
        case 'kobold':
            return mapPaired(bundle.koboldai_setting_names, bundle.koboldai_settings);
        case 'novel':
            return mapPaired(bundle.novelai_setting_names, bundle.novelai_settings);
        case 'instruct':
            return (Array.isArray(bundle.instruct) ? bundle.instruct : [])
                .map(p => ({ name: p?.name || 'Unnamed', data: parseItem(p) }));
        case 'context':
            return (Array.isArray(bundle.context) ? bundle.context : [])
                .map(p => ({ name: p?.name || 'Unnamed', data: parseItem(p) }));
        case 'sysprompt':
            return (Array.isArray(bundle.sysprompt) ? bundle.sysprompt : [])
                .map(p => ({ name: p?.name || 'Unnamed', data: parseItem(p) }));
        case 'reasoning': {
            const pm = ctx().getPresetManager?.('reasoning');
            if (!pm) return [];
            const { presets = [], preset_names = [] } = pm.getPresetList();
            if (Array.isArray(preset_names)) {
                return preset_names.map((name, idx) => ({ name, data: parseItem(presets[idx]) }));
            }
            return Object.entries(preset_names).map(([name, idx]) => ({ name, data: parseItem(presets[idx]) }));
        }
        default:
            return [];
    }
}

function getAvailablePresetCategories() {
    return PRESET_CATEGORIES.filter(cat => {
        if (!cat.optional) return true;
        return Boolean(ctx().getPresetManager?.(cat.apiId));
    });
}

// -----------------------------------------------------------------------------
// Virtual Filesystem Listing
// -----------------------------------------------------------------------------

async function listDirectory(path, { forceRefresh = false } = {}) {
    const context = ctx();

    // 1. Root '/'
    if (path === '/') {
        const charCount = context.characters?.length || 0;
        const groupCount = context.groups?.length || 0;
        return [
            {
                id: 'dir:/chats',
                kind: 'folder',
                folderType: 'root-chats',
                name: 'Chats',
                path: '/chats',
                icon: 'fa-comments',
                subtitle: `${charCount} characters, ${groupCount} groups`,
                sizeBytes: 0,
                mtime: 0,
            },
            {
                id: 'dir:/presets',
                kind: 'folder',
                folderType: 'root-presets',
                name: 'Presets',
                path: '/presets',
                icon: 'fa-sliders',
                subtitle: `${getAvailablePresetCategories().length} categories`,
                sizeBytes: 0,
                mtime: 0,
            },
            {
                id: 'dir:/worldbooks',
                kind: 'folder',
                folderType: 'worldbooks',
                name: 'Worldbooks',
                path: '/worldbooks',
                icon: 'fa-book-atlas',
                subtitle: 'Lorebooks & World Info',
                sizeBytes: 0,
                mtime: 0,
            },
        ];
    }

    // 2. '/chats' -> Group Chats folder + Character folders
    if (path === '/chats') {
        const chars = Array.isArray(context.characters) ? context.characters : [];
        const groups = Array.isArray(context.groups) ? context.groups : [];
        const nameCounts = new Map();
        for (const c of chars) {
            nameCounts.set(c.name, (nameCounts.get(c.name) || 0) + 1);
        }

        const items = [
            {
                id: 'dir:/chats/groups',
                kind: 'folder',
                folderType: 'groups-root',
                name: 'Group Chats',
                path: '/chats/groups',
                icon: 'fa-users',
                subtitle: `${groups.length} group${groups.length === 1 ? '' : 's'}`,
                sizeBytes: 0,
                mtime: 0,
                pinnedTop: true,
            },
        ];

        chars.forEach((char, chid) => {
            if (!char || !char.avatar) return;
            const isDup = (nameCounts.get(char.name) || 0) > 1;
            const avatarBase = char.avatar.replace(/\.png$/i, '');
            const isActiveChar = !context.groupId && String(context.characterId) === String(chid);
            items.push({
                id: `dir:/chats/char/${char.avatar}`,
                kind: 'folder',
                folderType: 'char-chats',
                name: char.name || avatarBase,
                displaySub: isDup ? `@${avatarBase}` : '',
                path: `/chats/char/${encodeURIComponent(char.avatar)}`,
                icon: 'fa-user',
                avatarUrl: `/characters/${encodeURIComponent(char.avatar)}`,
                subtitle: char.chat_size ? formatBytes(char.chat_size) : 'Character',
                sizeBytes: Number(char.chat_size || 0),
                mtime: parseTimestamp(char.date_last_chat || char.date_added),
                isActive: isActiveChar,
                meta: { chid, char },
            });
        });

        return items;
    }

    // 3. '/chats/groups' -> Group folders
    if (path === '/chats/groups') {
        let groups = context.groups;
        if (forceRefresh || !Array.isArray(groups)) {
            try {
                const fetched = await apiPost('/api/groups/all', {});
                if (Array.isArray(fetched)) groups = fetched;
            } catch {
                groups = context.groups || [];
            }
        }
        return (groups || []).map(group => ({
            id: `dir:/chats/group/${group.id}`,
            kind: 'folder',
            folderType: 'group-chats',
            name: group.name || `Group ${group.id}`,
            path: `/chats/group/${encodeURIComponent(group.id)}`,
            icon: 'fa-user-group',
            subtitle: `${Array.isArray(group.chats) ? group.chats.length : 0} chat(s)`,
            sizeBytes: Number(group.chat_size || 0),
            mtime: parseTimestamp(group.date_last_chat || group.date_added),
            isActive: String(context.groupId) === String(group.id),
            meta: { group },
        }));
    }

    // 4. '/chats/char/<avatar>' -> Character chat .jsonl files
    if (path.startsWith('/chats/char/')) {
        const avatar = decodeURIComponent(path.slice('/chats/char/'.length));
        const chid = (context.characters || []).findIndex(c => c?.avatar === avatar);
        const char = chid >= 0 ? context.characters[chid] : null;
        if (!char) throw new Error('Character not found.');

        const res = await apiPost('/api/characters/chats', { avatar_url: char.avatar });
        const list = Array.isArray(res) ? res : [];
        const activeChatBase = (!context.groupId && String(context.characterId) === String(chid))
            ? char.chat
            : null;

        return list.map(entry => {
            const fileName = entry.file_name || '';
            const baseName = stripExt(fileName, '.jsonl');
            const sizeBytes = parseFileSizeString(entry.file_size);
            const mtime = parseTimestamp(entry.last_mes);
            return {
                id: `chat:char:${char.avatar}:${fileName}`,
                kind: 'file',
                fileType: 'char-chat',
                name: fileName,
                baseName,
                ext: '.jsonl',
                icon: 'fa-message',
                subtitle: `${entry.chat_items ?? '?'} msgs · ${entry.file_size || formatBytes(sizeBytes)}`,
                previewText: entry.mes || '',
                sizeBytes,
                mtime,
                isActive: activeChatBase !== null && activeChatBase === baseName,
                meta: { chid, char, fileName, baseName, chatItems: entry.chat_items },
            };
        });
    }

    // 5. '/chats/group/<groupId>' -> Group chat .jsonl files
    if (path.startsWith('/chats/group/')) {
        const groupId = decodeURIComponent(path.slice('/chats/group/'.length));
        const group = (context.groups || []).find(g => String(g.id) === String(groupId));
        if (!group) throw new Error('Group not found.');

        let searchResults = [];
        try {
            const res = await apiPost('/api/chats/search', { group_id: group.id, query: '' });
            if (Array.isArray(res)) searchResults = res;
        } catch {
            searchResults = [];
        }

        const byId = new Map(searchResults.map(r => [stripExt(r.file_name, '.jsonl'), r]));
        const chatIds = Array.isArray(group.chats) ? group.chats : [];
        const activeGroupChatId = String(context.groupId) === String(group.id) ? group.chat_id : null;

        return chatIds.map(chatId => {
            const info = byId.get(chatId);
            const fileName = `${chatId}.jsonl`;
            const sizeBytes = info ? parseFileSizeString(info.file_size) : 0;
            const mtime = info ? parseTimestamp(info.last_mes) : 0;
            const msgCount = info?.message_count;
            return {
                id: `chat:group:${group.id}:${chatId}`,
                kind: 'file',
                fileType: 'group-chat',
                name: fileName,
                baseName: chatId,
                ext: '.jsonl',
                icon: 'fa-comments',
                subtitle: info
                    ? `${msgCount ?? '?'} msgs · ${info.file_size || formatBytes(sizeBytes)}`
                    : 'Group chat',
                previewText: info?.preview_message || '',
                sizeBytes,
                mtime,
                isActive: activeGroupChatId !== null && String(activeGroupChatId) === String(chatId),
                meta: { group, chatId, fileName, baseName: chatId, chatItems: msgCount },
            };
        });
    }

    // 6. '/presets' -> Preset Category folders
    if (path === '/presets') {
        const bundle = await fetchSettingsBundle(forceRefresh);
        return getAvailablePresetCategories().map(cat => {
            const count = getPresetsFromBundle(bundle, cat.apiId).length;
            return {
                id: `dir:/presets/${cat.apiId}`,
                kind: 'folder',
                folderType: 'preset-category',
                name: cat.label,
                path: `/presets/${cat.apiId}`,
                icon: cat.icon,
                subtitle: `${count} preset${count === 1 ? '' : 's'}`,
                sizeBytes: 0,
                mtime: 0,
                meta: { apiId: cat.apiId, label: cat.label },
            };
        });
    }

    // 7. '/presets/<apiId>' -> Preset .json files
    if (path.startsWith('/presets/')) {
        const apiId = path.slice('/presets/'.length);
        const cat = PRESET_CATEGORIES.find(c => c.apiId === apiId);
        if (!cat) throw new Error('Unknown preset category.');

        const bundle = await fetchSettingsBundle(forceRefresh);
        const list = getPresetsFromBundle(bundle, apiId);
        const pm = context.getPresetManager?.(apiId);
        const activeName = pm?.getSelectedPresetName?.() || null;

        return list.map(({ name, data }) => {
            const jsonText = JSON.stringify(data, null, 4);
            const sizeBytes = new Blob([jsonText]).size;
            return {
                id: `preset:${apiId}:${name}`,
                kind: 'file',
                fileType: 'preset',
                name: `${name}.json`,
                baseName: name,
                ext: '.json',
                icon: 'fa-file-code',
                subtitle: `${cat.label} · ${formatBytes(sizeBytes)}`,
                sizeBytes,
                mtime: 0,
                isActive: activeName !== null && activeName === name,
                meta: { apiId, categoryLabel: cat.label, presetName: name, data },
            };
        });
    }

    // 8. '/worldbooks' -> Worldbook .json files
    if (path === '/worldbooks') {
        const list = await fetchWorldList(forceRefresh);
        const activeCharWorld = context.characters?.[context.characterId]?.data?.extensions?.world;
        const globalWorlds = context.powerUserSettings?.world_info?.globalSelect || [];

        return list.map(entry => {
            const fileId = entry.file_id || entry.name;
            const displayTitle = entry.name && entry.name !== fileId ? ` (${entry.name})` : '';
            const isLinked = activeCharWorld === fileId || globalWorlds.includes(fileId);
            return {
                id: `worldbook:${fileId}`,
                kind: 'file',
                fileType: 'worldbook',
                name: `${fileId}.json`,
                baseName: fileId,
                ext: '.json',
                icon: 'fa-book',
                subtitle: `Lorebook${displayTitle}${isLinked ? ' · Active' : ''}`,
                sizeBytes: 0,
                mtime: 0,
                isActive: isLinked,
                meta: { fileId, entryName: entry.name || fileId },
            };
        });
    }

    throw new Error(`Invalid path: ${path}`);
}

// -----------------------------------------------------------------------------
// Breadcrumbs & Path Metadata
// -----------------------------------------------------------------------------

function getPathSegments(path) {
    const segs = [{ label: 'Home', path: '/', icon: 'fa-house' }];
    if (path === '/') return segs;

    if (path === '/chats') {
        segs.push({ label: 'Chats', path: '/chats' });
    } else if (path === '/chats/groups') {
        segs.push({ label: 'Chats', path: '/chats' });
        segs.push({ label: 'Group Chats', path: '/chats/groups' });
    } else if (path.startsWith('/chats/char/')) {
        const avatar = decodeURIComponent(path.slice('/chats/char/'.length));
        const char = (ctx().characters || []).find(c => c?.avatar === avatar);
        segs.push({ label: 'Chats', path: '/chats' });
        segs.push({ label: char?.name || avatar.replace(/\.png$/i, ''), path });
    } else if (path.startsWith('/chats/group/')) {
        const groupId = decodeURIComponent(path.slice('/chats/group/'.length));
        const group = (ctx().groups || []).find(g => String(g.id) === String(groupId));
        segs.push({ label: 'Chats', path: '/chats' });
        segs.push({ label: 'Group Chats', path: '/chats/groups' });
        segs.push({ label: group?.name || groupId, path });
    } else if (path === '/presets') {
        segs.push({ label: 'Presets', path: '/presets' });
    } else if (path.startsWith('/presets/')) {
        const apiId = path.slice('/presets/'.length);
        const cat = PRESET_CATEGORIES.find(c => c.apiId === apiId);
        segs.push({ label: 'Presets', path: '/presets' });
        segs.push({ label: cat?.label || apiId, path });
    } else if (path === '/worldbooks') {
        segs.push({ label: 'Worldbooks', path: '/worldbooks' });
    }
    return segs;
}

function getParentPath(path) {
    if (path === '/') return '/';
    if (path === '/chats' || path === '/presets' || path === '/worldbooks') return '/';
    if (path === '/chats/groups') return '/chats';
    if (path.startsWith('/chats/char/')) return '/chats';
    if (path.startsWith('/chats/group/')) return '/chats/groups';
    if (path.startsWith('/presets/')) return '/presets';
    return '/';
}

function canImportInPath(path) {
    return path.startsWith('/chats/char/')
        || path.startsWith('/chats/group/')
        || path.startsWith('/presets/')
        || path === '/worldbooks';
}

// -----------------------------------------------------------------------------
// Low-level File Read / Write / Sync Helpers
// -----------------------------------------------------------------------------

async function readChatMessages(item) {
    if (item.fileType === 'char-chat') {
        const data = await apiPost('/api/chats/get', {
            ch_name: item.meta.char.name,
            file_name: item.meta.baseName,
            avatar_url: item.meta.char.avatar,
        });
        return Array.isArray(data) ? data : [];
    }
    if (item.fileType === 'group-chat') {
        const data = await apiPost('/api/chats/group/get', {
            id: item.meta.chatId,
        });
        return Array.isArray(data) ? data : [];
    }
    return [];
}

function isCharChatHeader(obj) {
    return obj && typeof obj === 'object'
        && obj.mes === undefined
        && (obj.user_name !== undefined || obj.character_name !== undefined || obj.chat_metadata !== undefined);
}

async function ensureCharChatDir(avatarUrl) {
    // Calling /api/chats/get without file_name creates the character's chat folder if missing.
    await apiPost('/api/chats/get', { avatar_url: avatarUrl });
}

async function writeChatToCharacter(targetChar, targetBaseName, rawMessages, { isCopy = false } = {}) {
    const context = ctx();
    await ensureCharChatDir(targetChar.avatar);

    let messages = structuredClone(rawMessages);
    if (messages.length > 0 && isCharChatHeader(messages[0])) {
        messages[0].character_name = targetChar.name;
        if (isCopy) {
            messages[0].chat_metadata = messages[0].chat_metadata || {};
            messages[0].chat_metadata.integrity = context.uuidv4?.() || `${Date.now()}-${Math.random()}`;
        }
    } else {
        messages.unshift({
            user_name: context.name1 || 'User',
            character_name: targetChar.name,
            create_date: context.humanizedDateTime?.() || new Date().toISOString(),
            chat_metadata: {
                integrity: context.uuidv4?.() || `${Date.now()}-${Math.random()}`,
            },
        });
    }

    await apiPost('/api/chats/save', {
        ch_name: targetChar.name,
        file_name: targetBaseName,
        chat: messages,
        avatar_url: targetChar.avatar,
        force: true,
    });
}

async function writeChatToGroup(targetGroup, targetChatId, rawMessages) {
    let messages = structuredClone(rawMessages);
    if (messages.length > 0 && isCharChatHeader(messages[0])) {
        messages = messages.slice(1);
    }

    await apiPost('/api/chats/group/save', {
        id: targetChatId,
        chat: messages,
    });

    if (!Array.isArray(targetGroup.chats)) {
        targetGroup.chats = [];
    }
    if (!targetGroup.chats.includes(targetChatId)) {
        targetGroup.chats.push(targetChatId);
    }
    await apiPost('/api/groups/edit', targetGroup);
}

async function deleteChatItem(item, { skipConfirm = false } = {}) {
    const context = ctx();
    if (item.fileType === 'char-chat') {
        const { char, chid, fileName, baseName } = item.meta;
        await apiPost('/api/chats/delete', {
            chatfile: fileName,
            avatar_url: char.avatar,
        });

        // Sync if deleted chat was currently open
        if (!context.groupId && String(context.characterId) === String(chid) && char.chat === baseName) {
            const remaining = await apiPost('/api/characters/chats', { avatar_url: char.avatar }).catch(() => []);
            if (Array.isArray(remaining) && remaining.length > 0) {
                const nextBase = stripExt(remaining[0].file_name, '.jsonl');
                await context.openCharacterChat?.(nextBase);
            } else {
                await context.clearChat?.();
                char.chat = '';
            }
        }
    } else if (item.fileType === 'group-chat') {
        const { group, chatId } = item.meta;
        await apiPost('/api/chats/group/delete', { id: chatId });

        group.chats = (group.chats || []).filter(c => String(c) !== String(chatId));
        if (String(group.chat_id) === String(chatId)) {
            group.chat_id = group.chats[0] || '';
        }
        await apiPost('/api/groups/edit', group);

        if (String(context.groupId) === String(group.id) && !group.chats.includes(context.chatId)) {
            if (group.chat_id) {
                await context.openGroupChat?.(group.id, group.chat_id);
            } else {
                await context.clearChat?.();
            }
        }
    }
    void skipConfirm;
}

function syncPresetManagerAdd(apiId, name, presetData, { selectIt = false } = {}) {
    const pm = ctx().getPresetManager?.(apiId);
    if (!pm) return;

    const { presets, preset_names } = pm.getPresetList();
    const isKeyed = pm.isKeyedApi();
    const $select = $(pm.select);

    if (isKeyed) {
        const idx = Array.isArray(preset_names) ? preset_names.indexOf(name) : -1;
        if (idx >= 0) {
            presets[idx] = presetData;
        } else {
            presets.push(presetData);
            preset_names.push(name);
            $select.append($('<option></option>', { value: name, text: name }));
        }
        if (selectIt) {
            $select.val(name).trigger('change');
        }
    } else {
        if (Object.hasOwn(preset_names, name)) {
            const idx = preset_names[name];
            presets[idx] = presetData;
            if (selectIt) {
                $select.val(String(idx)).trigger('change');
            }
        } else {
            presets.push(presetData);
            const idx = presets.length - 1;
            preset_names[name] = idx;
            $select.append($('<option></option>', { value: String(idx), text: name }));
            if (selectIt) {
                $select.val(String(idx)).trigger('change');
            }
        }
    }
}

async function savePresetFile(apiId, name, data, { selectIt = false } = {}) {
    const payload = structuredClone(data);
    if (['instruct', 'context', 'sysprompt', 'reasoning'].includes(apiId)) {
        payload.name = name;
    }
    await apiPost('/api/presets/save', {
        preset: payload,
        name,
        apiId,
    });
    syncPresetManagerAdd(apiId, name, payload, { selectIt });
    state.settingsCache = null;
}

async function deletePresetFile(apiId, name) {
    const pm = ctx().getPresetManager?.(apiId);
    if (pm) {
        const ok = await pm.deletePreset(name);
        if (!ok) throw new Error(`Failed to delete preset "${name}"`);
        ctx().saveSettingsDebounced?.();
    } else {
        await apiPost('/api/presets/delete', { name, apiId });
    }
    state.settingsCache = null;
}

async function saveWorldbookFile(name, data) {
    const context = ctx();
    if (typeof context.saveWorldInfo === 'function') {
        await context.saveWorldInfo(name, data, true);
    } else {
        await apiPost('/api/worldinfo/edit', { name, data });
    }
    await context.updateWorldInfoList?.();
    state.worldListCache = null;
}

async function deleteWorldbookFile(name) {
    const context = ctx();
    await apiPost('/api/worldinfo/delete', { name });
    await context.updateWorldInfoList?.();
    if ($('#world_editor_select').find(':selected').text() === name) {
        $('#world_editor_select').val('').trigger('change');
    }
    state.worldListCache = null;
}

// -----------------------------------------------------------------------------
// File Explorer Actions (Open, Preview, Copy, Cut, Paste, Move, Rename, Delete)
// -----------------------------------------------------------------------------

async function openItem(item) {
    if (item.kind === 'folder') {
        await navigateTo(item.path);
        return;
    }

    const context = ctx();

    if (item.fileType === 'char-chat') {
        const { chid, baseName } = item.meta;
        closeExplorer();
        if (context.groupId || String(context.characterId) !== String(chid)) {
            await context.selectCharacterById(chid);
        }
        if (context.characters?.[chid]?.chat !== baseName) {
            await context.openCharacterChat(baseName);
        }
        toastr.success(`Opened chat "${baseName}"`);
        return;
    }

    if (item.fileType === 'group-chat') {
        const { group, chatId } = item.meta;
        closeExplorer();
        if (String(context.groupId) !== String(group.id)) {
            group.chat_id = chatId;
            await apiPost('/api/groups/edit', group);
            const $groupEl = $(`.group_select[data-id="${CSS.escape(String(group.id))}"]`);
            if ($groupEl.length) {
                $groupEl.trigger('click');
            } else {
                await context.openGroupChat?.(group.id, chatId);
            }
        } else {
            await context.openGroupChat?.(group.id, chatId);
        }
        toastr.success(`Opened group chat "${chatId}"`);
        return;
    }

    if (item.fileType === 'preset') {
        const { apiId, presetName, categoryLabel } = item.meta;
        const pm = context.getPresetManager?.(apiId);
        if (!pm) {
            toastr.warning(`No active PresetManager for ${categoryLabel}`);
            return;
        }
        const val = pm.findPreset(presetName);
        if (val === undefined) {
            toastr.warning(`Preset "${presetName}" is not loaded in dropdown yet. Refreshing...`);
            return;
        }
        pm.selectPreset(val);
        toastr.success(`Activated ${categoryLabel} preset "${presetName}"`);
        renderView();
        return;
    }

    if (item.fileType === 'worldbook') {
        const { fileId } = item.meta;
        closeExplorer();
        if (!$('#WorldInfo').is(':visible')) {
            $('#WIDrawerIcon').trigger('click');
        }
        const $opt = $('#world_editor_select option').filter((_, el) => el.textContent === fileId);
        if ($opt.length) {
            $('#world_editor_select').val($opt.val()).trigger('change');
        } else if (typeof context.reloadWorldInfoEditor === 'function') {
            context.reloadWorldInfoEditor(fileId, true);
        }
        toastr.success(`Opened Worldbook "${fileId}"`);
    }
}

async function previewItem(item) {
    if (item.kind === 'folder') {
        await navigateTo(item.path);
        return;
    }

    if (item.fileType === 'char-chat' || item.fileType === 'group-chat') {
        const messages = await readChatMessages(item);
        const displayMessages = messages.filter(m => m && typeof m.mes === 'string');
        const header = (messages[0] && isCharChatHeader(messages[0])) ? messages[0] : null;
        const recent = displayMessages.slice(-80);

        const messagesHtml = recent.length
            ? recent.map(m => {
                const roleClass = m.is_user ? 'stfe-msg-user' : (m.is_system ? 'stfe-msg-sys' : 'stfe-msg-char');
                const sender = escapeHtml(m.name || (m.is_user ? 'User' : 'Character'));
                const body = escapeHtml(m.mes);
                return `<div class="stfe-preview-msg ${roleClass}">
                    <div class="stfe-preview-msg-head"><strong>${sender}</strong><span>${escapeHtml(m.send_date || '')}</span></div>
                    <div class="stfe-preview-msg-body">${body}</div>
                </div>`;
            }).join('')
            : '<div class="stfe-empty-note">This chat has no messages.</div>';

        const html = `
            <div class="stfe-preview-meta">
                <span><b>File:</b> ${escapeHtml(item.name)}</span>
                <span><b>Messages:</b> ${displayMessages.length}${displayMessages.length > 80 ? ' (showing last 80)' : ''}</span>
                ${header?.create_date ? `<span><b>Created:</b> ${escapeHtml(header.create_date)}</span>` : ''}
            </div>
            <div class="stfe-preview-scroll">${messagesHtml}</div>
        `;

        const { Popup, POPUP_TYPE, POPUP_RESULT } = ctx();
        const container = document.createElement('div');
        container.innerHTML = `<h3 style="margin-top:0">${escapeHtml(item.baseName)}</h3>${html}`;
        const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: 'Close',
            customButtons: [{
                text: 'Open in SillyTavern',
                icon: 'fa-arrow-up-right-from-square',
                result: POPUP_RESULT.CUSTOM1,
            }],
        });
        const res = await popup.show();
        if (res === POPUP_RESULT.CUSTOM1) {
            await openItem(item);
        }
        return;
    }

    if (item.fileType === 'preset') {
        const jsonPretty = JSON.stringify(item.meta.data, null, 4);
        const { Popup, POPUP_TYPE, POPUP_RESULT } = ctx();
        const container = document.createElement('div');
        container.innerHTML = `
            <h3 style="margin-top:0">${escapeHtml(item.meta.presetName)} <small style="opacity:.7">(${escapeHtml(item.meta.categoryLabel)})</small></h3>
            <p style="margin:4px 0 8px;opacity:.8;font-size:.9em;">You can inspect or edit the raw JSON below.</p>
            <textarea id="stfe-json-editor" class="text_pole stfe-json-textarea" spellcheck="false"></textarea>
        `;
        const textarea = container.querySelector('#stfe-json-editor');
        textarea.value = jsonPretty;

        const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: 'Save Changes',
            cancelButton: 'Close',
            customButtons: [{
                text: 'Activate Preset',
                icon: 'fa-check',
                result: POPUP_RESULT.CUSTOM1,
            }],
        });
        const res = await popup.show();
        if (res === POPUP_RESULT.AFFIRMATIVE) {
            try {
                const parsed = JSON.parse(textarea.value);
                await savePresetFile(item.meta.apiId, item.meta.presetName, parsed);
                toastr.success(`Saved "${item.meta.presetName}"`);
                await refreshCurrentDir();
            } catch (err) {
                toastr.error(`Invalid JSON: ${err.message}`);
            }
        } else if (res === POPUP_RESULT.CUSTOM1) {
            await openItem(item);
        }
        return;
    }

    if (item.fileType === 'worldbook') {
        const { fileId } = item.meta;
        const data = typeof ctx().loadWorldInfo === 'function'
            ? await ctx().loadWorldInfo(fileId)
            : await apiPost('/api/worldinfo/get', { name: fileId });

        const entriesObj = data?.entries || {};
        const entries = Object.values(entriesObj);
        const listHtml = entries.length
            ? entries.slice(0, 120).map(e => {
                const keys = Array.isArray(e.key) ? e.key.join(', ') : '';
                const badges = [
                    e.disable ? '<span class="stfe-badge muted">Disabled</span>' : '',
                    e.constant ? '<span class="stfe-badge accent">Constant</span>' : '',
                ].filter(Boolean).join(' ');
                return `<div class="stfe-preview-msg">
                    <div class="stfe-preview-msg-head">
                        <strong>${escapeHtml(e.comment || keys || `Entry #${e.uid}`)}</strong>
                        <span>${badges}</span>
                    </div>
                    ${keys ? `<div class="stfe-wi-keys">Keys: ${escapeHtml(keys)}</div>` : ''}
                    <div class="stfe-preview-msg-body">${escapeHtml(e.content || '')}</div>
                </div>`;
            }).join('')
            : '<div class="stfe-empty-note">No entries in this Worldbook.</div>';

        const { Popup, POPUP_TYPE, POPUP_RESULT } = ctx();
        const container = document.createElement('div');
        container.innerHTML = `
            <h3 style="margin-top:0">${escapeHtml(fileId)}</h3>
            <div class="stfe-preview-meta">
                <span><b>Entries:</b> ${entries.length}${entries.length > 120 ? ' (showing first 120)' : ''}</span>
            </div>
            <div class="stfe-preview-scroll">${listHtml}</div>
        `;
        const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: 'Close',
            customButtons: [{
                text: 'Open in World Info Editor',
                icon: 'fa-book-open',
                result: POPUP_RESULT.CUSTOM1,
            }],
        });
        const res = await popup.show();
        if (res === POPUP_RESULT.CUSTOM1) {
            await openItem(item);
        }
    }
}

function setClipboard(mode, items) {
    const filesOnly = items.filter(i => i.kind === 'file');
    if (filesOnly.length === 0) {
        toastr.info('Select one or more files first.');
        return;
    }
    state.clipboard = { mode, items: filesOnly };
    toastr.info(`${filesOnly.length} file(s) ready to ${mode === 'cut' ? 'move' : 'copy'}. Navigate to a destination and click Paste.`);
    renderClipboardBar();
}

function clearClipboard() {
    state.clipboard = null;
    renderClipboardBar();
}

async function pasteClipboardInto(destPath = state.currentPath) {
    if (!state.clipboard || state.clipboard.items.length === 0) return;

    const { mode, items } = state.clipboard;
    const isCharDest = destPath.startsWith('/chats/char/');
    const isGroupDest = destPath.startsWith('/chats/group/');
    const isPresetDest = destPath.startsWith('/presets/');
    const isWorldDest = destPath === '/worldbooks';

    if (!isCharDest && !isGroupDest && !isPresetDest && !isWorldDest) {
        toastr.warning('Navigate inside a Character chat folder, Group chat folder, Preset category, or Worldbooks folder to paste.');
        return;
    }

    const context = ctx();
    let targetChar = null;
    let targetGroup = null;
    let targetApiId = null;

    if (isCharDest) {
        const avatar = decodeURIComponent(destPath.slice('/chats/char/'.length));
        targetChar = (context.characters || []).find(c => c?.avatar === avatar);
        if (!targetChar) return toastr.error('Destination character not found.');
    } else if (isGroupDest) {
        const groupId = decodeURIComponent(destPath.slice('/chats/group/'.length));
        targetGroup = (context.groups || []).find(g => String(g.id) === String(groupId));
        if (!targetGroup) return toastr.error('Destination group not found.');
    } else if (isPresetDest) {
        targetApiId = destPath.slice('/presets/'.length);
    }

    // Check existing names at destination
    const destItems = await listDirectory(destPath, { forceRefresh: true });
    const existingNames = new Set(destItems.map(i => i.baseName.toLowerCase()));

    let successCount = 0;
    let skipCount = 0;

    for (const src of items) {
        try {
            // 1. Chat -> Character or Group
            if (src.fileType === 'char-chat' || src.fileType === 'group-chat') {
                if (!isCharDest && !isGroupDest) {
                    skipCount++;
                    continue;
                }

                // Moving a group chat directly between two groups in-place (preserves ID if unused)
                if (mode === 'cut' && src.fileType === 'group-chat' && isGroupDest) {
                    if (String(src.meta.group.id) === String(targetGroup.id)) {
                        skipCount++;
                        continue;
                    }
                    const srcGroup = src.meta.group;
                    const chatId = src.meta.chatId;
                    if (!Array.isArray(targetGroup.chats)) targetGroup.chats = [];
                    if (!targetGroup.chats.includes(chatId)) {
                        targetGroup.chats.push(chatId);
                        await apiPost('/api/groups/edit', targetGroup);
                    }
                    srcGroup.chats = (srcGroup.chats || []).filter(c => String(c) !== String(chatId));
                    if (String(srcGroup.chat_id) === String(chatId)) {
                        srcGroup.chat_id = srcGroup.chats[0] || '';
                    }
                    await apiPost('/api/groups/edit', srcGroup);
                    successCount++;
                    continue;
                }

                // Moving char chat into same character folder does nothing
                if (mode === 'cut' && src.fileType === 'char-chat' && isCharDest && src.meta.char.avatar === targetChar.avatar) {
                    skipCount++;
                    continue;
                }

                const messages = await readChatMessages(src);
                let newBaseName = src.baseName;
                if (existingNames.has(newBaseName.toLowerCase())) {
                    newBaseName = makeUniqueName(src.baseName, existingNames);
                }
                existingNames.add(newBaseName.toLowerCase());

                if (isCharDest) {
                    await writeChatToCharacter(targetChar, newBaseName, messages, { isCopy: mode === 'copy' });
                } else {
                    const groupChatId = sanitizeFilename(newBaseName) || String(Date.now());
                    await writeChatToGroup(targetGroup, groupChatId, messages);
                }

                if (mode === 'cut') {
                    await deleteChatItem(src);
                }
                successCount++;
                continue;
            }

            // 2. Preset -> Preset category
            if (src.fileType === 'preset') {
                if (!isPresetDest || src.meta.apiId !== targetApiId) {
                    skipCount++;
                    continue;
                }
                if (mode === 'cut') {
                    skipCount++;
                    continue;
                }
                const newName = makeUniqueName(src.baseName, existingNames);
                existingNames.add(newName.toLowerCase());
                await savePresetFile(targetApiId, newName, src.meta.data);
                successCount++;
                continue;
            }

            // 3. Worldbook -> Worldbooks
            if (src.fileType === 'worldbook') {
                if (!isWorldDest || mode === 'cut') {
                    skipCount++;
                    continue;
                }
                const data = typeof context.loadWorldInfo === 'function'
                    ? await context.loadWorldInfo(src.meta.fileId)
                    : await apiPost('/api/worldinfo/get', { name: src.meta.fileId });
                const newName = makeUniqueName(src.baseName, existingNames);
                existingNames.add(newName.toLowerCase());
                const cloned = structuredClone(data || { entries: {} });
                if (cloned.name) cloned.name = newName;
                await saveWorldbookFile(newName, cloned);
                successCount++;
            }
        } catch (err) {
            console.error('Paste failed for', src, err);
            toastr.error(`Failed on "${src.name}": ${err.message}`);
        }
    }

    if (mode === 'cut' && successCount > 0) {
        state.clipboard = null;
    }

    if (successCount > 0) {
        toastr.success(`${mode === 'cut' ? 'Moved' : 'Copied'} ${successCount} file(s).`);
    }
    if (skipCount > 0 && successCount === 0) {
        toastr.warning('Incompatible destination or same-folder move skipped.');
    }

    await refreshCurrentDir();
}

async function duplicateItems(items) {
    const files = items.filter(i => i.kind === 'file');
    if (!files.length) return;
    const prev = state.clipboard;
    state.clipboard = { mode: 'copy', items: files };
    await pasteClipboardInto(state.currentPath);
    state.clipboard = prev;
    renderClipboardBar();
}

async function moveChatsWithPicker(items) {
    const chatFiles = items.filter(i => i.fileType === 'char-chat' || i.fileType === 'group-chat');
    if (chatFiles.length === 0) {
        toastr.info('Only chat files can be moved between characters or groups. Use Rename to rename Presets or Worldbooks.');
        return;
    }

    const context = ctx();
    const targets = [
        ...(context.groups || []).map(g => ({
            label: `[Group] ${g.name}`,
            path: `/chats/group/${encodeURIComponent(g.id)}`,
        })),
        ...(context.characters || []).filter(c => c?.avatar).map(c => ({
            label: `${c.name} (${c.avatar.replace(/\.png$/i, '')})`,
            path: `/chats/char/${encodeURIComponent(c.avatar)}`,
        })),
    ];

    const { Popup, POPUP_TYPE, POPUP_RESULT } = ctx();
    const container = document.createElement('div');
    container.innerHTML = `
        <h3 style="margin-top:0">Move ${chatFiles.length} chat(s) to…</h3>
        <input type="search" id="stfe-move-filter" class="text_pole" placeholder="Filter characters or groups…" style="width:100%;margin-bottom:8px;" />
        <div id="stfe-move-targets" class="stfe-move-list"></div>
    `;

    const listEl = container.querySelector('#stfe-move-targets');
    const filterEl = container.querySelector('#stfe-move-filter');
    let selectedTargetPath = null;

    function renderTargets(query = '') {
        const q = query.trim().toLowerCase();
        const filtered = q ? targets.filter(t => t.label.toLowerCase().includes(q)) : targets;
        listEl.innerHTML = filtered.map(t => `
            <div class="stfe-move-option ${selectedTargetPath === t.path ? 'selected' : ''}" data-path="${escapeHtml(t.path)}">
                <i class="fa-solid ${t.path.startsWith('/chats/group/') ? 'fa-user-group' : 'fa-user'}"></i>
                <span>${escapeHtml(t.label)}</span>
            </div>
        `).join('') || '<div class="stfe-empty-note">No matching characters or groups.</div>';
    }

    renderTargets();
    filterEl.addEventListener('input', () => renderTargets(filterEl.value));
    listEl.addEventListener('click', (e) => {
        const row = e.target.closest('.stfe-move-option');
        if (!row) return;
        selectedTargetPath = row.dataset.path;
        renderTargets(filterEl.value);
    });

    const popup = new Popup(container, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Move Here',
        cancelButton: 'Cancel',
    });
    const res = await popup.show();
    if (res !== POPUP_RESULT.AFFIRMATIVE) return;

    if (!selectedTargetPath) {
        toastr.warning('No destination selected.');
        return;
    }

    const prev = state.clipboard;
    state.clipboard = { mode: 'cut', items: chatFiles };
    await pasteClipboardInto(selectedTargetPath);
    state.clipboard = prev;
    renderClipboardBar();
}

async function renameItem(item) {
    if (item.kind !== 'file') return;

    const rawNewName = await askInput('Rename File', `Enter a new name for <b>${escapeHtml(item.name)}</b>:`, item.baseName);
    if (!rawNewName) return;

    const newBase = sanitizeFilename(stripExt(rawNewName, item.ext));
    if (!newBase || newBase === item.baseName) return;

    const conflict = state.items.some(i => i.id !== item.id && i.baseName.toLowerCase() === newBase.toLowerCase());
    if (conflict) {
        toastr.warning(`A file named "${newBase}" already exists in this folder.`);
        return;
    }

    const context = ctx();

    try {
        if (item.fileType === 'char-chat') {
            const { char, chid, fileName, baseName } = item.meta;
            const isActive = !context.groupId && String(context.characterId) === String(chid) && char.chat === baseName;

            if (isActive && typeof context.renameChat === 'function') {
                await context.renameChat(baseName, newBase);
            } else {
                const res = await apiPost('/api/chats/rename', {
                    is_group: false,
                    avatar_url: char.avatar,
                    original_file: fileName,
                    renamed_file: `${newBase}.jsonl`,
                });
                if (isActive && res?.sanitizedFileName) {
                    char.chat = res.sanitizedFileName;
                }
            }
            toastr.success(`Renamed to "${newBase}.jsonl"`);
        } else if (item.fileType === 'group-chat') {
            const { group, chatId } = item.meta;
            await apiPost('/api/chats/rename', {
                is_group: true,
                original_file: `${chatId}.jsonl`,
                renamed_file: `${newBase}.jsonl`,
            });
            group.chats = (group.chats || []).map(c => (String(c) === String(chatId) ? newBase : c));
            if (String(group.chat_id) === String(chatId)) {
                group.chat_id = newBase;
            }
            await apiPost('/api/groups/edit', group);
            toastr.success(`Renamed group chat to "${newBase}.jsonl"`);
        } else if (item.fileType === 'preset') {
            const { apiId, presetName, data } = item.meta;
            const pm = context.getPresetManager?.(apiId);
            const wasSelected = pm?.getSelectedPresetName?.() === presetName;

            await savePresetFile(apiId, newBase, data, { selectIt: wasSelected });
            await deletePresetFile(apiId, presetName);
            toastr.success(`Renamed preset to "${newBase}"`);
        } else if (item.fileType === 'worldbook') {
            const { fileId } = item.meta;
            const data = typeof context.loadWorldInfo === 'function'
                ? await context.loadWorldInfo(fileId)
                : await apiPost('/api/worldinfo/get', { name: fileId });
            const cloned = structuredClone(data || { entries: {} });
            if (cloned.name === fileId || !cloned.name) {
                cloned.name = newBase;
            }
            await saveWorldbookFile(newBase, cloned);
            await deleteWorldbookFile(fileId);
            toastr.success(`Renamed worldbook to "${newBase}"`);
        }

        await refreshCurrentDir();
    } catch (err) {
        console.error('Rename error:', err);
        toastr.error(`Rename failed: ${err.message}`);
    }
}

async function deleteItems(items) {
    const files = items.filter(i => i.kind === 'file');
    if (files.length === 0) {
        toastr.info('Folders represent SillyTavern categories/characters and cannot be deleted here.');
        return;
    }

    const activeCount = files.filter(f => f.isActive).length;
    const namesPreview = files.slice(0, 6).map(f => `<li><code>${escapeHtml(f.name)}</code></li>`).join('');
    const moreNote = files.length > 6 ? `<li>…and ${files.length - 6} more</li>` : '';
    const activeWarning = activeCount > 0
        ? `<p style="color:#f87171;font-weight:600;">Warning: ${activeCount} selected file(s) are currently active in SillyTavern!</p>`
        : '';

    const confirmed = await askConfirm(
        `Delete ${files.length} file(s)?`,
        `<p>This action is permanent and cannot be undone:</p><ul>${namesPreview}${moreNote}</ul>${activeWarning}`,
    );
    if (!confirmed) return;

    let deleted = 0;
    for (const item of files) {
        try {
            if (item.fileType === 'char-chat' || item.fileType === 'group-chat') {
                await deleteChatItem(item);
            } else if (item.fileType === 'preset') {
                await deletePresetFile(item.meta.apiId, item.meta.presetName);
            } else if (item.fileType === 'worldbook') {
                await deleteWorldbookFile(item.meta.fileId);
            }
            deleted++;
        } catch (err) {
            console.error('Delete error:', item, err);
            toastr.error(`Could not delete "${item.name}": ${err.message}`);
        }
    }

    state.selectedIds.clear();
    if (deleted > 0) {
        toastr.success(`Deleted ${deleted} file(s).`);
    }
    await refreshCurrentDir();
}

async function exportItems(items) {
    const files = items.filter(i => i.kind === 'file');
    if (files.length === 0) return;

    for (const item of files) {
        try {
            if (item.fileType === 'char-chat' || item.fileType === 'group-chat') {
                const messages = await readChatMessages(item);
                const jsonl = messages.map(m => JSON.stringify(m)).join('\n');
                downloadFile(jsonl, item.name, 'application/x-jsonlines');
            } else if (item.fileType === 'preset') {
                const json = JSON.stringify(item.meta.data, null, 4);
                downloadFile(json, item.name, 'application/json');
            } else if (item.fileType === 'worldbook') {
                const data = typeof ctx().loadWorldInfo === 'function'
                    ? await ctx().loadWorldInfo(item.meta.fileId)
                    : await apiPost('/api/worldinfo/get', { name: item.meta.fileId });
                downloadFile(JSON.stringify(data, null, 4), item.name, 'application/json');
            }
        } catch (err) {
            toastr.error(`Export failed for "${item.name}": ${err.message}`);
        }
    }
}

async function importFilesIntoCurrentDir(fileList) {
    const path = state.currentPath;
    if (!canImportInPath(path)) {
        toastr.info('Navigate into a Character chat folder, Group chat folder, Preset category, or Worldbooks folder to import.');
        return;
    }

    const context = ctx();
    const existing = new Set(state.items.map(i => i.baseName.toLowerCase()));
    let imported = 0;

    for (const file of Array.from(fileList)) {
        try {
            const text = await file.text();
            const rawBase = sanitizeFilename(file.name.replace(/\.(jsonl|json|settings)$/i, '')) || `Imported_${Date.now()}`;
            const targetName = existing.has(rawBase.toLowerCase()) ? makeUniqueName(rawBase, existing) : rawBase;
            existing.add(targetName.toLowerCase());

            if (path.startsWith('/chats/char/')) {
                const avatar = decodeURIComponent(path.slice('/chats/char/'.length));
                const char = (context.characters || []).find(c => c?.avatar === avatar);
                if (!char) throw new Error('Character not found.');

                const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
                if (!lines.length) throw new Error('Empty JSONL chat file.');
                await writeChatToCharacter(char, targetName, lines, { isCopy: true });
                imported++;
            } else if (path.startsWith('/chats/group/')) {
                const groupId = decodeURIComponent(path.slice('/chats/group/'.length));
                const group = (context.groups || []).find(g => String(g.id) === String(groupId));
                if (!group) throw new Error('Group not found.');

                const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
                if (!lines.length) throw new Error('Empty JSONL chat file.');
                await writeChatToGroup(group, targetName, lines);
                imported++;
            } else if (path.startsWith('/presets/')) {
                const apiId = path.slice('/presets/'.length);
                const parsed = JSON.parse(text);
                const presetName = sanitizeFilename(parsed?.name || targetName) || targetName;
                await savePresetFile(apiId, presetName, parsed);
                imported++;
            } else if (path === '/worldbooks') {
                const parsed = JSON.parse(text);
                if (!parsed || typeof parsed !== 'object' || !('entries' in parsed)) {
                    throw new Error('Worldbook JSON must contain an "entries" object.');
                }
                await saveWorldbookFile(targetName, parsed);
                imported++;
            }
        } catch (err) {
            console.error('Import failed for', file.name, err);
            toastr.error(`Import failed for "${file.name}": ${err.message}`);
        }
    }

    if (imported > 0) {
        toastr.success(`Imported ${imported} file(s).`);
        await refreshCurrentDir();
    }
}

async function showProperties(item) {
    const rows = [
        ['Name', item.name],
        ['Type', item.kind === 'folder' ? 'Folder' : item.fileType],
        item.sizeBytes ? ['Size', formatBytes(item.sizeBytes)] : null,
        item.mtime ? ['Modified', formatDate(item.mtime)] : null,
        item.meta?.chatItems !== undefined ? ['Messages', String(item.meta.chatItems)] : null,
        item.meta?.categoryLabel ? ['Category', item.meta.categoryLabel] : null,
        item.isActive ? ['Status', 'Currently active in SillyTavern'] : null,
    ].filter(Boolean);

    const tableHtml = `<table class="stfe-props-table">${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</table>`;
    await showPopupHtml('Properties', tableHtml, { okButton: 'Close' });
}

// -----------------------------------------------------------------------------
// Navigation, Filtering, Sorting
// -----------------------------------------------------------------------------

async function navigateTo(path, { pushHistory = true, forceRefresh = false } = {}) {
    state.currentPath = path;
    state.selectedIds.clear();
    state.lastSelectedIndex = -1;
    state.searchQuery = '';

    const searchInput = document.getElementById('stfe-search');
    if (searchInput) searchInput.value = '';

    if (pushHistory) {
        if (state.history[state.historyIndex] !== path) {
            state.history = state.history.slice(0, state.historyIndex + 1);
            state.history.push(path);
            state.historyIndex = state.history.length - 1;
        }
    }

    await refreshCurrentDir({ forceRefresh });
}

async function refreshCurrentDir({ forceRefresh = true } = {}) {
    state.loading = true;
    renderHeaderAndStatus();
    renderItemsContainer();

    try {
        state.items = await listDirectory(state.currentPath, { forceRefresh });
    } catch (err) {
        console.error('File Explorer list error:', err);
        toastr.error(err.message || 'Failed to load directory');
        state.items = [];
    } finally {
        state.loading = false;
    }

    applyFilterAndSort();
    renderView();
}

function applyFilterAndSort() {
    const settings = getSettings();
    const q = state.searchQuery.trim().toLowerCase();

    let list = q
        ? state.items.filter(item =>
            item.name.toLowerCase().includes(q)
            || (item.displaySub && item.displaySub.toLowerCase().includes(q))
            || (item.subtitle && item.subtitle.toLowerCase().includes(q))
            || (item.previewText && item.previewText.toLowerCase().includes(q)))
        : [...state.items];

    const dir = settings.sortDir === 'desc' ? -1 : 1;

    list.sort((a, b) => {
        if (a.pinnedTop && !b.pinnedTop) return -1;
        if (!a.pinnedTop && b.pinnedTop) return 1;
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;

        if (settings.sortBy === 'date') {
            const diff = (a.mtime || 0) - (b.mtime || 0);
            if (diff !== 0) return diff * dir;
        } else if (settings.sortBy === 'size') {
            const diff = (a.sizeBytes || 0) - (b.sizeBytes || 0);
            if (diff !== 0) return diff * dir;
        }
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * dir;
    });

    state.filteredItems = list;
}

// -----------------------------------------------------------------------------
// DOM & Rendering
// -----------------------------------------------------------------------------

function ensureOverlayMounted() {
    if (document.getElementById('stfe-overlay')) return;

    const overlay = document.createElement('div');
    overlay.id = 'stfe-overlay';
    overlay.className = 'stfe-overlay stfe-hidden';
    overlay.innerHTML = `
        <div class="stfe-window" role="dialog" aria-modal="true" aria-label="SillyTavern File Explorer">
            <div class="stfe-titlebar">
                <div class="stfe-titlebar-left">
                    <button id="stfe-sidebar-toggle" class="stfe-icon-btn" title="Toggle Sidebar" aria-label="Toggle Sidebar">
                        <i class="fa-solid fa-bars"></i>
                    </button>
                    <span class="stfe-title"><i class="fa-solid fa-folder-open"></i> File Explorer</span>
                </div>
                <div class="stfe-titlebar-right">
                    <button id="stfe-close-btn" class="stfe-icon-btn stfe-close-btn" title="Close (Esc)" aria-label="Close">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>

            <div class="stfe-toolbar">
                <div class="stfe-nav-group">
                    <button id="stfe-back-btn" class="stfe-icon-btn" title="Back"><i class="fa-solid fa-arrow-left"></i></button>
                    <button id="stfe-fwd-btn" class="stfe-icon-btn" title="Forward"><i class="fa-solid fa-arrow-right"></i></button>
                    <button id="stfe-up-btn" class="stfe-icon-btn" title="Up one level"><i class="fa-solid fa-arrow-up"></i></button>
                    <button id="stfe-refresh-btn" class="stfe-icon-btn" title="Refresh"><i class="fa-solid fa-rotate-right"></i></button>
                </div>
                <div id="stfe-breadcrumbs" class="stfe-breadcrumbs"></div>
                <div class="stfe-tools-group">
                    <div class="stfe-search-wrap">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <input id="stfe-search" type="search" placeholder="Filter…" autocomplete="off" />
                    </div>
                    <select id="stfe-sort-select" class="stfe-select" title="Sort by">
                        <option value="name:asc">Name (A-Z)</option>
                        <option value="name:desc">Name (Z-A)</option>
                        <option value="date:desc">Newest</option>
                        <option value="date:asc">Oldest</option>
                        <option value="size:desc">Largest</option>
                        <option value="size:asc">Smallest</option>
                    </select>
                    <button id="stfe-view-btn" class="stfe-icon-btn" title="Toggle List / Grid View">
                        <i class="fa-solid fa-grip"></i>
                    </button>
                    <button id="stfe-select-mode-btn" class="stfe-btn stfe-btn-secondary" title="Toggle Multi-Select">
                        <i class="fa-regular fa-square-check"></i> <span class="stfe-hide-sm">Select</span>
                    </button>
                    <button id="stfe-import-btn" class="stfe-btn stfe-btn-primary" title="Import file(s) into this folder">
                        <i class="fa-solid fa-file-import"></i> <span class="stfe-hide-sm">Import</span>
                    </button>
                    <input id="stfe-import-input" type="file" multiple accept=".jsonl,.json,.settings" hidden />
                </div>
            </div>

            <div id="stfe-clipboard-bar" class="stfe-clipboard-bar stfe-hidden"></div>

            <div class="stfe-body">
                <aside id="stfe-sidebar" class="stfe-sidebar">
                    <div class="stfe-sidebar-section">
                        <div class="stfe-sidebar-heading">Quick Access</div>
                        <button class="stfe-side-link" data-path="/"><i class="fa-solid fa-house"></i> Home</button>
                        <button class="stfe-side-link" data-path="/chats"><i class="fa-solid fa-comments"></i> Chats</button>
                        <button class="stfe-side-link" data-path="/chats/groups"><i class="fa-solid fa-users"></i> Group Chats</button>
                        <button class="stfe-side-link" data-path="/worldbooks"><i class="fa-solid fa-book-atlas"></i> Worldbooks</button>
                    </div>
                    <div class="stfe-sidebar-section">
                        <div class="stfe-sidebar-heading">Presets</div>
                        <button class="stfe-side-link" data-path="/presets"><i class="fa-solid fa-sliders"></i> All Presets</button>
                        <div id="stfe-side-presets"></div>
                    </div>
                </aside>
                <div id="stfe-sidebar-backdrop" class="stfe-sidebar-backdrop stfe-hidden"></div>

                <main id="stfe-main" class="stfe-main">
                    <div id="stfe-items" class="stfe-items"></div>
                </main>
            </div>

            <div id="stfe-selection-bar" class="stfe-selection-bar stfe-hidden"></div>

            <footer id="stfe-statusbar" class="stfe-statusbar">
                <span id="stfe-status-left">Ready</span>
                <span id="stfe-status-right"></span>
            </footer>
        </div>

        <div id="stfe-context-menu" class="stfe-context-menu stfe-hidden" role="menu"></div>
    `;

    document.body.appendChild(overlay);
    bindOverlayEvents(overlay);
}

function bindOverlayEvents(overlay) {
    // Close on backdrop click
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeExplorer();
    });

    overlay.querySelector('#stfe-close-btn').addEventListener('click', closeExplorer);

    // Navigation
    overlay.querySelector('#stfe-back-btn').addEventListener('click', () => {
        if (state.historyIndex > 0) {
            state.historyIndex--;
            navigateTo(state.history[state.historyIndex], { pushHistory: false });
        }
    });
    overlay.querySelector('#stfe-fwd-btn').addEventListener('click', () => {
        if (state.historyIndex < state.history.length - 1) {
            state.historyIndex++;
            navigateTo(state.history[state.historyIndex], { pushHistory: false });
        }
    });
    overlay.querySelector('#stfe-up-btn').addEventListener('click', () => {
        if (state.currentPath !== '/') {
            navigateTo(getParentPath(state.currentPath));
        }
    });
    overlay.querySelector('#stfe-refresh-btn').addEventListener('click', () => {
        refreshCurrentDir({ forceRefresh: true });
    });

    // Breadcrumbs
    overlay.querySelector('#stfe-breadcrumbs').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-path]');
        if (btn) navigateTo(btn.dataset.path);
    });

    // Search
    overlay.querySelector('#stfe-search').addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        applyFilterAndSort();
        renderItemsContainer();
        renderHeaderAndStatus();
    });

    // Sort
    const sortSelect = overlay.querySelector('#stfe-sort-select');
    const settings = getSettings();
    sortSelect.value = `${settings.sortBy}:${settings.sortDir}`;
    sortSelect.addEventListener('change', (e) => {
        const [sortBy, sortDir] = e.target.value.split(':');
        const s = getSettings();
        s.sortBy = sortBy;
        s.sortDir = sortDir;
        saveSettings();
        applyFilterAndSort();
        renderItemsContainer();
    });

    // View mode toggle
    overlay.querySelector('#stfe-view-btn').addEventListener('click', () => {
        const s = getSettings();
        s.viewMode = s.viewMode === 'list' ? 'grid' : 'list';
        saveSettings();
        renderView();
    });

    // Select mode toggle
    overlay.querySelector('#stfe-select-mode-btn').addEventListener('click', () => {
        state.selectMode = !state.selectMode;
        if (!state.selectMode) {
            state.selectedIds.clear();
        }
        renderView();
    });

    // Import
    const importInput = overlay.querySelector('#stfe-import-input');
    overlay.querySelector('#stfe-import-btn').addEventListener('click', () => {
        if (!canImportInPath(state.currentPath)) {
            toastr.info('Open a Character chat folder, Group chat folder, Preset category, or Worldbooks folder to import files.');
            return;
        }
        importInput.click();
    });
    importInput.addEventListener('change', async (e) => {
        if (e.target.files?.length) {
            await importFilesIntoCurrentDir(e.target.files);
            e.target.value = '';
        }
    });

    // Sidebar toggle (responsive)
    const toggleSidebar = (force) => {
        const sidebar = overlay.querySelector('#stfe-sidebar');
        const backdrop = overlay.querySelector('#stfe-sidebar-backdrop');
        const isMobileView = window.innerWidth <= 768;
        if (isMobileView) {
            const open = force !== undefined ? force : !sidebar.classList.contains('open');
            sidebar.classList.toggle('open', open);
            backdrop.classList.toggle('stfe-hidden', !open);
        } else {
            sidebar.classList.toggle('collapsed');
        }
    };
    overlay.querySelector('#stfe-sidebar-toggle').addEventListener('click', () => toggleSidebar());
    overlay.querySelector('#stfe-sidebar-backdrop').addEventListener('click', () => toggleSidebar(false));

    overlay.querySelector('#stfe-sidebar').addEventListener('click', (e) => {
        const link = e.target.closest('.stfe-side-link');
        if (!link) return;
        if (window.innerWidth <= 768) toggleSidebar(false);
        navigateTo(link.dataset.path);
    });

    // Items container interactions
    const itemsEl = overlay.querySelector('#stfe-items');

    itemsEl.addEventListener('click', (e) => {
        hideContextMenu();

        // 3-dot action button
        const menuBtn = e.target.closest('.stfe-item-menu-btn');
        if (menuBtn) {
            e.stopPropagation();
            const itemEl = menuBtn.closest('.stfe-item');
            const item = findItemById(itemEl?.dataset.id);
            if (item) {
                if (!state.selectedIds.has(item.id)) {
                    state.selectedIds.clear();
                    state.selectedIds.add(item.id);
                    renderItemsContainer();
                    renderSelectionBar();
                }
                const rect = menuBtn.getBoundingClientRect();
                showContextMenu(item, rect.right, rect.bottom);
            }
            return;
        }

        // Checkbox click
        const chk = e.target.closest('.stfe-item-check');
        const itemEl = e.target.closest('.stfe-item');
        if (!itemEl) {
            if (!e.ctrlKey && !e.metaKey) {
                state.selectedIds.clear();
                renderItemsContainer();
                renderSelectionBar();
            }
            return;
        }

        const item = findItemById(itemEl.dataset.id);
        if (!item) return;
        const idx = Number(itemEl.dataset.index);

        if (chk || state.selectMode) {
            toggleSelectItem(item.id, idx, { shift: e.shiftKey });
            return;
        }

        if (isTouchLayout() && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            // Mobile tap: folders open immediately, files open Preview / Quick Actions
            if (item.kind === 'folder') {
                openItem(item);
            } else {
                previewItem(item);
            }
            return;
        }

        // Desktop click selection
        if (e.shiftKey && state.lastSelectedIndex >= 0) {
            const start = Math.min(state.lastSelectedIndex, idx);
            const end = Math.max(state.lastSelectedIndex, idx);
            if (!e.ctrlKey && !e.metaKey) state.selectedIds.clear();
            for (let i = start; i <= end; i++) {
                const it = state.filteredItems[i];
                if (it) state.selectedIds.add(it.id);
            }
        } else if (e.ctrlKey || e.metaKey) {
            if (state.selectedIds.has(item.id)) state.selectedIds.delete(item.id);
            else state.selectedIds.add(item.id);
            state.lastSelectedIndex = idx;
        } else {
            state.selectedIds.clear();
            state.selectedIds.add(item.id);
            state.lastSelectedIndex = idx;
        }

        renderItemsContainer();
        renderSelectionBar();
        renderHeaderAndStatus();
    });

    itemsEl.addEventListener('dblclick', (e) => {
        const itemEl = e.target.closest('.stfe-item');
        if (!itemEl || e.target.closest('.stfe-item-menu-btn') || e.target.closest('.stfe-item-check')) return;
        const item = findItemById(itemEl.dataset.id);
        if (item) openItem(item);
    });

    itemsEl.addEventListener('contextmenu', (e) => {
        const itemEl = e.target.closest('.stfe-item');
        if (!itemEl) return;
        e.preventDefault();
        const item = findItemById(itemEl.dataset.id);
        if (!item) return;
        if (!state.selectedIds.has(item.id)) {
            state.selectedIds.clear();
            state.selectedIds.add(item.id);
            renderItemsContainer();
            renderSelectionBar();
        }
        showContextMenu(item, e.clientX, e.clientY);
    });

    // Global click hides context menu
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#stfe-context-menu') && !e.target.closest('.stfe-item-menu-btn')) {
            hideContextMenu();
        }
    });

    // Keyboard shortcuts when Explorer is open
    document.addEventListener('keydown', handleKeyDown);
}

function handleKeyDown(e) {
    if (!state.isOpen) return;

    // Do not intercept if a SillyTavern Popup is open on top
    const openPopups = document.querySelectorAll('dialog.popup[open], .popup_background:not([style*="display: none"])');
    if (openPopups.length > 0) return;

    const tag = document.activeElement?.tagName;
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable;

    if (e.key === 'Escape') {
        const menu = document.getElementById('stfe-context-menu');
        if (menu && !menu.classList.contains('stfe-hidden')) {
            hideContextMenu();
            return;
        }
        closeExplorer();
        return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        document.getElementById('stfe-search')?.focus();
        return;
    }

    if (isTyping) return;

    const selected = getSelectedItems();

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        state.filteredItems.forEach(i => state.selectedIds.add(i.id));
        renderItemsContainer();
        renderSelectionBar();
        renderHeaderAndStatus();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && selected.length) {
        e.preventDefault();
        setClipboard('copy', selected);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x' && selected.length) {
        e.preventDefault();
        setClipboard('cut', selected);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && state.clipboard) {
        e.preventDefault();
        pasteClipboardInto(state.currentPath);
    } else if (e.key === 'F2' && selected.length === 1 && selected[0].kind === 'file') {
        e.preventDefault();
        renameItem(selected[0]);
    } else if (e.key === 'Delete' && selected.length) {
        e.preventDefault();
        deleteItems(selected);
    } else if (e.key === 'Backspace' && state.currentPath !== '/') {
        e.preventDefault();
        navigateTo(getParentPath(state.currentPath));
    } else if (e.key === 'Enter' && selected.length === 1) {
        e.preventDefault();
        openItem(selected[0]);
    }
}

function findItemById(id) {
    return state.items.find(i => i.id === id) || null;
}

function getSelectedItems() {
    return state.items.filter(i => state.selectedIds.has(i.id));
}

function toggleSelectItem(id, idx, { shift = false } = {}) {
    if (shift && state.lastSelectedIndex >= 0) {
        const start = Math.min(state.lastSelectedIndex, idx);
        const end = Math.max(state.lastSelectedIndex, idx);
        for (let i = start; i <= end; i++) {
            const it = state.filteredItems[i];
            if (it) state.selectedIds.add(it.id);
        }
    } else {
        if (state.selectedIds.has(id)) state.selectedIds.delete(id);
        else state.selectedIds.add(id);
        state.lastSelectedIndex = idx;
    }
    renderItemsContainer();
    renderSelectionBar();
    renderHeaderAndStatus();
}

function renderView() {
    renderSidebar();
    renderHeaderAndStatus();
    renderClipboardBar();
    renderItemsContainer();
    renderSelectionBar();
}

function renderSidebar() {
    const presetContainer = document.getElementById('stfe-side-presets');
    if (presetContainer) {
        presetContainer.innerHTML = getAvailablePresetCategories().map(cat => `
            <button class="stfe-side-link stfe-side-sub" data-path="/presets/${escapeHtml(cat.apiId)}">
                <i class="fa-solid ${escapeHtml(cat.icon)}"></i> ${escapeHtml(cat.label)}
            </button>
        `).join('');
    }

    document.querySelectorAll('#stfe-sidebar .stfe-side-link').forEach(btn => {
        const p = btn.dataset.path;
        const active = state.currentPath === p || (p !== '/' && state.currentPath.startsWith(p + '/'));
        btn.classList.toggle('active', active);
    });
}

function renderHeaderAndStatus() {
    const backBtn = document.getElementById('stfe-back-btn');
    const fwdBtn = document.getElementById('stfe-fwd-btn');
    const upBtn = document.getElementById('stfe-up-btn');
    const viewBtn = document.getElementById('stfe-view-btn');
    const selectModeBtn = document.getElementById('stfe-select-mode-btn');
    const importBtn = document.getElementById('stfe-import-btn');
    const bcEl = document.getElementById('stfe-breadcrumbs');
    const statusLeft = document.getElementById('stfe-status-left');
    const statusRight = document.getElementById('stfe-status-right');

    if (backBtn) backBtn.disabled = state.historyIndex <= 0;
    if (fwdBtn) fwdBtn.disabled = state.historyIndex >= state.history.length - 1;
    if (upBtn) upBtn.disabled = state.currentPath === '/';

    const settings = getSettings();
    if (viewBtn) {
        viewBtn.innerHTML = settings.viewMode === 'list'
            ? '<i class="fa-solid fa-grip"></i>'
            : '<i class="fa-solid fa-list"></i>';
        viewBtn.title = settings.viewMode === 'list' ? 'Switch to Grid View' : 'Switch to List View';
    }
    if (selectModeBtn) {
        selectModeBtn.classList.toggle('active', state.selectMode);
    }
    if (importBtn) {
        importBtn.disabled = !canImportInPath(state.currentPath);
    }

    if (bcEl) {
        const segs = getPathSegments(state.currentPath);
        bcEl.innerHTML = segs.map((s, idx) => {
            const isLast = idx === segs.length - 1;
            const iconHtml = s.icon ? `<i class="fa-solid ${escapeHtml(s.icon)}"></i> ` : '';
            return `${idx > 0 ? '<span class="stfe-bc-sep">/</span>' : ''}
                <button class="stfe-bc-item ${isLast ? 'current' : ''}" data-path="${escapeHtml(s.path)}">${iconHtml}${escapeHtml(s.label)}</button>`;
        }).join('');
    }

    if (statusLeft) {
        if (state.loading) {
            statusLeft.textContent = 'Loading…';
        } else {
            const total = state.filteredItems.length;
            const selCount = state.selectedIds.size;
            statusLeft.textContent = `${total} item${total === 1 ? '' : 's'}${selCount ? ` · ${selCount} selected` : ''}`;
        }
    }

    if (statusRight) {
        const selected = getSelectedItems();
        if (selected.length === 1 && selected[0].sizeBytes) {
            statusRight.textContent = formatBytes(selected[0].sizeBytes);
        } else if (selected.length > 1) {
            const totalBytes = selected.reduce((acc, i) => acc + (i.sizeBytes || 0), 0);
            statusRight.textContent = totalBytes ? formatBytes(totalBytes) : '';
        } else {
            statusRight.textContent = state.currentPath;
        }
    }
}

function renderClipboardBar() {
    const bar = document.getElementById('stfe-clipboard-bar');
    if (!bar) return;

    if (!state.clipboard || state.clipboard.items.length === 0) {
        bar.classList.add('stfe-hidden');
        bar.innerHTML = '';
        return;
    }

    const { mode, items } = state.clipboard;
    const actionLabel = mode === 'cut' ? 'Ready to move' : 'Copied';
    bar.classList.remove('stfe-hidden');
    bar.innerHTML = `
        <div class="stfe-clip-info">
            <i class="fa-solid ${mode === 'cut' ? 'fa-scissors' : 'fa-copy'}"></i>
            <span><b>${actionLabel}:</b> ${items.length} file${items.length === 1 ? '' : 's'} (${escapeHtml(items[0].name)}${items.length > 1 ? ', …' : ''})</span>
        </div>
        <div class="stfe-clip-actions">
            <button id="stfe-paste-here-btn" class="stfe-btn stfe-btn-primary">
                <i class="fa-solid fa-paste"></i> Paste Here
            </button>
            <button id="stfe-clear-clip-btn" class="stfe-btn stfe-btn-secondary">Cancel</button>
        </div>
    `;

    bar.querySelector('#stfe-paste-here-btn').addEventListener('click', () => pasteClipboardInto(state.currentPath));
    bar.querySelector('#stfe-clear-clip-btn').addEventListener('click', clearClipboard);
}

function renderItemsContainer() {
    const container = document.getElementById('stfe-items');
    if (!container) return;

    const settings = getSettings();
    container.className = `stfe-items stfe-view-${settings.viewMode}${state.selectMode ? ' stfe-select-mode' : ''}`;

    if (state.loading) {
        container.innerHTML = `
            <div class="stfe-state-msg">
                <i class="fa-solid fa-spinner fa-spin fa-2x"></i>
                <div>Loading…</div>
            </div>
        `;
        return;
    }

    if (state.filteredItems.length === 0) {
        container.innerHTML = `
            <div class="stfe-state-msg">
                <i class="fa-regular fa-folder-open fa-2x"></i>
                <div>${state.searchQuery ? 'No matching files found.' : 'This folder is empty.'}</div>
            </div>
        `;
        return;
    }

    const showCheckboxes = state.selectMode || state.selectedIds.size > 0;

    container.innerHTML = state.filteredItems.map((item, idx) => {
        const isSelected = state.selectedIds.has(item.id);
        const iconBlock = item.avatarUrl
            ? `<img class="stfe-avatar" src="${escapeHtml(item.avatarUrl)}" alt="" loading="lazy" />`
            : `<i class="fa-solid ${escapeHtml(item.icon || (item.kind === 'folder' ? 'fa-folder' : 'fa-file'))} stfe-item-icon ${item.kind === 'folder' ? 'is-folder' : 'is-file'}"></i>`;

        const activeTag = item.isActive ? '<span class="stfe-badge accent">Active</span>' : '';
        const dateStr = item.mtime ? formatDate(item.mtime) : '';

        return `
            <div class="stfe-item ${isSelected ? 'selected' : ''} ${item.kind === 'folder' ? 'is-folder' : 'is-file'}"
                 data-id="${escapeHtml(item.id)}"
                 data-index="${idx}"
                 tabindex="0">
                <label class="stfe-item-check ${showCheckboxes ? 'visible' : ''}" title="Select">
                    <input type="checkbox" ${isSelected ? 'checked' : ''} tabindex="-1" />
                </label>
                <div class="stfe-item-visual">${iconBlock}</div>
                <div class="stfe-item-main">
                    <div class="stfe-item-title">
                        <span class="stfe-item-name">${escapeHtml(item.name)}</span>
                        ${item.displaySub ? `<span class="stfe-item-subtag">${escapeHtml(item.displaySub)}</span>` : ''}
                        ${activeTag}
                    </div>
                    <div class="stfe-item-meta">
                        <span>${escapeHtml(item.subtitle || '')}</span>
                        ${dateStr ? `<span class="stfe-item-date">${escapeHtml(dateStr)}</span>` : ''}
                    </div>
                </div>
                <button class="stfe-item-menu-btn" title="Actions" aria-label="Actions">
                    <i class="fa-solid fa-ellipsis-vertical"></i>
                </button>
            </div>
        `;
    }).join('');
}

function renderSelectionBar() {
    const bar = document.getElementById('stfe-selection-bar');
    if (!bar) return;

    const selected = getSelectedItems();
    const files = selected.filter(i => i.kind === 'file');

    if (selected.length === 0) {
        bar.classList.add('stfe-hidden');
        bar.innerHTML = '';
        return;
    }

    bar.classList.remove('stfe-hidden');

    if (files.length === 0) {
        bar.innerHTML = `
            <span><b>${selected.length}</b> folder(s) selected</span>
            <div class="stfe-sel-actions">
                ${selected.length === 1 ? '<button id="stfe-sel-open" class="stfe-btn stfe-btn-primary"><i class="fa-solid fa-folder-open"></i> Open</button>' : ''}
                <button id="stfe-sel-clear" class="stfe-btn stfe-btn-secondary">Clear</button>
            </div>
        `;
        bar.querySelector('#stfe-sel-open')?.addEventListener('click', () => openItem(selected[0]));
        bar.querySelector('#stfe-sel-clear')?.addEventListener('click', () => {
            state.selectedIds.clear();
            renderView();
        });
        return;
    }

    const hasChat = files.some(f => f.fileType === 'char-chat' || f.fileType === 'group-chat');

    bar.innerHTML = `
        <span><b>${files.length}</b> file(s) selected</span>
        <div class="stfe-sel-actions">
            ${files.length === 1 ? '<button id="stfe-sel-preview" class="stfe-btn stfe-btn-secondary" title="Preview"><i class="fa-solid fa-eye"></i><span class="stfe-hide-sm"> Preview</span></button>' : ''}
            <button id="stfe-sel-copy" class="stfe-btn stfe-btn-secondary" title="Copy"><i class="fa-solid fa-copy"></i><span class="stfe-hide-sm"> Copy</span></button>
            ${hasChat ? '<button id="stfe-sel-cut" class="stfe-btn stfe-btn-secondary" title="Cut / Move"><i class="fa-solid fa-scissors"></i><span class="stfe-hide-sm"> Cut</span></button>' : ''}
            ${hasChat ? '<button id="stfe-sel-move" class="stfe-btn stfe-btn-secondary" title="Move to…"><i class="fa-solid fa-right-left"></i><span class="stfe-hide-sm"> Move to</span></button>' : ''}
            ${files.length === 1 ? '<button id="stfe-sel-rename" class="stfe-btn stfe-btn-secondary" title="Rename"><i class="fa-solid fa-pen"></i><span class="stfe-hide-sm"> Rename</span></button>' : ''}
            <button id="stfe-sel-export" class="stfe-btn stfe-btn-secondary" title="Download"><i class="fa-solid fa-download"></i><span class="stfe-hide-sm"> Export</span></button>
            <button id="stfe-sel-delete" class="stfe-btn stfe-btn-danger" title="Delete"><i class="fa-solid fa-trash"></i><span class="stfe-hide-sm"> Delete</span></button>
            <button id="stfe-sel-clear" class="stfe-btn stfe-btn-secondary" title="Clear selection"><i class="fa-solid fa-xmark"></i></button>
        </div>
    `;

    bar.querySelector('#stfe-sel-preview')?.addEventListener('click', () => previewItem(files[0]));
    bar.querySelector('#stfe-sel-copy')?.addEventListener('click', () => setClipboard('copy', files));
    bar.querySelector('#stfe-sel-cut')?.addEventListener('click', () => setClipboard('cut', files));
    bar.querySelector('#stfe-sel-move')?.addEventListener('click', () => moveChatsWithPicker(files));
    bar.querySelector('#stfe-sel-rename')?.addEventListener('click', () => renameItem(files[0]));
    bar.querySelector('#stfe-sel-export')?.addEventListener('click', () => exportItems(files));
    bar.querySelector('#stfe-sel-delete')?.addEventListener('click', () => deleteItems(files));
    bar.querySelector('#stfe-sel-clear')?.addEventListener('click', () => {
        state.selectedIds.clear();
        renderView();
    });
}

function showContextMenu(item, x, y) {
    const menu = document.getElementById('stfe-context-menu');
    if (!menu) return;

    const selected = getSelectedItems();
    const targets = selected.length > 1 ? selected : [item];
    const files = targets.filter(i => i.kind === 'file');
    const isSingleFile = targets.length === 1 && item.kind === 'file';
    const isChat = files.length > 0 && files.every(f => f.fileType === 'char-chat' || f.fileType === 'group-chat');

    const actions = [];

    if (targets.length === 1 && item.kind === 'folder') {
        actions.push({ label: 'Open Folder', icon: 'fa-folder-open', run: () => openItem(item) });
        actions.push({ label: 'Properties', icon: 'fa-circle-info', run: () => showProperties(item) });
    } else if (files.length > 0) {
        if (isSingleFile) {
            const openLabel = item.fileType === 'preset'
                ? 'Activate Preset'
                : (item.fileType === 'worldbook' ? 'Open in World Info Editor' : 'Open Chat');
            actions.push({ label: openLabel, icon: 'fa-arrow-up-right-from-square', run: () => openItem(item) });
            actions.push({ label: item.fileType === 'preset' ? 'Inspect / Edit JSON' : 'Preview', icon: 'fa-eye', run: () => previewItem(item) });
            actions.push({ divider: true });
        }
        actions.push({ label: 'Copy', icon: 'fa-copy', run: () => setClipboard('copy', files) });
        if (isChat) {
            actions.push({ label: 'Cut (Move)', icon: 'fa-scissors', run: () => setClipboard('cut', files) });
            actions.push({ label: 'Move to Character / Group…', icon: 'fa-right-left', run: () => moveChatsWithPicker(files) });
        }
        actions.push({ label: 'Duplicate Here', icon: 'fa-clone', run: () => duplicateItems(files) });
        if (isSingleFile) {
            actions.push({ label: 'Rename', icon: 'fa-pen', run: () => renameItem(item) });
        }
        actions.push({ label: 'Export / Download', icon: 'fa-download', run: () => exportItems(files) });
        if (isSingleFile) {
            actions.push({ label: 'Properties', icon: 'fa-circle-info', run: () => showProperties(item) });
        }
        actions.push({ divider: true });
        actions.push({ label: 'Delete', icon: 'fa-trash', danger: true, run: () => deleteItems(files) });
    }

    menu.innerHTML = actions.map((act, idx) => {
        if (act.divider) return '<div class="stfe-menu-divider"></div>';
        return `<button class="stfe-menu-item ${act.danger ? 'danger' : ''}" data-act="${idx}">
            <i class="fa-solid ${escapeHtml(act.icon)}"></i>
            <span>${escapeHtml(act.label)}</span>
        </button>`;
    }).join('');

    menu.classList.remove('stfe-hidden');

    // Clamp to viewport
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 260;
    const left = Math.min(Math.max(8, x - (x + mw > window.innerWidth ? mw : 0)), window.innerWidth - mw - 8);
    const top = Math.min(Math.max(8, y), window.innerHeight - mh - 8);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    menu.onclick = (e) => {
        const btn = e.target.closest('.stfe-menu-item');
        if (!btn) return;
        const act = actions[Number(btn.dataset.act)];
        hideContextMenu();
        act?.run?.();
    };
}

function hideContextMenu() {
    const menu = document.getElementById('stfe-context-menu');
    if (menu) menu.classList.add('stfe-hidden');
}

// -----------------------------------------------------------------------------
// Open / Close Explorer & SillyTavern UI Integration
// -----------------------------------------------------------------------------

export async function openExplorer(initialPath = null) {
    ensureOverlayMounted();
    const overlay = document.getElementById('stfe-overlay');
    overlay.classList.remove('stfe-hidden');
    document.body.classList.add('stfe-body-lock');
    state.isOpen = true;

    const targetPath = initialPath || state.currentPath || '/';
    await navigateTo(targetPath, { pushHistory: initialPath !== null, forceRefresh: true });
}

export function closeExplorer() {
    hideContextMenu();
    const overlay = document.getElementById('stfe-overlay');
    if (overlay) overlay.classList.add('stfe-hidden');
    document.body.classList.remove('stfe-body-lock');
    state.isOpen = false;
}

let topBarObserver = null;

function syncTopBarButton() {
    const settings = getSettings();
    const existing = document.getElementById('stfe-top-drawer');

    if (!settings.showTopBarButton) {
        topBarObserver?.disconnect();
        topBarObserver = null;
        existing?.remove();
        document.getElementById('stfe-top-btn')?.remove();
        return;
    }

    if (existing) return;

    const holder = document.getElementById('top-settings-holder');
    if (!holder) return;

    const drawer = document.createElement('div');
    drawer.id = 'stfe-top-drawer';
    drawer.className = 'drawer';

    const toggle = document.createElement('div');
    toggle.className = 'drawer-toggle';
    toggle.title = 'Open File Explorer';

    const btn = document.createElement('div');
    btn.id = 'stfe-top-btn';
    btn.className = 'drawer-icon fa-solid fa-folder-open fa-fw closedIcon interactable';
    btn.title = 'Open File Explorer';
    btn.tabIndex = 0;
    btn.setAttribute('aria-label', 'Open File Explorer');

    toggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openExplorer();
    });

    const fixLabel = () => {
        const walker = document.createTreeWalker(drawer, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            if (node.nodeValue && node.nodeValue.trim().toLowerCase() === 'world info') {
                node.nodeValue = node.nodeValue.replace(/world info/i, 'Explorer');
            }
        }
    };

    topBarObserver?.disconnect();
    topBarObserver = new MutationObserver(fixLabel);
    topBarObserver.observe(drawer, { childList: true, subtree: true, characterData: true });

    toggle.appendChild(btn);
    drawer.appendChild(toggle);
    holder.appendChild(drawer);
    fixLabel();
}

function mountExtensionSettings() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('stfe-ext-settings')) return;

    const settings = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'stfe-ext-settings';
    wrapper.className = 'extension_container';
    wrapper.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>File Explorer</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="stfe-settings-row">
                    <button id="stfe-settings-open-btn" class="menu_button">
                        <i class="fa-solid fa-folder-open"></i> Open File Explorer
                    </button>
                </div>
                <label class="checkbox_label stfe-settings-check" for="stfe-opt-topbar">
                    <input id="stfe-opt-topbar" type="checkbox" ${settings.showTopBarButton ? 'checked' : ''} />
                    <span>Show quick-open folder icon in top bar</span>
                </label>
            </div>
        </div>
    `;

    container.appendChild(wrapper);

    wrapper.querySelector('#stfe-settings-open-btn').addEventListener('click', () => openExplorer());
    wrapper.querySelector('#stfe-opt-topbar').addEventListener('change', (e) => {
        getSettings().showTopBarButton = Boolean(e.target.checked);
        saveSettings();
        syncTopBarButton();
    });
}

function registerWandButton() {
    const context = ctx();
    if (context.actions?.register) {
        context.actions.register('st-file-explorer:open', {
            place: 'wand',
            label: 'File Explorer',
            icon: 'fa-folder-open',
            run: () => openExplorer(),
        });
        return;
    }

    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('stfe-wand-btn')) return;

    const item = document.createElement('div');
    item.id = 'stfe-wand-btn';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.innerHTML = '<i class="fa-solid fa-folder-open fa-fw"></i><span>File Explorer</span>';
    item.addEventListener('click', () => {
        $('#extensionsMenu').hide();
        openExplorer();
    });
    menu.appendChild(item);
}

function registerSlashCommand() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE, registerSlashCommand } = ctx();

    if (SlashCommandParser?.addCommandObject && SlashCommand) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'explorer',
            callback: async (_, arg) => {
                const target = String(arg || '').trim().toLowerCase();
                const map = {
                    chats: '/chats',
                    groups: '/chats/groups',
                    presets: '/presets',
                    worldbooks: '/worldbooks',
                    lorebooks: '/worldbooks',
                };
                await openExplorer(map[target] || '/');
                return '';
            },
            unnamedArgumentList: SlashCommandArgument ? [
                SlashCommandArgument.fromProps({
                    description: 'Optional starting folder: chats, groups, presets, worldbooks',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }),
            ] : [],
            helpString: 'Opens the in-app File Explorer. Optionally pass chats, groups, presets, or worldbooks.',
        }));
    } else if (typeof registerSlashCommand === 'function') {
        registerSlashCommand('explorer', () => openExplorer(), [], 'Open File Explorer');
    }
}

// -----------------------------------------------------------------------------
// Bootstrap
// -----------------------------------------------------------------------------

(function init() {
    const { eventSource, eventTypes } = ctx();
    const boot = () => {
        getSettings();
        mountExtensionSettings();
        registerWandButton();
        registerSlashCommand();
        syncTopBarButton();
    };

    if (eventSource && eventTypes?.APP_READY) {
        eventSource.on(eventTypes.APP_READY, boot);
    } else {
        jQuery(boot);
    }
})();
