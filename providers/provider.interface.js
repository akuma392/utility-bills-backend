class UtilityProvider {
    constructor(id, utilityType) {
        this.id = id;
        this.utilityType = utilityType;
    }

    async fetchByAccountNumber(_accountNumber) {
        throw new Error("fetchByAccountNumber() must be implemented");
    }

    async close() { }
}

module.exports = { UtilityProvider };