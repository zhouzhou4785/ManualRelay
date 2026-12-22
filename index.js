import { preparePrompt, processReply, repairStatusQuotes } from './relay-text.js';
import * as core from '../../../../script.js';

// SillyTavern's Custom source POSTs the assembled messages to its own backend.
// Answer just that transport, and only when the request selects our reserved URL.
const endpoint = 'https://manual-relay.invalid/v1';
const prefix = '/api/backends/chat-completions/';
const model = 'manual-relay';
const manualConnection = { api: 'openai', source: 'custom', url: endpoint, model };
const codeBlockInstruction = '把整条回复放进纯文本代码块里输出';
const context = () => window.SillyTavern.getContext();
let pending = null;

const tokenProfiles = [
    { id: 'gpt-4o', label: 'GPT' },
    { id: 'claude', label: 'Claude' },
    { id: 'gemma', label: 'Gemini' },
    { id: 'deepseek', label: 'DeepSeek' },
];

async function countPromptTokens(text, profile, ctx, signal) {
    if (!tokenProfiles.some(item => item.id === profile)) throw new Error('Unknown tokenizer');
    // Use the host's local encode endpoint asynchronously. getTextTokens is
    // synchronous, and the current connection's model is only our relay marker.
    const response = await window.fetch(`/api/tokenizers/openai/encode?model=${encodeURIComponent(profile)}`, {
        method: 'POST', headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ text }), signal,
    });
    if (!response.ok) throw new Error('Tokenizer unavailable');
    const data = await response.json();
    // The host can return empty ids with a guessed count when loading fails.
    // Do not present that fallback as the selected tokenizer's measurement.
    if (!Number.isSafeInteger(data?.count) || data.count < 0 ||
        !Array.isArray(data.ids) || data.ids.length !== data.count ||
        (text.length > 0 && data.count === 0)) throw new Error('Invalid token count');
    return data.count;
}

function startPromptCounter(dialog, text, ctx) {
    const select = dialog.querySelector('#relay-token-profile');
    const stats = dialog.querySelector('[data-prompt-stats]');
    const saved = ctx.extensionSettings.manualRelay?.tokenProfile;
    select.value = tokenProfiles.some(item => item.id === saved) ? saved : tokenProfiles[0].id;
    if (saved === 'gpt-4') {
        ctx.extensionSettings.manualRelay.tokenProfile = select.value;
        ctx.saveSettingsDebounced();
    }
    const characters = text.length - (text.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0);
    stats.title = `共 ${characters.toLocaleString('zh-CN')} 字符，按所选模型估算 token`;
    let active = null;
    function cancelActive() {
        const request = active;
        active = null;
        if (request) {
            clearTimeout(request.timer);
            request.controller.abort();
        }
    }
    async function refresh() {
        cancelActive();
        const request = { controller: new AbortController(), timer: null };
        active = request;
        stats.textContent = '~ … tk';
        request.timer = setTimeout(() => request.controller.abort(), 8000);
        try {
            const count = await countPromptTokens(text, select.value, ctx, request.controller.signal);
            if (active === request) stats.textContent = `~ ${count.toLocaleString('zh-CN')} tk`;
        } catch {
            if (active === request) stats.textContent = 'tk 暂不可用';
        } finally {
            clearTimeout(request.timer);
            if (active === request) active = null;
        }
    }
    select.onchange = () => {
        const prefs = ctx.extensionSettings.manualRelay ??= {};
        prefs.tokenProfile = select.value;
        ctx.saveSettingsDebounced();
        void refresh();
    };
    void refresh();
    return () => {
        select.onchange = null;
        cancelActive();
    };
}

function chatIdentity() {
    const ctx = context();
    return JSON.stringify([ctx.groupId, ctx.characterId, ctx.getCurrentChatId()]);
}

// Use the same counter as SillyTavern for saved floors, including reasoning.
// The selector in the dialog applies only to the prompt preview.
async function countFloor(ctx, message) {
    if (!ctx.powerUserSettings?.message_token_count_enabled) return;
    const text = (message.extra.reasoning || '') + message.mes;
    try {
        const count = await ctx.getTokenCountAsync(text, 0);
        if (count > 0 && text === (message.extra.reasoning || '') + message.mes) {
            message.extra.token_count = count;
        }
    } catch {
        // A tokenizer failure must not discard the user's pasted reply.
    }
}

