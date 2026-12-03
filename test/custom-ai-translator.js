const assert = require("assert");
const { getSubtitleConfig } = require("../lib/config");
const { normalizeChatCompletionsUrl, translateCustomAIBatch } = require("../lib/custom-ai-translator");

describe("OpenAI-compatible custom AI translator", function () {
    const originalFetch = global.fetch;
    afterEach(function () { global.fetch = originalFetch; });

    it("normalizes a Base URL and avoids duplicating the endpoint", function () {
        assert.equal(normalizeChatCompletionsUrl("https://api.deepseek.com/v1/"), "https://api.deepseek.com/v1/chat/completions");
        assert.equal(normalizeChatCompletionsUrl("https://example.com/v1/chat/completions"), "https://example.com/v1/chat/completions");
    });

    it("calls the configured OpenAI-compatible endpoint with the chosen model", async function () {
        const config = getSubtitleConfig({
            customApiBaseUrl: "https://openrouter.ai/api/v1/",
            customApiKey: "custom-secret",
            customModel: "provider/model-name",
            translationProvider: "custom",
            sourceLang: "de",
            targetLang: "zh-CN",
        });
        let request;
        global.fetch = async (url, options) => {
            request = { url, options, body: JSON.parse(options.body) };
            return {
                ok: true,
                async json() {
                    return { choices: [{ message: { content: JSON.stringify({ translations: ["你好", "再见"] }) } }] };
                },
            };
        };

        const result = await translateCustomAIBatch(["Hallo", "Tschüss"], config);
        assert.deepEqual(result, ["你好", "再见"]);
        assert.equal(request.url, "https://openrouter.ai/api/v1/chat/completions");
        assert.equal(request.options.headers.Authorization, "Bearer custom-secret");
        assert.equal(request.body.model, "provider/model-name");
        assert.deepEqual(JSON.parse(request.body.messages[1].content).texts, ["Hallo", "Tschüss"]);
    });

    it("translates subtitle batches through the dedicated Gemini provider using Flash-Lite by default", async function () {
        const { translateCues, batchLimits } = require("../lib/translator");
        const config = getSubtitleConfig({
            translationProvider: "gemini",
            geminiApiKey: "google-test-key",
            sourceLang: "en",
            targetLang: "zh-CN",
        });
        let request;
        global.fetch = async (url, options) => {
            request = { url, options, body: JSON.parse(options.body) };
            return {
                ok: true,
                status: 200,
                statusText: "OK",
                async text() {
                    return JSON.stringify({
                        choices: [{ message: { content: JSON.stringify({ translations: ["你好", "再见"] }) } }],
                    });
                },
            };
        };

        assert.deepEqual(batchLimits(config), { chars: 6000, texts: 40 });
        const result = await translateCues([{ text: "Hello" }, { text: "Goodbye" }], config);

        assert.deepEqual(result, ["你好", "再见"]);
        assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
        assert.equal(request.options.headers.Authorization, "Bearer google-test-key");
        assert.equal(request.body.model, "gemini-flash-lite-latest");
    });
    it("requests Gemini streaming and joins split SSE content deltas", async function () {
        const { translateCues } = require("../lib/translator");
        const config = getSubtitleConfig({
            translationProvider: "gemini",
            geminiApiKey: "google-test-key",
            sourceLang: "en",
            targetLang: "zh-CN",
        });
        let request;
        global.fetch = async (url, options) => {
            request = { url, body: JSON.parse(options.body) };
            const events = [
                'data: {"choices":[{"delta":{"content":"{\\"translations\\":["}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"\\"你好\\",\\"再见\\"]}"}}]}\n\n',
                "data: [DONE]\n\n",
            ];
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(events[0]));
                    controller.enqueue(new TextEncoder().encode(events[1]));
                    controller.enqueue(new TextEncoder().encode(events[2]));
                    controller.close();
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        };

        const result = await translateCues([{ text: "Hello" }, { text: "Goodbye" }], config);
        assert.deepEqual(result, ["你好", "再见"]);
        assert.equal(request.body.stream, true);
        assert.equal(request.body.model, "gemini-flash-lite-latest");
    });

    it("emits streamed items only once each string is complete, even when an escape is split across deltas", async function () {
        const config = getSubtitleConfig({
            customApiBaseUrl: "https://example.com/v1",
            customApiKey: "custom-secret",
            customModel: "provider/model-name",
            translationProvider: "custom",
            sourceLang: "en",
            targetLang: "zh-CN",
        });
        // The joined model output is {"translations":["他说\\"你好\\"","再见"]}.
        // The first delta ends mid-escape and the second ends mid-escape too,
        // so neither may produce an item yet.
        const contentChunks = ['{"translations":["他说\\', '"你好\\', '","再见"]}'];
        const events = contentChunks.map(
            (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
        );
        events.push("data: [DONE]\n\n");
        const emissions = [];
        let emissionsBeforeLastChunk = null;
        global.fetch = async () => {
            const stream = new ReadableStream({
                start(controller) {
                    const encoder = new TextEncoder();
                    controller.enqueue(encoder.encode(events[0]));
                    controller.enqueue(encoder.encode(events[1]));
                    setTimeout(() => {
                        emissionsBeforeLastChunk = emissions.slice();
                        controller.enqueue(encoder.encode(events[2]));
                        controller.enqueue(encoder.encode(events[3]));
                        controller.close();
                    }, 30);
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        };

        const result = await translateCustomAIBatch(["He said hello", "Goodbye"], config, {
            stream: true,
            onItem: (index, text) => emissions.push([index, text]),
        });
        assert.deepEqual(result, ['他说"你好"', "再见"]);
        assert.deepEqual(emissionsBeforeLastChunk, []);
        assert.deepEqual(emissions, [[0, '他说"你好"'], [1, "再见"]]);
    });

    it("delivers a cue translation to onCueTranslated before the model stream finishes", async function () {
        const { translateCues } = require("../lib/translator");
        const config = getSubtitleConfig({
            translationProvider: "gemini",
            geminiApiKey: "google-test-key",
            sourceLang: "en",
            targetLang: "zh-CN",
        });
        const contentChunks = ['{"translations":["欢迎","告', '别"]}'];
        const events = contentChunks.map(
            (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
        );
        events.push("data: [DONE]\n\n");
        const emissions = [];
        let emissionsBeforeLastChunk = null;
        global.fetch = async () => {
            const stream = new ReadableStream({
                start(controller) {
                    const encoder = new TextEncoder();
                    controller.enqueue(encoder.encode(events[0]));
                    setTimeout(() => {
                        emissionsBeforeLastChunk = emissions.slice();
                        controller.enqueue(encoder.encode(events[1]));
                        controller.enqueue(encoder.encode(events[2]));
                        controller.close();
                    }, 30);
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        };

        const result = await translateCues(
            [{ text: "Welcome" }, { text: "Farewell" }],
            config,
            { onCueTranslated: (index, text) => emissions.push([index, text]) },
        );
        assert.deepEqual(result, ["欢迎", "告别"]);
        assert.deepEqual(emissionsBeforeLastChunk, [[0, "欢迎"]]);
        assert.deepEqual(emissions, [[0, "欢迎"], [1, "告别"]]);
    });

    it("still emits items when a gateway ignores stream=true and returns plain JSON", async function () {
        const config = getSubtitleConfig({
            customApiBaseUrl: "https://example.com/v1",
            customApiKey: "custom-secret",
            customModel: "provider/model-name",
            translationProvider: "custom",
            sourceLang: "de",
            targetLang: "zh-CN",
        });
        global.fetch = async () => ({
            ok: true,
            status: 200,
            statusText: "OK",
            headers: { get: () => "application/json" },
            async text() {
                return JSON.stringify({
                    choices: [{ message: { content: JSON.stringify({ translations: ["你好", "再见"] }) } }],
                });
            },
        });

        const emissions = [];
        const result = await translateCustomAIBatch(["Hallo", "Tschüss"], config, {
            stream: true,
            onItem: (index, text) => emissions.push([index, text]),
        });
        assert.deepEqual(result, ["你好", "再见"]);
        assert.deepEqual(emissions, [[0, "你好"], [1, "再见"]]);
    });

});
