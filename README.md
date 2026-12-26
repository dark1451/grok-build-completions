# grok-build-completions (`gbc`)

Grok Build Agents SDK(`@cursor/sdk`)를 **OpenAI 호환 HTTP API**로 노출하는 로컬 중계 CLI입니다.  
기본 주소: `http://127.0.0.1:47831/v1` (수동 실행, Windows·macOS).

## 요구 사항

- Node **24.11.0** 이상 (Active LTS, Node 24 전용)
- Grok Build API 키: [Cursor/Grok Build 대시보드](https://cursor.com)에서 발급 후 **환경 변수**에만 등록 (`GROK_BUILD_API_KEY`)
- 이 프로그램이 발급하는 **접근 토큰** (Opensky 등 클라이언트용, API 키와 별개)

## 설치

npm에 0.x가 게시되면:

```bash
npm install -g grok-build-completions
```

개발/소스에서는 저장소 루트에서:

```bash
pnpm install
pnpm build
node apps/cli/dist/cli.js --help
```

## 빠른 시작

### 1. API 키

```bash
# Windows (새 터미널 필요)
setx GROK_BUILD_API_KEY "여기에_키"

# macOS zsh 예시
export GROK_BUILD_API_KEY="여기에_키"
```

키는 **이 프로그램이 발급하지 않습니다**. 대시보드에서 복사해 환경 변수에만 넣으세요.

### 2. 점검

```bash
gbc check
```

키, SDK 연결, 포트, 접근 토큰 상태를 확인합니다. 토큰이 없으면 다음 단계로 이동합니다.

### 3. 접근 토큰 발급 (한 번만 화면에 표시)

```bash
gbc token create --label opensky
```

출력된 토큰을 Opensky의 API 키 입력란에 붙여 넣습니다.

### 4. 서버 실행

```bash
gbc start
```

`Ctrl+C`로 종료하면 잠금 파일과 토큰 `lastUsedAt` 등을 정리합니다.

### 5. 예시 `curl`

```bash
export GBC_TOKEN="위에서_발급한_토큰"

curl -sS http://127.0.0.1:47831/v1/models \
  -H "Authorization: Bearer $GBC_TOKEN" | head

curl -sS http://127.0.0.1:47831/v1/chat/completions \
  -H "Authorization: Bearer $GBC_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","messages":[{"role":"user","content":"Say OK"}]}'
```

스트리밍:

```bash
curl -sS http://127.0.0.1:47831/v1/chat/completions \
  -H "Authorization: Bearer $GBC_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","stream":true,"messages":[{"role":"user","content":"Hi"}]}'
```

## Opensky 연결

- Base URL: `http://127.0.0.1:47831/v1`
- API 키: `gbc token create`로 받은 **접근 토큰** (Grok Build API 키가 아님)

## 설정 파일

- Windows: `%APPDATA%\grok-build-completions\config.json`
- macOS: `~/.config/grok-build-completions/config.json`

MVP는 `default` 프로필만 사용합니다. 호스트·포트 등은 `gbc start --host`, `--port` 등으로 덮어쓸 수 있습니다.

## 명령어 요약

| 명령                                        | 설명                    |
| ------------------------------------------- | ----------------------- |
| `gbc start`                                 | 서버 포그라운드 실행    |
| `gbc check`                                 | 환경·토큰·SDK·포트 점검 |
| `gbc models`                                | SDK 모델 목록           |
| `gbc token create/list/rotate/revoke/prune` | 접근 토큰 관리          |

## 개발

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm pack:check
```

## 라이선스

MIT — [LICENSE](LICENSE)
