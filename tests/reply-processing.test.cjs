const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const textTools = require('../relay-text.js');
const { processReply } = textTools;
const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
    .replace(/^import .* from '.*';/gm, '').replace(/^export /gm, '');
const spacing = { doubleNewlines: true };
const placeholder = { ensureStatusPlaceholder: true };
const both = { ...spacing, ...placeholder };
const tag = '<StatusPlaceHolderImpl/>';

test('disabled options preserve the exact input', () => {
    const text = '  第一段\r\n第二段\n\n第三段  \n';
    assert.equal(processReply(text), text);
    assert.equal(processReply(text, {}), text);
});

test('adds only missing blank lines in mixed content', () => {
    assert.equal(processReply('一\n二\n\n三\n四\n\n\n五', spacing), '一\n\n二\n\n三\n\n四\n\n\n五');
    assert.equal(processReply('一\n \t\n二', spacing), '一\n \t\n二');
    assert.equal(processReply('\n一\n二\n', spacing), '\n一\n\n二\n');
    assert.equal(processReply('整段没有换行。第二句。', spacing), '整段没有换行。第二句。');
});

test('preserves Windows, legacy and mixed line endings', () => {
    for (const eol of ['\r\n', '\r', '\n']) {
        assert.equal(processReply(`一${eol}二${eol}${eol}三`, spacing), `一${eol}${eol}二${eol}${eol}三`);
    }
    assert.equal(processReply('一\r\n二\n三', spacing), '一\r\n\r\n二\n\n三');
});

test('preserves fenced code internals while spacing surrounding paragraphs', () => {
    for (const fence of ['```', '~~~~']) {
        const code = `${fence}js\nconst a = 1;\nconst b = 2;\n${fence}`;
        assert.equal(processReply(`前文\n${code}\n后文`, spacing), `前文\n\n${code}\n\n后文`);
    }
    assert.equal(processReply('````\n```\na\nb\n````', spacing), '````\n```\na\nb\n````');
});

test('adds a missing terminal placeholder, including one only present in the middle', () => {
    assert.equal(processReply('一\n二  \n', placeholder), `一\n二\n\n${tag}`);
    assert.equal(processReply(`${tag}\n后文`, placeholder), `${tag}\n后文\n\n${tag}`);
    assert.equal(processReply('一\r\n二', placeholder), `一\r\n二\r\n\r\n${tag}`);
});

test('does not duplicate existing terminal markers or turn blank text into a reply', () => {
    for (const text of [`正文\n\n${tag}`, `正文\n<StatusPlaceHolderImpl /> \n`, '', ' \n\t']) {
        assert.equal(processReply(text, placeholder), text);
    }
});

test('both options work together and repeated processing is idempotent', () => {
    const input = '第一段\n第二段\n\n第三段';
    const expected = `第一段\n\n第二段\n\n第三段\n\n${tag}`;
    assert.equal(processReply(input, both), expected);
    assert.equal(processReply(expected, both), expected);
});

function createHost(saved = { manualRelay: { enabled: false } }, fetchImpl = async () => Response.json({ count: 3, ids: [1, 2, 3] })) {
    // Minimal host/DOM boundary: run the real settings and transport handlers.
    const appended = [];
    const requests = [];
    const element = () => {
        const children = new Map();
        return {
            checked: false, value: '', textContent: '', open: false,
            querySelector(selector) {
                if (!children.has(selector)) children.set(selector, element());
                return children.get(selector);
            },
            setAttribute() {}, addEventListener() {}, remove() {},
            showModal() { this.open = true; }, close() { this.open = false; },
            append(child) { appended.push(child); },
        };
    };
    const panel = element();
    let persisted;
    const ctx = {
        extensionSettings: structuredClone(saved),
        eventSource: { on() {}, removeListener() {} }, eventTypes: {},
        getCurrentChatId: () => 'test-chat',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-TOKEN': 'test-csrf' }),
        saveSettingsDebounced() { persisted = structuredClone(this.extensionSettings); },
    };
    const env = vm.createContext({
        ...textTools,
        core: { itemizedPrompts: [] },
        AbortController, DOMException, setTimeout, clearTimeout,
        window: {
            SillyTavern: { getContext: () => ctx },
            fetch: (url, init) => { requests.push({ url, init }); return fetchImpl(url, init); },
        },
        document: {
            baseURI: 'https://example.test/', body: panel,
            createElement: element, getElementById: () => null,
            querySelector: selector => selector.startsWith('#extensions_settings') ? panel : null,
        },
        location: { origin: 'https://example.test' }, URL, Request, Response,
    });
    vm.runInContext(source, env);
    ctx.saveChat = async () => {
        await env.window.fetch('/api/chats/save', { method: 'POST', body: '{}' });
    };
    return { env, ctx, appended, requests, get persisted() { return persisted; } };
}

