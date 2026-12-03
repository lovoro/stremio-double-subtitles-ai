const { fetchTextWithTimeout } = require("./http-client");
const logger = require("./logger");

const DEFAULT_CUSTOM_AI_TIMEOUT_MS = 120000;

function customAiTimeoutMs() {
    const configured = Number(process.env.CUSTOM_AI_TIMEOUT_MS);
    return Number.isFinite(configured) && configured >= 10000
        ? Math.min(configured, 300000)
        : DEFAULT_CUSTOM_AI_TIMEOUT_MS;
}

// Generic OpenAI-compatible Chat Completions translator.
function normalizeChatCompletionsUrl(baseUrl) {
    const value = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!value) throw new Error("Custom AI API address is required");
    if (/\/chat\/completions$/i.test(value)) return value;
    return `${value}/chat/completions`;
}

function extractMessageContent(message) {
    const content = message?.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === "string") return part;
                if (part && typeof part.text === "string") return part.text;
                return "";
            })
            .filter(Boolean)
            .join("\n")
            .trim();
    }
    return "";
}

function parseTranslations(content, expectedCount) {
    const cleaned = String(content || "")
        .replace(/^\s*```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/, "")
        .trim();

    const candidates = [cleaned];
    const objectStart = cleaned.indexOf("{");
    const objectEnd = cleaned.lastIndexOf("}");
    if (objectStart >= 0 && objectEnd > objectStart) {
        candidates.push(cleaned.slice(objectStart, objectEnd + 1));
    }
    const arrayStart = cleaned.indexOf("[");
    const arrayEnd = cleaned.lastIndexOf("]");
    if (arrayStart >= 0 && arrayEnd > arrayStart) {
        candidates.push(cleaned.slice(arrayStart, arrayEnd + 1));
    }

    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            const values = Array.isArray(parsed)
                ? parsed
                : parsed && Array.isArray(parsed.translations)
                    ? parsed.translations
                    : null;
            if (values && values.length === expectedCount) {
                return values.map((value) => String(value ?? ""));
            }
        } catch {
            // Try the next possible JSON segment.
        }
    }

    // Some compatible models ignore the JSON instruction for a one-line batch.
    // Accept plain text only for a single subtitle to avoid misaligning batches.
    if (expectedCount === 1 && cleaned && !cleaned.startsWith("{") && !cleaned.startsWith("[")) {
        return [cleaned];
    }

    throw new Error("Custom AI response did not contain the expected number of translations");
}

// Incrementally extracts completed elements from a model response that is
// still streaming in. The model returns {"translations":["...","..."]}, so an
// element can be handed to the caller as soon as its closing quote arrives
// instead of waiting for the whole document. Extraction is only an
// accelerator: the completed response is still validated exactly as before,
// and any element the extractor could not read is delivered at completion.
function createTranslationsStreamExtractor(onItem) {
    let buffer = "";
    let arrayStart = -1;
    let scanPosition = 0;
    let nextIndex = 0;
    let arrayFinished = false;

    function findArrayStart() {
        const keyIndex = buffer.indexOf("\"translations\"");
        return buffer.indexOf("[", keyIndex >= 0 ? keyIndex : 0);
    }

    // Reads one JSON value starting at `start`. Returns { value, end } for a
    // complete value, or null when the buffer ends mid-value (an unfinished
    // string or escape simply means: wait for more content).
    function readValue(start) {
        if (buffer[start] === "\"") {
            let index = start + 1;
            while (index < buffer.length) {
                const char = buffer[index];
                if (char === "\\") {
                    index += 2;
                    continue;
                }
                if (char === "\"") {
                    try {
                        return { value: JSON.parse(buffer.slice(start, index + 1)), end: index + 1 };
                    } catch {
                        return null;
                    }
                }
                index += 1;
            }
            return null;
        }
        let index = start;
        while (index < buffer.length && !/[\s,\]]/.test(buffer[index])) index += 1;
        if (index >= buffer.length) return null;
        try {
            return { value: JSON.parse(buffer.slice(start, index)), end: index };
        } catch {
            return null;
        }
    }

    function feed(content) {
        if (arrayFinished || typeof onItem !== "function") return;
        buffer = String(content || "");
        if (arrayStart < 0) {
            arrayStart = findArrayStart();
            if (arrayStart < 0) return;
            scanPosition = arrayStart + 1;
        }
        while (scanPosition < buffer.length) {
            let index = scanPosition;
            while (index < buffer.length && /[\s,]/.test(buffer[index])) index += 1;
            if (index >= buffer.length) return;
            if (buffer[index] === "]") {
                arrayFinished = true;
                return;
            }
            const parsed = readValue(index);
            if (!parsed) return;
            scanPosition = parsed.end;
            onItem(nextIndex, parsed.value == null ? "" : String(parsed.value));
            nextIndex += 1;
        }
    }

    return { feed };
}

async function fetchStreamingChatCompletion(url, options, timeoutMs = customAiTimeoutMs(), onContent) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        if (!response.ok) {
            const body = await response.text();
            let json = {};
            try { json = body ? JSON.parse(body) : {}; } catch {}
            throw new Error(json.error?.message || json.message || `${response.status} ${response.statusText}`);
        }

        // Some compatible gateways ignore stream=true. Accept their normal JSON response.
        const contentType = String(response.headers?.get?.("content-type") || "");
        if (!contentType.includes("text/event-stream")) {
            const body = await response.text();
            const json = body ? JSON.parse(body) : {};
            const fallbackContent = extractMessageContent(json.choices?.[0]?.message);
            if (typeof onContent === "function" && fallbackContent) onContent(fallbackContent);
            return fallbackContent;
        }
        if (!response.body?.getReader) throw new Error("Streaming response body is not readable");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let content = "";
        let reportedContentLength = 0;
        const reportContent = () => {
            if (typeof onContent !== "function" || content.length === reportedContentLength) return;
            reportedContentLength = content.length;
            onContent(content);
        };
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || "";
            for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (!data || data === "[DONE]") continue;
                let event;
                try { event = JSON.parse(data); } catch { continue; }
                const delta = event.choices?.[0]?.delta?.content;
                if (typeof delta === "string") content += delta;
                else if (Array.isArray(delta)) {
                    content += delta.map((part) => typeof part?.text === "string" ? part.text : "").join("");
                }
                const messageContent = event.choices?.[0]?.message?.content;
                if (!content && typeof messageContent === "string") content = messageContent;
                if (event.choices?.[0]?.finish_reason && !content) {
                    throw new Error(`Custom AI returned no translation (finish reason: ${event.choices[0].finish_reason})`);
                }
            }
            reportContent();
        }
        buffer += decoder.decode();
        if (buffer.startsWith("data:")) {
            const data = buffer.slice(5).trim();
            if (data && data !== "[DONE]") {
                try {
                    const event = JSON.parse(data);
                    const delta = event.choices?.[0]?.delta?.content;
                    if (typeof delta === "string") content += delta;
                } catch {}
            }
        }
        reportContent();
        if (!content.trim()) throw new Error("Custom AI streaming response did not include a translation");
        return content.trim();
    } finally {
        clearTimeout(timeout);
    }
}

async function translateCustomAIBatch(texts, config, context = {}) {
    const apiKey = config.customApiKey || process.env.CUSTOM_AI_API_KEY;
    if (!apiKey) throw new Error("Custom AI API Key is required");

    const baseUrl = config.customApiBaseUrl || process.env.CUSTOM_AI_BASE_URL || "";
    const model = config.customModel || process.env.CUSTOM_AI_MODEL || "";
    const startedAt = process.hrtime.bigint();
    const url = normalizeChatCompletionsUrl(baseUrl);
    const messages = [
        {
            role: "system",
            content: "You are a professional subtitle translator specializing in natural, accurate dialogue. Translate every item from the source language to the target language. Use the surrounding items in the current batch as context so that dialogue flows naturally and references, pronouns, character names, relationships, and terminology remain consistent. Preserve the original meaning, intent, tone, emotion, humor, and register. Prefer concise, natural, spoken language suitable for subtitles; avoid stiff literal translations, unnecessary additions, omissions, explanations, and translator notes. Translate idioms, slang, interjections, and informal speech according to their meaning in context. Keep names and established terms consistent. Preserve the order and one-to-one correspondence of all input items. Return only a valid JSON object with a translations array containing exactly one translated string for each input item, in the same order. Do not include Markdown fences or any text outside the JSON object.",
        },
        {
            role: "user",
            content: JSON.stringify({
                source_language: config.sourceLanguage,
                target_language: config.targetLanguage,
                texts,
            }),
        },
    ];

    const extractor = typeof context.onItem === "function"
        ? createTranslationsStreamExtractor(context.onItem)
        : null;

    try {
        if (context.stream === true) {
            const streamedContent = await fetchStreamingChatCompletion(url, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                    Accept: "text/event-stream",
                },
                body: JSON.stringify({ model, temperature: 0, stream: true, messages }),
            }, customAiTimeoutMs(), (content) => extractor?.feed(content));
            logger.info("custom AI streaming response", {
                ...context,
                durationMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000,
                textCount: texts.length,
                characterCount: texts.reduce((sum, text) => sum + String(text).length, 0),
            });
            return parseTranslations(streamedContent, texts.length);
        }

        const result = await fetchTextWithTimeout(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ model, temperature: 0, messages }),
        }, customAiTimeoutMs());
        const response = result.response;
        logger.info("custom AI HTTP response", {
            ...context,
            durationMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000,
            statusCode: response.status,
            ok: response.ok,
            textCount: texts.length,
            characterCount: texts.reduce((sum, text) => sum + String(text).length, 0),
        });
        let json = {};
        try {
            json = result.body ? JSON.parse(result.body) : {};
        } catch {
            // Preserve the existing behavior for non-JSON error bodies.
        }
        if (!response.ok) {
            throw new Error(json.error?.message || json.message || `${response.status} ${response.statusText}`);
        }

        const content = extractMessageContent(json.choices?.[0]?.message);
        extractor?.feed(content);
        if (!content) {
            const reason = json.choices?.[0]?.finish_reason;
            throw new Error(reason
                ? `Custom AI returned no translation (finish reason: ${reason})`
                : "Custom AI response did not include a translation");
        }
        return parseTranslations(content, texts.length);
    } catch (error) {
        logger.warn("custom AI request failed", {
            ...context,
            durationMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000,
            textCount: texts.length,
            characterCount: texts.reduce((sum, text) => sum + String(text).length, 0),
            error: error.message,
        });
        throw error;
    }
}
module.exports = { normalizeChatCompletionsUrl, translateCustomAIBatch, createTranslationsStreamExtractor };
