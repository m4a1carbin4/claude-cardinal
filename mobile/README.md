# 스테이지 안드로이드 앱

서버의 `/stage` 를 그대로 띄우는 Capacitor 앱. 화면 구성과 듣는 방식(계속 듣기, 누르는 동안, 버튼)은 웹과 같고, 다른 점은 하나다: **음성을 쓰는 동안은 화면이 꺼져도 듣고 말한다.** 따로 켜는 모드는 없다.

## 쓰기

1. 폰에서 Tailscale 을 켜고 앱을 설치해 연다
2. `tailscale serve` 주소를 넣는다 (예 `https://my-pc.example.ts.net`). `/stage` 는 알아서 붙는다. 서버에 토큰이 있으면 뒤에 `?token=…`
3. 웹과 똑같이 🎤 / 🎧 를 쓴다. 처음에 마이크와 알림 권한을 묻는다
4. 켜면 `음성 대화 중` 알림이 뜬다. 그때부터 화면을 꺼도 된다

- 듣기는 **화면이 켜져 있을 때** 시작해야 한다. 안드로이드가 뒤에서 마이크를 새로 켜는 것을 막는다
- 주소를 바꾸려면 앱 아이콘을 길게 눌러 `서버 주소`
- 폰이 앱을 자꾸 끄면 설정 → 앱 → Cardinal Stage → 배터리 → `제한 없음`
- 최근 앱에서 밀어서 없애면 대화도 끝난다

## 빌드

JDK 21, Android SDK(플랫폼 37), Node 24 이상, pnpm.

```sh
cd mobile
pnpm install --ignore-workspace
pnpm run sync
export JAVA_HOME=… ANDROID_HOME=…
cd android && ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

웹 화면은 앱에 들어 있지 않고 서버가 준다. 그래서 웹만 고쳤으면 앱을 다시 깔 필요가 없다. 반대로 서버의 웹이 `web/src/stage-page/app.ts` 가 없는 옛 버전이면 화면이 꺼질 때 멈춘다.

## 구조

| 파일 | |
| --- | --- |
| `MainActivity.kt` | 서버 주소, 페이지와의 통로(`CardinalApp`), 서비스 켜고 끄기 |
| `StageWebView.kt` | 음성을 쓰는 동안 페이지를 보이는 상태로 둠 |
| `VoiceService.kt` | 포그라운드 서비스(마이크·미디어)와 절전 방지 |
| `web/src/stage-page/app.ts` | 웹이 음성을 쓰는지 앱에 알림. 브라우저에서는 아무 일도 안 함 |

- **왜 보이는 상태로 두나:** 최신 Chromium 소스에는 숨겨지고 소리가 안 나는 페이지를 1분 뒤 얼리는 코드가 있고, 마이크는 예외로 보이지 않는다. WebView 124 에뮬레이터에서는 이 처리를 빼도 6분 반 동안 멈추지 않았으므로 **예방책**이다. 마이크 재열기 실패를 페이지가 스스로 다시 시도하는 데에도 필요하다(`listen.ts` 는 숨겨져 있으면 화면이 켜지기를 기다림)
- **마이크 허용을 직접 처리하는 이유:** Capacitor 기본 구현은 마이크를 열 때마다 권한 요청을 거친다. 화면이 꺼져 있으면 끝나지 않아, 답변을 읽고 나서 마이크가 다시 열리지 않았다
- **다 쓴 뒤 3분은 더 유지:** 누르는 동안 모드에서 말하고 바로 화면을 꺼도 답을 듣게. 화면이 꺼진 뒤에는 서비스를 다시 켤 수 없다
- **통로는 등록한 서버만:** 다른 출처나 iframe 은 `CardinalApp` 을 못 쓴다. 할 수 있는 일도 서비스 켜기/끄기뿐이다
- **https 만:** 개발용(debug) 빌드만 `adb reverse` 로 붙는 `http://localhost` 를 받는다
- targetSdk 는 36. 37 부터는 로컬 네트워크 권한이 따로 필요하다