test('reply controls use existing settings, take effect on confirm and persist for later dialogs', async () => {
    const host = createHost({ manualRelay: { enabled: false, ...spacing } });
    const messages = [{ role: 'user', content: '测试' }];
    const turn = host.env.askForReply(messages);
    const dialog = host.appended[0];
    const newline = dialog.querySelector('[data-double-newlines]');
    const marker = dialog.querySelector('[data-status-placeholder]');
    assert.equal(newline.checked, true);
    assert.equal(marker.checked, false);
    marker.checked = true;
    marker.onchange();
    dialog.querySelector('#relay-answer').value = '一\n二';
    dialog.querySelector('[data-save]').onclick();
    assert.equal(await turn, '一\n\n二\n\n' + tag);
    const restored = createHost(host.persisted);
    const next = restored.env.askForReply(messages);
    const again = restored.appended[0];
    assert.equal(again.querySelector('[data-status-placeholder]').checked, true);
    for (const selector of ['[data-double-newlines]', '[data-status-placeholder]']) {
        const option = again.querySelector(selector);
        option.checked = false;
        option.onchange();
    }
    again.querySelector('#relay-answer').value = '一\n二';
    again.querySelector('[data-save]').onclick();
    assert.equal(await next, '一\n二');
    assert.equal(restored.persisted.manualRelay.enabled, false);
});

test('confirming a pasted reply applies saved options to normal and streaming responses', async () => {
    for (const stream of [false, true]) {
        const host = createHost({ manualRelay: { enabled: false, ...both } });
        const result = host.env.relayFetch('/api/backends/chat-completions/generate', {
            method: 'POST', body: JSON.stringify({
                chat_completion_source: 'custom', custom_url: 'https://manual-relay.invalid/v1',
                messages: [{ role: 'user', content: 'hello' }], stream,
            }),
        });
        const dialog = host.appended[0];
        dialog.querySelector('#relay-answer').value = '一\n二';
        dialog.querySelector('[data-save]').onclick();
        const response = await result;
        const packet = stream ? JSON.parse((await response.text()).split('\n')[0].slice(6)) : await response.json();
        const content = stream ? packet.choices[0].delta.content : packet.choices[0].message.content;
        assert.equal(content, `一\n\n二\n\n${tag}`);
    }
});

test('restore the selected formatting after host cleanup only for a direct relay reply', () => {
    const host = createHost({ manualRelay: { enabled: true, ...both } });
    host.ctx.powerUserSettings = { collapse_newlines: true, trim_sentences: true };
    host.ctx.chat = [
        { mes: '一\n二', extra: { api: 'custom', model: 'manual-relay' } },
        { mes: '三\n四', extra: { api: 'manual', model: 'manual-relay' } },
        { mes: '五\n六', extra: { api: 'custom', model: 'other' } },
    ];
    for (const index of host.ctx.chat.keys()) host.env.finishNativeReply(index, 'normal');
    assert.deepEqual(host.ctx.chat.map(m => m.mes), ['一\n\n二\n\n' + tag, '三\n四', '五\n六']);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a parked turn releases generation and resumes only on its own user message', async () => {
    const host = createHost();
    host.ctx.powerUserSettings = { message_token_count_enabled: true };
    host.ctx.getTokenCountAsync = async (text, padding) => {
        assert.equal(text, '完整回复');
        assert.equal(padding, 0);
        return 27;
    };
    host.env.document.body.dataset = {};
    const anchor = { is_user: true, mes: '原问题' };
    const messages = [{ role: 'user', content: anchor.mes }];
    host.ctx.chat = [anchor];
    host.ctx.addOneMessage = () => {};
    host.ctx.eventSource.emit = async () => {};
    let stops = 0;
    host.ctx.stopGeneration = () => { stops++; };
    const turn = host.env.askForReply(messages, '角色甲', new AbortController().signal, anchor);
    const first = host.appended[0];
    const field = first.querySelector('#relay-answer');
    const malformed = '{\\"状态\\": 1}';
    field.value = malformed;
    field.oninput();
    first.querySelector('[data-repair-reply]').onclick();
    const parked = assert.rejects(turn, { name: 'AbortError' });
    await first.querySelector('[data-park]').onclick();
    await parked;
    assert.equal(stops, 1);
    const restored = JSON.parse(JSON.stringify(anchor));
    host.ctx.chat = [{ is_user: true, mes: '其他聊天' }];
    await host.env.resumeTurn(restored);
    assert.equal(host.appended.length, 1);
    host.ctx.chat = [restored];
    const saving = host.env.resumeTurn(restored);
    const reopened = host.appended[1];
    assert.equal(reopened.querySelector('#relay-answer').value, '{"状态": 1}');
    reopened.querySelector('[data-repair-reply]').onclick();
    assert.equal(reopened.querySelector('#relay-answer').value, malformed);
    assert.equal(reopened.querySelector('#relay-prompt').value, '[user]\n原问题');
    reopened.querySelector('#relay-answer').value = '完整回复';
    await reopened.querySelector('[data-save]').onclick();
    await saving;
    assert.equal(host.ctx.chat[1].mes, '完整回复');
    assert.equal(host.ctx.chat[1].name, '角色甲');
    assert.equal(host.ctx.chat[1].extra.token_count, 27);
    assert.equal(host.ctx.chat[1].swipe_info[0].extra.token_count, 27);
    assert.equal(restored.extra.manualRelayDraft, undefined);
    await host.env.resumeTurn(restored);
    assert.equal(host.ctx.chat.length, 2);
    assert.equal(host.requests.filter(r => r.url === '/api/chats/save').length, 2);
});

