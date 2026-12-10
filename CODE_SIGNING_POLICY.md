# Code signing policy

> **Status:** Windows releases are **not code-signed yet**. OrcheDev plans to reapply to the [SignPath Foundation](https://signpath.org) program for open-source projects when it qualifies. This policy describes the current build and verification process and the planned signing workflow.

## Team roles

| Role | Members | What they may do |
|---|---|---|
| **Authors (committers)** | [Ashish Jeevanesan](https://github.com/Ashish-Jeevanesan) | Commit to the repository. |
| **Reviewers** | [Ashish Jeevanesan](https://github.com/Ashish-Jeevanesan) | Review and merge contributions from anyone who is not a committer (for example, pull requests). |
| **Approvers** | [Ashish Jeevanesan](https://github.com/Ashish-Jeevanesan) | Approve each signing request before a release is signed. |

All team members use multi-factor authentication on GitHub.

## What will be signed

Once signing starts, only OrcheDev's own Windows release files, built from this public repository:

- `orchedev.exe` (the desktop app)
- `OrcheDev_<version>_x64-setup.exe` (the installer)

Third-party files that ship inside the installer, such as the Node.js runtime, are **not** signed with this certificate; they keep their original publishers' signatures.

The product name of every file to be signed is `OrcheDev`, and its version matches the release tag.

## How releases are built and verified

1. A release is tagged on the `main` branch of <https://github.com/Ashish-Jeevanesan/orchedev> by an author (see [RELEASING.md](RELEASING.md)).
2. GitHub Actions builds the installers from that tagged commit only. No file is built or changed on a personal computer.
3. Windows installers are currently published unsigned on the [Releases page](https://github.com/Ashish-Jeevanesan/orchedev/releases).
4. Auto-updater packages and their `.sig` signature files are signed with `TAURI_SIGNING_PRIVATE_KEY` (a minisign-format private key) stored in GitHub Actions secrets. Installed desktop apps verify every update against OrcheDev's bundled public key before installing.

### Planned signing process (SignPath Foundation)

Once approved by the SignPath Foundation, the build workflow will integrate Authenticode signing:

1. Unsigned Windows binaries will be submitted directly to SignPath from the GitHub Actions release workflow.
2. A project approver will verify the build provenance against the release commit before approving signing.
3. SignPath will sign the installer and binary, publishing Authenticode-signed artifacts to GitHub Releases.

Once releases are signed, you can check a signature in Windows under **Properties → Digital Signatures**, or with PowerShell:

```powershell
Get-AuthenticodeSignature .\OrcheDev_<version>_x64-setup.exe | Format-List Status, SignerCertificate
```

macOS builds are only ad-hoc signed (not notarized) and are not covered by this policy.

## Privacy

See the [privacy policy](PRIVACY.md). OrcheDev has no telemetry. The only network request it makes on its own is the update check to GitHub.

## Reporting a problem

If you think an OrcheDev file is malicious or was not built from this repository, open an issue at <https://github.com/Ashish-Jeevanesan/orchedev/issues>. You can also contact SignPath Foundation through <https://signpath.org>.

## Policy history

<!-- Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org). -->
- **2026-12-08:** SignPath Foundation application declined due to early project visibility; releases remain unsigned for now. The attribution line is preserved in a comment above and will be restored upon approval.
