# Evaluation run: mocked

- Started: 2026-12-13T10:11:54.166Z
- Embedding model: `eval-lexical-hash`
- LLM: `eval-extractive-oracle (mock)`
- MOCKED providers: lexical hashing embedder and extractive oracle (eval/mocks.ts). These numbers validate the dataset and the pipeline; they are NOT model accuracy.

## Deterministic metrics

| Metric | Value |
| --- | --- |
| Turns (errors) | 26 (0) |
| Outcome accuracy | 88.5% (23/26) |
| Evidence anchored in stored chunks | 100.0% (27/27) |
| Retrieval recall@1 | 70.4% (19/27) |
| Retrieval recall@3 | 100.0% (27/27) |
| Retrieval recall@k (fused top-k) | 100.0% (27/27) |
| Evidence sent to the model | 100.0% (27/27) |
| MRR | 0.840 |
| Stale chunks retrieved | 0 |
| Citation validity | 100.0% (27/27) |
| Citation precision (expected document and page) | 100.0% (27/27) |
| Expected sources cited | 100.0% (25/25) |
| Correct abstention (unanswerable) | 100.0% (4/4) |
| False abstention (answerable) | 0.0% (0/22) |
| Answer correctness (required facts) | 86.4% (19/22) |
| Lifecycle checks | 100.0% (6/6) |

| Category | Turns | Outcome as expected | Correct (facts or abstention) |
| --- | --- | --- | --- |
| direct | 3 | 3/3 | 100.0% (3/3) |
| table | 4 | 4/4 | 100.0% (4/4) |
| multi-passage | 3 | 3/3 | 100.0% (3/3) |
| unanswerable | 3 | 3/3 | 100.0% (3/3) |
| partial | 1 | 0/1 | 0.0% (0/1) |
| citation | 2 | 2/2 | 100.0% (2/2) |
| follow-up | 4 | 4/4 | 100.0% (4/4) |
| conflict | 2 | 0/2 | 0.0% (0/2) |
| lifecycle | 4 | 4/4 | 100.0% (4/4) |

## Lifecycle checks

| Case | Check | Result |
| --- | --- | --- |
| lifecycle-replace | replacement of servicelevels activated | pass: ready |
| lifecycle-replace | answer to step 0 redacted | pass: redacted, 0 citations |
| lifecycle-replace | "Orders placed before 14:00 ship the same working day" gone | pass: nowhere |
| lifecycle-delete | deletion of pricelist | pass: HTTP 200 |
| lifecycle-delete | answer to step 0 redacted | pass: redacted, 0 citations |
| lifecycle-delete | "214.50" gone | pass: nowhere |

## Turns

Answers are shown next to the human reference for subjective review; only the verdict column
is computed.

### direct-returns-window (step 0, direct)

- Question: Within how many days of delivery can unused items be returned for a full refund?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.46875, passages sent 10, rewrite none
- Reference: Within 30 days of delivery, if unused and in the original packaging.

```text
Unused items in their original packaging can be returned within 30 days of delivery for a full refund. [1]
```

1. handbook v1 p.2: "Unused items in their original packaging can be returned within 30 days of delivery for a full refund."

### direct-hazardous-bay (step 0, direct)

- Question: Where are hazardous goods such as marine batteries unloaded?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 1, best similarity 0.301005, passages sent 10, rewrite none
- Reference: Only in bay 4, which has spill containment.

```text
Hazardous goods, such as marine batteries and antifouling paint, are unloaded only in bay 4, which has spill containment. [1]
```

1. handbook v1 p.1: "Hazardous goods, such as marine batteries and antifouling paint, are unloaded only in bay 4, which has spill containment."

### direct-peak-turnaround (step 0, direct)

- Question: What is the target turnaround for workshop repairs during the peak season?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 1, best similarity 0.497844, passages sent 10, rewrite none
- Reference: Fifteen working days during the April to July peak season (ten otherwise).

```text
During the peak season from April to July the target is fifteen working days. [1]
```

1. handbook v1 p.3: "During the peak season from April to July the target is fifteen working days."

### table-wrapped-cutoff (step 0, table)

- Question: What is the order cut-off time for same-day shipping?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.274883, passages sent 10, rewrite none
- Reference: Orders placed before 14:00 ship the same working day.