test('failed park and resume keep the draft editable, with one reply after retry', async () => {
    let offline = true;
    const host = createHost(undefined, async url => {
        if (url === '/api/chats/save') return new Response('', { status: offline ? 503 : 200 });
        return tokenResponse(1);
    });
    const anchor = { is_user: true, mes: '天气' };
    host.ctx.chat = [anchor];
    host.ctx.stopGeneration = () => {};
    host.ctx.eventSource.emit = async () => {};
    host.ctx.addOneMessage = () => {};
    host.env.document.body.dataset = {};
    const turn = host.env.askForReply([{ role: 'user', content: anchor.mes }], '角色', undefined, anchor);
    const parked = assert.rejects(turn, { name: 'AbortError' });
    const first = host.appended[0];
    first.querySelector('#relay-answer').value = '草稿';
    await first.querySelector('[data-park]').onclick();
    assert.equal(first.open, true);
    assert.equal(anchor.extra.manualRelayDraft, undefined);
    offline = false;
    await first.querySelector('[data-park]').onclick();
    await parked;
    const saving = host.env.resumeTurn(anchor);
    const dialog = host.appended[1];
    const text = dialog.querySelector('#relay-answer');
    assert.equal(text.value, '草稿');
    text.value = '完整回复';
    offline = true;
    await dialog.querySelector('[data-save]').onclick();
    assert.equal(dialog.open, true);
    assert.equal(text.value, '完整回复');
    assert.equal(host.ctx.chat.length, 1);
    assert.equal(anchor.extra.manualRelayDraft.reply, '草稿');
    offline = false;
    await dialog.querySelector('[data-save]').onclick();
    await saving;
    assert.deepEqual(host.ctx.chat.map(m => m.mes), ['天气', '完整回复']);
});
const tokenResponse = count => Response.json({ count, ids: Array.from({ length: count }, (_, i) => i) });

test('each reference uses its own local tokenizer without changing the connection', async () => {
    const host = createHost();
    const before = structuredClone(host.ctx.extensionSettings);
    const text = JSON.stringify([{ role: 'user', content: '你好\n😀' }], null, 2);
    for (const profile of ['gpt-4o', 'claude', 'gemma', 'deepseek']) {
        const signal = new AbortController().signal;
        assert.equal(await host.env.countPromptTokens(text, profile, host.ctx, signal), 3);
        const request = host.requests.at(-1);
        assert.equal(request.url, `/api/tokenizers/openai/encode?model=${profile}`);
        assert.equal(request.init.method, 'POST');
        assert.equal(request.init.headers['X-CSRF-TOKEN'], 'test-csrf');
        assert.equal(request.init.headers['Content-Type'], 'application/json');
        assert.equal(JSON.parse(request.init.body).text, text);
        assert.equal(request.init.signal, signal);
    }
    assert.deepEqual(host.ctx.extensionSettings, before);
    await assert.rejects(host.env.countPromptTokens(text, '__proto__', host.ctx));
    assert.equal(host.requests.length, 4);
});

