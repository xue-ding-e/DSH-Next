[CmdletBinding(DefaultParameterSetName = 'Plan')]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[0-9a-f]{40}\z')]
    [string] $SourceSha,
    [Parameter(Mandatory, ParameterSetName = 'Publish')]
    [ValidatePattern('^\d+\.\d+\.\d+-[0-9A-Za-z.-]+\z')]
    [string] $Version,
    [Parameter(Mandatory, ParameterSetName = 'Publish')]
    [ValidatePattern('^[0-9A-Za-z-]+\z')]
    [string] $Channel
)

$ErrorActionPreference = 'Stop'
$repository = $env:GITHUB_REPOSITORY
$notesPrefix = "Automated DSH Next Windows x64 build from $SourceSha."
$notes = "$notesPrefix The installer is unsigned. Verify SHA256SUMS before installation."

function Invoke-GitHub([string[]] $Arguments) {
    $output = gh @Arguments
    if ($LASTEXITCODE -ne 0) { throw "GitHub CLI failed ($LASTEXITCODE) for $($Arguments[0]) $($Arguments[1])." }
    return $output
}

function Test-MainTip {
    $main = Invoke-GitHub @('api', "repos/$repository/git/ref/heads/main", '--jq', '.object.sha')
    if ($main -cnotmatch '^[0-9a-f]{40}\z') { throw 'GitHub did not return the main branch commit.' }
    if ($main -ceq $SourceSha) { return $true }
    Write-Host "Next release skipped for $SourceSha because main is now at $main."
    return $false
}

function Get-TagCommit([string] $Tag) {
    $ref = "refs/tags/$Tag"
    $references = @(git ls-remote origin $ref "$ref^{}")
    if ($LASTEXITCODE -ne 0) { throw "Could not verify remote tag $Tag." }
    # For an annotated tag, the peeled ref points to the commit.
    $target = $references | Where-Object { $_.EndsWith("`t$ref^{}") } | Select-Object -First 1
    if (!$target) {
        $target = $references | Where-Object { $_.EndsWith("`t$ref") } | Select-Object -First 1
    }
    if ($target) { return ($target -split '\s+')[0] }
}

function Get-Releases {
    $json = Invoke-GitHub @('api', '--paginate', '--slurp', "repos/$repository/releases?per_page=100")
    $pages = ConvertFrom-Json -InputObject ($json -join "`n") -NoEnumerate
    foreach ($page in $pages) {
        foreach ($release in $page) { $release }
    }
}

function Assert-ReleaseSource($Release) {
    $tagCommit = Get-TagCommit $Release.tag_name
    if (!$Release.prerelease -or ($tagCommit -and $tagCommit -cne $SourceSha)) {
        throw "Release $($Release.tag_name) conflicts with the Next build for $SourceSha."
    }
    if ($Release.draft ? $Release.target_commitish -cne $SourceSha : $tagCommit -cne $SourceSha) {
        throw "Release $($Release.tag_name) does not identify source $SourceSha."
    }
}

function Get-SourceReleases([object[]] $AllReleases, [string] $ExpectedTag) {
    foreach ($release in $AllReleases) {
        $tag = $release.tag_name
        if ($tag -cnotmatch '^v\d+\.\d+\.\d+-[0-9A-Za-z.-]+\.\d{8}\.\d+\z') { continue }
        $named = $release.name -ceq "DSH Next $($tag.Substring(1))"
        $noted = ([string] $release.body).StartsWith($notesPrefix, [StringComparison]::Ordinal)
        if (!$noted -and (!$named -or $release.target_commitish -cne $SourceSha)) {
            if ($tag -ceq $ExpectedTag) { throw "Release tag $tag belongs to a different release." }
            continue
        }
        Assert-ReleaseSource $release
        $release
    }
}

function Get-RcBridgeTag([string] $AlphaTag) {
    if ($AlphaTag -cmatch '^v(?<core>\d+\.\d+\.\d+)-alpha\.(?<suffix>[0-9A-Za-z.-]+)\z') {
        return "v$($Matches.core)-rc.next-alpha.$($Matches.suffix)"
    }
}