// The host may collapse newlines or trim the final marker after handoff.
// Run the selected formatting on the resulting text before other listeners see it.
async function finishNativeReply(index, type) {
    if (type !== 'normal') return;
    const ctx = context();
    const message = ctx.chat[index];
    if (message?.extra?.api !== 'custom' || message.extra.model !== model) return;
    const prefs = ctx.extensionSettings.manualRelay;
    const settings = ctx.powerUserSettings;
    if (!prefs?.enabled) return;
    const text = settings.collapse_newlines || settings.trim_sentences
        ? processReply(message.mes, prefs) : message.mes;
    const changed = text !== message.mes;
    if (!changed && (message.extra.token_count || !settings.message_token_count_enabled)) return;
    message.mes = text;
    if (settings.message_token_count_enabled) {
        await countFloor(ctx, message);
        if (ctx.chat[index] !== message) return;
        const counter = document.querySelector(`#chat .mes[mesid="${index}"] .tokenCounterDisplay`);
        if (counter && message.extra.token_count) counter.textContent = message.extra.token_count + 't';
    }
    if (message.swipes) {
        core.syncMesToSwipe(index);
        if (changed) ctx.updateMessageBlock(index, message);
    }
}

function abortError() {
    return new DOMException('手动转发已结束', 'AbortError');
}

async function copyPrompt(field, status) {
    try {
        await navigator.clipboard.writeText(field.value);
        status.textContent = '已复制';
    } catch {
        field.focus();
        field.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch { /* Use native selection. */ }
        status.textContent = copied ? '已复制' : '已选中，请手动复制';
    }
}

// Keep the floor index while scanning. A new reply may shift every later button.
function renderWaitingTurns() {
    const form = document.getElementById('send_form');
    if (!form) return;
    let bar = document.getElementById('manual-relay-waiting');
    const waiting = [];
    context().chat.forEach((message, index) => {
        if (!message.is_user || !message.extra?.manualRelayDraft) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.innerHTML = '<i class="fa-solid fa-reply" aria-hidden="true"></i><span></span>';
        const excerpt = message.mes.trim().slice(0, 24);
        button.lastElementChild.textContent = '待回填 #' + index + (excerpt ? ' · ' + excerpt : '');
        button.onclick = () => resumeTurn(message);
        waiting.push(button);
    });
    if (!waiting.length) {
        bar?.remove();
        return;
    }
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'manual-relay-waiting';
        form.prepend(bar);
    }
    bar.replaceChildren(...waiting);
}

async function resumeTurn(anchor) {
    const draft = anchor.extra?.manualRelayDraft;
    if (pending || !draft || !context().chat.includes(anchor) || document.body.dataset.generating) return;
    if (document.querySelector('#curEditTextarea, .reasoning_edit_textarea')) {
        window.toastr?.info('请先完成当前楼层的编辑。');
        return;
    }
    try {
        await askForReply(draft.messages, draft.character, undefined, anchor);
    } catch (error) {
        if (error.name !== 'AbortError') window.toastr?.error(error.message);
    }
}

function createAnswer(character, text) {
    const date = new Date().toISOString();
    const extra = { api: 'manual', model, gen_id: Date.now() };
    return {
        name: character, is_user: false, is_system: false, mes: text, send_date: date, extra,
        swipe_id: 0, swipes: [text], swipe_info: [{ send_date: date, extra: { ...extra } }],
    };
}

// The host catches save errors. Confirm its actual save response before releasing
// the modal, including for discard. A timeout with no request also counts as failure.
let savingTurn = null;
async function saveTurn(ctx, anchor, draft, answer) {
    const at = ctx.chat.indexOf(anchor) + 1;
    if (!at || savingTurn) throw new Error('聊天已变化');
    const previous = anchor.extra?.manualRelayDraft;
    // The host reserves 'at' for this turn before the dialog opens. Prompts
    // belonging to later floors move with them when this reply is inserted.
    const shifted = answer && at < ctx.chat.length
        ? core.itemizedPrompts.filter(prompt => prompt.mesId > at) : [];
    const attempt = { chat: chatIdentity(), ok: false };
    savingTurn = attempt;
    anchor.extra ??= {};
    if (draft) anchor.extra.manualRelayDraft = draft;
    else delete anchor.extra.manualRelayDraft;
    if (answer) ctx.chat.splice(at, 0, answer);
    for (const prompt of shifted) prompt.mesId++;
    try {
        await ctx.saveChat();
        if (!attempt.ok) throw new Error('未确认保存');
    } catch (error) {
        if (previous) anchor.extra.manualRelayDraft = previous;
        else delete anchor.extra.manualRelayDraft;
        if (answer && ctx.chat[at] === answer) ctx.chat.splice(at, 1);
        for (const prompt of shifted) prompt.mesId--;
        throw error;
    } finally {
        savingTurn = null;
    }
    return at;
}

