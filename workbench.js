// 预设/世界书缝合工作台 - 记忆上次页面、整组拖拽缝合、明确分栏保存、批量不撞UID、极简配色

import {
    cloneItemForTargetDraft,
    generateUuid,
    getAvailablePresetNames,
    getAvailableWorldNames,
    getStModules,
    loadPresetDraft,
    loadWorldInfoDraft,
    saveDraftImmediate,
} from './dataAdapter.js';

const STORAGE_KEY = 'st_stitcher_workbench_state_v1';

const escapeHtml = (str) => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const truncate = (str, len = 12) => {
    const s = String(str || '').trim();
    return s.length > len ? s.slice(0, len) + '…' : s;
};

function detectLightTheme() {
    try {
        const bodyStyle = getComputedStyle(document.body);
        const parseRgb = (str) => {
            const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            if (!m) return null;
            return (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]));
        };
        const textLum = parseRgb(bodyStyle.color);
        if (textLum !== null) return textLum < 128;
        const bgLum = parseRgb(bodyStyle.backgroundColor);
        if (bgLum !== null) return bgLum > 140;
    } catch {}
    return false;
}

function readSavedUiState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

function writeSavedUiState(state) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
}

export class StitcherWorkbench {
    constructor() {
        this.isOpen = false;
        this.overlayEl = null;
        this.modalEl = null;
        this.indicatorEl = null;
        this.indicatorPillEl = null;
        this.themePreference = null; // 'light' | 'dark' | null

        this.panes = {
            left: this.createEmptyPaneState('left'),
            right: this.createEmptyPaneState('right'),
        };

        this.presetList = [];
        this.worldList = [];
        this.defaultPreset = '';

        // 零卡顿拖拽引擎状态（支持单条 / 多选N条 / 整个柏宝箱分组！）
        this.drag = {
            active: false,
            pending: false,
            dragType: 'items', // 'items' | 'group'
            dragGroup: null,   // { id, name, enabled, collapsed }
            pointerType: 'mouse',
            pointerId: null,
            longPressTimer: null,
            startX: 0,
            startY: 0,
            lastX: 0,
            lastY: 0,
            sourcePaneId: null,
            items: [],
            ghostEl: null,
            dropPlan: null,
            rafId: null,
            autoScrollRafId: null,
        };

        this.pickSlotMode = {
            active: false,
            sourcePaneId: null,
            items: [],
        };

        this.boundKeydown = (e) => this.onKeydown(e);
        this.boundMouseMove = (e) => this.onMouseMove(e);
        this.boundMouseUp = (e) => this.onDragEnd(e);
        this.boundTouchMove = (e) => this.onTouchMove(e);
        this.boundTouchEnd = (e) => this.onDragEnd(e);
        this.boundContextMenu = (e) => {
            if (this.drag.pending || this.drag.active) e.preventDefault();
        };
    }

    createEmptyPaneState(id) {
        return {
            id,
            kind: 'preset',
            targetName: '',
            draft: null,
            loading: false,
            searchQuery: '',
            multiSelectMode: false,
            selectedUids: new Set(),
            expandedModeMap: new Map(),
            collapsedGroups: new Set(),
            dom: {},
        };
    }

    persistUiState() {
        const saved = {
            theme: this.themePreference,
            left: {
                kind: this.panes.left.kind,
                targetName: this.panes.left.targetName,
                collapsedGroups: Array.from(this.panes.left.collapsedGroups),
            },
            right: {
                kind: this.panes.right.kind,
                targetName: this.panes.right.targetName,
                collapsedGroups: Array.from(this.panes.right.collapsedGroups),
            },
        };
        writeSavedUiState(saved);
    }

    async open(initialOptions = {}) {
        if (this.isOpen) return;
        this.isOpen = true;

        await this.refreshResourceLists();

        const saved = readSavedUiState();
        this.themePreference = saved?.theme || null;

        this.panes.left = this.createEmptyPaneState('left');
        this.panes.right = this.createEmptyPaneState('right');

        // 优先保持上次打开的页面样子；仅当显式强制指定(如设置页三个快捷按钮)或首次无缓存时采用默认
        const useForce = Boolean(initialOptions.forceKinds);
        const leftKind = useForce
            ? (initialOptions.leftKind || 'preset')
            : (saved?.left?.kind || initialOptions.leftKind || 'preset');
        const rightKind = useForce
            ? (initialOptions.rightKind || 'worldinfo')
            : (saved?.right?.kind || initialOptions.rightKind || 'worldinfo');

        this.panes.left.kind = leftKind;
        this.panes.right.kind = rightKind;

        this.buildModalDom();
        document.body.appendChild(this.overlayEl);
        document.addEventListener('keydown', this.boundKeydown, true);

        const resolveTarget = (side, kind) => {
            const list = kind === 'preset' ? this.presetList : this.worldList;
            const prevName = saved?.[side]?.kind === kind ? saved?.[side]?.targetName : '';
            if (prevName && list.includes(prevName)) {
                return prevName;
            }
            // 世界书不再自动选当前酒馆展开的世界书，首次留空让用户自己选！
            if (kind === 'worldinfo') {
                return '';
            }
            // 预设栏首次打开默认展示当前激活预设
            if (side === 'left') {
                return this.defaultPreset || list[0] || '';
            }
            return list.find(n => n !== (this.defaultPreset || list[0])) || this.defaultPreset || list[0] || '';
        };

        const leftTarget = resolveTarget('left', leftKind);
        const rightTarget = resolveTarget('right', rightKind);

        await Promise.all([
            this.loadPaneTarget('left', leftKind, leftTarget, {
                savedCollapsed: saved?.left?.kind === leftKind && saved?.left?.targetName === leftTarget
                    ? saved?.left?.collapsedGroups
                    : null,
            }),
            this.loadPaneTarget('right', rightKind, rightTarget, {
                savedCollapsed: saved?.right?.kind === rightKind && saved?.right?.targetName === rightTarget
                    ? saved?.right?.collapsedGroups
                    : null,
            }),
        ]);
        this.persistUiState();
    }

    async refreshResourceLists() {
        const [presets, worlds] = await Promise.all([
            getAvailablePresetNames(),
            getAvailableWorldNames(),
        ]);
        this.presetList = presets.list;
        this.defaultPreset = presets.current;
        this.worldList = worlds.list;
    }

    hasAnyDirty() {
        return Boolean(this.panes.left.draft?.dirty || this.panes.right.draft?.dirty);
    }

    buildModalDom() {
        const isLight = this.themePreference ? this.themePreference === 'light' : detectLightTheme();
        const overlay = document.createElement('div');
        overlay.className = `st-stitcher-overlay${isLight ? ' is-light' : ''}`;
        overlay.addEventListener('mousedown', (e) => {
            if (e.target === overlay) this.requestClose();
        });

        const modal = document.createElement('div');
        modal.className = 'st-stitcher-modal';
        modal.innerHTML = `
            <div class="st-stitcher-topbar">
                <div class="st-stitcher-title-wrap">
                    <span class="st-stitcher-title-icon"><i class="fa-solid fa-scissors"></i></span>
                    <span class="st-stitcher-title-text">预设 / 世界书缝合</span>
                    <span class="st-stitcher-dirty-dot" data-role="dirty-badge" style="display:none;">有未保存修改</span>
                </div>
                <div class="st-stitcher-top-actions">
                    <button type="button" class="st-stitcher-btn compact" data-action="cancel-pick" style="display:none; border-color:var(--ss-insert); color:var(--ss-insert);">
                        <i class="fa-solid fa-xmark"></i> 取消插入
                    </button>
                    <button type="button" class="st-stitcher-btn compact icon-only" data-action="toggle-theme" title="切换明暗配色">
                        <i class="fa-solid ${isLight ? 'fa-moon' : 'fa-sun'}"></i>
                    </button>
                    <button type="button" class="st-stitcher-btn compact icon-only" data-action="refresh-lists" title="刷新列表">
                        <i class="fa-solid fa-rotate"></i>
                    </button>
                    <button type="button" class="st-stitcher-btn compact danger" data-action="close">
                        <i class="fa-solid fa-right-from-bracket"></i><span>退出</span>
                    </button>
                </div>
            </div>
            <div class="st-stitcher-workbench">
                <div class="st-stitcher-pane" data-pane="left"></div>
                <div class="st-stitcher-pane" data-pane="right"></div>
            </div>
        `;

        const indicator = document.createElement('div');
        indicator.className = 'st-stitcher-insert-indicator';
        indicator.innerHTML = `<div class="st-stitcher-insert-pill"></div>`;
        overlay.appendChild(modal);
        overlay.appendChild(indicator);

        this.overlayEl = overlay;
        this.modalEl = modal;
        this.indicatorEl = indicator;
        this.indicatorPillEl = indicator.querySelector('.st-stitcher-insert-pill');

        modal.querySelector('[data-action="close"]').addEventListener('click', () => this.requestClose());
        modal.querySelector('[data-action="cancel-pick"]').addEventListener('click', () => this.exitPickSlotMode());
        modal.querySelector('[data-action="toggle-theme"]').addEventListener('click', (e) => {
            const nowLight = overlay.classList.toggle('is-light');
            this.themePreference = nowLight ? 'light' : 'dark';
            const icon = e.currentTarget.querySelector('i');
            if (icon) icon.className = `fa-solid ${nowLight ? 'fa-moon' : 'fa-sun'}`;
            this.persistUiState();
        });
        modal.querySelector('[data-action="refresh-lists"]').addEventListener('click', async () => {
            await this.refreshResourceLists();
            this.renderPaneHeader('left');
            this.renderPaneHeader('right');
            window.toastr?.info?.('已刷新预设与世界书列表');
        });

        this.initPaneSkeleton('left', modal.querySelector('[data-pane="left"]'));
        this.initPaneSkeleton('right', modal.querySelector('[data-pane="right"]'));
    }

