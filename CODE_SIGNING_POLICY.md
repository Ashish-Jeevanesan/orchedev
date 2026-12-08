# Code signing policy

> **Status:** OrcheDev is applying to the [SignPath Foundation](https://signpath.org) program for open-source projects. Until the application is approved, Windows releases are **not** code-signed. This policy describes how signed releases will be produced.

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## Team roles

| Role | Members | What they may do |
|---|---|---|
| **Authors (committers)** | [Ashish Jeevanesan](https://github.com/Ashish-Jeevanesan) | Commit to the repository. |
| **Reviewers** | [Ashish Jeevanesan](https://github.com/Ashish-Jeevanesan) | Review and merge contributions from anyone who is not a committer (for example, pull requests). |
| **Approvers** | [Ashish Jeevanesan](https://github.com/Ashish-Jeevanesan) | Approve each signing request before a release is signed. |

All team members use multi-factor authentication on GitHub and SignPath.

## What is signed

Only OrcheDev's own Windows release files, built from this public repository:

- `orchedev.exe` (the desktop app)
- `OrcheDev_<version>_x64-setup.exe` (the installer)

Third-party files that ship inside the installer, such as the Node.js runtime, are **not** signed with this certificate; they keep their original publishers' signatures.

The product name of every signed file is `OrcheDev`, and its version matches the release tag.

## How releases are built and signed

1. A release is tagged on the `main` branch of <https://github.com/Ashish-Jeevanesan/orchedev> by an author (see [RELEASING.md](RELEASING.md)).
2. GitHub Actions builds the installers from that tagged commit only. No file is built or changed on a personal computer.
3. The unsigned Windows files are submitted to SignPath from the same workflow run.
4. An approver checks that the request matches the tagged release and approves it by hand. Nothing is signed without that approval.
5. SignPath signs the files, and the signed files are published on the [Releases page](https://github.com/Ashish-Jeevanesan/orchedev/releases).

You can check a signature in Windows under **Properties → Digital Signatures**, or with PowerShell:

```powershell
Get-AuthenticodeSignature .\OrcheDev_<version>_x64-setup.exe | Format-List Status, SignerCertificate
```

macOS builds are signed separately and are not covered by this policy.

## Privacy

See the [privacy policy](PRIVACY.md). OrcheDev has no telemetry. The only network request it makes on its own is the update check to GitHub.

## Reporting a problem

If you think a signed OrcheDev file is malicious or was not built from this repository, open an issue at <https://github.com/Ashish-Jeevanesan/orchedev/issues>. You can also contact SignPath Foundation through <https://signpath.org>.