test('invalid counts and server errors are rejected instead of displaying guessed measurements', async () => {
    const responses = [
        () => new Response('error', { status: 500 }),
        () => new Response('not JSON'),
        () => Response.json(null),
        ...[
            { count: 0, ids: [] }, { count: 20, ids: [] }, { count: -1, ids: [] },
            { count: 1.5, ids: [1] }, { count: '1', ids: [1] }, { count: 1 },
        ].map(value => () => Response.json(value)),
    ];
    for (const response of responses) {
        const host = createHost(undefined, async () => response());
        await assert.rejects(host.env.countPromptTokens('非空正文', 'gemma', host.ctx));
    }
});

test('counter displays compact approximate tokens and keeps Unicode character count in the tooltip', async () => {
    const host = createHost(undefined, async () => tokenResponse(1234));
    const dialog = host.env.document.createElement('dialog');
    const stop = host.env.startPromptCounter(dialog, '你好😀', host.ctx);
    assert.equal(dialog.querySelector('#relay-token-profile').value, 'gpt-4o');
    await settle();
    assert.equal(dialog.querySelector('[data-prompt-stats]').textContent, '~ 1,234 tk');
    assert.match(dialog.querySelector('[data-prompt-stats]').title, /3 字符/);
    stop();
});

test('DeepSeek reference is saved, restored and preserves reply settings', async () => {
    const host = createHost({ manualRelay: { enabled: false, ...both } });
    const dialog = host.env.document.createElement('dialog');
    const stop = host.env.startPromptCounter(dialog, '正文', host.ctx);
    const select = dialog.querySelector('#relay-token-profile');
    select.value = 'deepseek';
    select.onchange();
    assert.deepEqual(host.persisted.manualRelay, { enabled: false, ...both, tokenProfile: 'deepseek' });
    const restored = createHost(host.persisted);
    const restoredDialog = restored.env.document.createElement('dialog');
    const stopRestored = restored.env.startPromptCounter(restoredDialog, '正文', restored.ctx);
    assert.equal(restoredDialog.querySelector('#relay-token-profile').value, 'deepseek');
    assert.equal(restored.requests[0].url, '/api/tokenizers/openai/encode?model=deepseek');
    await settle();
    stop();
    stopRestored();
});

test('legacy GPT choice migrates to the unified GPT reference without losing other preferences', async () => {
    const host = createHost({ manualRelay: { enabled: false, ...both, tokenProfile: 'gpt-4' } });
    const dialog = host.env.document.createElement('dialog');
    const stop = host.env.startPromptCounter(dialog, '正文', host.ctx);
    assert.equal(dialog.querySelector('#relay-token-profile').value, 'gpt-4o');
    assert.deepEqual(host.persisted.manualRelay, { enabled: false, ...both, tokenProfile: 'gpt-4o' });
    await settle();
    stop();
});

test('unknown saved reference falls back to a known profile', async () => {
    const host = createHost({ manualRelay: { enabled: false, tokenProfile: 'unknown' } });
    const dialog = host.env.document.createElement('dialog');
    const stop = host.env.startPromptCounter(dialog, '正文', host.ctx);
    assert.equal(dialog.querySelector('#relay-token-profile').value, 'gpt-4o');
    await settle();
    stop();
});

test('changing reference aborts old work and late responses cannot overwrite the latest result', async () => {
    const resolves = [];
    const host = createHost(undefined, () => new Promise(resolve => resolves.push(resolve)));
    const dialog = host.env.document.createElement('dialog');
    const stop = host.env.startPromptCounter(dialog, '正文', host.ctx);
    const select = dialog.querySelector('#relay-token-profile');
    select.value = 'claude';
    select.onchange();
    assert.equal(host.requests[0].init.signal.aborted, true);
    resolves[1](tokenResponse(7));
    await settle();
    assert.equal(dialog.querySelector('[data-prompt-stats]').textContent, '~ 7 tk');
    resolves[0](tokenResponse(99));
    await settle();
    assert.equal(dialog.querySelector('[data-prompt-stats]').textContent, '~ 7 tk');
    select.value = 'gemma';
    select.onchange();
    stop();
    const stoppedText = dialog.querySelector('[data-prompt-stats]').textContent;
    assert.equal(host.requests[2].init.signal.aborted, true);
    resolves[2](tokenResponse(50));
    await settle();
    assert.equal(dialog.querySelector('[data-prompt-stats]').textContent, stoppedText);
});

