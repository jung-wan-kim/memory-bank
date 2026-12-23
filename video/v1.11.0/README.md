# memory-bank 1.11.0 소개 영상: "그 한 줄"

1.10.0 에서 1.11.0 으로 달라진 것을 60초로 보여 주는 모션그래픽이다.

- 완성본: `out/memory-bank-1.11.0.mp4` (1280×720. 저장소를 받는 사람이 함께 내려받으므로 작게 뒀다. 1080p 는 아래 명령으로 만든다)
- 이야기와 연출 기준: `STORYLINES.md`, `SPEC.md` (화면에 나오는 수치마다 출처가 있다)
- 만들며 고른 것과 잰 것: `REVIEW.md`
- 음악과 효과음: 모두 ElevenLabs 로 만들었다. 프롬프트는 `assets/audio/prompts.json` 에 있다.

## 다시 만들기

```bash
npx hyperframes check video/v1.11.0
npx hyperframes render video/v1.11.0 --quality looks --output memory-bank-1.11.0.mp4
```

장면은 `compositions/s1.html`~`s8.html`, 공용 그림은 `assets/film.js`, 장면이 읽는 자료는 `assets/data.js` 다.
`data.js` 의 대화는 지어낸 것이고, 검색 결과는 그 대화를 두 버전에 넣어 실제로 받은 출력이다. 코드 화면은 `9fefd07` 과 `v1.11.0` 의 실제 줄이다.

글꼴은 화면에 나오는 글자만 남겼다(Wanted Sans, D2Coding, 둘 다 SIL OFL 1.1). 글자를 바꾸면 원본 글꼴에서 다시 뽑아야 한다.
