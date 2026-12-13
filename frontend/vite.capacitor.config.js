import { mergeConfig } from 'vite';
import { readFileSync } from 'node:fs';
import baseConfig from './vite.config.js';

export default mergeConfig(baseConfig, {
  plugins: [{
    name: 'android-video-stream',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'android-video-sw.js',
        source: readFileSync(new URL('./android-video-sw.js', import.meta.url), 'utf8'),
      });
    },
  }],
  build: {
    // Android 11 的系统 WebView 仍可能停留在 Chrome 83，需避开 ES2021 逻辑赋值语法。
    target: 'es2020'
  }
});
