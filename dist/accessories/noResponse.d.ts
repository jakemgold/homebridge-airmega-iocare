import { API, PlatformAccessory } from 'homebridge';
/**
 * Mark every value as failed so Apple Home shows No Response. A
 * characteristic without an onGet handler keeps this error until a real value
 * replaces it; one with a handler has to fail in the handler too.
 */
export declare function showNoResponse(api: API, accessory: PlatformAccessory): void;
/**
 * Clear the error, restoring each characteristic's last value. Polls skip
 * values Coway didn't return (filter life, PM), and those would otherwise stay
 * failed.
 */
export declare function clearNoResponse(api: API, accessory: PlatformAccessory): void;
/**
 * For a cached accessory that has no handlers yet because no Coway account is
 * linked: show No Response and refuse commands. Without handlers, HAP would
 * accept a command and do nothing. AirPurifierAccessory replaces the set
 * handlers when it takes over.
 */
export declare function markUnlinked(api: API, accessory: PlatformAccessory): void;