    initPaneSkeleton(paneId, paneEl) {
        paneEl.innerHTML = `
            <div class="st-stitcher-pane-header">
                <div class="st-stitcher-pane-row">
                    <div class="st-stitcher-type-switch">
                        <button type="button" class="st-stitcher-type-btn" data-kind="preset">预设</button>
                        <button type="button" class="st-stitcher-type-btn" data-kind="worldinfo">世界书</button>
                    </div>
                    <select class="st-stitcher-select" data-role="target-select"></select>
                    <button type="button" class="st-stitcher-btn compact primary" data-action="save-pane" disabled>
                        <i class="fa-solid fa-floppy-disk"></i><span data-role="save-pane-label">保存</span>
                    </button>
                </div>
                <div class="st-stitcher-pane-row">
                    <div class="st-stitcher-search-wrap">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <input type="text" class="st-stitcher-search-input" data-role="search" placeholder="搜索名称或提示词..." autocomplete="off">
                    </div>
                    <button type="button" class="st-stitcher-btn compact" data-action="toggle-multiselect" title="开启/退出多选模式">
                        <i class="fa-solid fa-list-check"></i><span>多选</span>
                    </button>
                    <button type="button" class="st-stitcher-btn compact icon-only" data-action="new-group" title="新建柏宝箱分组" style="display:none;">
                        <i class="fa-solid fa-folder-plus"></i>
                    </button>
                    <button type="button" class="st-stitcher-btn compact icon-only" data-action="expand-groups" title="展开/收起全部分组" style="display:none;">
                        <i class="fa-solid fa-folder-open"></i>
                    </button>
                </div>
            </div>
            <div class="st-stitcher-selection-bar" data-role="selection-bar" style="display:none;">
                <span data-role="selection-count">已选 0 条</span>
                <div class="st-stitcher-selection-actions">
                    <button type="button" class="st-stitcher-btn compact" data-action="select-all">全选</button>
                    <button type="button" class="st-stitcher-btn compact" data-action="pick-slot-stitch" style="border-color:var(--ss-insert);color:var(--ss-insert);">
                        <i class="fa-solid fa-arrows-left-right"></i> 点选插入
                    </button>
                    <button type="button" class="st-stitcher-btn compact danger" data-action="delete-selected">删除</button>
                    <button type="button" class="st-stitcher-btn compact" data-action="exit-multiselect">完成</button>
                </div>
            </div>
            <div class="st-stitcher-list-scroll" data-role="list-scroll"></div>
        `;

        const pane = this.panes[paneId];
        pane.dom = {
            root: paneEl,
            typeBtns: paneEl.querySelectorAll('.st-stitcher-type-btn'),
            select: paneEl.querySelector('[data-role="target-select"]'),
            search: paneEl.querySelector('[data-role="search"]'),
            multiBtn: paneEl.querySelector('[data-action="toggle-multiselect"]'),
            newGroupBtn: paneEl.querySelector('[data-action="new-group"]'),
            expandGroupsBtn: paneEl.querySelector('[data-action="expand-groups"]'),
            savePaneBtn: paneEl.querySelector('[data-action="save-pane"]'),
            savePaneLabel: paneEl.querySelector('[data-role="save-pane-label"]'),
            selectionBar: paneEl.querySelector('[data-role="selection-bar"]'),
            selectionCount: paneEl.querySelector('[data-role="selection-count"]'),
            listScroll: paneEl.querySelector('[data-role="list-scroll"]'),
        };

        pane.dom.typeBtns.forEach(btn => {
            btn.addEventListener('click', async () => {
                const nextKind = btn.dataset.kind;
                if (pane.kind === nextKind) return;
                if (!(await this.confirmBeforeSwitchingPane(paneId))) return;
                // 切到世界书默认不自动选；切到预设默认当前激活预设
                const first = nextKind === 'preset' ? (this.defaultPreset || this.presetList[0] || '') : '';
                await this.loadPaneTarget(paneId, nextKind, first);
                this.persistUiState();
            });
        });

        pane.dom.select.addEventListener('change', async () => {
            const nextName = pane.dom.select.value;
            if (nextName === pane.targetName) return;
            if (!(await this.confirmBeforeSwitchingPane(paneId))) {
                pane.dom.select.value = pane.targetName;
                return;
            }
            await this.loadPaneTarget(paneId, pane.kind, nextName);
            this.persistUiState();
        });

        let searchTimer = null;
        pane.dom.search.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                pane.searchQuery = pane.dom.search.value.trim().toLowerCase();
                this.renderPaneList(paneId);
            }, 150);
        });

        pane.dom.multiBtn.addEventListener('click', () => {
            pane.multiSelectMode = !pane.multiSelectMode;
            if (!pane.multiSelectMode) {
                pane.selectedUids.clear();
                if (this.pickSlotMode.active && this.pickSlotMode.sourcePaneId === paneId) {
                    this.exitPickSlotMode();
                }
            }
            pane.dom.multiBtn.classList.toggle('is-active', pane.multiSelectMode);
            this.renderPaneList(paneId);
        });

        pane.dom.newGroupBtn.addEventListener('click', () => this.createBaiBaiGroup(paneId));
        pane.dom.savePaneBtn.addEventListener('click', () => this.savePane(paneId));

        pane.dom.expandGroupsBtn.addEventListener('click', () => {
            if (!pane.draft || pane.kind !== 'preset' || pane.draft.groups.length === 0) return;
            const anyCollapsed = pane.draft.groups.some(g => pane.collapsedGroups.has(g.id));
            if (anyCollapsed) pane.collapsedGroups.clear();
            else pane.draft.groups.forEach(g => pane.collapsedGroups.add(g.id));
            this.renderPaneList(paneId);
            this.persistUiState();
        });

        paneEl.querySelector('[data-action="select-all"]').addEventListener('click', () => {
            if (!pane.draft) return;
            const visible = this.getFilteredItems(pane);
            const allSelected = visible.length > 0 && visible.every(i => pane.selectedUids.has(i.uid));
            if (allSelected) visible.forEach(i => pane.selectedUids.delete(i.uid));
            else visible.forEach(i => pane.selectedUids.add(i.uid));
            this.syncSelectionVisuals(paneId);
        });

        paneEl.querySelector('[data-action="exit-multiselect"]').addEventListener('click', () => {
            pane.multiSelectMode = false;
            pane.selectedUids.clear();
            pane.dom.multiBtn.classList.remove('is-active');
            this.exitPickSlotMode();
            this.renderPaneList(paneId);
        });

        paneEl.querySelector('[data-action="delete-selected"]').addEventListener('click', () => {
            if (!pane.draft || pane.selectedUids.size === 0) return;
            pane.draft.items = pane.draft.items.filter(item => !pane.selectedUids.has(item.uid) || item.marker);
            pane.selectedUids.clear();
            this.markDirty(paneId);
            this.renderPaneList(paneId);
            window.toastr?.info?.('已从草稿移除选中条目（系统标记保留），点保存生效');
        });

        paneEl.querySelector('[data-action="pick-slot-stitch"]').addEventListener('click', () => {
            this.enterPickSlotMode(paneId);
        });

        this.bindListDelegation(paneId, pane.dom.listScroll);
    }

    bindListDelegation(paneId, container) {
        // 1A. 鼠标端：按住条目名字 OR 按住柏宝箱分组手柄/标题都能直接拖！
        container.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button, input, textarea, select')) return;

            const groupHeader = e.target.closest('.st-stitcher-group-header');
            if (groupHeader) {
                const groupId = groupHeader.dataset.groupId;
                if (groupId) {
                    e.preventDefault();
                    this.startMouseGroupDragCandidate(paneId, groupId, e);
                }
                return;
            }

            const dragZone = e.target.closest('.st-stitcher-drag-zone');
            if (!dragZone) return;
            const uid = dragZone.closest('.st-stitcher-item')?.dataset?.uid;
            if (!uid) return;
            e.preventDefault();
            this.startMouseDragCandidate(paneId, uid, e);
        });

        // 1B. 手机触屏端：支持拖动单条/多选条目，也支持直接拖动整个柏宝箱分组！
        container.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) return;
            if (e.target.closest('button, input, textarea, select')) return;

            const groupHeader = e.target.closest('.st-stitcher-group-header');
            if (groupHeader) {
                const groupId = groupHeader.dataset.groupId;
                if (groupId) {
                    const isGrip = Boolean(e.target.closest('.st-stitcher-group-drag-handle'));
                    this.startTouchGroupDragCandidate(paneId, groupId, e, isGrip);
                }
                return;
            }

            const dragZone = e.target.closest('.st-stitcher-drag-zone');
            if (!dragZone) return;
            const uid = dragZone.closest('.st-stitcher-item')?.dataset?.uid;
            if (!uid) return;
            const isGripImmediate = Boolean(e.target.closest('.st-stitcher-grip-icon'));
            this.startTouchDragCandidate(paneId, uid, e, isGripImmediate);
        }, { passive: false });

        container.addEventListener('contextmenu', (e) => {
            if (e.target.closest('.st-stitcher-drag-zone, .st-stitcher-group-header')) {
                e.preventDefault();
            }
        });

        // 2. 点击事件委托
        container.addEventListener('click', async (e) => {
            const pickSlot = e.target.closest('.st-stitcher-pick-slot');
            if (pickSlot && this.pickSlotMode.active) {
                e.stopPropagation();
                await this.executeInsertAtPosition(
                    this.pickSlotMode.sourcePaneId,
                    this.pickSlotMode.items,
                    pickSlot.dataset.paneId,
                    Number(pickSlot.dataset.insertIndex),
                    pickSlot.dataset.groupId || null,
                );
                this.exitPickSlotMode();
                return;
            }

            const groupHeader = e.target.closest('.st-stitcher-group-header');
            if (groupHeader) {
                // 点到分组拖拽手柄不触发折叠
                if (e.target.closest('.st-stitcher-group-drag-handle')) return;
                const groupId = groupHeader.dataset.groupId;
                const actionBtn = e.target.closest('[data-group-action]');
                if (actionBtn) {
                    e.stopPropagation();
                    this.handleGroupAction(paneId, groupId, actionBtn.dataset.groupAction);
                    return;
                }
                const pane = this.panes[paneId];
                if (pane.collapsedGroups.has(groupId)) pane.collapsedGroups.delete(groupId);
                else pane.collapsedGroups.add(groupId);
                this.renderPaneList(paneId);
                this.persistUiState();
                return;
            }

            const checkDot = e.target.closest('.st-stitcher-check-dot');
            if (checkDot) {
                this.toggleSelectUid(paneId, checkDot.dataset.uid);
                return;
            }

            const btn = e.target.closest('[data-item-action]');
            if (btn) {
                const itemEl = btn.closest('.st-stitcher-item');
                const uid = itemEl?.dataset?.uid;
                if (!uid) return;
                const action = btn.dataset.itemAction;

                if (action === 'expand') {
                    this.toggleItemDetailMode(paneId, uid, itemEl, 'view');
                } else if (action === 'edit') {
                    this.toggleItemDetailMode(paneId, uid, itemEl, 'edit');
                } else if (action === 'toggle-enable') {
                    this.toggleItemEnabled(paneId, uid, itemEl, btn);
                } else if (action === 'delete') {
                    this.deleteSingleItem(paneId, uid);
                }
                return;
            }

            const dragZone = e.target.closest('.st-stitcher-drag-zone');
            if (dragZone && this.panes[paneId].multiSelectMode && !this.drag.active) {
                const uid = dragZone.closest('.st-stitcher-item')?.dataset?.uid;
                if (uid) this.toggleSelectUid(paneId, uid);
            }
        });

        // 3. 原地编辑输入委托
        container.addEventListener('input', (e) => {
            const target = e.target;
            const itemEl = target.closest('.st-stitcher-item');
            if (!itemEl) return;
            const uid = itemEl.dataset.uid;
            const pane = this.panes[paneId];
            const item = pane.draft?.items.find(i => i.uid === uid);
            if (!item) return;

            const field = target.dataset.field;
            if (!field) return;

            if (field === 'name') {
                item.name = target.value;
                const nameSpan = itemEl.querySelector('.st-stitcher-item-name');
                if (nameSpan) nameSpan.textContent = item.name || '未命名条目';
            } else if (field === 'content') {
                item.content = target.value;
            } else if (field === 'keyText') {
                item.keyText = target.value;
            } else if (field === 'injection_depth' || field === 'depth' || field === 'order') {
                item[field] = Number(target.value) || 0;
            }
            this.markDirty(paneId);
        });

        container.addEventListener('change', (e) => {
            const target = e.target;
            const itemEl = target.closest('.st-stitcher-item');
            if (!itemEl) return;
            const uid = itemEl.dataset.uid;
            const pane = this.panes[paneId];
            const item = pane.draft?.items.find(i => i.uid === uid);
            if (!item) return;

            const field = target.dataset.field;
            if (!field) return;

            if (field === 'role') {
                item.role = target.value;
            } else if (field === 'constant') {
                item.constant = target.checked;
            } else if (field === 'position' || field === 'injection_position') {
                item[field] = Number(target.value) || 0;
            } else if (field === 'groupId') {
                item.groupId = target.value || null;
                this.markDirty(paneId);
                this.renderPaneList(paneId);
                return;
            }
            this.markDirty(paneId);
        });
    }

    toggleSelectUid(paneId, uid) {
        const pane = this.panes[paneId];
        if (pane.selectedUids.has(uid)) pane.selectedUids.delete(uid);
        else pane.selectedUids.add(uid);
        this.syncSelectionVisuals(paneId);
    }

    async loadPaneTarget(paneId, kind, targetName, { savedCollapsed = null } = {}) {
        const pane = this.panes[paneId];
        pane.kind = kind;
        pane.targetName = targetName || '';
        pane.multiSelectMode = false;
        pane.selectedUids.clear();
        pane.expandedModeMap.clear();
        pane.collapsedGroups.clear();
        pane.searchQuery = '';
        if (pane.dom.search) pane.dom.search.value = '';
        pane.dom.multiBtn?.classList.remove('is-active');

        this.renderPaneHeader(paneId);

        if (!targetName) {
            pane.draft = null;
            pane.dom.listScroll.innerHTML = `<div class="st-stitcher-empty">请在上方选择一个${kind === 'preset' ? '预设' : '世界书'}</div>`;
            this.syncDirtyBadges();
            return;
        }

        pane.loading = true;
        pane.dom.listScroll.innerHTML = `<div class="st-stitcher-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在加载 ${escapeHtml(targetName)}...</div>`;

        try {
            pane.draft = kind === 'preset'
                ? await loadPresetDraft(targetName)
                : await loadWorldInfoDraft(targetName);

            if (pane.kind === 'preset' && Array.isArray(pane.draft.groups)) {
                if (Array.isArray(savedCollapsed)) {
                    const validIds = new Set(pane.draft.groups.map(g => g.id));
                    savedCollapsed.forEach(gid => {
                        if (validIds.has(gid)) pane.collapsedGroups.add(gid);
                    });
                } else {
                    pane.draft.groups.forEach(g => {
                        if (g.collapsed) pane.collapsedGroups.add(g.id);
                    });
                }
            }
        } catch (err) {
            console.error('[Stitcher] Load failed:', err);
            pane.draft = null;
            pane.dom.listScroll.innerHTML = `<div class="st-stitcher-empty" style="color:var(--ss-danger);">加载失败：${escapeHtml(err?.message || String(err))}</div>`;
        } finally {
            pane.loading = false;
            this.renderPaneHeader(paneId);
            this.renderPaneList(paneId);
            this.syncDirtyBadges();
        }
    }

    renderPaneHeader(paneId) {
        const pane = this.panes[paneId];
        pane.dom.typeBtns.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.kind === pane.kind);
        });

        // 明确区分「保存预设」与「保存世界书」
        if (pane.dom.savePaneLabel) {
            pane.dom.savePaneLabel.textContent = pane.kind === 'preset' ? '保存预设' : '保存世界书';
        }

        const list = pane.kind === 'preset' ? this.presetList : this.worldList;
        const select = pane.dom.select;
        select.innerHTML = '';

        // 始终提供占位空项（尤其世界书不强行默认选中）
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = pane.kind === 'preset' ? '— 请选择预设 —' : '— 请选择世界书 —';
        select.appendChild(emptyOpt);

        list.forEach(name => {
            const opt = document.createElement('option');
            opt.value = name;
            const isCurPreset = pane.kind === 'preset' && name === this.defaultPreset;
            opt.textContent = isCurPreset ? `★ ${name}` : name;
            select.appendChild(opt);
        });

        select.value = (pane.targetName && list.includes(pane.targetName)) ? pane.targetName : '';

        const hasGroups = pane.kind === 'preset' && (pane.draft?.groups?.length || 0) > 0;
        pane.dom.newGroupBtn.style.display = pane.kind === 'preset' && pane.draft ? 'inline-flex' : 'none';
        pane.dom.expandGroupsBtn.style.display = hasGroups ? 'inline-flex' : 'none';
    }

    getFilteredItems(pane) {
        if (!pane.draft) return [];
        const q = pane.searchQuery;
        if (!q) return pane.draft.items;
        return pane.draft.items.filter(item =>
            item.name.toLowerCase().includes(q)
            || item.content.toLowerCase().includes(q)
            || (item.keyText && item.keyText.toLowerCase().includes(q)),
        );
    }

    renderPaneList(paneId) {
        const pane = this.panes[paneId];
        const container = pane.dom.listScroll;
        const prevScrollTop = container.scrollTop;

        if (!pane.draft) return;

        const items = pane.draft.items;
        const query = pane.searchQuery;
        const showPickSlots = this.pickSlotMode.active;
        const matchesQuery = (item) => {
            if (!query) return true;
            return item.name.toLowerCase().includes(query)
                || item.content.toLowerCase().includes(query)
                || (item.keyText && item.keyText.toLowerCase().includes(query));
        };

        const htmlParts = [];

        if (pane.kind === 'preset' && pane.draft.groups.length > 0 && !query) {
            const groupMap = new Map(pane.draft.groups.map(g => [g.id, g]));
            const blocks = [];
            const seenGroups = new Map();

            items.forEach((item, globalIndex) => {
                if (item.groupId && groupMap.has(item.groupId)) {
                    let block = seenGroups.get(item.groupId);
                    if (!block) {
                        block = {
                            type: 'group',
                            group: groupMap.get(item.groupId),
                            entries: [],
                            firstGlobalIndex: globalIndex,
                            lastGlobalIndex: globalIndex,
                        };
                        seenGroups.set(item.groupId, block);
                        blocks.push(block);
                    }
                    block.entries.push({ item, globalIndex });
                    block.lastGlobalIndex = globalIndex;
                } else {
                    blocks.push({ type: 'item', item, globalIndex });
                }
            });

            for (const g of pane.draft.groups) {
                if (!seenGroups.has(g.id)) {
                    blocks.push({
                        type: 'group',
                        group: g,
                        entries: [],
                        firstGlobalIndex: items.length,
                        lastGlobalIndex: items.length,
                    });
                }
            }

            if (showPickSlots) {
                htmlParts.push(this.renderPickSlotHtml(paneId, 0, '', '＋ 插入到最顶部'));
            }

            blocks.forEach((block, bIdx) => {
                const nextBlock = blocks[bIdx + 1];
                if (block.type === 'item') {
                    htmlParts.push(this.renderItemHtml(pane, block.item, block.globalIndex, ''));
                    if (showPickSlots) {
                        const nextName = nextBlock
                            ? (nextBlock.type === 'group' ? `分组「${truncate(nextBlock.group.name, 8)}」` : `「${truncate(nextBlock.item.name, 8)}」`)
                            : '末尾';
                        htmlParts.push(this.renderPickSlotHtml(
                            paneId,
                            block.globalIndex + 1,
                            '',
                            `＋ 插入到「${truncate(block.item.name, 8)}」与 ${nextName} 之间`,
                        ));
                    }
                } else {
                    htmlParts.push(this.renderGroupHtml(pane, block, showPickSlots));
                    if (showPickSlots) {
                        const afterIdx = block.entries.length > 0 ? block.lastGlobalIndex + 1 : items.length;
                        htmlParts.push(this.renderPickSlotHtml(
                            paneId,
                            afterIdx,
                            '',
                            `＋ 插入到分组「${truncate(block.group.name, 8)}」下方（组外）`,
                        ));
                    }
                }
            });
        } else {
            const visibleList = [];
            items.forEach((item, globalIndex) => {
                if (matchesQuery(item)) visibleList.push({ item, globalIndex });
            });

            if (visibleList.length === 0) {
                if (showPickSlots) {
                    htmlParts.push(this.renderPickSlotHtml(paneId, items.length, '', '＋ 点击插入到此处'));
                }
                htmlParts.push(`<div class="st-stitcher-empty">${query ? '没有匹配的条目' : '列表为空，可直接把条目或分组拖进来'}</div>`);
            } else {
                if (showPickSlots) {
                    htmlParts.push(this.renderPickSlotHtml(paneId, visibleList[0].globalIndex, '', '＋ 插入到最顶部'));
                }
                visibleList.forEach(({ item, globalIndex }, vIdx) => {
                    htmlParts.push(this.renderItemHtml(pane, item, globalIndex, ''));
                    if (showPickSlots) {
                        const next = visibleList[vIdx + 1];
                        const label = next
                            ? `＋ 插入到「${truncate(item.name, 8)}」与「${truncate(next.item.name, 8)}」之间`
                            : `＋ 插入到末尾`;
                        htmlParts.push(this.renderPickSlotHtml(paneId, globalIndex + 1, '', label));
                    }
                });
            }
        }

        container.innerHTML = htmlParts.join('');
        container.scrollTop = prevScrollTop;
        this.syncSelectionVisuals(paneId);
    }

    renderPickSlotHtml(paneId, insertIndex, groupId, label) {
        return `<div class="st-stitcher-pick-slot" data-pane-id="${paneId}" data-insert-index="${insertIndex}" data-group-id="${escapeHtml(groupId || '')}">${escapeHtml(label)}</div>`;
    }

    renderGroupHtml(pane, block, showPickSlots) {
        const g = block.group;
        const isCollapsed = pane.collapsedGroups.has(g.id);
        const entries = block.entries;
        const startIdx = entries.length > 0 ? entries[0].globalIndex : pane.draft.items.length;
        const endIdx = entries.length > 0 ? block.lastGlobalIndex + 1 : pane.draft.items.length;

        let bodyHtml = '';
        if (!isCollapsed) {
            const parts = [];
            if (entries.length === 0) {
                if (showPickSlots) {
                    parts.push(this.renderPickSlotHtml(pane.id, endIdx, g.id, `＋ 放入分组「${truncate(g.name, 10)}」`));
                }
                parts.push(`<div class="st-stitcher-empty" style="padding:12px;">空分组（可直接拖入条目）</div>`);
            } else {
                if (showPickSlots) {
                    parts.push(this.renderPickSlotHtml(pane.id, startIdx, g.id, `＋ 放入组内顶部`));
                }
                entries.forEach(({ item, globalIndex }, idx) => {
                    parts.push(this.renderItemHtml(pane, item, globalIndex, g.id));
                    if (showPickSlots) {
                        const next = entries[idx + 1];
                        const label = next
                            ? `＋ 组内：「${truncate(item.name, 8)}」与「${truncate(next.item.name, 8)}」之间`
                            : `＋ 组内末尾`;
                        parts.push(this.renderPickSlotHtml(pane.id, globalIndex + 1, g.id, label));
                    }
                });
            }
            bodyHtml = `<div class="st-stitcher-group-body">${parts.join('')}</div>`;
        } else if (showPickSlots) {
            bodyHtml = `<div style="padding:4px 8px;">${this.renderPickSlotHtml(pane.id, endIdx, g.id, `＋ 直接投入折叠分组「${truncate(g.name, 10)}」`)}</div>`;
        }

        return `
            <div class="st-stitcher-group"
                data-group-id="${escapeHtml(g.id)}"
                data-group-name="${escapeHtml(g.name)}"
                data-start-index="${startIdx}"
                data-end-index="${endIdx}"
                data-collapsed="${isCollapsed ? '1' : '0'}">
                <div class="st-stitcher-group-header" data-group-id="${escapeHtml(g.id)}" title="按住左侧手柄或长按分组名可拖动整个分组缝合">
                    <span class="st-stitcher-group-drag-handle" title="按住拖动整个分组">
                        <i class="fa-solid fa-grip-vertical"></i>
                    </span>
                    <i class="fa-solid ${isCollapsed ? 'fa-chevron-right' : 'fa-chevron-down'} st-stitcher-group-chevron"></i>
                    <div class="st-stitcher-group-title">
                        <i class="fa-solid fa-folder" style="color:var(--ss-group-bar);flex-shrink:0;"></i>
                        <span class="st-stitcher-group-name">${escapeHtml(g.name)}</span>
                        <span class="st-stitcher-group-count">${entries.length}</span>
                        ${g.enabled === false ? '<span class="st-stitcher-badge" style="color:var(--ss-danger);">已关</span>' : ''}
                    </div>
                    <div class="st-stitcher-item-actions">
                        <button type="button" class="st-stitcher-icon-btn ${g.enabled !== false ? 'is-on' : ''}" data-group-action="toggle-enable" title="开关整组">
                            <i class="fa-solid ${g.enabled !== false ? 'fa-toggle-on' : 'fa-toggle-off'}"></i>
                        </button>
                        <button type="button" class="st-stitcher-icon-btn" data-group-action="rename" title="重命名分组">
                            <i class="fa-solid fa-pen"></i>
                        </button>
                        <button type="button" class="st-stitcher-icon-btn danger" data-group-action="ungroup" title="解散分组（保留条目）">
                            <i class="fa-solid fa-folder-minus"></i>
                        </button>
                    </div>
                </div>
                ${bodyHtml}
            </div>
        `;
    }

    renderItemHtml(pane, item, globalIndex, groupId) {
        const isSelected = pane.selectedUids.has(item.uid);
        const detailMode = pane.expandedModeMap.get(item.uid) || null;
        const disabledCls = item.enabled === false ? 'is-disabled' : '';
        const selectedCls = isSelected ? 'is-selected' : '';

        return `
            <div class="st-stitcher-item ${selectedCls} ${disabledCls}"
                data-uid="${escapeHtml(item.uid)}"
                data-global-index="${globalIndex}"
                data-group-id="${escapeHtml(groupId || '')}"
                data-item-name="${escapeHtml(item.name || '未命名条目')}">
                <div class="st-stitcher-item-row">
                    ${pane.multiSelectMode ? `
                        <span class="st-stitcher-check-dot" data-uid="${escapeHtml(item.uid)}">
                            <i class="fa-solid fa-check"></i>
                        </span>
                    ` : ''}
                    <div class="st-stitcher-drag-zone" title="按住条目名字即可拖动缝合">
                        <i class="fa-solid fa-grip-vertical st-stitcher-grip-icon"></i>
                        <span class="st-stitcher-item-name">${escapeHtml(item.name || '未命名条目')}</span>
                        ${item.marker ? '<span class="st-stitcher-badge marker">标记</span>' : ''}
                        ${item.stitchedFrom ? `<span class="st-stitcher-badge stitched">缝自${escapeHtml(item.stitchedFrom)}</span>` : ''}
                    </div>
                    <div class="st-stitcher-item-actions">
                        <button type="button" class="st-stitcher-icon-btn ${detailMode === 'view' ? 'is-active' : ''}" data-item-action="expand" title="展开查看提示词">
                            <i class="fa-solid ${detailMode ? 'fa-chevron-up' : 'fa-chevron-down'}"></i>
                        </button>
                        <button type="button" class="st-stitcher-icon-btn ${detailMode === 'edit' ? 'is-active' : ''}" data-item-action="edit" title="编辑名称与提示词">
                            <i class="fa-solid fa-pen"></i>
                        </button>
                        <button type="button" class="st-stitcher-icon-btn ${item.enabled !== false ? 'is-on' : ''}" data-item-action="toggle-enable" title="${item.enabled !== false ? '已启用' : '已禁用'}">
                            <i class="fa-solid ${item.enabled !== false ? 'fa-toggle-on' : 'fa-toggle-off'}"></i>
                        </button>
                        ${!item.marker ? `
                            <button type="button" class="st-stitcher-icon-btn danger" data-item-action="delete" title="删除条目">
                                <i class="fa-solid fa-trash-can"></i>
                            </button>
                        ` : ''}
                    </div>
                </div>
                ${detailMode ? this.renderItemDetailHtml(pane, item, detailMode) : ''}
            </div>
        `;
    }

    renderItemDetailHtml(pane, item, mode) {
        if (mode === 'view') {
            const hasContent = Boolean(item.content && item.content.trim().length > 0);
            return `
                <div class="st-stitcher-item-detail">
                    <div class="st-stitcher-edit-label" style="margin-bottom:6px;">
                        <span>提示词预览（${item.content.length} 字）</span>
                        <button type="button" class="st-stitcher-btn compact" data-item-action="edit">
                            <i class="fa-solid fa-pen"></i> 编辑名称与提示词
                        </button>
                    </div>
                    <div class="st-stitcher-preview-box">${hasContent ? escapeHtml(item.content) : '<span class="st-stitcher-preview-empty">（空提示词）</span>'}</div>
                </div>
            `;
        }

        let metaHtml = '';
        if (pane.kind === 'preset') {
            const groupOptions = [
                `<option value="">（无分组）</option>`,
                ...(pane.draft?.groups || []).map(g =>
                    `<option value="${escapeHtml(g.id)}" ${item.groupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`,
                ),
            ].join('');
            metaHtml = `
                <div class="st-stitcher-meta-row">
                    <label>角色
                        <select data-field="role">
                            <option value="system" ${item.role === 'system' ? 'selected' : ''}>System</option>
                            <option value="user" ${item.role === 'user' ? 'selected' : ''}>User</option>
                            <option value="assistant" ${item.role === 'assistant' ? 'selected' : ''}>Assistant</option>
                        </select>
                    </label>
                    <label>注入
                        <select data-field="injection_position">
                            <option value="0" ${Number(item.injection_position) === 0 ? 'selected' : ''}>相对位置</option>
                            <option value="1" ${Number(item.injection_position) === 1 ? 'selected' : ''}>聊天内(@D)</option>
                        </select>
                    </label>
                    <label>深度
                        <input type="number" data-field="injection_depth" value="${Number(item.injection_depth ?? 4)}" style="width:54px;">
                    </label>
                    ${(pane.draft?.groups?.length || 0) > 0 ? `
                        <label>分组
                            <select data-field="groupId">${groupOptions}</select>
                        </label>
                    ` : ''}
                </div>
            `;
        } else {
            metaHtml = `
                <div class="st-stitcher-meta-row">
                    <label style="flex:1;min-width:140px;">关键词
                        <input type="text" data-field="keyText" value="${escapeHtml(item.keyText || '')}" placeholder="逗号分隔" style="flex:1;min-width:90px;">
                    </label>
                    <label>
                        <input type="checkbox" data-field="constant" ${item.constant ? 'checked' : ''}> 常驻
                    </label>
                    <label>顺序
                        <input type="number" data-field="order" value="${Number(item.order ?? 100)}" style="width:58px;">
                    </label>
                    <label>深度
                        <input type="number" data-field="depth" value="${Number(item.depth ?? 4)}" style="width:50px;">
                    </label>
                </div>
            `;
        }

        return `
            <div class="st-stitcher-item-detail">
                <div class="st-stitcher-edit-field">
                    <div class="st-stitcher-edit-label"><span>条目名称</span></div>
                    <input type="text" class="st-stitcher-text-input" data-field="name" value="${escapeHtml(item.name)}" placeholder="输入条目名称...">
                </div>
                ${metaHtml}
                <div class="st-stitcher-edit-field">
                    <div class="st-stitcher-edit-label"><span>提示词内容</span></div>
                    <textarea class="st-stitcher-prompt-textarea" data-field="content" placeholder="输入提示词内容...">${escapeHtml(item.content)}</textarea>
                </div>
            </div>
        `;
    }

    toggleItemDetailMode(paneId, uid, itemEl, targetMode) {
        const pane = this.panes[paneId];
        const item = pane.draft?.items.find(i => i.uid === uid);
        if (!item) return;

        const currentMode = pane.expandedModeMap.get(uid) || null;
        const nextMode = currentMode === targetMode ? null : targetMode;

        itemEl.querySelector('.st-stitcher-item-detail')?.remove();
        if (nextMode) {
            pane.expandedModeMap.set(uid, nextMode);
            itemEl.insertAdjacentHTML('beforeend', this.renderItemDetailHtml(pane, item, nextMode));
            if (nextMode === 'edit') {
                itemEl.querySelector('.st-stitcher-text-input')?.focus?.();
            }
        } else {
            pane.expandedModeMap.delete(uid);
        }

        const expandBtn = itemEl.querySelector('[data-item-action="expand"]');
        const editBtn = itemEl.querySelector('[data-item-action="edit"]');
        if (expandBtn) {
            expandBtn.classList.toggle('is-active', nextMode === 'view');
            const icon = expandBtn.querySelector('i');
            if (icon) icon.className = `fa-solid ${nextMode ? 'fa-chevron-up' : 'fa-chevron-down'}`;
        }
        if (editBtn) editBtn.classList.toggle('is-active', nextMode === 'edit');
    }

    toggleItemEnabled(paneId, uid, itemEl, btn) {
        const pane = this.panes[paneId];
        const item = pane.draft?.items.find(i => i.uid === uid);
        if (!item) return;

        item.enabled = item.enabled === false;
        itemEl.classList.toggle('is-disabled', item.enabled === false);
        btn.classList.toggle('is-on', item.enabled !== false);
        const icon = btn.querySelector('i');
        if (icon) icon.className = `fa-solid ${item.enabled !== false ? 'fa-toggle-on' : 'fa-toggle-off'}`;
        this.markDirty(paneId);
    }

    deleteSingleItem(paneId, uid) {
        const pane = this.panes[paneId];
        if (!pane.draft) return;
        pane.draft.items = pane.draft.items.filter(i => i.uid !== uid);
        pane.selectedUids.delete(uid);
        pane.expandedModeMap.delete(uid);
        this.markDirty(paneId);
        this.renderPaneList(paneId);
    }

    async createBaiBaiGroup(paneId) {
        const pane = this.panes[paneId];
        if (!pane.draft || pane.kind !== 'preset') return;
        const name = window.prompt('请输入新建柏宝箱预设分组的名称：', '新分组');
        if (!name || !name.trim()) return;

        const { utils } = await getStModules();
        const gid = generateUuid(utils);
        pane.draft.groups.push({
            id: gid,
            name: name.trim(),
            order: pane.draft.groups.length,
            collapsed: false,
            enabled: true,
        });

        if (pane.selectedUids.size > 0) {
            pane.draft.items.forEach(item => {
                if (pane.selectedUids.has(item.uid)) item.groupId = gid;
            });
            pane.selectedUids.clear();
        }

        this.markDirty(paneId);
        this.renderPaneHeader(paneId);
        this.renderPaneList(paneId);
    }

    handleGroupAction(paneId, groupId, action) {
        const pane = this.panes[paneId];
        if (!pane.draft) return;
        const group = pane.draft.groups.find(g => g.id === groupId);
        if (!group) return;

        if (action === 'toggle-enable') {
            group.enabled = group.enabled === false;
            this.markDirty(paneId);
            this.renderPaneList(paneId);
        } else if (action === 'rename') {
            const nextName = window.prompt('重命名分组：', group.name);
            if (nextName && nextName.trim()) {
                group.name = nextName.trim();
                this.markDirty(paneId);
                this.renderPaneList(paneId);
            }
        } else if (action === 'ungroup') {
            pane.draft.items.forEach(item => {
                if (item.groupId === groupId) item.groupId = null;
            });
            pane.draft.groups = pane.draft.groups.filter(g => g.id !== groupId);
            pane.collapsedGroups.delete(groupId);
            this.markDirty(paneId);
            this.renderPaneHeader(paneId);
            this.renderPaneList(paneId);
        }
    }

    syncSelectionVisuals(paneId) {
        const pane = this.panes[paneId];
        const count = pane.selectedUids.size;
        pane.dom.selectionBar.style.display = pane.multiSelectMode ? 'flex' : 'none';
        pane.dom.selectionCount.textContent = count > 0
            ? `已选 ${count} 条（拖动已选条目可整批缝合）`
            : `多选模式：点击勾选条目，再拖动缝合`;

        if (!pane.multiSelectMode) return;
        pane.dom.listScroll.querySelectorAll('.st-stitcher-item').forEach(el => {
            el.classList.toggle('is-selected', pane.selectedUids.has(el.dataset.uid));
        });
    }

    // ====== 极速 60fps 拖拽引擎：支持单条 / 多选N条 / 整个柏宝箱分组！======
    resolveDragItems(paneId, uid) {
        const pane = this.panes[paneId];
        if (!pane.draft) return [];
        if (pane.multiSelectMode && pane.selectedUids.has(uid) && pane.selectedUids.size > 1) {
            return pane.draft.items.filter(i => pane.selectedUids.has(i.uid));
        }
        const single = pane.draft.items.find(i => i.uid === uid);
        return single ? [single] : [];
    }

    resolveDragGroup(paneId, groupId) {
        const pane = this.panes[paneId];
        if (!pane.draft || pane.kind !== 'preset') return null;
        const group = pane.draft.groups.find(g => g.id === groupId);
        if (!group) return null;
        const items = pane.draft.items.filter(i => i.groupId === groupId);
        return { group, items };
    }

    initDragSession({ paneId, dragType, dragGroup = null, items, pointerType, pointerId = null, startX, startY, immediate = false }) {
        this.exitPickSlotMode();
        this.drag.pending = !immediate;
        this.drag.active = false;
        this.drag.dragType = dragType;
        this.drag.dragGroup = dragGroup;
        this.drag.pointerType = pointerType;
        this.drag.pointerId = pointerId;
        this.drag.startX = startX;
        this.drag.startY = startY;
        this.drag.lastX = startX;
        this.drag.lastY = startY;
        this.drag.sourcePaneId = paneId;
        this.drag.items = items;
        this.drag.dropPlan = null;

        if (pointerType === 'mouse') {
            window.addEventListener('mousemove', this.boundMouseMove, { passive: false });
            window.addEventListener('mouseup', this.boundMouseUp);
        } else {
            window.addEventListener('touchmove', this.boundTouchMove, { passive: false });
            window.addEventListener('touchend', this.boundTouchEnd);
            window.addEventListener('touchcancel', this.boundTouchEnd);
            window.addEventListener('contextmenu', this.boundContextMenu, true);

            if (immediate) {
                navigator.vibrate?.(16);
                this.activateDragVisuals();
            } else {
                clearTimeout(this.drag.longPressTimer);
                this.drag.longPressTimer = setTimeout(() => {
                    if (this.drag.pending && !this.drag.active) {
                        this.drag.pending = false;
                        navigator.vibrate?.(18);
                        this.activateDragVisuals();
                    }
                }, 160);
            }
        }
    }

    startMouseDragCandidate(paneId, uid, event) {
        const items = this.resolveDragItems(paneId, uid);
        if (items.length === 0) return;
        this.initDragSession({
            paneId,
            dragType: 'items',
            items,
            pointerType: 'mouse',
            startX: event.clientX,
            startY: event.clientY,
        });
    }

    startTouchDragCandidate(paneId, uid, event, immediate = false) {
        const items = this.resolveDragItems(paneId, uid);
        const touch = event.touches[0];
        if (items.length === 0 || !touch) return;
        if (immediate && event.cancelable) event.preventDefault();
        this.initDragSession({
            paneId,
            dragType: 'items',
            items,
            pointerType: 'touch',
            pointerId: touch.identifier,
            startX: touch.clientX,
            startY: touch.clientY,
            immediate,
        });
    }

    startMouseGroupDragCandidate(paneId, groupId, event) {
        const resolved = this.resolveDragGroup(paneId, groupId);
        if (!resolved || resolved.items.length === 0) return;
        this.initDragSession({
            paneId,
            dragType: 'group',
            dragGroup: resolved.group,
            items: resolved.items,
            pointerType: 'mouse',
            startX: event.clientX,
            startY: event.clientY,
        });
    }

    startTouchGroupDragCandidate(paneId, groupId, event, immediate = false) {
        const resolved = this.resolveDragGroup(paneId, groupId);
        const touch = event.touches[0];
        if (!resolved || resolved.items.length === 0 || !touch) return;
        if (immediate && event.cancelable) event.preventDefault();
        this.initDragSession({
            paneId,
            dragType: 'group',
            dragGroup: resolved.group,
            items: resolved.items,
            pointerType: 'touch',
            pointerId: touch.identifier,
            startX: touch.clientX,
            startY: touch.clientY,
            immediate,
        });
    }

    activateDragVisuals() {
        this.drag.active = true;
        this.overlayEl?.classList.add('is-dragging-lock');

        const sourcePane = this.panes[this.drag.sourcePaneId];
        if (this.drag.dragType === 'group' && this.drag.dragGroup) {
            sourcePane.dom.listScroll
                .querySelector(`.st-stitcher-group[data-group-id="${CSS.escape(this.drag.dragGroup.id)}"]`)
                ?.classList.add('is-dragging-source');
        } else {
            const uidSet = new Set(this.drag.items.map(i => i.uid));
            sourcePane.dom.listScroll.querySelectorAll('.st-stitcher-item').forEach(el => {
                if (uidSet.has(el.dataset.uid)) el.classList.add('is-dragging-source');
            });
        }

        const ghost = document.createElement('div');
        ghost.className = 'st-stitcher-drag-ghost';
        if (this.drag.dragType === 'group' && this.drag.dragGroup) {
            ghost.innerHTML = `<i class="fa-solid fa-folder-open"></i> 整组「${escapeHtml(truncate(this.drag.dragGroup.name, 14))}」(${this.drag.items.length}条)`;
        } else if (this.drag.items.length > 1) {
            ghost.innerHTML = `<i class="fa-solid fa-layer-group"></i> 拖动 ${this.drag.items.length} 条条目`;
        } else {
            ghost.innerHTML = `<i class="fa-solid fa-puzzle-piece"></i> ${escapeHtml(truncate(this.drag.items[0].name, 20))}`;
        }
        const offsetY = this.drag.pointerType === 'touch' ? -44 : -22;
        ghost.style.transform = `translate3d(${this.drag.lastX + 12}px, ${this.drag.lastY + offsetY}px, 0)`;
        this.overlayEl.appendChild(ghost);
        this.drag.ghostEl = ghost;

        this.updateDragFrame();
        this.startAutoScrollLoop();
    }

    onMouseMove(event) {
        if (!this.drag.pending && !this.drag.active) return;
        this.drag.lastX = event.clientX;
        this.drag.lastY = event.clientY;

        if (this.drag.pending && !this.drag.active) {
            const dist = Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY);
            if (dist >= 5) {
                this.drag.pending = false;
                this.activateDragVisuals();
            }
            return;
        }
        if (event.cancelable) event.preventDefault();
        this.scheduleDragFrame();
    }

    onTouchMove(event) {
        if (!this.drag.pending && !this.drag.active) return;

        let touch = null;
        for (let i = 0; i < event.touches.length; i++) {
            if (event.touches[i].identifier === this.drag.pointerId) {
                touch = event.touches[i];
                break;
            }
        }
        touch ||= event.touches[0];
        if (!touch) return;

        this.drag.lastX = touch.clientX;
        this.drag.lastY = touch.clientY;

        if (this.drag.pending && !this.drag.active) {
            const dist = Math.hypot(touch.clientX - this.drag.startX, touch.clientY - this.drag.startY);
            if (dist > 10) {
                this.cancelPendingDrag();
            }
            return;
        }

        if (event.cancelable) event.preventDefault();
        this.scheduleDragFrame();
    }

    scheduleDragFrame() {
        if (!this.drag.rafId) {
            this.drag.rafId = requestAnimationFrame(() => {
                this.drag.rafId = null;
                this.updateDragFrame();
            });
        }
    }

    cancelPendingDrag() {
        clearTimeout(this.drag.longPressTimer);
        this.drag.longPressTimer = null;
        this.drag.pending = false;
        this.drag.items = [];
        this.drag.dragGroup = null;
        this.overlayEl?.classList.remove('is-dragging-lock');
        window.removeEventListener('mousemove', this.boundMouseMove);
        window.removeEventListener('mouseup', this.boundMouseUp);
        window.removeEventListener('touchmove', this.boundTouchMove);
        window.removeEventListener('touchend', this.boundTouchEnd);
        window.removeEventListener('touchcancel', this.boundTouchEnd);
        window.removeEventListener('contextmenu', this.boundContextMenu, true);
    }

    clearGapHighlights() {
        const prev = this.drag.dropPlan;
        if (!prev) return;
        prev.hoveredGroupEl?.classList.remove('is-drop-group-hover');
        prev.gapAboveEl?.classList.remove('is-gap-above');
        prev.gapBelowEl?.classList.remove('is-gap-below');
    }

    updateDragFrame() {
        if (!this.drag.active) return;

        const x = this.drag.lastX;
        const y = this.drag.lastY;

        if (this.drag.ghostEl) {
            const offsetY = this.drag.pointerType === 'touch' ? -44 : -22;
            this.drag.ghostEl.style.transform = `translate3d(${x + 12}px, ${y + offsetY}px, 0)`;
        }

        const plan = this.computeDropPlan(x, y);
        this.clearGapHighlights();
        this.drag.dropPlan = plan;

        if (!plan) {
            this.indicatorEl.style.display = 'none';
            return;
        }

        plan.hoveredGroupEl?.classList.add('is-drop-group-hover');
        plan.gapAboveEl?.classList.add('is-gap-above');
        plan.gapBelowEl?.classList.add('is-gap-below');

        this.indicatorEl.style.display = 'flex';
        this.indicatorEl.style.width = `${Math.max(80, plan.lineWidth)}px`;
        this.indicatorEl.style.transform = `translate3d(${plan.lineLeft}px, ${plan.lineTop}px, 0)`;
        this.indicatorPillEl.textContent = plan.label;
    }

    computeDropPlan(x, y) {
        let targetPaneId = null;
        let scrollEl = null;
        let scrollRect = null;

        for (const pid of ['left', 'right']) {
            const el = this.panes[pid].dom.listScroll;
            const r = el.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
                targetPaneId = pid;
                scrollEl = el;
                scrollRect = r;
                break;
            }
        }

        if (!targetPaneId || !this.panes[targetPaneId].draft) return null;
        const targetPane = this.panes[targetPaneId];
        const isDraggingGroup = this.drag.dragType === 'group';

        const lineLeft = scrollRect.left + 12;
        const lineWidth = scrollRect.width - 24;

        // 拖动单个/多条条目时，支持放入分组内部；拖动整个分组时，只在顶层（分组外）插入避免嵌套分组
        if (!isDraggingGroup) {
            const groupEls = scrollEl.querySelectorAll('.st-stitcher-group');
            for (const gEl of groupEls) {
                const gr = gEl.getBoundingClientRect();
                if (y < gr.top || y > gr.bottom) continue;

                const gid = gEl.dataset.groupId;
                const gName = gEl.dataset.groupName || '分组';
                const isCollapsed = gEl.dataset.collapsed === '1';
                const startIdx = Number(gEl.dataset.startIndex);
                const endIdx = Number(gEl.dataset.endIndex);

                if (isCollapsed) {
                    const ratio = (y - gr.top) / Math.max(1, gr.height);
                    if (ratio < 0.22) {
                        return {
                            targetPaneId,
                            insertIndex: startIdx,
                            groupId: null,
                            lineTop: Math.max(scrollRect.top + 4, gr.top - 3),
                            lineLeft,
                            lineWidth,
                            label: `✦ 插到分组「${truncate(gName)}」上方（组外）✦`,
                        };
                    }
                    if (ratio > 0.78) {
                        return {
                            targetPaneId,
                            insertIndex: endIdx,
                            groupId: null,
                            lineTop: Math.min(scrollRect.bottom - 6, gr.bottom + 3),
                            lineLeft,
                            lineWidth,
                            label: `✦ 插到分组「${truncate(gName)}」下方（组外）✦`,
                        };
                    }
                    return {
                        targetPaneId,
                        insertIndex: endIdx,
                        groupId: gid,
                        lineTop: gr.top + gr.height * 0.5,
                        lineLeft: gr.left + 10,
                        lineWidth: gr.width - 20,
                        label: `✦ 投入分组「${truncate(gName)}」内 ✦`,
                        hoveredGroupEl: gEl,
                    };
                }

                const headerEl = gEl.querySelector('.st-stitcher-group-header');
                const hr = headerEl?.getBoundingClientRect();
                if (hr && y <= hr.bottom) {
                    if (y < hr.top + hr.height * 0.3) {
                        return {
                            targetPaneId,
                            insertIndex: startIdx,
                            groupId: null,
                            lineTop: Math.max(scrollRect.top + 4, gr.top - 3),
                            lineLeft,
                            lineWidth,
                            label: `✦ 插到分组「${truncate(gName)}」上方（组外）✦`,
                        };
                    }
                    return {
                        targetPaneId,
                        insertIndex: startIdx,
                        groupId: gid,
                        lineTop: hr.bottom + 2,
                        lineLeft: gr.left + 14,
                        lineWidth: gr.width - 28,
                        label: `✦ 放入分组「${truncate(gName)}」顶部 ✦`,
                        hoveredGroupEl: gEl,
                    };
                }

                const childItems = Array.from(gEl.querySelectorAll('.st-stitcher-group-body > .st-stitcher-item'));
                if (childItems.length === 0) {
                    return {
                        targetPaneId,
                        insertIndex: endIdx,
                        groupId: gid,
                        lineTop: (hr ? hr.bottom : gr.top) + 18,
                        lineLeft: gr.left + 14,
                        lineWidth: gr.width - 28,
                        label: `✦ 放入空分组「${truncate(gName)}」✦`,
                        hoveredGroupEl: gEl,
                    };
                }

                return this.findGapInItemElements(childItems, {
                    targetPaneId,
                    y,
                    scrollRect,
                    lineLeft: gr.left + 14,
                    lineWidth: gr.width - 28,
                    groupId: gid,
                    groupPrefix: `组内「${truncate(gName, 8)}」:`,
                    hoveredGroupEl: gEl,
                });
            }
        }

        // 顶层插入计算
        const topNodes = Array.from(scrollEl.children).filter(
            el => el.classList.contains('st-stitcher-item') || el.classList.contains('st-stitcher-group'),
        );

        const groupActionPrefix = isDraggingGroup
            ? (targetPane.kind === 'preset' ? '整组插入到 ' : '整组拆条插入到 ')
            : '插入到 ';

        if (topNodes.length === 0) {
            return {
                targetPaneId,
                insertIndex: targetPane.draft.items.length,
                groupId: null,
                lineTop: scrollRect.top + 28,
                lineLeft,
                lineWidth,
                label: `✦ ${groupActionPrefix}「${truncate(targetPane.targetName, 14)}」✦`,
            };
        }

        return this.findGapInTopNodes(topNodes, {
            targetPaneId,
            y,
            scrollRect,
            lineLeft,
            lineWidth,
            prefix: groupActionPrefix,
        });
    }

    findGapInItemElements(itemEls, { targetPaneId, y, scrollRect, lineLeft, lineWidth, groupId, groupPrefix, hoveredGroupEl }) {
        for (let i = 0; i < itemEls.length; i++) {
            const el = itemEls[i];
            const r = el.getBoundingClientRect();
            const mid = r.top + r.height * 0.5;
            if (y < mid) {
                const prevEl = itemEls[i - 1] || null;
                const curName = truncate(el.dataset.itemName);
                const prevName = prevEl ? truncate(prevEl.dataset.itemName) : null;
                const label = prevName
                    ? `✦ ${groupPrefix}「${prevName}」与「${curName}」之间 ✦`
                    : `✦ ${groupPrefix}「${curName}」之前 ✦`;
                const lineY = prevEl
                    ? (prevEl.getBoundingClientRect().bottom + r.top) * 0.5
                    : r.top - 3;
                return {
                    targetPaneId,
                    insertIndex: Number(el.dataset.globalIndex),
                    groupId,
                    lineTop: Math.max(scrollRect.top + 4, Math.min(scrollRect.bottom - 6, lineY)),
                    lineLeft,
                    lineWidth,
                    label,
                    hoveredGroupEl,
                    gapAboveEl: prevEl,
                    gapBelowEl: el,
                };
            }
        }

        const lastEl = itemEls[itemEls.length - 1];
        const lr = lastEl.getBoundingClientRect();
        return {
            targetPaneId,
            insertIndex: Number(lastEl.dataset.globalIndex) + 1,
            groupId,
            lineTop: Math.max(scrollRect.top + 4, Math.min(scrollRect.bottom - 6, lr.bottom + 3)),
            lineLeft,
            lineWidth,
            label: `✦ ${groupPrefix}「${truncate(lastEl.dataset.itemName)}」下方 ✦`,
            hoveredGroupEl,
            gapAboveEl: lastEl,
        };
    }

    findGapInTopNodes(nodes, { targetPaneId, y, scrollRect, lineLeft, lineWidth, prefix = '插入到 ' }) {
        const getNodeMeta = (el) => {
            if (el.classList.contains('st-stitcher-group')) {
                return {
                    name: `分组「${truncate(el.dataset.groupName, 10)}」`,
                    startIndex: Number(el.dataset.startIndex),
                    endIndex: Number(el.dataset.endIndex),
                };
            }
            const idx = Number(el.dataset.globalIndex);
            return {
                name: `「${truncate(el.dataset.itemName, 10)}」`,
                startIndex: idx,
                endIndex: idx + 1,
            };
        };

        for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            const r = el.getBoundingClientRect();
            const mid = r.top + r.height * 0.5;
            if (y < mid) {
                const prevEl = nodes[i - 1] || null;
                const curMeta = getNodeMeta(el);
                const prevMeta = prevEl ? getNodeMeta(prevEl) : null;
                const lineY = prevEl
                    ? (prevEl.getBoundingClientRect().bottom + r.top) * 0.5
                    : r.top - 3;
                const label = prevMeta
                    ? `✦ ${prefix}${prevMeta.name} 与 ${curMeta.name} 之间 ✦`
                    : `✦ ${prefix}最顶部（${curMeta.name} 之前）✦`;
                return {
                    targetPaneId,
                    insertIndex: curMeta.startIndex,
                    groupId: null,
                    lineTop: Math.max(scrollRect.top + 4, Math.min(scrollRect.bottom - 6, lineY)),
                    lineLeft,
                    lineWidth,
                    label,
                    gapAboveEl: prevEl?.classList.contains('st-stitcher-item') ? prevEl : null,
                    gapBelowEl: el.classList.contains('st-stitcher-item') ? el : null,
                };
            }
        }

        const lastEl = nodes[nodes.length - 1];
        const lastMeta = getNodeMeta(lastEl);
        const lr = lastEl.getBoundingClientRect();
        return {
            targetPaneId,
            insertIndex: lastMeta.endIndex,
            groupId: null,
            lineTop: Math.max(scrollRect.top + 4, Math.min(scrollRect.bottom - 6, lr.bottom + 3)),
            lineLeft,
            lineWidth,
            label: `✦ ${prefix}${lastMeta.name} 下方（末尾）✦`,
            gapAboveEl: lastEl.classList.contains('st-stitcher-item') ? lastEl : null,
        };
    }

    startAutoScrollLoop() {
        const tick = () => {
            if (!this.drag.active) {
                this.drag.autoScrollRafId = null;
                return;
            }
            const x = this.drag.lastX;
            const y = this.drag.lastY;
            let scrolled = false;
            for (const pid of ['left', 'right']) {
                const scrollEl = this.panes[pid].dom.listScroll;
                const rect = scrollEl.getBoundingClientRect();
                if (x >= rect.left && x <= rect.right) {
                    const edge = 52;
                    if (y > rect.top && y < rect.top + edge) {
                        scrollEl.scrollTop -= Math.ceil(((rect.top + edge - y) / edge) * 12);
                        scrolled = true;
                    } else if (y < rect.bottom && y > rect.bottom - edge) {
                        scrollEl.scrollTop += Math.ceil(((y - (rect.bottom - edge)) / edge) * 12);
                        scrolled = true;
                    }
                }
            }
            if (scrolled) this.updateDragFrame();
            this.drag.autoScrollRafId = requestAnimationFrame(tick);
        };
        this.drag.autoScrollRafId = requestAnimationFrame(tick);
    }

    async onDragEnd() {
        clearTimeout(this.drag.longPressTimer);
        this.drag.longPressTimer = null;

        window.removeEventListener('mousemove', this.boundMouseMove);
        window.removeEventListener('mouseup', this.boundMouseUp);
        window.removeEventListener('touchmove', this.boundTouchMove);
        window.removeEventListener('touchend', this.boundTouchEnd);
        window.removeEventListener('touchcancel', this.boundTouchEnd);
        window.removeEventListener('contextmenu', this.boundContextMenu, true);

        if (this.drag.rafId) {
            cancelAnimationFrame(this.drag.rafId);
            this.drag.rafId = null;
        }
        if (this.drag.autoScrollRafId) {
            cancelAnimationFrame(this.drag.autoScrollRafId);
            this.drag.autoScrollRafId = null;
        }

        const wasActive = this.drag.active;
        const plan = this.drag.dropPlan;
        const sourcePaneId = this.drag.sourcePaneId;
        const dragType = this.drag.dragType;
        const dragGroup = this.drag.dragGroup;
        const dragItems = this.drag.items;

        this.clearGapHighlights();
        if (this.indicatorEl) this.indicatorEl.style.display = 'none';
        this.overlayEl?.classList.remove('is-dragging-lock');

        this.drag.pending = false;
        this.drag.active = false;
        this.drag.dropPlan = null;
        this.drag.items = [];
        this.drag.dragGroup = null;

        this.drag.ghostEl?.remove();
        this.drag.ghostEl = null;

        this.overlayEl?.querySelectorAll('.is-dragging-source').forEach(el => {
            el.classList.remove('is-dragging-source');
        });

        if (wasActive && plan && dragItems.length > 0) {
            if (dragType === 'group' && dragGroup) {
                await this.executeGroupInsertAtPosition(
                    sourcePaneId,
                    dragGroup,
                    dragItems,
                    plan.targetPaneId,
                    plan.insertIndex,
                );
            } else {
                await this.executeInsertAtPosition(
                    sourcePaneId,
                    dragItems,
                    plan.targetPaneId,
                    plan.insertIndex,
                    plan.groupId || null,
                );
            }
        }
    }

    enterPickSlotMode(sourcePaneId) {
        const pane = this.panes[sourcePaneId];
        if (!pane.draft || pane.selectedUids.size === 0) {
            window.toastr?.warning?.('请先勾选要缝合的条目');
            return;
        }
        const items = pane.draft.items.filter(i => pane.selectedUids.has(i.uid));
        if (items.length === 0) return;

        this.pickSlotMode = { active: true, sourcePaneId, items };
        this.modalEl.querySelector('[data-action="cancel-pick"]').style.display = 'inline-flex';
        this.renderPaneList('left');
        this.renderPaneList('right');
        window.toastr?.info?.(`请点击任意绿色虚线缝隙，将选中的 ${items.length} 条插入其中`);
    }

    exitPickSlotMode() {
        if (!this.pickSlotMode.active) return;
        this.pickSlotMode = { active: false, sourcePaneId: null, items: [] };
        const btn = this.modalEl?.querySelector('[data-action="cancel-pick"]');
        if (btn) btn.style.display = 'none';
        if (this.isOpen) {
            this.renderPaneList('left');
            this.renderPaneList('right');
        }
    }

    // 整组柏宝箱分组拖拽缝合（同栏移动整组 / 跨栏预设连分组一起克隆 / 跨栏世界书整组转条目！）
    async executeGroupInsertAtPosition(sourcePaneId, sourceGroup, groupItems, targetPaneId, rawInsertIndex) {
        const targetPane = this.panes[targetPaneId];
        if (!targetPane?.draft) {
            window.toastr?.warning?.('目标栏尚未选择预设或世界书');
            return;
        }

        if (sourcePaneId === targetPaneId) {
            // 同预设内移动整个分组的位置
            const movingUidSet = new Set(groupItems.map(i => i.uid));
            const list = targetPane.draft.items;
            let adjustedIndex = rawInsertIndex;
            for (let i = 0; i < Math.min(rawInsertIndex, list.length); i++) {
                if (movingUidSet.has(list[i].uid)) adjustedIndex -= 1;
            }
            const remaining = list.filter(i => !movingUidSet.has(i.uid));
            const safeIdx = Math.max(0, Math.min(adjustedIndex, remaining.length));
            remaining.splice(safeIdx, 0, ...groupItems);
            targetPane.draft.items = remaining;

            this.markDirty(targetPaneId);
            this.renderPaneList(targetPaneId);
            return;
        }

        // 跨栏缝合整组！使用 reservedIds 保证所有批量条目 uid 绝对唯一不覆盖！
        const reservedIds = new Set();
        let targetGroupId = null;

        if (targetPane.kind === 'preset') {
            const { utils } = await getStModules();
            targetGroupId = generateUuid(utils);
            targetPane.draft.groups.push({
                id: targetGroupId,
                name: sourceGroup.name,
                order: targetPane.draft.groups.length,
                collapsed: false,
                enabled: sourceGroup.enabled !== false,
            });
        }

        const clonedItems = [];
        for (const src of groupItems) {
            const cloned = await cloneItemForTargetDraft(src, targetPane.draft, targetGroupId, reservedIds);
            clonedItems.push(cloned);
        }

        const safeIdx = Math.max(0, Math.min(rawInsertIndex, targetPane.draft.items.length));
        targetPane.draft.items.splice(safeIdx, 0, ...clonedItems);

        this.markDirty(targetPaneId);
        this.renderPaneHeader(targetPaneId);
        this.renderPaneList(targetPaneId);
        window.toastr?.success?.(
            targetPane.kind === 'preset'
                ? `已将整组「${sourceGroup.name}」(${clonedItems.length}条) 缝入预设「${targetPane.targetName}」`
                : `已将分组「${sourceGroup.name}」全部 ${clonedItems.length} 条缝入世界书「${targetPane.targetName}」`,
        );
    }

    async executeInsertAtPosition(sourcePaneId, sourceItems, targetPaneId, rawInsertIndex, targetGroupId) {
        const targetPane = this.panes[targetPaneId];
        if (!targetPane?.draft) {
            window.toastr?.warning?.('目标栏尚未选择预设或世界书');
            return;
        }

        if (sourcePaneId === targetPaneId) {
            const movingUidSet = new Set(sourceItems.map(i => i.uid));
            const list = targetPane.draft.items;
            let adjustedIndex = rawInsertIndex;

            for (let i = 0; i < Math.min(rawInsertIndex, list.length); i++) {
                if (movingUidSet.has(list[i].uid)) adjustedIndex -= 1;
            }

            const remaining = list.filter(i => !movingUidSet.has(i.uid));
            const moved = sourceItems.map(i => {
                if (targetPane.kind === 'preset') {
                    i.groupId = targetGroupId || null;
                }
                return i;
            });

            const safeIdx = Math.max(0, Math.min(adjustedIndex, remaining.length));
            remaining.splice(safeIdx, 0, ...moved);
            targetPane.draft.items = remaining;

            this.markDirty(targetPaneId);
            this.renderPaneList(targetPaneId);
        } else {
            // 关键修复：传入共享 reservedIds，彻底杜绝多选批量缝入世界书时 uid 重复导致只剩 1 条！
            const reservedIds = new Set();
            const clonedItems = [];
            for (const src of sourceItems) {
                const cloned = await cloneItemForTargetDraft(src, targetPane.draft, targetGroupId, reservedIds);
                clonedItems.push(cloned);
            }

            const safeIdx = Math.max(0, Math.min(rawInsertIndex, targetPane.draft.items.length));
            targetPane.draft.items.splice(safeIdx, 0, ...clonedItems);

            this.panes[sourcePaneId].selectedUids.clear();
            this.syncSelectionVisuals(sourcePaneId);

            this.markDirty(targetPaneId);
            this.renderPaneList(targetPaneId);
            const saveLabel = targetPane.kind === 'preset' ? '保存预设' : '保存世界书';
            window.toastr?.success?.(`已缝入 ${clonedItems.length} 条到「${targetPane.targetName}」（点「${saveLabel}」生效）`);
        }
    }

    markDirty(paneId) {
        const pane = this.panes[paneId];
        if (!pane?.draft) return;
        pane.draft.dirty = true;
        this.syncDirtyBadges();
    }

    syncDirtyBadges() {
        const anyDirty = this.hasAnyDirty();
        const badge = this.modalEl?.querySelector('[data-role="dirty-badge"]');
        if (badge) badge.style.display = anyDirty ? 'inline-flex' : 'none';

        for (const pid of ['left', 'right']) {
            const pane = this.panes[pid];
            const dirty = Boolean(pane.draft?.dirty);
            pane.dom.root?.classList.toggle('is-dirty', dirty);
            if (pane.dom.savePaneBtn) pane.dom.savePaneBtn.disabled = !dirty;
        }
    }

    async savePane(paneId) {
        const pane = this.panes[paneId];
        if (!pane?.draft || !pane.draft.dirty) return true;

        try {
            await saveDraftImmediate(pane.draft);
            this.syncDirtyBadges();

            const otherId = paneId === 'left' ? 'right' : 'left';
            const other = this.panes[otherId];
            if (other.draft && other.kind === pane.kind && other.targetName === pane.targetName) {
                await this.loadPaneTarget(otherId, other.kind, other.targetName);
            }

            const kindLabel = pane.kind === 'preset' ? '预设' : '世界书';
            window.toastr?.success?.(`已保存${kindLabel}「${pane.targetName}」并立即生效！`);
            return true;
        } catch (err) {
            console.error('[Stitcher] Save failed:', err);
            window.toastr?.error?.(`保存「${pane.targetName}」失败：${err?.message || String(err)}`);
            return false;
        }
    }

    async saveAllDirty() {
        let allOk = true;
        for (const pid of ['left', 'right']) {
            if (this.panes[pid].draft?.dirty) {
                const ok = await this.savePane(pid);
                if (!ok) allOk = false;
            }
        }
        return allOk;
    }

    async confirmBeforeSwitchingPane(paneId) {
        const pane = this.panes[paneId];
        if (!pane.draft?.dirty) return true;
        const kindLabel = pane.kind === 'preset' ? '预设' : '世界书';

        const choice = await this.showThreeChoiceConfirm(
            `${kindLabel}「${pane.targetName}」有未保存修改`,
            '切换前要保存这些缝合修改吗？',
            {
                saveText: `保存${kindLabel}并切换`,
                stayText: '继续留在当前',
                discardText: '不保存依旧切换',
            },
        );

        if (choice === 'save') return await this.savePane(paneId);
        if (choice === 'discard') return true;
        return false;
    }

    async requestClose() {
        if (!this.isOpen) return;

        if (!this.hasAnyDirty()) {
            this.closeNow();
            return;
        }

        const dirtyNames = ['left', 'right']
            .map(pid => this.panes[pid].draft?.dirty ? `【${this.panes[pid].kind === 'preset' ? '预设' : '世界书'}】${this.panes[pid].targetName}` : null)
            .filter(Boolean);

        const choice = await this.showThreeChoiceConfirm(
            '还有未保存的缝合修改',
            `以下内容修改后尚未保存：<br><b>${dirtyNames.map(escapeHtml).join('、')}</b><br>请选择如何处理？`,
            {
                saveText: '保存并退出',
                stayText: '继续编辑',
                discardText: '依旧返回',
            },
        );

        if (choice === 'save') {
            const ok = await this.saveAllDirty();
            if (ok) this.closeNow();
        } else if (choice === 'discard') {
            this.closeNow();
        }
    }

    showThreeChoiceConfirm(title, descHtml, { saveText, stayText, discardText }) {
        return new Promise((resolve) => {
            const mask = document.createElement('div');
            mask.className = 'st-stitcher-confirm-mask';
            mask.innerHTML = `
                <div class="st-stitcher-confirm-dialog">
                    <div class="st-stitcher-confirm-title">
                        <i class="fa-solid fa-triangle-exclamation"></i>
                        <span>${escapeHtml(title)}</span>
                    </div>
                    <div class="st-stitcher-confirm-desc">${descHtml}</div>
                    <div class="st-stitcher-confirm-actions">
                        <button type="button" class="st-stitcher-btn" data-choice="stay">${escapeHtml(stayText)}</button>
                        <button type="button" class="st-stitcher-btn danger" data-choice="discard">${escapeHtml(discardText)}</button>
                        <button type="button" class="st-stitcher-btn success" data-choice="save">
                            <i class="fa-solid fa-floppy-disk"></i> ${escapeHtml(saveText)}
                        </button>
                    </div>
                </div>
            `;

            const finish = (choice) => {
                mask.remove();
                resolve(choice);
            };

            mask.querySelector('[data-choice="save"]').addEventListener('click', () => finish('save'));
            mask.querySelector('[data-choice="stay"]').addEventListener('click', () => finish('stay'));
            mask.querySelector('[data-choice="discard"]').addEventListener('click', () => finish('discard'));
            mask.addEventListener('mousedown', (e) => {
                if (e.target === mask) finish('stay');
            });

            this.overlayEl.appendChild(mask);
        });
    }

    onKeydown(e) {
        if (!this.isOpen) return;
        if (e.key === 'Escape') {
            if (this.pickSlotMode.active) {
                e.preventDefault();
                e.stopPropagation();
                this.exitPickSlotMode();
                return;
            }
            if (!this.overlayEl?.querySelector('.st-stitcher-confirm-mask')) {
                e.preventDefault();
                e.stopPropagation();
                this.requestClose();
            }
        }
    }

    closeNow() {
        this.persistUiState();
        this.exitPickSlotMode();
        this.cancelPendingDrag();
        document.removeEventListener('keydown', this.boundKeydown, true);
        this.overlayEl?.remove();
        this.overlayEl = null;
        this.modalEl = null;
        this.indicatorEl = null;
        this.isOpen = false;
    }
}
