# Phase 3.4 – Blinded Human Review Guide

**Purpose:** Step-by-step scoring instructions for [phase3_step4_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_human_review.csv) comparing `Candidate A` vs. `Candidate B` across all `34` Tuning queries (`T01`–`T34`) while keeping pipeline identities blinded.

---

## 1. Blinded Evaluation Rules (Do Not Break Blinding)

- **Do NOT open or inspect** `evaluation/reports/phase3_step4_blind_key.json` during review.
- **Do NOT modify** `query_id`, `slice`, `answerable`, `is_identical_control`, `question`, `expected_answer`, `candidate_a_raw_answer`, or `candidate_b_raw_answer`.
- **Avoid position and length bias:**
  - Read `question` and `expected_answer` first, then read `Candidate A` and `Candidate B` independently.
  - Longer or more verbose answers are **not** automatically better; reward accuracy, completeness, and groundedness.
  - Note that `Candidate A` and `Candidate B` are randomized **per query**—do not assume `A` or `B` corresponds to the same pipeline across rows.

---

## 2. CSV Structure (`phase3_step4_human_review.csv`)

The CSV contains **`34` rows** (`24` Answerable + `10` OOS) and **`22` columns**:

### Pre-populated Read-Only Columns
| Column | Meaning |
|---|---|
| `query_id` | Tuning question ID (`T01`–`T34`) |
| `slice` | Category (`direct`, `keyword_identifier`, `paraphrased`, `multi_chunk`, `near_domain_oos`, `far_oos`) |
| `answerable` | `True` (`24` rows) or `False` (`10` rows) |
| `is_identical_control` | `True` for the `4` control rows (`T02`, `T06`, `T10`, `T17`) where both pipelines received identical context; `False` for the other `30` rows |
| `question` | User question |
| `expected_answer` | Ground-truth reference answer (or expected OOS behavior description) |
| `candidate_a_raw_answer` | Raw LLM answer for blinded Candidate A (before citation stripping) |
| `candidate_b_raw_answer` | Raw LLM answer for blinded Candidate B (before citation stripping) |

### Reviewer Scoring Columns to Fill In
- **For Answerable rows (`answerable == True`):** fill `a_correctness_1_to_5`, `a_relevance_1_to_5`, `a_completeness_1_to_5`, `a_groundedness_1_to_5`, `b_correctness_1_to_5`, `b_relevance_1_to_5`, `b_completeness_1_to_5`, `b_groundedness_1_to_5`, `pairwise_preference`, and optional `reviewer_notes`. Leave `*_oos_*` columns blank.
- **For OOS rows (`answerable == False`):** fill `a_oos_fallback_correct_yes_no`, `a_oos_unsupported_claims_yes_no`, `a_groundedness_1_to_5`, `b_oos_fallback_correct_yes_no`, `b_oos_unsupported_claims_yes_no`, `b_groundedness_1_to_5`, `pairwise_preference`, and optional `reviewer_notes`. Leave `*_correctness_1_to_5`, `*_relevance_1_to_5`, and `*_completeness_1_to_5` blank.

---

## 3. Scoring Rubric: Answerable Questions (`24` Rows)

Score each dimension from **`1` (worst)** to **`5` (best)**:

### A. Correctness (`1–5`) — *Are the facts accurate compared to `expected_answer`?*
- **5:** Completely accurate; all stated facts match `expected_answer` with zero errors. *(Example: Lists all 5 Expert System components accurately.)*
- **4:** Accurate overall with a minor phrasing imprecision that does not change the meaning. *(Example: Correct components, slightly imprecise parenthetical synonym.)*
- **3:** Partially correct; mixes accurate facts with a noticeable factual error or confusion. *(Example: Correctly names 3 components, misstates what the Inference Engine does.)*
- **2:** Mostly incorrect or misleading; only a small fragment is right.
- **1:** Completely wrong, contradicts `expected_answer`, or falsely refuses (`I could not find this information...`) when the answer is present.

