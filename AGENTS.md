# homebridge-valor-fireplace

Homebridge plugin for Valor fireplaces with WiFi controllers (B6R-WME). Exposes fireplaces as HomeKit HeaterCooler accessories.

## Commands

```bash
npm run build          # Compile TypeScript → dist/
npm run lint           # ESLint with zero warnings allowed
npm test               # Build and run Node.js logging regression tests
npm run watch          # Build + link + nodemon for development
```

`prepublishOnly` runs lint + build automatically before `npm publish`.

## Architecture

```
src/
├── index.ts                          # Plugin registration entry point
├── settings.ts                       # Platform name + plugin name constants
├── platform.ts                       # ValorPlatform - discovers/registers accessories from config
├── platformAccessory.ts              # Bridges fireplace ↔ HomeKit characteristics
├── controllers/
│   ├── fireplaceController.ts        # TCP communication with fireplace hardware
│   ├── requestController.ts          # Request queuing, merging, retry logic
│   └── serviceController.ts          # HomeKit service/characteristic setup
└── models/
    ├── fireplaceStatus.ts            # Parses 106-char status packets
    ├── operationMode.ts              # Off, Manual, Temperature, Eco modes
    ├── flameHeight.ts                # 11 discrete flame height steps
    ├── temperatureRange.ts           # Temperature ↔ bit encoding
    ├── auxMode.ts                    # Aux fan (mapped to SwingMode)
    ├── deviceConfig.ts               # Per-fireplace config (name + IP)
    └── request.ts                    # Request interface (mode, temp, aux)
```

## Key Design Details

- **Protocol**: Raw TCP on port 2000, hex-encoded command packets with prefix `0233303330333033303830`
- **Polling**: Status polled every 15s; device marked unreachable after 5min without response
- **Status packets**: 106-character strings parsed by `FireplaceStatus`
- **Request merging**: Multiple rapid changes are merged into one request (10s debounce). Failed requests retry up to 10 times.
- **Retry delay**: `RETRY_DELAY_MS` is 90s, separate from the 10s `DEBOUNCE_MS`. A 10s retry fired before the 40s ignite plus 15s status poll could settle, causing spurious retry storms.
- **Ignition**: 40s async delay after ignite command; 30s for shutdown
- **Temperature**: Always Celsius internally (0-36°C range). In Manual mode, flame height percentage is mapped to the 5-36 range for the slider.
- **HomeKit mapping**: HeaterCooler service (heat only), ContactSensor for reachability, SwingMode for aux fan, LockPhysicalControls for parental lock (60s activation delay)
- **Tests**: Node.js regression tests in `test/logging.test.cjs`, including fake-clock warning and safety logging checks. `npm test` builds and runs them; CI runs lint and tests on Node 20 and 22.

## Configuration

Platform name: `ValorFireplace`. Each fireplace needs a **static IP address**.

```json
{
  "platform": "ValorFireplace",
  "fireplaces": [
    { "name": "Living Room", "ip": "192.168.1.100" }
  ],
  "debug": false,
  "temperatureUnit": "C"
}
```

## Code Style

- TypeScript with `strict: true`, `noImplicitAny: false`
- Single quotes, 2-space indent, 140 char max line length
- ESLint flat config in `eslint.config.mjs`

## Clawpatch

Clawpatch: state in `.clawpatch/` (gitignored, never commit); curated features in `tools/clawpatch/features/`. Workflow: the shipyard-clawpatch skill.

<!-- BEGIN CLAUDE MEMORY IMPORT: -Users-omarshahine-GitHub-homebridge-valor-fireplace -->
## Imported Claude Project Memory

Durable memory promoted from `~/.claude/projects/-Users-omarshahine-GitHub-homebridge-valor-fireplace/memory` during the AGENTS.md migration. Keep this section current when project-specific operating knowledge changes.

### memory/MEMORY.md

# Homebridge Valor Fireplace - Project Memory

## npm Publishing
- **CI auto-publishes on tag push**: `.github/workflows/publish-npm.yml` triggers on `v*` tags via NPM trusted publishing (OIDC). Just `git push origin main --tags` — no local `npm publish` needed.
- `npm version patch` auto-creates commit + tag — amend the commit if you need to include additional changes before publishing
- For local `npm publish` (rarely needed now): npm account uses **passkey auth**, must run in interactive terminal — not from Claude Code's sandbox
- Always check `npm notice Tarball Contents` to verify no dev files leak into the package
- Create GitHub release with `gh release create v<version>` for visibility

## .npmignore
- Must exclude `.claude/`, `.cursor/`, and `AGENTS.md` (case-sensitive)
- Fixed in v2.0.3 — was previously leaking `.claude/settings.local.json` and `.cursor/BUGBOT.md`

<!-- END CLAUDE MEMORY IMPORT: -Users-omarshahine-GitHub-homebridge-valor-fireplace -->
