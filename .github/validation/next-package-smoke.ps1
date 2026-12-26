# Exercise the real package and its updater on a disposable candidate runner without publishing.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY_ID -ne '1437727533') {
    throw 'Next package qualification requires the disposable DSH-Next Windows runner.'
}
$base = node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$prefix = node -e "import('./apps/desktop/scripts/desktop-build-version.mjs').then(m => process.stdout.write(m.desktopBuildVersionPrefix(process.argv[1])))" $base
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$env:NEXT_VERSION = $prefix + [DateTime]::UtcNow.ToString('yyyyMMdd') + '.' + $env:GITHUB_RUN_NUMBER
$env:NEXT_CHANNEL = node -e "import('./apps/desktop/scripts/desktop-build-version.mjs').then(m => process.stdout.write(m.desktopBuildVersionChannel(process.argv[1])))" $env:NEXT_VERSION
if ($LASTEXITCODE) { exit $LASTEXITCODE }

pnpm --dir apps/desktop run package:next:win:x64 --build-version $env:NEXT_VERSION
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$target = 'apps/desktop/.desktop-build/targets/win-x64'
$installerPath = Join-Path $target "unsigned-artifacts/dsh-next-$env:NEXT_VERSION-win-x64-unsigned.exe"
$installer = (Resolve-Path -LiteralPath $installerPath).ProviderPath
$journal = Join-Path $env:RUNNER_TEMP 'next-candidate-lifecycle'
& './apps/desktop/tests/next-installed-lifecycle.ps1' -Installer $installer -Version $env:NEXT_VERSION -OutputDirectory $journal
node ./apps/desktop/scripts/test-update-channels.mjs --packaged-retry
exit $LASTEXITCODE