async function showAnswer(ctx, at, answer) {
    const current = () => context().chat[at] === answer;
    if (!current()) return;
    const before = JSON.stringify(answer.extra);
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, at, 'normal');
    if (!current()) return;
    if (at === ctx.chat.length - 1) {
        ctx.addOneMessage(answer);
    } else {
        const first = core.getFirstDisplayedMessageId();
        const startIndex = Number.isFinite(first) ? Math.max(first, at) : 0;
        await core.redisplayChat({ startIndex, fade: false });
    }
    if (!current()) return;
    await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, at, 'normal');
    // Only an extension editing the new reply needs another host save.
    if (current() && (answer.mes !== answer.swipes[0] || JSON.stringify(answer.extra) !== before)) {
        core.syncMesToSwipe(at);
        await ctx.saveChat();
    }
}

function createDialog(character) {
    const dialog = document.createElement('dialog');
    dialog.className = 'st-manual-relay';
    dialog.setAttribute('aria-labelledby', 'relay-title');
    // User, character and prompt data are assigned exclusively as text or values.
    dialog.innerHTML = `
        <header class="relay-heading">
            <h2 id="relay-title">手动转发</h2>
            <span class="relay-character"></span>
            <button type="button" data-park hidden><i class="fa-solid fa-minus" aria-hidden="true"></i>收起</button>
        </header>
        <div class="relay-body">
            <div class="relay-row">
                <label for="relay-prompt">提示词</label>
                <span class="relay-counter">
                    <select id="relay-token-profile" aria-label="计数参考" title="计数参考">
                        ${tokenProfiles.map(item => `<option value="${item.id}">${item.label}</option>`).join('')}
                    </select>
                    <i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
                </span>
                <span data-prompt-stats aria-live="polite"></span>
                <button type="button" data-copy autofocus><i class="fa-regular fa-copy" aria-hidden="true"></i>复制</button>
            </div>
            <textarea id="relay-prompt" rows="4" readonly spellcheck="false"></textarea>
            <div class="relay-options">
                <label><input type="checkbox" data-code-block>回复用纯文本代码块</label>
                <button type="button" data-repair-history hidden>修正历史引号</button>
            </div>
            <div class="relay-row">
                <label for="relay-answer">粘贴回复</label>
                <button type="button" data-repair-reply hidden>修正引号</button>
            </div>
            <textarea id="relay-answer" rows="5" spellcheck="false"></textarea>
            <div class="relay-options">
                <label><input type="checkbox" data-double-newlines>自动补齐双换行</label>
                <label><input type="checkbox" data-status-placeholder>补齐文末状态标记</label>
            </div>
        </div>
        <footer class="relay-actions">
            <span role="status" aria-live="polite"></span>
            <button type="button" data-cancel>取消</button>
            <button type="button" data-save disabled>确定</button>
        </footer>`;
    dialog.querySelector('.relay-character').textContent = character || '';
    return dialog;
}

