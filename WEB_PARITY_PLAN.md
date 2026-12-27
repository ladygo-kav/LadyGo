# LadyGo Web client — passenger and admin only

## Scope and role policy
The website reuses the actual LadyGo React Native UI and application logic through React Native Web. It contains two user-facing workspaces only:
- Passenger account and ordering workspace.
- Admin workspace.

Drivers continue to use the native Android application. The website does not display driver sign-in, driver onboarding, driver order feed, shift controls, accept/decline buttons, driver trip controls, driver GPS heartbeat, driver vehicle editor, or driver earnings workspace. Driver-role authentication is rejected at the web profile gate. Admins may still manage driver accounts, driver applications, driver photos/documents and operational records from the admin panel.

## Shared backend and rules
- Keep the existing Supabase project, authenticated identities, RLS, RPCs, Edge Functions, tariff calculation and order state transitions.
- Never put a service-role key in the browser or APK.
- Never recalculate authoritative price in the web client. Quote and create-order use the existing server pricing service.
- Admin mutations and access to private documents/contacts remain protected by server-side policies and RPCs. Hiding controls is not security enforcement.

## Browser-specific adapters
- The native app uses the existing Expo Yandex MapKit plugin through `src/YandexMapkit.native.js`.
- The browser map uses the official Yandex Maps JavaScript API 2.1 through `src/YandexMapkit.web.js`: map, suggestions, geocoding, reverse geocoding and route geometry.
- A separate browser-restricted key is required as `EXPO_PUBLIC_YANDEX_MAPS_JS_API_KEY`; restrict allowed referrers to the production hostname(s). Do not assume the native MapKit key can be reused.
- Passenger foreground location uses the browser Geolocation API. Background location tracking remains a native driver-app capability and is intentionally not exposed on the website.
- Browser notification permission plus Supabase Realtime is used while the website is open. Native Expo push-token registration is not run in the browser.
- PWA manifest and service worker provide installation and an app-shell navigation fallback. Authenticated API requests are never cached.

## Passenger UI retained
Login/sign-up, password recovery, profile, map, current location, address suggestions and geocoding, pickup and destination, saved places, server-generated quotes, existing tariffs, payment selection, multi-stop route, order creation/cancellation, active-trip screen, driver location and ETA, waiting charge visibility, trip chat, support, history, ratings, notifications and settings.

## Admin UI retained
Admin dashboard, driver application list and review, driver profile/document/photo review, driver management actions, orders and history, operational totals, support tickets and replies, and super-admin management of admin access.

## Explicitly out of scope on the website
Driver login, driver registration/application, driver shift, order acceptance/decline, navigator controls, driver status buttons, driver GPS streaming, driver earnings and driver self-service vehicle/photo editor.

## Verification still required before production
1. Expo browser bundle completes in CI and loads without unresolved native-only modules.
2. Real passenger login, signup and password recovery work in Chrome, Safari and Android Chrome.
3. Real passenger quote/order/cancel/active trip/history/chat/support/rating flows work against production Supabase.
4. Real admin account can use every admin section and private document/contact views.
5. The restricted Yandex Maps JavaScript key is present and the map/search/route are verified on the live hostname.
6. Website, Supabase gateway and Yandex map services are tested from Russian networks without VPN.
7. iPhone Safari, iOS home-screen PWA, Android Chrome and desktop layouts are checked.
8. The production domain and HTTPS are checked after GitHub Pages deployment is explicitly configured.

A successful static build is not proof of end-to-end production readiness. Do not mark the website fully operational until real-account testing passes.
