# homebridge-valor-fireplace

[![npm](https://img.shields.io/npm/v/homebridge-valor-fireplace.svg)](https://www.npmjs.com/package/homebridge-valor-fireplace)
[![npm](https://img.shields.io/npm/dt/homebridge-valor-fireplace.svg)](https://www.npmjs.com/package/homebridge-valor-fireplace)

[Homebridge](https://github.com/homebridge/homebridge) plugin for controlling Valor fireplaces with WiFi controllers through Apple HomeKit.

<p align="center">
  <img src="https://raw.githubusercontent.com/omarshahine/homebridge-valor-fireplace/master/images/homekit-screenshot.png" alt="HomeKit Screenshot" width="300">
</p>

## Features

Control your Valor fireplace using Siri and schedule automations with HomeKit scenes. The plugin exposes a Heater accessory with the following features:

| Feature | Description |
|---------|-------------|
| Lock Controls | Lock access to fireplace controls (turn off is always available for safety) |
| Temperature Mode | Set to HEAT in HomeKit for temperature-controlled operation |
| Manual Mode | Direct flame control |
| Eco Mode | Set to COOL in HomeKit for eco mode |
| Auxiliary | Toggle auxiliary features using the Oscillate switch |

## Installation

### Via Homebridge UI (Recommended)

Search for "valor-fireplace" in the Homebridge UI plugin search and install.

### Via Command Line

```bash
npm install -g homebridge-valor-fireplace
```

## Configuration

### Via Homebridge UI

Configure the plugin through the Homebridge UI settings panel.

### Manual Configuration

Add the following to your Homebridge `config.json`:

```json
{
  "platforms": [
    {
      "platform": "ValorFireplace",
      "fireplaces": [
        {
          "name": "Living Room Fireplace",
          "ip": "192.168.1.100"
        }
      ]
    }
  ]
}
```

### Configuration Options

| Key | Required | Description |
|-----|----------|-------------|
| `platform` | Yes | Must be `"ValorFireplace"` |
| `debug` | No | Log every active status poll at info without Homebridge debug mode (default: false). Idle polls use Homebridge debug. Meaningful state changes are always logged |
| `temperatureUnit` | No | Temperature unit for logs: `"C"` for Celsius, `"F"` for Fahrenheit (default: `"C"`) |
| `fireplaces` | Yes | Array of fireplace configurations |
| `name` | Yes | Display name for the fireplace (also used as serial number) |
| `ip` | Yes | Static IP address of the fireplace WiFi controller |

## Requirements

- **Tested with:** Valor Linear L1 fireplace
- **WiFi Hardware:** [GV60 WiFi Module](https://www.valorfireplaces.com/media/Remote/GV60WIFI-Upgrade-Instructions.pdf) installed in your fireplace
- **Valor10 Remote App:** Your fireplace must be compatible with the [Valor10 Remote App](https://www.valorfireplaces.com/features/valor10-remote-app.php) - see link for list of compatible fireplaces
- Static IP address assigned to the fireplace controller
- Homebridge 1.3.5 or later
- Node.js 14.18.1 or later

## Credits

This plugin is based on [homebridge-mertik-fireplace](https://github.com/tritter/homebridge-mertik-fireplace) by [@tritter](https://github.com/tritter).

## Legal

*Valor* is a registered trademark of Valor Fireplaces.

This project is not affiliated with, authorized, maintained, sponsored, or endorsed by Valor Fireplaces or any of its affiliates or subsidiaries.

## License

MIT

## Development

Runtime support remains as declared in `engines.node`. Development tools require
Node 20.19+, 22.13+, or 24+ because ESLint 10 requires these newer patch versions.
Use Node 24 (`nvm use`) for development and publishing. CI tests the Node 20.19.0
and 22.13.0 development minimums and Node 24. Publishing uses Node 24 with npm
11.5.1 or newer for trusted publishing.

`npm pack` rebuilds `dist` through `prepack`. `npm publish` also runs lint before
packing. No manually generated `dist` directory is needed.


### Ignition history safety

The plugin blocks ignition and auxiliary commands when saved ignition history is unreadable, damaged, contradictory, missing after previously being created, or records a hard lockout. Fresh receiver status cannot clear these history faults. Explicit Off remains available, including when an Off request also contains an auxiliary change (the auxiliary change stays blocked).

Each receiver's history has a companion `.required` marker in Homebridge storage. Keep both files when moving or restoring storage. The marker prevents a missing history file from silently resetting the safety guard. Resolve file access errors or restore a verified history backup before retrying. Hardware lockouts still require physical recovery.

On upgrade, valid legacy history is migrated only after the receiver-specific file is confirmed absent. Migration cannot overwrite a receiver-specific file, and later checks always begin with the receiver-specific history.
