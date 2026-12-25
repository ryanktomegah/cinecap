// The suite runs many ffmpeg jobs side by side. On a busy machine a test that takes two seconds
// alone has been seen past vitest's default five. A real hang still fails, at twenty.
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { testTimeout: 20000 } });
