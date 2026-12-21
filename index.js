// SillyTavern's Custom source POSTs the assembled messages to its own backend.
// Answer just that transport, and only when the request selects our reserved URL.
const endpoint = 'https://manual-relay.invalid/v1';
const prefix = '/api/backends/chat-completions/';
const model = 'manual-relay';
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
    const characters = Array.from(text).length.toLocaleString('zh-CN');
    stats.title = `完整复制文本共 ${characters} 字符；所有选项均为 token 估算，不含目标网页的其他上下文。`;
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

export function processReply(text, prefs = {}) {
    if (prefs.doubleNewlines) {
        // Keep existing blank lines and line endings, including whitespace-only lines.
        // Fenced code is not prose: preserve its internal formatting.
        const parts = text.split(/(\r\n|\n|\r)/);
        let fence = null;
        for (let i = 0; i < parts.length; i += 2) {
            const marker = parts[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
            const insideFence = fence !== null;
            if (marker) {
                if (!fence && (marker[1][0] !== '`' || !marker[2].includes('`'))) {
                    fence = marker[1];
                } else if (fence && marker[1][0] === fence[0] &&
                    marker[1].length >= fence.length && !marker[2].trim()) {
                    fence = null;
                }
            }
            if (i > 0 && !insideFence && parts[i - 2].trim() && parts[i].trim()) {
                parts[i - 1] += parts[i - 1];
            }
        }
        text = parts.join('');
    }
    if (prefs.ensureStatusPlaceholder && text.trim() && !/<StatusPlaceHolderImpl\s*\/>\s*$/.test(text)) {
        const newline = text.match(/\r\n|\n|\r/)?.[0] ?? '\n';
        text = text.trimEnd() + newline + newline + '<StatusPlaceHolderImpl/>';
    }
    return text;
}

function chatIdentity() {
    const ctx = context();
    return JSON.stringify([ctx.groupId, ctx.characterId, ctx.getCurrentChatId()]);
}

function abortError() {
    return new DOMException('手动转发已结束', 'AbortError');
}

function isValidJson(text) {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

// Look for paired, escaped delimiters on JSON keys and string values.
// Keep existing JSON strings intact, including quotes and slashes inside them.
function repairJsonBlock(block) {
    if (!/[\\/]"/.test(block) || isValidJson(block)) return block;
    const fixed = block.replace(/([{\[,:]\s*)(\\+|\/)"([^"\r\n]*?)\2"(?=\s*[:,}\]])/g, '$1"$3"');
    return fixed !== block && isValidJson(fixed) ? fixed : block;
}

function repairStatusQuotes(text) {
    if (!/[\\/]"/.test(text)) return text;
    let start = 0;
    let depth = 0;
    let copied = 0;
    let output = '';
    // Skip quoted strings before counting brackets. Even a valid status value
    // can contain literal braces or an example of escaped JSON.
    const tokens = /"(?:[^"\\\r\n]|\\.)*"|(\\+|\/)"[^"\r\n]*?\1"(?=\s*[:,}\]])|[{}\[\]]/g;
    for (const match of text.matchAll(tokens)) {
        if (match[0].length !== 1) continue;
        if (match[0] === '{' || match[0] === '[') {
            if (depth === 0) start = match.index;
            depth++;
        } else if (depth > 0) {
            depth--;
            if (depth !== 0) continue;
            const end = match.index + 1;
            output += text.slice(copied, start) + repairJsonBlock(text.slice(start, end));
            copied = end;
        }
    }
    return output + text.slice(copied);
}

function formatPrompt(messages, repairHistory = false) {
    return messages.map(message => {
        if (typeof message === 'string') return message;
        if (!message || typeof message !== 'object') return JSON.stringify(message);
        const { role, name, content, ...metadata } = message;
        const heading = name ? '[' + role + ' · ' + name + ']' : '[' + role + ']';
        const lines = [heading];
        // Keep structured fields (e.g. tool calls) distinct from the message body.
        for (const [key, value] of Object.entries(metadata)) {
            lines.push('[' + key + ']', typeof value === 'string' ? value : JSON.stringify(value));
        }
        const parts = Array.isArray(content) ? content : [content];
        for (const part of parts) {
            if (part == null) continue;
            if (typeof part === 'string' || typeof part.text === 'string') {
                const text = typeof part === 'string' ? part : part.text;
                lines.push(repairHistory && role === 'assistant' ? repairStatusQuotes(text) : text);
            } else {
                lines.push(JSON.stringify(part));
            }
        }
        return lines.join('\n');
    }).join('\n\n');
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

// Store a parked turn on its own user message. The host persists it with this
// chat, so chat switches, renamed chats and page reloads preserve its owner.
function renderWaitingTurns() {
    const form = document.getElementById('send_form');
    if (!form) return;
    let bar = document.getElementById('manual-relay-waiting');
    const chat = context().chat;
    const waiting = chat.filter(message => message.is_user && message.extra?.manualRelayDraft);
    if (!waiting.length) { bar?.remove(); return; }
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'manual-relay-waiting';
        form.prepend(bar);
    }
    bar.replaceChildren();
    for (const message of waiting) {
        const button = document.createElement('button');
        button.type = 'button';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-reply';
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        const excerpt = message.mes.trim().slice(0, 24);
        label.textContent = '待回填 #' + chat.indexOf(message) + (excerpt ? ' · ' + excerpt : '');
        button.append(icon, label);
        button.onclick = () => resumeTurn(message);
        bar.append(button);
    }
}

async function resumeTurn(anchor) {
    const ctx = context();
    const chat = chatIdentity();
    const draft = anchor.extra?.manualRelayDraft;
    if (pending || !draft || !ctx.chat.includes(anchor) || document.body.dataset.generating) return;
    try {
        const text = await askForReply(draft.messages, draft.character, undefined, anchor);
        const index = ctx.chat.indexOf(anchor);
        if (index < 0 || chat !== chatIdentity() || anchor.extra.manualRelayDraft !== draft) return;
        const date = new Date().toISOString();
        const extra = { api: 'manual', model, gen_id: Date.now() };
        const answer = {
            name: draft.character, is_user: false, is_system: false, mes: text, send_date: date, extra,
            swipe_id: 0, swipes: [text], swipe_info: [{ send_date: date, extra: { ...extra } }],
        };
        const at = index + 1;
        ctx.chat.splice(at, 0, answer);
        delete anchor.extra.manualRelayDraft;
        renderWaitingTurns();
        await ctx.saveChat();
        if (chat !== chatIdentity() || ctx.chat[at] !== answer) return;
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, at, 'normal');
        if (chat !== chatIdentity() || ctx.chat[at] !== answer) return;
        if (at === ctx.chat.length - 1) {
            ctx.addOneMessage(answer);
        } else {
            const core = await import('../../../../script.js');
            if (chat !== chatIdentity() || ctx.chat[at] !== answer) return;
            const first = core.getFirstDisplayedMessageId();
            await core.redisplayChat({ startIndex: Number.isFinite(first) ? Math.max(first, at) : 0, fade: false });
        }
        if (chat === chatIdentity()) {
            await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, at, 'normal');
            if (chat === chatIdentity()) await ctx.saveChat();
        }
    } catch (error) {
        if (error.name !== 'AbortError') window.toastr?.error(error.message);
    }
}

