/** Verify the Windows cleanup helper against registry entries with an isolated identity. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('Next uninstallation removes the exact owned handler and retains foreign commands in both registry views',
  { skip: process.platform !== 'win32' }, () => {
    const script = String.raw`
$ErrorActionPreference = 'Stop'
$id = [Guid]::NewGuid().ToString('N')
$root = "Software\DSHUninstallTests\$id"
$protocol = "$root\protocol"
$directory = Join-Path $env:TEMP "DSH Next Test $id"
$owned = '"' + (Join-Path $directory 'DSH Next.exe') + '" "%1"'
$report = Join-Path $env:TEMP "dsh-uninstall-$id.txt"
$views = @('Registry32', 'Registry64') | ForEach-Object { [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', $_) }
try {
    foreach ($view in $views) {
        foreach ($command in @($null, $owned, ($owned + ' --foreign'), $owned.ToLowerInvariant(), $owned.Replace('DSH Next.exe', 'DeepSeek Harness.exe'))) {
            $view.DeleteSubKeyTree($protocol, $false)
            if ($null -ne $command) {
                $key = $view.CreateSubKey($protocol + '\shell\open\command')
                try { $key.SetValue('', $command) } finally { $key.Dispose() }
            }
            & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $env:DSH_NEXT_UNINSTALL_TEST_HELPER -Directory $directory -ExecutableName 'DSH Next.exe' -EnvironmentKey "$root\environment" -OwnerKey "$root\owner" -ProtocolKey $protocol -CommandName 'dsh-next' -ReportPath $report -MutexName "Local\DSHUninstallTests-$id"
            if ($LASTEXITCODE -ne 0) { throw (Get-Content -LiteralPath $report -Raw) }
            $key = $view.OpenSubKey($protocol + '\shell\open\command')
            try { $actual = if ($key) { $key.GetValue('') } } finally { if ($key) { $key.Dispose() } }
            $expected = if ($command -cne $owned) { $command }
            if ($actual -cne $expected) { throw 'Protocol registration has an unexpected owner.' }
        }
    }
    'NEXT_UNINSTALL_PROTOCOL_OK'
} finally {
    foreach ($view in $views) {
        $view.DeleteSubKeyTree($root, $false)
        $view.Dispose()
    }
    if (Test-Path -LiteralPath $report) { Remove-Item -LiteralPath $report }
}
`
    const helper = fileURLToPath(new URL('../scripts/uninstall-registration.ps1', import.meta.url))
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, DSH_NEXT_UNINSTALL_TEST_HELPER: helper },
      encoding: 'utf8', windowsHide: true, timeout: 30_000,
    })
    assert.equal(output.trim(), 'NEXT_UNINSTALL_PROTOCOL_OK')
  })
