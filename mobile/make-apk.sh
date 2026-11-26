#!/usr/bin/env bash
#
# Build the Android APK.
#
#   ./mobile/make-apk.sh            release APK (signed with the local key)
#   ./mobile/make-apk.sh debug      debug APK
#
# Needs a JDK 17+ and an Android SDK with platform 35 and build-tools 35. Point
# JAVA_HOME and ANDROID_SDK_ROOT at them, or let the defaults below find the
# ones this machine already has. GRADLE can point at a Gradle 8.9+ install.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="$ROOT/mobile/android"

JAVA_HOME="${JAVA_HOME:-C:\\Program Files\\Android\\openjdk\\jdk-21.0.8}"
ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-E:\\android-sdk}"
GRADLE="${GRADLE:-/e/gradle/gradle-8.11.1/bin/gradle}"
export JAVA_HOME ANDROID_SDK_ROOT

VARIANT="${1:-release}"

# Gradle finds the SDK through local.properties; it is machine-specific, so it
# is generated rather than committed.
printf 'sdk.dir=%s\n' "${ANDROID_SDK_ROOT//\\/\\\\}" > "$PROJECT/local.properties"

# A self-signed key, generated once. It is not a Play Store identity - it exists
# so the APK installs at all, and so later builds upgrade the same app instead
# of being refused as a different one.
KEYSTORE="$PROJECT/siteapp.jks"
if [ ! -f "$KEYSTORE" ]; then
  echo "> generating a signing key"
  "$JAVA_HOME/bin/keytool" -genkeypair -v \
    -keystore "$KEYSTORE" -storetype PKCS12 \
    -alias siteapp -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass siteapp -keypass siteapp \
    -dname "CN=SiteApp, OU=SiteApp, O=SiteApp, L=, S=, C=" >/dev/null
  cat > "$PROJECT/keystore.properties" <<'PROPS'
storeFile=siteapp.jks
storePassword=siteapp
keyAlias=siteapp
keyPassword=siteapp
PROPS
fi

echo "> building $VARIANT"
cd "$PROJECT"
if [ "$VARIANT" = "debug" ]; then
  "$GRADLE" --no-daemon :app:testDebugUnitTest :app:assembleDebug
  OUT="$PROJECT/app/build/outputs/apk/debug/app-debug.apk"
else
  "$GRADLE" --no-daemon :app:testReleaseUnitTest :app:assembleRelease
  OUT="$PROJECT/app/build/outputs/apk/release/app-release.apk"
fi

mkdir -p "$ROOT/dist"
# Read the version with sed rather than node: this script runs under MSYS,
# where node would be handed a path it cannot resolve.
VERSION="$(grep -m1 '"version"' "$ROOT/package.json" | cut -d'"' -f4)"
TARGET="$ROOT/dist/SiteApp-$VERSION-$VARIANT.apk"
cp "$OUT" "$TARGET"
echo
echo "APK: $TARGET"
ls -la "$TARGET"
