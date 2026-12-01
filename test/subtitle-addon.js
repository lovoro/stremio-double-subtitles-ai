const assert = require("assert");
const { once } = require("events");
const { getJson, getResponse, getText } = require("./helpers/http");
const { createManifest, getProviderLabel } = require("../addon");

describe("configured addon manifest", function () {
    it("uses the Gemini provider label", function () {
        assert.equal(getProviderLabel({ translationProvider: "gemini" }), "Gemini");
        assert.match(createManifest({
            sourceLang: "en",
            targetLang: "zh-CN",
            translationProvider: "gemini",
        }).description, /translation via Gemini$/);
    });

    it("uses the custom model name without relying on Groq configuration", function () {
        assert.equal(
            getProviderLabel({ translationProvider: "custom", customModel: "qwen-plus", groqModel: "legacy-model" }),
            "Custom AI (qwen-plus)",
        );
        assert.equal(getProviderLabel({ translationProvider: "custom" }), "Custom AI (model)");
    });

    it("keeps the legacy Groq model label provider-specific", function () {
        assert.equal(
            getProviderLabel({ translationProvider: "groq", groqModel: "llama-3.3-70b-versatile" }),
            "Groq (llama-3.3-70b-versatile)",
        );
    });
});

describe("live configured subtitle addon", function () {
    let server;
    let baseUrl;
    let generatedSubtitleUrl;
    let generatedVtt;

    before(async function () {
        this.timeout(10000);
        const { createApp } = require("../server");
        server = createApp().listen(0, "127.0.0.1");
        await once(server, "listening");
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        process.env.ADDON_BASE_URL = baseUrl;
    });

    after(async function () {
        delete process.env.ADDON_BASE_URL;

        if (server) {
            server.close();
            await once(server, "close");
        }
    });

    it("serves configured manifests for different language pairs", async function () {
        const frenchManifest = await getJson(`${baseUrl}/configure/de/fr/manifest.json`);
        assert.equal(frenchManifest.name, "Double Subtitles de->fr");
        assert.match(frenchManifest.description, /de subtitles with fr translation/);

        const portugueseManifest = await getJson(`${baseUrl}/configure/de/pt-BR/manifest.json`);
        assert.equal(portugueseManifest.name, "Double Subtitles de->pt-BR");
        assert.match(portugueseManifest.description, /de subtitles with pt-BR translation/);
    });

    it("accepts Nuvio configure suffixes for legacy and custom AI links", async function () {
        const legacyGroq = await getResponse(`${baseUrl}/configure/en/zh-CN/groq/a2V5/bW9kZWw/configure`);
        assert.equal(legacyGroq.statusCode, 302);

        const customAi = await getResponse(`${baseUrl}/configure/en/zh-CN/custom/aHR0cHM6Ly9leGFtcGxlLmNvbS92MQ/a2V5/bW9kZWw/configure`);
        assert.equal(customAi.statusCode, 302);
    });

    it("rate limits repeated requests", async function () {
        const previousMax = process.env.RATE_LIMIT_MAX;
        const previousWindowMs = process.env.RATE_LIMIT_WINDOW_MS;
        const { createApp } = require("../server");
        let rateLimitedServer;

        process.env.RATE_LIMIT_MAX = "1";
        process.env.RATE_LIMIT_WINDOW_MS = "60000";
        process.env.NODE_ENV = "production";
        try {
            rateLimitedServer = createApp().listen(0, "127.0.0.1");
            await once(rateLimitedServer, "listening");
            const rateLimitedBaseUrl = `http://127.0.0.1:${rateLimitedServer.address().port}`;

            assert.equal((await getResponse(`${rateLimitedBaseUrl}/`)).statusCode, 200);
            assert.equal((await getResponse(`${rateLimitedBaseUrl}/`)).statusCode, 429);
        } finally {
            restoreEnv("RATE_LIMIT_MAX", previousMax);
            restoreEnv("RATE_LIMIT_WINDOW_MS", previousWindowMs);
            restoreEnv("NODE_ENV", "development");
            if (rateLimitedServer) {
                rateLimitedServer.close();
                await once(rateLimitedServer, "close");
            }
        }
    });

    it("serves prometheus metrics", async function () {
        const metrics = await getText(`${baseUrl}/metrics`);

        assert.match(metrics, /stremio_double_subtitles_http_requests_total/);
        assert.match(metrics, /stremio_double_subtitles_subtitle_lookup_total/);
        assert.match(metrics, /stremio_double_subtitles_generated_subtitle_memory_cache_bytes/);
        assert.match(metrics, /stremio_double_subtitles_generated_subtitle_memory_cache_max_bytes/);
    });

    it("metrics with a bearer token", async function () {
        const previousToken = process.env.METRICS_TOKEN;
        const { createApp } = require("../server");
        let metricsServer;

        process.env.METRICS_TOKEN = "secret";

        try {
            metricsServer = createApp().listen(0, "127.0.0.1");
            await once(metricsServer, "listening");
            const metricsBaseUrl = `http://127.0.0.1:${metricsServer.address().port}`;

            assert.equal((await getResponse(`${metricsBaseUrl}/metrics`)).statusCode, 401);
        } finally {
            restoreEnv("METRICS_TOKEN", previousToken);

            if (metricsServer) {
                metricsServer.close();
                await once(metricsServer, "close");
            }
        }
    });

    it("maps configured target language to Stremio subtitle language code", async function () {
        this.timeout(15000);

        const subtitlesResponse = await getJson(
            `${baseUrl}/configure/de/pt-BR/subtitles/series/tt0428167%3A1%3A1/filename=Stromberg.S01E01.Der.Parkplatz.GERMAN.DVDRIP.ENGSUB.mkv&videoSize=242521670.json`,
        );

        assert.ok(subtitlesResponse.subtitles.length > 0, "expected at least one German subtitle");
        assert.equal(subtitlesResponse.subtitles[0].lang, "pob");
        assert.match(subtitlesResponse.subtitles[0].id, /-to-pob$/);
    });

    it("uses Stremio OpenSubtitles and googletrans services", async function () {
        this.timeout(90000);

        const subtitlesResponse = await getJson(
            `${baseUrl}/configure/de/fr/subtitles/series/tt0428167%3A1%3A1/filename=Stromberg.S01E01.Der.Parkplatz.GERMAN.DVDRIP.ENGSUB.mkv&videoSize=242521670.json`,
        );
        assert.ok(subtitlesResponse.subtitles.length > 0, "expected at least one German subtitle");
        assert.equal(subtitlesResponse.subtitles[0].lang, "fre");
        generatedSubtitleUrl = subtitlesResponse.subtitles[0].url;

        generatedVtt = await getText(generatedSubtitleUrl);
        assert.match(generatedVtt, /^WEBVTT/);
        assert.match(generatedVtt, /Büro/);
        assert.match(generatedVtt, /bureau/i);
    });

    it("serves the cached generated subtitle on repeated requests", async function () {
        if (!generatedSubtitleUrl || !generatedVtt) {
            this.skip();
        }

        const cachedVtt = await getText(generatedSubtitleUrl);
        assert.equal(cachedVtt, generatedVtt);
    });
});

function restoreEnv(name, value) {
    if (value === undefined) {
        delete process.env[name];
        return;
    }

    process.env[name] = value;
}
