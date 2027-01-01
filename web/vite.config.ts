import react from '@vitejs/plugin-react';
import { defineConfig, type Connect, type Plugin } from 'vite';

// 개발 중엔 카디널 서버(기본 7878)로 API/웹소켓을 넘김. 빌드 결과(dist)는 카디널 서버가 / 에서 서빙
const target = process.env.CARDINAL_URL ?? 'http://127.0.0.1:7878';
// localhost 말고 다른 이름(예: /etc/hosts 에 넣은 도메인)으로 들어올 때 허용할 호스트. 쉼표로 구분
const allowedHosts = (process.env.CARDINAL_WEB_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);

// 옛 주소 /stage → / (APK·북마크). launch.sh 는 vite 가 페이지를 주므로 카디널 서버(app.py)와 똑같이 여기서도 넘긴다.
// /console 은 vite 가 알아서 console.html 로 찾음
const movedStage: Connect.NextHandleFunction = (req, res, next) => {
  const m = /^\/stage\/?(\?.*)?$/.exec(req.url ?? '');
  if (!m) return next();
  res.writeHead(307, { location: '/' + (m[1] ?? '') }).end();
};
const moved: Plugin = {
  name: 'cardinal-moved-stage',
  configureServer: (s) => void s.middlewares.use(movedStage),
  configurePreviewServer: (s) => void s.middlewares.use(movedStage),
};

export default defineConfig({
  plugins: [react(), moved],
  // 워커 전용 의존성을 처음 마이크를 켤 때 발견하면 Vite가 녹음 도중 페이지를 새로 고친다.
  optimizeDeps: { include: ['@huggingface/transformers', 'onnxruntime-web/webgpu', 'fft.js'] },
  server: {
    allowedHosts,
    proxy: {
      '/api': target,
      '/ws': { target, ws: true },
      '/stage-assets': target,
      '/stage-tts': target,
    },
  },
  // / = 스테이지(메인, index.html), /console = 세션 콘솔(console.html)
  build: { outDir: 'dist', emptyOutDir: true, rollupOptions: { input: { stage: 'index.html', console: 'console.html' } } },
});
