# LadyGo Web parity implementation

## Goal
Deliver a production web/PWA client with functional parity to the current LadyGo mobile app. This is not a visual mockup. The web client must use the existing Supabase project, authenticated user identity, database policies, RPCs and Edge Functions. Do not fork business rules or calculate authoritative fares in the browser.

## Baseline inspected
- Native entry: `App.js` -> `src/LadyGoApp.js` (about 5,041 lines).
- Shared backend client: `src/supabase.js`.
- Current native app includes passenger ride creation and active-trip flows, driver online/order lifecycle, admin operations, history, driver applications, support, chat, saved places, ratings, notifications and pricing-service calls.
- Current native UI imports React Native and native-only Expo modules, including `expo-yandex-mapkit`, `expo-location`, `expo-notifications`, `expo-image-picker`, `expo-task-manager`, and `expo-audio`. It cannot be treated as a web build merely by enabling Expo Web.
- Existing native map integration must be replaced on web by the official Yandex Maps JavaScript API; do not introduce MapLibre, OSM, Google Maps or a second map provider.

## Required web architecture
- Separate web entry and components, preserving the existing Android app and package identity.
- React + TypeScript + Vite (or a compatible Expo web setup only if verified not to pull native-only modules into the web bundle).
- Existing Supabase project and public/publishable client key only. Never expose service-role credentials.
- Browser session persistence, secure auth flows, existing RPC and Edge Function calls.
- Official Yandex Maps JavaScript API for map, geocoding/suggestions and route display, subject to the project's approved Yandex services and keys.
- Browser Geolocation for foreground location; document and implement the platform limits for background tracking.
- PWA manifest, installability, responsive layouts, safe-area support, and graceful offline/retry states.
- Web Push only after explicit permission and supported browser checks. Do not claim parity with native push/background execution where browser platform restrictions prevent it.

## Feature parity checklist

### Shared foundation
- [ ] Authentication, sign-up/sign-in, phone login flow, session restore, sign-out, legal acceptance and profile loading.
- [ ] Role-aware routing and server-enforced access for passenger, driver, admin and super-admin.
- [ ] Consistent LadyGo green/beige design system and responsive layouts for phone, tablet and desktop.
- [ ] Loading, empty, retry, permission-denied and network-error states; no fake success states.

### Passenger
- [ ] Map, current location, address suggestions/search, pickup and destination selection.
- [ ] Saved places, route preview, server fare quote and tariff selection: Женский, Детский, Доставка.
- [ ] Create/cancel order, active trip screen, driver live location, ETA and live price as authorized by backend.
- [ ] Preorders if supported by current backend, trip chat, support, ratings, notifications and history.
- [ ] Disable new order creation while an active trip exists.

### Driver
- [ ] Driver application/profile and document/photo upload.
- [ ] Online/offline state and foreground location heartbeat with clear permission handling.
- [ ] Live offers and 25-second accept window, accept/decline, assigned orders and preorders.
- [ ] Navigator handoff, arrived, waiting, start and finish trip actions.
- [ ] Driver earnings, history, passenger contact/chat and sound/vibration alternatives where browser permits.
- [ ] Never expose passenger fare before completion if backend policy currently prohibits it.

### Admin
- [ ] Orders and live drivers.
- [ ] Driver applications, document/photo review, approve/reject.
- [ ] Freeze/unfreeze/remove drivers and manage users/admins with server RPCs.
- [ ] Tariffs/cities/configuration, earnings and support ticket workflow.
- [ ] Passenger contact details only through authorized backend RPCs.

## Security and correctness rules
- Preserve RLS and server-side authorization. Never rely on hidden UI controls as authorization.
- Reuse the current pricing-service for quote/route/waiting logic; do not duplicate pricing formulae in the browser.
- Use only existing, reviewed RPCs for mutations. Mutations must not be automatically retried.
- Validate uploads, ownership, file types and size; never expose private documents publicly.
- Handle realtime reconnects and stale data without inventing order status or driver location.
- Do not use mock orders, hard-coded fares, fake drivers, or local-only state as production behavior.

## Acceptance and release gates
1. Build/type/lint checks pass in CI.
2. Auth and role access verified with separate passenger, driver, admin and unauthorized accounts.
3. Full passenger-to-driver order lifecycle verified against the real backend, including competing driver acceptance and cancellation.
4. Pricing and fare visibility verified against server responses and RLS.
5. Map, geocoding, routes and location permissions tested on supported browsers and on Russian networks without VPN.
6. Driver browser background behavior documented and tested; where the browser cannot provide native-equivalent background tracking, state this limitation clearly and retain native app as the reliable driver option.
7. Push, uploads, support, chat, ratings, history and admin operations verified end-to-end.
8. Mobile Safari, iOS home-screen PWA, Android Chrome and desktop browser tested.
9. Production deployment and HTTPS verified at https://ladygo-kav.ru before announcing availability.

## Important
A web build compiling is not proof of feature parity. The release must not be called complete until the end-to-end acceptance gates above have passed on real devices and accounts. Keep the existing Android production path unchanged while web parity is developed on this branch.
