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

export function repairStatusQuotes(text) {
    if (!/[{\[,:]\s*[\\/]+"/.test(text)) return text;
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

// Plain clipboard text cannot carry an inline image, audio clip or video.
// Keep a label at its original position instead of duplicating the binary data.
const mediaLabels = { image_url: '图片', audio_url: '音频', video_url: '视频' };

function clipboardMessage(message) {
    if (!Array.isArray(message?.content)) return message;
    const content = message.content.map(part => {
        const type = part?.type;
        if (!mediaLabels[type] || !part[type]?.url?.startsWith('data:')) return part;
        return { type: 'text', text: '[' + mediaLabels[type] + '，请在目标应用中另行添加]' };
    });
    return { ...message, content };
}

// Build the second version only if a history entry actually needs correction.
export function preparePrompt(input) {
    const messages = input.map(clipboardMessage);
    const lines = [];
    const corrections = new Map();
    for (const message of messages) {
        if (lines.length) lines.push('');
        if (!message || typeof message !== 'object') {
            lines.push(String(message));
            continue;
        }
        const { role, name, content, ...metadata } = message;
        lines.push(name ? '[' + role + ' · ' + name + ']' : '[' + role + ']');
        for (const [key, value] of Object.entries(metadata)) {
            lines.push('[' + key + ']', typeof value === 'string' ? value : JSON.stringify(value));
        }
        const parts = Array.isArray(content) ? content : [content];
        for (const part of parts) {
            if (part == null) continue;
            const text = typeof part === 'string' ? part : part.text;
            if (typeof text !== 'string') {
                lines.push(JSON.stringify(part));
                continue;
            }
            if (role === 'assistant') {
                const corrected = repairStatusQuotes(text);
                if (corrected !== text) corrections.set(lines.length, corrected);
            }
            lines.push(text);
        }
    }
    const original = lines.join('\n');
    if (!corrections.size) return { messages, original };
    for (const [index, text] of corrections) lines[index] = text;
    return { messages, original, corrected: lines.join('\n') };
}