function Get-RcBridgeTitle([string] $AlphaTag) {
    return "DSH Next RC update to $($AlphaTag.Substring(1))"
}

function Get-RcBridgeNotes([string] $AlphaTag) {
    return "Update feed for installed DSH Next RC clients from $SourceSha. Get the installer from https://github.com/$repository/releases/tag/$AlphaTag."
}

function Get-RcBridge([object[]] $AllReleases, [string] $AlphaTag) {
    $bridgeTag = Get-RcBridgeTag $AlphaTag
    if (!$bridgeTag) { return }
    $release = $AllReleases | Where-Object { $_.tag_name -ceq $bridgeTag } | Select-Object -First 1
    if (!$release) { return }
    if ($release.name -cne (Get-RcBridgeTitle $AlphaTag) -or $release.body -cne (Get-RcBridgeNotes $AlphaTag)) {
        throw "Release tag $bridgeTag belongs to a different release."
    }
    Assert-ReleaseSource $release
    if (!$release.draft -and !($release.assets | Where-Object { $_.name -ceq 'rc.yml' -and $_.state -ceq 'uploaded' })) {
        throw "Published compatibility release $bridgeTag is missing its RC update feed."
    }
    return $release
}

function Write-PublishedTags([string] $Tag) {
    if (!$env:GITHUB_OUTPUT) { return }
    "published_tag=$Tag" >> $env:GITHUB_OUTPUT
    $bridgeTag = Get-RcBridgeTag $Tag
    if ($bridgeTag) { "published_rc_tag=$bridgeTag" >> $env:GITHUB_OUTPUT }
}

function Publish-RcBridge([string] $AlphaTag, $Draft) {
    $bridgeTag = Get-RcBridgeTag $AlphaTag
    if (!$bridgeTag -or ($Draft -and !$Draft.draft)) {
        Write-PublishedTags $AlphaTag
        return
    }
    $tagCommit = Get-TagCommit $bridgeTag
    if ($tagCommit -and $tagCommit -cne $SourceSha) { throw "Remote tag $bridgeTag points to $tagCommit, expected $SourceSha." }
    if (!(Test-MainTip)) { return }

    $version = $AlphaTag.Substring(1)
    $filename = "dsh-next-$version-win-x64-unsigned.exe"
    $manifest = (Invoke-GitHub @('release', 'download', $AlphaTag, '--repo', $repository, '--pattern', 'alpha.yml', '--output', '-')) -join "`n"
    $paths = [regex]::new("(?m)^([ ]*- url: |path: )$([regex]::Escape($filename))\r?$")
    if ($manifest -cnotmatch "(?m)^version: $([regex]::Escape($version))\r?$" -or $paths.Matches($manifest).Count -ne 2) {
        throw "The published alpha manifest does not describe the installer for $AlphaTag."
    }
    # GitHubProvider resolves the URL under the bridge tag. The parent segment selects the published alpha asset.
    $manifest = $paths.Replace($manifest, '${1}' + "../$AlphaTag/$filename")
    $temporary = [IO.Directory]::CreateTempSubdirectory('dsh-next-rc-feed-').FullName
    $feed = Join-Path $temporary 'rc.yml'
    try {
        [IO.File]::WriteAllText($feed, $manifest.TrimEnd() + "`n")
        if (!$Draft) {
            Invoke-GitHub @('release', 'create', $bridgeTag, '--repo', $repository, '--target', $SourceSha,
                '--title', (Get-RcBridgeTitle $AlphaTag), '--draft', '--prerelease', '--notes', (Get-RcBridgeNotes $AlphaTag))
        }
        Invoke-GitHub @('release', 'upload', $bridgeTag, '--repo', $repository, '--clobber', $feed)
        if (!(Test-MainTip)) { return }
        $tagCommit = Get-TagCommit $bridgeTag
        if ($tagCommit -and $tagCommit -cne $SourceSha) { throw "Remote tag $bridgeTag points to $tagCommit, expected $SourceSha." }
        Invoke-GitHub @('release', 'edit', $bridgeTag, '--repo', $repository, '--target', $SourceSha, '--draft=false')
        if ((Get-TagCommit $bridgeTag) -cne $SourceSha) { throw "Published release $bridgeTag does not point to $SourceSha." }
        Write-Host "Next RC update feed published for $AlphaTag as $bridgeTag."
        Write-PublishedTags $AlphaTag
    } finally {
        [IO.File]::Delete($feed)
        [IO.Directory]::Delete($temporary)
    }
}

