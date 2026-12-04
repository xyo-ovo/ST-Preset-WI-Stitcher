// 预设/世界书缝合工作台 UI 与高性能拖拽交互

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

const escapeHtml = (str) => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const truncate = (str, len = 14) => {
    const s = String(str || '').trim();
    return s.length > len ? s.slice(0, len) + '…' : s;
};

export class StitcherWorkbench {
    constructor() {
        this.isOpen = false;
        this.overlayEl = null;
        this.modalEl = null;

        this.panes = {
            left: this.createEmptyPaneState('left'),
            right: this.createEmptyPaneState('right'),
        };

        this.presetList = [];
        this.worldList = [];
        this.defaultPreset = '';
        this.defaultWorld = '';

        // 拖拽状态（完全走 rAF + transform，不触发全量 DOM 重建）
        this.drag = {
            active: false,
            pending: false,
            pointerId: null,
            startX: 0,
            startY: 0,
            lastX: 0,
            lastY: 0,
            sourcePaneId: null,
            items: [], // [{ uid, item }]
            ghostEl: null,
            activeSlotEl: null,
            rafId: null,
            autoScrollRafId: null,
        };

        // 点选插槽快捷缝合模式（手机/长列表神器）
        this.pickSlotMode = {
            active: false,
            sourcePaneId: null,
            items: [],
        };

        this.boundKeydown = (e) => this.onKeydown(e);
        this.boundPointerMove = (e) => this.onPointerMove(e);
        this.boundPointerUp = (e) => this.onPointerUp(e);
    }

    createEmptyPaneState(id) {
        return {
            id,
            kind: id === 'left' ? 'preset' : 'preset',
            targetName: '',
            draft: null,
            loading: false,
            searchQuery: '',
            selectedUids: new Set(),
            expandedUids: new Set(),
            collapsedGroups: new Set(),
            dom: {},
        };
    }

    async open(initialOptions = {}) {
        if (this.isOpen) return;
        this.isOpen = true;

        await this.refreshResourceLists();

        this.panes.left = this.createEmptyPaneState('left');
        this.panes.right = this.createEmptyPaneState('right');

        this.panes.left.kind = initialOptions.leftKind || 'preset';
        this.panes.right.kind = initialOptions.rightKind || (this.presetList.length > 1 ? 'preset' : 'worldinfo');

        this.buildModalDom();
        document.body.appendChild(this.overlayEl);
        document.addEventListener('keydown', this.boundKeydown, true);

        // 默认加载左右两侧
        const leftTarget = this.panes.left.kind === 'preset'
            ? (this.defaultPreset || this.presetList[0] || '')
            : (this.defaultWorld || this.worldList[0] || '');

        let rightTarget = '';
        if (this.panes.right.kind === 'preset') {
            rightTarget = this.presetList.find(n => n !== leftTarget) || this.defaultPreset || this.presetList[0] || '';
        } else {
            rightTarget = this.defaultWorld || this.worldList[0] || '';
        }

        await Promise.all([
            this.loadPaneTarget('left', this.panes.left.kind, leftTarget),
            this.loadPaneTarget('right', this.panes.right.kind, rightTarget),
        ]);
    }

    async refreshResourceLists() {
        const [presets, worlds] = await Promise.all([
            getAvailablePresetNames(),
            getAvailableWorldNames(),
        ]);
        this.presetList = presets.list;
        this.defaultPreset = presets.current;
        this.worldList = worlds.list;
        this.defaultWorld = worlds.current;
    }

    hasAnyDirty() {
        return Boolean(this.panes.left.draft?.dirty || this.panes.right.draft?.dirty);
    }