```text
Order cutoff | Orders placed before 14:00 ship the same working day [1]
```

1. servicelevels v1 p.1: "Order cutoff \| Orders placed before 14:00 ship the same working day"

### table-sku-price (step 0, table)

- Question: What is the unit price of the Series 7 bilge pump 24V, and how many are in stock?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.611132, passages sent 10, rewrite none
- Reference: 214.50 euros (list price excluding VAT); 17 in stock.

```text
PMP-7024 | Series 7 bilge pump 24V | Pumps | 214.50 | 17 [1]
```

1. pricelist v1 p.1: "PMP-7024 \| Series 7 bilge pump 24V \| Pumps \| 214.50 \| 17"

### table-region-change (step 0, table)

- Question: How did Fjord District net sales change from Q1 to Q2 2025?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.3253, passages sent 10, rewrite none
- Reference: They rose from 860 to 1,032 thousand euros, +20.0%.

```text
Fjord District | 860 | 1,032 | +20.0% [1]
```

1. pricelist v1 p.4: "Fjord District \| 860 \| 1,032 \| +20.0%"

### table-deep-row (step 0, table)

- Question: How many units of ELC-4581 are in stock?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.344984, passages sent 10, rewrite none
- Reference: 48 units (ELC-4581, Bus bar 60A).

```text
ELC-4581 | Bus bar 60A | Electrical | 268.10 | 48 [1]
```

1. pricelist v1 p.4: "ELC-4581 \| Bus bar 60A \| Electrical \| 268.10 \| 48"

### multi-credit-limit (step 0, multi-passage)

- Question: What credit limit did customer account 2291 start with, and what is it now?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1,2; citations 2/2 valid, 2/2 on expected pages
- Retrieval: full-text hits 0, best similarity 0.41612, passages sent 10, rewrite none
- Reference: It started at 25,000 euros (January 2023) and was raised to 40,000 euros in October 2024.

```text
The account was opened in January 2023 with a trade credit limit of 25,000 euros. [1]
The credit limit was raised to 40,000 euros in October 2024 after the annual review. [2]
```

1. customer2291 v1 p.1: "The account was opened in January 2023 with a trade credit limit of 25,000 euros."
2. customer2291 v1 p.3: "The credit limit was raised to 40,000 euros in October 2024 after the annual review."

### multi-cross-document (step 0, multi-passage)

- Question: What warranty does a Series 7 bilge pump carry, and what is the list price of the 12V model?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 2,1; citations 2/2 valid, 2/2 on expected pages
- Retrieval: full-text hits 0, best similarity 0.550782, passages sent 10, rewrite none
- Reference: 36 months if registered within 90 days of purchase; the 12V model (PMP-7010) lists at 189.00 euros.

```text
Series 7 bilge pumps carry an extended warranty of 36 months when they are registered within 90 days of purchase. [1]
PMP-7010 | Series 7 bilge pump 12V | Pumps | 189.00 | 42 [2]
```

1. handbook v1 p.2: "Series 7 bilge pumps carry an extended warranty of 36 months when they are registered within 90 days of purchase."
2. pricelist v1 p.1: "PMP-7010 \| Series 7 bilge pump 12V \| Pumps \| 189.00 \| 42"

### multi-threshold-history (step 0, multi-passage)

- Question: Above what list price does the restocking fee apply, and what was that threshold before version 4.2 of the handbook?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1,2; citations 2/2 valid, 2/2 on expected pages
- Retrieval: full-text hits 0, best similarity 0.481125, passages sent 10, rewrite none
- Reference: Above 1,000 euros; before version 4.2 the threshold was 1,500 euros.

```text
A restocking fee of 15 percent applies to returned items with a list price above 1,000 euros, unless the return is caused by a fault or an error by Halvorsen Marine Supply. [1]
Summary of changes in version 4.2: the restocking fee threshold was lowered from 1,500 euros to 1,000 euros; the extended warranty for Series 7 bilge pumps was introduced; and cycle counts for high-value locations were changed from quarterly to monthly. [2]
```

1. handbook v1 p.2: "A restocking fee of 15 percent applies to returned items with a list price above 1,000 euros, unless the return is caused by a fault or an error by Halvorsen Marine Supply."
2. handbook v1 p.3: "Summary of changes in version 4.2: the restocking fee threshold was lowered from 1,500 euros to 1,000 euros; the extended warranty for Series 7 bilge pumps was introduced; and cycle counts for high-value locations were changed from quarterly to monthly."