// Each open turn owns its options. Changing a checkbox updates the default
// for future turns without changing other parked drafts.
function bindFields(dialog, ctx, messages, draft) {
    const snapshot = preparePrompt(messages);
    const prefs = ctx.extensionSettings.manualRelay ??= {};
    const prompt = dialog.querySelector('#relay-prompt');
    const reply = dialog.querySelector('#relay-answer');
    const save = dialog.querySelector('[data-save]');
    const status = dialog.querySelector('[role="status"]');
    const historyButton = dialog.querySelector('[data-repair-history]');
    const replyButton = dialog.querySelector('[data-repair-reply]');
    const options = {};
    const fields = {
        codeBlockReply: '[data-code-block]',
        doubleNewlines: '[data-double-newlines]',
        ensureStatusPlaceholder: '[data-status-placeholder]',
    };
    for (const [key, selector] of Object.entries(fields)) {
        const input = dialog.querySelector(selector);
        input.checked = draft?.[key] ?? prefs[key] ?? false;
        options[key] = input.checked;
        input.onchange = () => {
            options[key] = input.checked;
            prefs[key] = input.checked;
            ctx.saveSettingsDebounced();
            if (key === 'codeBlockReply') refreshPrompt();
        };
    }

    let stopCounting;
    let repairHistory = !!snapshot.corrected && draft?.repairHistory === true;
    historyButton.hidden = !snapshot.corrected;
    function refreshPrompt() {
        stopCounting?.();
        const text = repairHistory ? snapshot.corrected : snapshot.original;
        historyButton.textContent = repairHistory ? '撤销历史修正' : '修正历史引号';
        prompt.value = options.codeBlockReply ? text + '\n\n' + codeBlockInstruction : text;
        status.textContent = '';
        stopCounting = startPromptCounter(dialog, prompt.value, ctx);
    }
    historyButton.onclick = () => {
        repairHistory = !repairHistory;
        refreshPrompt();
    };
    dialog.querySelector('[data-copy]').onclick = () => copyPrompt(prompt, status);
    refreshPrompt();

    reply.value = draft?.reply ?? '';
    let originalReply = draft?.originalReply ?? null;
    let correctedReply = reply.value;
    function updateReply() {
        correctedReply = originalReply === null ? repairStatusQuotes(reply.value) : reply.value;
        replyButton.textContent = originalReply === null ? '修正引号' : '撤销修正';
        replyButton.hidden = originalReply === null && correctedReply === reply.value;
        save.disabled = !reply.value.trim();
    }
    reply.oninput = () => {
        originalReply = null;
        updateReply();
    };
    replyButton.onclick = () => {
        if (originalReply === null) {
            originalReply = reply.value;
            reply.value = correctedReply;
            replyButton.textContent = '撤销修正';
        } else {
            reply.value = originalReply;
            originalReply = null;
            replyButton.textContent = '修正引号';
        }
    };
    updateReply();
    return {
        stop: () => stopCounting(),
        answer: () => processReply(reply.value, options),
        draft: () => ({
            messages: snapshot.messages, reply: reply.value, repairHistory, ...options,
            ...(originalReply !== null && { originalReply }),
        }),
    };
}

