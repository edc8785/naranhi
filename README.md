# 나란히

둘이 일정, 할 일, 장보기 목록을 공유하는 홈 화면 웹앱입니다. 초대 코드로 같은 공간에 들어가고, 서로 새 항목을 추가하면 웹 푸시 알림을 받을 수 있습니다.

[나란히 열기](https://uri-dul-family-n7vwfq.moonlitoatmeal5.chatgpt.site/)

## 로컬 실행

Node.js 22 이상에서 별도 패키지 설치 없이 실행합니다.

```sh
node server.mjs
node --test
node build.mjs
```

`http://localhost:4173`에서 확인합니다. 로컬 서버는 개발용 데이터를 `data.json`에 저장합니다. 실제 푸시 전송은 배포된 HTTPS 환경에서 테스트하세요.

## 웹 배포

빌드한 Worker의 진입점은 `dist/server/index.js`입니다. D1 데이터베이스를 `DB`로 연결하고 `drizzle/0000_rooms.sql`을 새 데이터베이스에 한 번 적용합니다.

웹 푸시에는 같은 VAPID 키 쌍의 공개 키 `WEB_PUSH_PUBLIC`과 P-256 JWK 개인 키 `WEB_PUSH_PRIVATE`가 필요합니다. 공개 키는 비압축 공개 키의 base64url 값이며, 개인 키는 호스팅 서비스의 시크릿으로 설정합니다. 아이폰에서는 Safari로 열어 홈 화면에 추가한 뒤 앱의 공유 공간 메뉴에서 알림을 허용합니다.
