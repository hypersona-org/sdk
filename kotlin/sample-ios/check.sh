#!/usr/bin/env bash
# Builds the Swift sample for the iPhone and its simulator, runs the bridge check and starts the sample on a simulator,
# and prints the size the library adds. Needs a Mac with Xcode. Run it from anywhere.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
bin="$here/../client/build/bin"
out="$here/build"
ios=16.4
mkdir -p "$out/TodoSample.app"

(cd "$here/.." && ./gradlew :client:linkReleaseFrameworkIosArm64 :client:linkReleaseFrameworkIosSimulatorArm64)

# compile <sdk> <target> <framework folder> <output> <files...>
compile() {
  local sdk="$1" target="$2" framework="$3" output="$4"
  shift 4
  xcrun --sdk "$sdk" swiftc -O -target "$target" -F "$bin/$framework/releaseFramework" -framework Hypersona \
    -Xlinker -dead_strip "$@" -o "$output"
}

echo "== The sample, for the simulator and for the iPhone"
compile iphonesimulator "arm64-apple-ios$ios-simulator" iosSimulatorArm64 "$out/TodoSample.app/TodoSample" \
  -parse-as-library "$here/TodoSample.swift"
cp "$here/Info.plist" "$out/TodoSample.app/"
compile iphoneos "arm64-apple-ios$ios" iosArm64 "$out/TodoSample-iphone" -parse-as-library "$here/TodoSample.swift"

echo "== Swift await, on the simulator"
cp "$here/BridgeCheck.swift" "$out/main.swift"
compile iphonesimulator "arm64-apple-ios$ios-simulator" iosSimulatorArm64 "$out/BridgeCheck" "$out/main.swift"
phone="$(xcrun simctl list devices available --json |
  python3 -c 'import json,sys; print(next(d["udid"] for r, ds in json.load(sys.stdin)["devices"].items() if "iOS" in r for d in ds if "iPhone" in d["name"]))')"
xcrun simctl bootstatus "$phone" -b >/dev/null
xcrun simctl spawn "$phone" "$out/BridgeCheck"

echo "== The sample starts on the simulator"
xcrun simctl install "$phone" "$out/TodoSample.app"
xcrun simctl launch "$phone" org.hypersona.sample
sleep 5
xcrun simctl spawn "$phone" launchctl list | grep org.hypersona.sample >/dev/null
echo "ok: still running after 5 seconds"

echo "== Size on the iPhone, stripped"
cat > "$out/Empty.swift" <<'SWIFT'
import AuthenticationServices
import SwiftUI

@main
struct Empty: App {
    var body: some Scene { WindowGroup { Text("Empty") } }
}
SWIFT
xcrun --sdk iphoneos swiftc -O -target "arm64-apple-ios$ios" -parse-as-library "$out/Empty.swift" -o "$out/Empty-iphone"
for app in Empty-iphone TodoSample-iphone; do
  xcrun strip -x "$out/$app"
  printf '%s: %s KB, %s KB compressed\n' "$app" \
    "$(($(stat -f %z "$out/$app") / 1000))" "$(($(gzip -c "$out/$app" | wc -c) / 1000))"
done
