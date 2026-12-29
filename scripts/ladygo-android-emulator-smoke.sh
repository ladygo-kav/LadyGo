#!/usr/bin/env bash
set -Eeuo pipefail

# The emulator runner creates its default supported AVD. Do not hardcode a
# product profile name that can be absent from the hosted SDK image catalog.

APK="android/app/build/outputs/apk/release/app-release.apk"
PACKAGE="com.ladygo.app"
ARTIFACT_DIR="artifacts/ladygo-android-emulator"
mkdir -p "$ARTIFACT_DIR"

if [[ ! -s "$APK" ]]; then
  echo "::error::Release APK not found: $APK"
  exit 1
fi

adb wait-for-device
for attempt in $(seq 1 120); do
  BOOTED="$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)"
  if [[ "$BOOTED" == "1" ]]; then break; fi
  sleep 2
done
if [[ "$(adb shell getprop sys.boot_completed | tr -d '\r')" != "1" ]]; then
  adb logcat -d -t 3000 > "$ARTIFACT_DIR/boot-logcat.txt" || true
  echo "::error::Android emulator did not finish booting."
  exit 1
fi

adb shell settings put system font_scale 1.0
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb emu geo fix 42.7168 43.9052 || true

echo "Installing signed LadyGo release APK on Android emulator..."
adb install -r "$APK"
adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1

UI_XML=""
for attempt in $(seq 1 18); do
  sleep 5
  adb shell uiautomator dump /sdcard/ladygo-window.xml >/dev/null 2>&1 || true
  UI_XML="$(adb shell cat /sdcard/ladygo-window.xml 2>/dev/null | tr -d '\r' || true)"
  if [[ "$UI_XML" == *"LadyGo"* || "$UI_XML" == *"Войти"* || "$UI_XML" == *"Зарегистрироваться"* || "$UI_XML" == *"Поездки с заботой"* ]]; then
    break
  fi
done

printf '%s\n' "$UI_XML" > "$ARTIFACT_DIR/ui-hierarchy.xml"
adb exec-out screencap -p > "$ARTIFACT_DIR/login-screen.png"
adb logcat -d -t 8000 > "$ARTIFACT_DIR/logcat.txt" || true

PID="$(adb shell pidof "$PACKAGE" 2>/dev/null | tr -d '\r' | awk '{print $1}')"
if [[ -z "$PID" ]]; then
  echo "::error::LadyGo process exited after launch. See emulator logcat artifact."
  exit 1
fi

RESUMED="$(adb shell dumpsys activity activities | grep -E 'mResumedActivity|ResumedActivity' | tail -n 1 || true)"
echo "Resumed activity: $RESUMED"
if [[ "$RESUMED" != *"$PACKAGE"* ]]; then
  echo "::error::LadyGo is installed but is not the resumed foreground activity."
  exit 1
fi

if [[ "$UI_XML" != *"LadyGo"* && "$UI_XML" != *"Войти"* && "$UI_XML" != *"Зарегистрироваться"* && "$UI_XML" != *"Поездки с заботой"* ]]; then
  echo "::error::LadyGo did not render its sign-in interface within 90 seconds."
  echo "UI hierarchy: $UI_XML"
  exit 1
fi

APP_LOG="$(adb logcat -d --pid "$PID" -v threadtime 2>/dev/null || true)"
printf '%s\n' "$APP_LOG" > "$ARTIFACT_DIR/app-process-logcat.txt"
if printf '%s\n' "$APP_LOG" | grep -E 'FATAL EXCEPTION|Fatal signal|ReactNativeJS:.*(TypeError|ReferenceError|Invariant Violation|Unable to resolve module)|Unable to load script'; then
  echo "::error::LadyGo logged a fatal JavaScript/native startup error on the Android emulator."
  exit 1
fi

echo "PASS: LadyGo installed, launched, remained foregrounded and rendered its sign-in UI on Android API 35."
echo "Screenshot and diagnostic logs are saved under $ARTIFACT_DIR."
