'use strict';

// 极简 DOM 桩：纯对象元素，不含任何布局或选择器逻辑。只够驱动「用
// createElement/append/classList/事件」的界面模块（如 ui/state-panel.mjs）。
// 与 test/ui.index.integration.test.js 里的那份语义一致；那边留在原处不动。

function makeClassList(el) {
    return {
        add(...names) { for (const name of names) el._classes.add(name); },
        remove(...names) { for (const name of names) el._classes.delete(name); },
        contains(name) { return el._classes.has(name); },
        toggle(name, force) {
            const next = force === undefined ? !el._classes.has(name) : !!force;
            if (next) el._classes.add(name); else el._classes.delete(name);
            return next;
        },
    };
}

function makeElement(tag) {
    const el = {
        tagName: String(tag).toUpperCase(),
        _classes: new Set(),
        children: [],
        listeners: Object.create(null),
        attributes: Object.create(null),
        parentElement: null,
        className: '',
        textContent: '',
        id: '',
        type: '',
        value: '',
        checked: false,
        hidden: false,
        disabled: false,
        placeholder: '',
        setAttribute(name, value) { this.attributes[name] = String(value); },
        getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
        append(...nodes) { for (const node of nodes) this.appendChild(node); },
        appendChild(node) { this.children.push(node); node.parentElement = this; return node; },
        removeChild(node) {
            const index = this.children.indexOf(node);
            if (index >= 0) this.children.splice(index, 1);
            node.parentElement = null;
            return node;
        },
        get firstChild() { return this.children[0] || null; },
        addEventListener(type, handler) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(handler);
        },
        removeEventListener() {},
        click() { this.emit('click'); },
        // 触发监听器：input / change 等由测试显式发出。
        emit(type) {
            for (const handler of this.listeners[type] || []) handler({ target: this, type });
        },
    };
    el.classList = makeClassList(el);
    return el;
}

function install() {
    const documentStub = {
        readyState: 'loading',
        body: makeElement('body'),
        createElement(tag) { return makeElement(tag); },
        getElementById() { return null; },
        querySelector() { return null; },
        addEventListener() {},
    };
    globalThis.document = documentStub;
    return documentStub;
}

function findAll(node, predicate, found = []) {
    if (predicate(node)) found.push(node);
    for (const child of node.children) findAll(child, predicate, found);
    return found;
}

// 让异步的点击处理跑完：钩子都立即返回，几个事件循环轮次足够。
async function settle() {
    for (let index = 0; index < 10; index += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

module.exports = { makeElement, install, findAll, settle };
