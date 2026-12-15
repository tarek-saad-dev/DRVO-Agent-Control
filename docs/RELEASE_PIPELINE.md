# Release pipeline — single tracking entry point

Open [Clean build](https://github.com/tarek-saad-dev/DRVO-Agent-Control/actions/workflows/clean-build.yml) for PR checks. Once merged, use [Main release pipeline](https://github.com/tarek-saad-dev/DRVO-Agent-Control/actions/workflows/build-runtime-artifacts.yml?query=branch%3Amain) as the tracking entry point. Its summary links to the exact main commit checks and published releases.

- Feature branch pushes no longer start a duplicate Clean build. Opening or updating a PR starts its checks; newer PR revisions cancel obsolete ones.
- Extension and Windows jobs remain parallel. Main push checks still run independently; they are required by the pinned signer.
- The existing artifact workflow automatically runs for manifest version changes on main. It retains the existing artifact names, retention, packaged Auto Continue check and main-push provenance.
- The repository currently has unprotected main and auto-merge disabled. Do not add a workflow that approves or merges its own code. Review the exact PR, merge after green checks, then independently authorize the exact release receipt. The enrolled local signer handles signing and publication without exposing the private key.
- Publication is complete only when the signed release assets are verified and the version appears under Releases; installation requires separate operator verification.

This is a CI-only change, not a runtime release. No version bump or signer re-enrollment is required. A literal single workflow run from PR to signed publication would require a separately reviewed trust-policy and pinned-signer migration; do not remove the independent checks to achieve that.