$checkedOut = git rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $checkedOut -cne $SourceSha) {
    throw "Expected checkout $SourceSha, got $checkedOut."
}

if (!(Test-MainTip)) { return }
$tag = if ($PSCmdlet.ParameterSetName -eq 'Publish') { "v$Version" }
$allReleases = @(Get-Releases)
$releases = @(Get-SourceReleases $allReleases $tag)
$published = $releases | Where-Object { !$_.draft } | Select-Object -First 1
if ($published) {
    $alphaTag = $published.tag_name
    if (Get-RcBridgeTag $alphaTag) {
        $bridge = Get-RcBridge $allReleases $alphaTag
        if (!$bridge -or $bridge.draft) {
            if ($PSCmdlet.ParameterSetName -eq 'Plan') {
                "draft_tag=$alphaTag" >> $env:GITHUB_OUTPUT
                'build=true' >> $env:GITHUB_OUTPUT
            } elseif ($tag -ceq $alphaTag -and $Channel -ceq 'alpha') {
                Publish-RcBridge $alphaTag $bridge
            } else {
                throw "RC update feed must reference existing alpha release $alphaTag."
            }
            return
        }
    }
    Write-Host "Next release already published for $SourceSha as $($published.tag_name)."
    Write-PublishedTags $published.tag_name
    return
}
$drafts = @($releases | Where-Object { $_.draft })
if ($drafts.Count -gt 1) { throw "Multiple Next release drafts identify $SourceSha." }
$draft = $drafts | Select-Object -First 1
if ($PSCmdlet.ParameterSetName -eq 'Plan') {
    if ($draft) {
        Write-Host "Resuming Next release draft $($draft.tag_name) for $SourceSha."
        "draft_tag=$($draft.tag_name)" >> $env:GITHUB_OUTPUT
    }
    'build=true' >> $env:GITHUB_OUTPUT
    return
}

if ($draft -and $draft.tag_name -cne $tag) {
    throw "Expected release draft $tag, found $($draft.tag_name)."
}
$bridge = Get-RcBridge $allReleases $tag
if ($Channel -cne 'alpha' -and (Get-RcBridgeTag $tag)) { throw "Channel $Channel does not match alpha tag $tag." }
$tagCommit = Get-TagCommit $tag
if ($tagCommit -and $tagCommit -cne $SourceSha) { throw "Remote tag $tag points to $tagCommit, expected $SourceSha." }

$directory = 'apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts'
$assetNames = @( "dsh-next-$Version-win-x64-unsigned.exe", 'SHA256SUMS', "$Channel.yml", 'latest.yml' ) | Select-Object -Unique
$assets = @($assetNames | ForEach-Object { Get-Item -LiteralPath (Join-Path $directory $_) })
if (!$draft) {
    Invoke-GitHub @('release', 'create', $tag, '--repo', $repository, '--target', $SourceSha,
        '--title', "DSH Next $Version", '--draft', '--prerelease', '--notes', $notes)
}

# A partial upload leaves a draft. A retry replaces its assets with the newly verified build.
Invoke-GitHub (@('release', 'upload', $tag, '--repo', $repository, '--clobber') + @($assets.FullName))
$tagCommit = Get-TagCommit $tag
if ($tagCommit -and $tagCommit -cne $SourceSha) { throw "Remote tag $tag points to $tagCommit, expected $SourceSha." }
if (!(Test-MainTip)) { return }
Invoke-GitHub @('release', 'edit', $tag, '--repo', $repository, '--target', $SourceSha, '--notes', $notes, '--draft=false')
if ((Get-TagCommit $tag) -cne $SourceSha) { throw "Published release $tag does not point to $SourceSha." }
Write-Host "Next release published for $SourceSha as $tag."
Publish-RcBridge $tag $bridge
