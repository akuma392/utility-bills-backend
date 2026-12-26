const { SbpdclProvider } = require("./sbpdcl.provider");

const sbpdcl = new SbpdclProvider();
const providersByKey = new Map([["electricity:sbpdcl", sbpdcl]]);

function getProvider(utilityType, providerId) {
    const provider = providersByKey.get(`${utilityType}:${providerId}`);
    if (!provider) {
        throw new Error(`Unsupported utility provider: ${utilityType}/${providerId}`);
    }
    return provider;
}

async function closeAllProviders() {
    await Promise.all(
        Array.from(providersByKey.values()).map((provider) => provider.close().catch(() => { }))
    );
}

module.exports = { getProvider, closeAllProviders };