// 预设/世界书缝合怪插件入口
import { StitcherWorkbench } from './workbench.js';

const LAUNCHER_ID_PRESET = 'st_stitcher_launch_preset_btn';
const LAUNCHER_ID_WI = 'st_stitcher_launch_wi_btn';
const LAUNCHER_ID_EXT_MENU = 'st_stitcher_ext_menu_item';

const workbench = new StitcherWorkbench();

function createLaunchButton(id, label, onClick) {
    const btn = document.createElement('div');
    btn.id = id;
    btn.className = 'st-stitcher-launch-btn';
    btn.title = '打开预设/世界书双栏缝合工作台';
    btn.innerHTML = `<i class="fa-solid fa-scissors"></i><span>${label}</span>`;
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void onClick();
    });
    return btn;
}

// 在预设面板、世界书面板、以及顶部扩展魔棒菜单中注入轻量入口按钮（零轮询开销）
function injectLaunchButtons() {
    // 1. 预设管理头部入口（独立放在提示词管理区上方，不挤压原生预设下拉框）
    if (!document.getElementById(LAUNCHER_ID_PRESET)) {
        const presetAnchor = document.getElementById('completion_prompt_manager')
            || document.querySelector('#openai_settings .range-block-title')
            || document.querySelector('#settings_preset_openai')?.parentElement;
        if (presetAnchor) {
            const btn = createLaunchButton(LAUNCHER_ID_PRESET, '预设/世界书缝合', () => {
                return workbench.open({ leftKind: 'preset', rightKind: 'preset' });
            });
            btn.style.margin = '4px 0 8px';
            presetAnchor.insertBefore(btn, presetAnchor.firstChild);
        }
    }

    // 2. 世界书面板入口
    if (!document.getElementById(LAUNCHER_ID_WI)) {
        const wiAnchor = document.querySelector('#world_popup_entries_list')?.parentElement
            || document.querySelector('#world_editor_select')?.parentElement;
        if (wiAnchor) {
            const btn = createLaunchButton(LAUNCHER_ID_WI, '世界书/预设缝合', () => {
                return workbench.open({ leftKind: 'worldinfo', rightKind: 'preset' });
            });
            btn.style.margin = '4px 0 6px';
            wiAnchor.insertBefore(btn, wiAnchor.firstChild);
        }
    }

    // 3. 扩展菜单（魔棒）入口
    if (!document.getElementById(LAUNCHER_ID_EXT_MENU)) {
        const extMenu = document.getElementById('extensionsMenu');
        if (extMenu) {
            const item = document.createElement('div');
            item.id = LAUNCHER_ID_EXT_MENU;
            item.className = 'list-group-item flex-container flexGap5 interactable';
            item.tabIndex = 0;
            item.innerHTML = `<i class="fa-solid fa-scissors fa-fw"></i><span>预设/世界书缝合工作台</span>`;
            item.addEventListener('click', () => {
                void workbench.open({ leftKind: 'preset', rightKind: 'worldinfo' });
            });
            extMenu.appendChild(item);
        }
    }
}

// 4. 扩展设置面板快捷卡片
function injectSettingsCard() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('st_stitcher_settings_panel')) return;

    const wrapper = document.createElement('div');
    wrapper.id = 'st_stitcher_settings_panel';
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b><i class="fa-solid fa-scissors"></i> 预设/世界书缝合怪</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="padding: 8px 4px; display: none;">
            <p style="font-size: 0.9em; opacity: 0.85; margin: 0 0 8px;">
                支持预设↔预设、预设↔世界书、世界书↔世界书任意互缝，支持单条/多选拖到两个条目之间、在线改名/展开改词、兼容柏宝箱预设分组、保存立即热生效。
            </p>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button type="button" class="menu_button" id="st_stitcher_open_p2p"><i class="fa-solid fa-sliders"></i> 预设 ↔ 预设</button>
                <button type="button" class="menu_button" id="st_stitcher_open_p2w"><i class="fa-solid fa-book-open"></i> 预设 ↔ 世界书</button>
                <button type="button" class="menu_button" id="st_stitcher_open_w2w"><i class="fa-solid fa-books"></i> 世界书 ↔ 世界书</button>
            </div>
        </div>
    `;
    container.appendChild(wrapper);

    wrapper.querySelector('#st_stitcher_open_p2p')?.addEventListener('click', () => {
        void workbench.open({ leftKind: 'preset', rightKind: 'preset', forceKinds: true });
    });
    wrapper.querySelector('#st_stitcher_open_p2w')?.addEventListener('click', () => {
        void workbench.open({ leftKind: 'preset', rightKind: 'worldinfo', forceKinds: true });
    });
    wrapper.querySelector('#st_stitcher_open_w2w')?.addEventListener('click', () => {
        void workbench.open({ leftKind: 'worldinfo', rightKind: 'worldinfo', forceKinds: true });
    });
}

function bootstrap() {
    injectLaunchButtons();
    injectSettingsCard();

    // 轻量节流监听（防止预设面板被柏宝箱或其他插件重建后按钮消失）
    let timer = null;
    const observer = new MutationObserver(() => {
        if (timer) return;
        timer = setTimeout(() => {
            timer = null;
            if (
                !document.getElementById(LAUNCHER_ID_PRESET)
                || !document.getElementById(LAUNCHER_ID_WI)
                || !document.getElementById(LAUNCHER_ID_EXT_MENU)
            ) {
                injectLaunchButtons();
            }
        }, 400);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // 暴露全局快捷方法方便调试或其他脚本调用
    window.STStitcher = {
        open: (opts) => workbench.open(opts),
    };
}

if (typeof window.jQuery === 'function') {
    window.jQuery(bootstrap);
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
} else {
    bootstrap();
}
