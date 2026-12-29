"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.showNoResponse = showNoResponse;
exports.clearNoResponse = clearNoResponse;
exports.markUnlinked = markUnlinked;
/**
 * Every value an accessory reports, skipping the names and the accessory
 * information. Read from the services as they are, so an optional
 * characteristic this model doesn't expose (PM10 on the 400S) is never added
 * back.
 */
function valueCharacteristics(api, accessory) {
    const { Service: S, Characteristic: C } = api.hap;
    const nameUuids = new Set([C.Name.UUID, C.ConfiguredName.UUID]);
    return accessory.services
        .filter(svc => svc.UUID !== S.AccessoryInformation.UUID)
        .flatMap(svc => svc.characteristics.filter(c => !nameUuids.has(c.UUID)));
}
/**
 * Mark every value as failed so Apple Home shows No Response. A
 * characteristic without an onGet handler keeps this error until a real value
 * replaces it; one with a handler has to fail in the handler too.
 */
function showNoResponse(api, accessory) {
    const { HapStatusError, HAPStatus } = api.hap;
    for (const c of valueCharacteristics(api, accessory)) {
        c.updateValue(new HapStatusError(-70402 /* HAPStatus.SERVICE_COMMUNICATION_FAILURE */));
    }
}
/**
 * Clear the error, restoring each characteristic's last value. Polls skip
 * values Coway didn't return (filter life, PM), and those would otherwise stay
 * failed.
 */
function clearNoResponse(api, accessory) {
    for (const c of valueCharacteristics(api, accessory)) {
        if (c.statusCode !== 0)
            c.updateValue(c.value);
    }
}
/**
 * For a cached accessory that has no handlers yet because no Coway account is
 * linked: show No Response and refuse commands. Without handlers, HAP would
 * accept a command and do nothing. AirPurifierAccessory replaces the set
 * handlers when it takes over.
 */
function markUnlinked(api, accessory) {
    const { HapStatusError, HAPStatus, Perms } = api.hap;
    showNoResponse(api, accessory);
    for (const c of valueCharacteristics(api, accessory)) {
        if (!c.props.perms.includes("pw" /* Perms.PAIRED_WRITE */))
            continue;
        c.onSet(() => {
            throw new HapStatusError(-70402 /* HAPStatus.SERVICE_COMMUNICATION_FAILURE */);
        });
    }
}
//# sourceMappingURL=noResponse.js.map