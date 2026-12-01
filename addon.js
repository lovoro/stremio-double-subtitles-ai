const { addonBuilder } = require("stremio-addon-sdk");
const { getSubtitleOptions } = require("./subtitle-service");

// Docs: https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/manifest.md
const manifest = {
    id: "community.doublesubtitles",
    version: "1.0.0",
    catalogs: [],
    resources: ["subtitles"],
    types: ["movie", "series"],
    name: "Double Subtitles",
    logo: "https://raw.githubusercontent.com/awerks/stremio-double-subtitles/main/assets/logo.png",
    description: "Double subtitles for Stremio",
    behaviorHints: {
        configurable: true,
    },
    stremioAddonsConfig: {
        issuer: "https://stremio-addons.net",
        signature:
            "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..lZOE3jDOfPKJ6JqA06j3Tw.M1u9EjpQcpG9phA3owATbdKoqryengZhgSCmLP7a5USGOvSqMJpX_FBBvqs7KSmz69Gx0i1L299Pc6q15MlgPFX_fr3Lc8YPCIwszypbCDYvO9AEFUlYYaFDGf3NYgC2.eSeBQQsFsOdm2TLdBypbow",
    },
};

function createAddonInterface(config) {
    const builder = new addonBuilder(createManifest(config));

    builder.defineSubtitlesHandler((args) => getSubtitleOptions({ ...args, config }));
    return builder.getInterface();
}

function getProviderLabel(config) {
    switch (config.translationProvider) {
        case "deepl":
            return "DeepL";
        case "gemini":
            return "Gemini";
        case "groq":
            return `Groq (${config.groqModel || "llama-3.3-70b-versatile"})`;
        case "custom":
            return `Custom AI (${config.customModel || "model"})`;
        default:
            return "Google";
    }
}

function createManifest(config) {
    if (!config) return manifest;
    const provider = getProviderLabel(config);

    return {
        ...manifest,
        name: `${manifest.name} ${config.sourceLang}->${config.targetLang}`,
        description: `${manifest.description}: ${config.sourceLang} subtitles with ${config.targetLang} translation via ${provider}`,
    };
}

module.exports = createAddonInterface();
module.exports.createAddonInterface = createAddonInterface;
module.exports.createManifest = createManifest;
module.exports.getProviderLabel = getProviderLabel;
module.exports.manifest = manifest;
