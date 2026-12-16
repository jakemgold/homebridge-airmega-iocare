<p align="center">
  <img src="icon.png" alt="homebridge-airmega-iocare" width="120">
</p>

<h1 align="center">homebridge-airmega-iocare</h1>

<p align="center">
  A <a href="https://homebridge.io">Homebridge</a> plugin that exposes Coway Airmega air purifiers in Apple HomeKit, using the current IoCare+ cloud API.
</p>

<p align="center">
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins">
    <img alt="verified-by-homebridge" src="https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat">
  </a>
  <a href="https://www.npmjs.com/package/homebridge-airmega-iocare">
    <img alt="npm" src="https://img.shields.io/npm/v/homebridge-airmega-iocare.svg?color=blue">
  </a>
  <a href="LICENSE">
    <img alt="License" src="https://img.shields.io/badge/license-MIT-blue.svg">
  </a>
  <a href="https://nodejs.org">
    <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D18.20.4-green.svg">
  </a>
  <img alt="Homebridge" src="https://img.shields.io/badge/homebridge-%5E1.8%20%7C%7C%20%5E2.0--beta-blueviolet.svg">
</p>

---

## What this gives you in Apple Home

Each registered purifier appears as a single tile with these controls:

- **Power** on/off
- **Fan speed**, three steps (1 / 2 / 3) on the rotation slider
- **Auto / Manual** mode picker — Apple Home renders this as **Off / Manual / Auto**, where Off powers the unit down
- **Preset switches** as sub-tiles. Which presets appear depends on the model ([see below](#controls-by-model)). Turning a preset on activates it; turning it off returns the unit to **Auto**
- **Display Light** on/off (the LED panel on the front of the unit)
- **Air quality** sub-tile reporting the purifier's own 1–4 grade, the same one that drives its indicator light, plus particulate density on some models ([varies by model](#controls-by-model))
- **Filter alerts** for both the Pre-filter and the Max2 (HEPA) filter
- **No Response** while the purifier is offline (unplugged or off Wi-Fi), instead of stale values

State refreshes on a configurable polling interval (default 60s). HomeKit reflects out-of-band changes made via the unit itself or the IoCare+ app.

<p align="center">
  <img src="https://raw.githubusercontent.com/jakemgold/homebridge-airmega-iocare/main/docs/screenshots/home-purifier-tile.png" width="280" alt="Airmega purifier tile and Manual picker in Apple Home">
  &nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/jakemgold/homebridge-airmega-iocare/main/docs/screenshots/home-preset-tiles.png" width="280" alt="Display Light and Eco preset sub-tiles in Apple Home">
</p>
<p align="center">
  <em>Long-pressing the Airmega tile in Apple Home: the purifier itself with Auto/Manual picker, plus sub-tiles for the Display Light and the active Eco preset.</em>
</p>

## Supported models

The plugin targets the entire IoCare+ family — Coway uses the same API surface across these models, so most should work, but only the **400S has been verified live**.

| Model    | Status                            |
|----------|-----------------------------------|
| 400S     | ✅ Verified                        |
| 300S     | ⚙️ Untested, expected to work       |
| 250S     | ⚙️ Untested, expected to work       |
| MightyS  | ⚙️ Untested, expected to work       |
| IconS    | ⚙️ Untested, expected to work       |

If you have one of the untested models, please open an issue with the result.

### Controls by model

Coway exposes different presets and sensors per model, so the plugin only registers the controls each model actually supports. (Registering a switch that does nothing is worse than not showing it.)

| Model   | Preset switch(es) | Particulate density |
|---------|-------------------|---------------------|
| 400S    | Sleep             | None (grade only)   |
| 300S    | Sleep             | None (grade only)   |
| MightyS | Eco               | None (grade only)   |
| 250S    | Sleep, Smart      | PM2.5 + PM10        |
| IconS   | Sleep             | PM2.5               |

On the 400S, 300S, and MightyS, the particulate sensor reports relative values, not µg/m³, as Coway confirmed. So on those models the plugin shows only the air quality grade, as the IoCare+ app does.

On the 400S and 300S, "Smart" and "Eco" are **not** switches — they're firmware-driven sub-states the unit enters automatically while in **Auto**, so there's nothing for the user to toggle. The plugin reports them as Auto, matching the unit and the IoCare+ app. Only the 400S row is verified live; the others follow Coway's per-model documentation and the upstream `cowayaio` / home-assistant-iocare references.

## Requirements

> **Your purifier must be registered in the IoCare+ app — not the older IoCare app.**

Coway runs two separate apps that share the same login but **not** the same devices:

- **IoCare** — the older app.
- **IoCare+** — the newer app, and the only one this plugin's cloud API can read.

Devices registered in the old IoCare app do **not** carry over to IoCare+ automatically, even on the same account — they have to be re-registered in IoCare+. If your purifier isn't in IoCare+, the plugin logs in fine but discovers **0 purifiers** (see [Troubleshooting](#plugin-loads-but-no-purifiers-are-discovered)).

IoCare+ is also **region-gated**: as of this writing Coway lists it for the US, South Korea, and partially the UK — not Canada, the Netherlands, and various other regions. If IoCare+ isn't in your App Store, there's a workaround in [Troubleshooting](#plugin-loads-but-no-purifiers-are-discovered).

## Installation

> **Status: stable.** Verified live on an Airmega 400S. The other IoCare+ models share the same API and should work but aren't individually tested, so model confirmations and bug reports are welcome. See [Reporting issues](#reporting-issues) below.

### Recommended: Homebridge UI

1. Open the Homebridge UI and go to **Plugins**.
2. Search for **`homebridge-airmega-iocare`** and click **Install**.
3. When the install finishes, click **Settings** on the plugin tile, then click **Link Coway account**.
4. Scan the QR code with your phone, or open the link. Check that Coway's page shows the same code, sign in to your Coway account there, and approve.
5. Restart Homebridge.

You can sign in with your IoCare+ username and password instead. Open **Password sign-in** in the same settings form and enter them there. See [Signing in](#signing-in) for the difference.

### Via npm

```sh
npm install -g homebridge-airmega-iocare
```

Or pin to the beta tag explicitly:

```sh
npm install -g homebridge-airmega-iocare@beta
```

### Alternative: install from GitHub (latest unreleased commits)

For pre-release fixes that haven't yet been published to npm, install via the Homebridge UI's **Terminal**:

```sh
sudo env "PATH=/opt/homebridge/bin:$PATH" npm install --prefix /var/lib/homebridge git+https://github.com/jakemgold/homebridge-airmega-iocare.git
```

The `sudo env "PATH=..."` prefix is required on the official Homebridge Raspberry Pi image because `sudo` doesn't inherit Node's path otherwise.

To pin a branch:

```sh
sudo env "PATH=/opt/homebridge/bin:$PATH" npm install --prefix /var/lib/homebridge git+https://github.com/jakemgold/homebridge-airmega-iocare.git#dev
```

## Signing in

The plugin signs in to Coway in one of two ways:

- **Linked Coway account (recommended).** You approve the plugin once on Coway's own sign-in page, and the plugin never sees your password. This is the sign-in Coway built for integrations.
- **Username and password.** The plugin signs in with your IoCare+ login, the way earlier versions did. It still works, but Coway plans to retire password sign-in for integrations.

If both are set up, the plugin uses the linked account. The log line `Logged in to Coway IoCare+ with your linked Coway account.` confirms it.

### Switching from a password

Existing setups keep working after the update, with no changes. To switch:

1. Open the plugin's **Settings** and click **Link Coway account**.
2. Approve the code on Coway's page.
3. Restart Homebridge, and check the log for the line above.
4. If you like, delete your username and password from the **Password sign-in** section of the settings. The plugin no longer uses them.

Apple Home keeps the same accessories, so your rooms, scenes, and automations stay as they are.

### How long a link lasts

- A link lasts up to a year. After that, the log asks you to link again.
- If Homebridge stays off for more than about 30 days, the link expires early, and you need to link again.
- Coway allows five linked sign-ins per Coway account for this plugin. Linking a sixth Homebridge signs out the oldest one.
- To unlink, click **Unlink Coway account** in the settings and restart Homebridge. The plugin asks Coway to end the sign-in and deletes its stored tokens.

The plugin stores the link's tokens in Homebridge's storage folder, in `homebridge-airmega-iocare/coway-session.json`. Only the user that Homebridge runs as can read the file.

### Without the Homebridge UI

If you edit `config.json` by hand and leave out the username and password, the plugin prints a link and a code in the Homebridge log at startup. Open the link on your phone, check that Coway shows the same code, and approve it. If the code expires first, restart Homebridge for a new one.

## Configuration

The Homebridge UI Settings form drives this for you, but the underlying `config.json` block looks like:

```json
{
  "platforms": [
    {
      "platform": "AirmegaPlatform",
      "name": "Airmega",
      "username": "your-iocare-login",
      "password": "your-iocare-password",
      "skipPasswordChange": true,
      "pollingInterval": 60,
      "exposeLight": true
    }
  ]
}
```

| Key                  | Default | Description |
|----------------------|---------|-------------|
| `username`           | —       | IoCare+ login (email or phone number). Needed only for password sign-in. |
| `password`           | —       | IoCare+ password. Needed only for password sign-in. |
| `skipPasswordChange` | `true`  | Password sign-in only. Coway asks for a new password every 60 days. With this on, the plugin defers the request and continues working. With it off, login fails until you change the password in the IoCare+ app and update it here. |
| `pollingInterval`    | `60`    | Seconds between state polls. Minimum 60, because Coway allows at most one read per purifier per minute. |
| `exposeLight`        | `true`  | Whether to expose the front-panel LED as a HomeKit switch. |

## Strongly recommended: enable child-bridge mode

Once the plugin is installed, go to **Bridge Settings** on the plugin tile and toggle **Child Bridge** on. This runs the plugin in its own process, so a Coway API outage or a plugin crash can't take down the rest of HomeKit. Without it, an Airmega plugin failure restart-loops the entire Homebridge instance — every accessory tied to it goes "no response" until the loop resolves.

## Known limitations

- **Filter percentages aren't visible in Apple's stock Home app.** HomeKit defines filter-life and filter-change indicators, but the Home app's UI only renders a yellow "needs attention" badge when life drops below the threshold (we set 10%) — it doesn't show numeric percentages anywhere. For visible filter % you can use a third-party HomeKit client like [Eve](https://www.evehome.com/en/eve-app) or Controller for HomeKit, or check the IoCare+ app. Both filters are exposed and both will trigger the "Replace Filter" prompt when due.
- **Polling, not push.** Coway's API has no push mechanism, so changes you make via the unit itself or the IoCare+ app will take up to one polling cycle to reflect in HomeKit. The default and minimum is 60 seconds, because Coway asks integrations not to read a purifier more than once a minute.
- **No timer support.** The IoCare+ app's "off timer" feature isn't exposed in v1. HomeKit has no clean primitive for arbitrary-duration timers, and we recommend using HomeKit Automations instead.
- **Display Light requires the unit to be powered on.** Per Coway's behavior, sending a light command while the purifier is off is a no-op. The plugin guards against it.
- **Korean error strings.** Coway's API uses Korean error messages internally even on US-region accounts. The plugin translates the relevant ones (rate-limit, password expiration); other errors are surfaced verbatim and may look surprising.

## Troubleshooting

### Plugin loads but no purifiers are discovered

If the logs show `Coway: discovered 0 purifier(s).` even though your purifier works fine in the phone app, it's almost certainly registered in the **legacy IoCare app rather than IoCare+** (see [Requirements](#requirements)). This plugin can only see devices registered in IoCare+.

To fix it, register the purifier in IoCare+:

1. Get the IoCare+ app. If it isn't in your country's App Store, either temporarily switch your App Store region to the US, or sideload the Android app ([APK](https://apkpure.com/coway-iocare/com.coway.iocare2)).
2. Log in with your **existing** Coway credentials.
3. Add/register your purifier in IoCare+.
4. Restart Homebridge — the plugin should now discover it.

You can keep using the old IoCare app for day-to-day control; the plugin only needs the device to exist in IoCare+. Registering in an officially-unsupported region isn't guaranteed to work, but it has worked for many users in the same situation.

With debug logging enabled, the plugin prints the raw per-place device list it receives from Coway, which confirms whether Coway is returning your device at all.

### "No plugin was found for the platform 'AirmegaPlatform'"

Homebridge can't find the plugin in the directory it scans (`/var/lib/homebridge/node_modules` on the official Pi image). Confirm the install with:

```sh
ls /var/lib/homebridge/node_modules/homebridge-airmega-iocare/package.json
```

If that file doesn't exist, the install went to the wrong location. Re-run the install with `--prefix /var/lib/homebridge` as shown above.

### Login failures

If the log says **Coway sign-in has expired**, open the plugin settings, click **Link Coway account** again, and restart Homebridge.

With password sign-in, the most common cause is a changed password. The plugin logs in with the password saved in its settings, so if you change your password in the IoCare+ app (for example, after Coway's 60-day reminder), update it in the plugin settings too and restart Homebridge.

While the 60-day reminder is active, the plugin warns about it on every restart and keeps working, as long as **Skip 60-day password change prompt** is on (the default).

If the log says Coway **rate-limited** the account, the plugin pauses status updates for an hour on its own. If logins keep failing after that, wait at least 24 hours and try again. If you still can't log in via the official IoCare+ app either, contact Coway support.

### Plugin works but Apple Home is stale

Apple Home aggressively caches accessory metadata per pairing. If sub-tiles show wrong labels or services don't update after a plugin upgrade, long-press the Airmega tile → Accessory Settings → bottom of page → **Remove Accessory**, then restart Homebridge to let it auto-rediscover.

## Credits

This plugin would not exist without the prior work of:

- [**RobertD502/cowayaio**](https://github.com/RobertD502/cowayaio) — the standalone Python client for the IoCare+ API. Source of truth for endpoints, auth flow, and command codes.
- [**RobertD502/home-assistant-iocare**](https://github.com/RobertD502/home-assistant-iocare) — the Home Assistant integration that consumes `cowayaio`. Useful reference for how raw API state maps to user-facing concepts.
- [**OrigamiDream/homebridge-coway**](https://github.com/OrigamiDream/homebridge-coway) — an earlier TypeScript Homebridge plugin for a different Coway model. The OAuth/keycloak login flow scaffolding was informed by this implementation.

If this plugin is useful to you, please consider starring those projects too.

## Reporting issues

Open an issue at [github.com/jakemgold/homebridge-airmega-iocare/issues](https://github.com/jakemgold/homebridge-airmega-iocare/issues). When reporting a problem, please include:

1. The exact model and firmware of your purifier (visible in the IoCare+ app).
2. The plugin version. Apple Home shows it as the purifier's Firmware in the accessory details.
3. A snippet of the Homebridge logs showing the issue.
4. Whether the IoCare+ app itself works at the time the plugin doesn't.

## Disclaimer

This plugin is not affiliated with, endorsed by, or supported by Coway. "Coway" and "Airmega" are trademarks of their respective owners; they're used here to describe compatibility only. The IoCare+ API is undocumented and may change at any time without notice.

## License

[MIT](LICENSE) © Jake Goldman
