/**
 * 侧栏资源管理器回归测试。
 *
 * 背景（0.2.x 线上问题）：Windows 宿主返回的根目录路径是反斜杠形式
 * （`D:\Repos\xystack`），而 `buildFileTree` 把树节点路径统一成了正斜杠
 * （`D:/Repos/xystack/.claude`）。根目录本身因为 `clean()` 会归一化所以能列出
 * 子项，但点击子文件夹时按根路径前缀匹配节点全部失配，`handleNodeExpand`
 * 直接返回，表现为「箭头翻开了、子项永远不出来」。
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileExplorer } from '../src/components/FileExplorer';
import { setBackend, type HostDirEntry } from '../shim/host';
import { isPathInRoot, normalizeRootPath, normalizeRoots } from '../src/utils/workspaceRoots';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dir = (path: string): HostDirEntry => ({
    name: path.split('/').pop() ?? path, path, isDirectory: true, size: 0, modified: 0,
});
const file = (path: string, size = 12): HostDirEntry => ({
    name: path.split('/').pop() ?? path, path, isDirectory: false, size, modified: 0,
});

const ROOT = 'D:\\Repos\\xystack';

const TREE: Record<string, HostDirEntry[]> = {
    'D:/Repos/xystack': [dir('D:/Repos/xystack/.claude'), dir('D:/Repos/xystack/docs'), file('D:/Repos/xystack/README.md')],
    'D:/Repos/xystack/.claude': [file('D:/Repos/xystack/.claude/settings.json')],
    'D:/Repos/xystack/docs': [file('D:/Repos/xystack/docs/guide.md')],
};

const tick = async (times = 6) => {
    for (let i = 0; i < times; i += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    setBackend({
        readFile: async () => null,
        writeFile: async () => undefined,
        listDir: async (path) => TREE[path.replace(/\\/g, '/').replace(/\/+$/, '')] ?? [],
        pickFile: async () => null,
        pickFolder: async () => null,
        pickSave: async () => null,
        confirm: async () => true,
        message: async () => undefined,
        openExternal: () => undefined,
        readClipboard: async () => '',
        writeClipboard: async () => undefined,
    });
});

afterEach(async () => {
    await act(async () => { root.unmount(); });
    setBackend(null);
    delete (window as any).__ZITEXT_HOST_BACKEND__;
});

const rowByName = (name: string): HTMLElement | undefined =>
    [...container.querySelectorAll<HTMLElement>('.ft-row')].find((row) => row.querySelector('.ft-name')?.textContent === name);

describe('工作区根路径归一化', () => {
    it('反斜杠根路径与正斜杠节点路径可以正确匹配', () => {
        expect(normalizeRootPath('D:\\Repos\\xystack\\')).toBe('D:/Repos/xystack');
        expect(normalizeRootPath('C:\\')).toBe('C:/');
        expect(normalizeRoots(['D:\\Repos\\xystack\\', 'D:/Repos/xystack', 'C:\\'])).toEqual(['D:/Repos/xystack', 'C:/']);
        expect(isPathInRoot('D:\\Repos\\xystack', 'D:/Repos/xystack/.claude')).toBe(true);
        expect(isPathInRoot('D:/Repos/xystack', 'D:/Repos/xystack')).toBe(true);
        expect(isPathInRoot('D:/Repos/xystack', 'D:/Repos/xystack2/a.txt')).toBe(false);
        expect(isPathInRoot('D:/Repos/xystack', 'd:/repos/XYSTACK/a.txt')).toBe(true);
    });
});

describe('资源管理器展开文件夹', () => {
    it('Windows 反斜杠根目录下点击文件夹能加载子项', async () => {
        await act(async () => {
            root.render(createElement(FileExplorer, {
                folderPath: ROOT,
                onFolderOpen: () => {},
                onFileSelect: () => {},
                onClose: () => {},
                collapsed: false,
                width: 260,
                onWidthChange: () => {},
            }));
        });
        await tick();
        expect(rowByName('.claude')).toBeDefined();

        await act(async () => {
            rowByName('.claude')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        });
        await tick();

        expect(rowByName('settings.json')).toBeDefined();
    });
});