    buildModalDom() {
        const overlay = document.createElement('div');
        overlay.className = 'st-stitcher-overlay';
        overlay.addEventListener('mousedown', (e) => {
            if (e.target === overlay) {
                this.requestClose();
            }
        });

        const modal = document.createElement('div');
        modal.className = 'st-stitcher-modal';
        modal.innerHTML = `
            <div class="st-stitcher-topbar">
                <div class="st-stitcher-title-wrap">
                    <i class="fa-solid fa-scissors" style="color: var(--st-stitch-accent);"></i>
                    <span>预设 / 世界书缝合工作台</span>
                    <span class="st-stitcher-dirty-badge" data-role="dirty-badge" style="display:none;">
                        <i class="fa-solid fa-circle-exclamation"></i> 有未保存修改
                    </span>
                </div>
                <div class="st-stitcher-top-actions">
                    <button type="button" class="st-stitcher-btn" data-action="cancel-pick" style="display:none; border-color: var(--st-stitch-insert); color: var(--st-stitch-insert);">
                        <i class="fa-solid fa-xmark"></i> 取消点选插入
                    </button>
                    <button type="button" class="st-stitcher-btn" data-action="refresh-lists" title="刷新预设与世界书列表">
                        <i class="fa-solid fa-rotate"></i> 刷新列表
                    </button>
                    <button type="button" class="st-stitcher-btn success" data-action="save-all" disabled>
                        <i class="fa-solid fa-floppy-disk"></i> 保存变更（立即生效）
                    </button>
                    <button type="button" class="st-stitcher-btn danger" data-action="close">
                        <i class="fa-solid fa-right-from-bracket"></i> 退出
                    </button>
                </div>
            </div>
            <div class="st-stitcher-workbench">
                <div class="st-stitcher-pane" data-pane="left"></div>
                <div class="st-stitcher-pane" data-pane="right"></div>
            </div>
        `;

        overlay.appendChild(modal);
        this.overlayEl = overlay;
        this.modalEl = modal;

        modal.querySelector('[data-action="close"]').addEventListener('click', () => this.requestClose());
        modal.querySelector('[data-action="save-all"]').addEventListener('click', () => this.saveAllDirty());
        modal.querySelector('[data-action="cancel-pick"]').addEventListener('click', () => this.exitPickSlotMode());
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
                    <button type="button" class="st-stitcher-btn" data-action="new-group" title="新建柏宝箱预设分组" style="display:none;">
                        <i class="fa-solid fa-folder-plus"></i>
                    </button>
                    <button type="button" class="st-stitcher-btn primary" data-action="save-pane" disabled title="仅保存当前栏">
                        <i class="fa-solid fa-check"></i> 保存
                    </button>
                </div>
                <div class="st-stitcher-pane-row">
                    <input type="text" class="st-stitcher-search-input" data-role="search" placeholder="搜索条目名称或提示词内容..." autocomplete="off">
                    <button type="button" class="st-stitcher-btn" data-action="select-all" title="全选/取消全选当前可见条目">
                        <i class="fa-regular fa-square-check"></i> 全选
                    </button>
                    <button type="button" class="st-stitcher-btn" data-action="expand-all" title="展开/收起所有分组">
                        <i class="fa-solid fa-folder-open"></i>
                    </button>
                </div>
            </div>
            <div class="st-stitcher-selection-bar" data-role="selection-bar" style="display:none;">
                <span data-role="selection-count">已选 0 条（拖动任意勾选条目即可一起拖走）</span>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    <button type="button" class="st-stitcher-btn" data-action="pick-slot-stitch" style="border-color: var(--st-stitch-insert); color: var(--st-stitch-insert);">
                        <i class="fa-solid fa-arrows-left-right"></i> 点选缝隙插入对侧
                    </button>
                    <button type="button" class="st-stitcher-btn danger" data-action="delete-selected">
                        <i class="fa-solid fa-trash"></i> 删除选中
                    </button>
                    <button type="button" class="st-stitcher-btn" data-action="clear-selection">取消</button>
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
            newGroupBtn: paneEl.querySelector('[data-action="new-group"]'),
            savePaneBtn: paneEl.querySelector('[data-action="save-pane"]'),
            selectAllBtn: paneEl.querySelector('[data-action="select-all"]'),
            expandAllBtn: paneEl.querySelector('[data-action="expand-all"]'),
            selectionBar: paneEl.querySelector('[data-role="selection-bar"]'),
            selectionCount: paneEl.querySelector('[data-role="selection-count"]'),
            listScroll: paneEl.querySelector('[data-role="list-scroll"]'),
        };

        // 切换 预设 / 世界书
        pane.dom.typeBtns.forEach(btn => {
            btn.addEventListener('click', async () => {
                const nextKind = btn.dataset.kind;
                if (pane.kind === nextKind) return;
                if (!(await this.confirmBeforeSwitchingPane(paneId))) return;
                const list = nextKind === 'preset' ? this.presetList : this.worldList;
                const first = nextKind === 'preset' ? (this.defaultPreset || list[0] || '') : (this.defaultWorld || list[0] || '');
                await this.loadPaneTarget(paneId, nextKind, first);
            });
        });

        // 切换具体预设 / 世界书
        pane.dom.select.addEventListener('change', async () => {
            const nextName = pane.dom.select.value;
            if (nextName === pane.targetName) return;
            if (!(await this.confirmBeforeSwitchingPane(paneId))) {
                pane.dom.select.value = pane.targetName;
                return;
            }
            await this.loadPaneTarget(paneId, pane.kind, nextName);
        });