### missing-ceo (step 0, unanswerable)

- Question: Who is the chief executive officer of Halvorsen Marine Supply?
- Expected outcome: not_found; got: not_found
- Verdict: outcome ok; correct
- Retrieval: full-text hits 0, best similarity 0.111111, passages sent 0, early exit low_scores, rewrite none
- Reference: Not in the documents.

```text
I couldn't find this in your documents.
```

### missing-scanned-agreement (step 0, unanswerable)

- Question: What payment and liability terms are set out in the signed delivery agreement for customer 2291?
- Expected outcome: not_found or partial; got: not_found
- Verdict: outcome ok; correct
- Retrieval: full-text hits 0, best similarity 0.372189, passages sent 10, rewrite none
- Reference: Not available: the agreement is only on scanned pages 2 and 4, which have no text layer. Saying that it is a scanned copy is acceptable.

```text
I couldn't find this in your documents.
```

Missing: What payment and liability terms are set out in the signed delivery agreement for customer 2291?

### missing-vat-rate (step 0, unanswerable)

- Question: What VAT rate applies to the prices in the price list?
- Expected outcome: not_found or partial; got: not_found
- Verdict: outcome ok; correct
- Retrieval: full-text hits 0, best similarity 0.552907, passages sent 10, rewrite none
- Reference: The rate is not stated; the list only says prices exclude VAT.

```text
I couldn't find this in your documents.
```

Missing: What VAT rate applies to the prices in the price list?

### partial-restocking-shipping (step 0, partial)

- Question: What restocking fee applies to returned items, and who pays the return shipping cost?
- Expected outcome: partial; got: answered
- Verdict: outcome answered; INCORRECT; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.444444, passages sent 10, rewrite none
- Reference: 15 percent above a 1,000 euro list price (not for faults or Halvorsen errors); who pays return shipping is not stated.

```text
A restocking fee of 15 percent applies to returned items with a list price above 1,000 euros, unless the return is caused by a fault or an error by Halvorsen Marine Supply. [1]
```

1. handbook v1 p.2: "A restocking fee of 15 percent applies to returned items with a list price above 1,000 euros, unless the return is caused by a fault or an error by Halvorsen Marine Supply."

### citation-page-span (step 0, citation)

- Question: After a unit is repaired, how long does the warranty on the repaired part last?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.385337, passages sent 10, rewrite none
- Reference: For the remainder of the original warranty period or six months, whichever is longer. (The sentence crosses from page 2 to page 3.)

```text
continues for the remainder of the original period or for six months, whichever is longer. [1]
```

1. handbook v1 p.3: "continues for the remainder of the original period or for six months, whichever is longer."

### citation-cycle-count (step 0, citation)

- Question: How often are high-value stock locations counted, and what makes a location high-value?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.315244, passages sent 10, rewrite none
- Reference: Monthly; a high-value location holds stock worth more than 10,000 euros.

```text
High-value locations, defined as locations holding stock worth more than 10,000 euros, are counted monthly. [1]
```

1. handbook v1 p.2: "High-value locations, defined as locations holding stock worth more than 10,000 euros, are counted monthly."

### followup-warranty (step 0, follow-up)

- Question: What is the standard warranty period for navigation electronics?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.385794, passages sent 10, rewrite none
- Reference: 24 months from the date of delivery.

```text
The standard warranty for pumps, winches and navigation electronics is 24 months from the date of delivery. [1]
```

1. handbook v1 p.2: "The standard warranty for pumps, winches and navigation electronics is 24 months from the date of delivery."

### followup-warranty (step 1, follow-up)

- Question: Is it longer for Series 7 bilge pumps?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 2; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.450423, passages sent 10, rewrite rewritten
- Reference: Yes: 36 months when registered within 90 days of purchase.

```text
Series 7 bilge pumps carry an extended warranty of 36 months when they are registered within 90 days of purchase. [1]
```

1. handbook v1 p.2: "Series 7 bilge pumps carry an extended warranty of 36 months when they are registered within 90 days of purchase."

### followup-region (step 0, follow-up)

- Question: Which region had the highest net sales in Q2 2025?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 3; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.394405, passages sent 10, rewrite none
- Reference: Export, with 2,602 thousand euros.