function askForReply(messages, character, signal, anchor = null) {
    if (signal?.aborted) throw abortError();
    if (pending) throw new Error('请先完成当前的手动转发。');

    const chat = chatIdentity();
    const ctx = context();
    const dialog = createDialog(character);
    const previousDraft = anchor?.extra?.manualRelayDraft;
    const park = dialog.querySelector('[data-park]');
    const cancel = dialog.querySelector('[data-cancel]');
    const status = dialog.querySelector('[role="status"]');
    park.hidden = !anchor;
    if (previousDraft) cancel.textContent = '放弃本轮';
    const fields = bindFields(dialog, ctx, messages, previousDraft);

    return new Promise((resolve, reject) => {
        const viewport = window.visualViewport;
        function fitKeyboard() {
            const top = viewport.offsetTop;
            const bottom = Math.max(0, window.innerHeight - viewport.height - top);
            dialog.style.setProperty('--relay-top', top + 'px');
            dialog.style.setProperty('--relay-bottom', bottom + 'px');
            dialog.style.setProperty('--relay-height', Math.floor(viewport.height * .94) + 'px');
        }
        const onAbort = () => finish();
        const onChatChange = () => { if (chatIdentity() !== chat) finish(); };
        function finish(value) {
            if (pending !== onAbort) return;
            pending = null;
            fields.stop();
            viewport?.removeEventListener('resize', fitKeyboard);
            viewport?.removeEventListener('scroll', fitKeyboard);
            signal?.removeEventListener('abort', onAbort);
            ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, onChatChange);
            if (dialog.open) dialog.close();
            dialog.remove();
            if (value === undefined) reject(abortError());
            else resolve(value);
        }
        function dismiss() {
            finish();
            if (signal && chatIdentity() === chat) ctx.stopGeneration?.();
        }
        async function commitDraft(draft, answer) {
            if (dialog.inert || pending !== onAbort || chatIdentity() !== chat) return;
            if (!ctx.chat.includes(anchor) || anchor.extra?.manualRelayDraft !== previousDraft) return finish();
            dialog.inert = true;
            status.textContent = '保存中…';
            let at;
            try {
                if (answer) {
                    await countFloor(ctx, answer);
                    if (pending !== onAbort || chatIdentity() !== chat || anchor.extra?.manualRelayDraft !== previousDraft) return finish();
                    answer.swipe_info[0].extra = { ...answer.extra };
                }
                at = await saveTurn(ctx, anchor, draft, answer);
            } catch {
                dialog.inert = false;
                status.textContent = '保存失败，请检查连接后重试。';
                return;
            }
            renderWaitingTurns();
            if (!answer) return dismiss();
            try {
                await showAnswer(ctx, at, answer);
            } catch {
                window.toastr?.warning('回复已保存，刷新后可查看。');
            }
            finish(answer.mes);
        }
        function parkTurn() {
            return commitDraft({ character, ...fields.draft() });
        }
        pending = onAbort;
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChange);
        signal?.addEventListener('abort', onAbort, { once: true });
        dialog.addEventListener('cancel', event => {
            event.preventDefault();
            if (dialog.inert) return;
            if (previousDraft) parkTurn();
            else dismiss();
        });
        dialog.addEventListener('close', onAbort);
        cancel.onclick = previousDraft ? () => commitDraft(null) : dismiss;
        park.onclick = parkTurn;
        dialog.querySelector('[data-save]').onclick = () => {
            if (chatIdentity() !== chat || signal?.aborted) return finish();
            if (dialog.inert) return;
            const text = fields.answer();
            if (!text.trim()) return;
            if (previousDraft) return commitDraft(null, createAnswer(character, text));
            finish(text);
        };
        document.body.append(dialog);
        try {
            dialog.showModal();
            if (viewport) {
                fitKeyboard();
                viewport.addEventListener('resize', fitKeyboard);
                viewport.addEventListener('scroll', fitKeyboard);
            }
        } catch (error) {
            finish();
            window.toastr?.error(error.message);
        }
    });
}

function completion(content, stream) {
    const choice = { index: 0, finish_reason: 'stop' };
    if (!stream) {
        return Response.json({ model, choices: [{ ...choice, message: { role: 'assistant', content } }] });
    }
    const packet = { model, choices: [{ ...choice, delta: { role: 'assistant', content } }] };
    return new Response('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
    });
}

const nativeFetch = window.fetch;
async function relayFetch(input, init) {
    const forward = () => nativeFetch.call(window, input, init);
    const request = input instanceof Request ? input : null;
    const method = init?.method ?? request?.method ?? 'GET';
    if (method.toUpperCase() !== 'POST') return forward();
    const target = request?.url ?? String(input);
    if (savingTurn && target === '/api/chats/save' && savingTurn.chat === chatIdentity()) {
        const attempt = savingTurn;
        const result = await forward();
        attempt.ok = result.ok;
        return result;
    }
    if (!target.includes(prefix)) return forward();
    const url = new URL(target, document.baseURI);
    if (url.origin !== location.origin ||
        (url.pathname !== prefix + 'status' && url.pathname !== prefix + 'generate')) return forward();

    const body = init?.body ?? (request ? await request.clone().text() : null);
    if (typeof body !== 'string' || !body.includes('manual-relay.invalid')) return forward();
    let data;
    try { data = JSON.parse(body); } catch { return forward(); }
    if (data.chat_completion_source !== 'custom' ||
        String(data.custom_url).replace(/\/+$/, '') !== endpoint) return forward();

    if (url.pathname === prefix + 'status') {
        return Response.json({ data: [{ id: model, object: 'model' }] });
    }
    if (!Array.isArray(data.messages) || !data.messages.length) {
        throw new Error('酒馆没有提供本轮消息。');
    }
    if (data.type === 'quiet') {
        throw new Error('手动连接只处理聊天，请从角色聊天框发送消息。');
    }
    const ctx = context();
    const last = ctx.chat?.at(-1);
    const anchor = (data.type ?? 'normal') === 'normal' && !ctx.groupId && last?.is_user &&
        !last.extra?.manualRelayDraft ? last : null;
    const reply = await askForReply(data.messages, data.char_name, init?.signal ?? request?.signal, anchor);
    return completion(reply, data.stream);
}