function askForReply(messages, character, signal, anchor = null) {
    if (signal?.aborted) throw abortError();
    if (pending) throw new Error('请先完成当前的手动转发。');

    const chat = chatIdentity();
    const ctx = context();
    const dialog = document.createElement('dialog');
    dialog.className = 'st-manual-relay';
    dialog.setAttribute('aria-labelledby', 'relay-title');
    // User, character and prompt data are assigned exclusively as text or values.
    dialog.innerHTML = `
        <h2 id="relay-title">手动转发</h2>
        <div class="relay-row">
            <label for="relay-prompt">提示词</label>
            <div class="relay-copy-controls">
                <label class="relay-format-option"><input type="checkbox" data-code-block><span>回复用纯文本代码块</span></label>
                <button class="menu_button" type="button" data-repair-history hidden>修正历史引号</button>
                <span class="relay-prompt-stats" data-prompt-stats aria-live="polite"></span>
                <button class="menu_button" type="button" data-copy autofocus>复制</button>
            </div>
        </div>
        <div class="relay-token-controls">
            <label for="relay-token-profile">计数参考</label>
            <select id="relay-token-profile" class="text_pole" title="选择自动保存，只影响 token 估算，不切换聊天模型。">
                ${tokenProfiles.map(item => `<option value="${item.id}">${item.label}</option>`).join('')}
            </select>
        </div>
        <textarea id="relay-prompt" class="text_pole" rows="7" readonly spellcheck="false"></textarea>
        <div class="relay-row">
            <label for="relay-answer">粘贴</label>
            <div class="relay-reply-options">
                <label class="relay-format-option"><input type="checkbox" data-double-newlines><span>自动补齐双换行</span></label>
                <label class="relay-format-option"><input type="checkbox" data-status-placeholder><span>补齐文末状态标记</span></label>
            </div>
        </div>
        <textarea id="relay-answer" class="text_pole" rows="6"></textarea>
        <button class="menu_button" type="button" data-repair-reply hidden>修正引号</button>
        <div role="status" aria-live="polite"></div>
        <div class="relay-actions">
            <button class="menu_button" type="button" data-park hidden>收起</button>
            <button class="menu_button" type="button" data-cancel>取消</button>
            <button class="menu_button" type="button" data-save disabled>确定</button>
        </div>`;
    const title = dialog.querySelector('h2');
    if (character) title.textContent += ' · ' + character;
    const prompt = dialog.querySelector('#relay-prompt');
    const reply = dialog.querySelector('#relay-answer');
    const save = dialog.querySelector('[data-save]');
    const status = dialog.querySelector('[role="status"]');
    const previousDraft = anchor?.extra?.manualRelayDraft;
    const park = dialog.querySelector('[data-park]');
    park.hidden = !anchor;
    if (previousDraft) {
        reply.value = previousDraft.reply;
        dialog.querySelector('[data-cancel]').textContent = '放弃本轮';
    }
    const originalPrompt = formatPrompt(messages);
    const historyButton = dialog.querySelector('[data-repair-history]');
    const correctedPrompt = originalPrompt.includes('\\"') || originalPrompt.includes('/"')
        ? formatPrompt(messages, true) : originalPrompt;
    historyButton.hidden = originalPrompt === correctedPrompt;
    let repairHistory = previousDraft?.repairHistory === true;
    const replyButton = dialog.querySelector('[data-repair-reply]');
    let originalReply = null;
    function updateReply() {
        originalReply = null;
        replyButton.textContent = '修正引号';
        replyButton.hidden = repairStatusQuotes(reply.value) === reply.value;
        save.disabled = !reply.value.trim();
    }
    updateReply();
    reply.oninput = updateReply;
    replyButton.onclick = () => {
        if (originalReply !== null) {
            reply.value = originalReply;
            updateReply();
            return;
        }
        originalReply = reply.value;
        reply.value = repairStatusQuotes(originalReply);
        replyButton.textContent = '撤销修正';
    };
    const formatOption = dialog.querySelector('[data-code-block]');
    formatOption.checked = previousDraft?.codeBlockReply ?? (ctx.extensionSettings.manualRelay?.codeBlockReply === true);
    const doubleNewlines = dialog.querySelector('[data-double-newlines]');
    const statusPlaceholder = dialog.querySelector('[data-status-placeholder]');
    for (const [input, key] of [[doubleNewlines, 'doubleNewlines'], [statusPlaceholder, 'ensureStatusPlaceholder']]) {
        input.checked = previousDraft?.[key] ?? ctx.extensionSettings.manualRelay?.[key] ?? false;
        input.onchange = () => {
            const prefs = ctx.extensionSettings.manualRelay ??= {};
            prefs[key] = input.checked;
            ctx.saveSettingsDebounced();
        };
    }
    const replyOptions = () => ({
        doubleNewlines: doubleNewlines.checked,
        ensureStatusPlaceholder: statusPlaceholder.checked,
    });

    return new Promise((resolve, reject) => {
        let stopCounting = () => {};
        function refreshPrompt() {
            stopCounting();
            const text = repairHistory ? correctedPrompt : originalPrompt;
            historyButton.textContent = repairHistory ? '撤销历史修正' : '修正历史引号';
            prompt.value = formatOption.checked ? text + '\n\n' + codeBlockInstruction : text;
            status.textContent = '';
            stopCounting = startPromptCounter(dialog, prompt.value, ctx);
        }
        const onAbort = () => finish();
        const onChatChange = () => { if (chatIdentity() !== chat) finish(); };
        function finish(value) {
            if (pending !== onAbort) return;
            pending = null;
            stopCounting();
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
        function cancel() {
            if (previousDraft && chatIdentity() === chat && ctx.chat.includes(anchor)) {
                delete anchor.extra.manualRelayDraft;
                renderWaitingTurns();
                void ctx.saveChat();
            }
            dismiss();
        }
        pending = onAbort;
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChange);
        signal?.addEventListener('abort', onAbort, { once: true });
        dialog.addEventListener('cancel', event => { event.preventDefault(); if (previousDraft) park.click(); else cancel(); });
        dialog.addEventListener('close', onAbort);
        dialog.querySelector('[data-cancel]').onclick = cancel;
        park.onclick = async () => {
            if (!anchor || pending !== onAbort || chat !== chatIdentity() || !ctx.chat.includes(anchor)) return;
            dialog.inert = true;
            anchor.extra ??= {};
            anchor.extra.manualRelayDraft = { character, messages, reply: reply.value, codeBlockReply: formatOption.checked, repairHistory, ...replyOptions() };
            try {
                await ctx.saveChat();
                if (pending === onAbort) dismiss();
                renderWaitingTurns();
            } catch {
                if (previousDraft) anchor.extra.manualRelayDraft = previousDraft;
                else delete anchor.extra.manualRelayDraft;
                dialog.inert = false;
                status.textContent = '暂存失败，请重试。';
            }
        };
        dialog.querySelector('[data-copy]').onclick = () => copyPrompt(prompt, status);
        historyButton.onclick = () => {
            repairHistory = !repairHistory;
            refreshPrompt();
        };
        formatOption.onchange = () => {
            const prefs = ctx.extensionSettings.manualRelay ??= {};
            prefs.codeBlockReply = formatOption.checked;
            ctx.saveSettingsDebounced();
            refreshPrompt();
        };
        save.onclick = () => {
            if (chatIdentity() !== chat || signal?.aborted) return finish();
            if (reply.value.trim()) finish(processReply(reply.value, replyOptions()));
        };
        document.body.append(dialog);
        try {
            dialog.showModal();
            refreshPrompt();
        } catch { finish(); }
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
    const url = new URL(request ? request.url : input, document.baseURI);
    const method = init?.method ?? request?.method ?? 'GET';
    if (method.toUpperCase() !== 'POST' || url.origin !== location.origin ||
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

function setConnection(api, source, url, modelName) {
    setField('custom_api_url_text', url, 'input');
    setField('custom_model_id', modelName, 'input');
    setField('chat_completion_source', source, 'change');
    setField('main_api', api, 'change');
}

async function applyMode(enabled) {
    const ctx = context();
    const prefs = ctx.extensionSettings.manualRelay ??= {};
    const settings = ctx.chatCompletionSettings;
    const core = await import('../../../../script.js');
    core.cancelStatusCheck();
    if (enabled) {
        prefs.previous ??= {
            api: ctx.mainApi, source: settings.chat_completion_source,
            url: settings.custom_url, model: settings.custom_model,
        };
        setConnection('openai', 'custom', endpoint, model);
        core.setOnlineStatus('手动转发');
    } else if (prefs.previous) {
        const old = prefs.previous;
        setConnection(old.api, old.source, old.url ?? '', old.model ?? '');
        delete prefs.previous;
    }
    prefs.enabled = enabled;
    const checkbox = document.getElementById('manual-relay-mode');
    if (checkbox) checkbox.checked = enabled;
    ctx.saveSettingsDebounced();
}

async function initializeMode() {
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
    if (checkbox.checked) await applyMode(true);
}

export async function restoreConnection() {
    if (context().extensionSettings.manualRelay?.previous) await applyMode(false);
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
    if (ctx.mainApi !== 'openai' || settings.chat_completion_source !== 'custom' ||
        settings.custom_url !== endpoint || ctx.onlineStatus === 'no_connection') {
        return applyMode(true);
    }
}
host.eventSource.on(host.eventTypes.GENERATION_AFTER_COMMANDS, (_type, _options, dryRun) => {
    if (!dryRun) return keepManualConnection();
});
for (const event of [host.eventTypes.MAIN_API_CHANGED, host.eventTypes.CHATCOMPLETION_SOURCE_CHANGED]) {
    host.eventSource.on(event, () => setTimeout(keepManualConnection, 0));
}
