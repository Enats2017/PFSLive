import { isTestBuild } from '../constants/buildEnv';

/**
 * ✅ No console output in a store build (cyber audit 2026-12-24).
 *
 * metro.config.js has drop_console, but that is a MINIFIER option and React
 * Native bundles Hermes store builds with `--minify false` (Gradle plugin and
 * react-native-xcode.sh), so it only ever ran for OTA updates. The binary in
 * the stores printed every console call - the whole profile among them - to
 * the device log. Imported FIRST in index.ts, before any module can log.
 */
if (!__DEV__ && !isTestBuild(process.env.EXPO_PUBLIC_ENV)) {
  const silent = () => {};
  for (const method of ['log', 'info', 'debug', 'warn', 'error', 'trace'] as const) {
    console[method] = silent;
  }
}
