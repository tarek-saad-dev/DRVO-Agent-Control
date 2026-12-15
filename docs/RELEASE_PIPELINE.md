# Release pipeline — single tracking entry point

Open [Clean build](https://github.com/tarek-saad-dev/DRVO-Agent-Control/actions/workflows/clean-build.yml) for PR checks. Once merged, use [Main release pipeline](https://github.com/tarek-saad-dev/DRVO-Agent-Control/actions/workflows/build-runtime-artifacts.yml?query=branch%3Amain) as the tracking entry point. Its summary links to the exact main commit checks and published releases.

- Feature branch pushes no longer start a duplicate Clean build. Opening or updating a PR starts its checks; newer PR revisions cancel obsolete ones.
- Extension and Windows jobs remain parallel. Main push checks still run independently; they are required by the pinned signer.
- The existing artifact workflow automatically runs for manifest version changes on main. It retains the existing artifact names, retention, packaged Auto Continue check and main-push provenance.
- Main is now protected and native auto-merge is enabled. For a reviewed, intended release PR only, enable native Auto Merge (merge commit) from the PR UI or authenticated GitHub client. Do not enable it on unrelated, draft or stale PRs. Required extension and windows-node checks must pass on the up-to-date branch. Re-review changes before merging.
- [Release readiness](https://github.com/tarek-saad-dev/DRVO-Agent-Control/actions/workflows/release-readiness.yml) runs after successful main CI/artifact completion and presents the exact owner receipt only when both checks pass for the latest release candidate. Review the PR and paste that exact line once as an owner-authenticated PR comment. The read-only workflow never authorizes or publishes anything. The pinned local signer performs independent preflight, signing and publication.
- Publication is complete only when the signed release assets are verified and the version appears under Releases; installation requires separate operator verification.

The readiness handoff is CI-only, not a runtime release. No version bump or signer re-enrollment is required. A literal single workflow run from PR to signed publication would require a separately reviewed trust-policy and pinned-signer migration; do not remove the independent checks to achieve that.