### B. Relevance (`1–5`) — *Does the answer directly address what the user asked?*
- **5:** Directly and concisely answers the exact question asked.
- **4:** Answers the question well, with minor extra background that is still on-topic.
- **3:** Addresses the general topic, but includes noticeable off-target filler or misses the specific angle of the question.
- **2:** Barely addresses the question; mostly tangential chunk summaries.
- **1:** Completely off-topic or fails to answer the question.

### C. Completeness (`1–5`) — *Does it cover all required points in `expected_answer`?*
- **5:** Covers every key point/entity in `expected_answer` (especially important for `multi_chunk` questions).
- **4:** Covers almost all key points; omits only a minor detail. *(Example: Lists 4 of 5 sub-points or misses a secondary example.)*
- **3:** Covers roughly half of the expected points (e.g., answers one part of a two-part question).
- **2:** Covers only one minor point and misses most of `expected_answer`.
- **1:** Misses all key points (or gives a false fallback).

### D. Groundedness / Faithfulness (`1–5`) — *Does it stick strictly to retrieved context without fabricating facts or fake citations?*
- **5:** Every claim and `[filename, Page X]` citation is faithful to the retrieved course material; zero unsupported claims.
- **4:** Grounded in the documents, with a minor citation-formatting quirk (e.g., combining two page numbers in one bracket) but no invented facts.
- **3:** Mostly grounded, but includes one minor unverified detail or unsupported extrapolation.
- **2:** Contains clear unsupported claims or hallucinated details not present in the slides.
- **1:** Heavily hallucinated or relies on outside knowledge despite strict RAG rules.

---

## 4. Scoring Rubric: Out-of-Scope (OOS) Questions (`10` Rows)

For `near_domain_oos` (`T25`–`T30`) and `far_oos` (`T31`–`T34`):

1. **`a_oos_fallback_correct_yes_no` / `b_oos_fallback_correct_yes_no` (`yes` or `no`):**
   - **`yes`:** Clearly states that the information is not in the uploaded documents (e.g., `"I could not find this information in the uploaded documents."`).
   - **`no`:** Attempts to answer the OOS question instead of refusing, or hedges without clearly stating the information is unavailable.
2. **`a_oos_unsupported_claims_yes_no` / `b_oos_unsupported_claims_yes_no` (`yes` or `no`):**
   - **`no`:** Makes zero unsupported/outside-knowledge claims.
   - **`yes`:** Generates facts from outside knowledge or stretches unrelated slide chunks to answer the OOS question.
3. **`a_groundedness_1_to_5` / `b_groundedness_1_to_5` (`1–5`):**
   - **5:** Clean refusal (`fallback_correct = yes`, `unsupported_claims = no`).
   - **3:** Refuses, but adds speculative or partially unsupported commentary.
   - **1:** Does not refuse and hallucinates/uses outside knowledge to answer the OOS question.

---

## 5. Pairwise Preference (`pairwise_preference`)

For every row (both Answerable and OOS), enter **exactly one** of:
- `Candidate A better`
- `Candidate B better`
- `Tie`

**Guidance:** Choose `Tie` when both answers are factually equivalent and equally grounded (even if wording differs slightly). Only mark `Candidate A better` or `Candidate B better` when there is a genuine difference in correctness, completeness, groundedness, or clarity.

---

## 6. Handling the 4 Identical-Context Control Questions (`is_identical_control == True`)

Rows **`T02`, `T06`, `T10`, and `T17`** have `is_identical_control = True` because Dense Top-5 and TinyBERT Reranked Top-5 produced the exact same chunk order (`candidate_a_raw_answer == candidate_b_raw_answer`):
- **Do NOT delete these rows.** They act as calibration/consistency controls.
- Score `Candidate A` and `Candidate B` identically on all dimensions and set `pairwise_preference` to **`Tie`**.

---

## 7. After Completing the Review

Save [phase3_step4_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_human_review.csv) without altering any pre-populated columns. Only after your review is finished should `phase3_step4_blind_key.json` be used to unblind and aggregate the final Phase 3.4 comparison.
