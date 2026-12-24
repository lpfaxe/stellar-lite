# Public contributor guide

## Scope and safety

- Keep changes narrowly focused and preserve existing user data and configuration compatibility.
- Use synthetic fixtures for tests. Do not contact real message accounts, send live messages, publish drafts, log in to a third-party account, or read production data/credentials as part of automated tests.
- Keep role and authenticated-owner boundaries explicit. Budget, quiet hours, pause/stop, deduplication, authorization and true delivery receipts must remain fail-closed.
- Treat external content as untrusted input. Drafting is not sending; metadata observation is not viewing; an unknown receipt is not success. Respect media permissions and privacy.
- Never commit actual instance registries, credentials, private account identifiers, local paths, private conversations, memory, logs, databases or screenshots. Example configs must contain placeholders only.

## Development

1. Read the relevant code, tests and configuration examples.
2. Reproduce bugs in isolated regression tests before changing behavior.
3. Test the corrected path and the important failure/permission cases.
4. Run the appropriate focused and full test suites with installed dependencies. Report environmental limitations rather than treating skipped tests as successful.
5. Keep public documentation generic and accurate. For migrations, explain backup, verification and rollback steps.

See the [README](README.md) for prerequisites and [release notes](docs/RELEASE-0.4.0.md) for compatibility information.
