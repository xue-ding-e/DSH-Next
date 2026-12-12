# DSH-Next

English | [中文](README.zh.md)

DSH-Next is an independent community-maintained source repository based on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It is not an official DeepSeek release and is not affiliated with or endorsed by DeepSeek.

Each week the workflow attempts to integrate the official DeepSeek Harness `master` into `main`. It uses the upstream SHA in `.github/next-upstream-base` as the base for a three-way integration of the current community `main` and a pinned official target. After validation, it advances `main` with a single-parent commit that records the new upstream SHA and dispatches the Windows release for that commit. [Weekly sync workflow](.github/workflows/next-upstream-sync.yml)

For SSH pushes to the upstream mirror `upstream-main`, use a deploy key dedicated to the DSH-Next repository. Store its private key as the `NEXT_MIRROR_DEPLOY_KEY` secret in the `next-upstream-mirror` GitHub Actions environment. Restrict that environment to the `main` branch.

A blocked sync opens or reuses an issue for the upstream range when recovery artifacts are available. The project maintenance procedure covers checking the live refs, taking over conflicts from that run, validating the exact commit and verifying its public Windows release. It also defines the work for a scheduled project agent. [Upstream maintenance procedure (Chinese)](.agents/skills/dsh-next-upstream-sync/SKILL.md)

The [source-import tag](https://github.com/xue-ding-e/DSH-Next/tree/source-import) records the initial source import. DSH-Next preserves the original [MIT license](LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md), and author attribution.

The Windows release workflow runs on pushes to `main` and also accepts dispatch for the validated sync commit. It publishes the installer, checksums, and update feeds in public GitHub Releases. Choose `win-x64-unsigned.exe` from the latest Next release. [Download DSH Next for Windows x64](https://github.com/xue-ding-e/DSH-Next/releases)

The Next desktop app includes a Session mailbox, conversation and file-tree drag references, and per-Session directory selections. Open **Manage directories** in a Session header to edit its selection or save defaults for new Sessions in the Workspace. The Windows ACL backend accepts confirmed reference folders and refuses extra write requests from this dialog. The [optional personal extension installer](#personal-extensions) adds separately maintained plugins.

DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Developer preview

DeepSeek Harness is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run the official upstream Web app from `npm`

Install `Node.js`, then run:

```sh
pnpm dlx @deepseek-ai/dsh web
```

The command starts the Web UI at `http://127.0.0.1:3080` by default and opens it in the default browser for a local launch. An SSH launch only prints the host URL because the SSH client or editor owns the local forwarded address. Pass `--no-open` to run the server without opening a browser. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/xue-ding-e/DSH-Next.git
cd DSH-Next
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

<a id="personal-extensions"></a>

### Install the personal extension collection

After installing DSH Next, fully quit it, including the tray process. Run this command in Windows PowerShell to install the latest published Profile. The same command updates the extensions later.

```powershell
$d = Join-Path ([IO.Path]::GetTempPath()) ('dsh-profile-' + [guid]::NewGuid().ToString('N') + '.ps1'); try { Invoke-WebRequest -UseBasicParsing 'https://github.com/xue-ding-e/DSH-Next-Profile/releases/latest/download/Install-Latest.ps1' -OutFile $d -ErrorAction Stop; powershell.exe -NoProfile -ExecutionPolicy Bypass -File $d } finally { Remove-Item -LiteralPath $d -ErrorAction SilentlyContinue }
```

The Profile verifies the downloaded archive and installs the locked plugins using the desktop app’s bundled runtime. To install manually, download and extract the [latest Windows ZIP](https://github.com/xue-ding-e/DSH-Next-Profile/releases/latest/download/dsh-next-profile-windows.zip), then run `Install.cmd`. Configure your accounts, Qoder PAT and optional Magpie privacy model on the new device. The installer and version locks live in [DSH-Next-Profile](https://github.com/xue-ding-e/DSH-Next-Profile), and plugin source lives in [DSH-Next-Plugins](https://github.com/xue-ding-e/DSH-Next-Plugins).

## Community and support

- Submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
