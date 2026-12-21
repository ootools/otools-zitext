/**
 * 宿主桥回归测试：选择器必须走宿主的页面内 DOM 选择树，不能碰 OS 原生对话框。
 *
 * 背景（0.1.1 线上问题）：走宿主原生 picker 时，macOS 上对话框闪一下就再也
 * 弹不出来（原生 sheet 与宿主面板窗口的父子关系不稳定，第二次调用直接卡住）。
 * 现在选择器由宿主注入的 `window.otools.pickFromHostTree`（SDK 0.3.0 起
 * `pickFromHostTree` 直接委托给它）画在页面里，数据只来自宿主的只读目录命令
 * `tools_webview_browse_dialog`。这里把三条约束钉住：① 走宿主的
 * `pickFromHostTree`；② 绝不调用原生 picker / dialog；③ zitext 自己的应用命令
 * 走 `__TAURI_INTERNALS__`，不用原生 cdylib 桥 `invokeNative`。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { invoke } from '../shim/core';
import { listen } from '../shim/event';
import { getBackend, setBackend } from '../shim/host';
import { resetPickerMemory } from '../shim/hostTree';

type Call = { command: string; args: Record<string, unknown> };
type PickerOptions = { directory?: boolean; title?: string; startPath?: string };
type PickResult = { kind: 'picked' | 'cancelled'; source: 'host-tree'; paths: string[]; names: string[] };

let calls: Call[];
let nativeCalls: Call[];
let messages: string[];
let pickerCalls: PickerOptions[];
let hostCommands: Record<string, (args: Record<string, unknown>) => unknown>;

const installHost = (
    picker: (options: PickerOptions) => Promise<PickResult>,
    commands: Record<string, (args: Record<string, unknown>) => unknown> = {},
) => {
    calls = [];
    nativeCalls = [];
    messages = [];
    pickerCalls = [];
    hostCommands = {
        tools_webview_join_path: (args) => (args.parts as string[]).join('/'),
        tools_webview_remove_entry: () => null,
        tools_webview_rename_entry: () => null,
        tools_webview_log: () => null,
        otools_consume_open_files: () => ['/work/dropped.txt'],
        ...commands,
    };

    (window as any).__TAURI_INTERNALS__ = {
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
            calls.push({ command, args });
            const handler = hostCommands[command];
            if (!handler) throw new Error(`command not allowed: ${command}`);
            return handler(args);
        },
    };
    (window as any).otools = {
        readHostFile: async (path: string) => ({ path, name: path, size: 0, lastModified: 0, dataBase64: '' }),
        listHostDir: async () => [],
        writeHostFile: async () => undefined,
        pickFromHostTree: async (options: PickerOptions) => {
            pickerCalls.push({ ...options });
            return picker(options);
        },
        dialog: {
            open: async () => { throw new Error('不该走原生 dialog.open'); },
            save: async () => { throw new Error('不该走原生 dialog.save'); },
            message: async (message: string) => { messages.push(message); },
            confirm: async () => true,
        },
        // 原生 cdylib 桥：SDK 会对未登记的命令先试这里再回落宿主命令。
        invokeNative: async (method: string, payload: Record<string, unknown>) => {
            nativeCalls.push({ command: method, args: payload ?? {} });
            throw new Error('native disabled');
        },
    };
};

const picked = (path: string): PickResult => ({
    kind: 'picked',
    source: 'host-tree',
    paths: [path],
    names: [path.split('/').filter(Boolean).pop() ?? path],
});
const cancelled = (): PickResult => ({ kind: 'cancelled', source: 'host-tree', paths: [], names: [] });

const tick = async (times = 4) => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
    document.body.innerHTML = '';
    delete (window as any).__ZITEXT_HOST_BACKEND__;
    delete (window as any).__TAURI_INTERNALS__;
    delete (window as any).otools;
    delete (window as any).__OToolsEnv;
    resetPickerMemory();
    setBackend(null);
});

describe('页面内选择器（宿主 pickFromHostTree）', () => {
    it('打开文件夹：选目录模式，确认返回当前目录并记住起始目录', async () => {
        installHost(async () => picked('/work'));
        expect(await getBackend().pickFolder()).toBe('/work');
        expect(pickerCalls).toEqual([{ directory: true, title: '打开文件夹', startPath: undefined }]);

        // 第二次打开落在上次确认的目录。
        installHost(async () => picked('/work/sub'));
        await getBackend().pickFolder();
        expect(pickerCalls[0]).toEqual({ directory: true, title: '打开文件夹', startPath: '/work' });
    });

    it('打开文件：文件模式，返回选中的文件路径', async () => {
        installHost(async () => picked('/work/a.txt'));
        expect(await getBackend().pickFile()).toBe('/work/a.txt');
        expect(pickerCalls).toEqual([{ directory: false, title: '打开文件', startPath: undefined }]);
    });

    it('取消返回 null', async () => {
        installHost(async () => cancelled());
        expect(await getBackend().pickFolder()).toBeNull();
        expect(await getBackend().pickFile()).toBeNull();
    });

    it('从不调用 OS 原生 picker 或 dialog', async () => {
        installHost(async () => picked('/work'));
        await getBackend().pickFolder();
        await getBackend().pickFile();

        const forbidden = calls.filter((call) =>
            call.command === 'tools_webview_pick_folder'
            || call.command === 'tools_webview_pick_files'
            || call.command === 'tools_webview_pick_save_path'
            || call.command.startsWith('plugin:dialog|'));
        expect(forbidden).toEqual([]);
        expect(nativeCalls).toEqual([]);
    });

    it('选择器报错时向上抛出，不伪装成用户取消', async () => {
        installHost(async () => { throw new Error('permission denied'); });
        await expect(getBackend().pickFolder()).rejects.toThrow('permission denied');
    });

    it('另存为：先选目录，再输入文件名，经宿主 join_path 拼成完整路径', async () => {
        installHost(async () => picked('/work'));
        const pending = getBackend().pickSave('/work/note.txt');

        const input = await waitFor<HTMLInputElement>('[data-zt-name]');
        expect(input.value).toBe('note.txt');
        expect(pickerCalls[0]).toEqual({ directory: true, title: '另存为 · 选择目录', startPath: '/work/note.txt' });
        expect(document.querySelector('.otools-host-tree-path')?.textContent).toBe('/work');

        input.value = 'draft.md';
        click(document.querySelector('[data-zt-ok]'));

        expect(await pending).toBe('/work/draft.md');
        const join = calls.find((call) => call.command === 'tools_webview_join_path');
        expect(join?.args).toEqual({ parts: ['/work', 'draft.md'] });
    });

    it('另存为：文件名留空时不关闭，取消返回 null', async () => {
        installHost(async () => picked('/work'));
        const pending = getBackend().pickSave('/work/note.txt');

        const input = await waitFor<HTMLInputElement>('[data-zt-name]');
        input.value = '   ';
        click(document.querySelector('[data-zt-ok]'));
        await tick();
        expect(document.querySelector('[data-zt-name]')).not.toBeNull();

        click(document.querySelector('[data-zt-cancel]'));
        expect(await pending).toBeNull();
    });

    it('另存为：取消选择目录直接返回 null，不弹文件名输入', async () => {
        installHost(async () => cancelled());
        expect(await getBackend().pickSave('/work/note.txt')).toBeNull();
        expect(document.querySelector('[data-zt-name]')).toBeNull();
    });
});

describe('菜单动作往返', () => {
    it('open_folder 通过事件把选择器选中的路径交回上游', async () => {
        installHost(async () => picked('/work'));
        const payloads: unknown[] = [];
        const unlisten = await listen('folder-from-dialog', (event) => { payloads.push(event.payload); });

        await invoke('request_menu_action', { action: 'open_folder' });
        await unlisten();

        expect(payloads).toEqual(['/work']);
    });

    it('选择器报错时给用户弹错误提示，事件仍以 null 收尾', async () => {
        installHost(async () => { throw new Error('permission denied'); });
        const payloads: unknown[] = [];
        const unlisten = await listen('folder-from-dialog', (event) => { payloads.push(event.payload); });

        await invoke('request_menu_action', { action: 'open_folder' });
        await unlisten();

        expect(payloads).toEqual([null]);
        expect(messages.some((message) => message.includes('permission denied'))).toBe(true);
    });
});

describe('tauri 命令通道', () => {
    it('删除 / 重命名 / 待打开文件都走 __TAURI_INTERNALS__，不用原生 cdylib 桥', async () => {
        installHost(async () => cancelled());
        (window as any).__OToolsEnv = { pluginUuid: 'otools-zitext' };

        const backend = getBackend();
        await backend.removeFile!('/work/dead.txt');
        await backend.rename!('/work/a.txt', '/work/b.txt');
        expect(await backend.consumeOpenFiles!()).toEqual(['/work/dropped.txt']);

        expect(nativeCalls).toEqual([]);
        expect(calls.map((call) => call.command)).toEqual([
            'tools_webview_remove_entry',
            'tools_webview_rename_entry',
            'otools_consume_open_files',
        ]);
        expect(calls[1].args).toEqual({ request: { from: '/work/a.txt', to: '/work/b.txt' } });
        expect(calls[2].args).toEqual({ pluginUuid: 'otools-zitext' });
    });
});

async function waitFor<T extends Element>(selector: string): Promise<T> {
    for (let i = 0; i < 80; i += 1) {
        const found = document.querySelector(selector) as T | null;
        if (found) return found;
        await tick(2);
    }
    throw new Error(`等不到元素：${selector}`);
}

const click = (element: Element | null) => {
    if (!element) throw new Error('要点击的元素不存在');
    element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
};
