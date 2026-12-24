# IntentMail upgrade documentation

**Current build direction.** The [master build blueprint](308-PP-PROD-master-build-blueprint.md) defines the SSH-first Workspace archive, release gates and comparative study. Its [qualification register](309-TQ-CASE-master-build-qualification.md) maps each gate to Beads.

**2026-12-07 update:** [Current market research and expanded product direction](275-RA-ANLY-private-mail-market-research.md) records the refreshed primary-source comparison and proposed evidence gates. The executable programme is `intent-mail-3lb`; Beads is the sole task authority. Documents 264–274 below are dated design inputs, not a parallel tracker or current PR status report.

Draft suite for the agreed local-mailbox upgrade. Written 7 Dec 2026 (afternoon America/Chicago) from the schema-backed templates in [jeremylongshore/intent-blueprint-docs](https://github.com/jeremylongshore/intent-blueprint-docs) catalog version 3.0.0 (schema 1.0.0). Each file below is one filled template. None of these files is an approval.

Filed flat in `000-docs/` under Document Filing System v4.4. Sequence numbers 263–274 sit after 262, which is already used in `completed-docs/intent-mail/000-docs/`.

The catalog says to take the smallest set that the decision needs, not all 22 workbooks. Templates that were not filled are listed at the end.

| File | Template | Document |
|---|---|---|
| [264-PP-PROD-mailbox-project-brief.md](264-PP-PROD-mailbox-project-brief.md) | 14 Project Brief | `DOC-INTENTMAIL-UPGRADE.PROJECT-BRIEF` |
| [265-PP-PROD-mailbox-upgrade-prd.md](265-PP-PROD-mailbox-upgrade-prd.md) | 01 Product Requirements Document | `DOC-INTENTMAIL-UPGRADE.PRD` |
| [266-RA-ANLY-mailbox-competitor-analysis.md](266-RA-ANLY-mailbox-competitor-analysis.md) | 07 Competitor Analysis | `DOC-INTENTMAIL-UPGRADE.COMPETITOR-ANALYSIS` |
| [267-AT-ADEC-local-mailbox-decision.md](267-AT-ADEC-local-mailbox-decision.md) | 02 Architecture Decision Record | `DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DECISION-RECORD` |
| [268-AT-ARCH-local-mailbox-architecture.md](268-AT-ARCH-local-mailbox-architecture.md) | 06 Architecture Description | `DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DESCRIPTION` |
| [269-PM-RISK-mailbox-risk-register.md](269-PM-RISK-mailbox-risk-register.md) | 13 Risk Register | `DOC-INTENTMAIL-UPGRADE.RISK-REGISTER` |
| [270-UC-USER-mailbox-user-journeys.md](270-UC-USER-mailbox-user-journeys.md) | 09 User Journeys | `DOC-INTENTMAIL-UPGRADE.USER-JOURNEYS` |
| [271-UC-USER-mailbox-user-stories.md](271-UC-USER-mailbox-user-stories.md) | 10 User Stories | `DOC-INTENTMAIL-UPGRADE.USER-STORIES` |
| [272-TQ-CASE-mailbox-acceptance-criteria.md](272-TQ-CASE-mailbox-acceptance-criteria.md) | 11 Acceptance Criteria | `DOC-INTENTMAIL-UPGRADE.ACCEPTANCE-CRITERIA` |
| [273-PM-TASK-mailbox-upgrade-tasks.md](273-PM-TASK-mailbox-upgrade-tasks.md) | 03 Task Generation | `DOC-INTENTMAIL-UPGRADE.TASK-PLAN` |
| [274-TQ-QAPL-mailbox-test-plan.md](274-TQ-QAPL-mailbox-test-plan.md) | 17 Test Plan | `DOC-INTENTMAIL-UPGRADE.TEST-PLAN` |

Stable IDs (`OBJ-`, `REQ-`, `ADR-`, `RISK-`, `CTRL-`, `STORY-`, `AC-`, `TASK-`, `TEST-`) are the same in every file. The PRD holds the full registry.

## Not filled

| Template | Why it was not filled |
|---|---|
| 04 Task processing | Historical suite did not file issues. Beads now owns execution; GitHub #160 and #161 retain their existing references. |
| 05 Market research | Not supplied for the original suite. Document 275 now adds dated primary-source product research; market share and revenue remain unasserted. |
| 08 Personas | No interview sample. The journey names the operator and the agent without inventing a person. |
| 12 QA gate | No release candidate and no gate evidence. |
| 15 Brainstorming | The upgrade is already agreed. Rejected options are in the decision record. |
| 16 Frontend specification | No new screen contract. The existing web API is a reader of the same store. |
| 18 Release plan | No artifact digest, builder, SBOM, or approver for this upgrade. |
| 19 Operational readiness | Not a go-live decision. v0.5.1 is already released and does not sync this mailbox. |
| 20 Metrics registry | The median-under-500 ms figure is a #160 target in the PRD and test plan, not a dashboard. |
| 21 Postmortem | No incident. |
| 22 Usability study | No study plan or sessions. |

## Sources

The suite cites the local pitch, competitor research, and repository deep dive in this store, `preferences.md`, IntentMail `000-docs` and `completed-docs` (including the canonical mail model), and GitHub issues #160 and #161. Claims that conflict are kept side by side in the brief and the decision record.
