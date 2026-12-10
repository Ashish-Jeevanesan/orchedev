# Mobile approvals (Android, over Tailscale): design, change list, test plan, and lessons learned

- **Status:** design only (2026-12-10). Nothing in this document has been built.
- **Owner:** Ashish Jeevanesan.
- **Applies to:** OrcheDev 0.9.1 and later. It works with either the Node server or the Rust server (see `RUST-MIGRATION-design.md`).

## Decisions already made (by Ashish)

1. **Connection: Tailscale only.** The phone reaches the laptop over the user's own tailnet. **No cloud relay** of any kind, because a relay would break OrcheDev's local-first and privacy promise.
2. **Platform:** an **Android app** first. iOS later, as a separate decision.
3. **Login:** a **passkey** on the phone, with biometric or screen-lock verification.
4. **Sessions expire 24 hours after login.** After that the user must sign in with the passkey again.
5. **Scope:** **approve and reject** from the phone. Read-only status supports that; nothing else.

The document has three parts:

- **Part A:** what is built and changed.
- **Part B:** how it's tested and accepted.
- **Part C:** the mistakes from this project that apply here, and the practices to keep. The full list is in `RUST-MIGRATION-design.md`, Part C.

---

## 0. Feasibility and what it costs

| Question | Answer |
|---|---|
| Can it work without a relay? | **Yes.** Tailscale gives the phone a private, encrypted path to the laptop. The laptop is the server. Nothing passes through a server we run. |
| Does it make the desktop app heavier? | **No, not noticeably.** It's one more small listener and about 6 routes inside the existing server. It's **off by default**, so no port is open unless the user turns it on. |
| Size of the Android app | About 5–8 MB (Kotlin, Jetpack Compose, no web view). |
| Effort | About **5–7 weeks** of agent work with reviews (Part A6), plus live testing on a real phone. |
| What we give up | No instant push notifications through Google (FCM needs a sender server, which is a relay; see A4.5). Alerts come from a foreground service that keeps a connection open while watching, or from a periodic check. Setup is also harder: the user needs Tailscale on both devices, with HTTPS turned on in the tailnet. |
| Prerequisite on the work laptop | Installing Tailscale and joining a personal tailnet, and OrcheDev listening on the Tailscale interface, may be against Globus IT policy. **Get this cleared before building.** Development can use a personal machine. |

---

# Part A: design and changes

## A1. How it fits together

```
Android phone (OrcheDev Mobile)                      Laptop (OrcheDev desktop)
 ├─ Tailscale app (VPN, user's tailnet)  ◄══ WireGuard ══►  tailscaled
 └─ OrcheDev Mobile                                         └─ OrcheDev server
      HTTPS https://<laptop>.<tailnet>.ts.net:<port>/m/v1/…    ├─ loopback listener 127.0.0.1:<random>  (desktop UI, unchanged)
      WebSocket wss://…/m/v1/events                            └─ MOBILE listener <tailscale-IP>:<port>  (NEW, off by default)
      Passkey (Android Credential Manager, RP ID orchedev.com)       only /m/v1/* routes, TLS, passkey sessions, tailnet identity check

orchedev.com (static Netlify site): /.well-known/assetlinks.json only. Nothing is sent to it at runtime.
```

## A2. Security model (the core of this feature)

Five independent locks; all must pass for any mobile request:

