const assert = require("assert");
const { getSubtitleConfig } = require("../lib/config");
const { batchLimits, translateCues } = require("../lib/translator");

describe("translator retries", function () {
    const originalFetch = global.fetch;

    afterEach(function () {
        global.fetch = originalFetch;
    });


    it("uses the larger bounded batch for Google web translation", function () {
        const config = getSubtitleConfig({ translationProvider: "googletrans" });
        assert.deepEqual(batchLimits(config), { chars: 5000, texts: 128 });
    });

    it("translates repeated subtitle text only once for DeepL", async function () {
        const config = getSubtitleConfig({
            deeplApiKey: "secret:fx",
            sourceLang: "en",
            targetLang: "fr",
            translationProvider: "deepl",
        });
        let calls = 0;
        let sentTexts = [];
        global.fetch = async (_url, options) => {
            calls += 1;
            sentTexts = JSON.parse(options.body).text;
            return {
                ok: true,
                async json() {
                    return { translations: [{ text: "Bonjour" }] };
                },
            };
        };

        const translated = await translateCues([{ text: "Hello" }, { text: "Hello" }], config);

        assert.equal(calls, 1);
        assert.deepEqual(sentTexts, ["Hello"]);
        assert.deepEqual(translated, ["Bonjour", "Bonjour"]);
    });

    it("retries a failed DeepL batch before succeeding", async function () {
        const config = getSubtitleConfig({
            deeplApiKey: "secret:fx",
            sourceLang: "en",
            targetLang: "fr",
            translationProvider: "deepl",
        });

        let calls = 0;
        global.fetch = async () => {
            calls += 1;
            if (calls < 3) {
                return {
                    ok: false,
                    status: 503,
                    statusText: "Service Unavailable",
                    async json() {
                        return {};
                    },
                };
            }
            return {
                ok: true,
                async json() {
                    return { translations: [{ text: "Bonjour" }] };
                },
            };
        };

        const translated = await translateCues([{ text: "Hello" }], config);

        assert.equal(calls, 3);
        assert.deepEqual(translated, ["Bonjour"]);
    });

    it("gives up after exhausting retries", async function () {
        const config = getSubtitleConfig({
            deeplApiKey: "secret:fx",
            sourceLang: "en",
            targetLang: "fr",
            translationProvider: "deepl",
        });

        let calls = 0;
        global.fetch = async () => {
            calls += 1;
            return {
                ok: false,
                status: 500,
                statusText: "Internal Server Error",
                async json() {
                    return {};
                },
            };
        };

        await assert.rejects(() => translateCues([{ text: "Hello" }], config));

        assert.equal(calls, 3);
    });
    it("uses streaming for OpenAI-compatible Custom AI providers", async function () {
        const config = getSubtitleConfig({
            customApiKey: "test-key",
            customApiBaseUrl: "https://ai.example.test/v1",
            customModel: "test-model",
            sourceLang: "en",
            targetLang: "zh-CN",
            translationProvider: "custom",
        });
        let requestBody;
        global.fetch = async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                headers: { get: () => "text/event-stream" },
                body: {
                    getReader() {
                        const chunks = [
                            'data: {"choices":[{"delta":{"content":"{\\"translations\\":["}}]}\n\n',
                            'data: {"choices":[{"delta":{"content":"\\"你好\\"]}"}}]}\n\n',
                            "data: [DONE]\n\n",
                        ];
                        return {
                            async read() {
                                return chunks.length
                                    ? { value: new TextEncoder().encode(chunks.shift()), done: false }
                                    : { value: undefined, done: true };
                            },
                        };
                    },
                },
            };
        };

        const translated = await translateCues([{ text: "Hello" }], config);

        assert.equal(requestBody.stream, true);
        assert.deepEqual(translated, ["你好"]);
    });

    it("does not fall back to Google when the selected Custom AI provider fails", async function () {
        const config = getSubtitleConfig({
            customApiKey: "test-key",
            customApiBaseUrl: "https://ai.example.test/v1",
            customModel: "test-model",
            sourceLang: "en",
            targetLang: "zh-CN",
            translationProvider: "custom",
        });
        let calls = 0;
        global.fetch = async () => {
            calls += 1;
            return {
                ok: false,
                status: 503,
                statusText: "Service Unavailable",
                async text() { return JSON.stringify({ error: { message: "AI unavailable" } }); },
            };
        };

        await assert.rejects(
            () => translateCues([{ text: "Hello" }], config),
            /AI unavailable/,
        );
        assert.equal(calls, 1, "only the selected AI provider should be called");
    });
});