test('timeout aborts counting and keeps characters with an unavailable message', async () => {
    const host = createHost(undefined, (_url, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    let timeout;
    let cleared = false;
    host.env.setTimeout = (callback, delay) => { assert.equal(delay, 8000); timeout = callback; return 42; };
    host.env.clearTimeout = timer => { if (timer === 42) cleared = true; };
    const dialog = host.env.document.createElement('dialog');
    const stop = host.env.startPromptCounter(dialog, '你好😀', host.ctx);
    timeout();
    await settle();
    assert.equal(host.requests[0].init.signal.aborted, true);
    assert.equal(cleared, true);
    assert.equal(dialog.querySelector('[data-prompt-stats]').textContent, 'tk 暂不可用');
    stop();
});

test('counting the exact copied text does not block copying or submitting, and closes with the dialog', async () => {
    const host = createHost(undefined, (_url, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    let copied;
    host.env.navigator = { clipboard: { async writeText(text) { copied = text; } } };
    const messages = [{ role: 'user', name: '角色', content: '你好\n😀' }];
    const pending = host.env.askForReply(messages);
    const dialog = host.appended[0];
    await dialog.querySelector('[data-copy]').onclick();
    assert.equal(copied, '[user · 角色]\n你好\n😀');
    assert.equal(JSON.parse(host.requests[0].init.body).text, copied);
    assert.equal(dialog.querySelector('[role="status"]').textContent, '已复制');
    dialog.querySelector('#relay-answer').value = '回复';
    dialog.querySelector('[data-save]').onclick();
    assert.equal(await pending, '回复');
    assert.equal(host.requests[0].init.signal.aborted, true);
    await settle();
});

test('status JSON stays verbatim through two copies with role, name and content parts', async () => {
    const host = createHost();
    let copied;
    host.env.navigator = { clipboard: { async writeText(text) { copied = text; } } };
    const state = '<status>\n{\n  "好感度": 70,\n  "台词": "她说：\\"好\\"",\n  "地址": "https://example.org/"\n}\n</status>';
    const messages = [
        { role: 'system', content: '规则\n' + state },
        { role: 'user', name: '阿宁', content: [{ type: 'text', text: '继续' }] },
    ];
    const first = '[system]\n规则\n' + state + '\n\n[user · 阿宁]\n继续';
    for (const expected of [first, first + '\n\n[assistant]\n' + state]) {
        const pending = host.env.askForReply(messages);
        const dialog = host.appended.at(-1);
        await dialog.querySelector('[data-copy]').onclick();
        assert.equal(copied, expected);
        assert.equal(dialog.querySelector('[data-repair-history]').hidden, true);
        const field = dialog.querySelector('#relay-answer');
        field.value = state;
        field.oninput();
        assert.equal(dialog.querySelector('[data-repair-reply]').hidden, true);
        dialog.querySelector('[data-save]').onclick();
        const saved = await pending;
        assert.equal(saved, state);
        messages.push({ role: 'assistant', content: saved });
    }
});

test('inline media is represented once as a short attachment label in the prompt and parked snapshot', () => {
    const url = 'data:image/png;base64,' + 'A'.repeat(1000000);
    const attachment = { type: 'image_url', image_url: { url } };
    const remote = { type: 'image_url', image_url: { url: 'https://example.org/photo.png' } };
    const messages = [{ role: 'user', content: [{ type: 'text', text: '看这里' }, attachment, remote] }];
    const snapshot = textTools.preparePrompt(messages);
    assert.match(snapshot.original, /看这里\n\[图片，/);
    assert.equal(snapshot.original.includes(remote.image_url.url), true);
    assert.ok(snapshot.original.length < 200);
    assert.ok(JSON.stringify(snapshot.messages).length < 300);
    assert.equal(textTools.preparePrompt(snapshot.messages).original, snapshot.original);
    assert.equal(attachment.image_url.url, url);
});

test('repair is optional, reversible and confined to invalid JSON in assistant text', async () => {
    const host = createHost();
    const bad = '<status>\n[{\\"op\\":\\"replace\\",\\"path\\":\\"/好感度\\",\\"value\\":71}]\n</status>';
    const good = '<status>\n[{"op":"replace","path":"/好感度","value":71}]\n</status>';
    const messages = [{ role: 'system', content: bad }, { role: 'assistant', content: bad }];
    const turn = host.env.askForReply(messages);
    const dialog = host.appended[0];
    const history = dialog.querySelector('[data-repair-history]');
    const prompt = dialog.querySelector('#relay-prompt');
    assert.equal(history.hidden, false);
    const before = prompt.value;
    history.onclick();
    assert.equal(prompt.value, '[system]\n' + bad + '\n\n[assistant]\n' + good);
    assert.equal(JSON.parse(host.requests.at(-1).init.body).text, prompt.value);
    assert.equal(messages[1].content, bad);
    history.onclick();
    assert.equal(prompt.value, before);

    const reply = dialog.querySelector('#relay-answer');
    const fix = dialog.querySelector('[data-repair-reply]');
    const prose = '正文 \\"引号\\"、换行符 \\n 和路径 C:\\temp\\a\n';
    reply.value = prose + bad;
    reply.oninput();
    assert.equal(fix.hidden, false);
    fix.onclick();
    assert.equal(reply.value, prose + good);
    fix.onclick();
    assert.equal(reply.value, prose + bad);
    fix.onclick();
    dialog.querySelector('[data-save]').onclick();
    assert.equal(await turn, prose + good);
});

test('quote repair leaves unrelated escapes, valid JSON and incomplete blocks alone', () => {
    const repair = textTools.repairStatusQuotes;
    for (const text of [
        '她说 \\"好\\"。<div class=\\"x\\"></div>',
        '{"台词":"她说：\\"好\\"","url":"https://example.org/","换行":"\\n"}',
        '{"备注":"} {\\"状态\\":1} {"}',
        '{\\"缺失值\\": }',
        '{\\"未写完\\": 1',
    ]) assert.equal(repair(text), text);
    assert.equal(repair('{/"心情/": /"晴/"}'), '{"心情": "晴"}');
    assert.equal(repair('{\\"备注\\":\\"左括号 [\\"}'), '{"备注":"左括号 ["}');
    assert.equal(repair('{\\"A\\":1}\n{\\"B\\":2}'), '{"A":1}\n{"B":2}');
});

test('code block preference adds one final line to preview, clipboard and token input', async () => {
    const messages = [{ role: 'user', content: '原文\n第二行' }];
    const original = '[user]\n原文\n第二行';
    const withInstruction = original + '\n\n把整条回复放进纯文本代码块里输出';
    const host = createHost();
    const pending = host.env.askForReply(messages);
    const dialog = host.appended[0];
    const option = dialog.querySelector('[data-code-block]');
    let copied;
    host.env.navigator = { clipboard: { async writeText(text) { copied = text; } } };
    assert.equal(option.checked, false);
    for (const enabled of [true, false, true]) {
        option.checked = enabled;
        option.onchange();
        const expected = enabled ? withInstruction : original;
        assert.equal(dialog.querySelector('#relay-prompt').value, expected);
        assert.equal(JSON.parse(host.requests.at(-1).init.body).text, expected);
        await dialog.querySelector('[data-copy]').onclick();
        assert.equal(copied, expected);
    }
    dialog.querySelector('#relay-answer').value = '回复原文';
    dialog.querySelector('[data-save]').onclick();
    assert.equal(await pending, '回复原文');
    const restored = createHost(host.persisted);
    const next = restored.env.askForReply(messages);
    const nextDialog = restored.appended[0];
    assert.equal(nextDialog.querySelector('[data-code-block]').checked, true);
    assert.equal(nextDialog.querySelector('#relay-prompt').value, withInstruction);
    nextDialog.querySelector('#relay-answer').value = '下一轮';
    nextDialog.querySelector('[data-save]').onclick();
    assert.equal(await next, '下一轮');
});

test('pasting with an old saveOnPaste preference waits for explicit confirmation', async () => {
    const host = createHost({ manualRelay: { saveOnPaste: true } });
    const turn = host.env.askForReply([{ role: 'user', content: '测试' }]);
    const dialog = host.appended[0];
    assert.doesNotMatch(dialog.innerHTML, /data-save-on-paste/);
    const field = dialog.querySelector('#relay-answer');
    const save = dialog.querySelector('[data-save]');
    field.value = '第一行\n第二行';
    field.oninput({ inputType: 'insertFromPaste', isTrusted: true });
    assert.equal(dialog.open, true);
    assert.equal(save.disabled, false);
    save.onclick();
    assert.equal(await turn, field.value);
});
