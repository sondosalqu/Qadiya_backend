# Issues found in Mayar's interview work (backend d2c2c2a, web 2dc2625)

Not merged, and none of her files was changed. This is a list to agree on before the merge.

| # | Issue | Where | What happens | Proposed fix |
|---|---|---|---|---|
| 1 | Duplicate messages | `interrogation.service` `ask` / `confront` | Two identical requests at the same moment (a double click) both call Gemini and both save a question/answer pair. Points are charged once. | A `client_request_id` (an idempotency key) in the body, or a short lock on the session |
| 2 | The confront charge is outside the transaction | `confront`: `spend()` before `$transaction` | If the charge succeeds and saving the messages and reveals fails, the points are gone and nothing happened (a retry is free and completes it) | Run `qd_spend_points` with `tx.$queryRaw` inside the same transaction |
| 3 | Matching through `src_evidence_id` | `confront`: `clueIds` takes every clue of the file the finding came from | Any selection from a file, even an unrelated area, presents the file's clue. That goes against "a finding with the clue" (Step 3.5, decision 2) | Agree on one rule; the 3.5 reachability check will follow whichever we choose |
| 4 | Lies shown as revealed facts | `confront`: on_confront facts with `is_truthful = false` go to `revealed` | The player sees a lie in the list of revealed facts as if it were true | Reveal only true facts, or mark lies as "claimed" |
| 5 | The `matched` hint | `confront` response | `matched: true` even when nothing new is revealed, so the player learns the evidence matters | Remove it, or only true when something new is revealed |
| 6 | Trusting `gender` / `mood` from the client | voice endpoint | The player chooses the voice and the mood | v4.11 (design in `v4.11-voice-appearance-design.md`) |
| 7 | `unlockByClue` outside the finding's transaction | `finding.service` / `scene.service` | A crash between saving the finding and the unlock: a retry returns `already_saved` and the item is never revealed | Same transaction, or unlock again on `already_saved` |
| 8 | `guessGender` and the 3D appearance | web `voices.ts`, `Character3D.tsx` | Gender from the name; hijab and beard from the gender and a hash of the name | v4.11: explicit fields chosen by the admin |
| 9 | (small) Bundle size | web | `three` adds about 600 KB to the main file (1.1 MB) | `React.lazy` for `Character3D` |

Already fine (checked): the first interview is charged once, questions are free, a confront is
charged once per person and finding, nothing is charged when Gemini fails, saving and revealing
happen in one transaction after Gemini succeeds, players are isolated, `is_interrogable` is checked,
`never` never reaches the prompt, `on_confront` reaches it only after it is revealed, and
`used_fact_ids` cannot add a fact. Confront rules write `progress_unlocks`, so the Step 3.8
notifications show them, only after success.

Merging: on the backend, only `vitest.config.ts` (the same change) and two lines of
`routes/index.ts` (ours: `/admin/persons`). On the web, 4 files must be merged by hand:
`CaseContext`, `InterrogationPage`, `AdminUploadPage`, `types.ts`.