        // 搜索防抖（保持流畅不卡顿）
        let searchTimer = null;
        pane.dom.search.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                pane.searchQuery = pane.dom.search.value.trim().toLowerCase();
                this.renderPaneList(paneId);
            }, 140);
        });

        // 新建柏宝箱分组
        pane.dom.newGroupBtn.addEventListener('click', () => this.createBaiBaiGroup(paneId));

        // 单栏保存
        pane.dom.savePaneBtn.addEventListener('click', () => this.savePane(paneId));

        // 全选/反选当前可见
        pane.dom.selectAllBtn.addEventListener('click', () => {
            if (!pane.draft) return;
            const visible = this.getFilteredItems(pane);
            const allSelected = visible.length > 0 && visible.every(i => pane.selectedUids.has(i.uid));
            if (allSelected) {
                visible.forEach(i => pane.selectedUids.delete(i.uid));
            } else {
                visible.forEach(i => pane.selectedUids.add(i.uid));
            }
            this.syncSelectionVisuals(paneId);
        });

        // 展开/收起全部分组
        pane.dom.expandAllBtn.addEventListener('click', () => {
            if (!pane.draft || pane.kind !== 'preset' || pane.draft.groups.length === 0) return;
            const anyCollapsed = pane.draft.groups.some(g => pane.collapsedGroups.has(g.id));
            if (anyCollapsed) {
                pane.collapsedGroups.clear();
            } else {
                pane.draft.groups.forEach(g => pane.collapsedGroups.add(g.id));
            }
            this.renderPaneList(paneId);
        });

        // 批量操作栏按钮
        paneEl.querySelector('[data-action="clear-selection"]').addEventListener('click', () => {
            pane.selectedUids.clear();
            this.syncSelectionVisuals(paneId);
        });

        paneEl.querySelector('[data-action="delete-selected"]').addEventListener('click', () => {
            if (!pane.draft || pane.selectedUids.size === 0) return;
            const count = pane.selectedUids.size;
            pane.draft.items = pane.draft.items.filter(item => !pane.selectedUids.has(item.uid) || item.marker);
            pane.selectedUids.clear();
            this.markDirty(paneId);
            this.renderPaneList(paneId);
            window.toastr?.info?.(`已从草稿移除选中条目（共尝试 ${count} 条，系统标记保留），点保存后生效`);
        });

        paneEl.querySelector('[data-action="pick-slot-stitch"]').addEventListener('click', () => {
            this.enterPickSlotMode(paneId);
        });

        // 列表区域事件委托（超轻量，不给几百个条目单独绑几百个事件！）
        this.bindListDelegation(paneId, pane.dom.listScroll);
    }

    bindListDelegation(paneId, container) {
        // 拖拽起点捕获
        container.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 && e.pointerType === 'mouse') return;
            const handle = e.target.closest('.st-stitcher-drag-handle');
            if (!handle) return;
            const itemEl = handle.closest('.st-stitcher-item');
            const uid = itemEl?.dataset?.uid;
            if (!uid) return;
            e.preventDefault();
            this.startDragCandidate(paneId, uid, e);
        });

        // 点击事件委托（插槽点击、勾选、展开、启用开关、删除、分组折叠/开关）
        container.addEventListener('click', async (e) => {
            // 1. 点选插槽模式点击缝隙
            const slotEl = e.target.closest('.st-stitcher-drop-slot');
            if (slotEl && this.pickSlotMode.active) {
                e.stopPropagation();
                await this.executeInsertAtSlot(
                    this.pickSlotMode.sourcePaneId,
                    this.pickSlotMode.items,
                    slotEl,
                );
                this.exitPickSlotMode();
                return;
            }

            // 2. 分组头部操作
            const groupHeader = e.target.closest('.st-stitcher-group-header');
            if (groupHeader) {
                const groupId = groupHeader.dataset.groupId;
                const actionBtn = e.target.closest('[data-group-action]');
                if (actionBtn) {
                    e.stopPropagation();
                    this.handleGroupAction(paneId, groupId, actionBtn.dataset.groupAction);
                    return;
                }
                const pane = this.panes[paneId];
                if (pane.collapsedGroups.has(groupId)) {
                    pane.collapsedGroups.delete(groupId);
                } else {
                    pane.collapsedGroups.add(groupId);
                }
                this.renderPaneList(paneId);
                return;
            }

            // 3. 条目勾选
            const checkbox = e.target.closest('.st-stitcher-checkbox');
            if (checkbox) {
                const uid = checkbox.dataset.uid;
                const pane = this.panes[paneId];
                if (checkbox.checked) pane.selectedUids.add(uid);
                else pane.selectedUids.delete(uid);
                this.syncSelectionVisuals(paneId);
                return;
            }

            // 4. 条目动作按钮
            const btn = e.target.closest('[data-item-action]');
            if (!btn) return;
            const itemEl = btn.closest('.st-stitcher-item');
            const uid = itemEl?.dataset?.uid;
            if (!uid) return;
            const action = btn.dataset.itemAction;

            if (action === 'expand') {
                this.toggleItemExpand(paneId, uid, itemEl);
            } else if (action === 'toggle-enable') {
                this.toggleItemEnabled(paneId, uid, itemEl, btn);
            } else if (action === 'delete') {
                this.deleteSingleItem(paneId, uid);
            }
        });

        // 原地编辑输入委托（改名、改提示词、改 meta，绝不重绘整列！）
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

    async loadPaneTarget(paneId, kind, targetName) {
        const pane = this.panes[paneId];
        pane.kind = kind;
        pane.targetName = targetName;
        pane.selectedUids.clear();
        pane.expandedUids.clear();
        pane.collapsedGroups.clear();
        pane.searchQuery = '';
        if (pane.dom.search) pane.dom.search.value = '';

        this.renderPaneHeader(paneId);

        if (!targetName) {
            pane.draft = null;
            pane.dom.listScroll.innerHTML = `<div style="padding:32px;text-align:center;opacity:0.6;">暂无可用的${kind === 'preset' ? '预设' : '世界书'}</div>`;
            this.syncDirtyBadges();
            return;
        }

        pane.loading = true;
        pane.dom.listScroll.innerHTML = `<div style="padding:32px;text-align:center;opacity:0.7;"><i class="fa-solid fa-spinner fa-spin"></i> 正在加载 ${escapeHtml(targetName)}...</div>`;

        try {
            pane.draft = kind === 'preset'
                ? await loadPresetDraft(targetName)
                : await loadWorldInfoDraft(targetName);

            // 同步柏宝箱默认的折叠状态
            if (pane.kind === 'preset' && Array.isArray(pane.draft.groups)) {
                pane.draft.groups.forEach(g => {
                    if (g.collapsed) pane.collapsedGroups.add(g.id);
                });
            }
        } catch (err) {
            console.error('[Stitcher] Load failed:', err);
            pane.draft = null;
            pane.dom.listScroll.innerHTML = `<div style="padding:24px;color:var(--st-stitch-danger);">加载失败：${escapeHtml(err?.message || String(err))}</div>`;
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

        const list = pane.kind === 'preset' ? this.presetList : this.worldList;
        const select = pane.dom.select;
        select.innerHTML = '';
        if (list.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = pane.kind === 'preset' ? '(无预设)' : '(无世界书)';
            select.appendChild(opt);
        } else {
            list.forEach(name => {
                const opt = document.createElement('option');
                opt.value = name;
                const isCurPreset = pane.kind === 'preset' && name === this.defaultPreset;
                opt.textContent = isCurPreset ? `★ ${name} (当前激活)` : name;
                select.appendChild(opt);
            });
            if (pane.targetName && list.includes(pane.targetName)) {
                select.value = pane.targetName;
            }
        }

        pane.dom.newGroupBtn.style.display = pane.kind === 'preset' ? 'inline-flex' : 'none';
        pane.dom.expandAllBtn.style.display = (pane.kind === 'preset' && (pane.draft?.groups?.length || 0) > 0) ? 'inline-flex' : 'none';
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

    // 渲染条目列表（含柏宝箱分组与每两个条目之间的明显插入槽）
    renderPaneList(paneId) {
        const pane = this.panes[paneId];
        const container = pane.dom.listScroll;
        const prevScrollTop = container.scrollTop;

        if (!pane.draft) return;

        const items = pane.draft.items;
        const query = pane.searchQuery;
        const matchesQuery = (item) => {
            if (!query) return true;
            return item.name.toLowerCase().includes(query)
                || item.content.toLowerCase().includes(query)
                || (item.keyText && item.keyText.toLowerCase().includes(query));
        };

        const htmlParts = [];

        if (pane.kind === 'preset' && pane.draft.groups.length > 0 && !query) {
            // 按柏宝箱的呈现顺序构造顶层块（未分组条目 & 分组块）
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
                    blocks.push({
                        type: 'item',
                        item,
                        globalIndex,
                    });
                }
            });

            // 空分组也展示出来，方便用户直接往新建分组里拖条目！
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

            // 顶部插入槽
            const firstBlockLabel = blocks[0]
                ? (blocks[0].type === 'group' ? `分组「${truncate(blocks[0].group.name)}」` : `「${truncate(blocks[0].item.name)}」`)
                : '列表顶部';
            htmlParts.push(this.renderDropSlotHtml(paneId, 0, '', `顶部`, `✦ 插入到最顶部（${firstBlockLabel} 之前）✦`));

            blocks.forEach((block, bIdx) => {
                const nextBlock = blocks[bIdx + 1];
                if (block.type === 'item') {
                    htmlParts.push(this.renderItemHtml(pane, block.item));
                    const afterIndex = block.globalIndex + 1;
                    const nextName = nextBlock
                        ? (nextBlock.type === 'group' ? `分组「${truncate(nextBlock.group.name)}」` : `「${truncate(nextBlock.item.name)}」`)
                        : '列表底部';
                    htmlParts.push(this.renderDropSlotHtml(
                        paneId,
                        afterIndex,
                        '',
                        `插入到「${truncate(block.item.name, 10)}」下方`,
                        `✦ 插入到「${truncate(block.item.name)}」与 ${nextName} 之间 ✦`,
                    ));
                } else {
                    htmlParts.push(this.renderGroupHtml(pane, block));
                    const afterIndex = block.entries.length > 0 ? block.lastGlobalIndex + 1 : items.length;
                    const nextName = nextBlock
                        ? (nextBlock.type === 'group' ? `分组「${truncate(nextBlock.group.name)}」` : `「${truncate(nextBlock.item.name)}」`)
                        : '列表底部';
                    htmlParts.push(this.renderDropSlotHtml(
                        paneId,
                        afterIndex,
                        '',
                        `插入到分组「${truncate(block.group.name, 10)}」外部下方`,
                        `✦ 插入到分组「${truncate(block.group.name)}」与 ${nextName} 之间（组外）✦`,
                    ));
                }
            });
        } else {
            // 纯平铺列表（世界书 / 无分组预设 / 搜索结果）
            const visibleList = [];
            items.forEach((item, globalIndex) => {
                if (matchesQuery(item)) visibleList.push({ item, globalIndex });
            });

            if (visibleList.length === 0) {
                htmlParts.push(this.renderDropSlotHtml(paneId, items.length, '', '拖到这里插入', '✦ 松手插入到此处 ✦'));
                htmlParts.push(`<div style="padding:24px;text-align:center;opacity:0.55;">${query ? '没有匹配的条目' : '列表为空，可直接把条目拖到这里'}</div>`);
            } else {
                const firstItem = visibleList[0].item;
                htmlParts.push(this.renderDropSlotHtml(
                    paneId,
                    visibleList[0].globalIndex,
                    '',
                    '插入到最顶部',
                    `✦ 插入到最顶部（「${truncate(firstItem.name)}」之前）✦`,
                ));

                visibleList.forEach(({ item, globalIndex }, vIdx) => {
                    htmlParts.push(this.renderItemHtml(pane, item));
                    const next = visibleList[vIdx + 1];
                    const insertIdx = globalIndex + 1;
                    const activeLabel = next
                        ? `✦ 插入到「${truncate(item.name)}」与「${truncate(next.item.name)}」之间 ✦`
                        : `✦ 插入到「${truncate(item.name)}」下方（末尾）✦`;
                    htmlParts.push(this.renderDropSlotHtml(
                        paneId,
                        insertIdx,
                        '',
                        next ? `「${truncate(item.name, 8)}」与「${truncate(next.item.name, 8)}」之间` : '末尾',
                        activeLabel,
                    ));
                });
            }
        }

        container.innerHTML = htmlParts.join('');
        container.scrollTop = prevScrollTop;
        this.syncSelectionVisuals(paneId);
    }

    renderDropSlotHtml(paneId, insertIndex, groupId, shortLabel, activeLabel) {
        return `<div class="st-stitcher-drop-slot"
            data-pane-id="${paneId}"
            data-insert-index="${insertIndex}"
            data-group-id="${escapeHtml(groupId || '')}"
            data-slot-label="＋ ${escapeHtml(shortLabel)}"
            data-slot-active-label="${escapeHtml(activeLabel)}"></div>`;
    }

    renderGroupHtml(pane, block) {
        const g = block.group;
        const isCollapsed = pane.collapsedGroups.has(g.id);
        const entries = block.entries;

        let bodyHtml = '';
        if (!isCollapsed) {
            const parts = [];
            if (entries.length === 0) {
                parts.push(this.renderDropSlotHtml(
                    pane.id,
                    pane.draft.items.length,
                    g.id,
                    `拖入分组「${truncate(g.name, 10)}」`,
                    `✦ 松手放入分组「${truncate(g.name)}」内 ✦`,
                ));
                parts.push(`<div style="padding:10px;text-align:center;font-size:0.84em;opacity:0.55;">空分组（可将条目拖入此处）</div>`);
            } else {
                parts.push(this.renderDropSlotHtml(
                    pane.id,
                    entries[0].globalIndex,
                    g.id,
                    `放入分组顶部`,
                    `✦ 放入分组「${truncate(g.name)}」顶部（「${truncate(entries[0].item.name)}」之前）✦`,
                ));
                entries.forEach(({ item, globalIndex }, idx) => {
                    parts.push(this.renderItemHtml(pane, item));
                    const next = entries[idx + 1];
                    const activeLabel = next
                        ? `✦ 放入分组「${truncate(g.name)}」：「${truncate(item.name)}」与「${truncate(next.item.name)}」之间 ✦`
                        : `✦ 放入分组「${truncate(g.name)}」底部（「${truncate(item.name)}」之后）✦`;
                    parts.push(this.renderDropSlotHtml(
                        pane.id,
                        globalIndex + 1,
                        g.id,
                        next ? `组内：「${truncate(item.name, 8)}」与「${truncate(next.item.name, 8)}」之间` : `组内末尾`,
                        activeLabel,
                    ));
                });
            }
            bodyHtml = `<div class="st-stitcher-group-body">${parts.join('')}</div>`;
        } else {
            // 即使分组折叠，也提供一个组内快捷投入槽，方便直接把条目丢进折叠分组！
            bodyHtml = `
                <div style="padding: 2px 10px 4px;">
                    ${this.renderDropSlotHtml(
                        pane.id,
                        entries.length > 0 ? block.lastGlobalIndex + 1 : pane.draft.items.length,
                        g.id,
                        `投入折叠分组「${truncate(g.name, 10)}」`,
                        `✦ 松手直接投入分组「${truncate(g.name)}」末尾 ✦`,
                    )}
                </div>
            `;
        }

        return `
            <div class="st-stitcher-group" data-group-id="${escapeHtml(g.id)}">
                <div class="st-stitcher-group-header" data-group-id="${escapeHtml(g.id)}">
                    <i class="fa-solid ${isCollapsed ? 'fa-chevron-right' : 'fa-chevron-down'}" style="width:14px;text-align:center;"></i>
                    <div class="st-stitcher-group-title">
                        <i class="fa-solid fa-folder" style="color: var(--st-stitch-accent);"></i>
                        <span>${escapeHtml(g.name)}</span>
                        <span class="st-stitcher-group-count">${entries.length}</span>
                        ${g.enabled === false ? '<span class="st-stitcher-badge" style="color:#ff8588;">已关</span>' : ''}
                    </div>
                    <div class="st-stitcher-item-actions">
                        <button type="button" class="st-stitcher-icon-btn" data-group-action="toggle-enable" title="开关整组（柏宝箱兼容）">
                            <i class="fa-solid ${g.enabled !== false ? 'fa-toggle-on' : 'fa-toggle-off'}" style="${g.enabled !== false ? 'color:var(--st-stitch-insert);' : ''}"></i>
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

    renderItemHtml(pane, item) {
        const isSelected = pane.selectedUids.has(item.uid);
        const isExpanded = pane.expandedUids.has(item.uid);
        const disabledCls = item.enabled === false ? 'is-disabled' : '';
        const selectedCls = isSelected ? 'is-selected' : '';

        return `
            <div class="st-stitcher-item ${selectedCls} ${disabledCls}" data-uid="${escapeHtml(item.uid)}">
                <div class="st-stitcher-item-row">
                    <span class="st-stitcher-drag-handle" title="按住拖动（若已勾选多条，会一起拖动全部选中条目）">
                        <i class="fa-solid fa-grip-vertical"></i>
                    </span>
                    <input type="checkbox" class="st-stitcher-checkbox" data-uid="${escapeHtml(item.uid)}" ${isSelected ? 'checked' : ''} title="勾选以多选批量缝合">
                    <input type="text" class="st-stitcher-item-name-input" data-field="name" value="${escapeHtml(item.name)}" placeholder="条目名称..." title="点击直接编辑条目名字">
                    ${item.marker ? '<span class="st-stitcher-badge marker">标记</span>' : ''}
                    ${item.stitchedFrom ? `<span class="st-stitcher-badge stitched">缝自${escapeHtml(item.stitchedFrom)}</span>` : ''}
                    <div class="st-stitcher-item-actions">
                        <button type="button" class="st-stitcher-icon-btn ${isExpanded ? 'active' : ''}" data-item-action="expand" title="展开/收起并编辑提示词">
                            <i class="fa-solid ${isExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}"></i>
                        </button>
                        <button type="button" class="st-stitcher-icon-btn" data-item-action="toggle-enable" title="${item.enabled !== false ? '已启用（点击禁用）' : '已禁用（点击启用）'}">
                            <i class="fa-solid ${item.enabled !== false ? 'fa-toggle-on' : 'fa-toggle-off'}" style="${item.enabled !== false ? 'color:var(--st-stitch-insert);' : ''}"></i>
                        </button>
                        ${!item.marker ? `
                            <button type="button" class="st-stitcher-icon-btn danger" data-item-action="delete" title="从草稿删除条目">
                                <i class="fa-solid fa-trash-can"></i>
                            </button>
                        ` : ''}
                    </div>
                </div>
                ${isExpanded ? this.renderItemDetailHtml(pane, item) : ''}
            </div>
        `;
    }

    renderItemDetailHtml(pane, item) {
        if (pane.kind === 'preset') {
            const groupOptions = [
                `<option value="">（无分组）</option>`,
                ...(pane.draft?.groups || []).map(g =>
                    `<option value="${escapeHtml(g.id)}" ${item.groupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`,
                ),
            ].join('');

            return `
                <div class="st-stitcher-item-detail">
                    <div class="st-stitcher-meta-row">
                        <label>角色
                            <select data-field="role">
                                <option value="system" ${item.role === 'system' ? 'selected' : ''}>System</option>
                                <option value="user" ${item.role === 'user' ? 'selected' : ''}>User</option>
                                <option value="assistant" ${item.role === 'assistant' ? 'selected' : ''}>Assistant</option>
                            </select>
                        </label>
                        <label>注入方式
                            <select data-field="injection_position">
                                <option value="0" ${Number(item.injection_position) === 0 ? 'selected' : ''}>相对位置</option>
                                <option value="1" ${Number(item.injection_position) === 1 ? 'selected' : ''}>聊天内注入(@D)</option>
                            </select>
                        </label>
                        <label>深度
                            <input type="number" data-field="injection_depth" value="${Number(item.injection_depth ?? 4)}" style="width:58px;">
                        </label>
                        ${(pane.draft?.groups?.length || 0) > 0 ? `
                            <label>柏宝箱分组
                                <select data-field="groupId">${groupOptions}</select>
                            </label>
                        ` : ''}
                    </div>
                    <textarea class="st-stitcher-prompt-textarea" data-field="content" placeholder="${item.marker ? '系统占位标记通常无需提示词内容' : '在这里编辑提示词内容...'}">${escapeHtml(item.content)}</textarea>
                </div>
            `;
        } else {
            return `
                <div class="st-stitcher-item-detail">
                    <div class="st-stitcher-meta-row">
                        <label style="flex:1;min-width:160px;">关键词(逗号分隔)
                            <input type="text" data-field="keyText" value="${escapeHtml(item.keyText || '')}" placeholder="关键词1, 关键词2" style="flex:1;min-width:100px;">
                        </label>
                        <label>
                            <input type="checkbox" data-field="constant" ${item.constant ? 'checked' : ''}> 常驻蓝灯
                        </label>
                        <label>顺序
                            <input type="number" data-field="order" value="${Number(item.order ?? 100)}" style="width:62px;">
                        </label>
                        <label>深度
                            <input type="number" data-field="depth" value="${Number(item.depth ?? 4)}" style="width:54px;">
                        </label>
                    </div>
                    <textarea class="st-stitcher-prompt-textarea" data-field="content" placeholder="在这里编辑世界书条目提示词内容...">${escapeHtml(item.content)}</textarea>
                </div>
            `;
        }
    }

    // 局部展开/收起单条（不重绘整列，超大预设也秒开！）
    toggleItemExpand(paneId, uid, itemEl) {
        const pane = this.panes[paneId];
        const item = pane.draft?.items.find(i => i.uid === uid);
        if (!item) return;

        const expandBtn = itemEl.querySelector('[data-item-action="expand"]');
        const icon = expandBtn?.querySelector('i');
        const existingDetail = itemEl.querySelector('.st-stitcher-item-detail');

        if (pane.expandedUids.has(uid)) {
            pane.expandedUids.delete(uid);
            existingDetail?.remove();
            expandBtn?.classList.remove('active');
            if (icon) icon.className = 'fa-solid fa-chevron-down';
        } else {
            pane.expandedUids.add(uid);
            if (!existingDetail) {
                itemEl.insertAdjacentHTML('beforeend', this.renderItemDetailHtml(pane, item));
            }
            expandBtn?.classList.add('active');
            if (icon) icon.className = 'fa-solid fa-chevron-up';
        }
    }

    toggleItemEnabled(paneId, uid, itemEl, btn) {
        const pane = this.panes[paneId];
        const item = pane.draft?.items.find(i => i.uid === uid);
        if (!item) return;

        item.enabled = item.enabled === false;
        itemEl.classList.toggle('is-disabled', item.enabled === false);
        const icon = btn.querySelector('i');
        if (icon) {
            icon.className = `fa-solid ${item.enabled ? 'fa-toggle-on' : 'fa-toggle-off'}`;
            icon.style.color = item.enabled ? 'var(--st-stitch-insert)' : '';
        }
        this.markDirty(paneId);
    }

    deleteSingleItem(paneId, uid) {
        const pane = this.panes[paneId];
        if (!pane.draft) return;
        pane.draft.items = pane.draft.items.filter(i => i.uid !== uid);
        pane.selectedUids.delete(uid);
        pane.expandedUids.delete(uid);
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

        // 如果当前勾选了条目，顺便把勾选条目直接归入新分组
        if (pane.selectedUids.size > 0) {
            pane.draft.items.forEach(item => {
                if (pane.selectedUids.has(item.uid)) {
                    item.groupId = gid;
                }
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
        pane.dom.selectionBar.style.display = count > 0 ? 'flex' : 'none';
        pane.dom.selectionCount.textContent = `已选 ${count} 条（拖动任意勾选条目可一起拖走）`;

        pane.dom.listScroll.querySelectorAll('.st-stitcher-item').forEach(el => {
            const uid = el.dataset.uid;
            const checked = pane.selectedUids.has(uid);
            el.classList.toggle('is-selected', checked);
            const cb = el.querySelector('.st-stitcher-checkbox');
            if (cb && cb.checked !== checked) cb.checked = checked;
        });
    }

    // ====== 高性能 Pointer 拖拽（支持单条 & 多选 N 条跨栏/同栏拖到缝隙）======
    startDragCandidate(paneId, uid, event) {
        const pane = this.panes[paneId];
        if (!pane.draft) return;

        // 如果拖动的条目在已选集合里，则拖走所有已选条目（保持原顺序）；否则只拖这一条
        let dragItems = [];
        if (pane.selectedUids.has(uid) && pane.selectedUids.size > 1) {
            dragItems = pane.draft.items.filter(i => pane.selectedUids.has(i.uid));
        } else {
            const single = pane.draft.items.find(i => i.uid === uid);
            if (single) dragItems = [single];
        }
        if (dragItems.length === 0) return;

        this.exitPickSlotMode();
        this.drag.pending = true;
        this.drag.active = false;
        this.drag.pointerId = event.pointerId;
        this.drag.startX = event.clientX;
        this.drag.startY = event.clientY;
        this.drag.lastX = event.clientX;
        this.drag.lastY = event.clientY;
        this.drag.sourcePaneId = paneId;
        this.drag.items = dragItems;

        window.addEventListener('pointermove', this.boundPointerMove, { passive: false });
        window.addEventListener('pointerup', this.boundPointerUp);
        window.addEventListener('pointercancel', this.boundPointerUp);
    }

    activateDragVisuals() {
        this.drag.active = true;
        this.modalEl.classList.add('is-dragging');

        // 标记被拖走的源条目样式
        const sourcePane = this.panes[this.drag.sourcePaneId];
        const uidSet = new Set(this.drag.items.map(i => i.uid));
        sourcePane.dom.listScroll.querySelectorAll('.st-stitcher-item').forEach(el => {
            if (uidSet.has(el.dataset.uid)) el.classList.add('is-dragging-source');
        });

        // 创建硬件加速 Ghost 浮层
        const ghost = document.createElement('div');
        ghost.className = 'st-stitcher-drag-ghost';
        const label = this.drag.items.length > 1
            ? `<i class="fa-solid fa-layer-group"></i> 正在拖动 ${this.drag.items.length} 条条目`
            : `<i class="fa-solid fa-puzzle-piece"></i> ${escapeHtml(truncate(this.drag.items[0].name, 22))}`;
        ghost.innerHTML = label;
        ghost.style.transform = `translate3d(${this.drag.lastX + 14}px, ${this.drag.lastY + 14}px, 0)`;
        document.body.appendChild(ghost);
        this.drag.ghostEl = ghost;

        this.startAutoScrollLoop();
    }

    onPointerMove(event) {
        if (!this.drag.pending && !this.drag.active) return;

        this.drag.lastX = event.clientX;
        this.drag.lastY = event.clientY;

        if (this.drag.pending && !this.drag.active) {
            const dist = Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY);
            if (dist < 5) return;
            this.drag.pending = false;
            this.activateDragVisuals();
        }

        if (event.cancelable) event.preventDefault();

        if (!this.drag.rafId) {
            this.drag.rafId = requestAnimationFrame(() => {
                this.drag.rafId = null;
                this.updateDragFrame();
            });
        }
    }

    updateDragFrame() {
        if (!this.drag.active) return;

        if (this.drag.ghostEl) {
            this.drag.ghostEl.style.transform = `translate3d(${this.drag.lastX + 14}px, ${this.drag.lastY + 14}px, 0)`;
        }

        // 查找指针所在面板里最近的一个插入槽（两个条目之间的位置）
        const x = this.drag.lastX;
        const y = this.drag.lastY;
        let targetPaneId = null;

        for (const pid of ['left', 'right']) {
            const scrollEl = this.panes[pid].dom.listScroll;
            const rect = scrollEl.getBoundingClientRect();
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                targetPaneId = pid;
                break;
            }
        }

        let bestSlot = null;
        if (targetPaneId) {
            const slots = this.panes[targetPaneId].dom.listScroll.querySelectorAll('.st-stitcher-drop-slot');
            let bestDist = 48; // 吸附半径 48px，极易对准两个条目之间！
            for (const slot of slots) {
                const r = slot.getBoundingClientRect();
                const cy = (r.top + r.bottom) * 0.5;
                const d = Math.abs(y - cy);
                if (d < bestDist) {
                    bestDist = d;
                    bestSlot = slot;
                }
            }
        }

        if (this.drag.activeSlotEl !== bestSlot) {
            this.drag.activeSlotEl?.classList.remove('is-active');
            this.drag.activeSlotEl = bestSlot;
            this.drag.activeSlotEl?.classList.add('is-active');
        }
    }

    startAutoScrollLoop() {
        const tick = () => {
            if (!this.drag.active) {
                this.drag.autoScrollRafId = null;
                return;
            }
            const x = this.drag.lastX;
            const y = this.drag.lastY;
            for (const pid of ['left', 'right']) {
                const scrollEl = this.panes[pid].dom.listScroll;
                const rect = scrollEl.getBoundingClientRect();
                if (x >= rect.left && x <= rect.right) {
                    const edge = 56;
                    if (y > rect.top && y < rect.top + edge) {
                        scrollEl.scrollTop -= Math.ceil(((rect.top + edge - y) / edge) * 14);
                    } else if (y < rect.bottom && y > rect.bottom - edge) {
                        scrollEl.scrollTop += Math.ceil(((y - (rect.bottom - edge)) / edge) * 14);
                    }
                }
            }
            this.drag.autoScrollRafId = requestAnimationFrame(tick);
        };
        this.drag.autoScrollRafId = requestAnimationFrame(tick);
    }

    async onPointerUp() {
        window.removeEventListener('pointermove', this.boundPointerMove);
        window.removeEventListener('pointerup', this.boundPointerUp);
        window.removeEventListener('pointercancel', this.boundPointerUp);

        if (this.drag.rafId) {
            cancelAnimationFrame(this.drag.rafId);
            this.drag.rafId = null;
        }
        if (this.drag.autoScrollRafId) {
            cancelAnimationFrame(this.drag.autoScrollRafId);
            this.drag.autoScrollRafId = null;
        }

        const wasActive = this.drag.active;
        const dropSlot = this.drag.activeSlotEl;
        const sourcePaneId = this.drag.sourcePaneId;
        const dragItems = this.drag.items;

        this.drag.pending = false;
        this.drag.active = false;
        this.drag.activeSlotEl = null;
        this.drag.items = [];

        this.drag.ghostEl?.remove();
        this.drag.ghostEl = null;
        this.modalEl?.classList.remove('is-dragging');
        dropSlot?.classList.remove('is-active');

        this.overlayEl?.querySelectorAll('.is-dragging-source').forEach(el => {
            el.classList.remove('is-dragging-source');
        });

        if (wasActive && dropSlot && dragItems.length > 0) {
            await this.executeInsertAtSlot(sourcePaneId, dragItems, dropSlot);
        }
    }

    // 点选插槽快捷缝合模式
    enterPickSlotMode(sourcePaneId) {
        const pane = this.panes[sourcePaneId];
        if (!pane.draft || pane.selectedUids.size === 0) return;
        const items = pane.draft.items.filter(i => pane.selectedUids.has(i.uid));
        if (items.length === 0) return;

        this.pickSlotMode = { active: true, sourcePaneId, items };
        this.modalEl.classList.add('is-pick-slot-mode');
        this.modalEl.querySelector('[data-action="cancel-pick"]').style.display = 'inline-flex';
        window.toastr?.info?.(`请点击目标栏中任意绿色虚线缝隙，将已选的 ${items.length} 条插入到两个条目之间`);
    }

    exitPickSlotMode() {
        this.pickSlotMode = { active: false, sourcePaneId: null, items: [] };
        this.modalEl?.classList.remove('is-pick-slot-mode');
        const btn = this.modalEl?.querySelector('[data-action="cancel-pick"]');
        if (btn) btn.style.display = 'none';
    }

    // 执行真正的插入/重排（草稿级，点击保存才落盘生效）
    async executeInsertAtSlot(sourcePaneId, sourceItems, slotEl) {
        const targetPaneId = slotEl.dataset.paneId;
        const rawInsertIndex = Number(slotEl.dataset.insertIndex);
        const targetGroupId = slotEl.dataset.groupId || null;
        const targetPane = this.panes[targetPaneId];

        if (!targetPane?.draft) {
            window.toastr?.warning?.('目标栏未加载预设或世界书');
            return;
        }

        if (sourcePaneId === targetPaneId) {
            // 同栏内移动排序 / 移入或移出柏宝箱分组
            const movingUidSet = new Set(sourceItems.map(i => i.uid));
            const list = targetPane.draft.items;
            let adjustedIndex = rawInsertIndex;

            for (let i = 0; i < Math.min(rawInsertIndex, list.length); i++) {
                if (movingUidSet.has(list[i].uid)) {
                    adjustedIndex -= 1;
                }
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
            // 跨栏缝合（复制并自动转换格式：预设<->预设 / 预设<->世界书 / 世界书<->世界书）
            const clonedItems = [];
            for (const src of sourceItems) {
                const cloned = await cloneItemForTargetDraft(src, targetPane.draft, targetGroupId);
                clonedItems.push(cloned);
            }

            const safeIdx = Math.max(0, Math.min(rawInsertIndex, targetPane.draft.items.length));
            targetPane.draft.items.splice(safeIdx, 0, ...clonedItems);

            // 缝合后自动取消源侧多选，避免误操作
            this.panes[sourcePaneId].selectedUids.clear();
            this.syncSelectionVisuals(sourcePaneId);

            this.markDirty(targetPaneId);
            this.renderPaneList(targetPaneId);
            window.toastr?.success?.(`已将 ${clonedItems.length} 条缝合到「${targetPane.targetName}」草稿中（点击保存后生效）`);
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
        const saveAllBtn = this.modalEl?.querySelector('[data-action="save-all"]');
        if (badge) badge.style.display = anyDirty ? 'inline-flex' : 'none';
        if (saveAllBtn) saveAllBtn.disabled = !anyDirty;

        for (const pid of ['left', 'right']) {
            const pane = this.panes[pid];
            const dirty = Boolean(pane.draft?.dirty);
            pane.dom.root?.classList.toggle('is-dirty', dirty);
            if (pane.dom.savePaneBtn) {
                pane.dom.savePaneBtn.disabled = !dirty;
            }
        }
    }

    async savePane(paneId) {
        const pane = this.panes[paneId];
        if (!pane?.draft || !pane.draft.dirty) return true;

        try {
            await saveDraftImmediate(pane.draft);
            this.syncDirtyBadges();

            // 如果另一栏开的是同一个预设/世界书，顺便无损同步刷新一下另一栏
            const otherId = paneId === 'left' ? 'right' : 'left';
            const other = this.panes[otherId];
            if (other.draft && other.kind === pane.kind && other.targetName === pane.targetName) {
                await this.loadPaneTarget(otherId, other.kind, other.targetName);
            }

            window.toastr?.success?.(`已保存「${pane.targetName}」并立即生效！`);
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

    // 切换单栏目标前的未保存拦截
    async confirmBeforeSwitchingPane(paneId) {
        const pane = this.panes[paneId];
        if (!pane.draft?.dirty) return true;

        const choice = await this.showThreeChoiceConfirm(
            `「${pane.targetName}」有未保存的缝合修改`,
            '切换前需要先保存这些修改吗？未保存的缝合内容将会丢失。',
            {
                saveText: '保存并切换',
                stayText: '继续留在当前',
                discardText: '不保存依旧切换',
            },
        );

        if (choice === 'save') {
            return await this.savePane(paneId);
        }
        if (choice === 'discard') {
            return true;
        }
        return false;
    }

    // 退出工作台时的未保存提示（保存 / 继续 / 依旧返回）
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
            '还有未保存的缝合修改！',
            `以下内容修改后尚未保存：<br><b>${dirtyNames.map(escapeHtml).join('、')}</b><br>请选择要如何处理？`,
            {
                saveText: '保存并退出',
                stayText: '继续编辑',
                discardText: '不保存，依旧返回',
            },
        );

        if (choice === 'save') {
            const ok = await this.saveAllDirty();
            if (ok) this.closeNow();
        } else if (choice === 'discard') {
            this.closeNow();
        }
        // choice === 'stay' 留在页面继续编辑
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

            document.body.appendChild(mask);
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
            if (!document.querySelector('.st-stitcher-confirm-mask')) {
                e.preventDefault();
                e.stopPropagation();
                this.requestClose();
            }
        }
    }

    closeNow() {
        this.exitPickSlotMode();
        document.removeEventListener('keydown', this.boundKeydown, true);
        this.overlayEl?.remove();
        this.overlayEl = null;
        this.modalEl = null;
        this.isOpen = false;
    }
}
