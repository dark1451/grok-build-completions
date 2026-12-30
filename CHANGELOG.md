# Changelog

## [0.3.1] - 2026-12-30

### 추가

- Linux 지원을 문서화하고 선택적으로 사용할 수 있는 `systemd --user` 서비스 예제를 추가했습니다.
- CI에 Ubuntu(Node 24) 테스트 작업을 추가했습니다.

### 수정

- Linux에서 `XDG_CONFIG_HOME`이 상대 경로이면 XDG Base Directory 명세에 따라 무시하고 기본 경로 `~/.config/grok-build-completions`을 사용합니다. 기존 저장 위치는 변경하지 않습니다.

### 정리

- 사용하지 않는 `.cursor/projects` 경로 함수(`getCursorProjectsDir`)를 제거했습니다.
