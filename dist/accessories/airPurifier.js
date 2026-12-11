"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AirPurifierAccessory = void 0;
const settings_1 = require("../settings");
const endpoints_1 = require("../api/endpoints");
const deviceCodes_1 = require("./deviceCodes");
const PRESETS = [
    { key: 'sleep', subtype: 'preset-sleep', display: 'Sleep', modeValue: endpoints_1.ModeValue.NIGHT, apiMode: 'night' },
    { key: 'eco', subtype: 'preset-eco', display: 'Eco', modeValue: endpoints_1.ModeValue.ECO, apiMode: 'eco' },
    { key: 'smart', subtype: 'preset-smart', display: 'Smart', modeValue: endpoints_1.ModeValue.RAPID, apiMode: 'rapid' },
];
const LIGHT_SUBTYPE = 'led';
// Coway's API doesn't report the purifier's firmware version, so Apple Home's
// Firmware field shows the plugin version instead. That tells a user which
// release they run when they report a problem. HAP requires a dotted numeric
// string (e.g. '1.2.0'), so a prerelease suffix like '-beta.1' is dropped.
const FIRMWARE_REVISION = settings_1.PLUGIN_VERSION.match(/^\d+(\.\d+){0,2}/)?.[0] ?? '0.0.0';
// Coalesce rapid-fire characteristic writes (Apple Home spams them when the
// user drags a slider) and only fire the latest value once the user pauses.
// 250ms is short enough that the user perceives the action as immediate but
// long enough to absorb a typical drag.
const SETTER_DEBOUNCE_MS = 250;
// Poll failures are debug-level (they're routine: one 5xx, one timeout) until
// this many fail consecutively — then warn, because the user is now looking
// at stale state with no signal at default log level. Re-warn periodically so
// a long outage doesn't go quiet after a single line.
const POLL_FAILURE_WARN_THRESHOLD = 3;
const POLL_FAILURE_REWARN_EVERY = 30;
// When a preset switch is turned off, we exit to Auto — but only after a short
// delay. On the 250S (the one model with two presets) Apple Home fires OFF on
// the old switch immediately before ON on the new one when swapping presets;
// this window lets that ON arrive and cancel the exit so we don't fire a stray
// Auto command between them. Comfortably longer than the back-to-back OFF/ON
// gap, short enough that exiting Sleep still feels immediate.
const PRESET_EXIT_DEBOUNCE_MS = 400;
class AirPurifierAccessory {
    platform;
    accessory;
    pollingInterval;
    device;
    pmCaps;
    presetCaps;
    purifier;
    airQuality;
    preFilter;
    max2Filter;
    accessoryInfo;
    presetServices = new Map();
    lightService;
    fanSpeedDebouncer;
    state;
    // False while Coway reports the purifier offline; Apple Home then shows
    // "No Response" instead of the last known state.
    online = true;
    pollHandle;
    presetExitHandle;
    refreshing = false;
    // Bumped whenever a device command is initiated. refresh() compares the
    // value before and after its fetch: a poll snapshot taken before a command
    // resolved after it would otherwise overwrite the optimistic state and
    // flip HomeKit back to pre-command values until the next poll.
    commandEpoch = 0;
    consecutivePollFailures = 0;
    constructor(platform, accessory, pollingInterval) {
        this.platform = platform;
        this.accessory = accessory;
        this.pollingInterval = pollingInterval;
        this.device = accessory.context.device;
        this.pmCaps = deviceCodes_1.PM_CAPABILITIES[this.device.productModel] ?? deviceCodes_1.PM_CAPABILITIES_UNKNOWN;
        this.presetCaps = deviceCodes_1.PRESET_CAPABILITIES[this.device.productModel] ?? deviceCodes_1.PRESET_CAPABILITIES_UNKNOWN;
        // PM_CAPABILITIES and PRESET_CAPABILITIES are populated from the same
        // model set, so a miss in either means the model is unrecognized — one
        // warn covers the consequences for both capability tables.
        if (!deviceCodes_1.PM_CAPABILITIES[this.device.productModel] || !deviceCodes_1.PRESET_CAPABILITIES[this.device.productModel]) {
            platform.log.warn(`${this.device.name}: unknown productModel "${this.device.productModel}"; ` +
                `not exposing PM2.5/PM10 or the Display Light switch to HomeKit and registering ` +
                `only the Sleep preset. ` +
                `Please file an issue with this productModel string so a capability row can be added.`);
        }
        this.fanSpeedDebouncer = new Debouncer(SETTER_DEBOUNCE_MS, async (speed) => {
            // The write was accepted while online, but the purifier went offline
            // before the slider settled: don't send a command it can't receive.
            if (!this.online)
                return;
            try {
                this.commandEpoch++;
                await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.FAN_SPEED, String(speed));
            }
            catch (err) {
                this.platform.log.warn(`${this.device.name}: fan speed command failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
        const C = platform.Characteristic;
        const S = platform.Service;
        this.accessoryInfo = accessory.getService(S.AccessoryInformation);
        this.accessoryInfo
            .setCharacteristic(C.Manufacturer, 'Coway')
            .setCharacteristic(C.Model, this.device.productModel ?? this.device.model)
            .setCharacteristic(C.SerialNumber, this.device.serial ?? this.device.deviceId)
            .setCharacteristic(C.FirmwareRevision, FIRMWARE_REVISION);
        this.purifier = accessory.getService(S.AirPurifier) ?? accessory.addService(S.AirPurifier);
        this.setServiceName(this.purifier, this.device.name);
        // Mark the AirPurifier as the primary service so Apple Home shows the
        // purifier tile, with the preset switches and air-quality sensor surfacing
        // as sub-tiles.
        this.purifier.setPrimaryService(true);
        this.purifier.getCharacteristic(C.Active)
            .onGet(() => this.ifOnline(() => this.state?.power ? 1 : 0))
            .onSet(this.guardCommand('power', v => this.handlePowerSet(v)));
        this.purifier.getCharacteristic(C.CurrentAirPurifierState)
            .onGet(() => this.ifOnline(() => this.state?.power ? 2 : 0)); // 2 = purifying, 0 = inactive
        this.purifier.getCharacteristic(C.TargetAirPurifierState)
            .onGet(() => this.ifOnline(() => this.isAutoForUser(this.state?.mode) ? 1 : 0))
            .onSet(this.guardCommand('mode', v => this.handleTargetStateSet(v)));
        this.purifier.getCharacteristic(C.RotationSpeed)
            .setProps({ minStep: 100 / 3 })
            .onGet(() => this.ifOnline(() => this.fanSpeedToHomeKit(this.state?.fanSpeed ?? 1)))
            .onSet(this.guardCommand('fan speed', v => this.handleRotationSpeedSet(v)));
        this.airQuality = accessory.getService(S.AirQualitySensor)
            ?? accessory.addService(S.AirQualitySensor);
        this.setServiceName(this.airQuality, 'Air Quality');
        this.airQuality.getCharacteristic(C.AirQuality)
            .onGet(() => this.ifOnline(() => this.state?.airQuality ?? 0));
        // Per-model PM gating. The AirQualitySensor service template includes
        // PM2_5Density and PM10Density as optional characteristics — once we've
        // ever called updateCharacteristic on them, they stick on the cached
        // accessory and render in HomeKit at their default of 0 even if we stop
        // pushing. Explicit removal cleans up accessories that were registered
        // before this gating existed.
        this.applyPmCharacteristic(C.PM2_5Density, this.pmCaps.pm25);
        this.applyPmCharacteristic(C.PM10Density, this.pmCaps.pm10);
        this.preFilter = accessory.getServiceById(S.FilterMaintenance, 'pre')
            ?? accessory.addService(S.FilterMaintenance, 'Pre-filter', 'pre');
        this.setServiceName(this.preFilter, 'Pre-filter');
        this.max2Filter = accessory.getServiceById(S.FilterMaintenance, 'max2')
            ?? accessory.addService(S.FilterMaintenance, 'Max2 Filter', 'max2');
        this.setServiceName(this.max2Filter, 'Max2 Filter');
        for (const preset of PRESETS) {
            if (!this.presetCaps[preset.key]) {
                // Remove stale switch from accessories registered before per-model
                // gating existed — without this they'd persist in Apple Home as a
                // tile the user can press to no effect (or, post-PR #1's status
                // validation, a tile that returns a Coway error every time).
                const stale = accessory.getServiceById(S.Switch, preset.subtype);
                if (stale)
                    accessory.removeService(stale);
                continue;
            }
            const svc = accessory.getServiceById(S.Switch, preset.subtype)
                ?? accessory.addService(S.Switch, preset.display, preset.subtype);
            this.setServiceName(svc, preset.display);
            svc.getCharacteristic(C.On)
                .onGet(() => this.ifOnline(() => this.state?.mode === preset.apiMode))
                .onSet(this.guardCommand(`${preset.display} preset`, v => this.handlePresetSet(preset, v)));
            this.presetServices.set(preset.key, svc);
        }
        // Per-model gating on top of the user config: the 250S/IconS light
        // register is inverted relative to the 400S semantics we speak (see
        // LIGHT_SWITCH_MODELS), so exposing the switch there would show the
        // opposite state and send the opposite command.
        const modelHasLightSwitch = deviceCodes_1.LIGHT_SWITCH_MODELS[this.device.productModel] ?? deviceCodes_1.LIGHT_SWITCH_UNKNOWN;
        const exposeLight = (platform.config.exposeLight ?? true) && modelHasLightSwitch;
        if (exposeLight) {
            this.lightService = accessory.getServiceById(S.Switch, LIGHT_SUBTYPE)
                ?? accessory.addService(S.Switch, 'Display Light', LIGHT_SUBTYPE);
            this.setServiceName(this.lightService, 'Display Light');
            this.lightService.getCharacteristic(C.On)
                .onGet(() => this.ifOnline(() => this.state?.lightOn ?? false))
                .onSet(this.guardCommand('Display Light', v => this.handleLightSet(v)));
        }
        else {
            // Remove a previously-registered service — user disabled it, or the
            // accessory was cached from a version that exposed it on every model.
            const stale = accessory.getServiceById(S.Switch, LIGHT_SUBTYPE);
            if (stale)
                accessory.removeService(stale);
        }
        this.startPolling();
    }
    // --- characteristic handlers ---
    async handlePowerSet(value) {
        this.cancelPresetExit();
        // A pending debounced fan-speed write would land after this command and
        // wake the unit or force manual mode — the power command supersedes it.
        this.fanSpeedDebouncer.cancel();
        const target = value === 1;
        this.commandEpoch++;
        await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.POWER, target ? endpoints_1.PowerValue.ON : endpoints_1.PowerValue.OFF);
        if (this.state)
            this.state.power = target;
        // Push the paired current-state characteristic so event-subscribed
        // controllers don't sit in the transitional "Starting…" combination
        // (Active=1, CurrentState=INACTIVE) until the next poll.
        this.purifier.updateCharacteristic(this.platform.Characteristic.CurrentAirPurifierState, target ? 2 : 0);
    }
    async handleTargetStateSet(value) {
        this.cancelPresetExit();
        // A pending debounced fan-speed write fires after the mode command and
        // would knock the device straight back out of the target mode (fan
        // writes implicitly force manual). state.fanSpeed already carries the
        // debounced value, so the manual branch below re-sends the same intent.
        this.fanSpeedDebouncer.cancel();
        if (value === 1) {
            this.commandEpoch++;
            await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.MODE, endpoints_1.ModeValue.AUTO);
            if (this.state)
                this.state.mode = 'auto';
            this.clearAllPresets();
            return;
        }
        // Going to manual: writing fan speed implicitly switches the device out of auto.
        // We re-send the current fan speed so we don't accidentally jump to a new speed.
        // Clamp to the FAN_SPEED command contract ('1'|'2'|'3'): reported speeds
        // above 3 are read-only telemetry for special modes (5 = Rapid on the
        // 250S) and commanding them back would re-trigger those modes or be
        // rejected outright.
        const fan = Math.min(this.state?.fanSpeed ?? 1, 3);
        this.commandEpoch++;
        await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.FAN_SPEED, String(fan));
        if (this.state)
            this.state.mode = 'manual';
        this.clearAllPresets();
    }
    async handleRotationSpeedSet(value) {
        this.cancelPresetExit();
        const pct = value;
        if (pct === 0) {
            // The Home app sends RotationSpeed=0 together with Active=0 when the
            // slider is dragged to zero. Power-off is handled by handlePowerSet;
            // mapping 0 to a speed here would fire a stray FAN_SPEED write at the
            // just-powered-off unit 250ms later (and fan writes implicitly force
            // manual mode). Match the reference integration: 0 is power-off only.
            this.fanSpeedDebouncer.cancel();
            return;
        }
        const speed = this.homeKitToFanSpeed(pct);
        // Bump the epoch now, not just when the debounced send fires: the
        // optimistic state below must survive a poll snapshot that resolves
        // inside the 250ms debounce window.
        this.commandEpoch++;
        // Update local state optimistically so the next characteristic read is
        // consistent and HomeKit doesn't show stale values during the debounce
        // window.
        if (this.state) {
            this.state.fanSpeed = speed;
            this.state.mode = 'manual';
        }
        this.clearAllPresets();
        // A manual speed write exits auto; tell subscribed controllers now
        // instead of leaving the mode picker stale until the next poll.
        this.purifier.updateCharacteristic(this.platform.Characteristic.TargetAirPurifierState, 0);
        // When the user drags the speed slider, Apple Home spams onSet calls
        // (often three or four per drag). Coalesce them and only fire the latest
        // value to Coway after the user pauses, capping API traffic and avoiding
        // visible flicker as multiple commands settle.
        this.fanSpeedDebouncer.schedule(speed);
    }
    async handlePresetSet(preset, value) {
        if (value) {
            // A fresh preset activation cancels any pending exit from a preset that
            // was just turned off (the 250S swap fires OFF-old then ON-new) — and
            // any pending debounced fan-speed write, which would otherwise fire
            // after the mode command and drop the device back to manual.
            this.cancelPresetExit();
            this.fanSpeedDebouncer.cancel();
            this.commandEpoch++;
            await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.MODE, preset.modeValue);
            if (this.state)
                this.state.mode = preset.apiMode;
            // Mutual exclusion: clear the other preset switches synchronously.
            for (const other of PRESETS) {
                if (other.key === preset.key)
                    continue;
                const svc = this.presetServices.get(other.key);
                svc?.updateCharacteristic(this.platform.Characteristic.On, false);
            }
            return;
        }
        // Preset turned off. With three mutually-exclusive presets this was a no-op:
        // HomeKit sends OFF on the old switch before ON on the new one, so we waited
        // for the ON. But most models now expose a single preset switch (issue #7),
        // and for those an "off" has no following "on" — leaving the user stranded
        // in the preset with the switch springing back on at the next poll. So we
        // exit to Auto, deferred and guarded (see schedulePresetExit) so the 250S's
        // two-preset swap still doesn't fire a stray Auto.
        this.schedulePresetExit(preset);
    }
    /** Cancel a pending "exit preset to Auto" deferred by a preset switch-off. */
    cancelPresetExit() {
        if (this.presetExitHandle) {
            clearTimeout(this.presetExitHandle);
            this.presetExitHandle = undefined;
        }
    }
    /**
     * Schedule an exit-to-Auto after a preset switch is turned off. Deferred by
     * PRESET_EXIT_DEBOUNCE_MS and guarded: if the device is no longer in this
     * preset's mode when the timer fires — because another preset was activated,
     * the fan speed changed, or the mode picker was used in the meantime — we
     * leave it alone. Any of those user actions also cancels the timer outright.
     */
    schedulePresetExit(preset) {
        this.cancelPresetExit();
        this.presetExitHandle = setTimeout(() => {
            this.presetExitHandle = undefined;
            // Skip the exit only when we KNOW the device has left the preset.
            // Unknown state (no successful poll yet — a slow or failing first
            // fetch) must still exit: the preset ON command went out regardless of
            // state, so bailing here would strand the device in the preset while
            // the HomeKit switch reads off.
            if (this.state && this.state.mode !== preset.apiMode)
                return;
            if (!this.online)
                return;
            // Detached timer: a rejection here would crash Homebridge, so catch it.
            this.exitPresetToAuto().catch(err => this.platform.log.warn(`${this.device.name}: exit-preset command failed: ` +
                `${err instanceof Error ? err.message : String(err)}`));
        }, PRESET_EXIT_DEBOUNCE_MS);
    }
    async exitPresetToAuto() {
        this.commandEpoch++;
        await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.MODE, endpoints_1.ModeValue.AUTO);
        if (this.state)
            this.state.mode = 'auto';
        this.clearAllPresets();
        this.purifier.updateCharacteristic(this.platform.Characteristic.TargetAirPurifierState, this.isAutoForUser('auto') ? 1 : 0);
    }
    async handleLightSet(value) {
        if (this.state && !this.state.power) {
            // Per cowayaio's docs the 400S ignores light commands when the unit is
            // off. Reflect that in HomeKit by snapping the toggle back.
            this.platform.log.debug(`${this.device.name}: ignoring light toggle while power is off`);
            this.lightService?.updateCharacteristic(this.platform.Characteristic.On, this.state.lightOn);
            return;
        }
        this.commandEpoch++;
        await this.platform.client.sendCommand(this.device, endpoints_1.Attribute.LIGHT, value ? endpoints_1.LightMode.ON : endpoints_1.LightMode.OFF);
        if (this.state)
            this.state.lightOn = !!value;
    }
    // --- polling ---
    startPolling() {
        const poll = async (first) => {
            try {
                await this.refresh();
            }
            catch (e) {
                // Log only the message — bare Error objects from axios may carry
                // config and request properties that contain Authorization headers or
                // the login form body in their stringified form.
                if (first) {
                    this.platform.log.warn(`${this.device.name}: initial refresh failed: ${e instanceof Error ? e.message : String(e)}`);
                }
                else {
                    this.notePollFailure(e);
                }
            }
            // The next poll starts a full interval after this one finished, not
            // after it started. A fixed timer let a slow poll and a fast one read
            // the purifier less than a minute apart, past Coway's limit.
            this.pollHandle = setTimeout(() => void poll(false), this.pollingInterval);
        };
        void poll(true);
    }
    /**
     * Log a poll failure. One-off failures are routine (a 5xx, a timeout) and
     * stay at debug; a streak means HomeKit is serving stale state with no
     * user-visible signal, so escalate to warn at the threshold and re-warn
     * periodically for the duration of the outage.
     */
    notePollFailure(e) {
        this.consecutivePollFailures++;
        const msg = `${this.device.name}: poll failed: ${e instanceof Error ? e.message : String(e)}`;
        const n = this.consecutivePollFailures;
        if (n === POLL_FAILURE_WARN_THRESHOLD || n % POLL_FAILURE_REWARN_EVERY === 0) {
            this.platform.log.warn(`${msg} (${n} consecutive failures; HomeKit is showing last known state)`);
            return;
        }
        this.platform.log.debug(msg);
    }
    async refresh() {
        // The client already logged the pause when it started; HomeKit keeps
        // showing the last known state until it lifts.
        if (this.platform.client.isRateLimited()) {
            this.platform.log.debug(`${this.device.name}: skipping poll while Coway rate-limits the account`);
            return;
        }
        // Guard against overlapping polls. The poll loop already waits for each
        // poll to finish; this keeps any future caller from starting a second.
        if (this.refreshing) {
            this.platform.log.debug(`${this.device.name}: skipping poll, prior refresh still in flight`);
            return;
        }
        this.refreshing = true;
        try {
            const epochAtFetch = this.commandEpoch;
            const snapshot = await this.platform.client.getDeviceState(this.device, {
                withSensors: this.pmCaps.pm10 || this.pmCaps.pm25,
            });
            // Coway responded — the outage (if any) is over, whether or not we
            // adopt this particular snapshot below.
            if (this.consecutivePollFailures >= POLL_FAILURE_WARN_THRESHOLD) {
                this.platform.log.info(`${this.device.name}: polling recovered after ${this.consecutivePollFailures} failures.`);
            }
            this.consecutivePollFailures = 0;
            // Connection state is current even when the control state below is
            // stale, so apply it first.
            if (!snapshot.online) {
                if (this.online) {
                    this.online = false;
                    this.platform.log.info(`${this.device.name}: Coway reports the purifier offline; Apple Home shows No Response until it reconnects.`);
                    this.setLiveCharacteristicsError();
                    this.fanSpeedDebouncer.cancel();
                    this.cancelPresetExit();
                }
                return;
            }
            if (!this.online) {
                this.online = true;
                this.platform.log.info(`${this.device.name}: the purifier is back online.`);
                this.clearLiveCharacteristicsError();
            }
            if (snapshot.particulateRefused && (this.pmCaps.pm10 || this.pmCaps.pm25)) {
                // Without readings, HomeKit would show the characteristics' default
                // of 0 µg/m³ as if it were measured.
                this.pmCaps = { pm10: false, pm25: false };
                const C = this.platform.Characteristic;
                this.applyPmCharacteristic(C.PM2_5Density, false);
                this.applyPmCharacteristic(C.PM10Density, false);
            }
            if (epochAtFetch !== this.commandEpoch) {
                // A user command was initiated while this poll was in flight, so the
                // snapshot predates it. Adopting it would overwrite the optimistic
                // state and flip HomeKit back to pre-command values. Drop it; the
                // next poll reports the post-command state.
                this.platform.log.debug(`${this.device.name}: discarding poll snapshot fetched before a command`);
                return;
            }
            this.state = snapshot.state;
            this.pushUpdates();
        }
        finally {
            this.refreshing = false;
        }
    }
    pushUpdates() {
        if (!this.state)
            return;
        const C = this.platform.Characteristic;
        this.purifier.updateCharacteristic(C.Active, this.state.power ? 1 : 0);
        this.purifier.updateCharacteristic(C.CurrentAirPurifierState, this.state.power ? 2 : 0);
        this.purifier.updateCharacteristic(C.TargetAirPurifierState, this.isAutoForUser(this.state.mode) ? 1 : 0);
        this.purifier.updateCharacteristic(C.RotationSpeed, this.fanSpeedToHomeKit(this.state.fanSpeed));
        this.airQuality.updateCharacteristic(C.AirQuality, this.state.airQuality);
        // PM updates are gated by the per-model capability table. Models that
        // don't actually report PM2.5 (e.g. the 400S) populate PM25_IDX with 0,
        // which would otherwise look like "very clean air" in HomeKit forever.
        if (this.pmCaps.pm25 && this.state.pm25 !== undefined) {
            this.airQuality.updateCharacteristic(C.PM2_5Density, this.state.pm25);
        }
        if (this.pmCaps.pm10 && this.state.pm10 !== undefined) {
            this.airQuality.updateCharacteristic(C.PM10Density, this.state.pm10);
        }
        // Only push filter values when Coway returned them. Skipping the update
        // leaves HomeKit's last known value in place, which is safer than
        // synthesizing a healthy 100% on missing data.
        if (this.state.preFilterPct !== undefined) {
            this.preFilter.updateCharacteristic(C.FilterLifeLevel, this.state.preFilterPct);
            this.preFilter.updateCharacteristic(C.FilterChangeIndication, this.state.preFilterPct < 10 ? 1 : 0);
        }
        if (this.state.max2FilterPct !== undefined) {
            this.max2Filter.updateCharacteristic(C.FilterLifeLevel, this.state.max2FilterPct);
            this.max2Filter.updateCharacteristic(C.FilterChangeIndication, this.state.max2FilterPct < 10 ? 1 : 0);
        }
        for (const preset of PRESETS) {
            const svc = this.presetServices.get(preset.key);
            svc?.updateCharacteristic(C.On, this.state.mode === preset.apiMode);
        }
        this.lightService?.updateCharacteristic(C.On, this.state.lightOn);
    }
    clearAllPresets() {
        const C = this.platform.Characteristic;
        for (const preset of PRESETS) {
            this.presetServices.get(preset.key)?.updateCharacteristic(C.On, false);
        }
    }
    // --- helpers ---
    /** Read handler wrapper: while offline, reads fail and Apple Home shows No Response. */
    ifOnline(read) {
        if (!this.online) {
            const { HapStatusError, HAPStatus } = this.platform.api.hap;
            throw new HapStatusError(-70402 /* HAPStatus.SERVICE_COMMUNICATION_FAILURE */);
        }
        return read();
    }
    /**
     * Every value characteristic this accessory reports, skipping the names.
     * Read from the services as they are, so an optional characteristic this
     * model doesn't expose (PM10 on the 400S) is never added back.
     */
    liveCharacteristics() {
        const C = this.platform.Characteristic;
        const nameUuids = new Set([C.Name.UUID, C.ConfiguredName.UUID]);
        const services = [
            this.purifier, this.airQuality, this.preFilter, this.max2Filter,
            ...this.presetServices.values(),
            ...(this.lightService ? [this.lightService] : []),
        ];
        return services.flatMap(svc => svc.characteristics.filter(c => !nameUuids.has(c.UUID)));
    }
    /**
     * Mark every value as failed so Apple Home shows No Response. Reads of
     * characteristics with an onGet handler fail through ifOnline; the others
     * keep this error until a real value replaces it.
     */
    setLiveCharacteristicsError() {
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        for (const c of this.liveCharacteristics()) {
            c.updateValue(new HapStatusError(-70402 /* HAPStatus.SERVICE_COMMUNICATION_FAILURE */));
        }
    }
    /**
     * Clear the offline error, restoring each characteristic's last value.
     * pushUpdates skips values Coway didn't return (filter life, PM), and those
     * would otherwise stay failed.
     */
    clearLiveCharacteristicsError() {
        for (const c of this.liveCharacteristics()) {
            if (c.statusCode !== 0)
                c.updateValue(c.value);
        }
    }
    /**
     * Wrap a characteristic set handler so a failed command logs one line and
     * fails the write with HAP's communication-failure status. A plain error
     * escaping a set handler makes HAP log it as an unhandled error with a full
     * stack trace. While the purifier is offline, writes fail before anything
     * changes: an automation or Siri can still send them.
     */
    guardCommand(label, handler) {
        return async (value) => {
            if (!this.online) {
                this.platform.log.debug(`${this.device.name}: ${label} command ignored while the purifier is offline`);
                const { HapStatusError, HAPStatus } = this.platform.api.hap;
                throw new HapStatusError(-70402 /* HAPStatus.SERVICE_COMMUNICATION_FAILURE */);
            }
            try {
                await handler(value);
            }
            catch (err) {
                this.platform.log.warn(`${this.device.name}: ${label} command failed: ${err instanceof Error ? err.message : String(err)}`);
                const { HapStatusError, HAPStatus } = this.platform.api.hap;
                throw new HapStatusError(-70402 /* HAPStatus.SERVICE_COMMUNICATION_FAILURE */);
            }
        };
    }
    /**
     * Set both `Name` (the static, often hidden identifier) and `ConfiguredName`
     * (the user-visible label Apple Home actually displays for sub-services).
     * Without ConfiguredName, every sub-tile in iOS 16+ falls back to the
     * accessory's own name — which is why all five Airmega sub-tiles previously
     * read "Airmega 400S" instead of "Sleep" / "Eco" / "Display Light" / etc.
     *
     * `addOptionalCharacteristic` is needed because HAP-NodeJS's metadata for
     * AirPurifier / AirQualitySensor / FilterMaintenance / Switch doesn't list
     * ConfiguredName as a recognized optional characteristic, so writing it via
     * setCharacteristic alone produces a "Characteristic not in required or
     * optional characteristic section" warning per service. Registering it on
     * the optional list first silences the warning and matches the documented
     * pattern for adding non-canonical characteristics.
     */
    setServiceName(svc, name) {
        const C = this.platform.Characteristic;
        svc.setCharacteristic(C.Name, name);
        svc.addOptionalCharacteristic(C.ConfiguredName);
        svc.setCharacteristic(C.ConfiguredName, name);
    }
    /**
     * Add or remove an optional characteristic on the AirQualitySensor service
     * based on whether the model supports it. Called once during construction
     * so cached accessories that were registered before per-model gating shed
     * stale PM2.5/PM10 characteristics rather than showing a fake 0.
     */
    // `any` because HAP-NodeJS's characteristic constructors are typed as
    // `WithUUID<new () => Characteristic>` unions that don't flow through
    // getCharacteristic/testCharacteristic overloads cleanly.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    applyPmCharacteristic(ctor, supported) {
        if (supported) {
            this.airQuality.getCharacteristic(ctor);
        }
        else if (this.airQuality.testCharacteristic(ctor)) {
            this.airQuality.removeCharacteristic(this.airQuality.getCharacteristic(ctor));
        }
    }
    /**
     * Decide whether the device's current mode should read as "Auto" to the
     * HomeKit user. mode='auto' (register=1) is obviously Auto. mode='eco'
     * (register=6) is a firmware-driven sub-state of Smart Mode on every
     * model except the MightyS, so for those models the user is still
     * conceptually in Auto when the firmware enters Eco on its own. On the
     * MightyS, Eco is an explicit user preset and should read as Manual
     * with the Eco preset switch active — matching how Apple Home surfaces
     * any other user-selected preset.
     */
    isAutoForUser(mode) {
        if (mode === 'auto')
            return true;
        if (mode === 'eco' && !this.presetCaps.eco)
            return true;
        return false;
    }
    fanSpeedToHomeKit(s) {
        // Coway reports speeds above 3 while in special modes (5 = Rapid on the
        // 250S); RotationSpeed is 0-100 over our three steps, so cap at 3 rather
        // than emitting an out-of-range value HAP would warn about every poll.
        const step = Math.min(s, 3);
        return Math.round((step / 3) * 100);
    }
    homeKitToFanSpeed(pct) {
        // iOS snaps the slider to multiples of minStep (100/3), so writes arrive
        // as 33.333... and 66.666..., not integers — and HAP passes the floats
        // through unrounded. Round first, then compare against the rounded
        // detents; bare `<= 33` / `<= 66` mapped every detent one speed high and
        // made speed 1 unreachable from the slider.
        const rounded = Math.round(pct);
        if (rounded <= 33)
            return 1;
        if (rounded <= 67)
            return 2;
        return 3;
    }
}
exports.AirPurifierAccessory = AirPurifierAccessory;
/**
 * Coalesces rapid-fire writes into a single trailing call. Each `schedule(v)`
 * (re)starts a timer; when the timer fires, the most-recent value is passed
 * to `onFire`. We use this for the fan-speed slider where Apple Home emits
 * several onSet callbacks per drag — without it, every intermediate value
 * round-trips to Coway and the user sees flicker as commands settle.
 */
class Debouncer {
    delayMs;
    onFire;
    timer;
    latest;
    constructor(delayMs, onFire) {
        this.delayMs = delayMs;
        this.onFire = onFire;
    }
    schedule(value) {
        this.latest = value;
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            const v = this.latest;
            // Errors must be caught here — the setTimeout callback is detached from
            // any caller and an unhandled rejection would crash Homebridge.
            this.onFire(v).catch(() => undefined);
        }, this.delayMs);
    }
    /**
     * Drop the pending value, if any. Called when a superseding command (power,
     * mode, preset) is sent: a fan-speed write landing after it would knock the
     * device back out of the mode the user just selected.
     */
    cancel() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.latest = undefined;
    }
}
//# sourceMappingURL=airPurifier.js.map