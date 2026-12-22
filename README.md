<p align="center">
  <img src="docs/assets/readme-hero.png" alt="OpenGym" width="100%">
</p>

# OpenGym

Self-hosted gym automation for a single gym or a chain of gyms under one business.

- **Member self-registration** — e-mail + password with OTP verification and explicit data-processing / privacy consent
- **Subscriptions** — sequential membership periods per gym, freezes, cancellations, renewal reminders
- **QR turnstile entry** — a static QR on each turnstile, scanned by the member's phone; the API checks subscription, geofence, anti-passback and account sharing, then opens the gate over WebSocket
- **Payments** — priced package catalog, partial payments and balances, daily cash report and debtors list (recording only; no online payments)
- **Staff and roles** — `owner`, `admin`, `staff`, `member`, with admin/staff scoped to their gyms
- **Admin panel** — members, entries, live occupancy, devices, reports, CSV export, audit log
- **Member app** — subscription status, entry history, gate scan, body metrics and calorie calculator (TR/EN)

Online payment collection, multi-tenant hosting of unrelated businesses and class booking/training/diet features are out of scope; payments taken at the gym are recorded, not collected online. See [`PRD.md`](PRD.md) (Turkish) for requirements and [`ROADMAP.md`](ROADMAP.md) (Turkish) for progress.

## Stack

pnpm + Turborepo monorepo, Node >= 22.

| Package           | Path              | What it is                                                      |
| ----------------- | ----------------- | --------------------------------------------------------------- |
| `@opengym/api`    | `apps/api`        | Express 5 REST API + BetterAuth, MongoDB (native driver), Redis |
| `@opengym/web`    | `apps/web`        | Admin/staff panel — React 19 + Vite + react-router SPA          |
| `@opengym/mobile` | `apps/mobile`     | Member app — Expo SDK 57 / React Native                         |
| `@opengym/shared` | `packages/shared` | Shared TypeScript types                                         |

Turnstile device agents (Node simulator, Raspberry Pi, ESP32) live in [`agents/`](agents/README.md), outside the workspace.

## Getting started

Prerequisites: Node 22+, pnpm 11, Docker.

```bash
pnpm install
cp .env.example .env            # set BETTER_AUTH_SECRET: openssl rand -base64 32
docker compose up -d            # Mongo on 127.0.0.1:27018, Redis on 127.0.0.1:6380
pnpm dev                        # API on 127.0.0.1:3000, web panel on :5173
```

On first boot in loopback-only development the API defaults to the chain owner `admin@opengym.local` with password `admin1234` and forces a password change at first sign-in. With SMTP unset, OTP e-mails are printed to the API console.

Member app:

```bash
pnpm mobile                     # Expo dev server
pnpm mobile:android             # open on an Android device/emulator
```

For a physical phone on a trusted LAN, set `DEV_ALLOW_LAN=true` and a unique `BETTER_AUTH_SECRET` (at least 32 characters) in the development environment. Set a unique `INITIAL_ADMIN_PASSWORD` of at least 12 characters if the owner credential has not been created. If the existing owner still uses the built-in password, start on loopback and change it before enabling LAN mode. Set `HOST` to the machine's LAN address to bind only there, or leave it blank to bind to all IPv4 interfaces. Point `EXPO_PUBLIC_API_URL` to `http://<LAN-IP>:3000` for the phone. If `HOST` binds only to the LAN address, set the web panel's `VITE_API_PROXY` to that URL as well.

Turnstile simulator (no hardware needed):

```bash
pnpm sim:setup                  # create simulated devices
pnpm sim                        # connect them to the device gateway
```

Demo data (only for a database whose name ends in `-demo`; it is wiped first):

```bash
MONGODB_URI=mongodb://127.0.0.1:27018/opengym-ui-demo REDIS_URL=redis://127.0.0.1:6380/7 SMTP_HOST= \
  pnpm --filter @opengym/api seed:demo
```

In development, Swagger UI is served at <http://127.0.0.1:3000/api/docs> by default (never in production).

## Commands

```bash
pnpm dev            # api + web in watch mode
pnpm build          # build all packages
pnpm lint           # eslint
pnpm typecheck      # tsc
pnpm test           # Node built-in test runner
pnpm format         # prettier --write
pnpm format:check   # what CI checks
```

Integration tests run only when `TEST_MONGODB_URI` (no database path, e.g. `mongodb://127.0.0.1:27018`) and `TEST_REDIS_URL` are set.

After changing types in `packages/shared`, rebuild it so the apps see the change:

```bash
pnpm --filter @opengym/shared build
```

## Production

The production stack (`docker-compose.prod.yml`) runs Caddy, the API, the web panel, MongoDB and Redis:

```bash
cp .env.production.example .env
docker compose -f docker-compose.prod.yml up -d --build
```

`INITIAL_ADMIN_PASSWORD` is required when production creates the initial owner credential. An existing owner with the built-in development password blocks startup until the password is changed on a trusted loopback deployment. If the reserved bootstrap address belongs to an incompatible account (including a legacy admin) and there is no owner, restore a verified owner or resolve the conflict in an isolated maintenance window before restarting. Keep the development and production env files separate.

- Backups: [`docs/deployment/backup.md`](docs/deployment/backup.md)
- Legal documents (operator-supplied URLs): [`docs/legal/README.md`](docs/legal/README.md)
- Profile photo storage (Cloudflare R2): [`docs/profile-photos-r2.md`](docs/profile-photos-r2.md)

## Documentation

| Document                                                         | Topic                                        |
| ---------------------------------------------------------------- | -------------------------------------------- |
| [`AGENTS.md`](AGENTS.md)                                         | Architecture, conventions, contributor guide |
| [`docs/api-surface.md`](docs/api-surface.md)                     | API endpoints                                |
| [`docs/multi-gym.md`](docs/multi-gym.md)                         | Multi-gym / chain model                      |
| [`docs/member-controls.md`](docs/member-controls.md)             | Ban, freeze, deletion on behalf              |
| [`docs/reports-and-reminders.md`](docs/reports-and-reminders.md) | Reports and renewal reminders                |
| [`docs/payments.md`](docs/payments.md)                           | Package catalog and payment records          |
| [`docs/openapi.md`](docs/openapi.md)                             | OpenAPI document and Swagger UI              |
| [`agents/README.md`](agents/README.md)                           | Turnstile device protocol and agents         |

## Contributing

CI runs format → lint → typecheck → test → build on Node 22; run the same locally before opening a PR. All code, comments and technical docs are written in English; Turkish UI copy lives only in each client's `tr` translation map. See [`AGENTS.md`](AGENTS.md) for the full conventions.

## License

OpenGym is free software, licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). You may install, run, modify and redistribute it yourself. If you run a modified version as a network service, the AGPL requires you to offer its users the corresponding source code.