window.fetch = relayFetch;

// Use the same local transport after installation, including on an unconfigured
// instance. Keep the user's last connection so switching back needs one click.
function setField(id, value, event) {
    const field = document.getElementById(id);
    if (field.value === value) return;
    field.value = value;
    field.dispatchEvent(new Event(event, { bubbles: true }));
}

function setConnection({ api, source, url = '', model: modelName = '' }) {
    setField('custom_api_url_text', url, 'input');
    setField('custom_model_id', modelName, 'input');
    setField('chat_completion_source', source, 'change');
    setField('main_api', api, 'change');
}

function applyMode(enabled) {
    const ctx = context();
    const prefs = ctx.extensionSettings.manualRelay ??= {};
    const settings = ctx.chatCompletionSettings;
    const changed = prefs.enabled !== enabled;
    prefs.enabled = enabled;
    core.cancelStatusCheck();
    if (enabled) {
        prefs.previous ??= {
            api: ctx.mainApi, source: settings.chat_completion_source,
            url: settings.custom_url, model: settings.custom_model,
        };
        setConnection(manualConnection);
        core.setOnlineStatus('手动转发');
    } else if (prefs.previous) {
        setConnection(prefs.previous);
        delete prefs.previous;
    }
    const checkbox = document.getElementById('manual-relay-mode');
    if (checkbox) checkbox.checked = enabled;
    if (changed) ctx.saveSettingsDebounced();
}

function initializeMode() {
    const ctx = context();
    const settingsPanel = document.querySelector('#extensions_settings, #extensions_settings2');
    if (!settingsPanel || document.getElementById('manual-relay-mode')) return;
    const drawer = document.createElement('div');
    drawer.id = 'manual-relay-settings';
    drawer.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <strong>手动转发</strong>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="flex-container manual-relay-setting">
                    <input type="checkbox" id="manual-relay-mode"><span>启用</span>
                </label>
            </div>
        </div>`;
    const checkbox = drawer.querySelector('#manual-relay-mode');
    checkbox.checked = ctx.extensionSettings.manualRelay?.enabled ?? true;
    const toolbox = document.querySelector('#rm_extensions_block #chat-toolbox-extension-settings');
    if (toolbox) toolbox.after(drawer);
    else settingsPanel.append(drawer);
    checkbox.onchange = () => applyMode(checkbox.checked);
    ctx.eventSource.makeFirst(ctx.eventTypes.MESSAGE_RECEIVED, finishNativeReply);
    if (checkbox.checked) applyMode(true);
}

export function restoreConnection() {
    if (context().extensionSettings.manualRelay?.previous) applyMode(false);
}

const host = context();
host.eventSource.on(host.eventTypes.APP_READY, initializeMode);
for (const event of [host.eventTypes.APP_READY, host.eventTypes.CHAT_CHANGED,
    host.eventTypes.MESSAGE_DELETED, host.eventTypes.MESSAGE_UPDATED]) {
    host.eventSource.on(event, renderWaitingTurns);
}

// Presets can select another provider. Keep normal chat on the local transport
// while the manual switch is on, including after a linked preset is loaded.
function keepManualConnection() {
    const ctx = context();
    if (!ctx.extensionSettings.manualRelay?.enabled) return;
    const settings = ctx.chatCompletionSettings;
    if (ctx.mainApi !== manualConnection.api || settings.chat_completion_source !== manualConnection.source ||
        settings.custom_url !== endpoint || settings.custom_model !== model || ctx.onlineStatus === 'no_connection') {
        applyMode(true);
    }
}
host.eventSource.on(host.eventTypes.GENERATION_AFTER_COMMANDS, (_type, _options, dryRun) => {
    if (!dryRun) return keepManualConnection();
});
for (const event of [host.eventTypes.MAIN_API_CHANGED, host.eventTypes.CHATCOMPLETION_SOURCE_CHANGED]) {
    host.eventSource.on(event, () => setTimeout(keepManualConnection, 0));
}
