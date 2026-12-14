# Tazki (KeralaGo) — Remaining Work Before Play Store Upload

All automated code, security, Play Store icon/splash config, and backend test fixes (`35/35` passing, `0` TypeScript errors) are done. Below are the remaining **manual / console steps** to complete before uploading to Google Play Store tomorrow.

---

## 1. Decide on `ACCESS_BACKGROUND_LOCATION` (Critical — Prevents Play Store Rejection)
- **Why:** `app/app.json` declares `android.permission.ACCESS_BACKGROUND_LOCATION`, `FOREGROUND_SERVICE_LOCATION`, and `"isAndroidBackgroundLocationEnabled": true`. Google Play automatically rejects apps with background location unless justified by an in-app **Prominent Disclosure** modal + a Play Console **video walkthrough**.
- **How to do it (choose one):**
  - **Option A (Fastest for tomorrow's v1.0 launch):**
    1. Open `app/app.json`.
    2. Remove `"android.permission.ACCESS_BACKGROUND_LOCATION"` and `"android.permission.FOREGROUND_SERVICE_LOCATION"` from `android.permissions`.
    3. Set `"isAndroidBackgroundLocationEnabled": false` in the `expo-location` plugin config.
    4. *(Drivers will still stream live GPS whenever the app is open on screen.)*
  - **Option B (Keep background tracking):**
    1. Show a clear in-app Prominent Disclosure modal explaining *why* Tazki collects background location for online drivers before calling `requestBackgroundPermissionsAsync()`.
    2. Record a short video demonstrating that flow and submit it in **Google Play Console → App Content → Sensitive App Permissions → Location**.

---

## 2. Host & Link a Privacy Policy URL (Required by Play Store)
- **Why:** Mandatory for any app collecting location, phone numbers, profile photos, and driver KYC documents (Aadhaar, Driving License, RC).
- **How to do it:**
  1. Publish a Privacy Policy page (on your domain, GitHub Pages, or a public Notion page) covering:
     - Data collected: phone number, GPS location, profile photo, driver KYC docs, payment info.
     - Purpose: ride matching, live tracking, safety/SOS, payouts.
     - Account deletion: users can delete their account anytime in-app via **Profile → Delete Account**.
  2. Paste the public URL into **Play Console → App Content → Privacy Policy** and **Main Store Listing**.

---

## 3. Configure Render Environment Variables & Redeploy Both Services
- **Why:** Live Render services need your latest `backend/` and `telemetry-engine/` commits plus the new `TELEMETRY_INTERNAL_SECRET` and production credentials.
- **How to do it:**
  1. Generate a random 32+ character secret (e.g. `openssl rand -hex 32`).
  2. In **Render → `keralago-telemetry` → Environment**:
     - `TELEMETRY_INTERNAL_SECRET` = `<your-generated-secret>`
     - `ALLOWED_ORIGIN` = your allowed origins (optional; defaults to `*`)
  3. In **Render → `keralago-backend` → Environment**:
     - `TELEMETRY_INTERNAL_SECRET` = `<exact-same-secret>`
     - Verify `DATABASE_URL` (or `DB_PASSWORD`), `EMAIL_USER`, `EMAIL_PASS` (use a newly rotated Gmail App Password), `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and `CLOUDINARY_*` are set.
  4. Push your latest `git` commits and trigger a deploy on both Render services.
  5. *(Recommended for launch)* Use an always-on paid Render instance for both services so cold starts don't drop WebSocket connections or clear in-memory `activeDrivers`.

---

## 4. Restrict Google Maps API Key & Rotate Exposed Secrets
- **Why:** The Google Maps key and MSG91 token were committed in `app.json` / `eas.json`, and the Gmail App Password was previously in `settings.py`.
- **How to do it:**
  1. **Google Cloud Console → APIs & Services → Credentials:**
     - Edit your Maps API key (`AIzaSy...`).
     - Under **Application restrictions**, select **Android apps** and add package `com.keralago.app` + your **EAS / Play App Signing SHA-1** fingerprint.
     - Under **API restrictions**, restrict the key to: Maps SDK for Android, Places API, Geocoding API, and Directions/Routes API.
  2. **Google Account Security:** Revoke the old Gmail App Password and create a fresh one for `EMAIL_PASS` on Render.
  3. **MSG91 Dashboard:** Rotate the auth token if needed and update `app/eas.json` and `app/.env`.

---

## 5. Configure Android Push Notifications (FCM v1) in EAS
- **Why:** Standalone Android `.aab` builds require Firebase Cloud Messaging (FCM v1) credentials in Expo EAS for background/closed-app push notifications.
- **How to do it:**
  1. Open **Firebase Console** → select/create your project → add Android app `com.keralago.app`.
  2. Go to **Project Settings → Service Accounts → Generate new private key** (downloads a `.json` file).
  3. Run:
     ```bash
     cd app
     npx eas credentials
     ```
  4. Choose **Android → production → Google Service Account Key for FCM v1** and upload the `.json` file.

---

## 6. Build the Production `.aab` & Upload to Play Console
- **How to do it:**
  1. Run the production Android App Bundle build:
     ```bash
     cd app
     npx eas build --platform android --profile production
     ```
  2. Download the `.aab` from Expo EAS (or ensure `./google-service-account.json` exists in `app/` if using `npx eas submit --platform android`).
  3. In **Google Play Console**:
     - Upload the `.aab` to **Internal testing** first (verify login, ride booking, live tracking, Cloudinary photos, Razorpay UPI, and push notifications on a real device), then promote to **Production**.
     - Complete **App Content → Data Safety** (Location, Phone number, Photos, App activity), **Content Rating**, and **Target Audience**.
     - Submit for Play Store review.

---

## Quick Pre-Upload Checklist
- [ ] `ACCESS_BACKGROUND_LOCATION` removed for v1.0 OR Prominent Disclosure + video submitted
- [ ] Privacy Policy URL live and added in Play Console
- [ ] `TELEMETRY_INTERNAL_SECRET`, `EMAIL_*`, `RAZORPAY_*`, `CLOUDINARY_*` set on Render and both services redeployed
- [ ] Google Maps API key restricted to `com.keralago.app` + SHA-1; Gmail App Password rotated
- [ ] FCM v1 service account key uploaded via `npx eas credentials`
- [ ] `.aab` built via `npx eas build --platform android --profile production` and tested on Internal Testing