1. **Network:** the mobile listener binds **only** to the laptop's Tailscale IPv4 (`100.x.y.z`), never to `0.0.0.0`, the LAN address or loopback. If Tailscale isn't running, or has no IP, the listener isn't started, and the desktop shows "Mobile: Tailscale not connected".
2. **Transport:** HTTPS with the laptop's Tailscale certificate (`tailscale cert <machine>.<tailnet>.ts.net`; MagicDNS and HTTPS must be enabled in the tailnet admin, as a one-time step). The app **pins** the certificate's public key, which it gets from the pairing QR code. Traffic is also inside WireGuard.
3. **Device identity:** for every request, the server asks the local `tailscaled` who the caller is (`tailscale whois --json <peer-ip>`, cached for 60 s per IP). The caller's **node ID** must equal the node ID stored when the phone was paired. A session token taken to another device on the tailnet is useless.
4. **User presence: passkey.**
   - A passkey (WebAuthn, ES256) is created at pairing, and asserted at every login with **user verification required** (fingerprint, face or screen PIN).
   - The laptop is the relying party: it stores the public key and verifies every assertion locally.
   - RP ID: **`orchedev.com`**. Android allows an app to use passkeys for a domain only if the domain lists the app in `/.well-known/assetlinks.json` (package name plus the SHA-256 of the app's signing certificate). That's a static file on orchedev.com, and nothing calls it at runtime.
   - A passkey synced by Google Password Manager to another phone still fails lock 3, unless that phone is paired too.
5. **Session:**
   - a random 256-bit token, issued after a successful passkey login, stored on the phone in Android Keystore-backed encrypted storage;
   - the server stores only its SHA-256 hash;
   - **absolute expiry 24 h after login**: not sliding, and not extended by activity;
   - revoked at once by logout, by "Remove device" on the desktop, by turning Mobile off, or by "Delete app data". Revoking also closes any open WebSocket for that session within 1 s.

Rules on top:

- **Minimal API surface** (A3): the mobile listener knows only `/m/v1/*`. Every other path returns 404. There are **no terminal I/O, settings, workspace or file routes** on it.
- **The server sets the approver identity** (`mobile:<device name>`). The client can't supply it. (Today the desktop routes accept `approver` from the request body. The mobile routes must not.)
- **Rate limits:**
  - pairing codes: 5 tries, then the code is void;
  - login: 10 a minute per device;
  - approve/reject: 30 a minute.
- **Logging:** never log tokens, challenges, signatures, or task instructions. Log event names, device ID and task ID only.
- Every mobile action goes into an **audit table** and the task's timeline. The desktop shows "Approved from Pixel 8" as a toast and an OS notification.

## A3. Mobile API (`/m/v1`, mobile listener only)

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /m/v1/pair/start` | pairing code | Returns WebAuthn **registration** options (challenge, RP `orchedev.com`, user handle = random device ID) |
| `POST /m/v1/pair/finish` | pairing code | Verifies the attestation (`none` attestation is fine), stores the credential and tailnet node ID, **then waits for the desktop user to confirm** ("Pair 'Pixel 8' on tailnet node `x`?") |
| `POST /m/v1/login/start` | tailnet node of a paired device | Returns WebAuthn **authentication** options (challenge valid 120 s, `userVerification: required`) |
| `POST /m/v1/login/finish` | assertion | Verifies the passkey assertion. Returns `{ token, expiresAt }` (now + 24 h) |
| `GET /m/v1/approvals` | session | Pending items: **task approvals** (state `APPROVAL_REQUESTED`: id, from → to agent names, workspace name, instructions, created time) and **permission prompts** (phase 2; see A4.4) |
| `POST /m/v1/approvals/:id/approve` | session | Approves a task (same code path as the desktop approve). No instruction editing from the phone in v1 |
| `POST /m/v1/approvals/:id/reject` | session | Rejects a task with an optional reason (≤ 500 characters) |
| `GET /m/v1/status` | session | Read-only summary: agents (name, state), running tasks (title, agent, elapsed), Sleep Mode on/off. No terminal output |
| `GET /m/v1/events` (WebSocket) | session (token sent as the first message, not in the URL) | Pushes `approval_requested`, `approval_decided`, `prompt_escalated`, `prompt_resolved` and `session_expiring` (30 min before expiry). Pings every 25 s |
| `POST /m/v1/logout` | session | Ends the session |

Conflicts: if the same task was already decided (on the desktop or another phone), approve/reject returns **409** `{ error: "already_decided", by, at }`, and the app updates its list.

Error shape matches the desktop API: `{ error: "<code>", message }`, with no stack traces.

## A4. Desktop / server changes

1. **New module** `server/mobile/`. In Rust, `server::mobile`. It has the listener lifecycle, routes, a WebAuthn verifier, sessions, pairing, a Tailscale helper and the audit log. It reuses `intercomService.approveDelegation` / `rejectDelegation` and the event bus (`broadcastEvent`), which already feeds OS notifications.
2. **WebAuthn verification, minimal and audited:**
   - parse CBOR attestation and `authenticatorData`;
   - check `rpIdHash` = SHA-256(`orchedev.com`), the UP and UV flags, the challenge, the type, and that `origin` is one of the allowed **Android app origins** (`android:apk-key-hash:<base64url SHA-256 of signing cert>`: release key, plus debug key only in dev builds);
   - verify the ES256 signature;
   - store and check the sign counter (accept 0 for passkeys that don't count; reject a decrease when it's non-zero).

   In Node, use the built-in `crypto` plus a small CBOR decoder. In Rust, `webauthn-rs` or `coset` plus `p256`. Every check gets a negative test (B2).
3. **Tailscale helper:**
   - find the `tailscale` CLI (PATH; `C:\Program Files\Tailscale\tailscale.exe`; `/Applications/Tailscale.app/Contents/MacOS/Tailscale`);
   - read the IP (`tailscale ip -4`), status, cert, and `whois --json`;
   - every call has a timeout (3 s), runs off the start-up path, and has an `error` handler (lessons C3/C1);
   - refresh every 30 s; if the IP changes, rebind the listener.
4. **Answering permission prompts (phase 2).** Today an escalated Gemini prompt can only be answered in the terminal. Phase 2 adds a server action for that, used by the desktop UI first and then by mobile.
   - It types the CLI's answer key for **Allow once** or **No**.
   - Only if the prompt **currently on screen** matches the fingerprint the phone saw (hash of the normalized prompt text and the escalation ID). Otherwise it returns 409 `prompt_changed`.
   - Prompts that OrcheDev's guard rules flagged, or that carry Gemini's "CRITICAL SECURITY WARNING", are **view-only** on the phone and must be answered on the desktop.
   - Claude Code permission prompts follow later, after the same fingerprint approach is proven against the real Claude CLI.
5. **Alerts without a relay:**
   - FCM/Google push needs a sender with Google credentials, which means a relay, so it's **not used**.
   - Instead, the app runs a **foreground service** (with a persistent "Watching OrcheDev" notification) that holds the `/m/v1/events` WebSocket while the user has "Watch" on. The desktop can suggest turning it on when Sleep Mode starts.
   - **Service type:** use `specialUse`, not `dataSync`. On Android 15 and later, `dataSync` services are limited to 6 hours a day, which is too short for an overnight Sleep Mode run. `specialUse` needs a written justification in the manifest, which Google Play reviews; a GitHub APK isn't reviewed.
   - When "Watch" is off, `WorkManager` checks `/m/v1/approvals` every 15 minutes, Android's minimum.
   - Approval notifications use **notification actions** (Approve / Reject) that require the device to be unlocked (`setAuthenticationRequired(true)`, Android 12+). On older Android they open the app.
6. **Desktop UI (Settings → Mobile):**
   - on/off (default **off**);
   - Tailscale status (installed, connected, IP, HTTPS enabled, cert valid), with fix-it hints;
   - "Pair a phone": a QR code with `{ url, pinSha256, pairingCode, serverInstanceId }`, valid **5 minutes**, single use;
   - paired devices: name, node, paired date, last login, session expires at, **Remove**;
   - audit list.
7. **Work store**, with a migration and a `schema_version` bump:
   - `mobile_devices`: `id`, `name`, `tailscale_node_id`, `tailscale_login`, `paired_at`, `removed_at`;
   - `mobile_credentials`: `device_id`, `credential_id`, `public_key_cose`, `sign_count`, `created_at`;
   - `mobile_sessions`: `id`, `device_id`, `token_sha256`, `created_at`, `expires_at`, `revoked_at`, `revoke_reason`;
   - `mobile_audit`: `ts`, `device_id`, `action`, `target_id`, `result`.

   Decisions also add a `task_events` row (`APPROVED_FROM_MOBILE` / `REJECTED_FROM_MOBILE`).
8. **Privacy and lifecycle:**
   - `PRIVACY.md` and `privacy.html`: "If you turn on Mobile, your phone talks to your laptop directly over your Tailscale network. Nothing goes through OrcheDev's servers (there are none). orchedev.com only hosts a static file that lets Android use passkeys."
   - "Delete app data" and uninstall remove the mobile tables and the Tailscale cert files OrcheDev saved.
   - BUG-027's clean-up list gets these items.
9. **orchedev.com:** add `website/.well-known/assetlinks.json`: package `com.orchedev.mobile`, the release certificate SHA-256, relation `delegate_permission/common.get_login_creds`, served as `application/json` (Netlify header rule). **Note:** anyone building their own app or fork needs their own domain and assetlinks, because passkeys are bound to the app's signing key. Document this in the README.

## A5. Android app (`mobile/android/` in the repo)

- **Stack:**
  - Kotlin, Jetpack Compose, minSdk **28** (Android 9; Credential Manager passkeys need it), targetSdk current;
  - OkHttp (TLS pinning, WebSocket), `androidx.credentials` (passkeys);
  - CameraX with **ZXing** for QR (no Google ML Kit, to keep Google dependencies minimal);
  - DataStore with Android Keystore encryption for the token;
  - WorkManager, a foreground service.
- **Screens:**
  1. Welcome and setup check (Tailscale app installed and connected?).
  2. Scan the QR code, pair, create the passkey, then "Confirm on your laptop".
  3. Sign in (passkey).
  4. **Approvals list**, with badges.
  5. Approval detail: full instructions, from → to, workspace, time; Approve / Reject (with reason); for phase-2 prompts, the command and Allow once / No, or "View only: answer on the laptop".
  6. Status (read-only).
  7. Settings: Watch on/off, device name, sign out, unpair.
- **Session handling:**
  - show "Signed in until 14:32 tomorrow";
  - 30 minutes before expiry, show a notification;
  - at expiry, drop the token and show Sign in;
  - an approve/reject in progress at expiry fails cleanly ("Session expired, sign in again"), and is never retried silently.
- **Errors:**
  - "Laptop unreachable: is Tailscale on, on both devices?";
  - "Mobile is off on the laptop";
  - "This phone was removed".
- **Build and distribution:**
  - GitHub Actions job `android.yml`: signed release APK (signing key in GitHub secrets, never in the repo), attached to the GitHub release;
  - the website download section gets an Android link;
  - Google Play later. That needs a $25 developer account, review of the `specialUse` foreground service, and a data-safety form, so it's a separate decision.
- **Permissions:** `INTERNET`, `CAMERA` (only while scanning), `POST_NOTIFICATIONS`, `FOREGROUND_SERVICE` and `FOREGROUND_SERVICE_SPECIAL_USE`. No location, contacts or storage.

## A6. Phases

| Phase | Scope | Size |
|---|---|---|
| 0 | Confirm IT policy (Tailscale on the work laptop); create the Android signing key; assetlinks on orchedev.com; write the API contract (A3) | a few days |
| 1 | Server: mobile listener, Tailscale helper, pairing, WebAuthn, sessions (24 h), approvals list/approve/reject, events WebSocket, audit, Settings → Mobile UI | 2 weeks |
| 2 | Android app: pairing, passkey, sign-in, approvals, status, foreground "Watch", WorkManager check, notifications with actions | 2–3 weeks |
| 3 | Release: APK in GitHub releases, docs, privacy policy, live acceptance on a real phone | 1 week |
| 4 (later) | Permission prompts from the phone (A4.4): Gemini first, then Claude | 1–2 weeks |
| Later | iOS: a separate design; same API; passkeys need Apple App Site Association on orchedev.com and the Apple Developer account | — |

If the Rust migration runs at the same time, build phase 1 in Node **against the contract tests** (B1), so the Rust port reuses them (`RUST-MIGRATION-design.md`, B1/B2).

---

# Part B: testing and acceptance

## B1. Server tests (automated, in the release gate)

These run against a temp home with **stub Tailscale**: a fake `tailscale` executable that prints fixed `ip`, `status`, `whois --json` and `cert` output. They never use the real Tailscale or the real profile (C2).

- **Listener:**
  - with Mobile off, no listener;
  - on with stub Tailscale, it binds to the stub's 100.x IP only (assert the bound address);
  - Tailscale absent, then present, rebinds within 30 s;
  - **never** `0.0.0.0` (a test that fails if the bind address is changed);
  - every non-`/m/v1` path on the mobile listener returns 404, including `/api/terminals`, `/ws/terminal` and `/api/settings`;
  - `/m/v1` paths on the loopback listener return 404.
- **Pairing:**
  - the code expires after 5 minutes;
  - it's single use;
  - it's void after 5 wrong tries;
  - pairing needs the desktop confirmation (no confirmation within 2 minutes means no device);
  - the QR payload contains the URL, pin and code, and no session token.
- **WebAuthn**, using a **software authenticator** in the tests (an ES256 key that builds real `authenticatorData` and `clientDataJSON`). Success, plus one negative test per check:
  - wrong challenge;
  - expired challenge (> 120 s);
  - wrong `rpIdHash`;
  - wrong origin (a different APK hash, or `https://…`);
  - UV flag missing;
  - UP flag missing;
  - a bad signature;
  - a counter that went down;
  - an unknown credential ID;
  - a replayed assertion.
- **Tailnet identity:** a valid session token from a different `whois` node gives 401. A removed device gives 401.
- **Sessions (fake clock):**
  - valid at 23 h 59 m;
  - **401 at exactly 24 h 00 m**;
  - activity doesn't extend it;
  - logout, Remove device, Mobile off and "Delete app data" each revoke it immediately, and an open WebSocket is closed within 1 s;
  - only the token **hash** is in the DB;
  - the token never appears in `workbench.log` (grep).
- **Approve/reject:**
  - same effect as the desktop (task state, events, timeline);
  - approver recorded as `mobile:<device>`, even if the body says otherwise;
  - second decision gives 409 `already_decided`;
  - reject reason capped at 500 characters;
  - audit row written;
  - desktop toast event broadcast.
- **Events WebSocket:**
  - auth by first message (a token in the URL is refused);
  - `approval_requested` arrives within 1 s of a delegation needing approval;
  - pings work;
  - `session_expiring` is sent 30 minutes before expiry.
- **Rate limits:** login, pairing and decisions return 429 above the limits.
- **Migration:** an existing DB gets the mobile tables, and its tasks are intact.
- **Mutation check:** for each security check above, break it and show the test going red. Record it in the BUGS entry (C1).

## B2. Android tests

- **JVM unit tests:** API client (MockWebServer), pin mismatch rejected, 401 → sign-in screen, 409 → list refresh, expiry countdown, token storage only in encrypted DataStore.
- **Instrumented tests (emulator with Google Play image and screen lock):** QR pairing (inject a QR frame), passkey create and get through Credential Manager, approve/reject flows, notification actions requiring unlock, foreground service survives `adb shell dumpsys deviceidle force-idle` and keeps its connection for 8 hours on an Android 15+ emulator (no `dataSync` time limit), WorkManager check fires.
- **Compose UI tests** for every screen and error state ("laptop unreachable", "removed", "Mobile off", "session expired").
- CI: `./gradlew test` plus emulator tests on each PR touching `mobile/android/`. A release APK build verifies its signing-certificate SHA-256 equals the one in `assetlinks.json` (the passkey breaks if they differ).

## B3. End-to-end live acceptance (real devices, recorded in BUGS.md)

Laptop with OrcheDev and Tailscale; a real Android phone (Ashish's Galaxy S23) with Tailscale and OrcheDev Mobile; both on the same tailnet; HTTPS enabled in the tailnet.

1. **Pair:** Settings → Mobile → Pair, scan, passkey with fingerprint, confirm on the laptop. The device shows in Paired devices with its tailnet node.
2. **Sign in** with the passkey. The phone shows "Signed in until <now + 24 h>".
3. **Approve:**
   - create a task that needs approval;
   - the phone notifies within 5 s with Watch on, or within 15 minutes with Watch off;
   - Approve from the notification (device unlock required);
   - the task runs; its timeline says "Approved from Galaxy S23"; the laptop shows a toast.
4. **Reject** another one with a reason. The reason shows on the laptop.
5. **Race:** approve on the laptop, then on the phone. The phone shows "Already approved on the laptop".
6. **Expiry:** with a dev build flag that shortens 24 h to 10 minutes (**dev builds only**; the flag is refused in release builds, and that's tested), the session expires and the phone asks for the passkey again. Also check one real 24-hour expiry once.
7. **Revoke:** Remove the device on the laptop; the phone is signed out within seconds and can't sign in again.
8. **Network:**
   - Tailscale off on the phone: "Laptop unreachable";
   - Tailscale off on the laptop: the listener stops, Settings shows it, and turning Tailscale back on recovers within 30 s;
   - phone on mobile data (not Wi-Fi): still works over Tailscale.
9. **Another device:** a second phone or laptop on the same tailnet, with the first phone's token copied, gets 401 (tailnet identity check).
10. **Privacy:** run a packet capture on the laptop's internet interface during the whole run. No traffic to anything but Tailscale's coordination and DERP servers, and no requests to orchedev.com from the laptop.
11. **Battery:** one hour of Watch on the phone; record the battery drop (target ≤ 2% an hour idle).

## B4. Definition of done

- B1 and B2 pass in CI, with pass counts from **today's** run.
- B3 is recorded with screenshots.
- The mutation checks are recorded.
- The privacy policy is updated.
- `assetlinks.json` is live and matches the release key.
- The security review (A2's five locks, each with its failing-test proof) is signed off by Apollo, and by a second reviewer if possible.
- Mobile ships **off by default**.

---

# Part C: lessons from this project that apply here

The full list is in `RUST-MIGRATION-design.md`, Part C. These are the ones this feature can repeat:

- **Never open the server wider than needed.** Everything is loopback today, deliberately. Bind to the Tailscale IP only, test that the bind can't drift to `0.0.0.0`, and keep the mobile API to the routes in A3.
- **Tests must not touch the real profile or real services** (BUG-034: tests started real CLIs that registered with the live app). Use stub Tailscale, a software authenticator and temp homes. The release gate's real-profile snapshot guard covers the new files.
- **Time is wall clock across sleep** (BUG-036). The 24-hour expiry uses wall-clock time stored in the DB, so it's still correct after the laptop sleeps or OrcheDev restarts. Test it with a fake clock.
- **Spawned tools need timeouts and `error` handlers**, and never run synchronously at start-up (BUG-026, the BUG-039 login-shell hang). That applies to every `tailscale` call.
- **Validate and escape everything the phone sends** (BUG-030). The approver identity comes from the server, not the request.
- **Don't trust a prompt you saw a moment ago** (A4.4). Answer a permission prompt only if the prompt on screen still matches.
- **A test must be able to fail.** Every security check gets a negative test and a recorded mutation run (C1, BUG-025, BUG-031).
- **CI checks must be tested against the real artifact** (v0.9.0 failed because of a CI step's relative path). The APK signing-certificate check runs on the actual built APK.
- **Release discipline:** never move a tag, bump the version after a failed release, and keep signing keys in secrets, never in the repo (updater key rule).
- **Show external failures as what they are** (Gemini 403 licence error). "Tailscale not connected" or "HTTPS not enabled in your tailnet" must say exactly that, with the fix.
- **Process:** design → implement (Atlas) → review (Apollo) → live check. "VERIFIED" means it ran. Reports match `git status`. Never edit the user's lines in BUGS.md.

---

## Requirement → section

| Asked for | Where |
|---|---|
| Tailscale, no remote relay | Decisions 1, §0, A1, A2 (lock 1), A4.5, B3.10 |
| Approve and reject from the phone | A3, A4.1, A5, B1, B3.3–5 |
| Login expires after 24 h | A2 (lock 5), A3 `login/finish`, A5 session handling, B1 sessions, B3.6 |
| Passkey login from an installed app | A2 (lock 4), A4.2, A4.9, A5, B1 WebAuthn, B2, B3.1–2 |
| Android first, iOS later | A5, A6 |
| All changes needed | A3–A6 |
| How it's tested | Part B |
| Mistakes to avoid and best practices | Part C |
