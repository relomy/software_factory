# Trusted manual product CI

After this workflow is reviewed and merged, dispatch **Trusted manual product CI** on `main`. It runs the checks directly on the dedicated cirunner without a hosted selector. The checked-out product revision is the literal SHA in the workflow, currently PR #99's reviewed integration head `b41d6639d4beb216f43824e31f40cd9da4d8b5c0`. Review any change to that pin before merging it. The workflow does not update `/Users/cirunner/ci-checkout`.

The product revision and its dependencies execute as the persistent runner account. Dispatch only after reviewing that revision and accepting that trust; this is not isolation for untrusted PR code. The log reports test skips. A successful run is product-check evidence, not routing or isolation acceptance. Automatic PR execution remains disabled; this workflow does not publish PR statuses.
