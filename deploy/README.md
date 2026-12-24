# Deployment

Run the setup scripts only on a server you control after reviewing them. The Linux defaults are `/opt/stellar-lite` and `/var/lib/stellar-lite`; override `APP_DIR`, `DATA_DIR`, and `SVC_USER` when needed. Keep real configs and role data separate from the repository and protect them with owner-only permissions.

On Windows, `pack-for-server.ps1` archives an explicitly reviewed committed Git tree (HEAD by default), not your working directory. It rejects common runtime/credential-sensitive paths. Review committed content before packaging, then transfer the resulting archive yourself. `windows-tunnel.bat` requires your own SSH host, username, key path and independently verified host key. Forwarded ports are restricted to loopback; do not publish the console directly.

For Windows ACL maintenance, the default `scripts/acl-scope.json` covers registered role homes and their dedicated common parent. Put deployment-specific backup paths in a separate private scope file and review the exact targets before applying changes. Never grant recursive access to shared roots or ancestors.