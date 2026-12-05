// 数据适配层：负责预设与世界书的读取、互相转换、柏宝箱分组兼容、以及免刷新热保存

const BAIBAI_GROUP_PATH = 'baibaiToolkit.presetPromptGroups';
const COMPAT_GROUP_PATH = 'entryGrouping';

// 动态加载 SillyTavern 核心模块（兼容任意插件目录深度）
let stModulesPromise = null;
export function getStModules() {
    if (!stModulesPromise) {
        stModulesPromise = (async () => {
            const rootUrl = new URL('/', import.meta.url).href;
            const [scriptMod, openaiMod, presetMgrMod, wiMod, utilsMod] = await Promise.all([
                import(`${rootUrl}script.js`),
                import(`${rootUrl}scripts/openai.js`),
                import(`${rootUrl}scripts/preset-manager.js`),
                import(`${rootUrl}scripts/world-info.js`),
                import(`${rootUrl}scripts/utils.js`),
            ]);
            return {
                script: scriptMod,
                openai: openaiMod,
                presetManager: presetMgrMod,
                worldInfo: wiMod,
                utils: utilsMod,
            };
        })();
    }
    return stModulesPromise;
}

export function generateUuid(utils) {
    if (typeof utils?.uuidv4 === 'function') {
        return utils.uuidv4();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

function getObjectPath(source, path) {
    if (!source || typeof source !== 'object') return null;
    return String(path || '')
        .split('.')
        .filter(Boolean)
        .reduce((val, key) => (val && typeof val === 'object' ? val[key] : undefined), source) ?? null;
}

function setObjectPath(target, path, value) {
    if (!target || typeof target !== 'object') return;
    const parts = String(path || '').split('.').filter(Boolean);
    let cur = target;
    for (let i = 0; i < parts.length - 1; i++) {
        const k = parts[i];
        if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
        cur = cur[k];
    }
    cur[parts[parts.length - 1]] = value;
}

// 获取所有可用 OpenAI 预设名称列表
export async function getAvailablePresetNames() {
    const { openai, presetManager } = await getStModules();
    const names = new Set();
    const current = openai.oai_settings?.preset_settings_openai;
    if (current) names.add(current);

    if (openai.openai_setting_names && typeof openai.openai_setting_names === 'object') {
        Object.keys(openai.openai_setting_names).forEach(k => names.add(k));
    }
    const pm = presetManager.getPresetManager?.('openai');
    const list = pm?.getPresetList?.();
    if (Array.isArray(list)) {
        list.forEach(item => {
            const name = typeof item === 'string' ? item : item?.name;
            if (name) names.add(name);
        });
    }
    return {
        current: current || '',
        list: Array.from(names),
    };
}

// 获取所有可用世界书名称列表（不再强行默认选中酒馆当前打开的世界书）
export async function getAvailableWorldNames() {
    const { worldInfo } = await getStModules();
    const list = Array.isArray(worldInfo.world_names) ? [...worldInfo.world_names] : [];
    return { current: '', list };
}

// 获取预设中的主 prompt_order 数组引用（优先 character_id: 100001 或 activeCharacter）
function resolvePresetOrderArray(rawPreset, promptManager) {
    if (!Array.isArray(rawPreset.prompt_order)) {
        rawPreset.prompt_order = [{ character_id: 100001, order: [] }];
    }
    const activeCharId = promptManager?.activeCharacter?.id ?? 100001;
    let targetBlock = rawPreset.prompt_order.find(b => Number(b?.character_id) === Number(activeCharId))
        || rawPreset.prompt_order.find(b => Number(b?.character_id) === 100001)
        || rawPreset.prompt_order[0];

    if (!targetBlock) {
        targetBlock = { character_id: 100001, order: [] };
        rawPreset.prompt_order.push(targetBlock);
    }
    if (!Array.isArray(targetBlock.order)) {
        targetBlock.order = [];
    }
    return targetBlock.order;
}

// 兼容读取柏宝箱分组 (`baibaiToolkit.presetPromptGroups`) 及 `entryGrouping`
export function extractBaiBaiGroupState(extensions, validPromptIds, utils) {
    const validSet = new Set(validPromptIds);
    const normalize = (state) => {
        const seen = new Set();
        const groups = (Array.isArray(state?.groups) ? state.groups : [])
            .filter(g => g && typeof g === 'object' && g.id)
            .map((g, idx) => ({
                id: String(g.id),
                name: String(g.name || '未命名分组'),
                order: Number.isFinite(Number(g.order)) ? Number(g.order) : idx,
                collapsed: Boolean(g.collapsed),
                enabled: g.enabled !== false,
            }))
            .sort((a, b) => a.order - b.order)
            .filter(g => {
                if (seen.has(g.id)) return false;
                seen.add(g.id);
                return true;
            })
            .map((g, idx) => ({ ...g, order: idx }));

        const validGroupIds = new Set(groups.map(g => g.id));
        const prompts = {};
        for (const [pid, meta] of Object.entries(state?.prompts ?? {})) {
            const gid = meta?.groupId;
            if (gid && validGroupIds.has(gid) && validSet.has(pid)) {
                prompts[pid] = { groupId: String(gid) };
            }
        }
        return { version: 1, groups, prompts };
    };

    const direct = getObjectPath(extensions, BAIBAI_GROUP_PATH);
    if (direct && typeof direct === 'object' && Array.isArray(direct.groups) && direct.groups.length > 0) {
        return normalize(structuredClone(direct));
    }

    // 兼容 entryGrouping (起止范围格式或成员列表格式)
    const compat = getObjectPath(extensions, COMPAT_GROUP_PATH);
    const rawEntries = Array.isArray(compat)
        ? compat
        : (compat?.groups || compat?.entries || compat?.entryGroups || compat?.items || []);

    if (Array.isArray(rawEntries) && rawEntries.length > 0 && validPromptIds.length > 0) {
        const groups = [];
        const prompts = {};
        const assigned = new Set();

        rawEntries.forEach((entry, idx) => {
            if (!entry || typeof entry !== 'object') return;
            const gid = String(entry.id || generateUuid(utils));
            let matchedIds = [];

            if (Array.isArray(entry.memberIdentifiers)) {
                matchedIds = entry.memberIdentifiers
                    .map(id => String(id || ''))
                    .filter(id => validSet.has(id) && !assigned.has(id));
            } else if (entry.startIdentifier && entry.endIdentifier) {
                const sIdx = validPromptIds.indexOf(entry.startIdentifier);
                const eIdx = validPromptIds.indexOf(entry.endIdentifier);
                if (sIdx >= 0 && eIdx >= 0) {
                    const exclusive = String(entry.mode || 'inclusive').toLowerCase() === 'exclusive';
                    const from = Math.min(sIdx, eIdx) + (exclusive ? 1 : 0);
                    const to = Math.max(sIdx, eIdx) - (exclusive ? 1 : 0);
                    if (from <= to) {
                        matchedIds = validPromptIds.slice(from, to + 1).filter(id => !assigned.has(id));
                    }
                }
            }

            if (matchedIds.length > 0) {
                groups.push({
                    id: gid,
                    name: String(entry.name || '未命名分组'),
                    order: idx,
                    collapsed: Boolean(entry.collapsed),
                    enabled: entry.enabled !== false,
                });
                matchedIds.forEach(id => {
                    assigned.add(id);
                    prompts[id] = { groupId: gid };
                });
            }
        });

        if (groups.length > 0) {
            return normalize({ groups, prompts });
        }
    }

    return { version: 1, groups: [], prompts: {} };
}

// 读取指定预设为统一工作台草稿模型
export async function loadPresetDraft(presetName) {
    const { openai, presetManager, utils } = await getStModules();
    const { oai_settings, openai_settings, openai_setting_names, promptManager, settingsToUpdate } = openai;

    let rawPreset = null;
    const isCurrentActive = oai_settings?.preset_settings_openai === presetName;

    if (isCurrentActive) {
        // 从当前实时内存中提取最新快照
        const body = {};
        for (const [presetKey, [, settingsKey]] of Object.entries(settingsToUpdate ?? {})) {
            body[presetKey] = oai_settings?.[settingsKey];
        }
        if (Array.isArray(promptManager?.serviceSettings?.prompts)) {
            body.prompts = promptManager.serviceSettings.prompts;
        }
        if (Array.isArray(promptManager?.serviceSettings?.prompt_order)) {
            body.prompt_order = promptManager.serviceSettings.prompt_order;
        }
        if (promptManager?.serviceSettings?.extensions) {
            body.extensions = promptManager.serviceSettings.extensions;
        }
        rawPreset = structuredClone(body);
    } else {
        const pm = presetManager.getPresetManager?.('openai');
        const fromPm = pm?.getCompletionPresetByName?.(presetName);
        if (fromPm && typeof fromPm === 'object') {
            rawPreset = structuredClone(fromPm);
        } else {
            const idx = openai_setting_names?.[presetName];
            if (idx !== undefined && openai_settings?.[idx]) {
                rawPreset = structuredClone(openai_settings[idx]);
            }
        }
    }

    if (!rawPreset || typeof rawPreset !== 'object') {
        throw new Error(`找不到预设 "${presetName}" 的数据`);
    }

    if (!Array.isArray(rawPreset.prompts)) rawPreset.prompts = [];
    if (!rawPreset.extensions || typeof rawPreset.extensions !== 'object') rawPreset.extensions = {};

    const orderList = resolvePresetOrderArray(rawPreset, promptManager);
    const promptById = new Map();
    for (const p of rawPreset.prompts) {
        if (p?.identifier) promptById.set(p.identifier, p);
    }

    // 只按当前激活顺序展示条目（同时保留未在 order 中的孤立条目在底层 prompts 池里）
    const orderedItems = [];
    const seenIds = new Set();

    for (const orderEntry of orderList) {
        const id = orderEntry?.identifier;
        if (!id || seenIds.has(id)) continue;
        const promptObj = promptById.get(id);
        if (!promptObj) continue;
        seenIds.add(id);

        orderedItems.push({
            uid: String(id),
            name: String(promptObj.name ?? id),
            content: String(promptObj.content ?? ''),
            role: String(promptObj.role || 'system'),
            enabled: orderEntry.enabled !== false,
            marker: Boolean(promptObj.marker),
            injection_position: Number(promptObj.injection_position ?? 0),
            injection_depth: Number(promptObj.injection_depth ?? 4),
            system_prompt: Boolean(promptObj.system_prompt),
            forbid_overrides: Boolean(promptObj.forbid_overrides),
            groupId: null,
            stitchedFrom: null,
            rawPrompt: structuredClone(promptObj),
            rawOrderEntry: structuredClone(orderEntry),
        });
    }

    const orderIds = orderedItems.map(item => item.uid);
    const groupState = extractBaiBaiGroupState(rawPreset.extensions, orderIds, utils);

    for (const item of orderedItems) {
        const gid = groupState.prompts?.[item.uid]?.groupId || null;
        item.groupId = gid;
    }

    return {
        kind: 'preset',
        targetName: presetName,
        dirty: false,
        items: orderedItems,
        groups: groupState.groups, // [{ id, name, order, collapsed, enabled }]
        rawContainer: rawPreset,
    };
}

// 读取指定世界书为统一工作台草稿模型
export async function loadWorldInfoDraft(worldName) {
    const { worldInfo } = await getStModules();
    const rawData = await worldInfo.loadWorldInfo(worldName);
    if (!rawData || typeof rawData !== 'object') {
        throw new Error(`无法读取世界书 "${worldName}"`);
    }
    if (!rawData.entries || typeof rawData.entries !== 'object') {
        rawData.entries = {};
    }

    const entriesList = Object.values(rawData.entries)
        .filter(Boolean)
        .sort((a, b) => {
            const dA = Number.isFinite(Number(a.displayIndex)) ? Number(a.displayIndex) : Number(a.uid) || 0;
            const dB = Number.isFinite(Number(b.displayIndex)) ? Number(b.displayIndex) : Number(b.uid) || 0;
            return dA - dB;
        });

    const items = entriesList.map((entry, idx) => {
        const keys = Array.isArray(entry.key) ? entry.key : [];
        const fallbackName = keys.length > 0 ? keys.join(', ') : `条目 #${entry.uid ?? idx}`;
        return {
            uid: String(entry.uid ?? idx),
            name: String(entry.comment || fallbackName),
            content: String(entry.content ?? ''),
            role: entry.role === 1 ? 'user' : entry.role === 2 ? 'assistant' : 'system',
            enabled: !entry.disable,
            marker: false,
            keyText: keys.join(', '),
            constant: Boolean(entry.constant),
            position: Number(entry.position ?? 0),
            depth: Number(entry.depth ?? 4),
            order: Number(entry.order ?? 100),
            groupId: null,
            stitchedFrom: null,
            rawEntry: structuredClone(entry),
        };
    });

    return {
        kind: 'worldinfo',
        targetName: worldName,
        dirty: false,
        items,
        groups: [],
        rawContainer: structuredClone(rawData),
    };
}

// 将任意来源条目克隆转换为目标面板格式的条目（支持批量传入 reservedIds 防止多选撞 uid！）
export async function cloneItemForTargetDraft(sourceItem, targetDraft, targetGroupId = null, reservedIds = null) {
    const { utils } = await getStModules();
    const clone = structuredClone(sourceItem);

    if (targetDraft.kind === 'preset') {
        // 生成唯一 identifier
        const existingIds = new Set(targetDraft.items.map(i => String(i.uid)));
        for (const p of targetDraft.rawContainer?.prompts ?? []) {
            if (p?.identifier) existingIds.add(String(p.identifier));
        }
        if (reservedIds instanceof Set) {
            for (const rid of reservedIds) existingIds.add(String(rid));
        }
        let newId = generateUuid(utils);
        while (existingIds.has(newId)) {
            newId = generateUuid(utils);
        }
        if (reservedIds instanceof Set) reservedIds.add(newId);

        const role = ['system', 'user', 'assistant'].includes(clone.role) ? clone.role : 'system';
        const rawPrompt = clone.rawPrompt
            ? {
                ...clone.rawPrompt,
                identifier: newId,
                name: clone.name,
                content: clone.content,
                role,
                marker: false,
            }
            : {
                identifier: newId,
                name: clone.name || '未命名条目',
                system_prompt: false,
                enabled: clone.enabled !== false,
                marker: false,
                role,
                content: clone.content || '',
                injection_position: 0,
                injection_depth: Number(clone.depth ?? clone.injection_depth ?? 4),
                forbid_overrides: false,
            };

        return {
            uid: newId,
            name: String(clone.name || '未命名条目'),
            content: String(clone.content ?? ''),
            role,
            enabled: clone.enabled !== false,
            marker: false,
            injection_position: Number(rawPrompt.injection_position ?? 0),
            injection_depth: Number(rawPrompt.injection_depth ?? 4),
            system_prompt: Boolean(rawPrompt.system_prompt),
            forbid_overrides: Boolean(rawPrompt.forbid_overrides),
            groupId: targetGroupId || null,
            stitchedFrom: sourceItem.stitchedFrom || (clone.rawEntry ? '世界书' : '预设'),
            rawPrompt,
            rawOrderEntry: {
                identifier: newId,
                enabled: clone.enabled !== false,
            },
        };
    } else {
        // 目标是世界书：生成绝对唯一的数字 uid（含批量 reservedIds，彻底杜绝多选保存互相覆盖！）
        const existingUids = new Set(targetDraft.items.map(i => Number(i.uid)).filter(Number.isFinite));
        for (const k of Object.keys(targetDraft.rawContainer?.entries ?? {})) {
            if (Number.isFinite(Number(k))) existingUids.add(Number(k));
        }
        if (reservedIds instanceof Set) {
            for (const rid of reservedIds) {
                if (Number.isFinite(Number(rid))) existingUids.add(Number(rid));
            }
        }
        let nextUid = existingUids.size > 0 ? Math.max(...existingUids) + 1 : 0;
        while (existingUids.has(nextUid)) nextUid++;
        if (reservedIds instanceof Set) reservedIds.add(nextUid);

        const keys = typeof clone.keyText === 'string'
            ? clone.keyText.split(',').map(s => s.trim()).filter(Boolean)
            : [];
        const isFromPreset = !clone.rawEntry;
        const constant = isFromPreset ? true : Boolean(clone.constant);
        const roleNum = clone.role === 'user' ? 1 : clone.role === 'assistant' ? 2 : 0;

        const baseEntry = clone.rawEntry
            ? { ...clone.rawEntry }
            : {
                uid: nextUid,
                key: keys,
                keysecondary: [],
                comment: clone.name || '缝合条目',
                content: clone.content || '',
                constant,
                vectorized: false,
                selective: true,
                selectiveLogic: 0,
                addMemo: true,
                order: 100,
                position: 0,
                disable: clone.enabled === false,
                excludeRecursion: false,
                preventRecursion: false,
                delayUntilRecursion: false,
                probability: 100,
                useProbability: true,
                depth: Number(clone.injection_depth ?? clone.depth ?? 4),
                group: '',
                groupOverride: false,
                groupWeight: 100,
                scanDepth: null,
                caseSensitive: null,
                matchWholeWords: null,
                useGroupScoring: null,
                automationId: '',
                role: roleNum,
                sticky: 0,
                cooldown: 0,
                delay: 0,
                displayIndex: nextUid,
            };

        baseEntry.uid = nextUid;
        baseEntry.comment = String(clone.name || '缝合条目');
        baseEntry.content = String(clone.content ?? '');
        baseEntry.disable = clone.enabled === false;
        baseEntry.key = keys;
        baseEntry.constant = constant;
        baseEntry.role = roleNum;

        return {
            uid: String(nextUid),
            name: baseEntry.comment,
            content: baseEntry.content,
            role: clone.role || 'system',
            enabled: !baseEntry.disable,
            marker: false,
            keyText: keys.join(', '),
            constant,
            position: Number(baseEntry.position ?? 0),
            depth: Number(baseEntry.depth ?? 4),
            order: Number(baseEntry.order ?? 100),
            groupId: null,
            stitchedFrom: sourceItem.stitchedFrom || (isFromPreset ? '预设' : '世界书'),
            rawEntry: baseEntry,
        };
    }
}

// 保存草稿并立即热更新酒馆界面与柏宝箱状态（无需退出刷新！）
export async function saveDraftImmediate(draft) {
    if (!draft) return false;
    if (draft.kind === 'preset') {
        return savePresetDraftImmediate(draft);
    } else {
        return saveWorldInfoDraftImmediate(draft);
    }
}

async function savePresetDraftImmediate(draft) {
    const { script, openai, presetManager } = await getStModules();
    const { oai_settings, openai_settings, openai_setting_names, promptManager } = openai;
    const presetName = draft.targetName;

    // 优先以内存中最新的完整预设对象作为底稿，只覆盖我们修改的 prompts / prompt_order / extensions，绝不丢失其他参数
    const cacheIdx = openai_setting_names?.[presetName];
    const pm = presetManager.getPresetManager?.('openai');
    const latestBase = (cacheIdx !== undefined && openai_settings?.[cacheIdx] && typeof openai_settings[cacheIdx] === 'object')
        ? structuredClone(openai_settings[cacheIdx])
        : (pm?.getCompletionPresetByName?.(presetName)
            ? structuredClone(pm.getCompletionPresetByName(presetName))
            : structuredClone(draft.rawContainer || {}));

    const rawPreset = {
        ...structuredClone(draft.rawContainer || {}),
        ...latestBase,
        prompts: structuredClone(draft.rawContainer?.prompts ?? latestBase.prompts ?? []),
        prompt_order: structuredClone(draft.rawContainer?.prompt_order ?? latestBase.prompt_order ?? []),
        extensions: structuredClone(draft.rawContainer?.extensions ?? latestBase.extensions ?? {}),
    };

    // 1. 构建更新后的 prompts 列表与 prompt_order
    const existingPromptMap = new Map();
    for (const p of Array.isArray(rawPreset.prompts) ? rawPreset.prompts : []) {
        if (p?.identifier) existingPromptMap.set(String(p.identifier), p);
    }

    const newOrder = [];
    for (const item of draft.items) {
        const id = String(item.uid);
        const basePrompt = existingPromptMap.get(id) || item.rawPrompt || { identifier: id };
        const updatedPrompt = {
            ...basePrompt,
            identifier: id,
            name: item.name,
            content: item.content,
            role: item.role || basePrompt.role || 'system',
            injection_position: Number(item.injection_position ?? basePrompt.injection_position ?? 0),
            injection_depth: Number(item.injection_depth ?? basePrompt.injection_depth ?? 4),
        };
        existingPromptMap.set(id, updatedPrompt);

        const baseOrderEntry = item.rawOrderEntry || { identifier: id };
        newOrder.push({
            ...baseOrderEntry,
            identifier: id,
            enabled: item.enabled !== false,
        });
    }

    rawPreset.prompts = Array.from(existingPromptMap.values());

    if (!Array.isArray(rawPreset.prompt_order) || rawPreset.prompt_order.length === 0) {
        rawPreset.prompt_order = [{ character_id: 100001, order: structuredClone(newOrder) }];
    } else {
        for (const block of rawPreset.prompt_order) {
            if (block && typeof block === 'object') {
                block.order = structuredClone(newOrder);
            }
        }
    }

    // 2. 构建并写入柏宝箱分组状态 (baibaiToolkit.presetPromptGroups)
    const usedGroupIds = new Set();
    const groupPromptsMap = {};
    for (const item of draft.items) {
        if (item.groupId && draft.groups.some(g => g.id === item.groupId)) {
            groupPromptsMap[item.uid] = { groupId: item.groupId };
            usedGroupIds.add(item.groupId);
        }
    }
    const normalizedGroups = draft.groups
        .filter(g => g?.id && usedGroupIds.has(g.id))
        .map((g, idx) => ({
            id: String(g.id),
            name: String(g.name || '未命名分组'),
            order: idx,
            collapsed: Boolean(g.collapsed),
            enabled: g.enabled !== false,
        }));

    const baibaiGroupPayload = {
        version: 1,
        groups: normalizedGroups,
        prompts: groupPromptsMap,
    };

    rawPreset.extensions = rawPreset.extensions && typeof rawPreset.extensions === 'object'
        ? rawPreset.extensions
        : {};
    setObjectPath(rawPreset.extensions, BAIBAI_GROUP_PATH, baibaiGroupPayload);

    // 3. 优先通过 SillyTavern 原生 PresetManager.savePreset 落盘（同步更新 ST 内部缓存与磁盘）
    if (pm && typeof pm.savePreset === 'function') {
        await pm.savePreset(presetName, rawPreset, { skipUpdate: true });
    } else {
        const res = await fetch('/api/presets/save', {
            method: 'POST',
            headers: script.getRequestHeaders(),
            body: JSON.stringify({
                apiId: 'openai',
                name: presetName,
                preset: rawPreset,
            }),
        });
        if (!res.ok) {
            throw new Error(`保存预设 "${presetName}" 失败 (${res.status})`);
        }
    }

    // 4. 原地同步更新 openai_settings 内存缓存（确保之后切到该预设立刻读到最新版本，无需重进酒馆！）
    if (cacheIdx !== undefined && Array.isArray(openai_settings)) {
        const snapshot = structuredClone(rawPreset);
        if (openai_settings[cacheIdx] && typeof openai_settings[cacheIdx] === 'object') {
            Object.assign(openai_settings[cacheIdx], snapshot);
        } else {
            openai_settings[cacheIdx] = snapshot;
        }
    }

    // 5. 若保存的是当前正在使用的预设，直接热更新内存 + 通知柏宝箱重置分组缓存 + 重渲染列表（不发假切换事件，绝不卡死切预设！）
    if (oai_settings?.preset_settings_openai === presetName) {
        const clonedPrompts = structuredClone(rawPreset.prompts);
        const clonedOrder = structuredClone(rawPreset.prompt_order);
        const clonedExt = structuredClone(rawPreset.extensions);

        oai_settings.prompts = clonedPrompts;
        oai_settings.prompt_order = clonedOrder;
        oai_settings.extensions = clonedExt;

        if (promptManager) {
            if (promptManager.serviceSettings && promptManager.serviceSettings !== oai_settings) {
                promptManager.serviceSettings.prompts = clonedPrompts;
                promptManager.serviceSettings.prompt_order = clonedOrder;
                promptManager.serviceSettings.extensions = clonedExt;
            } else {
                promptManager.serviceSettings = oai_settings;
            }
            if (promptManager.activeCharacter && typeof promptManager.removePromptOrderForCharacter === 'function' && typeof promptManager.addPromptOrderForCharacter === 'function') {
                promptManager.removePromptOrderForCharacter(promptManager.activeCharacter);
                promptManager.addPromptOrderForCharacter(promptManager.activeCharacter, structuredClone(newOrder));
            }
            promptManager.sanitizeServiceSettings?.();

            const counts = promptManager.tokenHandler?.getCounts?.();
            if (counts && typeof counts === 'object') {
                for (const item of draft.items) {
                    if (!(item.uid in counts)) counts[item.uid] = null;
                }
            }
        }

        // 通知柏宝箱清掉当前预设的旧分组内存缓存（传空 data 不会折叠分组，且不干扰切换优化器）
        if (script.eventSource && script.event_types?.OAI_PRESET_IMPORT_READY) {
            await script.eventSource.emit(script.event_types.OAI_PRESET_IMPORT_READY, {
                presetName,
                data: {},
            });
        }

        // 立即重渲染酒馆/柏宝箱预设列表
        if (typeof promptManager?.renderPromptManagerListItems === 'function') {
            await promptManager.renderPromptManagerListItems();
        } else if (typeof promptManager?.render === 'function') {
            promptManager.render(false);
        }

        // 静默保存 settings（catch 掉无关的 persona 报错）
        if (typeof script.saveSettings === 'function') {
            try {
                await script.saveSettings();
            } catch (e) {
                console.debug('[Stitcher] saveSettings warning ignored:', e);
            }
        }
    }

    draft.rawContainer = structuredClone(rawPreset);
    draft.dirty = false;
    return true;
}

async function saveWorldInfoDraftImmediate(draft) {
    const { script, worldInfo } = await getStModules();
    const worldName = draft.targetName;
    const rawData = structuredClone(draft.rawContainer || { entries: {} });
    const newEntries = {};
    const usedUids = new Set();

    draft.items.forEach((item, index) => {
        let uidNum = Number.isFinite(Number(item.uid)) ? Number(item.uid) : index;
        // 最终防撞兜底：绝不允许同 uid 互相覆盖！
        while (usedUids.has(uidNum)) {
            uidNum += 1;
        }
        usedUids.add(uidNum);
        item.uid = String(uidNum);
        const keys = typeof item.keyText === 'string'
            ? item.keyText.split(',').map(s => s.trim()).filter(Boolean)
            : [];
        const roleNum = item.role === 'user' ? 1 : item.role === 'assistant' ? 2 : 0;

        const entryObj = {
            ...(item.rawEntry || {}),
            uid: uidNum,
            comment: item.name,
            content: item.content,
            key: keys,
            constant: Boolean(item.constant),
            disable: item.enabled === false,
            position: Number(item.position ?? item.rawEntry?.position ?? 0),
            depth: Number(item.depth ?? item.rawEntry?.depth ?? 4),
            order: Number(item.order ?? item.rawEntry?.order ?? 100),
            role: roleNum,
            displayIndex: index,
        };

        newEntries[uidNum] = entryObj;
        if (typeof worldInfo.setWIOriginalDataValue === 'function') {
            worldInfo.setWIOriginalDataValue(rawData, uidNum, 'content', entryObj.content);
            worldInfo.setWIOriginalDataValue(rawData, uidNum, 'comment', entryObj.comment);
        }
    });

    rawData.entries = newEntries;

    // 立即写盘并更新世界书缓存
    await worldInfo.saveWorldInfo(worldName, rawData, true);

    // 如果世界书编辑面板当前正打开着这本世界书，立即热刷新列表显示
    const editorSelect = document.getElementById('world_editor_select');
    if (editorSelect instanceof HTMLSelectElement && editorSelect.selectedIndex >= 0) {
        const currentOpenName = editorSelect.options[editorSelect.selectedIndex]?.text || '';
        if (currentOpenName === worldName && typeof window.$ === 'function') {
            window.$(editorSelect).trigger('change');
        }
    }

    if (script.eventSource && script.event_types?.WORLDINFO_UPDATED) {
        await script.eventSource.emit(script.event_types.WORLDINFO_UPDATED, worldName, rawData);
    }

    draft.rawContainer = structuredClone(rawData);
    draft.dirty = false;
    return true;
}
