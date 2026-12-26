const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const env = require("../config/env");
const { UtilityProvider } = require("./provider.interface");

class ProviderStepError extends Error {
    constructor(message, meta = {}) {
        super(message);
        this.name = "ProviderStepError";
        this.meta = meta;
    }
}

class SbpdclProvider extends UtilityProvider {
    constructor() {
        super("sbpdcl", "electricity");
        this.browser = null;
        this.launching = null;
    }

    async getBrowser() {
        if (this.browser && this.browser.isConnected()) return this.browser;

        if (!this.launching) {
            this.launching = chromium
                .launch({
                    headless: true,
                    args: [
                        "--no-sandbox",
                        "--disable-setuid-sandbox",
                        "--disable-dev-shm-usage",
                        "--disable-gpu",
                    ],
                })
                .finally(() => {
                    this.launching = null;
                });
        }

        this.browser = await this.launching;
        return this.browser;
    }

    async ensureOnSearchBillPage(page, caInput, accountNumber) {
        const guestSelector = 'a[href*="guest/secure/searchbill"], .pay-button a';
        const targetUrl = env.SBPDCL_PORTAL_URL;

        for (let attempt = 0; attempt < 3; attempt++) {
            const currentUrl = page.url();
            const inputVisible = await caInput.isVisible().catch(() => false);

            if (inputVisible && currentUrl.includes("/guest/secure/searchbill")) {
                return;
            }

            const guestLink = page
                .locator(guestSelector)
                .filter({ hasText: /pay without login|searchbill/i })
                .first();

            if (await guestLink.isVisible().catch(() => false)) {
                await Promise.allSettled([
                    page.waitForFunction(
                        () => window.location.hash.includes("/guest/secure/searchbill"),
                        { timeout: 10000 }
                    ),
                    guestLink.click(),
                ]);
            } else if (attempt > 0) {
                await page.goto(targetUrl, {
                    waitUntil: "domcontentloaded",
                    timeout: env.PLAYWRIGHT_TIMEOUT_MS,
                });
            }

            // Let Angular route guards settle without bouncing back to #/user/login
            await page.waitForTimeout(1200);

            if (
                page.url().includes("/guest/secure/searchbill") &&
                (await caInput.isVisible().catch(() => false))
            ) {
                return;
            }
        }

        throw new ProviderStepError(
            `Failed to reach searchbill page for CA ${accountNumber} (url=${page.url()}, selector=input[formcontrolname="accno"], #mat-input-0)`,
            {
                step: "ensureOnSearchBillPage",
                selector: 'input[formcontrolname="accno"], #mat-input-0',
                url: page.url(),
                accountNumber,
            }
        );
    }

