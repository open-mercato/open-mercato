# Actual managed native round 2: 3/3 PASS

Source/application head `18aa2c3ccf05d6ae69636f55aa6520ef0a3d6b70`. All normal managed package/generate/init/production-TypeScript/fingerprint gates enabled; existing default workers1/retries1, actual first attempts only. Each case timeout20000ms, no retry/skip/flaky/error. Normal supported `yarn mercato test:integration TC-AGENT-12059-proposal-deal-facts-scope --screenshots`.

| Case | Duration ms |
|---|---|
| same-org viewer with deals.view sees title and full tooltip in inbox and Polish mobile detail | 5325 |
| same-org viewer without deals.view receives 403 and sees only the short ref | 3175 |
| cross-org viewer with deals.view receives no deal and sees only the short ref | 3482 |

[Raw native JSON](native-results.json), [native log](native.log), [source fence](resolver.json), [budget/screenshot validation](validation.json).

![caseload-inbox-allowed](screenshots/caseload-inbox-allowed.png)
![proposal-detail-allowed](screenshots/proposal-detail-allowed.png)
![proposal-detail-pl](screenshots/proposal-detail-pl.png)
![proposal-detail-mobile-pl](screenshots/proposal-detail-mobile-pl.png)
![proposal-detail-denied](screenshots/proposal-detail-denied.png)
![proposal-detail-wrong-org](screenshots/proposal-detail-wrong-org.png)
