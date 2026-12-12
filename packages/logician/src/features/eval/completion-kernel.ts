import { chatCompletionsEndpoint } from "../../engine/index.ts";
import type {
	CompletionConfig,
	CompletionRequest,
} from "./completion-request.ts";

/** Generated programs own the persistent completion registry and literal serialization. */
const COMPLETION_KERNEL_CODE = `
// Persistent completion registry in module scope (survives across eval calls).
if (typeof __ompCompletions === 'undefined') {
    __ompCompletions = new Map();
}

const endpoint = %ENDPOINT%;
const defaultModel = %DEFAULT_MODEL%;
const chatTemplate = %CHAT_TEMPLATE%;

async function doCompletion(prompt, options) {
    const model = options.model || defaultModel;
    const temperature = options.temperature;
    const maxTokens = options.max_tokens;
    const schema = options.schema;

    // Build the request body for OpenAI-compatible API.
    const messages = [];
    // Split prompt into system/user parts.
    const lines = prompt.split('\\n');
    let currentRole = 'user';
    let currentContent = [];

    for (const line of lines) {
        if (line.startsWith('system:')) {
            if (currentContent.length > 0) {
                messages.push({ role: currentRole, content: currentContent.join('\\n') });
            }
            currentRole = 'system';
            currentContent = [line.slice(7)];
        } else if (line.startsWith('user:')) {
            if (currentContent.length > 0) {
                messages.push({ role: currentRole, content: currentContent.join('\\n') });
            }
            currentRole = 'user';
            currentContent = [line.slice(5)];
        } else if (line.startsWith('assistant:')) {
            if (currentContent.length > 0) {
                messages.push({ role: currentRole, content: currentContent.join('\\n') });
            }
            currentRole = 'assistant';
            currentContent = [line.slice(10)];
        } else {
            currentContent.push(line);
        }
    }
    if (currentContent.length > 0) {
        messages.push({ role: currentRole, content: currentContent.join('\\n') });
    }

    const body = {
        model,
        messages,
        stream: false,
    };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (chatTemplate) body.chat_template = chatTemplate;

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error('API error ' + response.status + ': ' + errorText);
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content || '';

    const result = {
        text,
        model: data.model,
        finishReason: data.choices?.[0]?.finish_reason,
        usage: data.usage,
    };

    if (schema) {
        try {
            result.parsed = JSON.parse(text);
            // Parsing status only; JSON Schema constraints are not evaluated.
            result.validation = 'parsed';
        } catch {
            result.validation = 'parse_failed';
        }
    }

    return result;
}

const handle = await doCompletion(%PROMPT%, %OPTIONS%);
__ompCompletions.set(%HANDLE_ID%, handle);
`;

const WAIT_KERNEL_CODE = `
// Wait for pending completions in the kernel's persistent registry.
if (typeof __ompCompletions === 'undefined') {
    __ompCompletions = new Map();
}

const handles = %HANDLES%;
const timeoutMs = %TIMEOUT_MS%;
const consume = %CONSUME%;
const results = [];

const start = performance.now();
let allDone = false;

while (!allDone && (performance.now() - start) < timeoutMs) {
    allDone = true;
    for (const id of handles) {
        if (!__ompCompletions.has(id)) {
            allDone = false;
            const remaining = timeoutMs - (performance.now() - start);
            if (remaining > 0) {
                await new Promise(r => setTimeout(r, Math.min(100, remaining)));
            }
            break;
        }
    }
    if (allDone) break;
}

for (const id of handles) {
    const result = __ompCompletions.get(id);
    results.push({
        handle: id,
        status: result ? 'completed' : 'timeout',
        text: result?.text || '',
        model: result?.model,
        finishReason: result?.finishReason,
        validation: result?.validation,
    });
}

console.log(JSON.stringify(results));
if (consume) for (const id of handles) __ompCompletions.delete(id);
`;

export function buildCompletionKernelCode(
	request: CompletionRequest,
	config: CompletionConfig | undefined,
	handleId: string,
): string {
	const { prompt, model, temperature, max_tokens: maxTokens, schema } = request;
	const replacements: Record<string, string> = {
		"%ENDPOINT%": JSON.stringify(
			chatCompletionsEndpoint(config?.baseUrl ?? ""),
		),
		"%DEFAULT_MODEL%": JSON.stringify(model ?? config?.model ?? "default"),
		"%CHAT_TEMPLATE%": JSON.stringify(config?.chatTemplate ?? null),
		"%PROMPT%": JSON.stringify(prompt),
		"%OPTIONS%": JSON.stringify({
			model,
			temperature,
			max_tokens: maxTokens,
			schema,
		}),
		"%HANDLE_ID%": JSON.stringify(handleId),
	};
	// Only match the original template; inserted values stay literal data.
	return COMPLETION_KERNEL_CODE.replace(
		/%(?:ENDPOINT|DEFAULT_MODEL|CHAT_TEMPLATE|PROMPT|OPTIONS|HANDLE_ID)%/g,
		placeholder => replacements[placeholder] ?? placeholder,
	);
}

export function buildWaitKernelCode(
	handles: readonly string[],
	timeoutMs: number,
	consume = false,
): string {
	const replacements: Record<string, string> = {
		"%HANDLES%": JSON.stringify(handles),
		"%TIMEOUT_MS%": String(timeoutMs),
		"%CONSUME%": String(consume),
	};
	return WAIT_KERNEL_CODE.replace(
		/%(?:HANDLES|TIMEOUT_MS|CONSUME)%/g,
		placeholder => replacements[placeholder] ?? placeholder,
	);
}