    async fetchByAccountNumber(accountNumber) {
        const browser = await this.getBrowser();
        const context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            locale: "en-IN",
        });
        const page = await context.newPage();

        // Keep stylesheets intact so Angular Material layout/guards don't stall
        await page.route("**/*", (route) => {
            const type = route.request().resourceType();
            if (["image", "media", "font"].includes(type)) return route.abort();
            return route.continue();
        });

        let step = "init";
        let activeSelector = null;
        let balanceRaw = null;
        let rechargeRaw = null;
        let gotBalance = false;
        let gotRecharge = false;
        let settleTimer = null;
        let searchTriggeredAt = 0;
        const observedCalls = [];

        const dataReady = new Promise((resolve, reject) => {
            const hardTimeout = setTimeout(() => {
                reject(
                    new ProviderStepError(
                        `Timed out waiting for SBPDCL responses for CA ${accountNumber} (step=${step}, url=${page.url()}, selector=${activeSelector}, gotBalance=${gotBalance}, gotRecharge=${gotRecharge}, calls=${JSON.stringify(observedCalls.slice(-10))})`,
                        {
                            step,
                            url: page.url(),
                            selector: activeSelector,
                            accountNumber,
                            gotBalance,
                            gotRecharge,
                        }
                    )
                );
            }, env.PLAYWRIGHT_TIMEOUT_MS);

            const finish = () => {
                clearTimeout(hardTimeout);
                if (settleTimer) clearTimeout(settleTimer);
                resolve();
            };

            page.on("requestfailed", (req) => {
                if (!searchTriggeredAt) return;
                const entry = {
                    type: "requestfailed",
                    url: req.url(),
                    reason: req.failure()?.errorText || "unknown",
                };
                observedCalls.push(entry);
                console.warn("[sbpdcl] requestfailed:", entry);
            });

            page.on("response", async (res) => {
                if (!searchTriggeredAt) return;
                const url = res.url();
                const type = res.request().resourceType();
                if (!["xhr", "fetch"].includes(type)) return;

                const status = res.status();
                observedCalls.push({ type, status, url });

                if (!url.includes("SpmIntegrationsData")) {
                    if (status >= 400) {
                        console.warn("[sbpdcl] non-2xx xhr/fetch:", status, url);
                    }
                    return;
                }

                console.log("[sbpdcl] SpmIntegrationsData response:", status, url);
                if (status >= 400) {
                    clearTimeout(hardTimeout);
                    if (settleTimer) clearTimeout(settleTimer);
                    reject(
                        new ProviderStepError(
                            `SBPDCL API returned HTTP ${status} for CA ${accountNumber} (url=${page.url()}, apiUrl=${url})`,
                            { step: "apiResponse", url: page.url(), apiUrl: url, status, accountNumber }
                        )
                    );
                    return;
                }

                try {
                    const json = await res.json();
                    const list = Array.isArray(json) ? json : [json];

                    for (const item of list) {
                        const entry = item?.data;
                        if (!entry || typeof entry !== "object") continue;

                        if ("scno" in entry || "prepaidBalance" in entry || "amountPayble" in entry) {
                            balanceRaw = entry;
                            gotBalance = true;
                        } else if (Array.isArray(entry.data)) {
                            rechargeRaw = entry.data[0] || null;
                            gotRecharge = true;
                        }
                    }

                    if (gotBalance && gotRecharge) {
                        finish();
                    } else if (gotBalance && !settleTimer) {
                        settleTimer = setTimeout(finish, 5000);
                    }
                } catch (parseErr) {
                    console.warn("[sbpdcl] json parse error:", parseErr.message);
                }
            });
        });

        const screenshotDir = path.join(process.cwd(), "debug");
        const screenshotPath = path.join(screenshotDir, `sbpdcl-${accountNumber}.png`);

        try {
            step = "goto";
            await page.goto(env.SBPDCL_PORTAL_URL, {
                waitUntil: "networkidle",
                timeout: env.PLAYWRIGHT_TIMEOUT_MS,
            });

            step = "locateInput";
            activeSelector = 'input[formcontrolname="accno"], #mat-input-0';
            const caInput = page.locator(activeSelector).first();

            step = "ensureOnSearchBillPage";
            await this.ensureOnSearchBillPage(page, caInput, accountNumber);

            step = "fillInput";
            await caInput.click();
            await caInput.fill("");
            await caInput.pressSequentially(String(accountNumber), { delay: 35 });
            await caInput.dispatchEvent("input");
            await caInput.dispatchEvent("change");
            await caInput.blur();

            step = "locateSearchButton";
            activeSelector = 'button[mat-raised-button]:has-text("Search")';
            const searchBtn = page
                .locator('button[mat-raised-button]')
                .filter({ hasText: /search/i })
                .first();
            await searchBtn.waitFor({ state: "visible", timeout: 10000 });

            const isDisabled = await searchBtn.isDisabled();
            if (isDisabled) {
                throw new ProviderStepError(
                    `Search button is disabled for CA ${accountNumber} (url=${page.url()}, selector=${activeSelector})`,
                    { step, url: page.url(), selector: activeSelector, accountNumber }
                );
            }

            step = "triggerSearch";
            searchTriggeredAt = Date.now();
            await searchBtn.scrollIntoViewIfNeeded();
            await searchBtn.click();

            await page.waitForTimeout(800);
            if (observedCalls.length === 0) {
                await caInput.press("Enter");
            }

            step = "waitForApiResponses";
            await dataReady;
            if (!balanceRaw) {
                throw new ProviderStepError(
                    `No bill payload received for CA ${accountNumber} (url=${page.url()})`,
                    { step, url: page.url(), accountNumber }
                );
            }

            return {
                utilityType: "electricity",
                provider: this.id,
                accountNumber: String(balanceRaw.scno ?? accountNumber),
                consumerName: balanceRaw.name ?? null,
                discomName: balanceRaw.discomName ?? null,
                divisionName: balanceRaw.divisionName ?? null,
                subDivisionName: balanceRaw.subDivisionName ?? null,
                consumerType: balanceRaw.consumerType ?? null,
                connectionStatus: balanceRaw.connectionStatus ?? null,
                availableBalance:
                    balanceRaw.prepaidBalance !== undefined ? Number(balanceRaw.prepaidBalance) : null,
                outstandingAmount:
                    balanceRaw.outStandingAmt !== undefined ? Number(balanceRaw.outStandingAmt) : null,
                payableAmount:
                    balanceRaw.amountPayble !== undefined ? Number(balanceRaw.amountPayble) : null,
                billMonth: balanceRaw.billMonth ?? null,
                billIssueDate: balanceRaw.billIssueDate ?? null,
                billDueDate: balanceRaw.billDueDate ?? null,
                lastRecharge: rechargeRaw
                    ? {
                        amount: rechargeRaw.Amount !== undefined ? Number(rechargeRaw.Amount) : null,
                        collectionDate: rechargeRaw.CollectionDate ?? null,
                        paymentMode: rechargeRaw.PaymentMode ?? null,
                        transactionId: rechargeRaw.TransactionId ?? null,
                        receiptNo: rechargeRaw.Prno ?? null,
                    }
                    : null,
            };
        } catch (err) {
            let savedScreenshot = null;
            try {
                fs.mkdirSync(screenshotDir, { recursive: true });
                await page.screenshot({ path: screenshotPath, fullPage: true, timeout: 5000 });
                if (fs.existsSync(screenshotPath)) savedScreenshot = screenshotPath;
                console.error(
                    "[sbpdcl] saved debug screenshot:",
                    screenshotPath,
                    "exists:",
                    Boolean(savedScreenshot)
                );
            } catch (shotErr) {
                console.error("[sbpdcl] screenshot failed:", shotErr.message);
            }

            if (err instanceof ProviderStepError) {
                err.meta = { ...err.meta, screenshotPath: savedScreenshot };
                console.error("[sbpdcl] step failure meta:", JSON.stringify(err.meta));
                throw err;
            }

            const wrapped = new ProviderStepError(
                `${err.message} (step=${step}, url=${page.url()}, selector=${activeSelector})`,
                {
                    step,
                    url: page.url(),
                    selector: activeSelector,
                    accountNumber,
                    screenshotPath: savedScreenshot,
                }
            );
            console.error("[sbpdcl] step failure meta:", JSON.stringify(wrapped.meta));
            throw wrapped;
        } finally {
            await context.close().catch(() => { });
        }
    }

    async close() {
        if (this.browser) {
            await this.browser.close().catch(() => { });
            this.browser = null;
        }
    }
}

module.exports = { SbpdclProvider };