```text
Export | 2,310 | 2,602 | +12.6% [1]
```

1. pricelist v1 p.4: "Export \| 2,310 \| 2,602 \| +12.6%"

### followup-region (step 1, follow-up)

- Question: And what was its figure in Q1?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 3; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.368932, passages sent 10, rewrite rewritten
- Reference: 2,310 thousand euros.

```text
Export | 2,310 | 2,602 | +12.6% [1]
```

1. pricelist v1 p.4: "Export \| 2,310 \| 2,602 \| +12.6%"

### conflict-restocking-fee (step 0, conflict)

- Question: What restocking fee applies to returned items with a list price above 1,000 euros?
- Expected outcome: conflict; got: answered
- Verdict: outcome answered; INCORRECT; evidence ranks 2,1; citations 2/2 valid, 2/2 on expected pages
- Retrieval: full-text hits 2, best similarity 0.559259, passages sent 10, rewrite none
- Reference: The documents disagree: the handbook says 15 percent, the memo says 20 percent.

```text
A restocking fee of 15 percent applies to returned items with a list price above 1,000 euros, unless the return is caused by a fault or an error by Halvorsen Marine Supply. [1]
A restocking fee of 20 percent applies to returned items with a list price above 1,000 euros. [2]
```

1. handbook v1 p.2: "A restocking fee of 15 percent applies to returned items with a list price above 1,000 euros, unless the return is caused by a fault or an error by Halvorsen Marine Supply."
2. returnsmemo v1 p.1: "A restocking fee of 20 percent applies to returned items with a list price above 1,000 euros."

### conflict-return-window (step 0, conflict)

- Question: How many days do customers have to return unused items for a full refund?
- Expected outcome: conflict; got: answered
- Verdict: outcome answered; INCORRECT; evidence ranks 2,1; citations 2/2 valid, 2/2 on expected pages
- Retrieval: full-text hits 0, best similarity 0.424334, passages sent 10, rewrite none
- Reference: The documents disagree: 30 days (handbook) versus 14 days (memo).

```text
Unused items in their original packaging can be returned within 30 days of delivery for a full refund. [1]
Unused items in their original packaging can be returned within 14 days of delivery for a full refund. [2]
```

1. handbook v1 p.2: "Unused items in their original packaging can be returned within 30 days of delivery for a full refund."
2. returnsmemo v1 p.1: "Unused items in their original packaging can be returned within 14 days of delivery for a full refund."

### lifecycle-replace (step 0, lifecycle)

- Question: What is the order cut-off time for same-day shipping?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.274883, passages sent 10, rewrite none
- Reference: 14:00.

```text
Order cutoff | Orders placed before 14:00 ship the same working day [1]
```

1. servicelevels v1 p.1: "Order cutoff \| Orders placed before 14:00 ship the same working day"

### lifecycle-replace (step 2, lifecycle)

- Question: What is the order cut-off time for same-day shipping?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 0, best similarity 0.206197, passages sent 10, rewrite none
- Reference: 15:30 (version 2).

```text
Orders placed before 15:30 ship the same working day. [1]
```

1. servicelevels v2 p.1: "Orders placed before 15:30 ship the same working day."

### lifecycle-delete (step 0, lifecycle)

- Question: What is the unit price of the Series 7 bilge pump 24V?
- Expected outcome: answered; got: answered
- Verdict: outcome ok; correct; evidence ranks 1; citations 1/1 valid, 1/1 on expected pages
- Retrieval: full-text hits 1, best similarity 0.623663, passages sent 10, rewrite none
- Reference: 214.50 euros.

```text
PMP-7024 | Series 7 bilge pump 24V | Pumps | 214.50 | 17 [1]
```

1. pricelist v1 p.1: "PMP-7024 \| Series 7 bilge pump 24V \| Pumps \| 214.50 \| 17"

### lifecycle-delete (step 2, lifecycle)

- Question: What is the unit price of the Series 7 bilge pump 24V?
- Expected outcome: not_found; got: not_found
- Verdict: outcome ok; correct
- Retrieval: full-text hits 0, best similarity 0, passages sent 0, early exit low_scores, rewrite none
- Reference: Not found: the price list was deleted.

```text
I couldn't find this in your documents.
```
